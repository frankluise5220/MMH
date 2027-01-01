/**
 * Cross-request cache module for the display layer
 *
 * Cache scope:
 * - Common data uses unstable_cache across requests and is refreshed by its tags.
 * - Account-dependent loaders use React.cache() only to deduplicate calls within
 *   the current request; a later request reads the database again.
 * - Do not treat request-level deduplication as a durable cache or skip required reads.
 */

import { cache } from "react";
import { unstable_cache } from "next/cache";
import { prisma } from "@/lib/db/prisma";
import { computeFixedAssetPositionDisplay, computeInvestBalances, computePositionDisplay } from "@/lib/invest-balance";
import {
  CATEGORY_HIERARCHY_NORMALIZATION_VERSION,
  normalizeDefaultCategoryHierarchyForHousehold,
} from "@/lib/default-categories";
import type { HouseholdContext } from "@/lib/server/household-scope";
import { loadStockHoldingReport } from "@/lib/server/stock-holding-report";
import { loadFundHoldingReport } from "@/lib/server/fund-holding-report";
import { listPreciousMetalDictionaries } from "@/lib/server/precious-metals";
import { entryBusinessLinkSummaryInclude } from "@/lib/server/entry-business-link";
import { loadFundTransactionEntryLike } from "@/lib/fund/transactions";
import {
  loadBondTransactionEntryLike,
  loadPreciousMetalTransactionEntryLike,
  loadPropertyTransactionEntryLike,
  loadWealthTransactionEntryLike,
} from "@/lib/server/business-transaction-entries";
import { txRecordAccountScopeWhere } from "@/lib/transaction-account-scope";
import { loadReadableTagsByRecentUse } from "@/lib/server/tag-scope";
import { categoryOrderBy } from "@/lib/category-order";
import { DETAIL_ALL_PAGE_SIZE } from "@/lib/detail-pagination-preference";
import { queryDetailPage } from "@/lib/server/detail-page-query";
import { parseDetailDateRange, type DetailFilters } from "@/lib/server/detail-query-filters";

// ── Types ──

type CommonData = Awaited<ReturnType<typeof _loadCommonData>>;


// ── Common base data (shared across accounts, cached across requests) ──

async function _loadCommonData(hidFilter: { householdId: string }) {
  await normalizeDefaultCategoryHierarchyForHousehold(prisma, hidFilter.householdId);

  const [categories, accounts, tags, groups, institutions, counterparties, preciousMetalDictionaries] = await Promise.all([
    prisma.category.findMany({
      where: { ...hidFilter },
      orderBy: categoryOrderBy(),
    }),
    prisma.account.findMany({
      where: { isPlaceholder: { not: true }, ...hidFilter },
      include: {
        Institution: true,
        Counterparty: true,
        // 所有人 = 分组 + 配对家庭成员；简称也要跟着账户走，
        // 导入预览按「墨·招商银行储蓄卡(9447)」匹配时才认得出「墨」是谁。
        AccountGroup: {
          include: { Institution: { select: { name: true, shortName: true } } },
        },
        AccountAlias: true,
      },
      orderBy: [{ isActive: "desc" }, { name: "asc" }],
    }),
    loadReadableTagsByRecentUse(hidFilter.householdId),
    prisma.accountGroup.findMany({
      where: { ...hidFilter },
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    }),
    prisma.institution.findMany({
      where: { ...hidFilter },
      orderBy: { name: "asc" },
    }),
    prisma.counterparty.findMany({
      where: { ...hidFilter },
      orderBy: [{ type: "asc" }, { name: "asc" }],
    }),
    listPreciousMetalDictionaries(hidFilter.householdId),
  ]);
  return { categories, accounts, tags, groups, institutions, counterparties, preciousMetalDictionaries };
}

