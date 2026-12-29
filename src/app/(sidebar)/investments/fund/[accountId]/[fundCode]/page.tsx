import { AccountKind, FundProductType } from "@prisma/client";
import { notFound } from "next/navigation";
import { cookies } from "next/headers";

import { prisma } from "@/lib/db/prisma";
import { formatDateUtc, formatDateInTimeZone, todayDateBusinessYmd } from "@/lib/date-utils";
import { futureConfirmHoldingKey, loadFutureConfirmedBuyMap, loadFutureConfirmedRedeemMap } from "@/lib/fund/future-confirm";
import { signedFundAmount } from "@/lib/fund/transactions";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { getRequestTimeZone } from "@/lib/server/business-time-zone";
import { MobileFundDetail, type MobileFundDetailData } from "@/components/mobile/MobileFundDetail";

export const dynamic = "force-dynamic";

const FUND_LIKE_PRODUCT_TYPES: FundProductType[] = [FundProductType.fund, FundProductType.money];
/** 首屏曲线区间：近半年，与投资页列表的口径一致；其余区间由前端切区间时按需拉。 */
const INITIAL_CHART_DAYS = 183;

function toNumber(value: unknown) {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function utcDate(ymd: string) {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

export default async function MobileFundDetailPage({
  params,
}: {
  params: Promise<{ accountId: string; fundCode: string }>;
}) {
  const { accountId, fundCode } = await params;
  const decodedFundCode = decodeURIComponent(fundCode);
  const ctx = await getHouseholdScope();
  const { hidFilter } = ctx;
  const cookieStore = await cookies();
  const isRedUp = (cookieStore.get("colorScheme")?.value ?? "red_up_green_down") === "red_up_green_down";

  const account = await prisma.account.findFirst({
    where: {
      id: accountId,
      kind: AccountKind.investment,
      isPlaceholder: { not: true },
      ...hidFilter,
    },
    select: {
      id: true,
      name: true,
      investProductType: true,
      Institution: { select: { name: true, shortName: true } },
    },
  });
  // 只有基金/货基账户有基金维度；其它投资品（股票/理财/债券）没有净值曲线可画。
  if (!account || !FUND_LIKE_PRODUCT_TYPES.includes(account.investProductType as FundProductType)) notFound();

  const timeZone = await getRequestTimeZone();
  const businessTodayKey = todayDateBusinessYmd(timeZone);
  const chartStartYmd = formatDateInTimeZone(
    new Date(utcDate(businessTodayKey).getTime() - INITIAL_CHART_DAYS * 86400000),
    timeZone,
  );

  const [holding, transactions, futureConfirmedBuys, futureConfirmedRedeems, navRows] = await Promise.all([
    prisma.fundHolding.findUnique({
      where: { accountId_fundCode: { accountId: account.id, fundCode: decodedFundCode } },
    }),
    prisma.fundTransaction.findMany({
      where: {
        ...hidFilter,
        fundAccountId: account.id,
        fundCode: decodedFundCode,
        deletedAt: null,
      },
      orderBy: [{ applyDate: "desc" }, { createdAt: "desc" }],
    }),
    loadFutureConfirmedBuyMap([account.id], businessTodayKey),
    loadFutureConfirmedRedeemMap([account.id], businessTodayKey),
    prisma.fundNavCache.findMany({
      where: { fundCode: decodedFundCode, navDate: { gte: utcDate(chartStartYmd) } },
      orderBy: [{ navDate: "asc" }],
      select: { navDate: true, nav: true, cumNav: true },
    }),
  ]);

  // 清仓基金没有 FundHolding 行，但仍有交易明细 —— 详情页照样要能打开。
  const isCleared = !holding || (toNumber(holding.units) <= 0 && toNumber(holding.pendingCost) <= 0);

  // 货基面值恒为 1 元/份（净值缓存里是每万份收益，不能当净值乘份额）；成本只记本金。
  const isMoneyFundAccount = account.investProductType === FundProductType.money;
  const nav = isMoneyFundAccount ? 1 : holding?.nav == null ? null : toNumber(holding.nav);
  const futureConfirmed = futureConfirmedBuys.get(futureConfirmHoldingKey(account.id, decodedFundCode));
  const pendingFromFutureConfirm = futureConfirmed?.cost ?? 0;
  const futureRedeemUnits = futureConfirmedRedeems.get(futureConfirmHoldingKey(account.id, decodedFundCode))?.units ?? 0;
  const units = Math.max(0, toNumber(holding?.units) - (futureConfirmed?.units ?? 0) + futureRedeemUnits);
  const cost = Math.max(
    0,
    toNumber(holding?.cost)
      - toNumber(holding?.pendingCost)
      - pendingFromFutureConfirm
      + toNumber(holding?.avgCost) * futureRedeemUnits,
  );
  const pendingCost = toNumber(holding?.pendingCost) + pendingFromFutureConfirm;
  const totalCost = cost + pendingCost;
  const marketValue = (nav == null || units <= 0 ? cost : units * nav) + pendingCost;
  const floatingPnL = marketValue - totalCost;

  // 清仓口径：买入总额 / 赎回总额 / 历史收益，与投资页列表保持一致。
  const sortedAsc = [...transactions].sort(
    (a, b) => a.applyDate.getTime() - b.applyDate.getTime() || a.id.localeCompare(b.id),
  );
  const buyAmount = sortedAsc.reduce(
    (sum, entry) => (entry.fundSubtype === "buy" || entry.fundSubtype === "regular_invest" || entry.fundSubtype === "switch_in" || entry.fundSubtype === "dividend_reinvest")
      ? sum + Math.abs(toNumber(entry.grossAmount))
      : sum,
    0,
  );
  const redeemAmount = sortedAsc.reduce(
    (sum, entry) => (entry.fundSubtype === "redeem" || entry.fundSubtype === "switch_out" || entry.fundSubtype === "dividend_cash")
      ? sum + Math.abs(toNumber(entry.arrivalAmount ?? entry.grossAmount))
      : sum,
    0,
  );
  const historicalProfit = toNumber(holding?.historicalProfit);

  const data: MobileFundDetailData = {
    accountId: account.id,
    accountName: account.name,
    institutionName: account.Institution?.shortName?.trim() || account.Institution?.name?.trim() || "",
    fundCode: decodedFundCode,
    fundName: holding?.fundName?.trim() || transactions.find((entry) => entry.fundName)?.fundName?.trim() || "",
    isCleared,
    nav,
    units,
    avgCost: toNumber(holding?.avgCost),
    cost: totalCost,
    pendingCost,
    marketValue,
    floatingPnL,
    floatingRate: totalCost > 0 ? floatingPnL / totalCost : 0,
    buyAmount,
    redeemAmount,
    historicalProfit,
    returnRate: buyAmount > 0 ? historicalProfit / buyAmount : 0,
    firstDate: sortedAsc[0]?.applyDate ? formatDateUtc(sortedAsc[0].applyDate) : "",
    clearedDate: sortedAsc.at(-1)?.applyDate ? formatDateUtc(sortedAsc.at(-1)!.applyDate) : "",
    entries: transactions.map((entry) => ({
      id: entry.id,
      date: formatDateUtc(entry.applyDate),
      subtype: entry.fundSubtype,
      source: entry.source ?? "",
      amount: signedFundAmount(entry),
      nav: entry.nav == null ? null : toNumber(entry.nav),
      units: entry.units == null ? null : toNumber(entry.units),
      fee: entry.fee == null ? 0 : toNumber(entry.fee),
      realizedProfit: entry.realizedProfit == null ? null : toNumber(entry.realizedProfit),
    })),
    initialChart: navRows.map((row) => ({
      date: row.navDate.toISOString().slice(0, 10),
      nav: toNumber(row.nav),
      cumNav: row.cumNav == null ? null : toNumber(row.cumNav),
    })),
    isRedUp,
  };

  return <MobileFundDetail data={data} />;
}
