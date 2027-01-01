/**
 * Investment balance and holding display-layer calculations.
 *
 * Display-layer rule: fund display data is read from FundHolding, stocks from
 * StockHolding, and precious metals from PreciousMetalHolding. Each asset type
 * keeps its own data source so stocks/metals are never mixed into fund holdings.
 * Reading here never triggers recalculation, avoiding duplicate computation.
 */

import { prisma } from "@/lib/db/prisma";
import { cache } from "react";
import { formatDateUtc, toNumber, todayDateBusinessYmd } from "@/lib/date-utils";
import { AccountKind, FundCashFlowKind, FundSubtype, StockTransactionAction } from "@prisma/client";
import type { HouseholdContext } from "@/lib/server/household-scope";
import { getEffectiveLatestFundNavMap } from "@/lib/fund/navCache";
import { getFundProfileNameMap, normalizeFundDisplayName } from "@/lib/fund/fundProfile";
import { loadFutureFundProfits, futureConfirmHoldingKey, loadFutureConfirmedBuyMap, loadFutureConfirmedRedeemMap } from "@/lib/fund/future-confirm";
import { deriveClosedCycles } from "@/lib/fund/closed-cycles";
import { derivePositionCycles } from "@/lib/invest/position-cycles";
import { MONEY_FUND_NAV } from "@/lib/fund/moneyFund";
import { isPureInvestmentAccount } from "@/lib/account-kind-utils";
import { isWealthLikeProductType } from "@/lib/investment-config";
import { getMaintainedAccountBalances } from "@/lib/server/account-balance";
import { resolveStockFundingAccount } from "@/lib/server/brokerage-cash-account";
import { resolveHouseholdTimeZone } from "@/lib/server/business-time-zone";
import { optionalPrismaFindMany } from "@/lib/server/optional-prisma-delegate";

export type InvestBalanceDetail = {
  marketValue: number;
  totalCost: number;
  floatingPnL: number;
  fundRealizedProfit?: number;
      /**
       * 货币基金单列口径。货基市值 = 份额 × 1，成本只记本金；收益按日结转进份额，
       * 已在 `historicalProfit` 里作为已实现收益入账，所以这里的 `floatingPnL`
       * （= 市值 − 本金）是累计结转收益，展示层要归到已实现收益，别再当浮盈叠加。
       */
  moneyFund?: {
    marketValue: number;
    totalCost: number;
    floatingPnL: number;
  };
};

/** Position detail display row — generated directly from the fundHolding table. */
export type PositionDisplayRow = {
  fundCode: string;
  accountId?: string | null;
  stockCode?: string | null;
  market?: string | null;
  securityId?: string | null;
  wealthProductId?: string | null;
  propertyAssetId?: string | null;
  /** 贵金属按「品种 + 单位」区分持仓；展示层用它把交易归到具体持仓上。 */
  metalUnitId?: string | null;
  assetType?: string | null;
  attributes?: unknown | null;
  propertyType?: string | null;
  address?: string | null;
  status?: string | null;
  purchasePrice?: number | null;
  note?: string | null;
  name: string;
  holdingDate: string;
  units: number;
  hasUnits?: boolean;
  avgCost: number;
  cost: number;
  nav: number | null;
  navDate: string;
  marketValue: number;
  floatingPnL: number;
  floatingPnLRate: number;
  /**
   * 约定的年化收益率（百分数）。优先取买入交易行上用户填写的年化，
   * 缺省回退产品主数据；两者都没有时为 null。
   */
  annualRate?: number | null;
  pendingCost: number;
  historicalProfit: number;
};

type ClearedPositionRow = {
  fundCode: string;
  /** 贵金属按「品种 + 单位」清仓，同品种不同单位要能区分成两行。 */
  metalUnitId?: string | null;
  accountId?: string | null;
  stockCode?: string | null;
  market?: string | null;
  securityId?: string | null;
  wealthProductId?: string | null;
  propertyAssetId?: string | null;
  name: string;
  units?: number;
  avgCost?: number;
  cost?: number;
  nav?: number | null;
  navDate?: string;
  marketValue?: number;
  floatingPnL?: number;
  floatingPnLRate?: number;
  historicalProfit: number;
  totalInvested: number;
  returnRate: number;
  firstBuyDate: string;
  clearedDate: string;
  totalBuyAmount: number;
  totalRedeemAmount: number;
  /** 赎回时用户填写的年化收益率（百分数）；只有走计算兜底时为空。 */
  annualRate?: number | null;
  /** 固定资产「历史持有」：子类型筛选与状态展示需要，其他产品不写这两个字段。 */
  assetType?: string | null;
  status?: string | null;
};

type PositionDisplayResult = {
  positions: PositionDisplayRow[];
  clearedPositions: ClearedPositionRow[];
  totalMarketValue: number;
  totalCost: number;
  positionHistoricalProfit: number;
  clearedHistoricalProfit: number;
  totalHistoricalProfit: number;
  cashBalance?: number;
  cashAccountId?: string | null;
  cashAccountName?: string | null;
  totalAssetValue?: number;
};

type PropertyAssetDisplayRow = {
  id: string;
  accountId: string;
  mortgageLoanAccountId?: string | null;
  name: string;
  status: string | null;
  assetType?: string | null;
  propertyType?: string | null;
  address?: string | null;
  attributes?: unknown | null;
  purchaseDate?: Date | null;
  purchasePrice?: unknown | null;
  cost: unknown;
  marketValue: unknown;
  // 已售/已处置资产的累计折旧（终止时结算落库）。历史持有的已实现盈亏 = 回收 − 账面净值，
  // 少了这一列就会把折损过的资产按全额成本算亏损。
  accumulatedDepreciation?: unknown | null;
  latestValuationDate?: Date | null;
  note?: string | null;
  createdAt?: Date;
};

function isCashInSubtype(subtype: FundSubtype | string | null | undefined) {
  return subtype === FundSubtype.redeem || subtype === FundSubtype.switch_out || subtype === FundSubtype.dividend_cash;
}

function isDividendSubtype(subtype: FundSubtype | string | null | undefined) {
  return subtype === FundSubtype.dividend_cash;
}

/** 分红再投：净值恒 1，按 1:1 增加份额并计入已实现收益，本金与成本不动。 */
function isDividendReinvestSubtype(subtype: FundSubtype | string | null | undefined) {
  return subtype === FundSubtype.dividend_reinvest;
}

function wealthProfitFromParts(params: {
  realizedProfit?: unknown;
  interest?: unknown;
  fee?: unknown;
}) {
  if (params.realizedProfit != null) return toNumber(params.realizedProfit);
  return toNumber(params.interest) - toNumber(params.fee);
}

function wealthDisplayCode(productName: string, productId?: string | null) {
  return productId || productName;
}

function roundMoney(value: number) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function holdingKey(accountId: string, fundCode: string) {
  return futureConfirmHoldingKey(accountId, fundCode);
}

function dateOnlyString(value: Date | null | undefined) {
  return value ? value.toISOString().slice(0, 10) : "";
}

function stockFeeTotal(row: {
  fee?: unknown;
  commission?: unknown;
  stampTax?: unknown;
  transferFee?: unknown;
  exchangeFee?: unknown;
  regulatoryFee?: unknown;
  otherFee?: unknown;
}) {
  return toNumber(row.fee) +
    toNumber(row.commission) +
    toNumber(row.stampTax) +
    toNumber(row.transferFee) +
    toNumber(row.exchangeFee) +
    toNumber(row.regulatoryFee) +
    toNumber(row.otherFee);
}

function stockSellProceeds(row: { grossAmount?: unknown; netAmount?: unknown; fee?: unknown; commission?: unknown; stampTax?: unknown; transferFee?: unknown; exchangeFee?: unknown; regulatoryFee?: unknown; otherFee?: unknown }) {
  const grossAmount = Math.abs(toNumber(row.grossAmount));
  const netAmount = row.netAmount == null ? null : Math.abs(toNumber(row.netAmount));
  return netAmount ?? Math.max(0, grossAmount - stockFeeTotal(row));
}

function displayPendingAmount(row: {
  grossAmount: unknown;
  refundAmount: unknown;
  cashFlows: Array<{ kind: FundCashFlowKind | string; amount: unknown }>;
}) {
  const gross = Math.abs(toNumber(row.grossAmount));
  const refundByRow = Math.abs(toNumber(row.refundAmount));
  const refundByFlows = row.cashFlows
    .filter((flow) => flow.kind === FundCashFlowKind.refund_in)
    .reduce((sum, flow) => sum + Math.abs(toNumber(flow.amount)), 0);
  return Math.max(0, gross - Math.max(refundByRow, refundByFlows));
}

function isMissingStockHoldingsTableError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("stock_holdings") && (
    message.includes("does not exist") ||
    message.includes("not exist") ||
    message.includes("P2021")
  );
}

function indexHoldings<T extends { accountId: string }>(rows: readonly T[]) {
  const byId = new Map<string, T[]>();
  for (const row of rows) {
    const bucket = byId.get(row.accountId);
    if (bucket) bucket.push(row);
    else byId.set(row.accountId, [row]);
  }
  return byId;
}

