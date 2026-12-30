"use server";

import { AccountKind, IntervalUnit, RegularInvestStatus, TransactionType } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { isPureInvestmentAccount } from "@/lib/account-kind-utils";
import { computeLoanPrincipalBalancesAsOf, recalcAndSaveAccountBalance } from "@/lib/server/account-balance";
import { invalidateCreditCardCycleCacheForAccountIds } from "@/lib/server/credit-card-cycle-cache";
import { ensureMortgageFundCategory, ensureSettlementTransferCategory } from "@/lib/default-categories";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { replaceLoanRateAdjustmentsForAccount } from "@/lib/server/loan-rate-adjustments";
import { resolveLoanCategoryForWrite } from "@/lib/server/loan-category";
import { revalidateAfterTxChange } from "@/lib/server/revalidate";
import { executeNonFundScheduledTaskPlan } from "@/lib/server/scheduled-task-executor";
import { encodeLoanPrepayStrategy, normalizeLoanPrepayStrategy } from "@/lib/loan-prepay-strategy";
import { resolveLoanRepaymentPeriodForDate } from "@/lib/loan-repayment-period";
import {
  EQUAL_PAYMENT_REPAYMENT_METHOD,
  EQUAL_PRINCIPAL_REPAYMENT_METHOD,
  INTEREST_FIRST_REPAYMENT_METHOD,
  INSTALLMENT_REPAYMENT_METHOD,
  allowsZeroAnnualRateRepaymentMethod,
  calcLoanScheduledAmount,
  normalizeLoanRateAdjustments,
  normalizeLoanRepaymentMethod,
} from "@/lib/loan-repayment";
import { buildMortgageLprRateAdjustments, getMortgageBankExecutionRate, MORTGAGE_BASE_BENCHMARK_RATE } from "@/lib/loan-lpr";
import {
  decodeScheduledTaskMemo,
  encodeScheduledTaskMemo,
  getLoanScheduledPlanRole,
  shouldPreferLoanAutoDebitPlan,
  shouldPreferLoanScheduledPlan,
} from "@/lib/scheduled-task";
import { calcInitialScheduledRunDate, calcNextScheduledRunDate } from "@/lib/scheduled-task-date";
import { formatDateUtc, parseDateTimeInputToUtc, toNumber, toStatementMonth } from "@/lib/date-utils";
import { linkExpenseToFixedAsset, recalcPropertyAssetsFromTransactions } from "@/lib/property/transactions";
import { releaseMortgagedAssetsForSettledLoanAccounts } from "@/lib/server/collateral-mortgage";
import { ACTIVE_LIABILITY_EPSILON } from "@/lib/server/liability-view-data";
import { assertAccountIdentityUnique } from "@/lib/server/account-identity-unique";
import { attachEntryTags, replaceEntryTags } from "@/lib/server/entry-tags";
import {
  inferTransferLiabilityMode,
  isLoanOrSettlementAccountKind,
  liabilityInterestAmountForRecord,
  liabilityRealizedProfitForRecord,
} from "@/lib/liability";
import { isCollateralLoanType, isHomeLoanType, isOtherLoanType, normalizeLoanType, type LoanTypeValue } from "@/lib/loan-type";

const SETTLEMENT_ACCOUNT_SUFFIX = "\u7684\u5f80\u6765\u6b3e";
const SETTLEMENT_GROUP_NAME = "\u5f80\u6765\u6b3e";
const BORROW_LEND_GROUP_NAME = "\u501f\u5165/\u501f\u51fa";
const LIABILITY_GROUP_NAME = "\u8d1f\u503a";
const DEFAULT_SETTLEMENT_CATEGORY_NAME = "\u501f\u5165\u501f\u51fa";
const INSTALLMENT_BILL_TITLE_PREFIX = "\u5206\u671f\u51fa\u8d26\uff1a";
const REPAYMENT_TITLE_PREFIX = "\u8fd8\u6b3e\uff1a";
const AUTO_DEBIT_TITLE_PREFIX = "\u81ea\u52a8\u6263\u6b3e\uff1a";
const FINANCED_PURCHASE_NOTE = "\u6d88\u8d39\u5206\u671f";
const INSTITUTION_BORROW_NOTE = "\u673a\u6784\u501f\u5165";
const BORROW_NOTE = "\u501f\u5165";

function parseMoneyInput(value: FormDataEntryValue | null) {
  const parsed = parseFloat(String(value ?? "").replace(/,/g, ""));
  return Number.isFinite(parsed) ? parsed : 0;
}

type OriginalTransferAccountFact = {
  id: string;
  kind: AccountKind;
  liabilityDirection: string | null;
};

function isExistingLiabilityTransfer(
  original: {
    source: string | null;
    note: string | null;
    accountId: string;
    toAccountId: string | null;
  },
  accountById: ReadonlyMap<string, OriginalTransferAccountFact>,
) {
  const sourceAccount = accountById.get(original.accountId);
  const targetAccount = original.toAccountId ? accountById.get(original.toAccountId) : null;
  return inferTransferLiabilityMode({
    fromAccount: sourceAccount,
    toAccount: targetAccount,
    source: original.source,
    note: original.note,
  }) != null;
}

function parseSubmittedTagIds(value: FormDataEntryValue | null) {
  if (value == null) return [];
  const parsed = JSON.parse(String(value));
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((id): id is string => typeof id === "string" && id.trim().length > 0);
}

async function resolveOrCreateLiabilityAccount(
  tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0],
  householdId: string,
  liabilityObjectId: string,
  direction: "payable" | "receivable",
  loanType: LoanTypeValue | null,
  loanCategoryId: string | null = null,
) {
  const liabilityObject = await resolveLiabilityObject(tx, householdId, liabilityObjectId);

  // 账户 kind 口径（2026-09-13 用户定版）：由**入口窗口**决定，不看往来对象属性。
  // loanType 非空 = 贷款窗口的借入 tab（消费贷/房贷/抵押贷/其他）——此时哪怕对象是
  // 往来款对象（person/organization），建的账户也是贷款账户（挂 counterpartyId、
  // 不挂机构）；loanType 为空 = 往来款窗口，维持往来款账户口径。
  const createAsLoan = liabilityObject.kind === "institution" || loanType != null;
  // 2026-10-07：贷款类别优先，口径（loanType）由类别 baseType 派生；给了不存在的类别时
  // 回退到该口径的内置类别（贷款入口总是带类别，这里是老客户端/直接调用的兜底）。
  let accountLoanType: LoanTypeValue | null = null;
  let accountLoanCategoryId: string | null = null;
  if (createAsLoan) {
    const resolvedLoanCategory = await resolveLoanCategoryForWrite(tx, householdId, {
      loanCategoryId,
      loanType,
      isConsumerLoan: loanType === "consumer",
    });
    accountLoanType = resolvedLoanCategory?.loanType ?? loanType ?? "home";
    accountLoanCategoryId = resolvedLoanCategory?.loanCategoryId ?? null;
  }
  const objectName = liabilityObject.shortName?.trim() || liabilityObject.name;
  const accountName = `${objectName}${SETTLEMENT_ACCOUNT_SUFFIX}`;
  const objectWhere = liabilityObject.kind === "counterparty"
    ? { counterpartyId: liabilityObject.id, institutionId: null }
    : { institutionId: liabilityObject.id, counterpartyId: null };
  const existing = liabilityObject.kind === "counterparty"
    ? await tx.account.findFirst({
        where: {
          householdId,
          ...objectWhere,
          kind: { in: [AccountKind.settlement, AccountKind.loan] },
          isPlaceholder: { not: true },
        },
        include: { Institution: { select: { id: true, name: true, type: true } }, Counterparty: { select: { id: true, name: true, type: true } } },
        orderBy: [{ isActive: "desc" }, { createdAt: "asc" }],
      })
    : (await tx.account.findFirst({
        where: {
          householdId,
          ...objectWhere,
          kind: AccountKind.loan,
          liabilityDirection: direction,
          isPlaceholder: { not: true },
        },
        include: { Institution: { select: { id: true, name: true, type: true } }, Counterparty: { select: { id: true, name: true, type: true } } },
        orderBy: [{ isActive: "desc" }, { createdAt: "asc" }],
      })) ??
      (await tx.account.findFirst({
        where: {
          householdId,
          ...objectWhere,
          kind: AccountKind.loan,
          liabilityDirection: null,
          isPlaceholder: { not: true },
        },
        include: { Institution: { select: { id: true, name: true, type: true } }, Counterparty: { select: { id: true, name: true, type: true } } },
        orderBy: [{ isActive: "desc" }, { createdAt: "asc" }],
      }));
  if (existing) {
    const shouldPatchMissingLoanType = createAsLoan && loanType != null && !existing.loanType;
    const shouldPatchMissingLoanCategory = createAsLoan && accountLoanCategoryId != null && !existing.loanCategoryId;
    if (
      !existing.isActive ||
      (createAsLoan && existing.kind !== AccountKind.loan) ||
      (!createAsLoan && existing.kind !== AccountKind.settlement) ||
      (liabilityObject.kind !== "counterparty" && existing.liabilityDirection !== direction) ||
      shouldPatchMissingLoanType ||
      shouldPatchMissingLoanCategory
    ) {
      return tx.account.update({
        where: { id: existing.id },
        data: {
          isActive: true,
          // 挂在往来对象上的历史 loan 账户：贷款窗口复用时升回 kind=loan（口径定版）；
          // 往来款窗口仍归一为 settlement（代付/往来款记账依赖这个 kind）。
          ...(createAsLoan
            ? { kind: AccountKind.loan, ...(liabilityObject.kind === "counterparty" && existing.liabilityDirection !== direction ? { liabilityDirection: direction } : {}) }
            : { kind: AccountKind.settlement }),
          ...(liabilityObject.kind !== "counterparty" ? { liabilityDirection: direction } : {}),
          ...(shouldPatchMissingLoanType ? { loanType: accountLoanType, isConsumerLoan: accountLoanType === "consumer" } : {}),
          ...(shouldPatchMissingLoanCategory ? { loanCategoryId: accountLoanCategoryId } : {}),
        },
        include: { Institution: { select: { id: true, name: true, type: true } }, Counterparty: { select: { id: true, name: true, type: true } } },
      });
    }
    return existing;
  }

  const group =
    (await tx.accountGroup.findFirst({ where: { householdId, name: { in: [SETTLEMENT_GROUP_NAME, BORROW_LEND_GROUP_NAME, LIABILITY_GROUP_NAME] } }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] })) ??
    (await tx.accountGroup.findFirst({ where: { householdId }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] }));
  if (!group) throw new Error("Missing account group; cannot create a settlement account");

  return tx.account.create({
    data: {
      name: accountName,
      kind: createAsLoan ? AccountKind.loan : AccountKind.settlement,
      // 往来款窗口的账户固定 receivable（历史口径）；贷款窗口建/复用的账户按当次方向。
      liabilityDirection: liabilityObject.kind === "counterparty" ? (createAsLoan ? direction : "receivable") : direction,
      isConsumerLoan: accountLoanType === "consumer",
      loanType: accountLoanType,
      loanCategoryId: accountLoanCategoryId,
      currency: "CNY",
      groupId: group.id,
      institutionId: liabilityObject.kind === "institution" ? liabilityObject.id : null,
      counterpartyId: liabilityObject.kind === "counterparty" ? liabilityObject.id : null,
      householdId,
      isActive: true,
      allowForeignCurrency: false,
    },
    include: { Institution: { select: { id: true, name: true, type: true } }, Counterparty: { select: { id: true, name: true, type: true } } },
  });
}