/** Cross-request cache: data that does not vary by account */
// Bump the cache key whenever serialized object fields are added or removed;
// otherwise old objects may lack a field and make `field === true` always false
// (observed with isReimbursable on 2026-09-21).
// 2026-11-22 卡别：Account 新增 cardRole 列（与已有的 cardHolderName / primaryCardId
// 一起），旧缓存对象没有这些字段，编辑窗会读成空并提交空值（服务端会拒绝保存）。
// 2026-12-04 标签停用：Tag 新增 isActive，旧缓存对象没有该字段会让新建交易下拉
// 把停用标签继续列出来（`isActive === false` 判不到）。
const COMMON_DATA_CACHE_VERSION = "2026-12-04-tag-active-v1";
export const loadCommonData = unstable_cache(
  _loadCommonData,
  ["common-data", CATEGORY_HIERARCHY_NORMALIZATION_VERSION, COMMON_DATA_CACHE_VERSION],
  {
    revalidate: false,
    tags: ["common-data"],
  },
);

// ── Per-account data (request-level cache, deduplicated only within the same request) ──

export const loadSelectedAccount = cache(
  async (accountId: string | undefined, hidFilter: { householdId: string }) => {
    if (!accountId) return null;
    return prisma.account.findFirst({
      where: { id: accountId, isPlaceholder: { not: true }, ...hidFilter },
      include: {
        Institution: true,
        Counterparty: true,
        AccountGroup: true,
        SettlementAgreement: { select: { annualRate: true, termValue: true, dueDate: true } },
      },
    });
  },
);

// ── entries data (request-level cache) ──

async function _loadEntriesForAccount(
  accountId: string,
  hidFilterStr: string,
) {
  const hidFilter = JSON.parse(hidFilterStr) as { householdId: string };
  const hid = { householdId: hidFilter.householdId };
  const where = {
    ...txRecordAccountScopeWhere(accountId),
    deletedAt: null,
    ...hid,
    // 券 / 包抵扣的收入腿是内部平衡分录：单账户明细里券包金额算在到达账户
    // 那笔转账上（balance-reconcile 的 amountForAccount），这里不再单独列出。
    // 不能用 `source: { not: "voucher" }`：SQL 的 `<>` 会把 source 为 NULL 的
    // 普通流水整类筛掉。
    AND: [{ OR: [{ source: null }, { source: { not: "voucher" } }] }],
  };

  return prisma.txRecord.findMany({
    where,
    include: {
      EntryTag: { include: { Tag: true } },
      Attachment: { select: { id: true, name: true, mimeType: true, url: true } },
      ...entryBusinessLinkSummaryInclude,
      account: {
        include: {
          Institution: { select: { name: true, shortName: true } },
          AccountGroup: { select: { name: true } },
          Counterparty: { select: { name: true, shortName: true } },
        },
      },
      toAccount: {
        include: {
          Institution: { select: { name: true, shortName: true } },
          AccountGroup: { select: { name: true } },
          Counterparty: { select: { name: true, shortName: true } },
        },
      },
    },
    orderBy: [{ date: "desc" }, { createdAt: "desc" }],
    take: DETAIL_ALL_PAGE_SIZE,
  });
}

/**
 * Account transaction details can exceed the 2MB per-entry limit of the Next.js data cache.
 * This only uses React.cache request-level deduplication to avoid unstable_cache write failures for large accounts.
 */
export const loadEntriesForAccount = cache(_loadEntriesForAccount);