async function loadStockHoldingsForInvestSummary(accountIds: string[]) {
  if (accountIds.length === 0) return [];
  try {
    return await prisma.stockHolding.findMany({
      where: { accountId: { in: accountIds } },
    });
  } catch (error) {
    if (isMissingStockHoldingsTableError(error)) return [];
    throw error;
  }
}

async function loadPropertyAssetsForInvestSummary(accountIds: string[]) {
  if (accountIds.length === 0) return [];
  return optionalPrismaFindMany<PropertyAssetDisplayRow>(
    prisma,
    "propertyAsset",
    {
      where: { accountId: { in: accountIds }, deletedAt: null },
      // The sidebar/overview summary only needs value fields. Keep this
      // query narrow so a newly added optional column cannot hide all fixed
      // assets while an older database is catching up.
      select: { accountId: true, status: true, cost: true, marketValue: true },
    },
    { tableNames: ["property_assets"] },
  );
}

async function loadPropertyAssetsForPositionDisplay(accountIds: string[], householdId?: string) {
  const ids = Array.from(new Set(accountIds.filter(Boolean)));
  if (ids.length === 0) return [];
  return optionalPrismaFindMany<PropertyAssetDisplayRow>(
    prisma,
    "propertyAsset",
    {
      where: { accountId: { in: ids }, ...(householdId ? { householdId } : {}), deletedAt: null },
      orderBy: [{ status: "asc" }, { latestValuationDate: "desc" }, { createdAt: "asc" }],
      // The fixed-asset table does not need every PropertyAsset column. Keep
      // this query narrow so a newly added optional column cannot hide all
      // positions while an older local database is catching up.
      // accumulatedDepreciation 是唯一例外的「新列」：已售/已处置资产的已实现盈亏
      // 必须按账面净值算（2026-11-15 折旧口径），缺了这列只能按全额成本算亏损。
      // 它随 20261115_add_fixed_asset_depreciation 一起下发（PG 迁移 / fnOS 与桌面
      // 的 addColumnIfMissing 三处齐备），不要在这里再加别的可选列。
      select: {
        id: true,
        accountId: true,
        name: true,
        status: true,
        assetType: true,
        propertyType: true,
        address: true,
        attributes: true,
        purchaseDate: true,
        purchasePrice: true,
        cost: true,
        marketValue: true,
        accumulatedDepreciation: true,
        latestValuationDate: true,
        note: true,
        createdAt: true,
      },
    },
    { tableNames: ["property_assets"] },
  );
}

function buildPropertyPositionDisplay(propertyAssets: PropertyAssetDisplayRow[]): PositionDisplayResult {
  const positions: PositionDisplayRow[] = propertyAssets
    .filter((asset) => asset.status !== "sold" && asset.status !== "disposed")
    .map((asset) => {
      const cost = toNumber(asset.cost);
      const marketValue = toNumber(asset.marketValue);
      const floatingPnL = marketValue - cost;
      return {
        fundCode: asset.id,
        accountId: asset.accountId,
        propertyAssetId: asset.id,
        mortgageLoanAccountId: asset.mortgageLoanAccountId ?? null,
        assetType: asset.assetType ?? null,
        // "fixed_asset" was an internal marker historically written into the
        // free-text propertyType field; it is not user-facing content.
        propertyType: asset.propertyType === "fixed_asset" ? null : (asset.propertyType ?? null),
        address: asset.address ?? null,
        attributes: asset.attributes ?? null,
        status: asset.status ?? "active",
        purchasePrice: asset.purchasePrice == null ? null : toNumber(asset.purchasePrice),
        note: asset.note ?? null,
        name: asset.name,
        holdingDate: asset.purchaseDate ? asset.purchaseDate.toISOString().slice(0, 10) : "",
        units: 0,
        hasUnits: false,
        avgCost: 0,
        cost,
        nav: null,
        navDate: asset.latestValuationDate ? asset.latestValuationDate.toISOString().slice(0, 10) : "",
        marketValue,
        floatingPnL,
        floatingPnLRate: cost > 0 ? floatingPnL / cost : 0,
        pendingCost: 0,
        historicalProfit: 0,
      };
    })
    .sort((a, b) => b.marketValue - a.marketValue || a.name.localeCompare(b.name));
  const clearedPositions: ClearedPositionRow[] = propertyAssets
    .filter((asset) => asset.status === "sold" || asset.status === "disposed")
    .map((asset) => {
      // 已售/已处置：回收金额 − 账面净值（成本 − 累计折旧）。没有折旧登记时
      // 累计折旧为 0，与旧口径完全一致。
      const cost = toNumber(asset.cost);
      const accumulated = Math.min(cost, Math.max(0, toNumber(asset.accumulatedDepreciation)));
      const netBookValue = Math.max(0, cost - accumulated);
      const marketValue = toNumber(asset.marketValue);
      const profit = marketValue - netBookValue;
      return {
        fundCode: asset.id,
        propertyAssetId: asset.id,
        name: asset.name,
        assetType: asset.assetType ?? null,
        status: asset.status ?? null,
        historicalProfit: profit,
        totalInvested: netBookValue,
        returnRate: netBookValue > 0 ? profit / netBookValue : 0,
        firstBuyDate: asset.purchaseDate ? asset.purchaseDate.toISOString().slice(0, 10) : "",
        clearedDate: asset.latestValuationDate ? asset.latestValuationDate.toISOString().slice(0, 10) : "",
        totalBuyAmount: netBookValue,
        totalRedeemAmount: marketValue,
      };
    });
  const totalMarketValue = positions.reduce((sum, row) => sum + row.marketValue, 0);
  const totalCost = positions.reduce((sum, row) => sum + row.cost, 0);
  const positionHistoricalProfit = positions.reduce((sum, row) => sum + row.historicalProfit, 0);
  const clearedHistoricalProfit = clearedPositions.reduce((sum, row) => sum + row.historicalProfit, 0);
  const totalHistoricalProfit = positionHistoricalProfit + clearedHistoricalProfit;
  return { positions, clearedPositions, totalMarketValue, totalCost, positionHistoricalProfit, clearedHistoricalProfit, totalHistoricalProfit };
}

async function loadDisplayPendingCostByHoldingKey(ctx: HouseholdContext, accountIds: string[]) {
  const result = new Map<string, number>();
  if (accountIds.length === 0) return result;

  const pendingRows = await prisma.fundTransaction.findMany({
    where: {
      ...ctx.hidFilter,
      fundAccountId: { in: accountIds },
      fundSubtype: FundSubtype.buy,
      deletedAt: null,
      OR: [
        { units: null },
        { units: { lte: 0 } },
      ],
    },
    select: {
      fundAccountId: true,
      fundCode: true,
      grossAmount: true,
      refundAmount: true,
      cashFlows: {
        select: { kind: true, amount: true },
      },
    },
  });

  for (const row of pendingRows) {
    if (!row.fundAccountId || !row.fundCode) continue;
    const key = holdingKey(row.fundAccountId, row.fundCode);
    result.set(key, roundMoney((result.get(key) ?? 0) + displayPendingAmount(row)));
  }

  return result;
}

const WEALTH_PRINCIPAL_EPS = 0.01;
const WEALTH_UNITS_EPS = 0.000001;

export function isWealthHoldingCleared(hasUnits: boolean, principal: number, units: number) {
  return hasUnits
    ? principal <= WEALTH_PRINCIPAL_EPS || units <= WEALTH_UNITS_EPS
    : principal <= WEALTH_PRINCIPAL_EPS;
}

export function resetWealthHoldingBucket(bucket: { principal?: number; units?: number; remaining?: number; remainingUnits?: number; cycleHasUnits: boolean }) {
  if ("principal" in bucket) bucket.principal = 0;
  if ("units" in bucket) bucket.units = 0;
  if ("remaining" in bucket) bucket.remaining = 0;
  if ("remainingUnits" in bucket) bucket.remainingUnits = 0;
  bucket.cycleHasUnits = false;
}

/**
 * Compute balance summaries for all investment accounts (display layer).
 *
 * Data source: fundHolding table (maintained by recalcFundPositions on write).
 * Does not call recalcFundPositions here, so reads never trigger a full
 * recalculation.
 */