async function resolveLiabilityObject(
  tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0],
  householdId: string,
  liabilityObjectId: string,
) {
  const refMatch = /^(counterparty|institution):(.+)$/.exec(liabilityObjectId);
  const sourceKind = refMatch?.[1] ?? "counterparty";
  const sourceId = refMatch?.[2] ?? liabilityObjectId;
  if (sourceKind === "institution") {
    const institution = await tx.institution.findFirst({
      where: { id: sourceId, householdId, type: { in: ["bank", "lender"] } },
      select: { id: true, name: true, shortName: true, type: true },
    });
    if (!institution) throw new Error("贷款机构只能选择银行或贷款机构");
    return { ...institution, kind: "institution" as const };
  }

  const counterparty = await tx.counterparty.findFirst({
    where: { id: sourceId, householdId, type: { not: "merchant" } },
    select: { id: true, name: true, shortName: true, type: true },
  });
  if (!counterparty) throw new Error("请选择往来对象");
  return { ...counterparty, kind: "counterparty" as const };
}


function parseDateOnlyUtc(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return date;
}

const FIXED_LOAN_REPAYMENT_METHODS = new Set([
  EQUAL_PAYMENT_REPAYMENT_METHOD,
  EQUAL_PRINCIPAL_REPAYMENT_METHOD,
  INSTALLMENT_REPAYMENT_METHOD,
  INTEREST_FIRST_REPAYMENT_METHOD,
]);

function parseLoanRateAdjustmentsText(value: unknown) {
  const text = String(value ?? "").trim();
  if (!text) return [];
  const rows = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const parsed = rows.map((line) => {
    const match = /^(\d{4}-\d{2}-\d{2})\s*[,，\s]\s*([0-9]+(?:\.[0-9]+)?)%?$/.exec(line);
    if (!match) throw new Error(`Invalid historical rate format: ${line}`);
    return {
      effectiveDate: match[1],
      annualRate: Number(match[2]),
    };
  });
  const invalid = parsed.find((item) => !Number.isFinite(item.annualRate) || item.annualRate < 0);
  if (invalid) throw new Error(`Invalid historical rate on ${invalid.effectiveDate}`);
  return normalizeLoanRateAdjustments(parsed);
}

function calculateLoanPlanAmount(params: {
  principal: number;
  annualRate: number | null;
  totalRuns: number;
  intervalMonths: number;
  repaymentMethod: string;
}) {
  return calcLoanScheduledAmount(params);
}

function calculateLoanNextRunDate(
  startDate: Date,
  intervalMonths: number,
  executionDay: number,
  executedRuns: number,
) {
  let nextRunDate = calcInitialScheduledRunDate(
    startDate,
    IntervalUnit.month,
    intervalMonths,
    executionDay,
    false,
  );
  for (let index = 0; index < Math.max(0, executedRuns); index += 1) {
    nextRunDate = calcNextScheduledRunDate(
      nextRunDate,
      IntervalUnit.month,
      intervalMonths,
      executionDay,
      false,
    );
  }
  return nextRunDate;
}

function selectLoanSchedulePlan<T extends { memo: string | null; status: string; nextRunDate: Date }>(plans: T[]) {
  let selected: T | null = null;
  for (const plan of plans) {
    if (shouldPreferLoanScheduledPlan(plan, selected)) selected = plan;
  }
  return selected;
}

function selectLoanAutoDebitPlan<T extends { id: string; memo: string | null; status: string; nextRunDate: Date }>(plans: T[], excludePlanId?: string | null) {
  let selected: T | null = null;
  for (const plan of plans) {
    if (plan.id === excludePlanId) continue;
    if (shouldPreferLoanAutoDebitPlan(plan, selected)) selected = plan;
  }
  return selected;
}

