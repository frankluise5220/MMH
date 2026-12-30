import { NextRequest, NextResponse } from "next/server";

import { prisma } from "@/lib/db/prisma";
import { getApiHouseholdScope } from "@/lib/server/api-auth";
import { getHouseholdTimeZone } from "@/lib/server/household-preferences";
import { getServerT } from "@/lib/server/i18n";
import { loadFundAccountMoneyIncomeEntries, loadWealthStatisticSourceEntries } from "@/lib/server/investment-statistic-sources";
import { buildStatisticsCurrencyConverter } from "@/lib/server/statistics-currency";
import { TransactionType } from "@prisma/client";
import { toNumber, businessTodayUtcStart } from "@/lib/date-utils";
import { getReportEntryDate, isReportEntryDateWithin } from "@/lib/report-entry-date";
import { isPureInvestmentAccount } from "@/lib/account-kind-utils";
import {
  normalizeDefaultCategoryHierarchyForHousehold,
  SYSTEM_FINANCE_INVESTMENT_INCOME_CATEGORY,
  SYSTEM_INSURANCE_EXPENSE_CATEGORY,
  SYSTEM_INSURANCE_RETURN_CATEGORY,
} from "@/lib/default-categories";
import { addStatisticCategoryBucket, addStatisticTagBucket, buildStatisticCategoryItemsFromBuckets, buildStatisticTagItemsFromBuckets, createStatisticCategoryResolver, createStatisticDistributionCollector, getBusinessResultStatisticItems, getIncomeExpenseStatisticAmount, getInvestmentStatisticItems, isBondInterestIncomeEntry, BOND_INTEREST_INCOME_CATEGORY_CANDIDATES } from "@/lib/transaction-statistics";
import { isOpeningOrBalanceAdjustment, isCreditCardRepaymentTransfer, isLiabilityPrincipalCashFlow, TRANSACTION_SOURCE_BOND, TRANSACTION_SOURCE_MONEY_INCOME } from "@/lib/transaction-semantics";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/statistics?year=YYYY&accounts=id1,id2&tags=id1,id2
 *
 * Yearly financial statistics for the authenticated household.
 * Mirrors the web `/statistics` page computation as a JSON API.
 *
 * Query params:
 *   year     – year to query (default: current year)
 *   accounts – comma-separated account IDs to filter (optional)
 *   tags     – comma-separated tag IDs to filter (optional)
 *
 * Expense totals preserve category offsets: a stored positive expense cash flow
 * is returned as a negative expense statistic instead of being made absolute.
 *
 * Response 200:
 * {
 *   ok: true,
 *   data: {
 *     year: number,
 *     totalIncome: number,
 *     totalExpense: number,
 *     totalInvestPnL: number,
 *     totalNet: number,
 *     monthData: [{ month, income, expense, investPnL, netTotal, cumNet }],
 *     incomeCategories: [{ id, name, value, pct }],
 *     expenseCategories: [{ id, name, value, pct }],
 *     incomeTagGroups: [{ id, name, color, value, pct }],
 *     expenseTagGroups: [{ id, name, color, value, pct }],
 *     incomeInstitutions: [{ id, name, value, pct }],
 *     expenseInstitutions: [{ id, name, value, pct }],
 *     incomeLocations: [{ id, name, value, pct }],
 *     expenseLocations: [{ id, name, value, pct }],
 *     pnlList: [{ id, date, fundCode, fundName, subtype, amount, profit, profitRate }]
 *   }
 * }
 */