async function _loadEntriesPageForAccount(
  accountId: string | string[],
  hidFilterStr: string,
  pageValue: number,
  pageSizeValue: number,
  /**
   * 显示范围（`from~to`）。首屏必须带上它：明细默认只看最近 5 年，若 RSC 这一页
   * 按全量口径取，「共 N 条」会先显示 4 万多、chip 却写着近 5 年，一切以全量为准
   * ——时间轴就没掌控住总数和行数。
   */
  rangeStr = "",
  /**
   * 首屏多取的行数（默认等于 `pageSizeValue`）：页码仍按 `pageSizeValue` 算，
   * 多出来的行供客户端按「自适应」落地行数切片显示，见
   * `DETAIL_PAGED_FIRST_FETCH_ROWS`。
   */
  fetchRowsValue?: number,
  /**
   * 表头徽标的分母口径：与首屏同一趟查询一起数出来（见 `queryDetailPage`
   * 的 `unfilteredCountFilters`）。不传就完全不产生额外开销。
   */
  unfilteredCountFilters?: DetailFilters | null,
) {
  const hidFilter = JSON.parse(hidFilterStr) as { householdId: string; filters?: DetailFilters | null };
  const hid = { householdId: hidFilter.householdId };
  const accountIds = Array.isArray(accountId) ? accountId : [accountId];
  const sortAccountId = Array.isArray(accountId) ? undefined : accountId;
  const pageSize = Math.max(1, Math.min(Math.floor(pageSizeValue) || 20, DETAIL_ALL_PAGE_SIZE));

  const pageData = await queryDetailPage({
    accountIds,
    householdId: hidFilter.householdId,
    page: pageValue,
    pageSize,
    fetchRows: fetchRowsValue,
    sortAccountId,
    includeRunningBalances: !!sortAccountId,
    filters: hidFilter.filters ?? null,
    dateRange: rangeStr ? parseDetailDateRange(rangeStr) : null,
    unfilteredCountFilters,
  });
  const pageRows = pageData.pageIds.length > 0
    ? await prisma.txRecord.findMany({
        where: {
          id: { in: pageData.pageIds },
          deletedAt: null,
          ...hid,
        },
        include: {
          EntryTag: { include: { Tag: true } },
          Attachment: { select: { id: true, name: true, mimeType: true, url: true } },
          ...entryBusinessLinkSummaryInclude,
          account: {
            include: {
              Institution: { select: { name: true, shortName: true } },
              AccountGroup: { select: { name: true } },
              Counterparty: { select: { name: true, shortName: true } },
            },
          },
          toAccount: {
            include: {
              Institution: { select: { name: true, shortName: true } },
              AccountGroup: { select: { name: true } },
              Counterparty: { select: { name: true, shortName: true } },
            },
          },
        },
      })
    : [];
  const pageRowById = new Map(pageRows.map((entry) => [entry.id, entry]));

  return {
    entries: pageData.pageIds
      .map((id) => pageRowById.get(id))
      .filter((entry): entry is (typeof pageRows)[number] => !!entry),
    runningBalanceById: pageData.runningBalanceById,
    ledgerClosingBalance: pageData.ledgerClosingBalance,
    totalCount: pageData.totalCount,
    unfilteredTotalCount: pageData.unfilteredTotalCount,
    page: pageData.page,
  };
}

/**
 * Loads only the requested detail page. Ordering/running-balance uses a
 * scalar-only ledger so large accounts do not serialize attachments or tags.
 */
export const loadEntriesPageForAccount = cache(_loadEntriesPageForAccount);

async function _loadInvestBalances(_hidFilterStr: string) {
  const hidFilter = JSON.parse(_hidFilterStr) as { householdId: string };
  const ctx: HouseholdContext = {
    householdId: hidFilter.householdId,
    hidFilter,
    user: null,
  };

  const balances = await computeInvestBalances(ctx);
  return Object.fromEntries(balances);
}

export const loadInvestBalances = unstable_cache(
  _loadInvestBalances,
  ["invest-balances"],
  { revalidate: false, tags: ["invest-balances", "fund-holding"] },
);

async function _loadFixedAssetPositionDisplay(hidFilterStr: string, accountId: string) {
  const hidFilter = JSON.parse(hidFilterStr) as { householdId: string };
  const ctx: HouseholdContext = {
    householdId: hidFilter.householdId,
    hidFilter,
    user: null,
  };
  return accountId
    ? computePositionDisplay(ctx, accountId)
    : computeFixedAssetPositionDisplay(ctx);
}

/** Cross-request cache for fixed-asset positions. */
export const loadFixedAssetPositionDisplay = unstable_cache(
  _loadFixedAssetPositionDisplay,
  // v2：历史持有行新增 assetType / status，换 key 让旧缓存（缺这两个字段）自然失效。
  ["fixed-asset-display-v2"],
  { revalidate: false, tags: ["fixed-asset-display", "invest-balances"] },
);

async function _loadFixedAssetTransactionEntries(householdId: string, accountIdsStr: string) {
  const accountIds = JSON.parse(accountIdsStr) as string[];
  return loadPropertyTransactionEntryLike({ householdId, accountIds });
}

