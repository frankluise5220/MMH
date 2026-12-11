import { prisma } from "@/lib/db/prisma";
import { todayDateBusinessYmd } from "@/lib/date-utils";
import { queryFundNav, type FundNavQueryDiagnostics } from "@/lib/fund/queryApi";
import {
  fundTradingCalendarForProfile,
  getFundProfile,
  getFundProfiles,
  latestFundNavTargetDateForOffset,
} from "@/lib/fund/fundProfile";
import { AccountKind, FundProductType } from "@prisma/client";
import { logger } from "@/lib/logger";

const NAV_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
  Referer: "http://fundf10.eastmoney.com/",
};

interface NavListItem {
  date: string;
  nav: number;
  cumNav: number;
  sgzt: string;
  shzt: string;
}

/** 东财 lsjz 接口硬性每页 20 条（pageSize 传更大也只返回 20 条）。 */
const NAV_PAGE_SIZE = 20;
/** 翻页并发：同一支基金的多页同时取，单页失败不影响其它页。 */
const NAV_PAGE_CONCURRENCY = 4;
const NAV_PAGE_TIMEOUT_MS = 12000;
/** 防御性上限：TotalCount 异常时不至于翻到天荒地老（1000 页 = 2 万条）。 */
const NAV_MAX_PAGES = 1000;

type NavPageResult = {
  items: NavListItem[];
  total: number | null;
  ok: boolean;
};

