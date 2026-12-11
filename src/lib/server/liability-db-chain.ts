import { RegularInvestStatus } from "@prisma/client";

import { formatDateUtc } from "@/lib/date-utils";
import { listLoanRateAdjustmentsByAccountIds } from "@/lib/server/loan-rate-adjustments";
import { readableTagWhere } from "@/lib/server/tag-scope";
import { prisma } from "@/lib/db/prisma";
import { isLoanOrSettlementAccountKind } from "@/lib/account-kind-utils";

/** 借款备注里的「LPR 折扣：N」解析（bp）；迁移自 page.tsx 的本地实现，口径不变。 */
export function parseMortgageLprDiscountFromText(value?: string | null) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  const match = text.match(/LPR\s*折扣\s*[：:]\s*([0-9]+(?:\.[0-9]+)?)/i);
  if (!match?.[1]) return null;
  const discount = Number(match[1]);
  return Number.isFinite(discount) && discount > 0 ? discount : null;
}

/** 往来款 / 贷款视图的 DB 链结果（行类型交给 Prisma 推断，与 page.tsx 原查询完全一致）。 */
export type LiabilityDbChain = NonNullable<Awaited<ReturnType<typeof loadLiabilityDbChain>>>;

/**
 * 往来款 / 贷款视图的 DB 链：还款计划、LPR 折扣流水、全部负债流水、标签、报销关联。
 * 只依赖 accounts + householdId，与余额计算互不依赖——page.tsx 里它与余额并发执行
 * （2026-12-10，切换往来对象慢的服务端成因），/api/v1/liability/detail 单独调用。
 *
 * 计划/利率/流水三段的依赖关系：利率调整要计划账户 id、负债流水要计划 id，
 * 因此先取计划，其余并行；标签与报销关联表很小，整账本取全。
 */
