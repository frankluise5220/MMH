import { AccountKind } from "@prisma/client";

import { accountRenderSettings, buildAccountDisplayOption } from "@/lib/account-display";
import { isLoanOrSettlementAccountKind } from "@/lib/account-kind-utils";
import { prisma } from "@/lib/db/prisma";
import { resolveLoanTypeValue } from "@/lib/loan-type";
import { shouldPreferLoanAutoDebitPlan, shouldPreferLoanScheduledPlan } from "@/lib/scheduled-task";
import { toNumber } from "@/lib/date-utils";
import { loadLiabilityDbChain } from "@/lib/server/liability-db-chain";
import {
  applyLiabilityRowEntryMetrics,
  buildLiabilityDetailEntriesViewData,
  buildLiabilityRepaymentScheduleRows,
  buildLiabilityRowsViewData,
  settlementGroupKey,
} from "@/lib/server/liability-view-data";

/** 单个往来对象（/api/v1/liability/detail）的视图数据；行类型由构建函数推断。 */
export type LiabilityDetailForPerson = NonNullable<Awaited<ReturnType<typeof loadLiabilityDetailForPerson>>>;

/**
 * 按往来对象 key 复刻 page.tsx（view=liability）负债段的明细口径：
 * 选中行解析 → 还款计划表 → 明细行（含编辑 payload、标签、报销关联）。
 *
 * 口径约束（与 page.tsx 严格一致，改一处必须同步另一处）：
 * - DB 链走 loadLiabilityDbChain（同一份查询与 tie-break）；
 * - 行/明细构建走 liability-view-data 的同一组纯函数；
 * - 账户标签/标题按「账户显示格式」设置渲染（与 page 的 accountOptions 同参）；
 * - Schedule calculations start from principal, never from interest-inclusive display debt.
 */