/** Cross-request cache for the serialized fixed-asset transaction detail list. */
export const loadFixedAssetTransactionEntries = unstable_cache(
  _loadFixedAssetTransactionEntries,
  ["fixed-asset-transactions"],
  { revalidate: false, tags: ["fixed-asset-transactions"] },
);

async function _loadStockHoldingReport(
  hidFilterStr: string,
  accountIdsStr: string,
) {
  const hidFilter = JSON.parse(hidFilterStr) as { householdId: string };
  const accountIds = JSON.parse(accountIdsStr) as string[];
  const ctx: HouseholdContext = {
    householdId: hidFilter.householdId,
    hidFilter,
    user: null,
  };
  return loadStockHoldingReport(ctx, {
    accountIds: accountIds.length > 0 ? accountIds : undefined,
  });
}

/** Cross-request cache: the stock holding P&L report reads recalculated StockHolding rows and does not re-query the DB per page filter */
export const loadCachedStockHoldingReport = unstable_cache(
  _loadStockHoldingReport,
  ["stock-holding-report"],
  { revalidate: false, tags: ["stock-holding-report", "invest-balances"] },
);

async function _loadFundHoldingReport(
  hidFilterStr: string,
  accountIdsStr: string,
  fundCompaniesStr: string,
) {
  const hidFilter = JSON.parse(hidFilterStr) as { householdId: string };
  const accountIds = JSON.parse(accountIdsStr) as string[];
  const fundCompanies = JSON.parse(fundCompaniesStr) as string[];
  const ctx: HouseholdContext = {
    householdId: hidFilter.householdId,
    hidFilter,
    user: null,
  };
  return loadFundHoldingReport(ctx, {
    accountIds: accountIds.length > 0 ? accountIds : undefined,
    fundCompanies: fundCompanies.length > 0 ? fundCompanies : undefined,
  });
}

/** Cross-request cache: the fund holding summary reads the display layer (FundHolding) so numbers stay consistent with the fund detail view */
export const loadCachedFundHoldingReport = unstable_cache(
  _loadFundHoldingReport,
  ["fund-holding-report"],
  { revalidate: false, tags: ["fund-holding-report", "invest-balances"] },
);

// ── Investment account holding data (request-level cache) ──

