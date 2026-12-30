import { prisma } from "@/lib/db/prisma";
import { cookies } from "next/headers";
import { TransactionType } from "@prisma/client";
import { loadAccountDisplayBalances } from "@/lib/server/account-display-balances";
import { toNumber, businessTodayUtcStart } from "@/lib/date-utils";
import { getRequestTimeZone } from "@/lib/server/business-time-zone";
import { loadHouseholdAvailableYears } from "@/lib/server/available-years";
import { Suspense } from "react";
import { ReportSelector } from "@/components/ReportSelector";
import { getReportEntryDate } from "@/lib/report-entry-date";
import type { ReportItem } from "@/components/ReportSelector";
import StatisticsCharts from "@/components/StatisticsCharts";
import { StatisticsFilterPanel } from "@/components/StatisticsFilterPanel";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { loadAssetMonthEndLevels } from "@/lib/server/asset-flow-trend";
import { loadFundAccountMoneyIncomeEntries, loadWealthStatisticSourceEntries } from "@/lib/server/investment-statistic-sources";
import { buildStatisticsCurrencyConverter } from "@/lib/server/statistics-currency";
import { buildStatisticsFundDisplayResolver } from "@/lib/server/statistics-fund-display";
import { isPureInvestmentAccount } from "@/lib/account-kind-utils";
import { accountCustomGroupKey } from "@/lib/account-kinds";
import { buildAccountOwnerOptions } from "@/lib/account-owner-options";
import {
  normalizeDefaultCategoryHierarchyForHousehold,
  SYSTEM_FINANCE_INVESTMENT_INCOME_CATEGORY,
  SYSTEM_INSURANCE_EXPENSE_CATEGORY,
  SYSTEM_INSURANCE_RETURN_CATEGORY,
} from "@/lib/default-categories";
import { addStatisticCategoryBucket, addStatisticTagBucket, buildStatisticCategoryItemsFromBuckets, buildStatisticTagItemsFromBuckets, createStatisticCategoryResolver, createStatisticDistributionCollector, getBusinessResultStatisticItems, getIncomeExpenseStatisticAmount, getInvestmentStatisticItems, isBondInterestIncomeEntry, BOND_INTEREST_INCOME_CATEGORY_CANDIDATES } from "@/lib/transaction-statistics";
import { isOpeningOrBalanceAdjustment, isCreditCardRepaymentTransfer, isLiabilityPrincipalCashFlow, TRANSACTION_SOURCE_BOND, TRANSACTION_SOURCE_MONEY_INCOME } from "@/lib/transaction-semantics";
import { getServerT } from "@/lib/server/i18n";
import { categoryOrderBy } from "@/lib/category-order";

export const dynamic = "force-dynamic";

type MonthData = {
  month: string;
  income: number;
  expense: number;
  investPnL: number;
  netTotal: number;
  cumNet: number;
};

type CategoryItem = { id: string | null; name: string; value: number; pct: number };
type TagGroupData = { id: string; name: string; color: string; value: number; pct: number };

type PnLItem = {
  id: string;
  date: string;
  fundCode: string;
  fundName: string;
  subtype: string;
  amount: number;
  profit: number;
  profitRate: number;
};

function buildStatisticsReportHref(year: number) {
  const query = new URLSearchParams();
  query.set("year", String(year));
  return `/statistics?${query.toString()}`;
}

function buildStatisticsReportMenuItems(year: number, t: (key: string) => string): ReportItem[] {
  const investmentQuery = new URLSearchParams();
  investmentQuery.set("report", "investment-profit");
  investmentQuery.set("profitPeriod", "day");
  investmentQuery.set("profitYear", String(year));

  const stockQuery = new URLSearchParams();
  stockQuery.set("report", "stock-holdings");

  const fundQuery = new URLSearchParams();
  fundQuery.set("report", "fund-holdings");

  return [
    { value: "income-expense", label: t("reports.menu.incomeExpense"), href: "/reports" },
    { value: "investment-profit", label: t("reports.menu.investmentProfit"), href: `/reports?${investmentQuery.toString()}` },
    { value: "stock-holdings", label: t("reports.menu.stockHoldings"), href: `/reports?${stockQuery.toString()}` },
    { value: "fund-holdings", label: t("reports.menu.fundHoldings"), href: `/reports?${fundQuery.toString()}` },
    { value: "cash-statistics", label: t("reports.menu.cashStatisticsCharts"), href: buildStatisticsReportHref(year) },
  ];
}

