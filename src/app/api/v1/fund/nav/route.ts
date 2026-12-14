import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getRequestTimeZone } from "@/lib/server/business-time-zone";
import { recalcFundPositions } from "@/lib/fund/recalcPosition";
import { isWithinRecentTradingDaysUtc, todayDateBusinessYmd } from "@/lib/date-utils";
import { getFundNav, getLatestFundNav, refreshLatestFundNav, setFundNav } from "@/lib/fund/navCache";
import { getFundFeeRateByDate } from "@/lib/fund/feeRate";
import { fundFeeFromRatePercent, fundFeeRateFraction } from "@/lib/fund/fee-calculation";
import { resolveFundDates } from "@/lib/fund/confirmDays";
import { getAccountFundUnitsDecimals, roundFundUnits } from "@/lib/fund/unit-precision";
import { calculateConfirmedBuyUnits } from "@/lib/fund/refund-link";
import { ensureFundTransactionCashFlowLinks, findFundTransactionForEntryId } from "@/lib/fund/transactions";
import { logger } from "@/lib/logger";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { invalidateInvestmentReportCache } from "@/lib/server/investment-report-cache";
import { getFundProfile } from "@/lib/fund/fundProfile";
import type { FundNavQueryDiagnostics } from "@/lib/fund/queryApi";

/**
 * GET /api/v1/fund/nav?code=&date=&accountId=&purpose=&applyDate=
 * - Returns the exact requested NAV when available.
 * - For recent buy applications (`purpose=buy`), a NAV from another date is
 *   rejected so the client can leave NAV and units empty for startup retry.
 * POST { entryId, date?, confirmDate?, amount?, fee? } backfills a fund entry.
 * PUT { fundCode, date, nav } writes a manual NAV cache record.
 */

const toNum = (v: unknown) => { const n = Number(v ?? 0); return Number.isFinite(n) ? n : 0; };

function utcDate(dateStr: string) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

/**
 * 把「取数失败」翻译成能直接行动的原因。
 * 以前所有失败共用一句「请确认代码是否正确」，导致源表为空 / 源不支持日期 / 源全部报错
 * 三种完全不同的故障看起来一模一样。
 */
function navFailureMessage(fundCode: string, diagnostics: FundNavQueryDiagnostics): string {
  if (diagnostics.reason === "NO_QUERY_API") {
    return `没有可用的基金净值数据源（设置 → 基金净值源），无法查询 ${fundCode} 的净值`;
  }
  if (diagnostics.reason === "NO_MATCHING_API") {
    return `已启用的净值源都不支持按指定日期取净值（接口地址缺少 {date}），无法查询 ${fundCode} 的历史净值`;
  }
  if (diagnostics.reason === "ALL_FAILED") {
    const attempts = (diagnostics.attempts ?? [])
      .map(
        (attempt) =>
          `${attempt.code}@${attempt.host}=${attempt.outcome}${
            attempt.status ? `(${attempt.status})` : ""
          }${attempt.message ? `:${attempt.message}` : ""}`,
      )
      .join(", ");
    return `所有净值源都未返回 ${fundCode} 的净值（${attempts || "无尝试记录"}）`;
  }
  return `未找到基金代码 ${fundCode} 的净值，请确认代码是否正确`;
}

async function getNav(
  fundCode: string,
  dateStr: string,
  accountId?: string,
  diagnostics?: FundNavQueryDiagnostics,
) {
  const navDate = utcDate(dateStr);
  const cached = await getFundNav(fundCode, navDate, accountId, diagnostics ? { diagnostics } : undefined);
  if (cached) {
    return {
      date: cached.actualDate ?? dateStr,
      nav: cached.nav,
      cumNav: cached.cumNav ?? undefined,
    };
  }
  // If the requested date is in the future or not a trading day, the historical NAV may be missing.
  // Fall back to the cached or latest NAV so the redeem UI does not treat this as a failed call;
  // the returned date shows the actual NAV date.
  const latest = await getLatestFundNav(fundCode);
  if (latest) {
    return {
      date: latest.navDate.toISOString().slice(0, 10),
      nav: latest.nav,
      cumNav: latest.cumNav ?? undefined,
    };
  }
  return null;
}

