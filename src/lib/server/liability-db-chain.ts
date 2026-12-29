import { type Prisma, RegularInvestStatus } from "@prisma/client";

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

export async function loadLoanTerms(householdId: string, chainAccountIds: string[], plansOnly = false) {
  const hid = { householdId };
  const loanRepaymentPlans = await prisma.regularInvestPlan.findMany({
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
  const planAccountIds = [...new Set(loanRepaymentPlans.map(plan => plan.accountId))];
  const borrowIds = plansOnly ? planAccountIds : chainAccountIds;
  const [loanRateAdjustmentsByAccountId, chainLprDiscountEntries] = await Promise.all([
    planAccountIds.length
      ? listLoanRateAdjustmentsByAccountIds({ householdId, accountIds: planAccountIds })
      : new Map<string, Array<{ effectiveDate: string; annualRate: number }>>(),
    borrowIds.length ? prisma.txRecord.findMany({
      where: {
        deletedAt: null,
        ...hid,
        source: { in: ["liability_borrow_in", "liability_financed_purchase"] },
        accountId: { in: borrowIds },
      },
      select: { accountId: true, date: true, note: true, toNote: true },
      orderBy: [{ date: "desc" }, { createdAt: "desc" }],
    }) : [],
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
    if (!existingDate || dateKey < existingDate) liabilityBorrowStartDateByAccountId.set(entry.accountId, dateKey);
  }
  return { loanRepaymentPlans, loanRateAdjustmentsByAccountId, liabilityBorrowLprDiscountByAccountId, liabilityBorrowStartDateByAccountId };
}

export async function loadLiabilityDbChain(params: {
  householdId: string;
  accounts: Array<{ id: string; kind: string; isActive: boolean }>;
}) {
  const chainLiabilityAccounts = params.accounts.filter(
    (account) => isLoanOrSettlementAccountKind(account.kind) && account.isActive,
  );
  if (chainLiabilityAccounts.length === 0) return null;
  const chainAccountIds = chainLiabilityAccounts.map((account) => account.id);
  const terms = await loadLoanTerms(params.householdId, chainAccountIds);
  const ledger = await loadLiabilityLedger(params.householdId, chainAccountIds, [], terms.loanRepaymentPlans);
  return { ...terms, ...ledger };
}

export async function loadLiabilityLedger(
  householdId: string,
  detailIds: string[],
  visibleIds: string[],
  plans: readonly { id: string; accountId: string }[],
) {
  const selected = new Set(detailIds);
  const metricIds = new Set(visibleIds.filter(id => !selected.has(id)));
  if (!selected.size && !metricIds.size) return { liabilityEntriesRaw: [], liabilityTags: [], reimbursementLinks: [] };
  const scope = (ids: Set<string>): Prisma.TxRecordWhereInput => ({ OR: [
    { accountId: { in: [...ids] } },
    { toAccountId: { in: [...ids] } },
    { regularInvestPlanId: { in: plans.filter(plan => ids.has(plan.accountId)).map(plan => plan.id) } },
  ] });
  const detailScope = scope(selected);
  const conditions = [detailScope];
  // Unselected rows need repayments and interest only, never their entire ledger.
  if (metricIds.size) conditions.push({ AND: [scope(metricIds), { OR: [
    { type: "transfer", source: { in: ["liability_repay_out", "liability_prepay_out", "scheduled_task"] } },
    { type: { not: "transfer" }, OR: [
      { source: { contains: "interest" } }, { categoryName: { contains: "利息" } }, { note: { contains: "利息" } },
    ] },
  ] }] });
  const pageSize = 1000;
  const readPage = (cursor?: string) => prisma.txRecord.findMany({
      where: { deletedAt: null, householdId, OR: conditions },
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
      take: pageSize,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
  const readLinks = (txIds: string[]) => prisma.reimbursementTransaction.findMany({
    where: { Reimbursement: { householdId, deletedAt: null }, txRecordId: { in: txIds } },
    select: {
      txRecordId: true,
      Reimbursement: { select: { id: true, title: true, approvedAmount: true, paymentTxRecordId: true } },
    },
  });

  const [firstPage, liabilityTags] = await Promise.all([
    readPage(),
    prisma.tag.findMany({ where: readableTagWhere(householdId), select: { id: true, name: true } }),
  ]);
  const liabilityEntriesRaw: typeof firstPage = [];
  const reimbursementLinks: Awaited<ReturnType<typeof readLinks>> = [];
  let page = firstPage;
  while (page.length) {
    liabilityEntriesRaw.push(...page);
    const txIds = page.filter(entry => selected.has(entry.accountId) || selected.has(entry.toAccountId ?? "")).map(entry => entry.id);
    if (txIds.length) reimbursementLinks.push(...await readLinks(txIds));
    if (page.length < pageSize) break;
    page = await readPage(page[page.length - 1].id);
  }
  return { liabilityEntriesRaw, liabilityTags, reimbursementLinks };
}
