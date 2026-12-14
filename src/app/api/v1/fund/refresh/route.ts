import { NextRequest, NextResponse } from "next/server";
import { FundCashFlowKind, FundProductType, FundSubtype } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { getRequestTimeZone } from "@/lib/server/business-time-zone";
import { recalcFundPositions } from "@/lib/fund/recalcPosition";
import { isWithinRecentTradingDaysUtc, todayDateBusinessYmd } from "@/lib/date-utils";
import { fundConfirmDate, getFundConfirmDays } from "@/lib/fund/confirmDays";
import { getFundNav, getFundNavFromCacheOnly, refreshHeldFundLatestNavs } from "@/lib/fund/navCache";
import { getFundFeeRateByDate } from "@/lib/fund/feeRate";
import { fundFeeFromRatePercent, fundFeeRateFraction } from "@/lib/fund/fee-calculation";
import { getAccountFundUnitsDecimals, roundFundUnits } from "@/lib/fund/unit-precision";
import { calculateConfirmedBuyUnits } from "@/lib/fund/refund-link";
import { ensureFundTransactionCashFlowLinks } from "@/lib/fund/transactions";
import { logger } from "@/lib/logger";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { invalidateInvestmentReportCache } from "@/lib/server/investment-report-cache";
import { createPhaseTimer } from "@/lib/server/phase-timer";

/**
 * POST /api/v1/fund/refresh
 *
 * Refreshes the current fund view for one fund account. It fills exact NAVs
 * already present in the cache regardless of age, fetches missing exact NAVs
 * only for confirmation dates within today or the previous three trading days,
 * skips older cache misses for manual backfill, recalculates affected holdings,
 * and refreshes the latest available NAV for current holdings.
 *
 * Body: { accountId: string, symbols?: string[] }
 * `symbols` is accepted for client compatibility and does not expand the
 * refresh scope beyond the selected account's current holdings.
 */

const toNum = (v: unknown) => { const n = Number(v ?? 0); return Number.isFinite(n) ? n : 0; };

function utcDate(dateStr: string) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function refundAmountOf(row: {
  refundAmount: unknown;
  cashFlows: Array<{ kind: FundCashFlowKind; amount: unknown }>;
}) {
  const byRow = Math.abs(toNum(row.refundAmount));
  const byFlows = row.cashFlows
    .filter((flow) => flow.kind === FundCashFlowKind.refund_in)
    .reduce((sum, flow) => sum + Math.abs(toNum(flow.amount)), 0);
  return Math.max(byRow, byFlows);
}