export default async function StatisticsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams;
  const t = await getServerT();
  const ctx = await getHouseholdScope();
  const { hidFilter } = ctx;
  const cookieStore = await cookies();
  const colorScheme = cookieStore.get("colorScheme")?.value ?? "red_up_green_down";
  const isRedUp = colorScheme === "red_up_green_down";

  const now = businessTodayUtcStart(await getRequestTimeZone());
  const thisYear = now.getUTCFullYear();
  const selectedYear = typeof params?.year === "string" ? parseInt(params.year, 10) : thisYear;
  const year = Number.isFinite(selectedYear) && selectedYear >= 2000 && selectedYear <= 2100 ? selectedYear : thisYear;
  const level = params?.level === "month" ? "month" : "year";
  const selectedMonth = typeof params?.month === "string" ? parseInt(params.month, 10) : 1;
  const month = Number.isFinite(selectedMonth) && selectedMonth >= 1 && selectedMonth <= 12 ? selectedMonth : 1;

  const selectedAccountIds = typeof params?.accounts === "string" && params.accounts.trim()
    ? params.accounts.split(",").map(s => s.trim()).filter(Boolean)
    : null;
  const selectedInstitutionIds = typeof params?.institutionIds === "string" && params.institutionIds.trim() ? params.institutionIds.split(",").filter(Boolean) : typeof params?.institutionId === "string" && params.institutionId.trim() ? [params.institutionId] : null;
  const selectedUserIds = typeof params?.userIds === "string" && params.userIds.trim()
    ? params.userIds.split(",").map((id) => id.trim()).filter(Boolean)
    : typeof params?.userId === "string" && params.userId.trim() ? [params.userId] : null;

  // 自定义分组（`Account.accountGroup` 标签，未分组用 `__ungrouped__`）。
  const selectedGroupKeys = typeof params?.groups === "string" && params.groups.trim()
    ? params.groups.split(",").map((key) => key.trim()).filter(Boolean)
    : null;

  const selectedTagIds = typeof params?.tags === "string" && params.tags.trim()
    ? params.tags.split(",").map(s => s.trim()).filter(Boolean)
    : null;

  await normalizeDefaultCategoryHierarchyForHousehold(prisma, ctx.householdId);

  const [allAccounts, accountKindRows, categories, allInstitutions, ownerGroups, ownerMembers, availableYears] = await Promise.all([
    prisma.account.findMany({
      where: { ...hidFilter, isActive: true, counterpartyId: null, kind: { not: "insurance" } },
      select: { id: true, name: true, kind: true, investProductType: true, userId: true, groupId: true, accountGroup: true, counterpartyId: true, numberMasked: true, Institution: { select: { id: true, name: true, type: true } } },
      orderBy: { name: "asc" },
    }),
    // 负债本金判定必须覆盖挂往来对象/已停用账户。筛选下拉那份 allAccounts
    // 排除了 counterpartyId != null 的往来款，不能拿来建 kind 表。
    prisma.account.findMany({
      where: hidFilter,
      select: { id: true, kind: true, institutionId: true, Institution: { select: { id: true, name: true } } },
    }),
    prisma.category.findMany({
      where: { ...hidFilter, type: { in: ["income", "expense"] } },
      select: { id: true, name: true, type: true },
      orderBy: categoryOrderBy(),
    }),
    prisma.institution.findMany({ where: { householdId: ctx.householdId, Account: { some: { ...hidFilter, isActive: true, counterpartyId: null, kind: { not: "insurance" } } } }, select: { id: true, name: true, type: true }, orderBy: { name: "asc" } }),
    prisma.accountGroup.findMany({ where: { householdId: ctx.householdId, Account: { some: { ...hidFilter, isActive: true, counterpartyId: null, kind: { not: "insurance" } } } }, select: { id: true, name: true, institutionId: true }, orderBy: { name: "asc" } }),
    prisma.institution.findMany({ where: { householdId: ctx.householdId, type: "family_member" }, select: { id: true, name: true } }),
    // 年份下拉候选范围：本家庭全部流水的数据首年 → 当前年。
    loadHouseholdAvailableYears(hidFilter, thisYear),
  ]);

  // 「账户所有人」一律按配对家庭成员的姓名展示（见 src/lib/account-owner-options.ts）。
  const allUsers = buildAccountOwnerOptions(ownerGroups, ownerMembers);

  const nonInvestAccountIds = allAccounts.filter((a) => !isPureInvestmentAccount(a)).map(a => a.id);
  const accountKindById = new Map(accountKindRows.map((account) => [account.id, account.kind]));
  const institutionByAccountId = new Map(
    accountKindRows.map((account) => [
      account.id,
      { id: account.Institution?.id ?? account.institutionId ?? null, name: account.Institution?.name ?? "" },
    ]),
  );

  const institutionAccountIds = selectedInstitutionIds
    ? allAccounts.filter((account) => selectedInstitutionIds.includes(account.Institution?.id ?? "")).map((account) => account.id)
    : null;
  const userAccountIds = selectedUserIds
    ? allAccounts.filter((account) => account.groupId && selectedUserIds.includes(account.groupId)).map((account) => account.id)
    : null;
  // 分组维度：分组标签 → 该组名下账户，与其他维度取交集（和筛选器里的级联口径一致）。
  const groupAccountIds = selectedGroupKeys
    ? allAccounts.filter((account) => selectedGroupKeys.includes(accountCustomGroupKey(account))).map((account) => account.id)
    : null;
  const accountScopes = [selectedAccountIds, institutionAccountIds, userAccountIds, groupAccountIds].filter((ids): ids is string[] => Boolean(ids));
  const scopedAccountIds = accountScopes.length > 0
    ? allAccounts.map((account) => account.id).filter((id) => accountScopes.every((ids) => ids.includes(id)))
    : null;
  const accountFilter = scopedAccountIds
    ? { OR: [{ accountId: { in: scopedAccountIds } }, { toAccountId: { in: scopedAccountIds } }] }
      : {};

  const periodStart = level === "month" ? new Date(Date.UTC(year, month - 1, 1)) : new Date(Date.UTC(year, 0, 1));
  const periodEnd = level === "month" ? new Date(Date.UTC(year, month, 1)) : new Date(Date.UTC(year + 1, 0, 1));
  const scopeAccountIds = scopedAccountIds ?? nonInvestAccountIds;

  // Fetch transactions for the selected period (with EntryTag).
  // 报表按生效日归期（AGENTS.md「每一处现金流入子类型白名单」+ `getReportEntryDate`）：
  // 资金流入腿的到账日可能跨期（12-30 申请、次年 01-02 到账），所以这里必须像
  // /api/v1/statistics 一样按 date 与 fundArrivalDate 双向放宽，再由 getReportEntryDate
  // 精确归期；只按 `date` 取数会让跨期赎回整笔落到错误的月份/年份。
  const allEntries = await prisma.txRecord.findMany({
    where: {
      deletedAt: null,
      ...hidFilter,
      OR: [
        { date: { gte: periodStart, lt: periodEnd } },
        { fundArrivalDate: { gte: periodStart, lt: periodEnd } },
      ],
      AND: [accountFilter],
    },
    select: {
      id: true,
      date: true,
      // 生效日解析（getReportEntryDate）依赖这两列：`expense`/`income` 取 postedAt，
      // 投资资金流入腿取到账日。缺列会让归期静默退回 `date`。
      postedAt: true,
      fundArrivalDate: true,
      type: true,
      amount: true,
      currency: true,
      source: true,
      insuranceAction: true,
      fundSubtype: true,
      fundProductType: true,
      fundCode: true,
      fundName: true,
      realizedProfit: true,
      interestAmount: true,
      principalAmount: true,
      reimbursementDifferenceAmount: true,
      reimbursementDifferenceCategoryName: true,
      depositInterest: true,
      bondInterest: true,
      bondFee: true,
      fundFee: true,
      fundUnits: true,
      fundNav: true,
      categoryId: true,
      categoryName: true,
      accountId: true,
      toAccountId: true,
      locationId: true,
      locationName: true,
      EntryTag: { select: { tagId: true, Tag: { select: { id: true, name: true, color: true } } } },
    },
    orderBy: { date: "asc" },
  });
  const representedInvestmentEntryIds = new Set(
    allEntries
      .filter((entry) => entry.type === TransactionType.investment && getInvestmentStatisticItems(entry).length > 0)
      .map((entry) => entry.id),
  );
  const wealthStatisticEntries = await loadWealthStatisticSourceEntries(ctx, {
    start: periodStart,
    endExclusive: periodEnd,
    accountIds: scopedAccountIds,
    tagIds: selectedTagIds,
    excludeEntryIds: representedInvestmentEntryIds,
  });
  // 真正货基账户（kind=investment/money）的每日万份收益结转行。结转行没有标签，
  // 按标签筛选时整批不计入。
  const fundAccountMoneyIncomeEntries = selectedTagIds?.length
    ? []
    : await loadFundAccountMoneyIncomeEntries(ctx, {
        includeUnitIncreases: true,
        start: periodStart,
        endExclusive: periodEnd,
        accountIds: scopedAccountIds,
      });

  // ── Tag filter ──
  const filteredEntries = allEntries.filter(e =>
    !isOpeningOrBalanceAdjustment(e) && (!selectedTagIds || e.EntryTag.some(et => selectedTagIds.includes(et.tagId))),
  );

  // Multi-currency statistics: every entry is converted to the household base
  // currency using the latest stored FX rates. Entries whose currency has no
  // stored rate stay out of the totals (reported via missingFxCurrencies).
  const fx = await buildStatisticsCurrencyConverter(ctx.householdId, [
    ...filteredEntries,
    ...wealthStatisticEntries,
    ...fundAccountMoneyIncomeEntries,
    ...allAccounts.map((account) => ({ accountId: account.id })),
  ]);
  // 只有投资行会用到这个解析器（盈亏列表的基金名/代码）。把 4000 条普通收支一起
  // 丢进去，会白做几轮跨三张表的关联查询（实测 1.2-4 秒）。
  const resolvePnlFundDisplay = await buildStatisticsFundDisplayResolver(
    filteredEntries.filter((entry) => entry.type === TransactionType.investment),
    ctx.householdId,
  );

  // ── Monthly aggregation ──
  const monthMap = new Map<string, { income: number; expense: number; investPnL: number; investCost: number }>();
  const incomeByCat = new Map<string, { id: string | null; name: string; type: "income"; value: number }>();
  const expenseByCat = new Map<string, { id: string | null; name: string; type: "expense"; value: number }>();
  const untaggedLabel = t("stats.untagged");
  const incomeByTag = new Map<string, { id: string; name: string; color: string; value: number }>();
  const expenseByTag = new Map<string, { id: string; name: string; color: string; value: number }>();
  const pnlItems: PnLItem[] = [];
  const dist = createStatisticDistributionCollector(institutionByAccountId);

  const resolveCategory = createStatisticCategoryResolver(categories);

  for (const e of filteredEntries) {
    // 生效日（资金流入腿取到账日）落在区间外时跳过：上面的 OR 只是放宽取数边界。
    const d = getReportEntryDate(e);
    if (d.getTime() < periodStart.getTime() || d.getTime() >= periodEnd.getTime()) continue;
    const m = String(d.getUTCMonth() + 1).padStart(2, "0");
    if (!monthMap.has(m)) monthMap.set(m, { income: 0, expense: 0, investPnL: 0, investCost: 0 });
    const row = monthMap.get(m)!;
    const amount = fx.convert(e, toNumber(e.amount));
    if (amount == null) continue;

    // 账户现状 kind：历史 liability_* source 是否仍按负债口径统计，以账户为准。
    const liabilityKindEntry = {
      ...e,
      accountKind: accountKindById.get(e.accountId),
      toAccountKind: accountKindById.get(e.toAccountId ?? ""),
    };

    const isToSelf = e.toAccountId && scopeAccountIds.includes(e.toAccountId);
    const isFromSelf = e.accountId && scopeAccountIds.includes(e.accountId);

    if (e.type === TransactionType.income) {
      const effectiveAmount = getIncomeExpenseStatisticAmount(e.type, amount);
      row.income += effectiveAmount;
      const incomeCategory = isBondInterestIncomeEntry(e)
        ? resolveCategory({ type: "income", candidates: BOND_INTEREST_INCOME_CATEGORY_CANDIDATES, fallbackName: SYSTEM_FINANCE_INVESTMENT_INCOME_CATEGORY })
        : resolveCategory({ type: "income", categoryId: e.categoryId, categoryName: e.categoryName });
      addStatisticCategoryBucket(incomeByCat, incomeCategory, effectiveAmount);
      dist.add("income", e, effectiveAmount);
      addStatisticTagBucket(incomeByTag, e.EntryTag, effectiveAmount, untaggedLabel);
    } else if (e.type === TransactionType.expense) {
      const effectiveAmount = getIncomeExpenseStatisticAmount(e.type, amount);
      row.expense += effectiveAmount;
      addStatisticCategoryBucket(expenseByCat, resolveCategory({ type: "expense", categoryId: e.categoryId, categoryName: e.categoryName }), effectiveAmount);
      dist.add("expense", e, effectiveAmount);
      addStatisticTagBucket(expenseByTag, e.EntryTag, effectiveAmount, untaggedLabel);
      } else if (e.type === TransactionType.transfer) {
        if (isCreditCardRepaymentTransfer({
          type: e.type,
          accountKind: accountKindById.get(e.accountId),
          toAccountKind: accountKindById.get(e.toAccountId ?? ""),
      })) continue;
      // Bond interest transfers pair with an auto-posted income row already
      // counted above; skip them to avoid double counting (deposit model parity).
      if (e.source === TRANSACTION_SOURCE_BOND) continue;
      // Borrow / lend / repay / collect / scheduled repayments: the principal
      // itself is a balance-sheet move, not income/expense.  Skip the principal
      // here; the interest portion is still reported via
      // getBusinessResultStatisticItems below.
      const isLiabilityPrincipal = isLiabilityPrincipalCashFlow(liabilityKindEntry);
      if (isToSelf && !isFromSelf) {
        if (!isLiabilityPrincipal) {
          row.income += Math.abs(amount);
          addStatisticCategoryBucket(incomeByCat, resolveCategory({ type: "income", categoryId: e.categoryId, categoryName: e.categoryName }), Math.abs(amount));
          dist.add("income", e, Math.abs(amount));
          addStatisticTagBucket(incomeByTag, e.EntryTag, Math.abs(amount), untaggedLabel);
        }
      } else if (isFromSelf && !isToSelf) {
        if (!isLiabilityPrincipal) {
          row.expense += Math.abs(amount);
          addStatisticCategoryBucket(expenseByCat, resolveCategory({ type: "expense", categoryId: e.categoryId, categoryName: e.categoryName }), Math.abs(amount));
          dist.add("expense", e, Math.abs(amount));
          addStatisticTagBucket(expenseByTag, e.EntryTag, Math.abs(amount), untaggedLabel);
        }
      }
        for (const item of getBusinessResultStatisticItems(liabilityKindEntry)) {
          if (item.type === "income") {
            row.income += item.amount;
            addStatisticCategoryBucket(incomeByCat, resolveCategory({ type: "income", candidates: item.categoryCandidates, fallbackName: item.categoryName }), item.amount);
            dist.add("income", e, item.amount);
            addStatisticTagBucket(incomeByTag, e.EntryTag, item.amount, untaggedLabel);
          } else {
            row.expense += item.amount;
            addStatisticCategoryBucket(expenseByCat, resolveCategory({ type: "expense", candidates: item.categoryCandidates, fallbackName: item.categoryName }), item.amount);
            dist.add("expense", e, item.amount);
            addStatisticTagBucket(expenseByTag, e.EntryTag, item.amount, untaggedLabel);
          }
        }
      } else if (e.type === TransactionType.investment) {
      // 新口径（2026-11-19）：电子钱包直接绑货基代码，收益按日结进钱包余额。
      // 这是已实现收益，计入收入/支出；不进 investPnL，避免与收入列重复计。
      // 旧口径的镜像行带 fundSubtype 与份额，已由货基账户口径覆盖，这里排除。
      if (e.source === TRANSACTION_SOURCE_MONEY_INCOME && !e.fundSubtype) {
        const profit = toNumber(e.amount);
        if (profit !== 0) {
          for (const item of fx.convertItems(e, getInvestmentStatisticItems({ ...e, realizedProfit: profit }))) {
            if (item.type === "income") {
              row.income += item.amount;
              addStatisticCategoryBucket(incomeByCat, resolveCategory({ type: "income", candidates: item.categoryCandidates, fallbackName: item.categoryName }), item.amount);
              dist.add("income", e, item.amount);
              addStatisticTagBucket(incomeByTag, e.EntryTag, item.amount, untaggedLabel);
            } else {
              row.expense += item.amount;
              addStatisticCategoryBucket(expenseByCat, resolveCategory({ type: "expense", candidates: item.categoryCandidates, fallbackName: item.categoryName }), item.amount);
              dist.add("expense", e, item.amount);
              addStatisticTagBucket(expenseByTag, e.EntryTag, item.amount, untaggedLabel);
            }
          }
        }
        continue;
      }
      if (e.source === "insurance") {
        const effectiveAmount = Math.abs(amount);
        const isRefund =
          e.insuranceAction === "refund" ||
          e.insuranceAction === "dividend" ||
          e.insuranceAction === "maturity" ||
          e.fundSubtype === "redeem" ||
          e.fundSubtype === "switch_out";
        if (isRefund) {
          row.income += effectiveAmount;
          addStatisticCategoryBucket(incomeByCat, resolveCategory({ type: "income", fallbackName: SYSTEM_INSURANCE_RETURN_CATEGORY }), effectiveAmount);
          dist.add("income", e, effectiveAmount);
          addStatisticTagBucket(incomeByTag, e.EntryTag, effectiveAmount, untaggedLabel);
        } else {
          row.expense += effectiveAmount;
          addStatisticCategoryBucket(expenseByCat, resolveCategory({ type: "expense", fallbackName: SYSTEM_INSURANCE_EXPENSE_CATEGORY }), effectiveAmount);
          dist.add("expense", e, effectiveAmount);
          addStatisticTagBucket(expenseByTag, e.EntryTag, effectiveAmount, untaggedLabel);
        }
        continue;
      }
      for (const item of fx.convertItems(e, getInvestmentStatisticItems(e))) {
        const signedProfit = item.type === "income" ? item.amount : -item.amount;
        if (item.type === "income") {
          addStatisticCategoryBucket(incomeByCat, resolveCategory({ type: "income", candidates: item.categoryCandidates, fallbackName: item.categoryName }), item.amount);
          dist.add("income", e, item.amount);
        } else {
          addStatisticCategoryBucket(expenseByCat, resolveCategory({ type: "expense", candidates: item.categoryCandidates, fallbackName: item.categoryName }), item.amount);
          dist.add("expense", e, item.amount);
        }
        if (item.productKind === "deposit") continue;
        row.investPnL += signedProfit;
        const costBase = Math.abs(amount);
        const rate = costBase > 0 ? signedProfit / costBase : 0;
        const fundDisplay = resolvePnlFundDisplay(e);
        pnlItems.push({
          id: e.id, date: d.toISOString().slice(0, 10), fundCode: fundDisplay.fundCode, fundName: fundDisplay.fundName,
          subtype: item.label, amount: item.amount, profit: signedProfit, profitRate: rate,
        });
      }
    }
  }

  for (const e of wealthStatisticEntries) {
    const d = e.date;
    const m = String(d.getUTCMonth() + 1).padStart(2, "0");
    if (!monthMap.has(m)) monthMap.set(m, { income: 0, expense: 0, investPnL: 0, investCost: 0 });
    const row = monthMap.get(m)!;
    const amount = toNumber(e.amount);

    for (const item of getInvestmentStatisticItems(e)) {
      const signedProfit = item.type === "income" ? item.amount : -item.amount;
      if (item.type === "income") {
        addStatisticCategoryBucket(incomeByCat, resolveCategory({ type: "income", candidates: item.categoryCandidates, fallbackName: item.categoryName }), item.amount);
        dist.add("income", e, item.amount);
      } else {
        addStatisticCategoryBucket(expenseByCat, resolveCategory({ type: "expense", candidates: item.categoryCandidates, fallbackName: item.categoryName }), item.amount);
        dist.add("expense", e, item.amount);
      }
      if (item.productKind === "deposit") continue;
      row.investPnL += signedProfit;
      const costBase = Math.abs(amount);
      const rate = costBase > 0 ? signedProfit / costBase : 0;
      pnlItems.push({
        id: e.id,
        date: d.toISOString().slice(0, 10),
        fundCode: e.fundCode ?? "",
        fundName: e.fundName ?? "",
        subtype: item.label,
        amount: item.amount,
        profit: signedProfit,
        profitRate: rate,
      });
    }
  }

  // 真正货基账户的每日万份收益：计入收入与分类分布，不进 investPnL / pnlItems
  // （货基盈亏在估值侧已按「货币基金」桶单独算过，这里再加一次就是双份）。
  for (const e of fundAccountMoneyIncomeEntries) {
    const d = e.date;
    const m = String(d.getUTCMonth() + 1).padStart(2, "0");
    if (!monthMap.has(m)) monthMap.set(m, { income: 0, expense: 0, investPnL: 0, investCost: 0 });
    const row = monthMap.get(m)!;
    // 与 API 统计同一口径：先按汇率折本位币，再累加（缺少汇率时该行不计入）。
    for (const item of fx.convertItems(e, getInvestmentStatisticItems(e))) {
      if (item.type === "income") {
        row.income += item.amount;
        addStatisticCategoryBucket(incomeByCat, resolveCategory({ type: "income", candidates: item.categoryCandidates, fallbackName: item.categoryName }), item.amount);
        dist.add("income", e, item.amount);
      } else {
        row.expense += item.amount;
        addStatisticCategoryBucket(expenseByCat, resolveCategory({ type: "expense", candidates: item.categoryCandidates, fallbackName: item.categoryName }), item.amount);
        dist.add("expense", e, item.amount);
      }
    }
  }

  // ── Build month + cumulative data ──
  const monthData: MonthData[] = [];
  let cumNet = 0;
  for (let i = 1; i <= 12; i++) {
    const m = String(i).padStart(2, "0");
    const row = monthMap.get(m);
    if (!row) continue;
    const netTotal = row.income - row.expense + row.investPnL;
    cumNet += netTotal;
    monthData.push({ month: m, income: row.income, expense: row.expense, investPnL: row.investPnL, netTotal, cumNet });
  }

  // ── Category pie data ──
  const totalIncome = Array.from(incomeByCat.values()).reduce((sum, bucket) => sum + bucket.value, 0);
  const totalExpense = Array.from(expenseByCat.values()).reduce((sum, bucket) => sum + bucket.value, 0);
  const incomeCats: CategoryItem[] = buildStatisticCategoryItemsFromBuckets(incomeByCat, totalIncome);
  const expenseCats: CategoryItem[] = buildStatisticCategoryItemsFromBuckets(expenseByCat, totalExpense);

  // ── Tag group data ──
  const incomeTagGroups: TagGroupData[] = buildStatisticTagItemsFromBuckets(incomeByTag);
  const expenseTagGroups: TagGroupData[] = buildStatisticTagItemsFromBuckets(expenseByTag);
  const { incomeInstitutions, expenseInstitutions, incomeLocations, expenseLocations } = dist.build();

  // ── Investment floating P&L ──
  const selectedSet = scopedAccountIds ? new Set(scopedAccountIds) : null;
  const selectedInvestments = allAccounts.filter(account => isPureInvestmentAccount(account) && (!selectedSet || selectedSet.has(account.id)));
  const { investmentByAccountId } = await loadAccountDisplayBalances(ctx, selectedInvestments);
  let totalFloatingPnL = 0;
  for (const detail of investmentByAccountId.values()) {
    // 货基成本只记本金，市值 − 成本是已入账的结转收益，不算浮盈。
    const moneyIncome = detail.moneyFund ? detail.moneyFund.marketValue - detail.moneyFund.totalCost : 0;
    totalFloatingPnL += detail.floatingPnL - moneyIncome;
  }

  // ── P&L list sorted by date descending ──
  pnlItems.sort((a, b) => b.date.localeCompare(a.date));

  // ── 资金统计表: month-end NET assets (cost / market-value basis) for the
  // selected range, merged with the monthly income/expense aggregation above
  // so both share the same basis. Asset levels are whole-household numbers and
  // deliberately ignore the account/tag filters (transfers between a filtered
  // subset would distort balances). Fund/money accounts are covered inside the
  // loader via the fund portfolio trend simulation (the chart itself now lives
  // on the fund-holdings report page).
  const rangeMonths = level === "month"
    ? [`${year}-${String(month).padStart(2, "0")}`]
    : Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, "0")}`);
  const assetLevels = await loadAssetMonthEndLevels(ctx, {
    months: rangeMonths,
  });
  const monthIncomeExpense = new Map(monthData.map((row) => [row.month, row]));
  const assetFlowPoints = rangeMonths
    .filter((fullMonth) => assetLevels.has(fullMonth))
    .map((fullMonth) => {
      const levels = assetLevels.get(fullMonth)!;
      const row = monthIncomeExpense.get(fullMonth.slice(5));
      return {
        month: fullMonth,
        netAssetCost: levels.netAssetCost,
        netAssetMarketValue: levels.netAssetMarketValue,
        insurance: levels.insurance,
        propertyCost: levels.propertyCost,
        propertyMarket: levels.propertyMarket,
        settlement: levels.settlement,
        income: row?.income ?? 0,
        expense: row?.expense ?? 0,
        investPnL: row?.investPnL ?? 0,
        netTotal: row?.netTotal ?? 0,
      };
    });

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <header className="page-header flex items-center justify-between gap-3 px-3 py-3 md:px-6">
        <h1 className="text-lg page-title">{t("statistics.title")}</h1>
        <ReportSelector
          currentType="cash-statistics"
          items={buildStatisticsReportMenuItems(year, t)}
        />
      </header>

      <div className="shrink-0 px-3 pt-3 md:px-6">
        <div className="flex min-h-10 items-center overflow-visible border-b border-slate-200 bg-white px-1">
          <Suspense fallback={<div className="text-xs text-slate-400">{t("statistics.loadingFilter")}</div>}>
            <StatisticsFilterPanel
              allAccounts={allAccounts}
              allInstitutions={allInstitutions}
              allUsers={allUsers}
              year={year}
              month={month}
              availableYears={availableYears}
            />
          </Suspense>
        </div>
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto p-3 md:p-6">
        <StatisticsCharts
          monthData={monthData}
          incomeCats={incomeCats}
          expenseCats={expenseCats}
          incomeTagGroups={incomeTagGroups}
          expenseTagGroups={expenseTagGroups}
          incomeInstitutions={incomeInstitutions}
          expenseInstitutions={expenseInstitutions}
          incomeLocations={incomeLocations}
          expenseLocations={expenseLocations}
          pnlList={pnlItems}
          isRedUp={isRedUp}
          assetFlowPoints={assetFlowPoints}
        />
        {totalFloatingPnL !== 0 && (
          <div className="mt-3 text-xs text-slate-500 text-right">
            {t("statistics.floatingPnlNote", { amount: `${totalFloatingPnL >= 0 ? "+" : ""}${totalFloatingPnL.toLocaleString("zh-CN", { minimumFractionDigits: 2 })}` })}
          </div>
        )}
      </div>
    </div>
  );
}