async function _loadInvestAccountData(
  _hidFilterStr: string,
  accountId: string,
  _paramsStr: string,
) {
  const hidFilter = JSON.parse(_hidFilterStr) as { householdId: string };
  const params = JSON.parse(_paramsStr) as {
    fundSortParam: string;
    fundSortDirParam: "asc" | "desc";
    fundPageSize: number;
    fundPage: number;
    fundCodeParam: string;
    wealthProductIdParam?: string;
  };

  const ctx: HouseholdContext = {
    householdId: hidFilter.householdId,
    hidFilter,
    user: null,
  };

  const account = await prisma.account.findFirst({
    where: { id: accountId, isPlaceholder: { not: true }, ...hidFilter },
  });
  if (!account) return null;

  const positionDisplay = await computePositionDisplay(ctx, accountId);

  const dir = params.fundSortDirParam === "asc" ? 1 : -1;
  const sortFn = (a: { marketValue: number; cost: number; floatingPnL: number; floatingPnLRate: number; historicalProfit: number; fundCode: string }, b: typeof a) => {
    let value = 0;
    switch (params.fundSortParam) {
      case "fundCode": value = a.fundCode.localeCompare(b.fundCode); break;
      case "cost": value = a.cost - b.cost; break;
      case "floatingPnL": value = a.floatingPnL - b.floatingPnL; break;
      case "floatingPnLRate": value = a.floatingPnLRate - b.floatingPnLRate; break;
      case "historicalProfit": value = a.historicalProfit - b.historicalProfit; break;
      case "marketValue":
      default: value = a.marketValue - b.marketValue; break;
    }
    return value * dir;
  };

  positionDisplay.positions = [...positionDisplay.positions].sort(sortFn);

  const clearedSortFn = (a: { fundCode: string; firstBuyDate: string; clearedDate: string; returnRate: number; historicalProfit: number }, b: typeof a) => {
    let value = 0;
    switch (params.fundSortParam) {
      case "fundCode": value = a.fundCode.localeCompare(b.fundCode); break;
      case "firstBuyDate": value = a.firstBuyDate.localeCompare(b.firstBuyDate); break;
      case "clearedDate": value = a.clearedDate.localeCompare(b.clearedDate); break;
      case "returnRate": value = a.returnRate - b.returnRate; break;
      case "historicalProfit": value = a.historicalProfit - b.historicalProfit; break;
      case "clearedDate":
      default: value = a.clearedDate.localeCompare(b.clearedDate); break;
    }
    return value * dir;
  };
  positionDisplay.clearedPositions = [...positionDisplay.clearedPositions].sort(clearedSortFn);

  const selectedFundCode =
    account.investProductType === "wealth" || account.investProductType === "advisor" || account.investProductType === "bond"
      ? (params.wealthProductIdParam || "")
      : (params.fundCodeParam || "");

  const fundEntries =
    account.investProductType === "bond"
      ? await loadBondTransactionEntryLike({
          householdId: hidFilter.householdId,
          accountIds: [accountId],
        })
      : account.investProductType === "wealth" || account.investProductType === "advisor"
        ? await loadWealthTransactionEntryLike({
            householdId: hidFilter.householdId,
            accountIds: [accountId],
          })
        : account.investProductType === "metal"
        ? await loadPreciousMetalTransactionEntryLike({
            householdId: hidFilter.householdId,
            accountIds: [accountId],
          })
        : await loadFundTransactionEntryLike({
            householdId: hidFilter.householdId,
            accountId,
            entryScope: "account",
          });

  const feeRateRecords = await prisma.fundFeeRate.findMany({
    where: { accountId },
    orderBy: { effectiveDate: "desc" },
  });
  const feeRateMap = new Map<string, string>();
  for (const fr of feeRateRecords) {
    const key = `${fr.fundCode}:${fr.feeType}`;
    if (!feeRateMap.has(key)) feeRateMap.set(key, String(fr.rate));
  }

  const confirmDaysRecords = await prisma.fundConfirmDays.findMany({
    where: { accountId },
  });
  const confirmDaysMap = new Map<string, number>();
  for (const cd of confirmDaysRecords) {
    confirmDaysMap.set(cd.fundCode, cd.days ?? 0);
  }

  const pendingByCode = new Map<string, number>();
  for (const p of positionDisplay.positions) {
    if (p.pendingCost > 0) pendingByCode.set(p.fundCode, p.pendingCost);
  }

  const filtered = selectedFundCode
    ? fundEntries.filter((e: any) =>
        account.investProductType === "bond"
          ? e.bondProductId === selectedFundCode
          : account.investProductType === "wealth" || account.investProductType === "advisor"
            ? e.wealthProductId === selectedFundCode
            : account.investProductType === "metal"
              ? e.metalTypeId === selectedFundCode
              : e.fundCode === selectedFundCode
      )
    : [];
  const totalEntries = filtered.length;
  const totalPages = Math.max(1, Math.ceil(totalEntries / params.fundPageSize));
  const safePage = Math.min(params.fundPage, totalPages);
  const pagedEntries = filtered.slice(
    (safePage - 1) * params.fundPageSize,
    safePage * params.fundPageSize,
  );

  return {
    ...positionDisplay,
    filteredEntries: pagedEntries,
    allEntries: fundEntries,
    totalEntries,
    totalPages,
    safePage,
    selectedFundCode,
    selectedWealthProductId: account.investProductType === "wealth" || account.investProductType === "advisor" || account.investProductType === "bond" ? selectedFundCode : "",
    pendingByCode: Object.fromEntries(pendingByCode),
    feeRateMap: Object.fromEntries(feeRateMap),
    confirmDaysMap: Object.fromEntries(confirmDaysMap),
    account,
  };
}

/**
 * Investment account holdings + detail data can contain a large number of allEntries.
 * The Next.js data cache has a 2MB per-entry limit, so this only does request-level deduplication to avoid unstable_cache write failures when fund details are numerous.
 */
export const loadInvestAccountData = cache(_loadInvestAccountData);
