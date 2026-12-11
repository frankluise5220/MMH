import { ExchangeFundAction } from "@prisma/client";

import { prisma } from "@/lib/db/prisma";
import { toNumber } from "@/lib/date-utils";

/**
 * 场内基金持仓重算。
 *
 * 与 `src/lib/stock/recalcPosition.ts` 同构，但作用在独立的 `exchange_fund_*` 表上：
 * 场内是「已知成交价 × 数量」，没有场外的净值申赎与 T+N 确认。支持移动加权 / FIFO / LIFO
 * 三种成本法，卖出已实现盈亏 = 到账金额 − 扣减成本。
 */

function roundQuantity(value: number) {
  return Math.max(0, Math.round(value * 1_000_000) / 1_000_000);
}

function roundMoney(value: number) {
  return Math.max(0, Math.round((value + Number.EPSILON) * 100) / 100);
}

type ExchangeFundLot = { quantity: number; cost: number };

/**
 * 份额折算 / 合并：只按比例缩放每一批的数量，成本总额不变。
 *
 * 不能用「新增一批 0 成本」或「按卖出消耗批次」来实现：前者会让 FIFO/LIFO 把
 * 折算出的新批次当成免费筹码、老批次还保持原单位成本；后者会把合并当成卖出，
 * 直接把成本扣掉（合并前后总成本应当一致）。
 */
function scaleLots(lots: ExchangeFundLot[], factor: number) {
  if (!(factor > 0) || factor === 1) return;
  for (const lot of lots) {
    lot.quantity = roundQuantity(lot.quantity * factor);
  }
  for (let i = lots.length - 1; i >= 0; i -= 1) {
    if (lots[i].quantity <= 0) lots.splice(i, 1);
  }
}

function consumeLots(lots: ExchangeFundLot[], toConsume: number, lifo: boolean): number {
  let remaining = toConsume;
  let costReduced = 0;
  const queue = lifo ? [...lots].reverse() : lots;
  for (const lot of queue) {
    if (remaining <= 0) break;
    const unitCost = lot.quantity > 0 ? lot.cost / lot.quantity : 0;
    const take = Math.min(lot.quantity, remaining);
    costReduced += unitCost * take;
    lot.quantity = roundQuantity(lot.quantity - take);
    lot.cost = roundMoney(Math.max(0, lot.cost - unitCost * take));
    remaining -= take;
  }
  for (let i = lots.length - 1; i >= 0; i -= 1) {
    if (lots[i].quantity <= 0) lots.splice(i, 1);
  }
  return costReduced;
}

type ExchangeFundReplayRow = {
  securityId: string | null;
  market: string;
  fundCode: string;
  fundName: string | null;
  variant: string;
  action: ExchangeFundAction;
  quantity: unknown;
};

type ExchangeFundPositionQuantityState = {
  securityId: string;
  market: string;
  fundCode: string;
  fundName: string | null;
  variant: string;
  quantity: number;
};

function summarizeQuantity(rows: ExchangeFundReplayRow[], includeZero = false) {
  const positions = new Map<string, ExchangeFundPositionQuantityState>();
  for (const row of rows) {
    if (!row.securityId) continue;
    const quantity = Math.abs(toNumber(row.quantity));
    const current = positions.get(row.securityId) ?? {
      securityId: row.securityId,
      market: row.market,
      fundCode: row.fundCode,
      fundName: row.fundName,
      variant: row.variant,
      quantity: 0,
    };
    if (row.action === ExchangeFundAction.buy || row.action === ExchangeFundAction.split_share) {
      current.quantity = roundQuantity(current.quantity + quantity);
    } else if (row.action === ExchangeFundAction.sell || row.action === ExchangeFundAction.merge_share) {
      current.quantity = roundQuantity(current.quantity - quantity);
    }
    current.market = row.market;
    current.fundCode = row.fundCode;
    current.fundName = row.fundName ?? current.fundName;
    current.variant = row.variant;
    positions.set(row.securityId, current);
  }
  return Array.from(positions.values())
    .filter((item) => includeZero || item.quantity > 0)
    .sort((left, right) => left.market.localeCompare(right.market) || left.fundCode.localeCompare(right.fundCode));
}