export async function loadLiabilityDetailForPerson(params: {
  householdId: string;
  /** URL 的 account 参数：view=liability 也可能由贷款/往来账户直接进入。 */
  selectedAccountId?: string | null;
  /** 行 key（liabilityPerson 参数原样）。 */
  liabilityPerson: string;
  liabilityLoanTypeParam?: string | null;
  /** 账簿业务时区：还款计划从「业务时区的今天」起算。 */
  timeZone: string;
  /** 显示设置：与 page.tsx 从 cookie 读到的同一组值。 */
  baseCurrency: string;
  accountLabelFields: unknown;
  creditCardLabelTemplate: string;
}) {
  const hid = { householdId: params.householdId };
  const accounts = await prisma.account.findMany({
    where: { isPlaceholder: { not: true }, ...hid },
    include: {
      Institution: true,
      Counterparty: true,
      AccountGroup: true,
      SettlementAgreement: { select: { annualRate: true, termValue: true, dueDate: true } },
    },
    orderBy: [{ isActive: "desc" }, { name: "asc" }],
  });
  const key = params.liabilityPerson;
  const liabilityAccounts = accounts.filter(account => {
    if (!isLoanOrSettlementAccountKind(account.kind) || !account.isActive) return false;
    if (key.startsWith("account:")) return key === `account:${account.id}`;
    if (key.startsWith("settlement:")) return key === settlementGroupKey(account);
    if (key.startsWith("counterparty:")) return !!account.counterpartyId && key === `counterparty:${account.counterpartyId}`;
    if (key.startsWith("institution:")) return !!account.institutionId && key === `institution:${account.institutionId}`;
    return false;
  });
  if (liabilityAccounts.length === 0) return null;

  const chain = await loadLiabilityDbChain({ householdId: params.householdId, accounts: liabilityAccounts });
  const cashDisplayBalanceByAccountId = new Map(liabilityAccounts.map(account => [account.id, toNumber(account.balance)]));
  if (!chain) return null;

  const loanRepaymentPlans = chain.loanRepaymentPlans;
  const loanRateAdjustmentsByAccountId =
    chain.loanRateAdjustmentsByAccountId
    ?? new Map<string, Array<{ effectiveDate: string; annualRate: number }>>();
  const loanRepaymentPlanByAccountId = new Map<string, (typeof loanRepaymentPlans)[number]>();
  const loanAutoDebitPlanByAccountId = new Map<string, (typeof loanRepaymentPlans)[number]>();
  for (const plan of loanRepaymentPlans) {
    const existing = loanRepaymentPlanByAccountId.get(plan.accountId);
    if (shouldPreferLoanScheduledPlan(plan, existing)) {
      loanRepaymentPlanByAccountId.set(plan.accountId, plan);
    }
    const existingAutoDebit = loanAutoDebitPlanByAccountId.get(plan.accountId);
    if (shouldPreferLoanAutoDebitPlan(plan, existingAutoDebit)) {
      loanAutoDebitPlanByAccountId.set(plan.accountId, plan);
    }
  }
  const selectedAccount = key.startsWith("account:") ? liabilityAccounts[0] : params.selectedAccountId
    ? liabilityAccounts.find((account) => account.id === params.selectedAccountId) ?? null
    : null;
  const {
    liabilityRows,
    selectedLiabilityKey,
    selectedLiabilityRow,
    ordinaryLiabilityAccountIds,
  } = buildLiabilityRowsViewData({
    liabilityAccounts,
    cashDisplayBalanceByAccountId,
    loanRepaymentPlanByAccountId,
    loanRateAdjustmentsByAccountId,
    liabilityBorrowLprDiscountByAccountId: chain.liabilityBorrowLprDiscountByAccountId,
    liabilityBorrowStartDateByAccountId: chain.liabilityBorrowStartDateByAccountId,
    selectedAccountId: selectedAccount?.id,
    selectedAccountKind: selectedAccount?.kind,
    liabilityPersonParam: params.liabilityPerson,
    liabilityLoanTypeParam: params.liabilityLoanTypeParam,
  });
  const selectedRepaymentPlan = selectedLiabilityRow ? loanRepaymentPlanByAccountId.get(selectedLiabilityRow.accountId) ?? null : null;
  const selectedAutoDebitPlan = selectedLiabilityRow ? loanAutoDebitPlanByAccountId.get(selectedLiabilityRow.accountId) ?? null : null;
  const selectedLoanTypeForLauncher = selectedLiabilityRow?.isLoan
    ? resolveLoanTypeValue(selectedLiabilityRow.loanType, selectedLiabilityRow.isConsumerLoan)
    : params.liabilityLoanTypeParam;
  const repaymentScheduleRows = buildLiabilityRepaymentScheduleRows({
    selectedLiabilityRow,
    selectedRepaymentPlan,
    timeZone: params.timeZone,
  });

  const liabilityEntriesRaw = chain.liabilityEntriesRaw;
  const liabilityTagNameById = new Map<string, string>();
  for (const tag of chain.liabilityTags) liabilityTagNameById.set(tag.id, tag.name);
  const reimbursementLinkByEntryId = new Map<string, { id: string; title: string; stage: "submitted" | "approved" | "paid" }>();
  for (const link of chain.reimbursementLinks) {
    // 三步进度与报销单生命周期一致：建单即「已填报」，审批金额确认即「已审核」，打款流水生成即「已回款」。
    const stage = link.Reimbursement.paymentTxRecordId
      ? "paid"
      : link.Reimbursement.approvedAmount != null
      ? "approved"
      : "submitted";
    reimbursementLinkByEntryId.set(link.txRecordId, {
      id: link.Reimbursement.id,
      title: link.Reimbursement.title,
      stage,
    });
  }
  applyLiabilityRowEntryMetrics({
    liabilityRows,
    liabilityEntriesRaw,
    loanRepaymentPlans,
    loanRepaymentPlanByAccountId,
    loanRateAdjustmentsByAccountId,
    displayAccountId: selectedAccount?.id,
  });
  const selectedLiabilityAccountIds = new Set(selectedLiabilityRow?.accountIds ?? ordinaryLiabilityAccountIds);
  const accountDisplaySettings = accountRenderSettings(params.accountLabelFields, params.baseCurrency);
  const accountOptions = accounts
    .map((account) => buildAccountDisplayOption(
      {
        id: account.id,
        name: account.name,
        kind: account.kind,
        numberMasked: account.numberMasked,
        groupId: account.groupId,
        investProductType: account.investProductType,
        currency: account.currency,
        Institution: account.Institution,
        AccountGroup: account.AccountGroup,
        Counterparty: account.Counterparty,
      },
      params.creditCardLabelTemplate,
      accountDisplaySettings,
    ));
  const accountLabelById = new Map(accountOptions.map((option) => [option.id, option.listLabel]));
  const accountTitleById = new Map(accountOptions.map((option) => [option.id, option.tableHoverTitle]));
  const liabilityDirectionByAccountId = new Map(
    liabilityAccounts.map((account) => [account.id, account.liabilityDirection ?? null]),
  );
  const accountFactsById = new Map(accounts.map((account) => [
    account.id,
    {
      kind: account.kind,
      liabilityDirection: account.liabilityDirection ?? null,
      isSettlementAccount:
        account.kind === AccountKind.settlement ||
        (account.kind === AccountKind.loan && !!account.counterpartyId),
    },
  ]));
  const selectedLoanRepaymentPlanIds = new Set(
    loanRepaymentPlans
      .filter((plan) => selectedLiabilityAccountIds.has(plan.accountId))
      .map((plan) => plan.id),
  );
  const { liabilityDetailEntries, repaymentScheduleRows: finalRepaymentScheduleRows } = buildLiabilityDetailEntriesViewData({
    liabilityEntriesRaw,
    selectedLiabilityAccountIds,
    selectedLoanRepaymentPlanIds,
    selectedLiabilityRow,
    selectedRepaymentPlan,
    selectedAutoDebitPlan,
    repaymentScheduleRows,
    accountLabelById,
    accountTitleById,
    liabilityDirectionByAccountId,
    accountFactsById,
    displayAccountId: selectedAccount?.id,
    reimbursementLinkByEntryId,
    tagNameById: liabilityTagNameById,
  });

  return {
    selectedLiabilityKey,
    selectedLiabilityRowFound: !!selectedLiabilityRow,
    selectedLoanTypeForLauncher: selectedLoanTypeForLauncher ?? "",
    entries: liabilityDetailEntries,
    repaymentScheduleRows: finalRepaymentScheduleRows,
  };
}