export async function POST(req: NextRequest) {
  // 阶段耗时：刷新净值 = 逐笔补确认净值（每笔一次外网查询，~4s）→ 重算全账户持仓 → 刷新全部持仓最新净值。
  // 客户端只是一个无进度的请求，日志是唯一能看出慢在哪一段的依据。
  const timer = createPhaseTimer();
  try {
    const { householdId } = await getHouseholdScope();
    const body = await req.json();
    const accountId = String(body.accountId ?? "").trim();
    if (!accountId) return NextResponse.json({ ok: false, code: "MISSING_ACCOUNT_ID", error: "缺少 accountId" }, { status: 400 });

    let entryFilled = 0;
    let entryFailed = 0;
    let entryNavFilled = 0;
    let entryDeferred = 0;
    let entryNavFetched = 0;
    const syncedEntryIds: string[] = [];

    const account = await prisma.account.findFirst({
      where: { id: accountId, householdId },
      select: { tradingCalendar: true },
    });
    if (!account) {
      return NextResponse.json({ ok: false, code: "ACCOUNT_NOT_FOUND", error: "基金账户不存在" }, { status: 404 });
    }

    const fundUnitsDecimals = await getAccountFundUnitsDecimals(accountId);
    timer.mark("setup");

    // Query unconfirmed fund transactions directly from FundTransaction.
    const unconfirmedEntries = await prisma.fundTransaction.findMany({
      where: {
        householdId,
        fundAccountId: accountId,
        deletedAt: null,
        // 货基不在这里补净值：接口返回的是每万份收益，写进 nav 会按它重算份额。
        fundProductType: FundProductType.fund,
        OR: [
          { nav: null },
          { units: null },
          { units: { lte: 0 } },
        ],
        fundSubtype: { in: [FundSubtype.buy, FundSubtype.redeem, FundSubtype.switch_out] },
      },
      include: { cashFlows: true },
      orderBy: { createdAt: "asc" },
    });
    timer.mark(`scan(${unconfirmedEntries.length})`);

    const todayDate = todayDateBusinessYmd(await getRequestTimeZone());

    for (const entry of unconfirmedEntries) {
      if (!entry.fundCode) continue;
      try {
        const applyDate = entry.applyDate.toISOString().slice(0, 10);
        const confirmDays = entry.confirmDate ? null : await getFundConfirmDays(accountId, entry.fundCode);
        const confirmDate = entry.confirmDate
          ? entry.confirmDate.toISOString().slice(0, 10)
          : fundConfirmDate(applyDate, confirmDays ?? 0, account.tradingCalendar);
        if (confirmDate < applyDate) logger.warn(`confirmDate ${confirmDate} < applyDate ${applyDate}, confirmDays=${confirmDays}`, "fund/refresh");

        // Existing exact cache data is valid regardless of age. Only query the
        // external API for recent confirmation dates; older misses are manual.
        const cachedNav = await getFundNavFromCacheOnly(entry.fundCode, utcDate(confirmDate));
        let navData: { nav: number; cumNav: number | null; dateMatch: boolean; actualDate?: string } | null = cachedNav
          ? { ...cachedNav, dateMatch: true, actualDate: confirmDate }
          : null;
        const isRecentConfirmation = isWithinRecentTradingDaysUtc(
          confirmDate,
          todayDate,
          3,
          account.tradingCalendar ?? "cn_fund",
        );
        if (!navData && isRecentConfirmation) {
          entryNavFetched++;
          navData = await getFundNav(entry.fundCode, utcDate(confirmDate), accountId);
        }

        const hasExactNav = !!navData && navData.dateMatch;
        if (!hasExactNav || !navData || !(navData.nav > 0)) {
          entryDeferred++;
          continue;
        }

        const actualConfirmDate = utcDate(confirmDate);

        // Determine fee type based on fundSubtype (buy vs redeem/switch_out)
        const feeType = (entry.fundSubtype === FundSubtype.redeem || entry.fundSubtype === FundSubtype.switch_out)
          ? "redeem"
          : "buy";
        const feeRateRaw = await getFundFeeRateByDate(accountId, entry.fundCode, actualConfirmDate, feeType);
        const feeRate = fundFeeRateFraction(feeRateRaw);

        const amount = Math.abs(toNum(entry.grossAmount));
        const isBuyEntry = entry.fundSubtype === FundSubtype.buy;
        const refundAmount = isBuyEntry ? refundAmountOf(entry) : 0;
        const confirmedAmount = isBuyEntry ? Math.max(0, amount - refundAmount) : amount;
        const fee = fundFeeFromRatePercent(confirmedAmount, feeRateRaw);

        let units: number | null = null;
        if (entry.fundSubtype === FundSubtype.redeem || entry.fundSubtype === FundSubtype.switch_out) {
          // Redeem: received = units * nav * (1 - feeRate) => units = received / (nav * (1 - feeRate))
          const divisor = navData.nav * (1 - feeRate);
          units = divisor > 0 ? roundFundUnits(amount / divisor, fundUnitsDecimals) : null;
        } else {
          units = calculateConfirmedBuyUnits({
            grossAmount: amount,
            refundAmount,
            fee,
            nav: navData.nav,
            roundUnits: (value) => roundFundUnits(value, fundUnitsDecimals),
          });
        }

        // Update FundTransaction: write NAV, confirm date, fee, and units.
        const updateData: {
          nav?: number;
          confirmDate: Date;
          fee: number;
          units?: number;
          fundName?: string;
        } = {
          confirmDate: actualConfirmDate,
          fee,
        };
        if (hasExactNav && navData) {
          updateData.nav = navData.nav;
        }
        if (units != null && Number.isFinite(units) && units > 0) {
          updateData.units = units;
        }

        await prisma.fundTransaction.update({
          where: { id: entry.id },
          data: updateData,
        });
        syncedEntryIds.push(entry.id);
        entryFilled++;
        if (hasExactNav) entryNavFilled++;
      } catch {
        entryFailed++;
      }
    }
    timer.mark(`entries(${unconfirmedEntries.length})`);

    if (entryFilled > 0) {
      await ensureFundTransactionCashFlowLinks(prisma, syncedEntryIds);
      await recalcFundPositions(accountId).catch(logger.catchLog("操作失败", "route.ts"));
    }
    timer.mark("recalc");

    const heldNavResult = await refreshHeldFundLatestNavs({ accountId });
    timer.mark(`holdings(${heldNavResult.checked})`);
    logger.info(`[fund/refresh] done 补填 ${entryFilled} 笔(外网 ${entryNavFetched} 次) 刷新持仓净值 ${heldNavResult.latestNavAvailable}/${heldNavResult.checked} | ${timer.summary()}`, "fund/refresh");
    // 这里既可能写 FundTransaction（补确认净值/份额），也可能刷新最新净值；
    // 两条都会改变投资收益，清掉进程内报表缓存，别让概览停在旧收益上。
    if (entryFilled > 0 || heldNavResult.latestNavAvailable) invalidateInvestmentReportCache();

    // Client-side handles page refresh

    return NextResponse.json({
      ok: true,
      entryFilled,
      entryNavFilled,
      entryFailed,
      entryDeferred,
      holdingNavChecked: heldNavResult.checked,
      holdingNavRefreshed: heldNavResult.latestNavAvailable,
      holdingNavFailed: heldNavResult.failed,
      message: `补填确认净值 ${entryFilled} 笔${entryFailed > 0 ? `，${entryFailed} 笔失败` : ""}`,
    });
  } catch (e) {
    logger.error(`[fund/refresh] 失败，已跑到 ${timer.detail() || "无阶段"} | ${timer.summary()}`, "fund/refresh", e);
    return NextResponse.json(
      { ok: false, code: "REFRESH_FAILED", error: e instanceof Error ? e.message : "刷新失败" },
      { status: 500 }
    );
  }
}