export const computeInvestBalances = cache(
  async (ctx: HouseholdContext, accountIds?: readonly string[]): Promise<Map<string, InvestBalanceDetail>> => {
  const scopedIds = Array.from(new Set((accountIds ?? []).map((id) => String(id ?? "").trim()).filter(Boolean)));
  if (accountIds !== undefined && scopedIds.length === 0) return new Map();
  const accounts = await prisma.account.findMany({
    where: {
      kind: AccountKind.investment,
      ...ctx.hidFilter,
      ...(scopedIds.length > 0 ? { id: { in: scopedIds } } : {}),
    },
    select: { id: true, kind: true, investProductType: true },
  });
  const investIds = accounts.filter(isPureInvestmentAccount).map(a => a.id);
  if (investIds.length === 0) return new Map();

  const metalAccountIds = accounts
    .filter((account) => isPureInvestmentAccount(account) && account.investProductType === "metal")
    .map((account) => account.id);
  const wealthAccountIds = accounts
    .filter((account) => isPureInvestmentAccount(account) && isWealthLikeProductType(account.investProductType))
    .map((account) => account.id);
  const bondAccountIds = accounts
    .filter((account) => isPureInvestmentAccount(account) && account.investProductType === "bond")
    .map((account) => account.id);
  const stockAccountIds = accounts
    .filter((account) => isPureInvestmentAccount(account) && account.investProductType === "stock")
    .map((account) => account.id);
  const exchangeFundAccountIds = accounts
    .filter((account) => isPureInvestmentAccount(account) && account.investProductType === "exchange_fund")
    .map((account) => account.id);
  const propertyAccountIds = accounts
    .filter((account) => isPureInvestmentAccount(account) && account.investProductType === "property")
    .map((account) => account.id);
  const nonFundAccountIds = new Set([...metalAccountIds, ...wealthAccountIds, ...bondAccountIds, ...stockAccountIds, ...exchangeFundAccountIds, ...propertyAccountIds]);
  const fundAccountIds = investIds.filter((id) => !nonFundAccountIds.has(id));

  const allHoldings = fundAccountIds.length ? await prisma.fundHolding.findMany({
    where: { accountId: { in: fundAccountIds } },
  }) : [];
  const allMetalHoldings = metalAccountIds.length ? await prisma.preciousMetalHolding.findMany({
    where: { accountId: { in: metalAccountIds } },
  }) : [];
  const allWealthTransactions = wealthAccountIds.length ? await prisma.wealthTransaction.findMany({
    where: { accountId: { in: wealthAccountIds }, deletedAt: null },
    include: { WealthProduct: true },
  }) : [];
  const allBondTransactions = bondAccountIds.length ? await prisma.bondTransaction.findMany({
    where: { accountId: { in: bondAccountIds }, deletedAt: null },
    include: { BondProduct: true },
  }) : [];
  const allStockHoldings = await loadStockHoldingsForInvestSummary(stockAccountIds);
  const allExchangeFundHoldings = exchangeFundAccountIds.length > 0
    ? await prisma.exchangeFundHolding.findMany({ where: { accountId: { in: exchangeFundAccountIds } } })
    : [];
  const allPropertyAssets = await loadPropertyAssetsForInvestSummary(propertyAccountIds);

  const productTypeByAccountId = new Map(accounts.map((account) => [account.id, account.investProductType]));
  const holdingsByAccountId = indexHoldings(allHoldings);
  const metalById = indexHoldings(allMetalHoldings);
  const wealthById = indexHoldings(allWealthTransactions);
  const bondById = indexHoldings(allBondTransactions);
  const stockById = indexHoldings(allStockHoldings);
  const propertyById = indexHoldings(allPropertyAssets);
  const exchangeFundById = indexHoldings(allExchangeFundHoldings);

  const fundCodes = [...new Set(allHoldings.map(h => h.fundCode))];
  const displayPendingByHoldingKey = await loadDisplayPendingCostByHoldingKey(ctx, fundAccountIds);
  // 「确认日在不在未来」两侧都要看：买入要折回在途，赎回要把份额加回去（见 future-confirm）。
  const businessTodayKey = todayDateBusinessYmd(await resolveHouseholdTimeZone(ctx.householdId));
  // 确认日在未来的买入即使已带份额也不能算持仓，读取时统一转为在途金额。
  const futureConfirmedByHoldingKey = await loadFutureConfirmedBuyMap(fundAccountIds, businessTodayKey);
  // 反向补偿：未来确认日的赎回在写库时已扣份额，但钱还没到账，读的时候先加回来。
  const [futureRedeemByHoldingKey, futureProfits] = await Promise.all([
    loadFutureConfirmedRedeemMap(fundAccountIds, businessTodayKey),
    loadFutureFundProfits(ctx.householdId, fundAccountIds, businessTodayKey),
  ]);
  const latestNavByCode = new Map<string, { nav: number; date: string }>();
  if (fundCodes.length > 0) {
    const caches = await getEffectiveLatestFundNavMap(fundCodes);
    for (const [fundCode, c] of caches) {
      const d = c.navDate;
      const dateStr = `${String(d.getUTCMonth() + 1).padStart(2, "0")}.${String(d.getUTCDate()).padStart(2, "0")}`;
      latestNavByCode.set(fundCode, { nav: c.nav, date: dateStr });
    }
  }

  const result = new Map<string, InvestBalanceDetail>();

  for (const acctId of investIds) {
    const holdings = holdingsByAccountId.get(acctId) ?? [];
    let marketValue = 0;
    let totalCost = 0;
    let moneyMarketValue = 0;
    let moneyTotalCost = 0;
    let fundRealizedProfit = 0;

    for (const h of holdings) {
      const key = holdingKey(h.accountId, h.fundCode);
      fundRealizedProfit += toNumber(h.historicalProfit) - (futureProfits.get(key) ?? 0);
      const futureConfirmed = futureConfirmedByHoldingKey.get(key);
      // 确认日在未来的赎回：库里的份额和成本已经扣掉了，这里先按原样加回来。
      const futureRedeemUnits = futureRedeemByHoldingKey.get(holdingKey(h.accountId, h.fundCode))?.units ?? 0;
      const units = Math.max(0, toNumber(h.units) - (futureConfirmed?.units ?? 0) + futureRedeemUnits);
      const storedCost = toNumber(h.cost) + toNumber(h.avgCost) * futureRedeemUnits;
      const storedPending = toNumber(h.pendingCost);
      const pendingFromFutureConfirm = futureConfirmed?.cost ?? 0;
      const displayPending = (displayPendingByHoldingKey.get(holdingKey(h.accountId, h.fundCode)) ?? 0) + pendingFromFutureConfirm;
      const confirmedCost = Math.max(0, storedCost - storedPending - pendingFromFutureConfirm);
      const displayCost = confirmedCost + displayPending;
      const isMoneyFund = productTypeByAccountId.get(h.accountId) === "money";
      // 货基按面值 1 元/份计价：净值缓存里该代码的数字是每万份收益，绝不能当乘数。
      const navInfo = latestNavByCode.get(h.fundCode);
      const latestNav = isMoneyFund ? MONEY_FUND_NAV : navInfo?.nav ?? toNumber(h.nav ?? 0);
      const confirmedMV = latestNav > 0 && units > 0 ? units * latestNav : confirmedCost;
      const rowMarketValue = confirmedMV + displayPending;
      marketValue += rowMarketValue;
      totalCost += displayCost;
      if (isMoneyFund) {
        moneyMarketValue += rowMarketValue;
        moneyTotalCost += displayCost;
      }
    }

    const floatingPnL = marketValue - totalCost;
    result.set(acctId, {
      marketValue,
      totalCost,
      floatingPnL,
      ...(holdings.length ? { fundRealizedProfit } : {}),
      moneyFund: {
        marketValue: moneyMarketValue,
        totalCost: moneyTotalCost,
        floatingPnL: moneyMarketValue - moneyTotalCost,
      },
    });
  }

  for (const acctId of metalAccountIds) {
    const holdings = metalById.get(acctId) ?? [];
    const marketValue = holdings.reduce((sum, holding) => sum + toNumber(holding.marketValue), 0);
    const totalCost = holdings.reduce((sum, holding) => sum + toNumber(holding.cost), 0);
    result.set(acctId, { marketValue, totalCost, floatingPnL: marketValue - totalCost });
  }

  for (const acctId of [...wealthAccountIds, ...bondAccountIds]) {
    // 债券与理财各有独立交易表：债券读 bond_transactions，理财读 wealth_transactions。
    // 债券无份额/净值，映射成理财交易形状后复用同一套本金累计逻辑。
    const wealthRows = wealthById.get(acctId) ?? [];
    const acctTransactions = productTypeByAccountId.get(acctId) === "bond" ? (bondById.get(acctId) ?? []).map(row => ({
      ...row, wealthProductId: row.bondProductId, units: null, nav: null,
    })) : wealthRows;
    const buckets = new Map<string, { principal: number; units: number; cycleHasUnits: boolean }>();
    const events: Array<{
      key: string;
      date: string;
      createdAt: Date;
      action: "buy" | "cash_in" | "dividend";
      principalDelta: number;
      units: number | null;
    }> = [];

    // Manual NAV (unit value) entered by the user per wealth product, keyed the
    // same way as the holding buckets so market value follows the manual NAV.
    const wealthManualNavByKey = new Map<string, number>();
    for (const row of wealthRows) {
      const wp = row.WealthProduct;
      if (!wp || wp.manualNav == null) continue;
      const nav = toNumber(wp.manualNav);
      if (!Number.isFinite(nav) || nav <= 0) continue;
      const key = row.wealthProductId ?? row.productName ?? `wealth:${row.id}`;
      if (!wealthManualNavByKey.has(key)) wealthManualNavByKey.set(key, nav);
    }

    for (const row of acctTransactions) {
      const isReinvest = row.action === FundSubtype.dividend_reinvest;
      const gross = isReinvest
        ? Math.abs(toNumber(row.units)) * (toNumber(row.nav) || 1)
        : Math.abs(toNumber(row.grossAmount));
      const productKey = row.wealthProductId ?? row.productName ?? `wealth:${row.id}`;
      events.push({
        key: productKey,
        date: row.tradeDate.toISOString().slice(0, 10),
        createdAt: row.createdAt,
        action: isDividendSubtype(row.action) ? "dividend" : isCashInSubtype(row.action) ? "cash_in" : "buy",
        principalDelta: isCashInSubtype(row.action) ? -gross : gross,
        units: row.units == null ? null : Math.abs(toNumber(row.units)),
      });
    }
    events.sort((a, b) => a.date.localeCompare(b.date) || a.createdAt.getTime() - b.createdAt.getTime() || a.key.localeCompare(b.key));
    for (const event of events) {
      if (event.action === "dividend") continue;
      const bucket = buckets.get(event.key) ?? { principal: 0, units: 0, cycleHasUnits: false };
      if (event.action === "cash_in") {
        bucket.principal += event.principalDelta;
        if (event.units != null) {
          bucket.cycleHasUnits = true;
          bucket.units -= event.units;
        }
        const cleared = isWealthHoldingCleared(bucket.cycleHasUnits, bucket.principal, bucket.units);
        if (cleared) {
          resetWealthHoldingBucket(bucket);
        }
      } else {
        if (event.units != null) {
          bucket.cycleHasUnits = true;
          bucket.units += event.units;
        }
        bucket.principal += event.principalDelta;
      }
      buckets.set(event.key, bucket);
    }
    let totalCost = 0;
    let marketValue = 0;
    for (const [key, bucket] of buckets.entries()) {
      const principal = isWealthHoldingCleared(bucket.cycleHasUnits, bucket.principal, bucket.units)
        ? 0
        : Math.max(0, Number(bucket.principal.toFixed(2)));
      totalCost += principal;
      const manualNav = bucket.cycleHasUnits && bucket.units > 0 ? (wealthManualNavByKey.get(key) ?? null) : null;
      marketValue += manualNav != null && bucket.units > 0
        ? roundMoney(bucket.units * manualNav)
        : principal;
    }
    totalCost = Number(totalCost.toFixed(2));
    marketValue = Number(marketValue.toFixed(2));
    result.set(acctId, { marketValue, totalCost, floatingPnL: Number((marketValue - totalCost).toFixed(2)) });
  }

  for (const acctId of stockAccountIds) {
    // 股票账户只代表持仓：市值 / 成本都按未清仓的 StockHolding 汇总，
    // 与股票视图表格里的「市值 / 成本」列同源同口径（2026-12-09 用户报障：
    // 表头 ¥15,283,349.26、表里市值合计 ¥118,109.52）。
    // 不能再叠加 Account.balance：那是账户流水折叠出来的历史残值，
    // 证券现金另有同券商的「证券资金账户」独立记账，叠进来既不等于持仓市值、
    // 也会和资金账户重复计入净资产。
    const holdings = (stockById.get(acctId) ?? []).filter(holding => toNumber(holding.quantity) > 0.000001);
    const marketValue = holdings.reduce((sum, holding) => sum + toNumber(holding.marketValue), 0);
    const totalCost = holdings.reduce((sum, holding) => sum + toNumber(holding.cost), 0);
    result.set(acctId, { marketValue, totalCost, floatingPnL: marketValue - totalCost });
  }

  for (const acctId of propertyAccountIds) {
    const assets = (propertyById.get(acctId) ?? []).filter(asset => asset.status !== "sold" && asset.status !== "disposed");
    const marketValue = assets.reduce((sum, asset) => sum + toNumber(asset.marketValue), 0);
    const totalCost = assets.reduce((sum, asset) => sum + toNumber(asset.cost), 0);
    result.set(acctId, { marketValue, totalCost, floatingPnL: marketValue - totalCost });
  }

  // 场内基金与股票同一口径：只按未清仓持仓的市值/成本汇总，不叠加 Account.balance。
  for (const acctId of exchangeFundAccountIds) {
    const holdings = (exchangeFundById.get(acctId) ?? []).filter(holding => toNumber(holding.quantity) > 0.000001);
    const marketValue = holdings.reduce((sum, holding) => sum + toNumber(holding.marketValue), 0);
    const totalCost = holdings.reduce((sum, holding) => sum + toNumber(holding.cost), 0);
    result.set(acctId, { marketValue, totalCost, floatingPnL: marketValue - totalCost });
  }

  return result;
},
);

