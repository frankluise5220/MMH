import { FundSubtype } from "@prisma/client";

import { prisma } from "@/lib/db/prisma";
import { toNumber } from "@/lib/date-utils";
import { normalizeFundUnitsDecimals, roundFundUnits } from "@/lib/fund/unit-precision";

const MONEY_EPS = 0.005;
const UNITS_EPS = 0.000001;

type WealthPositionEntryLike = {
  id: string;
  cashEntryId?: string | null;
  productKey: string | null;
  action: FundSubtype | string | null;
  tradeDate: Date | string | null;
  createdAt: Date | string | null;
  grossAmount: unknown;
  arrivalAmount?: unknown | null;
  units?: unknown | null;
  nav?: unknown | null;
  interest?: unknown | null;
  fee?: unknown | null;
};

type WealthBucket = {
  cost: number;
  units: number;
  cycleHasUnits: boolean;
  historicalProfit: number;
};

type WealthPositionCalcResult = {
  holdings: Map<string, WealthBucket>;
  realizedProfitByTransactionId: Map<string, number>;
};

function roundMoney(value: number) {
  return Number(value.toFixed(2));
}

function absNum(value: unknown) {
  return Math.abs(toNumber(value));
}

function ymd(value: Date | string | null | undefined) {
  if (!value) return "";
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

function time(value: Date | string | null | undefined) {
  if (!value) return 0;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? 0 : d.getTime();
}

function isCashInAction(action: FundSubtype | string | null | undefined) {
  return action === FundSubtype.redeem || action === FundSubtype.switch_out || action === FundSubtype.dividend_cash;
}

/** 坏账核销：本金直接损失，无现金流动（债券收不回的部分）。 */
function isWriteOffAction(action: FundSubtype | string | null | undefined) {
  return action === FundSubtype.write_off;
}

function isDividendAction(action: FundSubtype | string | null | undefined) {
  return action === FundSubtype.dividend_cash;
}

/** 分红再投：净值恒 1，分红按 1:1 折成份额，成本不动、收益按已实现入账。 */
function isDividendReinvestAction(action: FundSubtype | string | null | undefined) {
  return action === FundSubtype.dividend_reinvest;
}

function netArrivalAmount(entry: WealthPositionEntryLike) {
  if (entry.arrivalAmount != null) return absNum(entry.arrivalAmount);
  const gross = absNum(entry.grossAmount);
  const fee = Math.max(0, toNumber(entry.fee));
  if (entry.interest != null) return Math.max(0, gross + toNumber(entry.interest) - fee);
  return gross;
}

export function calculateWealthCashDividendProfit(value: {
  arrivalAmount?: unknown | null;
  grossAmount?: unknown | null;
}) {
  const arrival = value.arrivalAmount == null ? null : absNum(value.arrivalAmount);
  return roundMoney(arrival ?? absNum(value.grossAmount));
}

function positiveNum(value: unknown) {
  const n = toNumber(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function inferWealthUnitNav(value: { nav?: unknown | null; grossAmount?: unknown | null; arrivalAmount?: unknown | null; units?: unknown | null }) {
  const nav = positiveNum(value.nav);
  if (nav != null) return nav;
  const units = positiveNum(value.units);
  if (units == null || units <= UNITS_EPS) return null;
  const amount = positiveNum(value.grossAmount) ?? positiveNum(value.arrivalAmount);
  if (amount == null) return null;
  return amount / units;
}

function fallbackNetProfit(entry: WealthPositionEntryLike) {
  const fee = Math.max(0, toNumber(entry.fee));
  if (entry.interest != null) return roundMoney(toNumber(entry.interest) - fee);
  if (fee > 0) return roundMoney(-fee);
  if (entry.arrivalAmount != null) {
    const principal = absNum(entry.grossAmount);
    return principal > MONEY_EPS ? roundMoney(absNum(entry.arrivalAmount) - principal) : 0;
  }
  return 0;
}

export function calculateWealthPositionsFromEntries(
  entries: WealthPositionEntryLike[],
  fundUnitsDecimals: number,
): WealthPositionCalcResult {
  const holdings = new Map<string, WealthBucket>();
  const realizedProfitByTransactionId = new Map<string, number>();
  const sorted = [...entries].sort((a, b) =>
    ymd(a.tradeDate).localeCompare(ymd(b.tradeDate)) ||
    time(a.createdAt) - time(b.createdAt) ||
    a.id.localeCompare(b.id),
  );

  for (const entry of sorted) {
    const productKey = entry.productKey?.trim();
    if (!productKey) continue;
    const action = entry.action ?? FundSubtype.buy;
    const gross = absNum(entry.grossAmount);
    const units = entry.units == null ? null : roundFundUnits(absNum(entry.units), fundUnitsDecimals);
    const bucket = holdings.get(productKey) ?? { cost: 0, units: 0, cycleHasUnits: false, historicalProfit: 0 };

    if (isDividendAction(action)) {
      const profit = calculateWealthCashDividendProfit(entry);
      bucket.historicalProfit += profit;
      realizedProfitByTransactionId.set(entry.id, profit);
      holdings.set(productKey, bucket);
      continue;
    }

    if (isDividendReinvestAction(action)) {
      const nav = inferWealthUnitNav(entry) ?? 1;
      const profit = roundMoney((units ?? 0) * nav || (positiveNum(entry.interest) ?? 0));
      if (units != null && units > UNITS_EPS) {
        bucket.cycleHasUnits = true;
        bucket.units = roundFundUnits(bucket.units + units, fundUnitsDecimals);
      }
      // 再投/结转金额计入成本（份额与成本同增）：否则赎回时会把同一笔分红再算一次收益。
      bucket.cost = roundMoney(bucket.cost + profit);
      bucket.historicalProfit = roundMoney(bucket.historicalProfit + profit);
      realizedProfitByTransactionId.set(entry.id, profit);
      holdings.set(productKey, bucket);
      continue;
    }

    if (isWriteOffAction(action)) {
      const loss = gross;
      bucket.cost = Math.max(0, roundMoney(bucket.cost - loss));
      // 核销 = 已实现损失：计入历史收益的负项，持仓余额同步扣减。
      bucket.historicalProfit = roundMoney(bucket.historicalProfit - loss);
      realizedProfitByTransactionId.set(entry.id, roundMoney(-loss));
      if (bucket.cycleHasUnits && (bucket.units <= UNITS_EPS || bucket.cost <= MONEY_EPS)) {
        bucket.cost = 0;
        bucket.units = 0;
        bucket.cycleHasUnits = false;
      }
      holdings.set(productKey, bucket);
      continue;
    }

    if (!isCashInAction(action)) {
      if (units != null && units > UNITS_EPS) {
        bucket.cycleHasUnits = true;
        bucket.units = roundFundUnits(bucket.units + units, fundUnitsDecimals);
      }
      const buyUnitNav = inferWealthUnitNav(entry);
      const unitCost = units != null && units > UNITS_EPS && buyUnitNav != null
        ? units * buyUnitNav
        : gross;
      bucket.cost = Math.max(0, roundMoney(bucket.cost + unitCost));
      holdings.set(productKey, bucket);
      continue;
    }

    const arrival = netArrivalAmount(entry);
    let costReduced = gross;
    if (units != null && units > UNITS_EPS && bucket.cycleHasUnits && bucket.units > UNITS_EPS) {
      costReduced = Math.min(bucket.cost, (bucket.cost / bucket.units) * units);
      bucket.units = Math.max(0, roundFundUnits(bucket.units - units, fundUnitsDecimals));
    } else if (units != null && units > UNITS_EPS) {
      bucket.units = Math.max(0, roundFundUnits(bucket.units - units, fundUnitsDecimals));
    }

    const redeemUnitNav = inferWealthUnitNav(entry);
    const calculatedProfit = units != null && units > UNITS_EPS && redeemUnitNav != null && costReduced > MONEY_EPS
      ? roundMoney((units * redeemUnitNav) - costReduced + toNumber(entry.interest) - Math.max(0, toNumber(entry.fee)))
      : units != null && units > UNITS_EPS
        ? roundMoney(arrival - costReduced)
        : fallbackNetProfit(entry);
    if (calculatedProfit != null) {
      bucket.historicalProfit += calculatedProfit;
      realizedProfitByTransactionId.set(entry.id, calculatedProfit);
    }

    bucket.cost = Math.max(0, roundMoney(bucket.cost - costReduced));
    if (bucket.cycleHasUnits && (bucket.units <= UNITS_EPS || bucket.cost <= MONEY_EPS)) {
      bucket.cost = 0;
      bucket.units = 0;
      bucket.cycleHasUnits = false;
    }
    holdings.set(productKey, bucket);
  }

  return { holdings, realizedProfitByTransactionId };
}

export async function recalcWealthPositions(accountId: string) {
  const account = await prisma.account.findUnique({
    where: { id: accountId },
    select: { id: true, kind: true, investProductType: true, fundUnitsDecimals: true },
  });
  if (!account || account.kind !== "investment") return;
  const isBond = account.investProductType === "bond";
  if (!isBond && account.investProductType !== "wealth" && account.investProductType !== "advisor") return;

  const fundUnitsDecimals = normalizeFundUnitsDecimals(account.fundUnitsDecimals, 2);
  const commonSelect = {
    id: true,
    cashEntryId: true,
    productName: true,
    action: true,
    tradeDate: true,
    createdAt: true,
    grossAmount: true,
    arrivalAmount: true,
    interest: true,
    fee: true,
  } as const;

  // 债券与理财各有独立交易表：债券走 bond_transactions（无份额/净值），理财走 wealth_transactions。
  const rows = isBond
    ? (
        await prisma.bondTransaction.findMany({
          where: { accountId, deletedAt: null },
          orderBy: [{ tradeDate: "asc" }, { createdAt: "asc" }],
          select: { ...commonSelect, bondProductId: true },
        })
      ).map((row) => ({ ...row, productKey: row.bondProductId ?? null, units: null, nav: null }))
    : (
        await prisma.wealthTransaction.findMany({
          where: { accountId, deletedAt: null },
          orderBy: [{ tradeDate: "asc" }, { createdAt: "asc" }],
          select: { ...commonSelect, wealthProductId: true, units: true, nav: true },
        })
      ).map((row) => ({ ...row, productKey: row.wealthProductId ?? null }));

  const calc = calculateWealthPositionsFromEntries(
    rows.map((row) => ({
      id: row.id,
      cashEntryId: row.cashEntryId,
      productKey: row.productKey ?? row.productName ?? null,
      action: row.action,
      tradeDate: row.tradeDate,
      createdAt: row.createdAt,
      grossAmount: row.grossAmount,
      arrivalAmount: row.arrivalAmount,
      units: row.units,
      nav: row.nav,
      interest: row.interest,
      fee: row.fee,
    })),
    fundUnitsDecimals,
  );

  for (const row of rows) {
    const action = row.action;
    // write_off 的已实现损失（=-核销额）、dividend_reinvest 的已实现收益也要回写，与 redeem/dividend 同等地位。
    if (!isCashInAction(action) && !isWriteOffAction(action) && !isDividendReinvestAction(action)) continue;
    const realizedProfit = calc.realizedProfitByTransactionId.get(row.id) ?? null;
    if (isBond) {
      await prisma.bondTransaction.update({
        where: { id: row.id },
        data: { realizedProfit },
      });
    } else {
      await prisma.wealthTransaction.update({
        where: { id: row.id },
        data: { realizedProfit },
      });
    }
    if (row.cashEntryId) {
      await prisma.txRecord.updateMany({
        where: { id: row.cashEntryId },
        data: { realizedProfit },
      });
    }
  }
}