/*
async function fetchNavFromEastmoney(fundCode: string, date?: string) {
  const headers = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    Referer: `http://fundf10.eastmoney.com/jjjz_${fundCode}.html`,
  };

  if (date) {
    // Query with the exact date first
    const exactUrl = `http://api.fund.eastmoney.com/f10/lsjz?fundCode=${fundCode}&pageIndex=1&pageSize=5&startDate=${date}&endDate=${date}`;
    const exactRes = await fetch(exactUrl, { headers, cache: "no-store" });
    let json: any = null;
    try { json = await exactRes.json(); } catch { ignore }
    const list: { FSRQ: string; DWJZ: string; LJJZ: string }[] =
      json?.Data?.LSJZList ?? [];
    if (list.length > 0) {
      return { date: list[0]!.FSRQ, nav: parseFloat(list[0]!.DWJZ), cumNav: parseFloat(list[0]!.LJJZ) };
    }

    // No data for the exact date (non-trading day); widen the search to the surrounding 30 days
    const target = new Date(date + "T00:00:00Z");
    const startDate = new Date(target.getTime() - 30 * 86400000).toISOString().slice(0, 10);
    const endDate = new Date(target.getTime() + 30 * 86400000).toISOString().slice(0, 10);
    const rangeUrl = `http://api.fund.eastmoney.com/f10/lsjz?fundCode=${fundCode}&pageIndex=1&pageSize=50&startDate=${startDate}&endDate=${endDate}`;
    const rangeRes = await fetch(rangeUrl, { headers, cache: "no-store" });
    let rangeJson: any = null;
    try { rangeJson = await rangeRes.json(); } catch { return null; }
    const rangeList: { FSRQ: string; DWJZ: string; LJJZ: string }[] =
      rangeJson?.Data?.LSJZList ?? [];
    if (rangeList.length === 0) return null;

    // Sort by date descending and find the nearest trading-day NAV on or before the target date
    const sorted = rangeList
      .map((item: any) => ({ ...item, _t: new Date(item.FSRQ + "T00:00:00Z").getTime() }))
      .sort((a: any, b: any) => b._t - a._t);
    const targetTime = target.getTime();
    for (const item of sorted) {
      if (item._t <= targetTime) {
        return { date: item.FSRQ, nav: parseFloat(item.DWJZ), cumNav: parseFloat(item.LJJZ) };
      }
    }
    // No NAV on or before the target date; return the latest one
    const latest = sorted[0];
    return latest ? { date: latest.FSRQ, nav: parseFloat(latest.DWJZ), cumNav: parseFloat(latest.LJJZ) } : null;
  }

  const url = `http://fundgz.1234567.com.cn/js/${fundCode}.js?rt=${Date.now()}`;
  const res = await fetch(url, { headers, cache: "no-store" });
  const text = await res.text();
  const m = text.match(/\{.+\}/);
  if (!m) return null;
  let data: any;
  try { data = JSON.parse(m[0]); } catch { return null; }
  if (!data?.dwjz) return null;
  return {
    date: data.jzrq as string,
    nav: parseFloat(data.dwjz),
    cumNav: parseFloat(data.dwjz),
    name: data.name as string,
    estimatedNav: parseFloat(data.gsz),
    estimatedTime: data.gztime as string,
  };
}

*/
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const fundCode = searchParams.get("code")?.trim();
  const date = searchParams.get("date")?.trim();
  const accountId = searchParams.get("accountId")?.trim() || undefined;
  const purpose = searchParams.get("purpose")?.trim();
  const applyDate = searchParams.get("applyDate")?.trim();

  if (!fundCode) {
    return NextResponse.json({ ok: false, code: "FUND_CODE_REQUIRED", error: "缺少基金代码" }, { status: 400 });
  }

  try {
    // 名字只从 FundProfile 读（净值缓存不再持有基金名）。
    const profileName = (await getFundProfile(fundCode).catch(() => null))?.fundName ?? undefined;
    if (date) {
      const account = accountId
        ? await prisma.account.findUnique({ where: { id: accountId }, select: { tradingCalendar: true } })
        : null;
      const todayYmd = todayDateBusinessYmd(await getRequestTimeZone());
      const recentBuyWithoutExactNav = purpose === "buy" && !!applyDate && isWithinRecentTradingDaysUtc(
        applyDate,
        todayYmd,
        2,
        account?.tradingCalendar ?? "cn_fund",
      );
      // Use getNav() (cache -> Eastmoney -> latest NAV fallback chain) so missing data for
      // future dates or non-trading days does not error directly
      const diagnostics: FundNavQueryDiagnostics = {};
      const data = await getNav(fundCode, date, accountId, diagnostics);
      if (!data) {
        logger.warn(
          `fund nav query failed: ${JSON.stringify({ fundCode, date, accountId, diagnostics })}`,
          "fund/nav",
        );
        return NextResponse.json(
          {
            ok: false,
            code: "NAV_NOT_FOUND",
            error: navFailureMessage(fundCode, diagnostics),
            diagnostics,
          },
          { status: 404 },
        );
      }
      if (recentBuyWithoutExactNav && data.date !== date) {
        // 近期买入但确认日净值没出来：不能用别的日期的净值算份额（份额会错）。
        // 把「要的是哪天 / 现在最新是哪天」一起回给前端，前端才能给一句人话而不是英文。
        const requestedDateInFuture = date > todayYmd;
        return NextResponse.json(
          {
            ok: false,
            code: "EXACT_NAV_UNAVAILABLE",
            error: requestedDateInFuture
              ? `${date} 还没到，该日净值不存在（当前最新 ${data.date}），份额等确认日净值公布后再算`
              : `${date} 的净值还没有公布（当前最新 ${data.date}），份额等该日净值公布后再算`,
            requestedDate: date,
            actualDate: data.date,
            latestNav: data.nav,
            requestedDateInFuture,
          },
          { status: 404 },
        );
      }
      return NextResponse.json({ ok: true, ...data, name: profileName });
    }

    // Without a date: query the real-time estimate
    const diagnostics: FundNavQueryDiagnostics = {};
    const latest = await refreshLatestFundNav(fundCode, accountId, diagnostics);
    if (!latest) {
      logger.warn(
        `fund latest nav query failed: ${JSON.stringify({ fundCode, accountId, diagnostics })}`,
        "fund/nav",
      );
      return NextResponse.json(
        {
          ok: false,
          code: "NAV_NOT_FOUND",
          error: navFailureMessage(fundCode, diagnostics),
          diagnostics,
        },
        { status: 404 },
      );
    }
    const navDateStr = latest.navDate.toISOString().slice(0, 10);
    return NextResponse.json({
      ok: true,
      date: navDateStr,
      nav: latest.nav,
      cumNav: latest.cumNav ?? undefined,
      name: profileName,
    });
  } catch (e) {
    return NextResponse.json(
      { ok: false, code: "FETCH_FAILED", error: e instanceof Error ? e.message : "查询失败" },
      { status: 500 }
    );
  }
}