export async function createLiabilityTransaction(formData: FormData) {
  "use server";

  const mode = String(formData.get("mode") ?? "").trim();
  const loanFundingMode = String(formData.get("loanFundingMode") ?? "cash_disbursement").trim();
  const sourceValue = String(formData.get("source") ?? "").trim();
  // 期初建账：无资金来源账户、单边分录（只挂负债账户一侧，金额带方向）；
  // 贷款可选填还款计划（账单制、无资金账户），往来款不建计划。
  const isOpening = sourceValue === "opening";
  const submittedEditEntryId = String(formData.get("editEntryId") ?? "").trim();
  const liabilityConversionEntryId = String(formData.get("liabilityConversionEntryId") ?? "").trim();
  const entryKind = String(formData.get("entryKind") ?? "").trim();
  if (entryKind && entryKind !== "liability") {
    return { ok: false as const, error: "INVALID_LIABILITY_ENTRY_KIND" };
  }
  if (submittedEditEntryId && liabilityConversionEntryId && submittedEditEntryId !== liabilityConversionEntryId) {
    return { ok: false as const, error: "LIABILITY_CONVERSION_ENTRY_ID_CONFLICT" };
  }
  const editEntryId = liabilityConversionEntryId || submittedEditEntryId;
  const liabilityAccountId = String(formData.get("liabilityAccountId") ?? "").trim();
  const liabilityObjectId = String(formData.get("liabilityObjectId") ?? formData.get("liabilityInstitutionId") ?? "").trim();
  const cashAccountId = String(formData.get("cashAccountId") ?? "").trim();
  const autoDebitCashAccountId = String(formData.get("autoDebitCashAccountId") ?? "").trim();
  const submittedLoanRepaymentPlanId = String(formData.get("loanRepaymentPlanId") ?? "").trim();
  const submittedLoanRepaymentPeriod = Number.parseInt(String(formData.get("loanRepaymentPeriod") ?? ""), 10);
  const dateStr = String(formData.get("date") ?? "").trim();
  const principal = parseMoneyInput(formData.get("principal"));
  const principalAbs = Math.abs(principal);
  const rawInterest = Math.abs(parseMoneyInput(formData.get("interest")));
  const penalty = Math.abs(parseMoneyInput(formData.get("penalty")));
  const prepayStrategyRaw = String(formData.get("prepayStrategy") ?? "").trim();
  const prepayStrategy = normalizeLoanPrepayStrategy(prepayStrategyRaw);
  const annualRateRaw = String(formData.get("annualRate") ?? "").trim();
  const mortgageLprDiscountRaw = String(formData.get("mortgageLprDiscount") ?? "").trim();
  const repaymentMethod = normalizeLoanRepaymentMethod(String(formData.get("repaymentMethod") ?? "").trim());
  const loanYearsRaw = parseInt(String(formData.get("loanYears") ?? ""), 10);
  const repaymentIntervalMonthsRaw = parseInt(String(formData.get("repaymentIntervalMonths") ?? "1"), 10);
  const loanTotalRunsRaw = parseInt(String(formData.get("loanTotalRuns") ?? ""), 10);
  const loanRemainingRunsRaw = parseInt(String(formData.get("loanRemainingRuns") ?? ""), 10);
  const loanPaidAmountRaw = String(formData.get("loanPaidAmount") ?? "").trim();
  const loanPaidAmount = loanPaidAmountRaw ? Math.abs(parseMoneyInput(loanPaidAmountRaw)) : null;
  const submittedRepaymentPlanAmountRaw = String(formData.get("repaymentPlanAmount") ?? "").trim();
  const submittedRepaymentPlanAmount = submittedRepaymentPlanAmountRaw ? Math.abs(parseMoneyInput(submittedRepaymentPlanAmountRaw)) : null;
  const firstBillDateStr = String(formData.get("firstBillDate") ?? "").trim();
  const firstRepaymentDateStr = String(formData.get("firstRepaymentDate") ?? "").trim();
  const autoDebitFirstDateStr = String(formData.get("autoDebitFirstDate") ?? "").trim();
  const createRepaymentPlan = String(formData.get("createRepaymentPlan") ?? "false") === "true";
  const loanType = normalizeLoanType(formData.get("loanType"));
  // 2026-10-07：贷款类别（贷款入口一律提交；老客户端只提交 loanType 时按口径回退内置类别）。
  const submittedLoanCategoryId = String(formData.get("loanCategoryId") ?? "").trim() || null;
  // Loan repayment execution mode: true = auto-debit (cash transfer when due,
  // mortgage-style); false = bill only (generate the bill, pay manually).
  const submittedAutoDebit = String(formData.get("autoDebit") ?? "true") !== "false";
  const isHomeLoanTypeValue = loanType != null && isHomeLoanType(loanType);
  const isCollateralLoanTypeValue = loanType != null && isCollateralLoanType(loanType);
  // 其他贷款放宽：利率可 0、期数可 0（期数 0 = 无固定还款计划，不建计划任务）。
  const isOtherLoanTypeValue = loanType != null && isOtherLoanType(loanType);
  const autoDebit = isHomeLoanTypeValue ? true : submittedAutoDebit;
  const repaymentCashAccountId = autoDebit
    ? isCollateralLoanTypeValue ? autoDebitCashAccountId : cashAccountId
    : "";
  const createHistoricalRepaymentRecords = String(formData.get("createHistoricalRepaymentRecords") ?? "false") === "true";
  const historicalLoanRatesText = String(formData.get("historicalLoanRates") ?? "").trim();
  const acceptedLprRateEffectiveDateStr = String(formData.get("acceptedLprRateEffectiveDate") ?? "").trim();
  const acceptedLprAnnualRateRaw = String(formData.get("acceptedLprAnnualRate") ?? "").trim();
  const note = String(formData.get("note") ?? "").trim();
  const liabilityItemName = String(formData.get("liabilityItemName") ?? "").trim();
  const loanPurposeCategoryId = String(formData.get("loanPurposeCategoryId") ?? "").trim();
  const fixedAssetAccountId = String(formData.get("fixedAssetAccountId") ?? "").trim();
  const fixedAssetAssetId = String(formData.get("fixedAssetAssetId") ?? "").trim();
  // 借入弹窗固定资产开关的显式提交态："false" = 编辑时把开关关掉，需删除已有
  // 关联；未提交（旧客户端/其他入口）时保持原行为，不触碰关联。
  const fixedAssetToggleSubmitted = String(formData.get("fixedAssetLinked") ?? "").trim();
  const tagIdsWereSubmitted = formData.has("tagIds");
  let tagIds: string[] = [];
  try {
    tagIds = tagIdsWereSubmitted ? parseSubmittedTagIds(formData.get("tagIds")) : [];
  } catch {
    return { ok: false as const, error: "INVALID_TAG_IDS" };
  }
  const { householdId } = await getHouseholdScope();
  let recalculateAfterSave: { accountId: string; startDate: string } | null = null;
  const isFinancedPurchase = mode === "borrow_in" && loanFundingMode === "financed_purchase";
  const allowsMissingCashAccount = isFinancedPurchase && autoDebit === false;
  const allowsZeroAnnualRate = allowsZeroAnnualRateRepaymentMethod(repaymentMethod) || isOtherLoanTypeValue;
  // 其他贷款期数 0 = 不生成计划任务；其余类型期数仍必须大于 0。
  const loanTotalRuns =
    Number.isFinite(loanTotalRunsRaw) && loanTotalRunsRaw >= (isOtherLoanTypeValue ? 0 : 1)
      ? loanTotalRunsRaw
      : Number.isFinite(loanYearsRaw) && loanYearsRaw > 0
        ? loanYearsRaw * 12
        : isOtherLoanTypeValue
          ? 0
          : NaN;
  // 期初贷款：剩余期数 / 已还金额 / 每期还款金额 全部可选；
  // 计划剩余期数 = 剩余期数（未填时退回总期数），总期数存在时 executedRuns = 总期数 - 剩余期数。
  const openingRemainingRuns =
    isOpening && Number.isFinite(loanRemainingRunsRaw) && loanRemainingRunsRaw >= 0 ? loanRemainingRunsRaw : null;
  const openingHasRemainingToPay = openingRemainingRuns == null || openingRemainingRuns > 0;
  const openingPaymentCalcRuns =
    openingRemainingRuns != null && openingRemainingRuns > 0 ? openingRemainingRuns : loanTotalRuns;
  const openingPlanTotalRuns =
    Number.isFinite(loanTotalRunsRaw) && loanTotalRunsRaw > 0
      ? loanTotalRunsRaw
      : openingRemainingRuns != null && openingRemainingRuns > 0
        ? openingRemainingRuns
        : loanTotalRuns;
  const openingPlanExecutedRuns =
    isOpening &&
    Number.isFinite(loanTotalRunsRaw) &&
    loanTotalRunsRaw > 0 &&
    openingRemainingRuns != null &&
    openingRemainingRuns > 0
      ? Math.max(0, loanTotalRunsRaw - openingRemainingRuns)
      : 0;
  const planTotalRuns = isOpening ? openingPlanTotalRuns : loanTotalRuns;

  if (!["borrow_in", "repay_out", "prepay_out", "lend_out", "collect_in"].includes(mode)) {
    return { ok: false as const, error: "操作类型不正确" };
  }
  if ((mode === "repay_out" || mode === "prepay_out") && !liabilityAccountId) {
    return { ok: false as const, error: "REPAYMENT_REQUIRES_EXISTING_LOAN_ACCOUNT" };
  }
  if ((!liabilityAccountId && !liabilityObjectId) || (!cashAccountId && !allowsMissingCashAccount && !isOpening)) {
    return { ok: false as const, error: "请选择往来对象和资金账户" };
  }
  if (mode === "borrow_in" && isCollateralLoanTypeValue && (!fixedAssetAccountId || !fixedAssetAssetId) && !isOpening) {
    return { ok: false as const, error: "COLLATERAL_ASSET_REQUIRED" };
  }
  if (autoDebit && !repaymentCashAccountId && !isOpening) {
    return { ok: false as const, error: "Auto-debit requires a debit account" };
  }
  if (cashAccountId && liabilityAccountId && liabilityAccountId === cashAccountId) {
    return { ok: false as const, error: "往来对象账户与资金账户不能相同" };
  }
  if (repaymentCashAccountId && liabilityAccountId && liabilityAccountId === repaymentCashAccountId) {
    return { ok: false as const, error: "Loan account and debit account cannot be the same" };
  }
  // 还回利息=收入，还出/提前还款利息=支出；借入/借出强制无利息（提交了也清零）。
  const interest = liabilityInterestAmountForRecord(mode, rawInterest);
  if (interest < 0) {
    return { ok: false as const, error: "利息不能小于 0" };
  }
  if (penalty < 0) {
    return { ok: false as const, error: "手续费不能小于 0" };
  }
  // 「先返息、最终付本金」：返还（repay_out）/ 收回（collect_in）允许本金为 0、
  // 只还/只收利息（或手续费），但总额必须大于 0。借入/借出/提前还款本身是
  // 本金事件，本金仍必须大于 0；全部为 0 的空记录也在此拒绝。
  // 落账口径不变：资金侧走本息合计，负债账户余额只累计本金
  // （principalAmount=0 不动余额），利息单独进 realizedProfit 收支。
  if (principalAbs <= 0 && !((mode === "repay_out" || mode === "collect_in") && interest + penalty > 0)) {
    return { ok: false as const, error: "请输入正确的金额" };
  }
  const liabilityPrincipalForRecord = principalAbs;
  const realizedProfitForRecord = liabilityRealizedProfitForRecord(mode, interest);

  const date = parseDateTimeInputToUtc(dateStr) ?? new Date();
  const mortgageLprDiscount = isHomeLoanTypeValue && mortgageLprDiscountRaw
    ? parseFloat(mortgageLprDiscountRaw)
    : null;
  if (
    isHomeLoanTypeValue &&
    mortgageLprDiscountRaw &&
    (mortgageLprDiscount == null || !Number.isFinite(mortgageLprDiscount) || mortgageLprDiscount <= 0)
  ) {
    return { ok: false as const, error: "LPR 利率折扣不正确" };
  }
  const annualRate = annualRateRaw
    ? parseFloat(annualRateRaw)
    : mortgageLprDiscount != null
      ? Math.round(((getMortgageBankExecutionRate(formatDateUtc(date))?.rate ?? MORTGAGE_BASE_BENCHMARK_RATE) * mortgageLprDiscount) * 1000) / 1000
      : allowsZeroAnnualRate
        ? 0
        : null;
  if (
    annualRateRaw &&
    (annualRate == null || !Number.isFinite(annualRate) || annualRate < 0 || (!allowsZeroAnnualRate && annualRate <= 0))
  ) {
    return { ok: false as const, error: "年利率不正确" };
  }
  const acceptedLprRateEffectiveDate = acceptedLprRateEffectiveDateStr
    ? parseDateOnlyUtc(acceptedLprRateEffectiveDateStr)
    : null;
  const acceptedLprAnnualRate = acceptedLprAnnualRateRaw ? parseFloat(acceptedLprAnnualRateRaw) : null;
  if (acceptedLprRateEffectiveDateStr && !acceptedLprRateEffectiveDate) {
    return { ok: false as const, error: "接受的 LPR 利率生效日期不正确" };
  }
  if (
    acceptedLprAnnualRateRaw &&
    (acceptedLprAnnualRate == null || !Number.isFinite(acceptedLprAnnualRate) || acceptedLprAnnualRate <= 0)
  ) {
    return { ok: false as const, error: "接受的 LPR 年利率不正确" };
  }
  const firstBillDate = firstBillDateStr ? parseDateOnlyUtc(firstBillDateStr) : null;
  if (firstBillDateStr && !firstBillDate) return { ok: false as const, error: "Invalid first bill date" };
  const firstRepaymentDate = firstRepaymentDateStr ? parseDateOnlyUtc(firstRepaymentDateStr) : null;
  if (firstRepaymentDateStr && !firstRepaymentDate) return { ok: false as const, error: "Invalid repayment due date" };
  const autoDebitFirstDate = autoDebitFirstDateStr ? parseDateOnlyUtc(autoDebitFirstDateStr) : null;
  if (autoDebitFirstDateStr && !autoDebitFirstDate) return { ok: false as const, error: "Invalid auto-debit date" };
  const repaymentIntervalMonths =
    Number.isFinite(repaymentIntervalMonthsRaw) && repaymentIntervalMonthsRaw > 0 ? repaymentIntervalMonthsRaw : 1;
  const isFixedRepaymentMethod = FIXED_LOAN_REPAYMENT_METHODS.has(repaymentMethod);
  const calculatedPlanAmount = calculateLoanPlanAmount({
    principal: principalAbs,
    annualRate,
    totalRuns: isOpening ? openingPaymentCalcRuns : loanTotalRuns,
    intervalMonths: repaymentIntervalMonths,
    repaymentMethod,
  });
  // 期初贷款可直接填每期还款金额；没填才按剩余未还 / 利率 / 期数推算。
  const repaymentPlanAmount =
    isOpening && submittedRepaymentPlanAmount != null && submittedRepaymentPlanAmount > 0
      ? submittedRepaymentPlanAmount
      : calculatedPlanAmount;

  if (mode === "borrow_in" && isFixedRepaymentMethod) {
    if (isOpening) {
      // 期初贷款：总期数 / 剩余期数 / 已还金额 / 每期还款金额 / 首次还款日 / 年利率全部可选。
      // 能凑成还款计划就建计划，凑不成（或未填首次还款日）只保存期初余额，不拦保存。
    } else {
      if (annualRate == null || !Number.isFinite(annualRate) || annualRate < 0 || (!allowsZeroAnnualRate && annualRate <= 0)) {
        return { ok: false as const, error: "固定还款方式需要填写年利率" };
      }
      if (!Number.isFinite(repaymentIntervalMonths) || repaymentIntervalMonths <= 0) {
        return { ok: false as const, error: "固定还款方式需要填写还款周期" };
      }
      // 其他贷款期数 0 = 无固定还款计划（不生成计划任务），跳过计划相关校验。
      const isPlanlessOtherLoan = isOtherLoanTypeValue && loanTotalRuns === 0;
      if (!isPlanlessOtherLoan && (!Number.isFinite(loanTotalRuns) || loanTotalRuns <= 0)) {
        return { ok: false as const, error: "固定还款方式需要填写总期数" };
      }
      if (!isPlanlessOtherLoan) {
        if (!firstRepaymentDate) {
          return { ok: false as const, error: "固定还款方式需要填写首次还款日" };
        }
        if (!autoDebit && !firstBillDate) {
          return { ok: false as const, error: "A manual-payment loan requires a first bill date" };
        }
        if (autoDebit && !repaymentCashAccountId) {
          return { ok: false as const, error: "Auto-debit requires a debit account" };
        }
        if (autoDebit && !autoDebitFirstDate) {
          return { ok: false as const, error: "Auto-debit requires a debit date" };
        }
        if (!repaymentPlanAmount || repaymentPlanAmount <= 0) {
          return { ok: false as const, error: "无法计算计划还款金额，请检查借款总额、利率和期数" };
        }
      }
    }
  }
  if ((mode === "repay_out" || mode === "prepay_out") && liabilityAccountId) {
    const repaymentLiabilityAccount = await prisma.account.findFirst({
      where: {
        id: liabilityAccountId,
        householdId,
        kind: AccountKind.loan,
        isPlaceholder: { not: true },
      },
      select: {
        id: true,
        kind: true,
        investProductType: true,
        billingDay: true,
        billingDayTxPeriod: true,
      },
    });
    if (repaymentLiabilityAccount) {
      const balanceByAccountId = await computeLoanPrincipalBalancesAsOf([repaymentLiabilityAccount], { householdId }, date, {
        excludeEntryId: editEntryId || null,
      });
      const repaymentDateBalance = balanceByAccountId.get(repaymentLiabilityAccount.id) ?? 0;
      if (repaymentDateBalance >= -ACTIVE_LIABILITY_EPSILON) {
        return { ok: false as const, error: "LOAN_ACCOUNT_HAS_NO_PAYABLE_BALANCE" };
      }
    }
  }
  let historicalLoanRateAdjustments: ReturnType<typeof parseLoanRateAdjustmentsText> = [];
  try {
    historicalLoanRateAdjustments = parseLoanRateAdjustmentsText(historicalLoanRatesText);
  } catch (error) {
    return { ok: false as const, error: error instanceof Error ? error.message : "历史利率格式不正确" };
  }
  if (isHomeLoanTypeValue && historicalLoanRateAdjustments.length === 0 && mortgageLprDiscount != null && mortgageLprDiscount > 0) {
    historicalLoanRateAdjustments = buildMortgageLprRateAdjustments({
      discount: mortgageLprDiscount,
      throughDate: formatDateUtc(new Date()),
      fromDate: formatDateUtc(date),
    });
  }

  try {
    let resolvedLiabilityAccountId = liabilityAccountId;
    let createdRepaymentPlanId: string | null = null;
    const affectedAccountIds = new Set<string>();
    await prisma.$transaction(async (tx) => {
      const liabilityDirection = mode === "borrow_in" || mode === "repay_out" || mode === "prepay_out" ? "payable" : "receivable";
      const cashAccount = cashAccountId ? await tx.account.findUnique({ where: { id: cashAccountId } }) : null;
      const repaymentCashAccount = repaymentCashAccountId
        ? repaymentCashAccountId === cashAccountId
          ? cashAccount
          : await tx.account.findUnique({ where: { id: repaymentCashAccountId } })
        : null;
      const liabilityAccount = liabilityObjectId
        ? await resolveOrCreateLiabilityAccount(tx, householdId, liabilityObjectId, liabilityDirection, loanType, submittedLoanCategoryId)
        : await tx.account.findUnique({
            where: { id: liabilityAccountId },
            include: { Institution: { select: { id: true, name: true, type: true } }, Counterparty: { select: { id: true, name: true, type: true } } },
          });

      if (!liabilityAccount || !isLoanOrSettlementAccountKind(liabilityAccount.kind)) {
        throw new Error("往来对象账户不存在");
      }
      if (cashAccountId && (!cashAccount || isPureInvestmentAccount(cashAccount) || isLoanOrSettlementAccountKind(cashAccount.kind))) {
        throw new Error("Invalid cash account");
      }
      if (!cashAccount && !allowsMissingCashAccount && !isOpening) {
        throw new Error("Invalid cash account");
      }
      if (
        repaymentCashAccountId &&
        (!repaymentCashAccount || isPureInvestmentAccount(repaymentCashAccount) || isLoanOrSettlementAccountKind(repaymentCashAccount.kind))
      ) {
        throw new Error("Invalid repayment account");
      }
      if (autoDebit && !repaymentCashAccount && !isOpening) {
        throw new Error("Auto-debit requires a debit account");
      }
      const requireCashAccount = () => {
        if (!cashAccount) throw new Error("Invalid cash account");
        return cashAccount;
      };
      const syncCollateralAssetLink = async () => {
        if (mode !== "borrow_in") return;
        // 抵押贷的固定资产必填（上面已校验）；房贷与期初贷款是可选关联，选了才建立抵押关系。
        // 房贷/期初贷款同样要写贷款侧 collateralAssetId（2026-11-16）：售出 / 处置前的反查只看这个
        // 字段，不写就等于「抵押中的资产可以随便卖」。
        const isOpeningCollateral = isOpening && Boolean(fixedAssetAccountId && fixedAssetAssetId);
        if (!isCollateralLoanTypeValue && !isHomeLoanTypeValue && !isOpeningCollateral) return;
        if (!fixedAssetAccountId || !fixedAssetAssetId) {
          if (isCollateralLoanTypeValue) throw new Error("COLLATERAL_ASSET_REQUIRED");
          return;
        }
        const collateralAsset = await tx.propertyAsset.findFirst({
          where: {
            id: fixedAssetAssetId,
            householdId,
            accountId: fixedAssetAccountId,
            deletedAt: null,
          },
        });
        if (!collateralAsset) throw new Error("COLLATERAL_ASSET_NOT_FOUND");
        if (["sold", "disposed", "deleted"].includes(collateralAsset.status ?? "")) {
          throw new Error("COLLATERAL_ASSET_NOT_AVAILABLE");
        }
        if (collateralAsset.mortgageLoanAccountId && collateralAsset.mortgageLoanAccountId !== liabilityAccount.id) {
          throw new Error("COLLATERAL_ASSET_ALREADY_MORTGAGED");
        }
        await tx.propertyAsset.updateMany({
          where: {
            householdId,
            mortgageLoanAccountId: liabilityAccount.id,
            id: { not: fixedAssetAssetId },
            deletedAt: null,
            status: { notIn: ["sold", "disposed", "deleted"] },
          },
          data: { mortgageLoanAccountId: null, status: "active" },
        });
        await tx.propertyAsset.update({
          where: { id: fixedAssetAssetId },
          data: { mortgageLoanAccountId: liabilityAccount.id, status: "mortgaged" },
        });
        // 贷款账户记录当时的抵押物。结清自动解除时只清资产侧标记，这个字段保留，
        // 已还清的贷款记录仍能表明当时使用的抵押物。
        await tx.account.update({
          where: { id: liabilityAccount.id },
          data: { collateralAssetId: fixedAssetAssetId },
        });
        affectedAccountIds.add(fixedAssetAccountId);
      };
      const isCounterpartyLiabilityAccount = !!liabilityAccount.counterpartyId && !liabilityAccount.institutionId;
      if (!isCounterpartyLiabilityAccount && (mode === "repay_out" || mode === "prepay_out") && liabilityAccount.liabilityDirection !== "payable") {
        throw new Error("还款只能选择已有借款项");
      }
      if (!isCounterpartyLiabilityAccount && mode === "lend_out" && liabilityAccount.liabilityDirection !== "receivable") {
        throw new Error("借出只能选择已有借出项或往来对象");
      }
      if (!isCounterpartyLiabilityAccount && mode === "collect_in" && liabilityAccount.liabilityDirection !== "receivable") {
        throw new Error("收回只能选择已有借出项");
      }
      let loanRepaymentLink: { planId: string; period: number } | null = null;
      if (mode === "repay_out" && !isCounterpartyLiabilityAccount) {
        const repaymentPlans = await tx.regularInvestPlan.findMany({
          where: {
            householdId,
            accountId: liabilityAccount.id,
            fundCode: "loan_repayment",
            status: { in: [RegularInvestStatus.active, RegularInvestStatus.paused] },
          },
          orderBy: [{ status: "asc" }, { nextRunDate: "asc" }],
        });
        const repaymentPlan = selectLoanSchedulePlan(repaymentPlans);
        if (!repaymentPlan) {
          // 无还款计划的贷款（其他贷款期数 0 = 不生成计划任务）允许直接还本，
          // 不做期数定位、不挂 planId；有计划的贷款仍按计划定位期数。
          if (isOtherLoanType(liabilityAccount.loanType)) {
            loanRepaymentLink = null;
          } else {
            throw new Error("LOAN_REPAYMENT_PLAN_NOT_FOUND");
          }
        } else {
          const repaymentPlanMemo = decodeScheduledTaskMemo(repaymentPlan.memo);
          const repaymentStartDate = repaymentPlanMemo.firstRepaymentDate
            ? parseDateOnlyUtc(repaymentPlanMemo.firstRepaymentDate) ?? repaymentPlan.startDate
            : repaymentPlan.startDate;
          const repaymentPeriod = resolveLoanRepaymentPeriodForDate({
            startDate: repaymentStartDate,
            intervalUnit: repaymentPlan.intervalUnit,
            intervalValue: repaymentPlan.intervalValue,
            executionDay: repaymentPlan.executionDay,
            secondaryExecutionDay: repaymentPlan.secondaryExecutionDay,
            totalRuns: repaymentPlan.totalRuns,
          }, date);
          if (!repaymentPeriod) throw new Error("LOAN_REPAYMENT_PERIOD_NOT_FOUND");
          if (submittedLoanRepaymentPlanId && submittedLoanRepaymentPlanId !== repaymentPlan.id) {
            throw new Error("LOAN_REPAYMENT_PLAN_CHANGED");
          }
          if (Number.isFinite(submittedLoanRepaymentPeriod) && submittedLoanRepaymentPeriod !== repaymentPeriod.period) {
            throw new Error("LOAN_REPAYMENT_PERIOD_CHANGED");
          }
          loanRepaymentLink = { planId: repaymentPlan.id, period: repaymentPeriod.period };
        }
      }
      const settlementTransferCategory = await ensureSettlementTransferCategory(tx, householdId);
      const isMortgageBorrow = mode === "borrow_in" && isHomeLoanTypeValue;
      // Mortgage loan borrow records use a cash-account transfer category instead
      // of the settlement transfer category.
      const mortgageFundCategory = isMortgageBorrow ? await ensureMortgageFundCategory(tx, householdId) : null;
      // Loan purpose category: when a purpose is provided (loan dialog), the
      // borrow record is categorized under it instead of the default category.
      const loanPurposeCategory = loanPurposeCategoryId
        ? await tx.category.findFirst({ where: { id: loanPurposeCategoryId, householdId } })
        : null;
      if (loanPurposeCategoryId && !loanPurposeCategory) {
        throw new Error("LOAN_PURPOSE_CATEGORY_NOT_FOUND");
      }
      const borrowCategoryId = isOpening ? null : (loanPurposeCategory?.id ?? mortgageFundCategory?.id ?? settlementTransferCategory?.id ?? null);
      const borrowCategoryName = isOpening ? "期初建账" : (loanPurposeCategory?.name ?? mortgageFundCategory?.name ?? settlementTransferCategory?.name ?? DEFAULT_SETTLEMENT_CATEGORY_NAME);
      resolvedLiabilityAccountId = liabilityAccount.id;
      if (
        acceptedLprRateEffectiveDate &&
        acceptedLprAnnualRate != null &&
        mode === "repay_out"
      ) {
        const repaymentPlan = await tx.regularInvestPlan.findFirst({
          where: {
            householdId,
            accountId: liabilityAccount.id,
            fundCode: "loan_repayment",
            status: { in: [RegularInvestStatus.active, RegularInvestStatus.paused] },
          },
          orderBy: [{ status: "asc" }, { nextRunDate: "asc" }],
          select: { id: true },
        });
        await tx.loanRateAdjustment.deleteMany({
          where: {
            householdId,
            accountId: liabilityAccount.id,
            effectiveDate: acceptedLprRateEffectiveDate,
          },
        });
        await tx.loanRateAdjustment.create({
          data: {
            householdId,
            accountId: liabilityAccount.id,
            regularInvestPlanId: repaymentPlan?.id ?? null,
            effectiveDate: acceptedLprRateEffectiveDate,
            annualRate: acceptedLprAnnualRate,
          },
        });
      }
      const outstandingPrincipalBefore = Math.abs(toNumber(liabilityAccount.balance));
      if (!editEntryId && mode === "prepay_out" && principalAbs - outstandingPrincipalBefore > 0.005) {
        throw new Error(`提前还本金不能超过当前贷款本金余额 ${outstandingPrincipalBefore.toFixed(2)}`);
      }
      if (!editEntryId && mode === "prepay_out" && prepayStrategy === "settle" && Math.abs(principalAbs - outstandingPrincipalBefore) > 0.005) {
        throw new Error(`全部结清时，提前还本金应等于当前贷款本金余额 ${outstandingPrincipalBefore.toFixed(2)}`);
      }
      const isInstitutionBorrow =
        !isOpening &&
        mode === "borrow_in" &&
        !!liabilityAccount.institutionId &&
        !!liabilityAccount.Institution &&
        (liabilityAccount.Institution.type === "bank" || liabilityAccount.Institution.type === "lender");
      const effectiveLiabilityAccountName = editEntryId && liabilityItemName ? liabilityItemName : liabilityAccount.name;
      if (isInstitutionBorrow) {
        if (effectiveLiabilityAccountName !== liabilityAccount.name) {
          await assertAccountIdentityUnique(tx, {
            householdId,
            groupId: liabilityAccount.groupId,
            institutionId: liabilityAccount.institutionId,
            counterpartyId: liabilityAccount.counterpartyId,
            kind: liabilityAccount.kind,
            name: effectiveLiabilityAccountName,
            numberMasked: liabilityAccount.numberMasked,
            excludeId: liabilityAccount.id,
          });
        }
        await tx.account.update({
          where: { id: liabilityAccount.id },
          data: {
            ...(editEntryId && liabilityItemName ? { name: liabilityItemName } : {}),
            ...(isFixedRepaymentMethod
              ? {
                  billingDay: firstBillDate?.getUTCDate() ?? null,
                  repaymentDay: firstRepaymentDate?.getUTCDate() ?? null,
                }
              : {}),
          },
        });
      }
      const isFinancedPurchaseForRecord = mode === "borrow_in" && isFinancedPurchase;
      if (editEntryId) {
        if (!["borrow_in", "repay_out", "prepay_out", "lend_out", "collect_in"].includes(mode)) {
          throw new Error("只能在借入、借出、还款、提前还款或收回界面编辑往来款记录");
        }
        const original = await tx.txRecord.findFirst({
          where: {
            id: editEntryId,
            householdId,
            deletedAt: null,
            type: TransactionType.transfer,
          },
        });
        if (!original) {
          throw new Error(
            liabilityConversionEntryId
              ? "LIABILITY_CONVERSION_ENTRY_NOT_FOUND"
              : "原还款记录不存在",
          );
        }
        const originalAccountIds = [original.accountId, original.toAccountId].filter(
          (id): id is string => Boolean(id),
        );
        const originalAccounts = originalAccountIds.length > 0
          ? await tx.account.findMany({
              where: { householdId, id: { in: originalAccountIds } },
              select: { id: true, kind: true, liabilityDirection: true },
            })
          : [];
        const originalAccountById = new Map(
          originalAccounts.map((account) => [
            account.id,
            {
              id: account.id,
              kind: account.kind,
              liabilityDirection: account.liabilityDirection,
            },
          ]),
        );
        const isOrdinaryTransferConversion =
          Boolean(liabilityConversionEntryId) &&
          !isExistingLiabilityTransfer(original, originalAccountById);
        if (isOrdinaryTransferConversion) {
          if (original.reconciledAt) {
            throw new Error("LIABILITY_CONVERSION_RECONCILED");
          }
          if (original.regularInvestPlanId) {
            throw new Error("LIABILITY_CONVERSION_HAS_REGULAR_INVEST_PLAN");
          }
          if (
            Math.abs(toNumber(original.interestAmount)) > 0.005 ||
            Math.abs(toNumber(original.feeAmount)) > 0.005
          ) {
            throw new Error("LIABILITY_CONVERSION_HAS_SPLIT_INTEREST_OR_FEE");
          }
          const propertyLink = await tx.propertyTransaction.findFirst({
            where: {
              householdId,
              cashEntryId: original.id,
              deletedAt: null,
            },
            select: { id: true },
          });
          if (propertyLink) {
            throw new Error("LIABILITY_CONVERSION_HAS_PROPERTY_LINK");
          }
          const businessLink = await tx.entryBusinessLink.findFirst({
            where: {
              householdId,
              deletedAt: null,
              OR: [
                { cashEntryId: original.id },
                { businessEntryId: original.id },
              ],
            },
            select: { id: true },
          });
          if (businessLink) {
            throw new Error("LIABILITY_CONVERSION_HAS_BUSINESS_LINK");
          }
        }
        affectedAccountIds.add(original.accountId);
        if (original.toAccountId) affectedAccountIds.add(original.toAccountId);
        if (cashAccount) affectedAccountIds.add(cashAccount.id);
        if (repaymentCashAccount) affectedAccountIds.add(repaymentCashAccount.id);
        affectedAccountIds.add(liabilityAccount.id);

        const isLiabilityAccountFromSide = mode === "borrow_in" || mode === "collect_in";
        const transferFromAccount = isLiabilityAccountFromSide ? liabilityAccount : requireCashAccount();
        const transferToAccount = isFinancedPurchaseForRecord ? null : isLiabilityAccountFromSide ? requireCashAccount() : liabilityAccount;
        const transferStatementMonth =
          transferToAccount &&
          (transferToAccount.kind === AccountKind.bank_credit || transferToAccount.kind === AccountKind.loan) &&
          transferToAccount.billingDay
            ? toStatementMonth(date, transferToAccount.billingDay, transferToAccount.billingDayTxPeriod)
            : null;
        const updatedOriginal = await tx.txRecord.update({
          where: { id: original.id },
          data: {
            accountId: transferFromAccount.id,
            accountName: transferFromAccount.id === liabilityAccount.id ? effectiveLiabilityAccountName : transferFromAccount.name,
            toAccountId: transferToAccount?.id ?? null,
            toAccountName: transferToAccount?.id === liabilityAccount.id ? effectiveLiabilityAccountName : transferToAccount?.name ?? null,
            amount: mode === "repay_out" || mode === "prepay_out"
              ? -Math.abs(principalAbs + interest + (mode === "prepay_out" ? penalty : 0))
              : mode === "collect_in" || mode === "borrow_in"
                ? liabilityPrincipalForRecord + interest
                : -(liabilityPrincipalForRecord + interest),
            principalAmount: liabilityPrincipalForRecord,
            interestAmount: Math.abs(interest),
            feeAmount: mode === "prepay_out" ? Math.abs(penalty) : 0,
            realizedProfit: realizedProfitForRecord,
            date,
            note: note || null,
            toNote: mode === "prepay_out" ? encodeLoanPrepayStrategy(prepayStrategy) : original.toNote,
            statementMonth: transferStatementMonth,
            source: isFinancedPurchaseForRecord ? "liability_financed_purchase" : `liability_${mode}`,
            regularInvestPlanId: loanRepaymentLink?.planId ?? original.regularInvestPlanId,
            installmentNo: loanRepaymentLink?.period ?? original.installmentNo,
            categoryId: mode === "borrow_in" && isFinancedPurchaseForRecord && !loanPurposeCategory
              ? original.categoryId
              : borrowCategoryId,
            categoryName: mode === "borrow_in" && isFinancedPurchaseForRecord && !loanPurposeCategory
              ? original.categoryName
              : borrowCategoryName,
          },
        });
        if (tagIdsWereSubmitted) {
          await replaceEntryTags({ tx, entryId: original.id, householdId, tagIds });
        }
        // 房贷编辑补选 / 换选购入房产时同样要变成抵押（2026-11-16）：只走
        // linkExpenseToFixedAsset 的话，资产端不会标「抵押中」、贷款侧也不写
        // collateralAssetId，售出 / 处置前的反查就查不到。
        const shouldSyncCollateralOnEdit =
          mode === "borrow_in" &&
          (isCollateralLoanTypeValue || (isHomeLoanTypeValue && Boolean(fixedAssetAccountId && fixedAssetAssetId)));
        if (shouldSyncCollateralOnEdit) {
          await syncCollateralAssetLink();
        } else if (mode === "borrow_in" && fixedAssetToggleSubmitted === "false") {
          // 编辑借入记录时把固定资产开关关掉 → 删除借入记录与固定资产的关联
          // （软删 PropertyTransaction + 业务联动，重算资产成本/价值与抵押标记）。
          const existingLink = await tx.propertyTransaction.findFirst({
            where: { householdId, cashEntryId: original.id, deletedAt: null },
            select: { id: true, propertyAssetId: true, accountId: true },
          });
          if (existingLink) {
            await tx.propertyTransaction.update({
              where: { id: existingLink.id },
              data: { deletedAt: new Date() },
            });
            await tx.entryBusinessLink.updateMany({
              where: {
                householdId,
                deletedAt: null,
                OR: [{ cashEntryId: original.id }, { propertyTransactionId: existingLink.id }],
              },
              data: { deletedAt: new Date() },
            });
            await recalcPropertyAssetsFromTransactions(tx, {
              householdId,
              propertyAssetIds: [existingLink.propertyAssetId],
            });
            if (existingLink.accountId) affectedAccountIds.add(existingLink.accountId);
          }
        } else if (mode === "borrow_in" && fixedAssetAccountId) {
          // 直购型贷款（消费贷 / 其他）编辑借入记录时同步固定资产关联：
          // 关联 = 给固定资产增加成本（PropertyTransaction）。抵押贷与选了房产的
          // 房贷在上面走 syncCollateralAssetLink，不会到这一支。
          const fixedAssetFundingAccount = isFinancedPurchaseForRecord ? liabilityAccount : cashAccount ?? liabilityAccount;
          await linkExpenseToFixedAsset(tx, {
            householdId,
            propertyAccountId: fixedAssetAccountId,
            propertyAssetId: fixedAssetAssetId || undefined,
            cashEntry: {
              id: updatedOriginal.id,
              accountId: fixedAssetFundingAccount.id,
              accountName: fixedAssetFundingAccount.name,
              amount: updatedOriginal.amount,
              type: "expense",
              date: updatedOriginal.date,
              postedAt: updatedOriginal.postedAt,
              currency: updatedOriginal.currency,
              note: updatedOriginal.note,
            },
            propertyName: undefined,
          });
        }
        if (mode === "prepay_out" && transferToAccount?.id) {
          recalculateAfterSave = {
            accountId: transferToAccount.id,
            startDate: formatDateUtc(date),
          };
        }

        await tx.txRecord.updateMany({
          where: {
            householdId,
            id: { not: original.id },
            accountId: original.accountId,
            toAccountId: original.toAccountId,
            date: original.date,
            deletedAt: null,
            type: { not: TransactionType.transfer },
            OR: [
              { source: { in: ["liability_repay_out_interest", "liability_prepay_out_interest", "liability_collect_in_interest", "liability_prepay_out_fee"] } },
              { categoryName: { contains: "利息" } },
              { note: { contains: "利息" } },
              { categoryName: { contains: "手续费" } },
              { note: { contains: "违约金" } },
            ],
          },
          data: { deletedAt: new Date() },
        });
        if (mode === "borrow_in") {
          const existingPlans = await tx.regularInvestPlan.findMany({
            where: {
              householdId,
              accountId: liabilityAccount.id,
              fundCode: "loan_repayment",
              status: { in: [RegularInvestStatus.active, RegularInvestStatus.paused] },
            },
            orderBy: [{ status: "asc" }, { nextRunDate: "asc" }],
          });
          const existingPlan = selectLoanSchedulePlan(existingPlans);
          if (existingPlan) {
            const existingAutoDebitPlan = selectLoanAutoDebitPlan(existingPlans, existingPlan.id);
            const intervalMonths = Number.isFinite(repaymentIntervalMonths) && repaymentIntervalMonths > 0
              ? repaymentIntervalMonths
              : existingPlan.intervalValue;
            const totalRuns = Number.isFinite(loanTotalRuns) && loanTotalRuns > 0
              ? loanTotalRuns
              : existingPlan.totalRuns ?? 0;
            const startDate = firstRepaymentDate ?? existingPlan.startDate;
            const executionDay = firstRepaymentDate
              ? firstRepaymentDate.getUTCDate()
              : existingPlan.executionDay ?? startDate.getUTCDate();
            const planAmount = Number.isFinite(repaymentPlanAmount) && repaymentPlanAmount != null && repaymentPlanAmount > 0
              ? repaymentPlanAmount
              : (existingPlan.amount ?? 0);
            const loanLabel = effectiveLiabilityAccountName;
            const primaryPlanRole = (isFinancedPurchaseForRecord && !isHomeLoanTypeValue) || !autoDebit ? "bill" : "auto_debit";
            const primaryPlanCashAccount = primaryPlanRole === "auto_debit" ? repaymentCashAccount : null;
            const title = isFinancedPurchaseForRecord && primaryPlanRole === "bill" ? `${INSTALLMENT_BILL_TITLE_PREFIX}${loanLabel}` : `${REPAYMENT_TITLE_PREFIX}${loanLabel}`;
            const nextRunDate = calculateLoanNextRunDate(
              startDate,
              intervalMonths,
              executionDay,
              existingPlan.executedRuns ?? 0,
            );
            await tx.regularInvestPlan.update({
              where: { id: existingPlan.id },
              data: {
                accountName: effectiveLiabilityAccountName,
                cashAccountId: primaryPlanCashAccount?.id ?? null,
                cashAccountName: primaryPlanCashAccount?.name ?? null,
                amount: planAmount,
                intervalValue: intervalMonths,
                executionDay,
                startDate,
                nextRunDate,
                totalRuns,
                fundName: title,
                memo: encodeScheduledTaskMemo({
                  type: "loan_repayment",
                  title,
                  fromAccountId: primaryPlanCashAccount?.id ?? null,
                  toAccountId: liabilityAccount.id,
                  annualRate: annualRate ?? null,
                  mortgageLprDiscount: mortgageLprDiscount ?? null,
                  repaymentMethod,
                  repaymentIntervalMonths: intervalMonths,
                  originalTotalRuns: totalRuns,
                  firstBillDate: firstBillDate ? formatDateUtc(firstBillDate) : null,
                  firstRepaymentDate: firstRepaymentDate ? formatDateUtc(firstRepaymentDate) : null,
                  loanPlanRole: primaryPlanRole,
                  autoDebit: primaryPlanRole === "auto_debit",
                }),
              },
            });
            await replaceLoanRateAdjustmentsForAccount(tx, {
              householdId,
              accountId: liabilityAccount.id,
              regularInvestPlanId: existingPlan.id,
              adjustments: historicalLoanRateAdjustments,
            });
            await tx.txRecord.update({
              where: { id: original.id },
              data: { regularInvestPlanId: existingPlan.id },
            });

            if (isFinancedPurchaseForRecord) {
              const autoDebitPlanIds = existingPlans
                .filter((plan) => plan.id !== existingPlan.id && getLoanScheduledPlanRole(decodeScheduledTaskMemo(plan.memo)) === "auto_debit")
                .map((plan) => plan.id);
              if (primaryPlanRole === "bill" && autoDebit && repaymentCashAccount && (autoDebitFirstDate ?? firstRepaymentDate)) {
                const debitStartDate = autoDebitFirstDate ?? firstRepaymentDate ?? existingAutoDebitPlan?.startDate ?? startDate;
                const debitExecutionDay = debitStartDate.getUTCDate();
                const debitTitle = `${AUTO_DEBIT_TITLE_PREFIX}${loanLabel}`;
                const debitNextRunDate = calculateLoanNextRunDate(
                  debitStartDate,
                  intervalMonths,
                  debitExecutionDay,
                  existingAutoDebitPlan?.executedRuns ?? existingPlan.executedRuns ?? 0,
                );
                if (existingAutoDebitPlan) {
                  await tx.regularInvestPlan.update({
                    where: { id: existingAutoDebitPlan.id },
                    data: {
                      accountName: effectiveLiabilityAccountName,
                      cashAccountId: repaymentCashAccount.id,
                      cashAccountName: repaymentCashAccount.name,
                      amount: planAmount,
                      intervalValue: intervalMonths,
                      executionDay: debitExecutionDay,
                      startDate: debitStartDate,
                      nextRunDate: debitNextRunDate,
                      totalRuns,
                      status: RegularInvestStatus.active,
                      fundName: debitTitle,
                      memo: encodeScheduledTaskMemo({
                        type: "loan_repayment",
                        title: debitTitle,
                        fromAccountId: repaymentCashAccount.id,
                        toAccountId: liabilityAccount.id,
                        annualRate: annualRate ?? null,
                        mortgageLprDiscount: mortgageLprDiscount ?? null,
                        repaymentMethod,
                        repaymentIntervalMonths: intervalMonths,
                        originalTotalRuns: totalRuns,
                        firstBillDate: null,
                        firstRepaymentDate: formatDateUtc(debitStartDate),
                        loanPlanRole: "auto_debit",
                        autoDebit: true,
                      }),
                    },
                  });
                } else {
                  await tx.regularInvestPlan.create({
                    data: {
                      accountId: liabilityAccount.id,
                      accountName: effectiveLiabilityAccountName,
                      cashAccountId: repaymentCashAccount.id,
                      cashAccountName: repaymentCashAccount.name,
                      fundCode: "loan_repayment",
                      fundName: debitTitle,
                      fundProductType: null,
                      amount: planAmount,
                      intervalUnit: IntervalUnit.month,
                      intervalValue: intervalMonths,
                      executionDay: debitExecutionDay,
                      startDate: debitStartDate,
                      nextRunDate: debitNextRunDate,
                      endDate: null,
                      totalRuns,
                      executedRuns: existingPlan.executedRuns ?? 0,
                      lastRunDate: existingPlan.lastRunDate,
                      status: RegularInvestStatus.active,
                      feeRate: 0,
                      confirmDays: 0,
                      arrivalDays: 0,
                      memo: encodeScheduledTaskMemo({
                        type: "loan_repayment",
                        title: debitTitle,
                        fromAccountId: repaymentCashAccount.id,
                        toAccountId: liabilityAccount.id,
                        annualRate: annualRate ?? null,
                        mortgageLprDiscount: mortgageLprDiscount ?? null,
                        repaymentMethod,
                        repaymentIntervalMonths: intervalMonths,
                        originalTotalRuns: totalRuns,
                        firstBillDate: null,
                        firstRepaymentDate: formatDateUtc(debitStartDate),
                        loanPlanRole: "auto_debit",
                        autoDebit: true,
                      }),
                      skipPendingPreceding: false,
                      householdId,
                    },
                  });
                }
              } else if (autoDebitPlanIds.length > 0) {
                await tx.regularInvestPlan.updateMany({
                  where: { householdId, id: { in: autoDebitPlanIds } },
                  data: { status: RegularInvestStatus.completed },
                });
              }
            }
          }
        }
        // 还款/提前还款记录被编辑后，若贷款就此结清，同步解除抵押资产状态
        if (mode === "repay_out" || mode === "prepay_out") {
          await releaseMortgagedAssetsForSettledLoanAccounts(tx, { householdId, liabilityAccountIds: [liabilityAccount.id] });
        }
        return;
      }
      const shouldCreateRepaymentPlan =
        mode === "borrow_in" &&
        createRepaymentPlan &&
        !!firstRepaymentDate &&
        !!repaymentPlanAmount &&
        repaymentPlanAmount > 0 &&
        Number.isFinite(planTotalRuns) &&
        planTotalRuns > 0 &&
        (!isOpening || openingHasRemainingToPay);

      const transferFromAccount = isOpening
        ? liabilityAccount
        : mode === "borrow_in" || mode === "collect_in" ? liabilityAccount : requireCashAccount();
      const transferToAccount = isOpening
        ? null
        : isFinancedPurchaseForRecord ? null : mode === "borrow_in" || mode === "collect_in" ? requireCashAccount() : liabilityAccount;
      const openingSignedAmount = liabilityDirection === "receivable" ? principalAbs : -principalAbs;
      const transferStatementMonth =
        transferToAccount &&
        (transferToAccount.kind === AccountKind.bank_credit || transferToAccount.kind === AccountKind.loan) &&
        transferToAccount.billingDay
          ? toStatementMonth(date, transferToAccount.billingDay, transferToAccount.billingDayTxPeriod)
          : null;

      const createdBorrow = await tx.txRecord.create({
        data: {
          accountId: transferFromAccount.id,
          accountName: transferFromAccount.id === liabilityAccount.id ? effectiveLiabilityAccountName : transferFromAccount.name,
          toAccountId: transferToAccount?.id ?? null,
          toAccountName: transferToAccount?.id === liabilityAccount.id ? effectiveLiabilityAccountName : transferToAccount?.name ?? null,
          amount: isOpening
            ? openingSignedAmount
            : mode === "repay_out" || mode === "prepay_out"
              ? -Math.abs(principalAbs + interest + (mode === "prepay_out" ? penalty : 0))
              : mode === "collect_in" || mode === "borrow_in"
                ? liabilityPrincipalForRecord + interest
                : -(liabilityPrincipalForRecord + interest),
          principalAmount: isOpening ? openingSignedAmount : liabilityPrincipalForRecord,
          interestAmount: isOpening ? 0 : Math.abs(interest),
          feeAmount: isOpening ? null : mode === "prepay_out" ? Math.abs(penalty) : null,
          realizedProfit: isOpening ? null : realizedProfitForRecord,
          type: TransactionType.transfer,
          date,
          note: isOpening
            ? [
                note || "期初建账",
                isOtherLoanTypeValue && loanPaidAmount != null && loanPaidAmount > 0 ? `已还金额：${loanPaidAmount}` : "",
              ]
                .filter(Boolean)
                .join("；")
            : mode === "borrow_in"
              ? (isInstitutionBorrow || isFixedRepaymentMethod)
                ? [
                    note || (isFinancedPurchaseForRecord && !isInstitutionBorrow ? FINANCED_PURCHASE_NOTE : isInstitutionBorrow ? INSTITUTION_BORROW_NOTE : BORROW_NOTE),
                    `还款方式：${repaymentMethod}`,
                    isFixedRepaymentMethod && Number.isFinite(repaymentIntervalMonths) && repaymentIntervalMonths > 0
                      ? `周期：每${repaymentIntervalMonths === 1 ? "月" : `${repaymentIntervalMonths}个月`}`
                      : "",
                    isFixedRepaymentMethod && Number.isFinite(loanTotalRuns) && loanTotalRuns > 0 ? `期数：${loanTotalRuns}` : "",
                    isFixedRepaymentMethod && annualRate != null ? `年利率：${annualRate}%` : "",
                    isInstitutionBorrow && isFixedRepaymentMethod && mortgageLprDiscount != null ? `LPR折扣：${mortgageLprDiscount}` : "",
                  ].filter(Boolean).join("；")
                : note || "借入"
              : note || null,
          toNote: isOpening ? null : mode === "prepay_out" ? encodeLoanPrepayStrategy(prepayStrategy) : null,
          statementMonth: isOpening ? null : transferStatementMonth,
          source: isOpening ? "opening" : isFinancedPurchaseForRecord ? "liability_financed_purchase" : `liability_${mode}`,
          regularInvestPlanId: isOpening ? null : loanRepaymentLink?.planId ?? null,
          installmentNo: isOpening ? null : loanRepaymentLink?.period ?? null,
          categoryId: borrowCategoryId,
          categoryName: borrowCategoryName,
          householdId,
        },
      });

      if (tagIdsWereSubmitted && !isOpening) {
        await attachEntryTags({ tx, entryId: createdBorrow.id, householdId, tagIds });
      }

      // 抵押贷 / 房贷 / 选了抵押物的期初贷款：建借入记录时把固定资产写成抵押物（没选资产时内部直接返回）。
      if (
        mode === "borrow_in" &&
        (isCollateralLoanTypeValue ||
          isHomeLoanTypeValue ||
          (isOpening && Boolean(fixedAssetAccountId && fixedAssetAssetId)))
      ) {
        await syncCollateralAssetLink();
      }
      // 直购 / 房贷的固定资产成本关联（抵押贷不走这里，它的关联由上面负责）。
      if (!isOpening && mode === "borrow_in" && !isCollateralLoanTypeValue && fixedAssetAccountId) {
        // Link direct-purchase loan principal to a fixed asset when selected.
        // Financed purchases are paid by the lender, so the loan account is the
        // funding side even when a later auto-debit cash account is selected.
        const fixedAssetFundingAccount = isFinancedPurchaseForRecord ? liabilityAccount : cashAccount ?? liabilityAccount;
        await linkExpenseToFixedAsset(tx, {
          householdId,
          propertyAccountId: fixedAssetAccountId,
          propertyAssetId: fixedAssetAssetId || undefined,
          cashEntry: {
            id: createdBorrow.id,
            accountId: fixedAssetFundingAccount.id,
            accountName: fixedAssetFundingAccount.name,
            amount: createdBorrow.amount,
            type: "expense",
            date: createdBorrow.date,
            postedAt: createdBorrow.postedAt,
            currency: createdBorrow.currency,
            note: createdBorrow.note,
          },
          propertyName: undefined,
        });
      }

      if (shouldCreateRepaymentPlan && firstRepaymentDate) {
        const totalRuns = planTotalRuns;
        const executionDay = firstRepaymentDate.getUTCDate();
        const loanLabel = effectiveLiabilityAccountName;
        const primaryPlanRole = (isFinancedPurchaseForRecord && !isHomeLoanTypeValue) || !autoDebit ? "bill" : "auto_debit";
        const primaryPlanCashAccount = primaryPlanRole === "auto_debit" ? repaymentCashAccount : null;
        const title = isFinancedPurchaseForRecord && primaryPlanRole === "bill" ? `${INSTALLMENT_BILL_TITLE_PREFIX}${loanLabel}` : `${REPAYMENT_TITLE_PREFIX}${loanLabel}`;
        const plan = await tx.regularInvestPlan.create({
          data: {
            accountId: liabilityAccount.id,
            accountName: effectiveLiabilityAccountName,
            cashAccountId: primaryPlanCashAccount?.id ?? null,
            cashAccountName: primaryPlanCashAccount?.name ?? null,
            fundCode: "loan_repayment",
            fundName: title,
            fundProductType: null,
            amount: repaymentPlanAmount,
            intervalUnit: IntervalUnit.month,
            intervalValue: repaymentIntervalMonths,
            executionDay,
            startDate: firstRepaymentDate,
            nextRunDate: calcInitialScheduledRunDate(firstRepaymentDate, IntervalUnit.month, repaymentIntervalMonths, executionDay, false),
            endDate: null,
            totalRuns,
            executedRuns: isOpening ? openingPlanExecutedRuns : 0,
            status: RegularInvestStatus.active,
            feeRate: 0,
            confirmDays: 0,
            arrivalDays: 0,
            memo: encodeScheduledTaskMemo({
              type: "loan_repayment",
              title,
              fromAccountId: primaryPlanCashAccount?.id ?? null,
              toAccountId: liabilityAccount.id,
              annualRate: annualRate ?? null,
              mortgageLprDiscount: mortgageLprDiscount ?? null,
              repaymentMethod,
              repaymentIntervalMonths,
              originalTotalRuns: totalRuns,
              firstBillDate: firstBillDate ? formatDateUtc(firstBillDate) : null,
              firstRepaymentDate: firstRepaymentDate ? formatDateUtc(firstRepaymentDate) : null,
              loanPlanRole: primaryPlanRole,
              autoDebit: primaryPlanRole === "auto_debit",
            }),
            skipPendingPreceding: false,
            householdId,
          },
        });
        // 期初建账不提交历次利率，别把复用账户上已有的利率调整记录清掉。
        if (!isOpening || historicalLoanRateAdjustments.length > 0) {
          await replaceLoanRateAdjustmentsForAccount(tx, {
            householdId,
            accountId: liabilityAccount.id,
            regularInvestPlanId: plan.id,
            adjustments: historicalLoanRateAdjustments,
          });
        }
        createdRepaymentPlanId = plan.id;
        await tx.txRecord.update({
          where: { id: createdBorrow.id },
          data: { regularInvestPlanId: plan.id },
        });

        if (isFinancedPurchaseForRecord && primaryPlanRole === "bill" && autoDebit && repaymentCashAccount && autoDebitFirstDate) {
          const debitExecutionDay = autoDebitFirstDate.getUTCDate();
          const debitTitle = `${AUTO_DEBIT_TITLE_PREFIX}${loanLabel}`;
          await tx.regularInvestPlan.create({
            data: {
              accountId: liabilityAccount.id,
              accountName: effectiveLiabilityAccountName,
              cashAccountId: repaymentCashAccount.id,
              cashAccountName: repaymentCashAccount.name,
              fundCode: "loan_repayment",
              fundName: debitTitle,
              fundProductType: null,
              amount: repaymentPlanAmount,
              intervalUnit: IntervalUnit.month,
              intervalValue: repaymentIntervalMonths,
              executionDay: debitExecutionDay,
              startDate: autoDebitFirstDate,
              nextRunDate: calcInitialScheduledRunDate(autoDebitFirstDate, IntervalUnit.month, repaymentIntervalMonths, debitExecutionDay, false),
              endDate: null,
              totalRuns,
              status: RegularInvestStatus.active,
              feeRate: 0,
              confirmDays: 0,
              arrivalDays: 0,
              memo: encodeScheduledTaskMemo({
                type: "loan_repayment",
                title: debitTitle,
                fromAccountId: repaymentCashAccount.id,
                toAccountId: liabilityAccount.id,
                annualRate: annualRate ?? null,
                mortgageLprDiscount: mortgageLprDiscount ?? null,
                repaymentMethod,
                repaymentIntervalMonths,
                originalTotalRuns: totalRuns,
                firstBillDate: null,
                firstRepaymentDate: formatDateUtc(autoDebitFirstDate),
                loanPlanRole: "auto_debit",
                autoDebit: true,
              }),
              skipPendingPreceding: false,
              householdId,
            },
          });
        }
      }

      if (mode === "prepay_out") {
        recalculateAfterSave = {
          accountId: liabilityAccount.id,
          startDate: formatDateUtc(date),
        };
      }

      // 还款/提前还款落库后，若贷款就此结清，同步解除抵押资产状态
      if (mode === "repay_out" || mode === "prepay_out") {
        await releaseMortgagedAssetsForSettledLoanAccounts(tx, { householdId, liabilityAccountIds: [liabilityAccount.id] });
      }
    });

    await Promise.all([
      ...Array.from(new Set([resolvedLiabilityAccountId, cashAccountId, repaymentCashAccountId, fixedAssetAccountId, ...affectedAccountIds].filter(Boolean)))
        .map((id) => recalcAndSaveAccountBalance(id).catch(() => {})),
    ]);
    await invalidateCreditCardCycleCacheForAccountIds([
      resolvedLiabilityAccountId,
      cashAccountId,
      repaymentCashAccountId,
      fixedAssetAccountId,
      ...affectedAccountIds,
    ]).catch(() => {});
    let historicalGenerationWarning: string | null = null;
    if (createdRepaymentPlanId && createHistoricalRepaymentRecords && !isFinancedPurchase && !isOpening) {
      const createdPlan = await prisma.regularInvestPlan.findFirst({
        where: { id: createdRepaymentPlanId, householdId },
      });
      if (createdPlan) {
        try {
          await executeNonFundScheduledTaskPlan({
            householdId,
            plan: createdPlan,
            task: decodeScheduledTaskMemo(createdPlan.memo),
            initialLoanPrincipal: principalAbs,
          });
        } catch (error) {
          historicalGenerationWarning = error instanceof Error ? error.message : "历史还款记录补生成失败";
        }
      }
    }
    revalidateAfterTxChange();
    if (historicalGenerationWarning) {
      return {
        ok: true as const,
        warning: `借款和还款计划已保存，但历史还款记录没有补生成：${historicalGenerationWarning}`,
        recalculateAfterSave,
      };
    }
    return { ok: true as const, recalculateAfterSave };
  } catch (error) {
    return { ok: false as const, error: error instanceof Error ? error.message : "借还款失败" };
  }
}