async function fetchNavPage(
  fundCode: string,
  startDate: string,
  endDate: string,
  pageIndex: number,
): Promise<NavPageResult> {
  const url = `http://api.fund.eastmoney.com/f10/lsjz?fundCode=${fundCode}&pageIndex=${pageIndex}&pageSize=${NAV_PAGE_SIZE}&startDate=${startDate}&endDate=${endDate}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), NAV_PAGE_TIMEOUT_MS);
  try {
    const res = await fetch(url, { headers: NAV_HEADERS, cache: "no-store", signal: controller.signal });
    if (!res.ok) return { items: [], total: null, ok: false };
    const text = await res.text();
    let data: any;
    try { data = JSON.parse(text); } catch { return { items: [], total: null, ok: false }; }

    const list: { FSRQ: string; DWJZ: string; LJJZ: string; SGZT: string; SHZT: string }[] = data?.Data?.LSJZList ?? [];
    const totalRaw = Number(data?.Data?.TotalCount);
    return {
      items: list.map((item) => ({
        date: item.FSRQ,
        nav: parseFloat(item.DWJZ),
        cumNav: parseFloat(item.LJJZ),
        sgzt: item.SGZT ?? "",
        shzt: item.SHZT ?? "",
      })),
      total: Number.isFinite(totalRaw) && totalRaw > 0 ? totalRaw : null,
      ok: true,
    };
  } catch {
    return { items: [], total: null, ok: false };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Batch fetch a fund's historical NAVs for the given range.
 * Returns the NAV list sorted by date descending, including purchase/redemption status.
 *
 * 东财 lsjz 每页只给 20 条：以前一页一页串行翻，一次补几年（几百条 = 几十页）在容器里
 * 单页 3~4s，能拖到两分钟（2026-12-04 用户报「执行计划任务卡在预加载净值」）。
 * 现在先取第 1 页拿 TotalCount，剩下几页按 NAV_PAGE_CONCURRENCY 并发取，失败页补重试一次。
 */
export async function fetchHistoricalNavList(
  fundCode: string,
  startDate: string,
  endDate: string
): Promise<NavListItem[]> {
  const first = await fetchNavPage(fundCode, startDate, endDate, 1);
  if (!first.ok && first.items.length === 0) return [];

  const collected = new Map<string, NavListItem>();
  for (const item of first.items) collected.set(item.date, item);

  const pageCount = first.total != null
    ? Math.min(NAV_MAX_PAGES, Math.max(1, Math.ceil(first.total / NAV_PAGE_SIZE)))
    : null;

  if (pageCount == null) {
    // 接口没给 TotalCount：退回逐页串行，直到某页不足 20 条。
    let pageIndex = 2;
    let previousSize = first.items.length;
    while (previousSize >= NAV_PAGE_SIZE && pageIndex <= NAV_MAX_PAGES) {
      const page = await fetchNavPage(fundCode, startDate, endDate, pageIndex);
      if (!page.ok) break;
      for (const item of page.items) collected.set(item.date, item);
      previousSize = page.items.length;
      pageIndex++;
    }
  } else {
    const pending: number[] = [];
    for (let pageIndex = 2; pageIndex <= pageCount; pageIndex++) pending.push(pageIndex);
    let cursor = 0;
    const failedPages: number[] = [];
    const workers = Math.min(NAV_PAGE_CONCURRENCY, pending.length);
    await Promise.all(Array.from({ length: workers }, async () => {
      while (cursor < pending.length) {
        const pageIndex = pending[cursor];
        cursor++;
        const page = await fetchNavPage(fundCode, startDate, endDate, pageIndex);
        if (!page.ok) {
          failedPages.push(pageIndex);
          continue;
        }
        for (const item of page.items) collected.set(item.date, item);
      }
    }));
    // 并发时偶发单页超时/限流：串行补一次，缺一页就等于缺一段净值，宁可多等一次。
    for (const pageIndex of failedPages) {
      const page = await fetchNavPage(fundCode, startDate, endDate, pageIndex);
      if (!page.ok) continue;
      for (const item of page.items) collected.set(item.date, item);
    }
  }

  return Array.from(collected.values()).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

/**
 * Find the NAV for the target date in a preloaded NAV list (exact match).
 */

/**
 * Find the NAV for the target date or the most recent trading day before it (fallback lookup).
 */

/**
 * 批量写净值的并发上限。
 *
 * 一段历史净值动辄几百条，逐条 `await setFundNav` 就是几百次 DB 往返 ——
 * 东财接口早已批量抓回，写入却还是一条条，导入/补缺因此仍要等好几秒。
 * 这里用有界并发把往返数压到 ~N/8，同时不打满 pg 连接池（桌面 SQLite 由
 * Prisma 内部串行化，并发 Promise 不会真的并发写库）。
 * 不能改用 createMany({ skipDuplicates })：净值/cumNav/申购状态可能更新，
 * 必须保留 setFundNav 的 upsert 覆盖语义。
 */
const NAV_WRITE_CONCURRENCY = 8;

/**
 * Write a historical NAV list into the cache table in bulk (including purchase status).
 */
export async function preloadNavListToCache(
  fundCode: string,
  navList: NavListItem[]
): Promise<number> {
  if (navList.length === 0) return 0;
  // Check if any entry has a restricted purchase status and fetch purchase limit if so
  const hasRestriction = navList.some(n => n.sgzt?.includes("\u9650\u5236"));
  let purchaseLimit: number | null = null;
  if (hasRestriction) {
    purchaseLimit = await fetchPurchaseLimit(fundCode);
  }
  const writes = navList.map((navItem) => ({
    navDate: utcDate(navItem.date),
    nav: navItem.nav,
    cumNav: navItem.cumNav,
    sgzt: navItem.sgzt,
    // 与逐条版本一致：只有「限制」状态才带当日上限；否则传 undefined 让 Prisma 不覆盖该列。
    limit: navItem.sgzt?.includes("\u9650\u5236") ? (purchaseLimit ?? undefined) : undefined,
  }));
  let written = 0;
  let cursor = 0;
  const runners = Array.from({ length: Math.min(NAV_WRITE_CONCURRENCY, writes.length) }, async () => {
    while (cursor < writes.length) {
      const item = writes[cursor++];
      try {
        await setFundNav(fundCode, item.navDate, item.nav, item.cumNav, item.sgzt, item.limit);
        written++;
      } catch {
        // A single failed write must not abort the whole batch
      }
    }
  });
  await Promise.all(runners);
  return written;
}

export type FundNavCacheRangeRequest = {
  fundCode: string;
  startDate: string;
  endDate: string;
};

type FundNavCacheRangeRefreshResult = {
  requested: number;
  rangeCount: number;
  fundCount: number;
  fetched: number;
  written: number;
  failed: number;
  ranges: Array<FundNavCacheRangeRequest & {
    fetched: number;
    written: number;
    ok: boolean;
    error?: string;
  }>;
};

function isYmd(value: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/**
 * Batch fill the historical NAV cache for the given fund/date ranges.
 *
 * Callers may pass multiple missing dates; they are merged per fund into a minimal
 * date range, fetched at once through the historical NAV API, then written to FundNavCache.
 */
export async function refreshFundNavCacheRanges(
  requests: FundNavCacheRangeRequest[],
  options?: { concurrency?: number },
): Promise<FundNavCacheRangeRefreshResult> {
  const grouped = new Map<string, { fundCode: string; startDate: string; endDate: string; requested: number }>();

  for (const request of requests) {
    const fundCode = request.fundCode.trim();
    const startDate = request.startDate.trim();
    const endDate = request.endDate.trim();
    if (!fundCode || !isYmd(startDate) || !isYmd(endDate)) continue;
    const from = startDate <= endDate ? startDate : endDate;
    const to = startDate <= endDate ? endDate : startDate;
    const current = grouped.get(fundCode);
    if (!current) {
      grouped.set(fundCode, { fundCode, startDate: from, endDate: to, requested: 1 });
    } else {
      current.startDate = current.startDate < from ? current.startDate : from;
      current.endDate = current.endDate > to ? current.endDate : to;
      current.requested += 1;
    }
  }

  let fetched = 0;
  let written = 0;
  let failed = 0;
  const queue = Array.from(grouped.values());
  const ranges: FundNavCacheRangeRefreshResult["ranges"] = new Array(queue.length);

  // 逐支串行时，一个账单的十几支基金要排完才能出预览（每支还可能翻好几页）。
  // 这里按基金并发，默认 4 —— 已经是第三方接口，再高容易被限流。
  const concurrency = Math.max(1, Math.min(options?.concurrency ?? 4, queue.length || 1));
  let cursor = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (cursor < queue.length) {
      const index = cursor;
      cursor += 1;
      const range = queue[index];
      try {
        const navList = await fetchHistoricalNavList(range.fundCode, range.startDate, range.endDate);
        const rangeWritten = navList.length > 0 ? await preloadNavListToCache(range.fundCode, navList) : 0;
        fetched += navList.length;
        written += rangeWritten;
        ranges[index] = {
          fundCode: range.fundCode,
          startDate: range.startDate,
          endDate: range.endDate,
          fetched: navList.length,
          written: rangeWritten,
          ok: true,
        };
      } catch (error) {
        failed++;
        ranges[index] = {
          fundCode: range.fundCode,
          startDate: range.startDate,
          endDate: range.endDate,
          fetched: 0,
          written: 0,
          ok: false,
          error: error instanceof Error ? error.message : "Fetch failed",
        };
      }
    }
  }));

  return {
    requested: requests.length,
    rangeCount: grouped.size,
    fundCount: grouped.size,
    fetched,
    written,
    failed,
    ranges: ranges.filter(Boolean),
  };
}

/**
 * Convert a date string to a UTC Date (avoids timezone issues).
 */
function utcDate(dateStr: string): Date {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

async function getFundAccountNavContext(accountId?: string) {
  if (!accountId) return null;
  return prisma.account.findUnique({
    where: { id: accountId },
    select: { householdId: true, tradingCalendar: true },
  });
}

/**
 * Query a fund NAV (smart fetch).
 * Flow: check cache first → call the API when missing → write to cache → return the result.
 *
 * Usage:
 * - navDate must be built with utcDate() so the time is T00:00:00Z
 *   Correct: utcDate("2026-05-25") → 2026-05-25T00:00:00.000Z
 *   Wrong: new Date("2026-05-25") → may shift to T16:00:00Z in some environments
 *
 * Return value:
 * - dateMatch=true: the NAV date equals the requested date, safe for share calculation
 * - dateMatch=false: the NAV date differs from the requested date (e.g. a historical date
 *   was requested but the API returned the latest available NAV). The actualDate field
 *   contains the real NAV date and can be used to update the confirmation date.
 * - null: neither the cache nor the API has data
 *
 * @param fundCode Fund code
 * @param navDate NAV date (must be a Date built with utcDate, ensuring T00:00:00Z)
 * @param accountId Fund account ID (optional; used to prefer the account default API and institution scenarios)
 * @returns NAV info (nav, cumNav, dateMatch, actualDate) or null
 */
export async function getFundNav(
  fundCode: string,
  navDate: Date,
  accountId?: string,
  /**
   * `network: false` → 只读缓存，未命中直接返回 null（导入预览要秒出明细时用）。
   * `diagnostics` → 传空对象进来，取数失败时会被填成可读的失败路径（哪个源、什么状态）。
   */
  options?: { network?: boolean; diagnostics?: FundNavQueryDiagnostics },
): Promise<{ nav: number; cumNav: number | null; dateMatch: boolean; actualDate?: string } | null> {
  // 1. Query the cache table first
  const cached = await getFundNavFromCacheOnly(fundCode, navDate);

  // 读净值不写 FundProfile：资料库的写入只发生在基金资料页。
  if (cached) return { ...cached, dateMatch: true }; // Cache dates always match

  if (options?.network === false) return null;

  // 2. Cache miss: fetch from the external API (trying configured priorities)
  const dateStr = navDate.toISOString().slice(0, 10);
  const apiData = await queryFundNav(fundCode, dateStr, accountId, options?.diagnostics);

  if (!apiData) return null;

  // 3. Check whether the NAV date matches the requested date
  const actualNavDate = apiData.date ? utcDate(apiData.date) : navDate;
  const actualDateStr = actualNavDate.toISOString().slice(0, 10);
  const dateMatch = actualDateStr === dateStr;

  // 4. As long as the external API returned a NAV, write it to the cache using the actual
  //    NAV date so fetched data is not left uncached.
  try {
    await setFundNav(
      fundCode,
      actualNavDate,
      apiData.nav,
      apiData.cumNav ?? undefined,
    );
  } catch (error) {
    console.warn("Failed to cache fund NAV", { fundCode, navDate: actualDateStr, error });
  }

  // 5. Return the result (including date-match info and the actual NAV date)
  return {
    nav: apiData.nav,
    cumNav: apiData.cumNav ?? null,
    dateMatch,
    actualDate: actualDateStr,
  };
}

/**
 * Query a NAV for the given date from the cache only. Does not call external APIs or write to the cache.
 *
 * @param fundCode Fund code
 * @param navDate NAV date (must be built with utcDate, ensuring T00:00:00Z)
 * @returns NAV info (nav, cumNav, sgzt) or null when not cached
 */
interface NavCacheEntry {
  nav: number;
  cumNav: number | null;
  sgzt: string | null;
  purchaseLimit: number | null;
}

export async function getFundNavFromCacheOnly(
  fundCode: string,
  navDate: Date
): Promise<NavCacheEntry | null> {
  const record = await prisma.fundNavCache.findUnique({
    where: { fundCode_navDate: { fundCode, navDate } },
  });
  if (!record) return null;
  return {
    nav: Number(record.nav),
    cumNav: record.cumNav ? Number(record.cumNav) : null,
    sgzt: record.sgzt ?? null,
    purchaseLimit: record.purchaseLimit ?? null,
  };
}

/**
 * Scrape the fund's daily purchase limit from the Tiantian Fund detail page.
 * Only called when sgzt contains the restricted purchase status token.
 */
const PURCHASE_LIMIT_CACHE = new Map<string, number | null>();

async function fetchPurchaseLimit(fundCode: string): Promise<number | null> {
  if (PURCHASE_LIMIT_CACHE.has(fundCode)) return PURCHASE_LIMIT_CACHE.get(fundCode) ?? null;
  // 这个 HTML 页只用来补「单日累计购买上限」，拿不到也不影响净值入库。
  // 以前没有超时：远端连接一旦卡住，整个预加载/补记请求就跟着挂到分钟级
  // （2026-12-04 用户报「执行计划任务」卡在预加载净值两分钟，东财首包当时 4s+）。
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`http://fundf10.eastmoney.com/jjjz_${fundCode}.html`, {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
      cache: "no-store",
      signal: controller.signal,
    });
    const html = await res.text();
    const m = html.match(/\u5355\u65E5\u7D2F\u8BA1\u8D2D\u4E70\u4E0A\u9650(\d+)\u5143/);
    const limit = m ? parseInt(m[1], 10) : null;
    PURCHASE_LIMIT_CACHE.set(fundCode, limit);
    return limit;
  } catch {
    // 失败不缓存，下一次还能重试；但也别把「拿不到」当成「无上限」写进库。
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Update a fund NAV (cache table).
 * Force-syncs the NAV into the FundNavCache table.
 *
 * @param fundCode Fund code
 * @param navDate NAV date (must be built with utcDate, ensuring T00:00:00Z)
 * @param nav Unit NAV
 * @param cumNav Cumulative NAV (optional)
 * @param sgzt Purchase status from the external provider.
 * @param purchaseLimit Daily purchase cap in yuan (optional; parsed from the provider page).
 */
export async function setFundNav(
  fundCode: string,
  navDate: Date,
  nav: number,
  cumNav?: number | null,
  sgzt?: string | null,
  purchaseLimit?: number | null
): Promise<void> {
  await prisma.fundNavCache.upsert({
    where: { fundCode_navDate: { fundCode, navDate } },
    create: { fundCode, navDate, nav, cumNav, sgzt, purchaseLimit },
    update: { nav, cumNav, sgzt, purchaseLimit },
  });
}

/**
 * Query a fund's latest NAV.
 * Reads the newest NAV record from the FundNavCache table.
 *
 * @param fundCode Fund code
 * @returns The latest NAV info or null
 */
export async function getLatestFundNav(
  fundCode: string
): Promise<{ id: string; nav: number; cumNav: number | null; navDate: Date } | null> {
  const record = await prisma.fundNavCache.findFirst({
    where: { fundCode },
    orderBy: { navDate: "desc" },
  });

  if (!record) return null;

  return {
    id: record.id,
    nav: Number(record.nav),
    cumNav: record.cumNav ? Number(record.cumNav) : null,
    navDate: record.navDate,
  };
}

/**
 * 「某个日期（含）之前最近一条净值」—— 历史估值的唯一取值口径。
 * 报表、曲线、月度浮动盈亏都必须经由这里（或它的批量版
 * `getFundNavMapOnOrBefore`），不要各自 `fundNavCache.findFirst({ lte })`。
 */
export async function getLatestFundNavOnOrBefore(
  fundCode: string,
  navDate: Date,
): Promise<{ id: string; nav: number; cumNav: number | null; navDate: Date } | null> {
  const record = await prisma.fundNavCache.findFirst({
    where: { fundCode, navDate: { lte: navDate } },
    orderBy: { navDate: "desc" },
  });

  if (!record) return null;

  return {
    id: record.id,
    nav: Number(record.nav),
    cumNav: record.cumNav ? Number(record.cumNav) : null,
    navDate: record.navDate,
  };
}

/**
 * Batch query the latest NAV for multiple fund codes.
 *
 * Returns only the newest cached record per fundCode so callers do not pull full history into JS to filter.
 */
export async function getLatestFundNavMap(
  fundCodes: string[],
): Promise<Map<string, { id: string; nav: number; cumNav: number | null; navDate: Date }>> {
  const codes = [...new Set(fundCodes.map((code) => code.trim()).filter(Boolean))];
  const result = new Map<string, { id: string; nav: number; cumNav: number | null; navDate: Date }>();
  if (codes.length === 0) return result;

  const latestDates = await prisma.fundNavCache.groupBy({
    by: ["fundCode"],
    where: { fundCode: { in: codes } },
    _max: { navDate: true },
  });

  const latestPairs = latestDates
    .map((row) => (row._max.navDate ? { fundCode: row.fundCode, navDate: row._max.navDate } : null))
    .filter((row): row is { fundCode: string; navDate: Date } => row != null);

  if (latestPairs.length === 0) return result;

  const rows = await prisma.fundNavCache.findMany({
    where: {
      OR: latestPairs.map((pair) => ({
        fundCode: pair.fundCode,
        navDate: pair.navDate,
      })),
    },
    select: {
      id: true,
      fundCode: true,
      nav: true,
      cumNav: true,
      navDate: true,
    },
  });

  for (const row of rows) {
    result.set(row.fundCode, {
      id: row.id,
      nav: Number(row.nav),
      cumNav: row.cumNav ? Number(row.cumNav) : null,
      navDate: row.navDate,
    });
  }

  return result;
}

/**
 * 批量版「≤ 目标日 的最近一条净值」：一次查询按基金分组取首条。
 * `fund-portfolio-trend` / 月度浮动盈亏等按月末估值的地方统一走它。
 */
export async function getFundNavMapOnOrBefore(
  fundCodes: readonly string[],
  navDate: Date,
): Promise<Map<string, { nav: number; cumNav: number | null; navDate: Date }>> {
  const codes = [...new Set(fundCodes.map((code) => code.trim()).filter(Boolean))];
  const result = new Map<string, { nav: number; cumNav: number | null; navDate: Date }>();
  if (codes.length === 0) return result;

  const rows = await prisma.fundNavCache.findMany({
    where: { fundCode: { in: codes }, navDate: { lte: navDate } },
    orderBy: [{ fundCode: "asc" }, { navDate: "desc" }],
    select: { fundCode: true, navDate: true, nav: true, cumNav: true },
  });
  for (const row of rows) {
    if (result.has(row.fundCode)) continue;
    result.set(row.fundCode, {
      nav: Number(row.nav),
      cumNav: row.cumNav == null ? null : Number(row.cumNav),
      navDate: row.navDate,
    });
  }
  return result;
}

export async function getEffectiveLatestFundNavMap(
  fundCodes: string[],
  now: Date = new Date(),
): Promise<Map<string, { id: string; nav: number; cumNav: number | null; navDate: Date }>> {
  const codes = [...new Set(fundCodes.map((code) => code.trim()).filter(Boolean))];
  const rawLatest = await getLatestFundNavMap(codes);
  if (codes.length === 0) return rawLatest;

  const profiles = await getFundProfiles(codes);
  const profileByCode = new Map(profiles.map((profile) => [profile.fundCode, profile]));
  const result = new Map<string, { id: string; nav: number; cumNav: number | null; navDate: Date }>();

  await Promise.all(codes.map(async (fundCode) => {
    const profile = profileByCode.get(fundCode);
    const targetDate = latestFundNavTargetDateForOffset({
      navDateOffset: profile?.navDateOffset ?? 0,
      tradingCalendar: profile ? fundTradingCalendarForProfile(profile) : "cn_fund",
      now,
    });
    const targetNavDate = utcDate(targetDate);
    const latest = rawLatest.get(fundCode);
    if (latest && latest.navDate.getTime() <= targetNavDate.getTime()) {
      result.set(fundCode, latest);
      return;
    }
    const bounded = await getLatestFundNavOnOrBefore(fundCode, targetNavDate);
    if (bounded) result.set(fundCode, bounded);
  }));

  return result;
}

async function resolveEffectiveLatestNavTarget(fundCode: string, accountId?: string, now: Date = new Date()) {
  const account = await getFundAccountNavContext(accountId);
  const profile = await getFundProfile(fundCode);
  const tradingCalendar = profile
    ? fundTradingCalendarForProfile(profile)
    : account?.tradingCalendar ?? "cn_fund";
  return latestFundNavTargetDateForOffset({
    navDateOffset: profile?.navDateOffset ?? 0,
    tradingCalendar,
    now,
  });
}

/**
 * Refresh the latest available NAV for a fund and persist it through FundNavCache.
 *
 * This is intended for mobile/background daily sync. It deliberately asks the
 * configured fund API for the latest available trading-day NAV without using
 * the phone's local date as business truth. The API result's own date is used
 * as the cache key.
 */
export async function refreshLatestFundNav(
  fundCode: string,
  accountId?: string,
  diagnostics?: FundNavQueryDiagnostics,
): Promise<{ id: string; nav: number; cumNav: number | null; navDate: Date } | null> {
  const targetDate = await resolveEffectiveLatestNavTarget(fundCode, accountId);
  const targetNavDate = utcDate(targetDate);
  const cached = await getFundNavFromCacheOnly(fundCode, targetNavDate);
  if (cached) return getLatestFundNavOnOrBefore(fundCode, targetNavDate);

  const apiData = await queryFundNav(fundCode, targetDate, accountId, diagnostics);
  if (!apiData?.date || !Number.isFinite(apiData.nav)) {
    return getLatestFundNavOnOrBefore(fundCode, targetNavDate);
  }

  const navDate = utcDate(apiData.date);
  await setFundNav(
    fundCode,
    navDate,
    apiData.nav,
    apiData.cumNav ?? null,
  );

  return getLatestFundNavOnOrBefore(fundCode, targetNavDate);
}

type RefreshHeldFundLatestNavsResult = {
  checked: number;
  latestNavAvailable: number;
  failed: number;
  fundCodes: string[];
};

const HOLDING_NAV_REFRESH_CONCURRENCY = 4;

/**
 * Refresh latest NAV for currently held fund-like positions.
 *
 * Current holdings are rows with remaining units or pending buy cost. Closed
 * historical holdings are skipped so daily background checks stay lightweight.
 */
export async function refreshHeldFundLatestNavs(options: {
  householdId?: string;
  accountId?: string;
}): Promise<RefreshHeldFundLatestNavsResult> {
  const householdId = options.householdId?.trim();
  const accountId = options.accountId?.trim();
  if (!householdId && !accountId) {
    throw new Error("refreshHeldFundLatestNavs requires householdId or accountId");
  }

  const holdings = await prisma.fundHolding.findMany({
    where: {
      ...(accountId ? { accountId } : {}),
      OR: [
        { units: { gt: 0 } },
        { pendingCost: { gt: 0 } },
      ],
      Account: {
        ...(householdId ? { householdId } : {}),
        kind: AccountKind.investment,
        isActive: true,
        isPlaceholder: false,
        OR: [
          { investProductType: null },
          // 货基不刷净值：它的「净值」恒为 1，东财返回的是每万份收益，
          // 写进 FundNavCache 会被下游当成净值乘份额。收益数据走 MoneyFundYield。
          { investProductType: FundProductType.fund },
        ],
      },
    },
    select: {
      accountId: true,
      fundCode: true,
      Account: { select: { investProductType: true } },
    },
    orderBy: [
      { accountId: "asc" },
      { fundCode: "asc" },
    ],
  });

  let latestNavAvailable = 0;
  let failed = 0;
  const fundCodes = new Set<string>();
  // 每只基金的耗时：外网单次 ~4s，失败会重试到超时，只有逐只计时才能看出是谁把整轮拖到分钟级。
  const timings: string[] = [];

  for (let offset = 0; offset < holdings.length; offset += HOLDING_NAV_REFRESH_CONCURRENCY) {
    const batch = holdings.slice(offset, offset + HOLDING_NAV_REFRESH_CONCURRENCY);
    await Promise.all(batch.map(async (holding) => {
      const fundCode = holding.fundCode.trim();
      if (!fundCode) return;
      fundCodes.add(fundCode);
      // 兜底：即使查询条件被改动，也不给货基写净值缓存。
      if (holding.Account?.investProductType === FundProductType.money) return;
      const startedAt = Date.now();
      try {
        // 只刷净值。基金名不在这里维护：名字只由 FundProfile 持有，
        // 且只允许在基金资料页写入。
        const latestNav = await refreshLatestFundNav(fundCode, holding.accountId);
        timings.push(`${fundCode} ${Date.now() - startedAt}ms${latestNav ? "" : "(无数据)"}`);
        if (!latestNav) return;
        latestNavAvailable++;
      } catch {
        timings.push(`${fundCode} ${Date.now() - startedAt}ms(失败)`);
        failed++;
      }
    }));
  }

  logger.info(
    `[fund/nav] 刷新持仓净值 检查 ${holdings.length} 只 成功 ${latestNavAvailable} 失败 ${failed}${timings.length > 0 ? ` | ${timings.join(", ")}` : ""}`,
    "fund/nav",
  );

  return {
    checked: holdings.length,
    latestNavAvailable,
    failed,
    fundCodes: [...fundCodes],
  };
}
