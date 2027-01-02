import { buildAccountTableCells, type AccountRenderSettings, resolveAccountTableLabel, type AccountTableLabelLookup } from "@/lib/account-display";
import { ExchangeFundAction } from "@prisma/client";

import { prisma } from "@/lib/db/prisma";
import { formatDateUtc, toNumber } from "@/lib/date-utils";
import { getExchangeFundSecurityNameMap } from "@/lib/exchange-fund/securities";
import { exchangeFundVariantLabel } from "@/lib/exchange-fund/market";

/**
 * 场内基金视图的服务端装载。
 *
 * 与股票视图（`computePositionDisplay`）同构：持仓来自 `exchange_fund_holdings`
 * （由 `recalcExchangeFundPositions` 重放交易写出），交易明细来自
 * `exchange_fund_transactions`；现金侧流水挂在 TxRecord 上，展示由账户公共规则生成。
 */

export type ExchangeFundShellHolding = {
  securityId: string;
  market: string;
  fundCode: string;
  fundName: string;
  variant: string;
  variantLabel: string;
  quantity: number;
  avgCost: number;
  cost: number;
  latestPrice: number | null;
  latestPriceDate: string | null;
  marketValue: number;
  historicalProfit: number;
  floatingProfit: number;
  totalProfit: number;
};

export type ExchangeFundShellEntry = {
  id: string;
  tradeDate: string;
  settleDate: string | null;
  action: ExchangeFundAction;
  fundCode: string;
  fundName: string;
  securityId: string | null;
  variant: string;
  variantLabel: string;
  cashAccountId: string | null;
  cashAccountLabel: string;
  cashAccountTitle: string;
  quantity: number | null;
  price: number | null;
  grossAmount: number;
  netAmount: number | null;
  fee: number;
  realizedProfit: number | null;
  note: string;
  cashEntryId: string | null;
  source: string | null;
};

export type ExchangeFundShellTotals = {
  marketValue: number;
  cost: number;
  floatingProfit: number;
  historicalProfit: number;
  totalProfit: number;
};

export type ExchangeFundShellData = {
  holdings: ExchangeFundShellHolding[];
  entries: ExchangeFundShellEntry[];
  totals: ExchangeFundShellTotals;
};

function round2(value: number) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function totalFee(row: {
  fee: unknown;
  commission: unknown;
  stampTax: unknown;
  transferFee: unknown;
  otherFee: unknown;
}) {
  return round2(
    toNumber(row.fee) +
      toNumber(row.commission) +
      toNumber(row.stampTax) +
      toNumber(row.transferFee) +
      toNumber(row.otherFee),
  );
}

export async function loadExchangeFundShellData(params: {
  householdId: string;
  accountId: string;
  accountTableLabelLookup: AccountTableLabelLookup;
  displaySettings: AccountRenderSettings;
  limit?: number;
}): Promise<ExchangeFundShellData> {
  const { householdId, accountId } = params;
  const limit = Math.max(1, Math.min(2000, params.limit ?? 500));

  const [holdingRows, transactionRows] = await Promise.all([
    prisma.exchangeFundHolding.findMany({
      where: { householdId, accountId },
      orderBy: [{ market: "asc" }, { fundCode: "asc" }],
    }),
    prisma.exchangeFundTransaction.findMany({
      where: { householdId, fundAccountId: accountId, deletedAt: null },
      orderBy: [{ tradeDate: "desc" }, { createdAt: "desc" }],
      take: limit,
    }),
  ]);

  const nameMap = await getExchangeFundSecurityNameMap(holdingRows.map((row) => row.securityId));
  const cashAccountIds = Array.from(
    new Set(transactionRows.map((row) => row.cashAccountId).filter((id): id is string => Boolean(id))),
  );
  const cashCells = new Map(cashAccountIds.map(id => [id, resolveAccountTableLabel(id, null, params.accountTableLabelLookup)]));
  const missingIds = cashAccountIds.filter(id => !cashCells.get(id)?.label);
  if (missingIds.length) {
    const missing = await prisma.account.findMany({
      where: { householdId, id: { in: missingIds } },
      select: {
        id: true, name: true, kind: true, numberMasked: true, currency: true, investProductType: true,
        Institution: { select: { name: true, shortName: true } },
        AccountGroup: { select: { id: true, name: true } },
      },
    });
    const cells = buildAccountTableCells(new Map(missing.map(account => [account.id, account])), params.displaySettings);
    for (const [id, cell] of cells) cashCells.set(id, cell);
  }

  const holdings: ExchangeFundShellHolding[] = holdingRows.map((row) => {
    const quantity = toNumber(row.quantity);
    const cost = toNumber(row.cost);
    const marketValue = toNumber(row.marketValue);
    const historicalProfit = toNumber(row.historicalProfit);
    const latestPrice = row.latestPrice == null ? null : toNumber(row.latestPrice);
    return {
      securityId: row.securityId,
      market: row.market,
      fundCode: row.fundCode,
      fundName: nameMap.get(row.securityId) ?? row.fundName ?? row.fundCode,
      variant: row.variant,
      variantLabel: exchangeFundVariantLabel(row.variant),
      quantity,
      avgCost: toNumber(row.avgCost),
      cost,
      latestPrice,
      latestPriceDate: row.latestPriceDate ? formatDateUtc(row.latestPriceDate) : null,
      marketValue,
      historicalProfit,
      floatingProfit: round2(marketValue - cost),
      totalProfit: round2(marketValue - cost + historicalProfit),
    };
  });

  const totals = holdings.reduce<ExchangeFundShellTotals>(
    (acc, row) => {
      acc.marketValue += row.marketValue;
      acc.cost += row.cost;
      acc.floatingProfit += row.floatingProfit;
      acc.historicalProfit += row.historicalProfit;
      acc.totalProfit += row.totalProfit;
      return acc;
    },
    { marketValue: 0, cost: 0, floatingProfit: 0, historicalProfit: 0, totalProfit: 0 },
  );
  totals.marketValue = round2(totals.marketValue);
  totals.cost = round2(totals.cost);
  totals.floatingProfit = round2(totals.floatingProfit);
  totals.historicalProfit = round2(totals.historicalProfit);
  totals.totalProfit = round2(totals.totalProfit);

  const entries: ExchangeFundShellEntry[] = transactionRows.map((row) => ({
    id: row.id,
    tradeDate: formatDateUtc(row.tradeDate),
    settleDate: row.settleDate ? formatDateUtc(row.settleDate) : null,
    action: row.action,
    fundCode: row.fundCode,
    fundName: row.fundName ?? row.fundCode,
    securityId: row.securityId ?? null,
    variant: row.variant,
    variantLabel: exchangeFundVariantLabel(row.variant),
    cashAccountId: row.cashAccountId,
    cashAccountLabel: cashCells.get(row.cashAccountId ?? "")?.label ?? "",
    cashAccountTitle: cashCells.get(row.cashAccountId ?? "")?.title ?? "",
    quantity: row.quantity == null ? null : toNumber(row.quantity),
    price: row.price == null ? null : toNumber(row.price),
    grossAmount: toNumber(row.grossAmount),
    netAmount: row.netAmount == null ? null : toNumber(row.netAmount),
    fee: totalFee(row),
    realizedProfit: row.realizedProfit == null ? null : toNumber(row.realizedProfit),
    note: row.note ?? "",
    cashEntryId: row.cashEntryId,
    source: row.source,
  }));

  return { holdings, entries, totals };
}