/**
 * Compute position detail display data for a single investment account (display layer).
 *
 * Data sources: fund accounts read FundHolding + FundNavCache; stock accounts
 * read StockHolding; precious-metal accounts read PreciousMetalHolding.
 * No longer accumulates entry by entry, keeping numbers consistent with the
 * Sidebar/invest pages.
 */
/** Cached version: does not recompute twice within the same HTTP request. */
export const computePositionDisplay = cache(
  async (
    ctx: HouseholdContext,
    accountId: string,
  ): Promise<PositionDisplayResult> => {
  const account = await prisma.account.findFirst({
    where: { id: accountId, ...ctx.hidFilter },
    select: { investProductType: true, institutionId: true, groupId: true, currency: true },
  });
  if (!account) {
    return { positions: [], clearedPositions: [], totalMarketValue: 0, totalCost: 0, positionHistoricalProfit: 0, clearedHistoricalProfit: 0, totalHistoricalProfit: 0 };
  }

  if (account.investProductType === "property") {
    const propertyAssets = await loadPropertyAssetsForPositionDisplay([accountId], ctx.householdId);
    return buildPropertyPositionDisplay(propertyAssets);
  }

  if (account.investProductType === "stock") {
    const stockHoldings = await prisma.stockHolding.findMany({
      where: { accountId, householdId: ctx.householdId },
      orderBy: [{ market: "asc" }, { stockCode: "asc" }],
      include: { StockSecurity: { select: { stockName: true } } },
    });
    const mapStockHolding = (holding: (typeof stockHoldings)[number]): PositionDisplayRow => {
      const quantity = toNumber(holding.quantity);
      const cost = toNumber(holding.cost);
      const latestPrice = holding.latestPrice != null ? toNumber(holding.latestPrice) : null;
      const marketValue = toNumber(holding.marketValue);
      const floatingPnL = marketValue - cost;
      return {
        fundCode: `${holding.market}:${holding.stockCode}`,
        accountId: holding.accountId,
        stockCode: holding.stockCode,
        market: holding.market,
        securityId: holding.securityId,
        // 名字优先认 StockSecurity；持仓行的 stockName 是历史快照，仅资料库缺行时兜底。
        name: holding.StockSecurity?.stockName?.trim() || holding.stockName?.trim() || holding.stockCode,
        holdingDate: "",
        units: quantity,
        avgCost: toNumber(holding.avgCost),
        cost,
        nav: latestPrice,
        navDate: dateOnlyString(holding.latestPriceDate),
        marketValue,
        floatingPnL,
        floatingPnLRate: cost > 0 ? floatingPnL / cost : 0,
        pendingCost: 0,
        historicalProfit: toNumber(holding.historicalProfit),
      };
    };
    const positions = stockHoldings
      .filter((holding) => toNumber(holding.quantity) > 0.000001)
      .map(mapStockHolding);
    const clearedHoldings = stockHoldings.filter((holding) => toNumber(holding.quantity) <= 0.000001);
    const clearedSecurityIds = Array.from(
      new Set(clearedHoldings.map((holding) => holding.securityId).filter((securityId): securityId is string => Boolean(securityId))),
    );
    const clearedStats = new Map<string, { firstBuyDate: string; clearedDate: string; totalBuyAmount: number; totalRedeemAmount: number }>();
    // 只在有已清仓标的时读流水，同时供「按轮重放」与「缺数量时的按产品聚合兜底」使用。
    const clearedTransactions = clearedSecurityIds.length > 0
      ? await prisma.stockTransaction.findMany({
        where: {
          householdId: ctx.householdId,
          stockAccountId: accountId,
          deletedAt: null,
          securityId: { in: clearedSecurityIds },
        },
        select: {
          securityId: true,
          action: true,
          tradeDate: true,
          createdAt: true,
          quantity: true,
          grossAmount: true,
          netAmount: true,
          fee: true,
          commission: true,
          stampTax: true,
          transferFee: true,
          exchangeFee: true,
          regulatoryFee: true,
          otherFee: true,
        },
        orderBy: [{ tradeDate: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      })
      : [];
    for (const row of clearedTransactions) {
      if (!row.securityId) continue;
      const stats = clearedStats.get(row.securityId) ?? {
        firstBuyDate: "",
        clearedDate: "",
        totalBuyAmount: 0,
        totalRedeemAmount: 0,
      };
      const tradeDate = dateOnlyString(row.tradeDate);
      if (row.action === StockTransactionAction.buy) {
        if (!stats.firstBuyDate || tradeDate < stats.firstBuyDate) stats.firstBuyDate = tradeDate;
        stats.totalBuyAmount += Math.abs(toNumber(row.grossAmount)) + stockFeeTotal(row);
      } else if (row.action === StockTransactionAction.sell) {
        stats.clearedDate = tradeDate || stats.clearedDate;
        stats.totalRedeemAmount += stockSellProceeds(row);
      } else if (row.action === StockTransactionAction.merge_share) {
        stats.clearedDate = tradeDate || stats.clearedDate;
      }
      clearedStats.set(row.securityId, stats);
    }

    /**
     * 清仓记录按「轮」产出：同一只股票清仓后又买、再清仓，就是两条记录。
     * 用数量重放（与 recalcStockPositions 同一套加减规则：买入/送股/拆股为加，
     * 卖出/并股为减），数量归零那一笔的交易日即清仓日。
     */
    const stockCycles = derivePositionCycles(
      clearedTransactions
        .filter((row) => row.securityId)
        .map((row) => {
          const quantity = row.quantity != null ? Math.abs(toNumber(row.quantity)) : null;
          const tradeDate = dateOnlyString(row.tradeDate);
          const base = {
            key: String(row.securityId),
            date: tradeDate,
            order: row.createdAt.getTime(),
          };
          if (row.action === StockTransactionAction.buy) {
            return { ...base, delta: quantity, invest: Math.abs(toNumber(row.grossAmount)) + stockFeeTotal(row) };
          }
          if (row.action === StockTransactionAction.sell) {
            return { ...base, delta: quantity == null ? null : -quantity, redeem: stockSellProceeds(row) };
          }
          // 送股 / 拆股只增数量、不带成本，也不产生现金流。
          if (row.action === StockTransactionAction.bonus_share || row.action === StockTransactionAction.split_share) {
            return { ...base, delta: quantity, invest: 0 };
          }
          if (row.action === StockTransactionAction.merge_share) {
            return { ...base, delta: quantity == null ? null : -quantity };
          }
          // 分红与退税是纯现金回收；费用调整属于成本增项。
          if (row.action === StockTransactionAction.dividend || row.action === StockTransactionAction.tax_refund) {
            return { ...base, delta: null, redeem: row.netAmount != null ? toNumber(row.netAmount) : Math.max(0, toNumber(row.grossAmount) - stockFeeTotal(row)) };
          }
          if (row.action === StockTransactionAction.fee_adjustment || row.action === StockTransactionAction.tax_adjustment) {
            return { ...base, delta: null, invest: Math.abs(row.netAmount != null ? toNumber(row.netAmount) : toNumber(row.grossAmount)) };
          }
          return { ...base, delta: null };
        }),
    );
    const stockCyclesBySecurityId = new Map<string, typeof stockCycles>();
    for (const cycle of stockCycles) {
      const list = stockCyclesBySecurityId.get(cycle.key);
      if (list) list.push(cycle);
      else stockCyclesBySecurityId.set(cycle.key, [cycle]);
    }

    const clearedPositions: ClearedPositionRow[] = [];
    for (const holding of clearedHoldings) {
      const row = mapStockHolding(holding);
      const cycles = holding.securityId ? stockCyclesBySecurityId.get(holding.securityId) ?? [] : [];
      if (cycles.length > 0) {
        for (const cycle of cycles) {
          clearedPositions.push({
            fundCode: row.fundCode,
            accountId: row.accountId,
            stockCode: row.stockCode,
            market: row.market,
            securityId: row.securityId,
            name: row.name,
            units: row.units,
            avgCost: row.avgCost,
            cost: row.cost,
            nav: row.nav,
            navDate: row.navDate,
            marketValue: row.marketValue,
            floatingPnL: row.floatingPnL,
            floatingPnLRate: row.floatingPnLRate,
            historicalProfit: cycle.realizedProfit,
            totalInvested: cycle.totalInvestAmount,
            returnRate: cycle.returnRate,
            firstBuyDate: cycle.firstBuyDate,
            clearedDate: cycle.clearedDate,
            totalBuyAmount: cycle.totalInvestAmount,
            totalRedeemAmount: cycle.totalRedeemAmount,
          });
        }
        continue;
      }
      // 兜底：历史流水缺数量时无法重放，退回按产品聚合的一行，避免清仓记录凭空消失。
      const stats = clearedStats.get(holding.securityId);
      const totalInvested = roundMoney(stats?.totalBuyAmount ?? 0);
      const historicalProfit = roundMoney(row.historicalProfit);
      clearedPositions.push({
        fundCode: row.fundCode,
        accountId: row.accountId,
        stockCode: row.stockCode,
        market: row.market,
        securityId: row.securityId,
        name: row.name,
        units: row.units,
        avgCost: row.avgCost,
        cost: row.cost,
        nav: row.nav,
        navDate: row.navDate,
        marketValue: row.marketValue,
        floatingPnL: row.floatingPnL,
        floatingPnLRate: row.floatingPnLRate,
        historicalProfit,
        totalInvested,
        returnRate: totalInvested > 0 ? historicalProfit / totalInvested : 0,
        firstBuyDate: stats?.firstBuyDate ?? "",
        clearedDate: stats?.clearedDate ?? "",
        totalBuyAmount: totalInvested,
        totalRedeemAmount: roundMoney(stats?.totalRedeemAmount ?? 0),
      });
    }
    clearedPositions.sort((left, right) => {
      const dateCompare = (right.clearedDate || "").localeCompare(left.clearedDate || "");
      if (dateCompare !== 0) return dateCompare;
      return left.fundCode.localeCompare(right.fundCode);
    });
    const totalMarketValue = positions.reduce((sum, row) => sum + row.marketValue, 0);
    const totalCost = positions.reduce((sum, row) => sum + row.cost, 0);
    const positionHistoricalProfit = positions.reduce((sum, row) => sum + row.historicalProfit, 0);
    const clearedHistoricalProfit = clearedPositions.reduce((sum, row) => sum + row.historicalProfit, 0);
    const totalHistoricalProfit = positionHistoricalProfit + clearedHistoricalProfit;
    // 资金余额跟着这只股票账户实际记账用的资金账户走，不能按机构猜第一个：
    // 用户换过资金账户后，猜出来的账户余额是静止的，看起来就像记账没生效。
    const brokerageCashAccount = await resolveStockFundingAccount(prisma, {
      id: accountId,
      householdId: ctx.householdId,
      groupId: account.groupId,
      institutionId: account.institutionId,
      currency: account.currency,
    });
    const cashAccountId = brokerageCashAccount?.id ?? accountId;
    const stockCashBalanceMap = await getMaintainedAccountBalances(
      [{
        id: cashAccountId,
        kind: brokerageCashAccount?.kind ?? AccountKind.investment,
        investProductType: brokerageCashAccount?.investProductType ?? "stock",
      }],
      ctx.hidFilter,
    );
    const cashBalance = stockCashBalanceMap.get(cashAccountId) ?? 0;
    return {
      positions,
      clearedPositions,
      totalMarketValue,
      totalCost,
      positionHistoricalProfit,
      clearedHistoricalProfit,
      totalHistoricalProfit,
      cashBalance,
      cashAccountId,
      cashAccountName: brokerageCashAccount?.name ?? null,
      totalAssetValue: totalMarketValue + cashBalance,
    };
  }

  if (account.investProductType === "metal") {
    const metalHoldings = await prisma.preciousMetalHolding.findMany({
      where: { accountId },
      orderBy: [{ PreciousMetalType: { name: "asc" } }, { PreciousMetalUnit: { name: "asc" } }],
      include: {
        PreciousMetalType: { select: { name: true } },
        PreciousMetalUnit: { select: { name: true } },
      },
    });
    const positions: PositionDisplayRow[] = metalHoldings
      .filter((holding) => toNumber(holding.quantity) > 0.000001)
      .map((holding) => {
        const quantity = toNumber(holding.quantity);
        const cost = toNumber(holding.cost);
        const unitPrice = holding.unitPrice != null ? toNumber(holding.unitPrice) : null;
        // 单价优先显示行情价（刷新得到），没有行情再退回最后一笔成交价。
        const latestPrice = holding.latestPrice != null && toNumber(holding.latestPrice) > 0
          ? toNumber(holding.latestPrice)
          : null;
        const marketValue = toNumber(holding.marketValue);
        const floatingPnL = marketValue - cost;
        return {
          fundCode: holding.metalTypeId,
          metalUnitId: holding.metalUnitId,
          // 名字只认 PreciousMetalType / PreciousMetalUnit；持仓行同名是历史快照。
          name: `${holding.PreciousMetalType?.name ?? holding.metalTypeName} · ${holding.PreciousMetalUnit?.name ?? holding.metalUnitName}`,
          holdingDate: "",
          units: quantity,
          avgCost: toNumber(holding.avgCost),
          cost,
          nav: latestPrice ?? unitPrice,
          navDate: holding.latestPriceDate ? formatDateUtc(holding.latestPriceDate) : "",
          marketValue,
          floatingPnL,
          floatingPnLRate: cost > 0 ? floatingPnL / cost : 0,
          pendingCost: 0,
          historicalProfit: toNumber(holding.historicalProfit),
        };
      });
    const totalMarketValue = positions.reduce((sum, row) => sum + row.marketValue, 0);
    const totalCost = positions.reduce((sum, row) => sum + row.cost, 0);
    const positionHistoricalProfit = positions.reduce((sum, row) => sum + row.historicalProfit, 0);
    // 归零的持仓行不会消失：recalcPreciousMetalPositions 对「交易回放中出现过的品种+单位」
    // 一律 upsert（quantity 可为 0、cost 归零、historicalProfit 保留累计已实现收益），
    // 所以「已清仓」不需要新表或新字段，删行只发生在回放中彻底不再出现的 key。
    const clearedHoldings = metalHoldings.filter((holding) => toNumber(holding.quantity) <= 0.000001);
    const clearedKeys = new Set(clearedHoldings.map((holding) => `${holding.metalTypeId}::${holding.metalUnitId}`));
    const clearedStats = new Map<string, { firstBuyDate: string; clearedDate: string; totalBuyAmount: number; totalRedeemAmount: number }>();
    // 与 recalcPreciousMetalPositions 同一口径回放交易：买入累计 |amount|，
    // 卖出 / 提取实物 / 转出累计 max(0, amount - fee)，最后一笔卖出日即清仓日。
    const clearedTransactions = clearedHoldings.length > 0
      ? await prisma.preciousMetalTransaction.findMany({
        where: {
          householdId: ctx.householdId,
          accountId,
          deletedAt: null,
          metalTypeId: { in: Array.from(new Set(clearedHoldings.map((holding) => holding.metalTypeId))) },
        },
        select: {
          metalTypeId: true,
          metalUnitId: true,
          action: true,
          tradeDate: true,
          createdAt: true,
          amount: true,
          fee: true,
          quantity: true,
        },
        orderBy: [{ tradeDate: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      })
      : [];
    for (const row of clearedTransactions) {
      const key = `${row.metalTypeId}::${row.metalUnitId}`;
      if (!clearedKeys.has(key)) continue;
      if (row.quantity == null || toNumber(row.quantity) <= 0) continue;
      const stats = clearedStats.get(key) ?? {
        firstBuyDate: "",
        clearedDate: "",
        totalBuyAmount: 0,
        totalRedeemAmount: 0,
      };
      const tradeDate = dateOnlyString(row.tradeDate);
      if (row.action === FundSubtype.redeem || row.action === FundSubtype.switch_out) {
        stats.clearedDate = tradeDate || stats.clearedDate;
        stats.totalRedeemAmount += Math.max(0, toNumber(row.amount) - (row.fee != null ? toNumber(row.fee) : 0));
      } else {
        if (!stats.firstBuyDate || tradeDate < stats.firstBuyDate) stats.firstBuyDate = tradeDate;
        stats.totalBuyAmount += Math.abs(toNumber(row.amount));
      }
      clearedStats.set(key, stats);
    }

    // 按「轮」重放：数量归零即一次清仓，同一品种+单位可以对清多次。
    const metalCycles = derivePositionCycles(
      clearedTransactions
        .filter((row) => row.quantity != null && toNumber(row.quantity) > 0)
        .map((row) => {
          const key = `${row.metalTypeId}::${row.metalUnitId}`;
          const quantity = toNumber(row.quantity);
          const base = { key, date: dateOnlyString(row.tradeDate), order: row.createdAt.getTime() };
          const fee = row.fee != null ? toNumber(row.fee) : 0;
          if (row.action === FundSubtype.redeem || row.action === FundSubtype.switch_out) {
            return { ...base, delta: -quantity, redeem: Math.max(0, toNumber(row.amount) - fee) };
          }
          return { ...base, delta: quantity, invest: Math.abs(toNumber(row.amount)) };
        }),
    );
    const metalCyclesByKey = new Map<string, typeof metalCycles>();
    for (const cycle of metalCycles) {
      const list = metalCyclesByKey.get(cycle.key);
      if (list) list.push(cycle);
      else metalCyclesByKey.set(cycle.key, [cycle]);
    }

    const clearedPositions: ClearedPositionRow[] = [];
    for (const holding of clearedHoldings) {
      const key = `${holding.metalTypeId}::${holding.metalUnitId}`;
      const name = `${holding.PreciousMetalType?.name ?? holding.metalTypeName} · ${holding.PreciousMetalUnit?.name ?? holding.metalUnitName}`;
      const cycles = metalCyclesByKey.get(key) ?? [];
      if (cycles.length > 0) {
        for (const cycle of cycles) {
          clearedPositions.push({
            fundCode: holding.metalTypeId,
            metalUnitId: holding.metalUnitId,
            accountId,
            name,
            units: 0,
            historicalProfit: cycle.realizedProfit,
            totalInvested: cycle.totalInvestAmount,
            returnRate: cycle.returnRate,
            firstBuyDate: cycle.firstBuyDate,
            clearedDate: cycle.clearedDate,
            totalBuyAmount: cycle.totalInvestAmount,
            totalRedeemAmount: cycle.totalRedeemAmount,
          });
        }
        continue;
      }
      // 兜底：流水缺数量时退回按产品聚合的一行，保证既有清仓记录不丢。
      const stats = clearedStats.get(key);
      const totalBuyAmount = roundMoney(stats?.totalBuyAmount ?? 0);
      const historicalProfit = roundMoney(toNumber(holding.historicalProfit));
      clearedPositions.push({
        fundCode: holding.metalTypeId,
        metalUnitId: holding.metalUnitId,
        accountId,
        name,
        units: 0,
        historicalProfit,
        totalInvested: totalBuyAmount,
        returnRate: totalBuyAmount > 0 ? historicalProfit / totalBuyAmount : 0,
        firstBuyDate: stats?.firstBuyDate ?? "",
        clearedDate: stats?.clearedDate ?? "",
        totalBuyAmount,
        totalRedeemAmount: roundMoney(stats?.totalRedeemAmount ?? 0),
      });
    }
    clearedPositions.sort((left, right) => {
      const dateCompare = (right.clearedDate || "").localeCompare(left.clearedDate || "");
      if (dateCompare !== 0) return dateCompare;
      return left.name.localeCompare(right.name);
    });
    const clearedHistoricalProfit = clearedPositions.reduce((sum, row) => sum + row.historicalProfit, 0);
    const totalHistoricalProfit = positionHistoricalProfit + clearedHistoricalProfit;
    return { positions, clearedPositions, totalMarketValue, totalCost, positionHistoricalProfit, clearedHistoricalProfit, totalHistoricalProfit };
  }

  if (account.investProductType === "wealth" || account.investProductType === "advisor" || account.investProductType === "bond") {
    // 债券读 bond_transactions（无份额/净值），理财读 wealth_transactions。
    const isBondAccount = account.investProductType === "bond";
    const rows = isBondAccount
      ? (
          await prisma.bondTransaction.findMany({
            where: { accountId, deletedAt: null },
            include: { BondProduct: true },
            orderBy: [{ tradeDate: "asc" }, { createdAt: "asc" }],
          })
        ).map((row) => ({
          ...row,
          // 债券名只认 BondProduct；交易行的 productName 是历史快照。
          productName: row.BondProduct?.name ?? row.productName,
          wealthProductId: row.bondProductId,
          units: null,
          nav: null,
          WealthProduct: null,
        }))
      : await prisma.wealthTransaction.findMany({
          where: { accountId, deletedAt: null },
          include: { WealthProduct: true },
          orderBy: [{ tradeDate: "asc" }, { createdAt: "asc" }],
        });
    // Manual NAV (unit value) entered by the user per wealth product. It drives
    // the displayed NAV, market value and floating P&L of wealth holdings.
    const manualNavByKey = new Map<string, { nav: number; date: string }>();
    for (const row of rows) {
      const wp = row.WealthProduct;
      if (!wp || wp.manualNav == null) continue;
      const nav = toNumber(wp.manualNav);
      if (!Number.isFinite(nav) || nav <= 0) continue;
      const key = row.wealthProductId ?? wp.id;
      if (key && !manualNavByKey.has(key)) {
        manualNavByKey.set(key, {
          nav,
          date: wp.manualNavDate ? wp.manualNavDate.toISOString().slice(0, 10) : "",
        });
      }
    }
    const buckets = new Map<string, {
      fundCode: string;
      wealthProductId: string | null;
      name: string;
      holdingDate: string;
      remaining: number;
      remainingUnits: number;
      cycleHasUnits: boolean;
      historicalProfit: number;
      /** 买入时约定的年化收益率（百分数）。 */
      annualRate: number | null;
      /** 赎回时填写的年化收益率（百分数），用于清仓后的「实际年化」。 */
      redeemAnnualRate: number | null;
      totalBuyAmount: number;
      totalRedeemAmount: number;
      firstBuyDate: string;
      clearedDate: string;
    }>();

    const wealthEvents: Array<{
      key: string;
      wealthProductId: string | null;
      productName: string;
      tradeDate: string;
      createdAt: Date;
      action: "buy" | "cash_in" | "dividend" | "dividend_reinvest";
      buyAmount: number;
      principalOut: number;
      units: number | null;
      arrival: number;
      profit: number;
      annualRate: number | null;
    }> = [];

    for (const row of rows) {
      const productName = row.WealthProduct?.name ?? row.productName ?? "未命名理财";
      const fundCode = wealthDisplayCode(productName, row.wealthProductId);
      const key = fundCode || productName;
      const tradeDate = row.tradeDate.toISOString().slice(0, 10);
      const gross = Math.abs(toNumber(row.grossAmount));
      const units = row.units == null ? null : Math.abs(toNumber(row.units));
      const arrival = row.arrivalAmount == null ? gross : Math.abs(toNumber(row.arrivalAmount));
      const profit = wealthProfitFromParts({
        realizedProfit: row.realizedProfit,
        interest: row.interest,
        fee: row.fee,
      });
      // 「我们填的年利率」落在交易行上（买入=约定年化，赎回=实际年化），产品主数据只是回退。
      const productAnnualRate =
        row.annualRate != null
          ? toNumber(row.annualRate)
          : row.WealthProduct?.annualRate != null
            ? toNumber(row.WealthProduct.annualRate)
            : (row as { BondProduct?: { annualRate?: unknown } | null }).BondProduct?.annualRate != null
              ? toNumber((row as { BondProduct?: { annualRate?: unknown } | null }).BondProduct?.annualRate)
              : null;
      wealthEvents.push({
        key,
        wealthProductId: row.wealthProductId ?? null,
        productName,
        tradeDate,
        createdAt: row.createdAt,
        action: isDividendReinvestSubtype(row.action)
          ? "dividend_reinvest"
          : isDividendSubtype(row.action)
            ? "dividend"
            : isCashInSubtype(row.action)
              ? "cash_in"
              : "buy",
        buyAmount: gross,
        principalOut: gross,
        units,
        arrival,
        profit,
        annualRate: productAnnualRate != null && Number.isFinite(productAnnualRate) ? productAnnualRate : null,
      });
    }

    wealthEvents.sort((a, b) =>
      a.tradeDate.localeCompare(b.tradeDate) ||
      a.createdAt.getTime() - b.createdAt.getTime() ||
      a.key.localeCompare(b.key)
    );

    /**
     * 每清仓一次封存一条记录，再把累计字段清零重新起算。
     * 原先清仓只重置余额（remaining/units），totalBuyAmount、firstBuyDate、
     * historicalProfit 一直累加，同一产品第二次清仓时第一轮的数字会被并进第二轮，
     * 「清仓几次」和「每轮赚多少」都看不出来。
     */
    const closedCycles: ClearedPositionRow[] = [];

    for (const event of wealthEvents) {
      const bucket = buckets.get(event.key) ?? {
        fundCode: event.key,
        wealthProductId: event.wealthProductId,
        name: event.productName,
        holdingDate: "",
        remaining: 0,
        remainingUnits: 0,
        cycleHasUnits: false,
        historicalProfit: 0,
        annualRate: null,
        redeemAnnualRate: null,
        totalBuyAmount: 0,
        totalRedeemAmount: 0,
        firstBuyDate: "",
        clearedDate: "",
      };

      // 买入行的年化是「约定年化」；赎回行的年化是用户结算时填的「实际年化」，分开保存。
      if (event.action === "buy" && bucket.annualRate == null && event.annualRate != null) {
        bucket.annualRate = event.annualRate;
      }
      if (event.action === "cash_in" && event.annualRate != null) {
        bucket.redeemAnnualRate = event.annualRate;
      }

      if (event.action === "dividend") {
        // 清仓后补齐的分红不再属于任何一轮持仓，不能凭空造出一条空周期。
        if (bucket.totalBuyAmount > 0) {
          bucket.historicalProfit += event.arrival;
          bucket.clearedDate = event.tradeDate;
        }
      } else if (event.action === "dividend_reinvest") {
        // 分红再投/收益结转：份额与成本同增（再投金额计入成本），收益只记一次。
        if (bucket.totalBuyAmount > 0) {
          if (event.units != null) {
            bucket.cycleHasUnits = true;
            bucket.remainingUnits += event.units;
          }
          bucket.remaining += event.profit;
          bucket.historicalProfit += event.profit;
          bucket.clearedDate = event.tradeDate;
        }
      } else if (event.action === "cash_in") {
        if (event.units != null) {
          bucket.cycleHasUnits = true;
          bucket.remainingUnits -= event.units;
        }
        bucket.remaining -= event.principalOut;
        bucket.totalRedeemAmount += event.arrival;
        bucket.historicalProfit += event.profit;
        bucket.clearedDate = event.tradeDate;
        const cleared = isWealthHoldingCleared(bucket.cycleHasUnits, bucket.remaining, bucket.remainingUnits);
        if (cleared) {
          if (bucket.totalBuyAmount > 0) {
            closedCycles.push({
              fundCode: bucket.fundCode,
              wealthProductId: bucket.wealthProductId,
              name: bucket.name,
              historicalProfit: Number(bucket.historicalProfit.toFixed(2)),
              totalInvested: Number(bucket.totalBuyAmount.toFixed(2)),
              returnRate: bucket.totalBuyAmount > 0 ? bucket.historicalProfit / bucket.totalBuyAmount : 0,
              firstBuyDate: bucket.firstBuyDate,
              clearedDate: bucket.clearedDate || bucket.firstBuyDate,
              totalBuyAmount: Number(bucket.totalBuyAmount.toFixed(2)),
              totalRedeemAmount: Number(bucket.totalRedeemAmount.toFixed(2)),
              annualRate: bucket.redeemAnnualRate ?? bucket.annualRate,
            });
          }
          // 封存后整轮清零：下一笔买入就是新一轮的起点。
          resetWealthHoldingBucket(bucket);
          bucket.holdingDate = "";
          bucket.historicalProfit = 0;
          bucket.totalBuyAmount = 0;
          bucket.totalRedeemAmount = 0;
          bucket.firstBuyDate = "";
          bucket.clearedDate = "";
          bucket.annualRate = null;
          bucket.redeemAnnualRate = null;
        }
      } else {
        const wasCleared = isWealthHoldingCleared(bucket.cycleHasUnits, bucket.remaining, bucket.remainingUnits);
        if (wasCleared) {
          bucket.holdingDate = event.tradeDate;
          // 新一轮持仓开始，上一轮赎回时填的实际年化不再适用于下一轮清仓。
          bucket.redeemAnnualRate = null;
        }
        if (event.units != null) {
          bucket.cycleHasUnits = true;
          bucket.remainingUnits += event.units;
        }
        bucket.remaining += event.buyAmount;
        bucket.totalBuyAmount += event.buyAmount;
        if (!bucket.firstBuyDate || event.tradeDate < bucket.firstBuyDate) bucket.firstBuyDate = event.tradeDate;
      }

      buckets.set(event.key, bucket);
    }

    const positions: PositionDisplayRow[] = [];
    // 已封存的周期先入列；尚未清仓的桶既可能是持仓，也可能是「流水到此为止已归零」的最后一轮。
    const clearedPositions: ClearedPositionRow[] = closedCycles.slice();
    for (const bucket of buckets.values()) {
      const remaining = Number(bucket.remaining.toFixed(2));
      const remainingUnits = Number(bucket.remainingUnits.toFixed(6));
      const hasActiveHolding = !isWealthHoldingCleared(bucket.cycleHasUnits, remaining, remainingUnits);
      if (hasActiveHolding) {
        const manualNavInfo = manualNavByKey.get(bucket.fundCode);
        // 没录手动净值就不存在可展示的净值：不能拿 1.0000 冒充（否则份额×净值与按本金兜底的市值自相矛盾）。
        const displayNav = manualNavInfo ? manualNavInfo.nav : null;
        const marketValue = displayNav != null && bucket.cycleHasUnits && remainingUnits > 0
          ? roundMoney(remainingUnits * displayNav)
          : remaining;
        const floatingPnL = roundMoney(marketValue - remaining);
        positions.push({
          fundCode: bucket.fundCode,
          wealthProductId: bucket.wealthProductId,
          name: bucket.name,
          holdingDate: bucket.holdingDate,
          units: bucket.cycleHasUnits ? remainingUnits : 0,
          hasUnits: bucket.cycleHasUnits,
          avgCost: bucket.cycleHasUnits && remainingUnits > 0 ? remaining / remainingUnits : 0,
          cost: remaining,
          nav: displayNav,
          navDate: manualNavInfo?.date ?? "",
          marketValue,
          floatingPnL,
          floatingPnLRate: remaining > 0 ? floatingPnL / remaining : 0,
          annualRate: bucket.annualRate,
          pendingCost: 0,
          historicalProfit: Number(bucket.historicalProfit.toFixed(2)),
        });
      } else if (bucket.totalBuyAmount > 0) {
        clearedPositions.push({
          fundCode: bucket.fundCode,
          wealthProductId: bucket.wealthProductId,
          name: bucket.name,
          historicalProfit: Number(bucket.historicalProfit.toFixed(2)),
          totalInvested: Number(bucket.totalBuyAmount.toFixed(2)),
          returnRate: bucket.totalBuyAmount > 0 ? bucket.historicalProfit / bucket.totalBuyAmount : 0,
          firstBuyDate: bucket.firstBuyDate,
          clearedDate: bucket.clearedDate || bucket.firstBuyDate,
          totalBuyAmount: Number(bucket.totalBuyAmount.toFixed(2)),
          totalRedeemAmount: Number(bucket.totalRedeemAmount.toFixed(2)),
          annualRate: bucket.redeemAnnualRate,
        });
      }
    }

    positions.sort((a, b) => b.marketValue - a.marketValue);
    clearedPositions.sort((a, b) => b.clearedDate.localeCompare(a.clearedDate));
    const totalMarketValue = positions.reduce((sum, row) => sum + row.marketValue, 0);
    const totalCost = positions.reduce((sum, row) => sum + row.cost, 0);
    const positionHistoricalProfit = positions.reduce((sum, row) => sum + row.historicalProfit, 0);
    const clearedHistoricalProfit = clearedPositions.reduce((sum, row) => sum + row.historicalProfit, 0);
    const totalHistoricalProfit = positionHistoricalProfit + clearedHistoricalProfit;
    return { positions, clearedPositions, totalMarketValue, totalCost, positionHistoricalProfit, clearedHistoricalProfit, totalHistoricalProfit };
  }

  const holdings = await prisma.fundHolding.findMany({
    where: { accountId },
  });

  // Check if this is a money fund account (NAV always 1)
  const isMoney = account?.investProductType === "money";

  const fundCodes = [...new Set(holdings.map(h => h.fundCode))];
  const displayPendingByHoldingKey = await loadDisplayPendingCostByHoldingKey(ctx, [accountId]);
  const businessTodayKey = todayDateBusinessYmd(await resolveHouseholdTimeZone(ctx.householdId));
  // 确认日在未来的买入：份额已经写入，但还没到确认日，持仓里只应体现为在途金额。
  const futureConfirmedByHoldingKey = await loadFutureConfirmedBuyMap([accountId], businessTodayKey);
  // 反向补偿：未来确认日的赎回在写库时已扣份额，但钱还没到账，读的时候先加回来。
  const futureRedeemByHoldingKey = await loadFutureConfirmedRedeemMap([accountId], businessTodayKey);
  // Account-level money classification is the default for legacy holdings, but
  // a fund transaction carries the more precise product type. This prevents a
  // misclassified money account from forcing an ordinary fund's NAV to 1.
  const fundProductTypeByCode = new Map<string, string>();
  // 流水在下面既用于判定货基，也用于重放清仓周期，因此放在两项 if 之外。
  const fundTransactions = fundCodes.length > 0
    ? await prisma.fundTransaction.findMany({
      where: {
        fundAccountId: accountId,
        fundCode: { in: fundCodes },
        deletedAt: null,
      },
      // 同一份流水既回答「这只基金算不算货基」，也拿来重放清仓周期，避免查两遍。
      select: {
        fundCode: true,
        fundProductType: true,
        fundSubtype: true,
        source: true,
        realizedProfit: true,
        units: true,
        grossAmount: true,
        arrivalAmount: true,
        applyDate: true,
        createdAt: true,
      },
    })
    : [];
  for (const transaction of fundTransactions) {
    if (transaction.fundCode && transaction.fundProductType) {
      fundProductTypeByCode.set(transaction.fundCode, transaction.fundProductType);
    }
  }
  // Load the latest cached NAV for every held fund, money funds included, so the
  // position row can always pair the displayed NAV with its date. Money funds
  // keep NAV = 1 (their cached value is the per-10k yield, not the unit NAV).
  const latestNavByCode = new Map<string, { nav: number; date: string }>();
  const profileNameByCode = await getFundProfileNameMap(fundCodes);
  if (fundCodes.length > 0) {
    const caches = await getEffectiveLatestFundNavMap(fundCodes);
    for (const [fundCode, c] of caches) {
      // Keep the full YYYY-MM-DD date in the payload; clients format for display.
      latestNavByCode.set(fundCode, { nav: c.nav, date: c.navDate.toISOString().slice(0, 10) });
    }
  }

  const positions: PositionDisplayRow[] = [];
  /** 清仓行改由流水重放生成（一次清仓一条），这里只记下持仓表判定已清零的代码。 */
  const clearedHoldingCodes = new Set<string>();
  const displayNameByCode = new Map<string, string>();

  for (const h of holdings) {
    const futureConfirmed = futureConfirmedByHoldingKey.get(holdingKey(h.accountId, h.fundCode));
    const futureUnits = futureConfirmed?.units ?? 0;
    const futureCost = futureConfirmed?.cost ?? 0;
    // 确认日在未来的赎回：份额/成本在库里已经扣掉了，读取时先加回来（成本按 avgCost 还原）。
    const futureRedeem = futureRedeemByHoldingKey.get(holdingKey(h.accountId, h.fundCode));
    const futureRedeemUnits = futureRedeem?.units ?? 0;
    const units = Math.max(0, toNumber(h.units) - futureUnits + futureRedeemUnits);
    const storedCost = toNumber(h.cost) + toNumber(h.avgCost) * futureRedeemUnits;
    const storedPending = toNumber(h.pendingCost);
    const pending = (displayPendingByHoldingKey.get(holdingKey(h.accountId, h.fundCode)) ?? 0) + futureCost;
    const confirmedCost = Math.max(0, storedCost - storedPending - futureCost);
    const cost = confirmedCost + pending;
    const avgCost = toNumber(h.avgCost);
    const navInfo = latestNavByCode.get(h.fundCode);
    const isMoneyFund = isMoney && fundProductTypeByCode.get(h.fundCode) !== "fund";
    const latestNav = isMoneyFund ? 1 : (navInfo?.nav ?? (h.nav != null ? toNumber(h.nav) : 0));
    const navDateStr = navInfo?.date ?? "";
    const profileName = profileNameByCode.get(h.fundCode);
    const storedName = normalizeFundDisplayName(h.fundCode, h.fundName);
    const displayName = profileName || storedName || h.fundCode;
    const historicalProfit = toNumber(h.historicalProfit);
    displayNameByCode.set(h.fundCode, displayName);

    const confirmedMV = latestNav > 0 && units > 0 ? units * latestNav : confirmedCost;
    const marketValue = confirmedMV + pending;
    // 货基成本只记本金，市值 − 成本 = 累计结转收益，已计入 historicalProfit（已实现收益），
    // 不能再当浮盈展示，否则和已实现收益重复计量。
    const floatingPnL = isMoneyFund ? 0 : marketValue - cost;
    const floatingPnLRate = isMoneyFund ? 0 : cost > 0 ? floatingPnL / cost : 0;

    if (units > 0.0001 || pending > 0.01) {
      positions.push({
        fundCode: h.fundCode,
        name: displayName,
        holdingDate: "",
        units,
        avgCost,
        cost,
        nav: latestNav > 0 ? latestNav : null,
        navDate: navDateStr,
        marketValue,
        floatingPnL,
        floatingPnLRate,
        pendingCost: pending,
        historicalProfit,
      });
    } else {
      clearedHoldingCodes.add(h.fundCode);
    }
  }

  positions.sort((a, b) => b.marketValue - a.marketValue);

  /**
   * 清仓记录按「周期」产出，不按产品：同一只基金多次清仓就是多条记录。
   * 周期从流水重放（份额 0 → 0），所以第一次清仓的数字不会再被第二次建仓覆盖。
   */
  const clearedPositions: ClearedPositionRow[] = deriveClosedCycles(
    fundTransactions.map((row) => ({
      fundCode: row.fundCode,
      fundSubtype: row.fundSubtype,
      source: row.source,
      realizedProfit: row.realizedProfit == null ? null : toNumber(row.realizedProfit),
      units: row.units == null ? null : toNumber(row.units),
      grossAmount: row.grossAmount == null ? null : toNumber(row.grossAmount),
      arrivalAmount: row.arrivalAmount == null ? null : toNumber(row.arrivalAmount),
      date: row.applyDate.toISOString().slice(0, 10),
      order: row.createdAt.getTime(),
    })),
    clearedHoldingCodes,
  ).map((cycle) => ({
    fundCode: cycle.fundCode,
    name: displayNameByCode.get(cycle.fundCode) ?? profileNameByCode.get(cycle.fundCode) ?? cycle.fundCode,
    historicalProfit: cycle.realizedProfit,
    totalInvested: cycle.totalBuyAmount,
    returnRate: cycle.returnRate,
    firstBuyDate: cycle.firstBuyDate,
    clearedDate: cycle.clearedDate,
    totalBuyAmount: cycle.totalBuyAmount,
    totalRedeemAmount: cycle.totalRedeemAmount,
  }));

  const totalMarketValue = positions.reduce((s, p) => s + p.marketValue, 0);
  const totalCost = positions.reduce((s, p) => s + p.cost, 0);
  const positionHistoricalProfit = positions.reduce((s, p) => s + p.historicalProfit, 0);
  const clearedHistoricalProfit = clearedPositions.reduce((s, c) => s + c.historicalProfit, 0);
  const totalHistoricalProfit = positionHistoricalProfit + clearedHistoricalProfit;

  return { positions, clearedPositions, totalMarketValue, totalCost, positionHistoricalProfit, clearedHistoricalProfit, totalHistoricalProfit };
},
);

export const computeFixedAssetPositionDisplay = cache(
  async (ctx: HouseholdContext): Promise<PositionDisplayResult> => {
    const accounts = await prisma.account.findMany({
      where: {
        ...ctx.hidFilter,
        kind: AccountKind.investment,
        investProductType: "property",
        isActive: true,
        isPlaceholder: { not: true },
      },
      select: { id: true },
    });
    const propertyAssets = await loadPropertyAssetsForPositionDisplay(
      accounts.map((account) => account.id),
      ctx.householdId,
    );
    return buildPropertyPositionDisplay(propertyAssets);
  },
);