export async function computeExchangeFundHoldingsAsOfDate(
  accountId: string,
  asOfDate: Date,
  securityIds?: string[],
  includeZero = false,
) {
  const securityFilter = securityIds && securityIds.length > 0
    ? { securityId: { in: Array.from(new Set(securityIds.filter(Boolean))) } }
    : {};
  const rows = await prisma.exchangeFundTransaction.findMany({
    where: {
      deletedAt: null,
      fundAccountId: accountId,
      tradeDate: { lte: asOfDate },
      ...securityFilter,
    },
    select: { securityId: true, market: true, fundCode: true, fundName: true, variant: true, action: true, quantity: true },
    orderBy: [{ tradeDate: "asc" }, { createdAt: "asc" }, { id: "asc" }],
  });
  return summarizeQuantity(rows, includeZero);
}

type ExchangeFundPosition = {
  securityId: string;
  market: string;
  fundCode: string;
  fundName: string | null;
  variant: string;
  quantity: number;
  cost: number;
  historicalProfit: number;
};

export async function recalcExchangeFundPositions(accountId: string, securityIds?: string[]) {
  const account = await prisma.account.findUnique({
    where: { id: accountId },
    select: { id: true, kind: true, householdId: true, investProductType: true, costBasisMethod: true },
  });
  if (!account || account.kind !== "investment" || account.investProductType !== "exchange_fund") return;

  const securityFilter = securityIds && securityIds.length > 0
    ? { securityId: { in: Array.from(new Set(securityIds.filter(Boolean))) } }
    : {};
  const rows = await prisma.exchangeFundTransaction.findMany({
    where: { deletedAt: null, fundAccountId: accountId, ...securityFilter },
    orderBy: [{ tradeDate: "asc" }, { createdAt: "asc" }, { id: "asc" }],
  });

  const positions = new Map<string, ExchangeFundPosition>();
  const realizedProfitById = new Map<string, number | null>();
  const costBasisMethod = account.costBasisMethod === "fifo" || account.costBasisMethod === "lifo"
    ? account.costBasisMethod
    : "moving_avg";
  const lotBased = costBasisMethod === "fifo" || costBasisMethod === "lifo";
  const lifo = costBasisMethod === "lifo";
  const lotsBySecurityId = new Map<string, ExchangeFundLot[]>();

  for (const row of rows) {
    if (!row.securityId) continue;
    const quantity = Math.abs(toNumber(row.quantity));
    const grossAmount = Math.abs(toNumber(row.grossAmount));
    const netAmount = row.netAmount == null ? null : Math.abs(toNumber(row.netAmount));
    const fee = toNumber(row.fee) + toNumber(row.commission) + toNumber(row.stampTax) +
      toNumber(row.transferFee) + toNumber(row.otherFee);
    const current = positions.get(row.securityId) ?? {
      securityId: row.securityId,
      market: row.market,
      fundCode: row.fundCode,
      fundName: row.fundName,
      variant: row.variant,
      quantity: 0,
      cost: 0,
      historicalProfit: 0,
    };

    if (row.action === ExchangeFundAction.sell) {
      const soldQuantity = quantity > 0 ? Math.min(current.quantity, quantity) : 0;
      let costReduced: number;
      if (lotBased) {
        const lots = lotsBySecurityId.get(row.securityId) ?? [];
        costReduced = consumeLots(lots, soldQuantity, lifo);
      } else {
        const avgCost = current.quantity > 0 ? current.cost / current.quantity : 0;
        costReduced = avgCost * soldQuantity;
      }
      const proceeds = netAmount ?? Math.max(0, grossAmount - fee);
      const realizedProfit = proceeds - costReduced;
      current.quantity = roundQuantity(current.quantity - soldQuantity);
      current.cost = roundMoney(current.cost - costReduced);
      current.historicalProfit += realizedProfit;
      realizedProfitById.set(row.id, realizedProfit);
    } else if (row.action === ExchangeFundAction.buy) {
      current.quantity = roundQuantity(current.quantity + quantity);
      const buyCost = grossAmount + fee;
      current.cost = roundMoney(current.cost + buyCost);
      if (lotBased) {
        const lots = lotsBySecurityId.get(row.securityId) ?? [];
        lots.push({ quantity, cost: buyCost });
        lotsBySecurityId.set(row.securityId, lots);
      }
      realizedProfitById.set(row.id, null);
    } else if (row.action === ExchangeFundAction.dividend) {
      const profit = netAmount ?? Math.max(0, grossAmount - fee);
      current.historicalProfit += profit;
      realizedProfitById.set(row.id, profit);
    } else if (row.action === ExchangeFundAction.split_share) {
      const previousQuantity = current.quantity;
      current.quantity = roundQuantity(current.quantity + quantity);
      if (lotBased && previousQuantity > 0) {
        scaleLots(lotsBySecurityId.get(row.securityId) ?? [], current.quantity / previousQuantity);
      }
      realizedProfitById.set(row.id, null);
    } else if (row.action === ExchangeFundAction.merge_share) {
      const previousQuantity = current.quantity;
      current.quantity = roundQuantity(current.quantity - quantity);
      if (lotBased && previousQuantity > 0) {
        scaleLots(lotsBySecurityId.get(row.securityId) ?? [], Math.max(0, current.quantity) / previousQuantity);
      }
      realizedProfitById.set(row.id, null);
    }

    positions.set(row.securityId, current);
  }

  for (const [id, realizedProfit] of realizedProfitById) {
    const row = rows.find((item) => item.id === id);
    await prisma.exchangeFundTransaction.update({ where: { id }, data: { realizedProfit } });
    if (row?.cashEntryId) {
      await prisma.txRecord.update({ where: { id: row.cashEntryId }, data: { realizedProfit } });
    }
  }

  const activeSecurityIds = new Set(positions.keys());
  const existing = await prisma.exchangeFundHolding.findMany({
    where: {
      accountId,
      ...(securityIds && securityIds.length > 0 ? { securityId: { in: securityIds } } : {}),
    },
    select: { securityId: true },
  });
  for (const holding of existing) {
    if (!activeSecurityIds.has(holding.securityId)) {
      await prisma.exchangeFundHolding.delete({
        where: { accountId_securityId: { accountId, securityId: holding.securityId } },
      });
    }
  }

  const latestPriceRows = await prisma.exchangeFundPriceCache.findMany({
    where: { securityId: { in: Array.from(activeSecurityIds) } },
    orderBy: [{ priceDate: "desc" }],
  });
  const latestPriceBySecurityId = new Map<string, { price: number; date: Date | null }>();
  for (const row of latestPriceRows) {
    if (row.securityId && !latestPriceBySecurityId.has(row.securityId)) {
      latestPriceBySecurityId.set(row.securityId, { price: toNumber(row.closePrice), date: row.priceDate });
    }
  }

  for (const position of positions.values()) {
    const quantity = roundQuantity(position.quantity);
    const cost = roundMoney(position.cost);
    const avgCost = quantity > 0 ? cost / quantity : 0;
    const latestInfo = latestPriceBySecurityId.get(position.securityId);
    const latestPrice = latestInfo ? latestInfo.price : (quantity > 0 ? avgCost : null);
    const latestPriceDate = latestInfo ? latestInfo.date : null;
    const marketValue = quantity > 0 && latestPrice != null ? roundMoney(quantity * latestPrice) : 0;

    await prisma.exchangeFundHolding.upsert({
      where: { accountId_securityId: { accountId, securityId: position.securityId } },
      create: {
        householdId: account.householdId,
        accountId,
        securityId: position.securityId,
        market: position.market,
        fundCode: position.fundCode,
        fundName: position.fundName,
        variant: position.variant as never,
        quantity,
        avgCost,
        cost,
        latestPrice,
        latestPriceDate,
        marketValue,
        historicalProfit: position.historicalProfit,
      },
      update: {
        market: position.market,
        fundCode: position.fundCode,
        fundName: position.fundName,
        variant: position.variant as never,
        quantity,
        avgCost,
        cost,
        latestPrice,
        latestPriceDate,
        marketValue,
        historicalProfit: position.historicalProfit,
      },
    });
  }
}
