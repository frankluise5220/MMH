import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getApiHouseholdScope } from "@/lib/server/api-auth";
import { fetchHistoricalNavList, preloadNavListToCache } from "@/lib/fund/navCache";
import { invalidateInvestmentReportCache } from "@/lib/server/investment-report-cache";
import { formatDateInTimeZone, todayDateBusinessYmd } from "@/lib/date-utils";
import { getRequestTimeZone } from "@/lib/server/business-time-zone";
import { logger } from "@/lib/logger";

/**
 * GET /api/v1/fund/nav-series?accountId=&fundCode=&range=1m|3m|6m|1y|3y
 *
 * 移动端基金详情页的净值曲线数据源。
 * 先读 FundNavCache；区间内缓存不足时调外部净值源补齐并回写缓存，再返回库里那份，
 * 保证「本次展示」与「后续估值用到的净值」是同一份数据。
 *
 * 为什么不让前端直接调 preload-nav：那个接口只返回写入条数、不回数据，页面还得再查一次；
 * 这里把「补齐 + 读回」合成一次往返，首屏少一个请求。
 */

const RANGE_DAYS: Record<string, number> = {
  "1m": 31,
  "3m": 92,
  "6m": 183,
  "1y": 366,
  "3y": 1096,
};

function utcDate(ymd: string) {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

/** 缓存里至少要有这么多点才认为区间已备齐；不足则去外部源补。 */
const MIN_POINTS_TO_SKIP_FETCH = 5;

/**
 * 补净值的整体预算。东财 lsjz 单页 3~4s，3 年区间要翻几十页，不设上限时这个请求能挂到
 * 一分钟以上（2026-12-06 用户报「移动端显示很慢」）。超时不是失败：先用缓存里已有的点
 * 返回，页面立刻能画图；下一段由后台继续补，写回缓存后下次切同一区间就是热的。
 */
const BACKFILL_BUDGET_MS = 8_000;

/** 补齐是否在预算内完成；超时返回 false，调用方降级用缓存。 */
async function backfillWithinBudget(fundCode: string, startYmd: string, todayYmd: string): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), BACKFILL_BUDGET_MS);
  });
  try {
    const done = (async () => {
      const navList = await fetchHistoricalNavList(fundCode, startYmd, todayYmd);
      if (navList.length === 0) return false;
      const written = await preloadNavListToCache(fundCode, navList);
      // 补进来的历史净值参与收益估值，报表缓存里可能还留着按旧净值算的结果。
      if (written > 0) invalidateInvestmentReportCache();
      return true;
    })();
    // 超时后 fetch 仍在跑并会把净值写进缓存 —— 这是有意的：不丢弃已发出的工作，
    // 只是不再让页面等它。
    return await Promise.race([done, budget]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function GET(req: NextRequest) {
  try {
    const ctx = await getApiHouseholdScope(req);
    const url = new URL(req.url);
    const accountId = url.searchParams.get("accountId")?.trim() ?? "";
    const fundCode = url.searchParams.get("fundCode")?.trim() ?? "";
    const range = url.searchParams.get("range")?.trim() ?? "6m";
    // cacheOnly=1：只读库，绝不打外部源。前端切区间的第一拍用它 —— 立刻有图可画，
    // 补齐交给紧随其后的普通请求。
    const cacheOnly = url.searchParams.get("cacheOnly")?.trim() === "1";

    if (!accountId || !fundCode) {
      return NextResponse.json(
        { ok: false, code: "MISSING_PARAMS", error: "缺少 accountId 或 fundCode" },
        { status: 400 },
      );
    }
    const days = RANGE_DAYS[range];
    if (!days) {
      return NextResponse.json(
        { ok: false, code: "BAD_RANGE", error: "range 只支持 1m / 3m / 6m / 1y / 3y" },
        { status: 400 },
      );
    }

    // 账号必须属于当前账簿：基金代码是全局的，不校验账户就能拿任意基金的净值。
    const account = await prisma.account.findFirst({
      where: { id: accountId, ...ctx.hidFilter },
      select: { id: true },
    });
    if (!account) {
      return NextResponse.json({ ok: false, code: "ACCOUNT_NOT_FOUND", error: "账户不存在" }, { status: 404 });
    }

    const timeZone = await getRequestTimeZone();
    const todayYmd = todayDateBusinessYmd(timeZone);
    const startYmd = formatDateInTimeZone(
      new Date(utcDate(todayYmd).getTime() - days * 86400000),
      timeZone,
    );

    const readSeries = async () => prisma.fundNavCache.findMany({
      where: { fundCode, navDate: { gte: utcDate(startYmd) } },
      orderBy: [{ navDate: "asc" }],
      select: { navDate: true, nav: true, cumNav: true },
    });

    let rows = await readSeries();
    let fetched = false;
    let backfillPending = false;

    // 缓存不足才打外部源：区间刚切换/首次打开时补一次，之后都走缓存。
    if (!cacheOnly && rows.length < MIN_POINTS_TO_SKIP_FETCH) {
      try {
        fetched = await backfillWithinBudget(fundCode, startYmd, todayYmd);
        if (fetched) {
          rows = await readSeries();
        } else {
          // 预算内没补完（外部源慢/不可用）：先用已有点返回，页面不至于空着。
          backfillPending = true;
        }
      } catch (e) {
        // 外部源不可用时降级：用库里已有的点画图，不让整页失败。
        backfillPending = true;
        logger.warn(
          "nav-series 补净值失败，降级用缓存",
          `fundCode=${fundCode} range=${range}`,
          e,
        );
      }
    }

    return NextResponse.json({
      ok: true,
      range,
      startDate: startYmd,
      endDate: todayYmd,
      fetched,
      // 前端据此在后台再补一次：这次请求只保证「立刻有图」，不保证区间已完整。
      backfillPending,
      points: rows.map((row) => ({
        date: row.navDate.toISOString().slice(0, 10),
        nav: Number(row.nav),
        cumNav: row.cumNav == null ? null : Number(row.cumNav),
      })),
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : "读取净值失败";
    const status = message.includes("authentication") ? 401 : 500;
    return NextResponse.json({ ok: false, code: "NAV_SERIES_FAILED", error: message }, { status });
  }
}