export async function GET(req: NextRequest) {
  try {
    const ctx = await getApiHouseholdScope(req);
    const { hidFilter, householdId } = ctx;

    const url = req.nextUrl;
    // 「本年」必须按账簿设置的时区取，否则跨时区/容器 UTC 会算错年份。
    const now = businessTodayUtcStart(await getHouseholdTimeZone(householdId));
    const thisYear = now.getUTCFullYear();
    const rawYear = url.searchParams.get("year");
    const selectedYear = rawYear ? parseInt(rawYear, 10) : thisYear;
    const year = Number.isFinite(selectedYear) && selectedYear >= 2000 && selectedYear <= 2100 ? selectedYear : thisYear;

    const rawAccounts = url.searchParams.get("accounts");
    const selectedAccountIds = rawAccounts?.trim()
      ? rawAccounts.split(",").map(s => s.trim()).filter(Boolean)
      : null;

    const rawTags = url.searchParams.get("tags");
    const selectedTagIds = rawTags?.trim()
      ? rawTags.split(",").map(s => s.trim()).filter(Boolean)
      : null;

    await normalizeDefaultCategoryHierarchyForHousehold(prisma, householdId);

    // 与统计页共用同一份「无标签」文案：这个接口经 MCP 暴露给外接 agent，
    // 省略该参数会落到 addStatisticTagBucket 的中文默认值，英文/日文用户
    // 拿到的标签分布里出现中文桶（同页面对同一数据给出两种语言）。
    const t = await getServerT();
    const untaggedLabel = t("stats.untagged");

    const [allAccounts, accountKindRows, categories] = await Promise.all([
      prisma.account.findMany({
        where: { ...hidFilter, isActive: true },
        select: { id: true, name: true, kind: true },
        orderBy: { name: "asc" },
      }),
      prisma.account.findMany({
        where: hidFilter,
        select: { id: true, kind: true, institutionId: true, Institution: { select: { id: true, name: true } } },
      }),
      prisma.category.findMany({
        where: { ...hidFilter, type: { in: ["income", "expense"] } },
        select: { id: true, name: true, type: true },
      }),
    ]);

    const nonInvestAccountIds = allAccounts.filter((a) => !isPureInvestmentAccount(a)).map(a => a.id);
    const accountKindById = new Map(accountKindRows.map((account) => [account.id, account.kind]));
    const institutionByAccountId = new Map(
      accountKindRows.map((account) => [
        account.id,
        { id: account.Institution?.id ?? account.institutionId ?? null, name: account.Institution?.name ?? "" },
      ]),
    );

    const accountFilter = selectedAccountIds
      ? { OR: [{ accountId: { in: selectedAccountIds } }, { toAccountId: { in: selectedAccountIds } }] }
      : {};

    const yearStart = new Date(Date.UTC(year, 0, 1));
    const yearEndExclusive = new Date(Date.UTC(year + 1, 0, 1));

    // Fetch all entries for the year。报表按「资金到账日」归期（2026-10-17）：资金流入
    // 腿的到账日可能跨年（12-30 申请、次年 01-02 到账），所以按 date 与到账日双向放宽，
    // 再由 getReportEntryDate 精确归期。
    const allEntries = await prisma.txRecord.findMany({
      where: {
        deletedAt: null,
        ...hidFilter,
        OR: [
          { date: { gte: yearStart, lt: yearEndExclusive } },
          { fundArrivalDate: { gte: yearStart, lt: yearEndExclusive } },
        ],
        AND: [accountFilter],
      },
      select: {
        id: true,
        date: true,
        postedAt: true,
        fundArrivalDate: true,
        // 多币种折算的原始币种：与统计页共用 buildStatisticsCurrencyConverter，
        // 缺这一列时 API 会把外币流水当成本位币直接相加。
        currency: true,
        type: true,
        amount: true,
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
        .filter((entry) => isReportEntryDateWithin(entry, yearStart, yearEndExclusive) && entry.type === TransactionType.investment && getInvestmentStatisticItems(entry).length > 0)
        .map((entry) => entry.id),
    );
    const wealthStatisticEntries = await loadWealthStatisticSourceEntries(ctx, {
      start: new Date(Date.UTC(year, 0, 1)),
      endExclusive: new Date(Date.UTC(year + 1, 0, 1)),
      accountIds: selectedAccountIds,
      tagIds: selectedTagIds,
      excludeEntryIds: representedInvestmentEntryIds,
    });
    // 真正货基账户（kind=investment/money）的每日万份收益结转行。结转行没有标签，
    // 按标签筛选时整批不计入（与「未打标签」口径一致，不会凭空出现在某个标签下）。
    const fundAccountMoneyIncomeEntries = selectedTagIds?.length
      ? []
      : await loadFundAccountMoneyIncomeEntries(ctx, {
          includeUnitIncreases: true,
          start: new Date(Date.UTC(year, 0, 1)),
          endExclusive: new Date(Date.UTC(year + 1, 0, 1)),
          accountIds: selectedAccountIds,
        });

    // Tag filter
    const filteredEntries = allEntries.filter(e =>
      !isOpeningOrBalanceAdjustment(e) && (!selectedTagIds || e.EntryTag.some(et => selectedTagIds.includes(et.tagId))),
    );

    // Aggregation maps
    const monthMap = new Map<string, { income: number; expense: number; investPnL: number }>();
    const incomeByCat = new Map<string, { id: string | null; name: string; type: "income"; value: number }>();
    const expenseByCat = new Map<string, { id: string | null; name: string; type: "expense"; value: number }>();
    const incomeByTag = new Map<string, { id: string; name: string; color: string; value: number }>();
    const expenseByTag = new Map<string, { id: string; name: string; color: string; value: number }>();
    const pnlItems: { id: string; date: string; fundCode: string; fundName: string; subtype: string; amount: number; profit: number; profitRate: number }[] = [];
    const dist = createStatisticDistributionCollector(institutionByAccountId);

    const scopeAccountIds = selectedAccountIds ?? nonInvestAccountIds;
    const resolveCategory = createStatisticCategoryResolver(categories);

    // 多币种统一折成本位币，与统计页同一入口。缺汇率的流水不进合计，
    // 通过 missingFxCurrencies 告知调用方，而不是把外币金额当本位币相加。
    const fx = await buildStatisticsCurrencyConverter(householdId, [
      ...filteredEntries,
      ...wealthStatisticEntries,
      ...fundAccountMoneyIncomeEntries,
      ...allAccounts.map((account) => ({ accountId: account.id })),
    ]);

    for (const e of filteredEntries) {
      // 生效日（资金流入腿取到账日）落在年外时跳过：上面的 OR 只是放宽边界。
      const d = getReportEntryDate(e);
      if (d.getTime() < yearStart.getTime() || d.getTime() >= yearEndExclusive.getTime()) continue;
      const m = String(d.getUTCMonth() + 1).padStart(2, "0");
      if (!monthMap.has(m)) monthMap.set(m, { income: 0, expense: 0, investPnL: 0 });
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

      // 钱包绑货基的每日收益结转：2026-11-20 起落库为 income，迁移前的老行仍是 investment。
      // 两种 type 必须走同一口径——金额算「收入」、不进 investPnL、分类走投资收益候选
      // （与 income-expense-report 的 walletMoneyIncomeRecords 一致）。不能让新的 income 行
      // 落进下面的普通收入分支：那会改用库里的 categoryName 当分类桶，同一个账簿在统计页
      // 与收支报表上就会给出不同的收入分类。
      if (e.source === TRANSACTION_SOURCE_MONEY_INCOME && !e.fundSubtype) {
        const profit = toNumber(e.amount);
        if (profit !== 0) {
          const statisticEntry = { ...e, type: TransactionType.investment, realizedProfit: profit };
          for (const item of fx.convertItems(e, getInvestmentStatisticItems(statisticEntry))) {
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
        // 钱包货基收益（含迁移前仍是 investment 的老行）已在循环开头按 source 单独处理，
        // 这里不要再重复一遍。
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
          const costBase = Math.abs(amount ?? 0);
          const rate = costBase > 0 ? signedProfit / costBase : 0;
          pnlItems.push({
            id: e.id, date: d.toISOString().slice(0, 10), fundCode: e.fundCode ?? "", fundName: e.fundName ?? "",
            subtype: item.label, amount: item.amount, profit: signedProfit, profitRate: rate,
          });
        }
      }
    }

    for (const e of wealthStatisticEntries) {
      const d = e.date;
      const m = String(d.getUTCMonth() + 1).padStart(2, "0");
      if (!monthMap.has(m)) monthMap.set(m, { income: 0, expense: 0, investPnL: 0 });
      const row = monthMap.get(m)!;
      // 利润率的分母必须与分子同为折算后金额，否则外币理财的收益率会按原币成本算。
      const amount = fx.convert(e, toNumber(e.amount));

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
        const costBase = Math.abs(amount ?? 0);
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

    // 真正货基账户的每日万份收益：计入收入与分类分布，但不进 investPnL / pnlItems
    // （货基盈亏在估值侧已按「货币基金」桶单独算过，这里再加一次就是双份）。
    for (const e of fundAccountMoneyIncomeEntries) {
      const d = e.date;
      const m = String(d.getUTCMonth() + 1).padStart(2, "0");
      if (!monthMap.has(m)) monthMap.set(m, { income: 0, expense: 0, investPnL: 0 });
      const row = monthMap.get(m)!;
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

    // Build month data with cumulative net
    const monthData: { month: string; income: number; expense: number; investPnL: number; netTotal: number; cumNet: number }[] = [];
    let cumNet = 0;
    for (let i = 1; i <= 12; i++) {
      const m = String(i).padStart(2, "0");
      const row = monthMap.get(m);
      if (!row) continue;
      const netTotal = row.income - row.expense + row.investPnL;
      cumNet += netTotal;
      monthData.push({ month: m, income: row.income, expense: row.expense, investPnL: row.investPnL, netTotal, cumNet });
    }

    // Totals
    const totalIncome = monthData.reduce((s, m) => s + m.income, 0);
    const totalExpense = monthData.reduce((s, m) => s + m.expense, 0);
    const totalInvestPnL = monthData.reduce((s, m) => s + m.investPnL, 0);
    const totalNet = totalIncome - totalExpense + totalInvestPnL;

    // Category breakdown (top 8)
    const incomeCategories = buildStatisticCategoryItemsFromBuckets(incomeByCat, totalIncome);
    const expenseCategories = buildStatisticCategoryItemsFromBuckets(expenseByCat, totalExpense);

    // Tag breakdown (top 8)
    const incomeTagGroups = buildStatisticTagItemsFromBuckets(incomeByTag);
    const expenseTagGroups = buildStatisticTagItemsFromBuckets(expenseByTag);
    const { incomeInstitutions, expenseInstitutions, incomeLocations, expenseLocations } = dist.build();

    // PnL list sorted by date descending
    pnlItems.sort((a, b) => b.date.localeCompare(a.date));

    return NextResponse.json({
      ok: true,
      data: {
        year,
        totalIncome,
        totalExpense,
        totalInvestPnL,
        totalNet,
        monthData,
        incomeCategories,
        expenseCategories,
        incomeTagGroups,
        expenseTagGroups,
        incomeInstitutions,
        expenseInstitutions,
        incomeLocations,
        expenseLocations,
        pnlList: pnlItems,
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "统计数据读取失败";
    return NextResponse.json({ ok: false, code: "FETCH_FAILED", error: message }, { status: 500 });
  }
}