export async function loadLiabilityDbChain(params: {
  householdId: string;
  accounts: Array<{ id: string; kind: string; isActive: boolean }>;
}) {
  const hid = { householdId: params.householdId };
  const chainLiabilityAccounts = params.accounts.filter(
    (account) => isLoanOrSettlementAccountKind(account.kind) && account.isActive,
  );
  if (chainLiabilityAccounts.length === 0) return null;
  const chainAccountIds = chainLiabilityAccounts.map((account) => account.id);

  const loanRepaymentPlansPromise = prisma.regularInvestPlan.findMany({
    where: {
      ...hid,
      accountId: { in: chainAccountIds },
      fundCode: "loan_repayment",
      status: { in: [RegularInvestStatus.active, RegularInvestStatus.paused] },
    },
    select: {
      id: true,
      accountId: true,
      amount: true,
      intervalUnit: true,
      intervalValue: true,
      executionDay: true,
      memo: true,
      startDate: true,
      nextRunDate: true,
      lastRunDate: true,
      cashAccountId: true,
      totalRuns: true,
      executedRuns: true,
      status: true,
    },
    orderBy: [{ status: "asc" }, { nextRunDate: "asc" }],
  });
  const lprDiscountEntriesPromise = prisma.txRecord.findMany({
    where: {
      deletedAt: null,
      ...hid,
      source: { in: ["liability_borrow_in", "liability_financed_purchase"] },
      accountId: { in: chainAccountIds },
    },
    select: { accountId: true, date: true, note: true, toNote: true },
    orderBy: [{ date: "desc" }, { createdAt: "desc" }],
  });
  const liabilityTagsPromise = prisma.tag.findMany({
    where: readableTagWhere(params.householdId),
    select: { id: true, name: true },
  });
  const reimbursementLinksPromise = prisma.reimbursementTransaction.findMany({
    where: { Reimbursement: { ...hid, deletedAt: null } },
    select: {
      txRecordId: true,
      Reimbursement: { select: { id: true, title: true, approvedAmount: true, paymentTxRecordId: true } },
    },
  });

  const chainLoanRepaymentPlans = await loanRepaymentPlansPromise;
  const [
    chainLoanRateAdjustments,
    chainLiabilityEntriesRaw,
    chainLiabilityTags,
    chainReimbursementLinks,
    chainLprDiscountEntries,
  ] = await Promise.all([
    chainLoanRepaymentPlans.length > 0
      ? listLoanRateAdjustmentsByAccountIds({
          householdId: params.householdId,
          accountIds: chainLoanRepaymentPlans.map((plan) => plan.accountId),
        })
      : new Map<string, Array<{ effectiveDate: string; annualRate: number }>>(),
    prisma.txRecord.findMany({
      where: {
        deletedAt: null,
        ...hid,
        OR: [
          { accountId: { in: chainAccountIds } },
          { toAccountId: { in: chainAccountIds } },
          ...(chainLoanRepaymentPlans.length > 0
            ? [{ regularInvestPlanId: { in: chainLoanRepaymentPlans.map((plan) => plan.id) } }]
            : []),
        ],
      },
      select: {
        id: true,
        // 合并还款批次：同一次还款的几笔转账在「往来款 / 贷款」明细里折叠成一行。
        transferGroupId: true,
        date: true,
        createdAt: true,
        dayOrder: true,
        type: true,
        amount: true,
        accountId: true,
        toAccountId: true,
        source: true,
        categoryId: true,
        categoryName: true,
        counterpartyInstitutionId: true,
        postedAt: true,
        note: true,
        toNote: true,
        principalAmount: true,
        interestAmount: true,
        feeAmount: true,
        voucherAmount: true,
        reconciledBalance: true,
        regularInvestPlanId: true,
        installmentNo: true,
        fundSubtype: true,
        fundConfirmDate: true,
        fundArrivalDate: true,
        EntryTag: { select: { tagId: true } },
      },
      // 末位补 id：同一天、且 createdAt 相同的流水（批量导入/批量建账常见）
      // 若不给出稳定的 tie-break，Postgres 的返回顺序会随执行计划变化，明细行序
      // 就会和余额折叠顺序（compareDetailEntriesAsc）打架。口径与
      // detail-entry-order 的降序比较器一致。
      orderBy: [{ date: "desc" }, { createdAt: "desc" }, { id: "desc" }],
      // 负债流水随自动扣款/账单逐月增长（默认账本已 4500+ 条），上限过低会按日期截断最老历史，
      // 导致还款计划表早期期次「消失」（2026-09-14 实证：3000 条只覆盖到 2018-12，期次 1-19 不显示）。
      take: 50000,
    }),
    liabilityTagsPromise,
    reimbursementLinksPromise,
    lprDiscountEntriesPromise,
  ]);

  const liabilityBorrowLprDiscountByAccountId = new Map<string, number>();
  const liabilityBorrowStartDateByAccountId = new Map<string, string>();
  for (const entry of chainLprDiscountEntries) {
    const discount = parseMortgageLprDiscountFromText(entry.note) ?? parseMortgageLprDiscountFromText(entry.toNote);
    if (discount != null && !liabilityBorrowLprDiscountByAccountId.has(entry.accountId)) {
      liabilityBorrowLprDiscountByAccountId.set(entry.accountId, discount);
    }
    const dateKey = formatDateUtc(entry.date);
    const existingDate = liabilityBorrowStartDateByAccountId.get(entry.accountId);
    if (!existingDate || dateKey < existingDate) {
      liabilityBorrowStartDateByAccountId.set(entry.accountId, dateKey);
    }
  }

  return {
    liabilityAccounts: chainLiabilityAccounts,
    loanRepaymentPlans: chainLoanRepaymentPlans,
    loanRateAdjustmentsByAccountId: chainLoanRateAdjustments,
    liabilityBorrowLprDiscountEntries: chainLprDiscountEntries,
    liabilityEntriesRaw: chainLiabilityEntriesRaw,
    liabilityTags: chainLiabilityTags,
    reimbursementLinks: chainReimbursementLinks,
    /** 账户 id → 借款备注里解析出的 LPR 折扣（bp）。 */
    liabilityBorrowLprDiscountByAccountId,
    /** 账户 id → 最早借款日（YYYY-MM-DD）。 */
    liabilityBorrowStartDateByAccountId,
  };
}