/**
 * Backfills the fund NAV (queries the NAV, calculates the fee and units, and writes FundTransaction)
 *
 * POST { entryId: string, date?: string, confirmDays?: number, amount?: number, fee?: number }
 *   entryId can be a FundTransaction.id or the linked cash TxRecord.id
 *   Returns { ok: true, nav, units, confirmDate, fee } or { ok: false, error }
 *
 * Automatically looks up the fee rate from the fee-rate store, calculates the fee and units,
 * and writes the fund business transaction table.
 */
export async function POST(req: NextRequest) {
  try {
    const { householdId } = await getHouseholdScope();
    const body = await req.json();
    const entryId = String(body.entryId ?? "").trim();
    if (!entryId) return NextResponse.json({ ok: false, code: "ENTRY_ID_REQUIRED", error: "缺少 entryId" }, { status: 400 });

    const fundTransaction = await findFundTransactionForEntryId(prisma, { id: entryId, householdId });
    if (!fundTransaction || fundTransaction.deletedAt) {
      return NextResponse.json({ ok: false, code: "NOT_FUND_TRANSACTION", error: "该记录不是基金交易" }, { status: 400 });
    }

    const fundCode = fundTransaction.fundCode;
    if (!fundCode) return NextResponse.json({ ok: false, code: "FUND_CODE_MISSING", error: "该记录无基金代码" }, { status: 400 });

    // Prefer the user-supplied application date; otherwise use the date from the database
    const userDate = body.date ? String(body.date) : null;
    const applyDate = userDate ?? fundTransaction.applyDate.toISOString().slice(0, 10);
    const accountId = fundTransaction.fundAccountId;
    const userConfirmDate = body.confirmDate ? String(body.confirmDate) : null;

    let confirmDate: string;
    let confirmDateObj: Date;
    if (userConfirmDate) {
      confirmDate = userConfirmDate;
      confirmDateObj = utcDate(confirmDate);
    } else {
      // Query the confirm days from the confirm-days store (using the unified module)
      const resolvedDates = await resolveFundDates(accountId, fundCode, applyDate);
      confirmDate = resolvedDates.confirmDate;
      confirmDateObj = utcDate(confirmDate);
    }

    const navData = await getNav(fundCode, confirmDate, accountId);
    if (!navData) {
      return NextResponse.json({ ok: false, code: "NAV_NOT_FOUND", error: `未找到 ${confirmDate} 的净值，可能是非交易日` }, { status: 404 });
    }
    if (navData.date && navData.date !== confirmDate) {
      return NextResponse.json(
        { ok: false, code: "EXACT_NAV_UNAVAILABLE", error: `${confirmDate} 没有精确净值，最新可用净值日期是 ${navData.date}，未写入份额` },
        { status: 404 }
      );
    }

    const nav = navData.nav;
    // Prefer the user-supplied amount; otherwise use the value from the database
    const userAmount = body.amount ? parseFloat(String(body.amount)) : null;
    const amount = Math.abs(userAmount ?? toNum(fundTransaction.grossAmount));

    // Query the fee rate from the fee-rate store (by confirm date)
    const feeType = (fundTransaction.fundSubtype === "redeem" || fundTransaction.fundSubtype === "switch_out") ? "redeem" : "buy";
    const feeRateRaw = await getFundFeeRateByDate(accountId, fundCode, confirmDateObj, feeType);
    const feeRate = fundFeeRateFraction(feeRateRaw);
    const fundUnitsDecimals = await getAccountFundUnitsDecimals(accountId);
    const refundAmount = fundTransaction.fundSubtype === "buy" ? Math.abs(toNum(fundTransaction.refundAmount)) : 0;
    const confirmedAmount = fundTransaction.fundSubtype === "buy" ? Math.max(0, amount - refundAmount) : amount;
    const userFee = body.fee != null && String(body.fee).trim() !== "" ? parseFloat(String(body.fee)) : null;
    const fee = userFee != null && Number.isFinite(userFee) ? Math.max(0, userFee) : fundFeeFromRatePercent(confirmedAmount, feeRateRaw);
    let units: number | null = null;
    if (fundTransaction.fundSubtype === "redeem" || fundTransaction.fundSubtype === "switch_out") {
      const divisor = nav * (1 - feeRate);
      units = divisor > 0 ? roundFundUnits(amount / divisor, fundUnitsDecimals) : null;
    } else {
      units = calculateConfirmedBuyUnits({
        grossAmount: amount,
        refundAmount,
        fee,
        nav,
        roundUnits: (value) => roundFundUnits(value, fundUnitsDecimals),
      });
    }

    const updateData: {
      nav: number;
      confirmDate: Date;
      fee: number;
      units?: number;
      fundName?: string;
    } = {
      nav,
      confirmDate: confirmDateObj,
      fee,
    };
    if (units != null) {
      updateData.units = units;
    }

    await prisma.$transaction(async (tx) => {
      await tx.fundTransaction.update({
        where: { id: fundTransaction.id },
        data: updateData,
      });
      await ensureFundTransactionCashFlowLinks(tx, [fundTransaction.id]);
    });

    // Recalculate positions
    await recalcFundPositions(accountId).catch(logger.catchLog("操作失败", "route.ts"));
    // 补填写的是 FundTransaction.nav / units，投资收益报表直接读这些字段；
    // 这条路径不发 RSC 重取、也不走 revalidateAfterTxChange，必须自己清报表缓存。
    invalidateInvestmentReportCache();
    // Client-side handles page refresh

    return NextResponse.json({
      ok: true,
      nav,
      units,
      fee,
      confirmDate,
      name: fundTransaction.fundName ?? null,
    });
  } catch (e) {
    return NextResponse.json(
      { ok: false, code: "BACKFILL_FAILED", error: e instanceof Error ? e.message : "补填失败" },
      { status: 500 }
    );
  }
}

export async function PUT(req: NextRequest) {
  try {
    const body = await req.json();
    const fundCode = String(body.fundCode ?? "").trim();
    const date = String(body.date ?? "").trim();
    const nav = parseFloat(String(body.nav ?? ""));
    if (!fundCode || !date || !Number.isFinite(nav) || nav <= 0) {
      return NextResponse.json({ ok: false, code: "MISSING_PARAMETERS", error: "缺少参数" }, { status: 400 });
    }
    await setFundNav(fundCode, new Date(date+"T00:00:00Z"), nav);
    // 手工净值直接改估值口径，报表缓存必须立即作废。
    invalidateInvestmentReportCache();
    return NextResponse.json({ ok: true });
  } catch (e) {
    return NextResponse.json({ ok: false, code: "SAVE_FAILED", error: e instanceof Error ? e.message : "保存失败" }, { status: 500 });
  }
}
