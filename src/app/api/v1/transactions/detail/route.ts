/**
 * API: /api/v1/transactions/detail
 *
 * CRUD API for transaction details.
 *
 * GET    ?accountId=&page=&pageSize=  List transactions (existing)
 * POST   JSON body                    Create a transaction
 * PUT    JSON body { id, ... }        Update a transaction
 * DELETE ?id=xxx or POST { id }       Delete a transaction and its linked business record when one exists
 *
 * Precious metal transactions:
 * - Accept metalTypeId, metalUnitId, metalQuantity, metalUnitPrice, metalFee.
 * - The server validates the metal type and unit against the current household or
 *   system dictionaries and writes back metalTypeName / metalUnitName.
 * - Precious metal records do not use fundCode / fundUnits / fundNav as source fields.
 *
 * Insurance purchase:
 * - When creating a new policy with insuranceProductMasterId, policyNo may be provided
 *   and is written to the policy-level InsuranceProduct.policyNo.
 * - policyNo belongs to the policy, not to the reusable insurance product master data.
 *
 * Wealth transactions:
 * - When fundProductType/productType is wealth, TxRecord only stores the cash flow.
 * - Wealth business fields are written to WealthTransaction and linked to the cash flow
 *   through EntryBusinessLink.
 * - PUT may additionally accept businessTransactionId to explicitly update the linked
 *   WealthTransaction.id.
 * - Cash flow categories store action categories from the investment category tree,
 *   e.g. wealth buy, wealth redeem.
 * - When the same product under the same wealth account already has a units record,
 *   further buys must provide fundUnits.
 *
 * Amount and currency:
 * - amount is the transaction amount in its original currency; currency returns the
 *   original currency of that cash flow.
 * - Cross-account totals / sidebar conversion must use account balance and exchange-rate
 *   semantics; do not convert detail amounts 1:1.
 *
 * Accepted entity IDs: id/entryId is TxRecord.id; businessTransactionId is WealthTransaction.id.
 * DELETE id is TxRecord.id. If that cash flow is linked to an independent
 * business transaction, the linked business transaction and EntryBusinessLink
 * are soft-deleted through the shared entry-delete service.
 *
 * Authentication (mixed):
 * - cookie session (browser users)
 * - X-Api-Key header (Android client, password verified)
 */
import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { AccountKind, FundCashFlowKind, TransactionType, FundProductType, FundSubtype, IntervalUnit, Prisma, RegularInvestStatus } from "@prisma/client";
import { getApiHouseholdScope } from "@/lib/server/api-auth";
import { recalcFundPositions } from "@/lib/fund/recalcPosition";
import { recalcPreciousMetalPositions } from "@/lib/metal/recalcPosition";
import { calculateWealthCashDividendProfit, recalcWealthPositions } from "@/lib/wealth-position";
import { loadAccountDisplayBalances } from "@/lib/server/account-display-balances";
import { normalizeFundUnitsDecimals, resolveQuantityDecimals, roundFundUnits } from "@/lib/fund/unit-precision";
import {
  applyEntryChangesToAccountBalances,
  balanceEntrySnapshotChanged,
  BALANCE_ENTRY_SELECT,
  recalcAndSaveAccountBalance,
  type EntryBalanceChange,
} from "@/lib/server/account-balance";
import { mobileEntryFields } from "@/lib/server/mobile-transaction-rows";
import { readCashEditBalances } from "@/lib/server/scoped-account-balances";
import { createPlainLedgerEntry } from "@/lib/server/ledger-entry-create";
import { fundArrivalDate as computeFundArrivalDate, resolveFundDates } from "@/lib/fund/confirmDays";
import { getFundFeeRateByDate } from "@/lib/fund/feeRate";
import { toNumber, startOfDayUtc, formatDateUtc, parseDateTimeInputToUtc, preserveTimeOfDayUtc, resolvePostedAtUtc } from "@/lib/date-utils";
import { logger } from "@/lib/logger";
import { isCashLedgerAccount, isAdvanceFundingAccount, isDepositAccount, isIncomeExpensePostingAllowed, isInsuranceAccount, isPureInvestmentAccount, supportsMultiCurrencyHierarchy } from "@/lib/account-kind-utils";
import { ALL_CASH_DETAIL_SCOPE_ID, cashLedgerAccountIdsOf, isAllCashDetailScope } from "@/lib/all-cash-entries";
import { getOrCreateInsuranceAccount } from "@/lib/insurance/autoAccount";
import {
  isInsuranceActionAllowedForProduct,
  normalizeInsuranceAction,
} from "@/lib/insurance/transaction";
import { applyInsuranceTerminalPolicyStatus } from "@/lib/server/insurance-policy-status";
import { resolveOrCreateDepositAccount } from "@/lib/server/deposit-account";
import { resolveOrCreateDepositProduct } from "@/lib/server/deposit-product";
import { resolveOrCreateWealthProduct } from "@/lib/server/wealth-product";
import { assertWealthRedeemWithinRules } from "@/lib/server/wealth-redeem-guard";
import { depositLotBelongsToAccount } from "@/lib/server/deposit-lot-options";
import { resolveOrCreateWealthAccount } from "@/lib/server/wealth-account";
import { createBondEntry, editBondEntry, bondEntryInputFromFormData } from "@/lib/server/bond-transactions";
import { resolveOrCreateAdvanceAccount } from "@/lib/server/advance-account";
import { CREDIT_BILL_IMPACT_SELECT, invalidateCreditCardCycleCacheForAccountIds } from "@/lib/server/credit-card-cycle-cache";
import { materializeDueInstallmentPayments } from "@/lib/server/credit-card-installment";
import { prepareEntryUndo, saveCreatedEntryUndo, saveEntryUndo } from "@/lib/server/entry-undo";
import {
  plainEntryClearedFields,
  plainEntryStatementMonth,
  transferEntryStatementMonth,
  transferSourceFor,
  validateTransferAccounts,
} from "@/lib/server/entry-mutation-rules";
import { buildDetailExportRowsForScope } from "@/lib/server/detail-export-rows";
import { getServerT } from "@/lib/server/i18n";
import { encodeScheduledTaskMemo } from "@/lib/scheduled-task";
import { revalidateAfterInvestChange, revalidateAfterTxChange } from "@/lib/server/revalidate";
import { touchAccountUsage } from "@/lib/server/account-usage";
import { executeNonFundScheduledTaskPlan } from "@/lib/server/scheduled-task-executor";
import { attachEntryTags, replaceEntryTags } from "@/lib/server/entry-tags";
import { resolveMultiCurrencyPostingAccount, resolveTransferArrivalAccount } from "@/lib/server/account-hierarchy";
import { softDeleteEntriesByIds } from "@/lib/server/entry-delete";
import { calculateConfirmedBuyUnits } from "@/lib/fund/refund-link";
import {
  createFundTransactionWithCashFlows,
  detachFundTransactionCashFlow,
  findFundTransactionForEntryId,
  getFundCashFlowDate,
  syncFundTransactionsFromTxRecords,
  upsertFundTransactionRefundCashFlow,
  type FundCashFlowInput,
} from "@/lib/fund/transactions";
import { regularInvestRefundNote } from "@/lib/fund/regular-invest-display";
import { normalizeFundDisplayName, resolveFundName } from "@/lib/fund/fundProfile";
import { normalizeCurrency } from "@/lib/currency";
import { resolveAdvanceTransfer } from "@/lib/advance-transfer";
import {
  ENTRY_ORIGIN_MANUAL,
  isCreditCardRepaymentTransfer,
  isFundBuyRefundCashLeg,
  TRANSACTION_SOURCE_REGULAR_INVEST_REFUND,
} from "@/lib/transaction-semantics";
import { ensureSettlementTransferCategory, resolveCategorySnapshot, resolveCreditCardRepaymentCategory } from "@/lib/default-categories";
import { getInvestmentCategoryName } from "@/lib/investment-category";
import { buildWealthCashFlowNote } from "@/lib/wealth-cash-note";
import { buildFundCashFlowNote, buildInvestmentSourceNote, isFundBuyLikeSubtype } from "@/lib/investment-cash-note";
import { INCOME_EXPENSE_INSTITUTION_TYPES } from "@/lib/institution-rules";
import { assertInstitutionDisplayNamesUnique } from "@/lib/server/institution-name-unique";
import { findRecentManualTransactionDuplicate } from "@/lib/server/transaction-dedupe";
import {
  buildEntryBusinessLinkSummary,
  entryBusinessLinkSummaryInclude,
  upsertEntryBusinessCashFlowLink,
  upsertLegacyCombinedEntryBusinessLinks,
  type EntryBusinessType,
} from "@/lib/server/entry-business-link";
import { syncIndependentBusinessTransactionFromTxRecord } from "@/lib/server/business-transactions";
import { upsertStatementCategoryRuleFromSavedRecord } from "@/lib/statement/category-rules";
import { upsertStatementInstitutionRuleFromUserEdit } from "@/lib/statement/recognition-rules";
import { DETAIL_ALL_CHUNK_SIZE, DETAIL_ALL_PAGE_SIZE } from "@/lib/detail-pagination-preference";
import { stripRepoNotePrefix } from "@/lib/repo";
import {
  locateDetailPage,
  queryDetailDateBounds,
  queryDetailFacets,
  queryDetailOpeningBalanceBefore,
  queryDetailPage,
} from "@/lib/server/detail-page-query";
import { normalizeDetailFilters, parseDetailDateRange, parseDetailSort } from "@/lib/server/detail-query-filters";
import { isDepositRedemptionDateAllowed, loadLatestDepositInterestDate } from "@/lib/server/deposit-lot-balance";
import { ensureDepositPlansForLot, runDueDepositPlansForLot } from "@/lib/server/deposit-plan-tasks";

export const runtime = "nodejs";

class DetailValidationError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 400,
  ) {
    super(message);
    this.name = "DetailValidationError";
  }
}

type TransferEntryKind = "transfer" | "liability";

function parseTransferEntryKind(value: unknown): TransferEntryKind | null {
  const text = String(value ?? "").trim();
  return text === "transfer" || text === "liability" ? text : null;
}

async function assertDepositRedemptionDateAllowed(params: {
  tx: any;
  householdId: string;
  lotId: string;
  depositAccountId: string;
  redemptionDate: Date;
}) {
  const lot = await params.tx.txRecord.findFirst({
    where: {
      id: params.lotId,
      householdId: params.householdId,
      deletedAt: null,
      type: TransactionType.investment,
      fundProductType: "deposit",
      fundSubtype: FundSubtype.buy,
      toAccountId: params.depositAccountId,
    },
    select: { id: true },
  });
  if (!lot) {
    throw new DetailValidationError("DEPOSIT_LOT_NOT_FOUND", "Deposit lot does not belong to the selected account");
  }
  const latestInterestDate = await loadLatestDepositInterestDate({
    householdId: params.householdId,
    lotId: params.lotId,
    client: params.tx,
  });
  if (!isDepositRedemptionDateAllowed(params.redemptionDate, latestInterestDate)) {
    throw new DetailValidationError(
      "DEPOSIT_REDEEM_BEFORE_INTEREST",
      "Redemption date cannot be earlier than the latest generated interest date",
    );
  }
}

function isSettlementLiabilityAccountForDetail(account?: { kind?: string | null; counterpartyId?: string | null } | null) {
  return account?.kind === AccountKind.settlement || (account?.kind === AccountKind.loan && !!account.counterpartyId);
}

function accountDisplayName(
  account: { name?: string | null } | null | undefined,
  fallback?: string | null,
) {
  return account?.name?.trim() || fallback?.trim() || "";
}

const TX_EDIT_TRANSACTION_OPTIONS = {
  maxWait: 15_000,
  timeout: 20_000,
} as const;
type InstitutionNameTx = Pick<
  Prisma.TransactionClient,
  | "account"
  | "counterparty"
  | "institution"
  | "insuranceProduct"
  | "insuranceProductMaster"
  | "txRecord"
  | "wealthProduct"
>;

/* ────────────────── HELPERS ────────────────── */

function parseMoney(val: unknown): number {
  if (typeof val === "number") return val;
  if (typeof val === "string") {
    const n = parseFloat(val);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

function positiveNumber(value: unknown) {
  const n = toNumber(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** 转账入账币种/金额解析失败 → 统一的 400 校验错误（错误码与账户层级链路一致）。 */
function transferArrivalError(
  resolved: Extract<Awaited<ReturnType<typeof resolveTransferArrivalAccount>>, { ok: false }>,
) {
  const code = resolved.code === "ACCOUNT_CROSS_CURRENCY_NOT_ALLOWED"
    ? "TRANSFER_CURRENCY_NOT_ALLOWED"
    : resolved.code;
  return new DetailValidationError(code, resolved.error);
}

async function resolveRecordFundFeeRate(record: {
  fundCode?: string | null;
  fundProductType?: string | null;
  fundSubtype?: FundSubtype | null;
  accountId: string;
  toAccountId?: string | null;
  date: Date;
  fundConfirmDate?: Date | null;
}) {
  const fundCode = String(record.fundCode ?? "").trim();
  if (!fundCode || record.fundProductType === "metal" || record.fundProductType === "wealth" || record.fundProductType === "advisor") return null;
  const redeemLike = record.fundSubtype === FundSubtype.redeem || record.fundSubtype === FundSubtype.switch_out;
  const fundAccountId = redeemLike ? record.accountId : record.toAccountId;
  if (!fundAccountId) return null;
  const feeType = redeemLike ? "redeem" : "buy";
  const feeDate = record.fundConfirmDate ?? record.date;
  return getFundFeeRateByDate(fundAccountId, fundCode, feeDate, feeType).catch(() => null);
}

async function resolveFundTransactionFeeRate(row: {
  fundAccountId: string;
  fundCode?: string | null;
  fundSubtype?: FundSubtype | string | null;
  applyDate: Date;
  confirmDate?: Date | null;
}) {
  const fundCode = String(row.fundCode ?? "").trim();
  if (!fundCode || !row.fundAccountId) return null;
  const redeemLike = row.fundSubtype === FundSubtype.redeem || row.fundSubtype === FundSubtype.switch_out;
  const feeType = redeemLike ? "redeem" : "buy";
  const feeDate = row.confirmDate ?? row.applyDate;
  return getFundFeeRateByDate(row.fundAccountId, fundCode, feeDate, feeType).catch(() => null);
}

function insurancePremiumTotalCycles(paymentTermYears: unknown, premiumFrequencyMonths: number) {
  const years = positiveNumber(paymentTermYears);
  if (!years || premiumFrequencyMonths <= 0 || premiumFrequencyMonths >= 999999) return null;
  const total = Math.ceil((years * 12) / premiumFrequencyMonths);
  return total > 0 ? total : null;
}

function toDateOrNull(val: unknown): Date | null {
  if (!val) return null;
  const s = String(val).trim();
  if (!s) return null;
  const wallClock = parseDateTimeInputToUtc(s);
  if (wallClock) return wallClock;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

function toDateOnlyLocal(value: Date | null | undefined): string | null {
  return value ? formatDateUtc(value) : null;
}

function dateFromYmd(value: string | null | undefined): Date | null {
  const text = String(value ?? "").trim();
  if (!text) return null;
  return new Date(`${text.slice(0, 10)}T00:00:00.000Z`);
}

function ymdFromDate(value: Date | null | undefined): string {
  return value ? value.toISOString().slice(0, 10) : "";
}

async function upsertFundBuyRefundRecord(
  tx: any,
  params: {
    householdId: string;
    linkedRefundEntryId?: string | null;
    buyEntryId?: string | null;
    buyDate: Date;
    refundDate: Date;
    refundAmount: number;
    fundAccountId: string;
    fundAccountName: string;
    cashAccountId: string;
    cashAccountName: string;
    currency?: string | null;
    fundCode: string | null;
    fundName: string | null;
    fundProductType: string | null;
    fundConfirmDate?: Date | null;
    fundArrivalDate?: Date | null;
    regularInvestPlanId?: string | null;
    note?: string | null;
  },
) {
  const refundAmount = Math.max(0, Math.abs(Number(params.refundAmount) || 0));
  if (refundAmount <= 0 || !params.fundAccountId || !params.cashAccountId || !params.fundCode) return null;

  const directMatch = params.linkedRefundEntryId
    ? await tx.txRecord.findFirst({
        where: {
          id: params.linkedRefundEntryId,
          householdId: params.householdId,
          fundSubtype: FundSubtype.buy_failed,
          source: "regular_invest_refund",
          deletedAt: null,
        },
      })
    : null;
  const refundDateYmd = ymdFromDate(params.refundDate);
  const refundConfirmDateYmd = ymdFromDate(params.fundConfirmDate ?? null);
  const fallbackMatch = directMatch
    ? null
    : params.buyEntryId
      ? await tx.txRecord.findFirst({
          where: {
            householdId: params.householdId,
            deletedAt: null,
            type: TransactionType.investment,
            fundSubtype: FundSubtype.buy_failed,
            source: "regular_invest_refund",
            fundSourceEntryId: params.buyEntryId,
          },
          orderBy: [{ createdAt: "asc" }],
        })
      : null;
  const dateFallbackMatch = directMatch || fallbackMatch
    ? null
    : await tx.txRecord.findFirst({
        where: {
          householdId: params.householdId,
          deletedAt: null,
          type: TransactionType.investment,
          fundSubtype: FundSubtype.buy_failed,
          source: "regular_invest_refund",
          fundCode: params.fundCode,
          accountId: params.fundAccountId,
          toAccountId: params.cashAccountId,
          date: dateFromYmd(refundDateYmd) ?? params.refundDate,
          ...(refundConfirmDateYmd ? { fundConfirmDate: dateFromYmd(refundConfirmDateYmd) } : {}),
        },
        orderBy: [{ createdAt: "asc" }],
      });

  const refundRecordData = {
    date: params.refundDate,
    accountId: params.fundAccountId,
    accountName: params.fundAccountName,
    toAccountId: params.cashAccountId,
    toAccountName: params.cashAccountName,
    amount: refundAmount,
    currency: params.currency ?? "CNY",
    fundCode: null,
    fundName: null,
    fundProductType: null,
    fundSubtype: FundSubtype.buy_failed,
    source: "regular_invest_refund",
    fundUnits: null,
    fundNav: null,
    fundFee: null,
    fundConfirmDate: null,
    fundArrivalDate: null,
    fundArrivalAmount: null,
    fundSourceEntryId: params.buyEntryId ?? null,
    regularInvestPlanId: params.regularInvestPlanId ?? null,
    note: regularInvestRefundNote(
      params.fundCode,
      params.fundName,
      refundAmount,
      params.buyDate,
      params.currency ?? "CNY",
      params.note,
    ),
    deletedAt: null,
  };

  const existing = directMatch ?? fallbackMatch ?? dateFallbackMatch;
  if (existing) {
    return {
      record: await tx.txRecord.update({ where: { id: existing.id }, data: refundRecordData }),
      created: false,
      previous: existing,
    };
  }
  return {
    record: await tx.txRecord.create({
      data: {
        ...refundRecordData,
        type: TransactionType.investment,
        householdId: params.householdId,
      },
    }),
    created: true,
    previous: null,
  };
}

function normalizeFundSubtype(value: unknown): FundSubtype {
  const text = String(value ?? "buy").trim();
  return Object.values(FundSubtype).includes(text as FundSubtype) ? (text as FundSubtype) : FundSubtype.buy;
}

function isWealthCashInSubtype(subtype: FundSubtype) {
  return subtype === FundSubtype.redeem || subtype === FundSubtype.switch_out || subtype === FundSubtype.dividend_cash;
}

function parseNonNegativeMoney(value: unknown) {
  const amount = parseMoney(value);
  return Number.isFinite(amount) && amount >= 0 ? amount : 0;
}

/**
 * Foreign-currency card expense (fxPostingV2): the posted local amount may be
 * unknown until the credit-card bill arrives, so the client sends amount = 0
 * plus the original foreign currency/amount fact. Accept the zero and let the
 * user fill in the real posted amount later.
 */
function allowsZeroPostedAmountFx(body: Record<string, unknown>, type: unknown) {
  if (String(type ?? "") !== "expense") return false;
  if (!String(body.originalCurrency ?? "").trim()) return false;
  const originalAmount = parseMoney(body.originalAmount);
  return originalAmount !== 0;
}

function assertSameWealthCurrency(
  cashAcc: { name?: string | null; currency?: string | null },
  wealthAcc: { name?: string | null; currency?: string | null },
) {
  const cashCurrency = normalizeCurrency(cashAcc.currency);
  const wealthCurrency = normalizeCurrency(wealthAcc.currency);
  // 只校验「资金账户 vs 理财账户」：跨币种用人民币资金买港币理财确实不通，需要换汇。
  // 产品币种不参与：它是建主数据时落下的元数据（列为 NOT NULL DEFAULT 'CNY'），
  // 同一只基金的美元/港币份额、以及历史上按当时账户币种落下的主数据都会与当前账户不一致，
  // 拿它当闸门会让这些记录再也存不了（2026-11-27 用户报错）。
  if (cashCurrency !== wealthCurrency) {
    throw new Error(`理财资金账户与理财账户币种不一致。资金账户是 ${cashCurrency}，理财账户是 ${wealthCurrency}；请先换汇或选择同币种账户。`);
  }
}

async function assertWealthUnitsWhenRequiredInTx(
  tx: any,
  params: {
    householdId: string;
    accountId: string;
    wealthProductId?: string | null;
    productName?: string | null;
    units: number | null;
  },
) {
  if (params.units != null && params.units > 0) return;
  const productName = params.productName?.trim();
  const productClauses = [
    params.wealthProductId ? { wealthProductId: params.wealthProductId } : null,
    productName ? { productName } : null,
  ].filter((clause): clause is { wealthProductId: string } | { productName: string } => !!clause);
  if (productClauses.length === 0) return;

  const existingUnitRecord = await tx.wealthTransaction.findFirst({
    where: {
      householdId: params.householdId,
      accountId: params.accountId,
      deletedAt: null,
      units: { not: null },
      OR: productClauses,
    },
    select: { id: true },
  });
  if (existingUnitRecord) {
    throw new Error("该理财产品已有份额记录，继续买入时必须填写份额");
  }
}

/**
 * 报表明细编辑（ReportTransactionEditHost）会把弹窗 FormData 整体 JSON 化后 PUT 过来，
 * 这里还原成 FormData，交给债券的唯一解析真源 bondEntryInputFromFormData。
 */
function formDataFromJsonBody(body: Record<string, unknown>): FormData {
  const formData = new FormData();
  for (const [key, value] of Object.entries(body)) {
    if (value == null) continue;
    formData.set(key, typeof value === "string" ? value : JSON.stringify(value));
  }
  return formData;
}

async function createSplitWealthTransactionFromBody(body: Record<string, unknown>, householdId: string, tagIds: string[]) {
  const date = toDateOrNull(body.date) ?? new Date();
  const subtype = normalizeFundSubtype(body.fundSubtype ?? body.subtype);
  const isWriteOff = subtype === FundSubtype.write_off;
  const isCashIn = isWealthCashInSubtype(subtype);
  const isDividend = subtype === FundSubtype.dividend_cash;
  const isDividendReinvest = subtype === FundSubtype.dividend_reinvest;
  if (isDividendReinvest && String(body.fundProductType ?? body.productType ?? "").trim() === "advisor") {
    throw new Error("投顾组合不支持分红再投");
  }
  const wealthSourceValue = String(body.source ?? "").trim() || "manual";
  const isOpeningEntry = wealthSourceValue === "opening";
  const amountAbs = Math.abs(parseMoney(body.amount));
  if (!amountAbs) throw new Error("金额不正确");

  const requestedWealthAccountId = String(body.accountId ?? body.toAccountId ?? "").trim();
  const cashAccountId = String(body.cashAccountId ?? "").trim();
  // 只服务理财与投顾组合：债券在 POST 分发处已早退到 createBondEntry，不会走到这里。
  const entryFundProductType = String(body.fundProductType ?? body.productType ?? "").trim();
  const productNameInput = String(body.fundName ?? "").trim();
  const wealthProductIdInput = String(body.wealthProductId ?? "").trim();
  const note = String(body.note ?? body.memo ?? "").trim();
  // 分红再投（含现金管理类收益结转）：按除权日净值折份额，净值缺省 1（即 1:1），不产生新本金与现金流水。
  const units = isWriteOff
    ? null
    : isDividendReinvest
      ? (positiveNumber(body.fundUnits) ?? Number((amountAbs / (positiveNumber(body.fundNav) ?? 1)).toFixed(6)))
      : positiveNumber(body.fundUnits);
  const nav = isWriteOff ? null : isDividendReinvest ? (positiveNumber(body.fundNav) ?? 1) : positiveNumber(body.fundNav);
  const annualRate = positiveNumber(body.depositAnnualRate);
  const feeRaw = parseNonNegativeMoney(body.fundFee);
  const fee = isWriteOff || isDividendReinvest ? null : Object.prototype.hasOwnProperty.call(body, "fundFee") ? feeRaw : null;
  const interestRaw = parseMoney(body.depositInterest);
  const interest = isWriteOff
    ? null
    : isDividendReinvest
      ? amountAbs
      : Object.prototype.hasOwnProperty.call(body, "depositInterest")
        ? interestRaw
        : isDividend
          ? amountAbs
          : null;
  const arrivalDate = toDateOrNull(body.fundArrivalDate) ?? (isCashIn ? date : null);
  const arrivalAmountRaw = parseNonNegativeMoney(body.fundArrivalAmount);
  const principalAmount = isCashIn && !isDividend && units && nav ? Number((units * nav).toFixed(2)) : amountAbs;
  const grossAmount = isDividendReinvest ? 0 : isCashIn && !isDividend ? principalAmount : amountAbs;
  const arrivalAmount = isWriteOff || isDividendReinvest
    ? null
    : isDividend
      ? (arrivalAmountRaw > 0 ? Math.abs(arrivalAmountRaw) : amountAbs)
      : isCashIn
        ? (arrivalAmountRaw > 0 ? Math.abs(arrivalAmountRaw) : Number(Math.max(0, principalAmount + (interest ?? 0) - Math.max(0, fee ?? 0)).toFixed(2)))
        : null;
  const reinvestedProfit = isDividendReinvest ? Number(((units ?? amountAbs) * (nav ?? 1)).toFixed(2)) : 0;

  const touchedAccountIds = new Set<string>();
  const result = await prisma.$transaction(async (tx) => {
    // 核销 / 期初建账无现金流动：不需要资金账户，理财账户必须显式给出。
    const cashAcc = isWriteOff || isOpeningEntry || isDividendReinvest
      ? null
      : await tx.account.findUnique({
          where: { id: cashAccountId },
          select: { id: true, name: true, currency: true },
        });
    if (!cashAcc && !isWriteOff && !isOpeningEntry && !isDividendReinvest) throw new Error(isCashIn ? "请选择到账账户" : "请选择资金来源账户");

    const wealthAcc = isWriteOff || isCashIn || isOpeningEntry || isDividendReinvest
      ? await tx.account.findUnique({
          where: { id: requestedWealthAccountId },
          select: { id: true, name: true, institutionId: true, currency: true },
        })
      : await resolveOrCreateWealthAccount(tx, {
          householdId,
          cashAccountId: cashAcc!.id,
          requestedAccountId: requestedWealthAccountId || null,
          accountProductType: entryFundProductType === "advisor" ? "advisor" : "wealth",
        });
    if (!wealthAcc) throw new Error("请选择理财账户");

    const wealthProduct = await resolveOrCreateWealthProduct(tx, {
      householdId,
      institutionId: wealthAcc.institutionId,
      productType: entryFundProductType === "advisor" ? "advisor" : "wealth",
      // 产品币种跟随「买入账户」＝资金来源账户：这才是这笔买入实际结算的币种。
      // 理财账户币种只作兜底（两者本就要求一致，见 assertSameWealthCurrency）。
      currency: cashAcc?.currency,
      fallbackCurrency: wealthAcc.currency,
      productId: wealthProductIdInput,
      name: productNameInput,
      annualRate,
    });
    if (!wealthProduct) throw new Error("请选择或新增理财产品");
    if (cashAcc) assertSameWealthCurrency(cashAcc, wealthAcc);
    if (isCashIn && !isDividend) {
      await assertWealthRedeemWithinRules({
        householdId,
        accountId: wealthAcc.id,
        wealthProductId: wealthProduct.id,
        tradeDate: date,
        units,
      });
    }
    if (!isCashIn && !isDividend && !isWriteOff && !isOpeningEntry && !isDividendReinvest) {
      await assertWealthUnitsWhenRequiredInTx(tx, {
        householdId,
        accountId: wealthAcc.id,
        wealthProductId: wealthProduct.id,
        productName: wealthProduct.name,
        units,
      });
    }

    const investmentCategoryName = getInvestmentCategoryName({
      fundProductType: entryFundProductType === "advisor" ? "advisor" : "wealth",
      fundSubtype: subtype,
    });
    const investmentCategory = investmentCategoryName
      ? await resolveCategorySnapshot(tx, householdId, { categoryName: investmentCategoryName, type: "investment" })
      : null;
    // 核销 / 期初建账：单边记录（无对向账户），理财账户余额直接增加/扣减。
    const signedCashAmount = isOpeningEntry || isDividendReinvest
      ? amountAbs
      : isWriteOff ? -amountAbs : isCashIn ? Math.abs(arrivalAmount ?? amountAbs) : -amountAbs;
    const cashNote = buildWealthCashFlowNote({
      action: subtype,
      productName: wealthProduct.name,
      units,
      userNote: note,
      productType: entryFundProductType === "advisor" ? "advisor" : "wealth",
    });
    const cashEntry = await tx.txRecord.create({
      data: {
        householdId,
        date: isCashIn ? (arrivalDate ?? date) : date,
        type: TransactionType.investment,
        accountId: isOpeningEntry || isCashIn || isWriteOff || isDividendReinvest ? wealthAcc.id : cashAcc!.id,
        accountName: isOpeningEntry || isCashIn || isWriteOff || isDividendReinvest ? wealthAcc.name : cashAcc!.name,
        toAccountId: isOpeningEntry || isDividendReinvest ? null : isCashIn ? cashAcc!.id : isWriteOff ? null : wealthAcc.id,
        toAccountName: isOpeningEntry || isDividendReinvest ? null : isCashIn ? cashAcc!.name : isWriteOff ? null : wealthAcc.name,
        amount: signedCashAmount,
        categoryId: investmentCategory?.id ?? null,
        categoryName: investmentCategory?.name ?? investmentCategoryName ?? null,
        currency: cashAcc?.currency ?? wealthAcc.currency ?? "CNY",
        source: wealthSourceValue,
        note: cashNote,
        ...(isDividendReinvest
          ? {
              fundProductType: FundProductType.wealth,
              fundSubtype: FundSubtype.dividend_reinvest,
              fundUnits: units,
              fundNav: nav,
              wealthProductId: wealthProduct.id,
              realizedProfit: reinvestedProfit,
            }
          : {}),
      },
    });

    const wealthTransaction = await tx.wealthTransaction.create({
      data: {
        householdId,
        accountId: wealthAcc.id,
        cashAccountId: cashAcc?.id ?? null,
        cashEntryId: cashEntry.id,
        wealthProductId: wealthProduct.id,
        productName: wealthProduct.name,
        action: subtype,
        source: wealthSourceValue,
        tradeDate: date,
        confirmDate: date,
        arrivalDate,
        grossAmount,
        arrivalAmount,
        units,
        nav,
        interest,
        fee,
        annualRate,
        realizedProfit: isWriteOff
          ? -amountAbs
          : isDividendReinvest
            ? reinvestedProfit
            : subtype === FundSubtype.dividend_cash
              ? calculateWealthCashDividendProfit({ arrivalAmount, grossAmount })
              : isCashIn
                ? (interest ?? 0) - Math.max(0, fee ?? 0)
                : null,
        note: note || null,
      },
    });

    await attachEntryTags({ tx, entryId: cashEntry.id, householdId, tagIds });
    await upsertEntryBusinessCashFlowLink(tx, {
      householdId,
      cashEntryId: cashEntry.id,
      businessEntryId: null,
      wealthTransactionId: wealthTransaction.id,
      businessType: "wealth",
      cashFlowDirection: isOpeningEntry || isDividendReinvest ? "none" : signedCashAmount < 0 ? "outflow" : signedCashAmount > 0 ? "inflow" : "none",
      source: isOpeningEntry ? "opening" : "manual",
      note: "Linked cash flow to wealth transaction",
      metadata: { splitRecord: true, independentBusinessTransaction: true },
    });

    if (cashAcc) touchedAccountIds.add(cashAcc.id);
    touchedAccountIds.add(wealthAcc.id);
    return { cashEntryId: cashEntry.id, wealthTransactionId: wealthTransaction.id };
  });

  for (const id of touchedAccountIds) {
    await recalcWealthPositions(id).catch(logger.catchLog("理财持仓收益重算失败", "route.ts"));
  }
  await applyEntryChangesToAccountBalances([{ entryId: result.cashEntryId }]).catch(
    logger.catchLog("操作失败", "route.ts"),
  );
  await invalidateCreditCardCycleCacheForAccountIds(touchedAccountIds).catch(logger.catchLog("信用卡账单缓存失效失败", "route.ts"));
  // 债券计划行由 createBondEntry / editBondEntry 按存单刷新（ensureBondPlansForLot），
  // 理财路径不再代管债券计划行。
  revalidateAfterInvestChange();
  return result;
}

async function editSplitWealthTransactionFromBody(body: Record<string, unknown>, householdId: string, tagIds: string[]) {
  const entryId = String(body.id ?? body.entryId ?? "").trim();
  const businessTransactionId = String(body.businessTransactionId ?? "").trim();
  if (!entryId && !businessTransactionId) throw new Error("缺少 id");
  const date = toDateOrNull(body.date) ?? new Date();
  const subtype = normalizeFundSubtype(body.fundSubtype ?? body.subtype);
  const isWriteOff = subtype === FundSubtype.write_off;
  const isCashIn = isWealthCashInSubtype(subtype);
  const isDividend = subtype === FundSubtype.dividend_cash;
  const isDividendReinvest = subtype === FundSubtype.dividend_reinvest;
  const wealthEditSourceValue = String(body.source ?? "").trim();
  const amountAbs = Math.abs(parseMoney(body.amount));
  if (!amountAbs) throw new Error("金额不正确");

  const requestedWealthAccountId = String(body.toAccountId ?? body.accountId ?? "").trim();
  const cashAccountIdInput = String(body.cashAccountId ?? "").trim();
  // 只服务理财与投顾组合：债券在 PUT 分发处已早退到 editBondEntry，不会走到这里。
  const editFundProductType = String(body.fundProductType ?? body.productType ?? "").trim();
  const productNameInput = String(body.fundName ?? "").trim();
  const wealthProductIdInput = String(body.wealthProductId ?? "").trim();
  const note = String(body.note ?? body.memo ?? "").trim();
  // 分红再投（含现金管理类收益结转）：按除权日净值折份额，净值缺省 1（即 1:1），不产生新本金与现金流水。
  const units = isWriteOff
    ? null
    : isDividendReinvest
      ? (positiveNumber(body.fundUnits) ?? Number((amountAbs / (positiveNumber(body.fundNav) ?? 1)).toFixed(6)))
      : positiveNumber(body.fundUnits);
  const nav = isWriteOff ? null : isDividendReinvest ? (positiveNumber(body.fundNav) ?? 1) : positiveNumber(body.fundNav);
  const annualRate = positiveNumber(body.depositAnnualRate);
  const feeRaw = parseNonNegativeMoney(body.fundFee);
  const fee = isWriteOff || isDividendReinvest ? null : Object.prototype.hasOwnProperty.call(body, "fundFee") ? feeRaw : null;
  const interestRaw = parseMoney(body.depositInterest);
  const interest = isWriteOff
    ? null
    : isDividendReinvest
      ? amountAbs
      : Object.prototype.hasOwnProperty.call(body, "depositInterest")
        ? interestRaw
        : isDividend
          ? amountAbs
          : null;
  const arrivalDate = toDateOrNull(body.fundArrivalDate) ?? (isCashIn ? date : null);
  const arrivalAmountRaw = parseNonNegativeMoney(body.fundArrivalAmount);
  const principalAmount = isCashIn && !isDividend && units && nav ? Number((units * nav).toFixed(2)) : amountAbs;
  const grossAmount = isDividendReinvest ? 0 : isCashIn && !isDividend ? principalAmount : amountAbs;
  const arrivalAmount = isWriteOff || isDividendReinvest
    ? null
    : isDividend
      ? (arrivalAmountRaw > 0 ? Math.abs(arrivalAmountRaw) : amountAbs)
      : isCashIn
        ? (arrivalAmountRaw > 0 ? Math.abs(arrivalAmountRaw) : Number(Math.max(0, principalAmount + (interest ?? 0) - Math.max(0, fee ?? 0)).toFixed(2)))
        : null;
  const reinvestedProfit = isDividendReinvest ? Number(((units ?? amountAbs) * (nav ?? 1)).toFixed(2)) : 0;

  const touchedAccountIds = new Set<string>();
  let previousCashEntry: EntryBalanceChange["previous"] = null;
  const result = await prisma.$transaction(async (tx) => {
    const link = await tx.entryBusinessLink.findFirst({
      where: {
        householdId,
        businessType: "wealth",
        deletedAt: null,
        OR: [
          ...(entryId ? [{ cashEntryId: entryId }] : []),
          ...(businessTransactionId ? [{ wealthTransactionId: businessTransactionId }] : []),
          ...(entryId ? [{ wealthTransactionId: entryId }, { businessEntryId: entryId }] : []),
        ],
      },
      orderBy: { updatedAt: "desc" },
    });
    let wealthRow = businessTransactionId
      ? await tx.wealthTransaction.findFirst({ where: { id: businessTransactionId, householdId } })
      : null;
    if (!wealthRow) {
      wealthRow = link?.wealthTransactionId
        ? await tx.wealthTransaction.findUnique({ where: { id: link.wealthTransactionId } })
        : entryId
          ? await tx.wealthTransaction.findFirst({ where: { householdId, OR: [{ id: entryId }, { cashEntryId: entryId }] } })
          : null;
    }

    if (!wealthRow) {
      const legacy = await tx.txRecord.findFirst({
        where: { id: entryId, householdId, deletedAt: null, type: TransactionType.investment, fundProductType: "wealth" },
      });
      if (!legacy) throw new Error("理财记录不存在");
      await syncIndependentBusinessTransactionFromTxRecord(tx, { businessEntryId: legacy.id });
      wealthRow = await tx.wealthTransaction.findFirst({ where: { householdId, OR: [{ id: legacy.id }, { cashEntryId: legacy.id }] } });
    }
    if (!wealthRow) throw new Error("理财记录不存在");
    const isOpeningEntry = wealthEditSourceValue === "opening" || wealthRow.source === "opening";

    const oldCashEntry = wealthRow.cashEntryId
      ? await tx.txRecord.findUnique({
          where: { id: wealthRow.cashEntryId },
          select: BALANCE_ENTRY_SELECT,
        })
      : null;
    previousCashEntry = oldCashEntry;
    if (oldCashEntry) {
      touchedAccountIds.add(oldCashEntry.accountId);
      if (oldCashEntry.toAccountId) touchedAccountIds.add(oldCashEntry.toAccountId);
    }
    touchedAccountIds.add(wealthRow.accountId);
    if (wealthRow.cashAccountId) touchedAccountIds.add(wealthRow.cashAccountId);

    const fallbackCashAccountId = cashAccountIdInput || wealthRow.cashAccountId || (isCashIn ? oldCashEntry?.toAccountId : oldCashEntry?.accountId) || "";
    const cashAcc = isWriteOff || isOpeningEntry || isDividendReinvest
      ? null
      : await tx.account.findUnique({
          where: { id: fallbackCashAccountId },
          select: { id: true, name: true, currency: true },
        });
    if (!cashAcc && !isWriteOff && !isOpeningEntry && !isDividendReinvest) throw new Error(isCashIn ? "请选择到账账户" : "请选择资金来源账户");

    const wealthAcc = isWriteOff || isCashIn || isOpeningEntry || isDividendReinvest
      ? await tx.account.findUnique({
          where: { id: requestedWealthAccountId || wealthRow.accountId },
          select: { id: true, name: true, institutionId: true, currency: true },
        })
      : await resolveOrCreateWealthAccount(tx, {
          householdId,
          cashAccountId: cashAcc!.id,
          requestedAccountId: requestedWealthAccountId || wealthRow.accountId,
          accountProductType: editFundProductType === "advisor" ? "advisor" : "wealth",
        });
    if (!wealthAcc) throw new Error("请选择理财账户");

    const wealthProduct = await resolveOrCreateWealthProduct(tx, {
      householdId,
      institutionId: wealthAcc.institutionId,
      productType: editFundProductType === "advisor" ? "advisor" : "wealth",
      // 产品币种跟随「买入账户」＝资金来源账户：这才是这笔买入实际结算的币种。
      // 理财账户币种只作兜底（两者本就要求一致，见 assertSameWealthCurrency）。
      currency: cashAcc?.currency,
      fallbackCurrency: wealthAcc.currency,
      productId: wealthProductIdInput || wealthRow.wealthProductId,
      name: productNameInput || wealthRow.productName,
      annualRate,
    });
    if (!wealthProduct) throw new Error("请选择或新增理财产品");
    if (cashAcc) assertSameWealthCurrency(cashAcc, wealthAcc);
    if (isCashIn && !isDividend) {
      await assertWealthRedeemWithinRules({
        householdId,
        accountId: wealthAcc.id,
        wealthProductId: wealthProduct.id,
        tradeDate: date,
        units,
        excludeEntryId: wealthRow.id,
      });
    }
    if (!isCashIn && !isDividend && !isWriteOff && !isOpeningEntry && !isDividendReinvest) {
      await assertWealthUnitsWhenRequiredInTx(tx, {
        householdId,
        accountId: wealthAcc.id,
        wealthProductId: wealthProduct.id,
        productName: wealthProduct.name,
        units,
      });
    }

    const signedCashAmount = isOpeningEntry || isDividendReinvest
      ? amountAbs
      : isWriteOff ? -amountAbs : isCashIn ? Math.abs(arrivalAmount ?? amountAbs) : -amountAbs;
    const investmentCategoryName = getInvestmentCategoryName({
      fundProductType: editFundProductType === "advisor" ? "advisor" : "wealth",
      fundSubtype: subtype,
    });
    const investmentCategory = investmentCategoryName
      ? await resolveCategorySnapshot(tx, householdId, { categoryName: investmentCategoryName, type: "investment" })
      : null;
    const cashNote = buildWealthCashFlowNote({
      action: subtype,
      productName: wealthProduct.name,
      units,
      userNote: note,
      productType: editFundProductType === "advisor" ? "advisor" : "wealth",
    });
    const cashEntryData = {
      householdId,
      date: isCashIn ? (arrivalDate ?? date) : date,
      type: TransactionType.investment,
      accountId: isOpeningEntry || isCashIn || isWriteOff || isDividendReinvest ? wealthAcc.id : cashAcc!.id,
      accountName: isOpeningEntry || isCashIn || isWriteOff || isDividendReinvest ? wealthAcc.name : cashAcc!.name,
      toAccountId: isOpeningEntry || isDividendReinvest ? null : isCashIn ? cashAcc!.id : isWriteOff ? null : wealthAcc.id,
      toAccountName: isOpeningEntry || isDividendReinvest ? null : isCashIn ? cashAcc!.name : isWriteOff ? null : wealthAcc.name,
      amount: signedCashAmount,
      categoryId: investmentCategory?.id ?? null,
      categoryName: investmentCategory?.name ?? investmentCategoryName ?? null,
      currency: cashAcc?.currency ?? wealthAcc.currency ?? "CNY",
      source: isOpeningEntry ? "opening" : (wealthEditSourceValue || "manual"),
      note: cashNote,
      fundCode: null,
      fundProductType: isDividendReinvest ? FundProductType.wealth : null,
      fundSubtype: isDividendReinvest ? FundSubtype.dividend_reinvest : null,
      fundName: null,
      wealthProductId: isDividendReinvest ? wealthProduct.id : null,
      fundUnits: isDividendReinvest ? units : null,
      fundNav: isDividendReinvest ? nav : null,
      fundFee: null,
      fundConfirmDate: null,
      fundArrivalDate: null,
      fundArrivalAmount: null,
      depositAnnualRate: null,
      depositInterest: null,
      realizedProfit: isDividendReinvest ? reinvestedProfit : null,
      deletedAt: null,
    };
    const cashEntry = oldCashEntry
      ? await tx.txRecord.update({ where: { id: oldCashEntry.id }, data: cashEntryData })
      : await tx.txRecord.create({ data: cashEntryData });

    await tx.wealthTransaction.update({
      where: { id: wealthRow.id },
      data: {
        accountId: wealthAcc.id,
        cashAccountId: cashAcc?.id ?? null,
        cashEntryId: cashEntry.id,
        wealthProductId: wealthProduct.id,
        productName: wealthProduct.name,
        action: subtype,
        source: isOpeningEntry ? "opening" : (wealthEditSourceValue || "manual"),
        tradeDate: date,
        confirmDate: date,
        arrivalDate,
        grossAmount,
        arrivalAmount,
        units,
        nav,
        interest,
        fee,
        annualRate,
        realizedProfit: isWriteOff
          ? -amountAbs
          : isDividendReinvest
            ? reinvestedProfit
            : subtype === FundSubtype.dividend_cash
              ? calculateWealthCashDividendProfit({ arrivalAmount, grossAmount })
              : isCashIn
                ? (interest ?? 0) - Math.max(0, fee ?? 0)
                : null,
        note: note || null,
        deletedAt: null,
      },
    });
    await replaceEntryTags({ tx, entryId: cashEntry.id, householdId, tagIds });
    await tx.entryBusinessLink.updateMany({
      where: {
        householdId,
        businessType: "wealth",
        linkType: "legacy_combined_record",
        OR: [{ cashEntryId: cashEntry.id }, { businessEntryId: cashEntry.id }],
        deletedAt: null,
      },
      data: { deletedAt: new Date() },
    });
    await upsertEntryBusinessCashFlowLink(tx, {
      householdId,
      cashEntryId: cashEntry.id,
      businessEntryId: null,
      wealthTransactionId: wealthRow.id,
      businessType: "wealth",
      cashFlowDirection: isOpeningEntry || isDividendReinvest ? "none" : signedCashAmount < 0 ? "outflow" : signedCashAmount > 0 ? "inflow" : "none",
      source: isOpeningEntry ? "opening" : "manual",
      note: "Linked cash flow to wealth transaction",
      metadata: { splitRecord: true, independentBusinessTransaction: true },
    });

    if (cashAcc) touchedAccountIds.add(cashAcc.id);
    touchedAccountIds.add(wealthAcc.id);
    const resolvedProductId = wealthProduct.id;
    return { cashEntryId: cashEntry.id, wealthTransactionId: wealthRow.id, productId: resolvedProductId };
  }, TX_EDIT_TRANSACTION_OPTIONS);

  for (const id of touchedAccountIds) {
    await recalcWealthPositions(id).catch(logger.catchLog("理财持仓收益重算失败", "route.ts"));
  }
  await applyEntryChangesToAccountBalances([
    { entryId: result.cashEntryId, previous: previousCashEntry },
  ]).catch(logger.catchLog("操作失败", "route.ts"));
  await invalidateCreditCardCycleCacheForAccountIds(touchedAccountIds).catch(logger.catchLog("信用卡账单缓存失效失败", "route.ts"));
  // 债券计划行由 createBondEntry / editBondEntry 按存单刷新（ensureBondPlansForLot），
  // 理财路径不再代管债券计划行。
  revalidateAfterInvestChange();
  return result;
}

/**
 * 债券/逆回购存单上下文：编辑分流与条款回填都要用。
 *
 * 逆回购借出行的资金分录在债券侧还有一条存单（`bondTransaction.cashEntryId` 指向
 * 这条分录）。`bondInstrumentKind` 决定前端「编辑」是开逆回购窗还是债券窗，所以
 * 明细单条、分页列表、写入响应三处必须给同一份字段（2026-12-14 用户报障：
 * 从股票资金账户点逆回购支出，弹出的是债券窗）。
 *
 * 逆回购的回款腿也要认：它自己是一条 `action=redeem` 的存单行，直接拿它的 id
 * 回填会取不到条款、保存也找不到存单。所以回款腿解析到原存单，并把编辑目标行
 * 指回借出腿（`bondEditEntryId`），保存仍改那一张存单。普通债券的回款行保持原样。
 */
async function loadBondEntryContext(entry: {
  id: string;
  householdId?: string | null;
  fundProductType?: string | null;
}) {
  const empty = {
    bondInstrumentKind: null as string | null,
    bondTransactionId: null as string | null,
    bondEditEntryId: null as string | null,
    bondStockAccountId: null as string | null,
    bondCashAccountId: null as string | null,
    bondUserNote: null as string | null,
    bondRedeemed: false,
    bondTermDays: null as number | null,
    bondMaturityDate: null as string | null,
    bondPrincipalAmount: null as number | null,
    sourceBondTransactionId: null as string | null,
    businessTransactionId: null as string | null,
  };
  if (entry.fundProductType !== "bond" || !entry.householdId) return empty;
  const bondRow = await prisma.bondTransaction.findFirst({
    where: { householdId: entry.householdId, cashEntryId: entry.id, deletedAt: null },
    select: {
      id: true,
      accountId: true,
      cashEntryId: true,
      cashAccountId: true,
      productName: true,
      instrumentKind: true,
      action: true,
      termDays: true,
      maturityDate: true,
      sourceBondTransactionId: true,
      grossAmount: true,
    },
  });
  if (!bondRow) return empty;
  let lot = bondRow;
  // 只有逆回购回款腿借用原存单（编辑落到借出腿）；普通债券的付息/赎回/核销
  // 子行保持自身，供债券窗按 sourceBondTransactionId 预选所属存单。
  let repoRedeemRedirect = false;
  if (bondRow.action === "redeem" && bondRow.sourceBondTransactionId) {
    const sourceLot = await prisma.bondTransaction.findFirst({
      where: { id: bondRow.sourceBondTransactionId, householdId: entry.householdId, deletedAt: null },
      select: {
        id: true,
        accountId: true,
        cashEntryId: true,
        cashAccountId: true,
        productName: true,
        instrumentKind: true,
        action: true,
        termDays: true,
        maturityDate: true,
        sourceBondTransactionId: true,
        grossAmount: true,
      },
    });
    if (sourceLot && sourceLot.action === "buy" && sourceLot.instrumentKind === "repo") {
      lot = sourceLot;
      repoRedeemRedirect = true;
    }
  }
  // 逆回购存单是否已回款：已回款时编辑窗要按「已回款」回填，保存时重算回款腿。
  const redeemLookupLotId = repoRedeemRedirect ? lot.id : (bondRow.sourceBondTransactionId ?? bondRow.id);
  const bondRedeemed = bondRow.action === "redeem" || Boolean(await prisma.bondTransaction.findFirst({
    where: {
      householdId: entry.householdId,
      sourceBondTransactionId: redeemLookupLotId,
      action: "redeem",
      deletedAt: null,
    },
    select: { id: true },
  }));
  // 备注要给存单自己的（借出腿），不能拿回款行的「到期自动回款」回填：
  // 保存时它会写回存单，借出腿备注就会多出一句回款状态。
  const bondUserNote = lot.instrumentKind === "repo" && lot.cashEntryId
    ? stripRepoNotePrefix(
        (await prisma.txRecord.findUnique({ where: { id: lot.cashEntryId }, select: { note: true } }))?.note ?? "",
        lot.productName,
      )
    : null;
  return {
    bondInstrumentKind: lot.instrumentKind ?? null,
    bondTransactionId: lot.id,
    bondEditEntryId: lot.cashEntryId ?? null,
    bondStockAccountId: lot.accountId ?? null,
    bondCashAccountId: lot.cashAccountId ?? null,
    bondUserNote,
    bondRedeemed,
    bondTermDays: lot.termDays ?? null,
    bondMaturityDate: lot.maturityDate ? formatDateUtc(lot.maturityDate) : null,
    bondPrincipalAmount: lot.grossAmount == null ? null : toNumber(lot.grossAmount),
    sourceBondTransactionId: repoRedeemRedirect ? null : (bondRow.sourceBondTransactionId ?? null),
    businessTransactionId: repoRedeemRedirect ? lot.id : bondRow.id,
  };
}

async function loadApiDetailRecord(entryId: string) {
  const entry = await prisma.txRecord.findUnique({
    where: { id: entryId },
    include: {
      ...entryBusinessLinkSummaryInclude,
      EntryTag: { include: { Tag: true } },
      Attachment: { select: { id: true, name: true, mimeType: true, url: true } },
      account: { include: { Institution: { select: { name: true } } } },
      toAccount: { include: { Institution: { select: { name: true } } } },
    },
  });
  if (!entry) return null;
  // 逆回购借出行在债券侧还有一条存单：编辑时要靠存单上的 instrumentKind 判断
  // 走逆回购窗口（而不是债券窗），并回填期限/到期日。
  const bondContext = await loadBondEntryContext(entry);
  const linkedWealthTransactionId = linkedWealthTransactionIdOf(entry);
  const linkedWealthTransaction = linkedWealthTransactionId && entry.householdId
    ? await prisma.wealthTransaction.findFirst({
        where: { id: linkedWealthTransactionId, householdId: entry.householdId, deletedAt: null },
        include: {
          WealthProduct: true,
          Account: { include: { Institution: { select: { name: true } } } },
          CashAccount: { include: { Institution: { select: { name: true } } } },
        },
    })
    : null;
  const linkedStockTransaction = linkedStockTransactionOf(entry);
  const linkedExchangeFundTransaction = linkedExchangeFundTransactionOf(entry);
  return {
    id: entry.id,
    date: formatDateUtc(entry.date),
    postedAt: toDateOnlyLocal(entry.postedAt),
    entryOrigin: entry.entryOrigin ?? null,
    dayOrder: entry.dayOrder,
    amount: toNumber(entry.amount),
    // Legacy income rows have no currency: fall back to the posting account currency so
    // income on a foreign-currency account is not rendered as CNY.
    currency: entry.currency ?? entry.account?.currency ?? entry.toAccount?.currency ?? "CNY",
    type: entry.type,
    categoryId: entry.categoryId,
    categoryName: entry.categoryName,
    accountId: entry.accountId,
    accountName: accountDisplayName(entry.account, entry.accountName),
    accountKind: entry.account?.kind ?? null,
    accountLiabilityDirection: entry.account?.liabilityDirection ?? null,
    accountIsSettlementAccount: isSettlementLiabilityAccountForDetail(entry.account),
    accountInstitutionName: entry.account?.Institution?.name ?? "",
    counterpartyInstitutionId: entry.counterpartyInstitutionId ?? null,
    counterpartyInstitutionName: entry.counterpartyInstitutionName ?? null,
    originalCurrency: entry.originalCurrency ?? null,
    originalAmount: entry.originalAmount == null ? null : toNumber(entry.originalAmount),
    voucherAmount: entry.voucherAmount == null ? null : toNumber(entry.voucherAmount),
    locationId: entry.locationId ?? null,
    locationName: entry.locationName ?? null,
    toAccountId: entry.toAccountId,
    toAccountName: accountDisplayName(entry.toAccount, entry.toAccountName),
    toAccountKind: entry.toAccount?.kind ?? null,
    toAccountCurrency: entry.toAccount?.currency ?? null,
    // 转入卡侧的入账币种事实：编辑弹窗据此判「跨币种」，目标子户 meta 不在下拉
    // 里时入账金额也不会被误判同币种而只读。
    arrivalCurrency: entry.toAccount?.currency ?? null,
    toAccountLiabilityDirection: entry.toAccount?.liabilityDirection ?? null,
    toAccountIsSettlementAccount: isSettlementLiabilityAccountForDetail(entry.toAccount),
    toAccountInstitutionName: entry.toAccount?.Institution?.name ?? "",
    note: entry.note,
    fundSubtype: entry.fundSubtype,
    fundCode: entry.fundCode,
    fundName: entry.fundName,
    wealthProductId: entry.wealthProductId ?? null,
    depositProductId: entry.depositProductId ?? null,
    insuranceProductId: entry.insuranceProductId ?? null,
    fundProductType: entry.fundProductType,
    metalTypeId: entry.metalTypeId ?? null,
    metalTypeName: entry.metalTypeName ?? null,
    metalUnitId: entry.metalUnitId ?? null,
    metalUnitName: entry.metalUnitName ?? null,
    metalQuantity: entry.metalQuantity ? toNumber(entry.metalQuantity) : null,
    metalUnitPrice: entry.metalUnitPrice ? toNumber(entry.metalUnitPrice) : null,
    metalFee: entry.metalFee ? toNumber(entry.metalFee) : null,
    fundNav: entry.fundNav ? toNumber(entry.fundNav) : null,
    depositAnnualRate: entry.depositAnnualRate ? toNumber(entry.depositAnnualRate) : null,
    depositInterest: entry.depositInterest ? toNumber(entry.depositInterest) : null,
    businessNote: null,
    depositSourceEntryId: entry.depositSourceEntryId ?? null,
    fundUnits: entry.fundUnits ? toNumber(entry.fundUnits) : null,
    fundFee: entry.fundFee ? toNumber(entry.fundFee) : null,
    fundConfirmDate: entry.fundConfirmDate ? formatDateUtc(entry.fundConfirmDate) : null,
    fundArrivalDate: entry.fundArrivalDate ? formatDateUtc(entry.fundArrivalDate) : null,
    fundArrivalAmount: entry.fundArrivalAmount ? toNumber(entry.fundArrivalAmount) : null,
    source: entry.source,
    ...bondContext,
    ...buildEntryBusinessLinkSummary(entry),
    ...(linkedWealthTransaction ? linkedWealthDetailFields(entry, linkedWealthTransaction) : {}),
    ...(linkedStockTransaction ? linkedStockDetailFields(linkedStockTransaction) : {}),
    ...(linkedExchangeFundTransaction ? linkedExchangeFundDetailFields(linkedExchangeFundTransaction) : {}),
    attachments: mapEntryAttachments(entry),
    entryTags: mapEntryTags(entry),
  };
}

function isFundCashReceiptSubtype(subtype: FundSubtype | string | null | undefined) {
  return subtype === FundSubtype.redeem || subtype === FundSubtype.switch_out || subtype === FundSubtype.dividend_cash;
}

function signedFundTransactionAmount(row: {
  fundSubtype: FundSubtype | string;
  grossAmount: unknown;
  arrivalAmount?: unknown;
}) {
  const gross = Math.abs(toNumber(row.grossAmount));
  if (
    row.fundSubtype === FundSubtype.buy ||
    row.fundSubtype === FundSubtype.buy_failed ||
    row.fundSubtype === FundSubtype.switch_in
  ) {
    return -gross;
  }
  return Math.abs(toNumber(row.arrivalAmount ?? row.grossAmount));
}

async function loadApiFundTransactionRecord(fundTransactionId: string) {
  const row = await prisma.fundTransaction.findUnique({
    where: { id: fundTransactionId },
    include: {
      Account: { include: { Institution: { select: { name: true } } } },
      CashAccount: { include: { Institution: { select: { name: true } } } },
      EntryBusinessLink: {
        where: { deletedAt: null },
        select: {
          businessType: true,
          cashEntryId: true,
          CashEntry: { select: { id: true, deletedAt: true } },
        },
      },
    },
  });
  if (!row) return null;

  const primaryCashEntry = row.cashEntryId ? await loadApiDetailRecord(row.cashEntryId) : null;
  const cashReceipt = isFundCashReceiptSubtype(row.fundSubtype);
  const account = cashReceipt ? row.Account : row.CashAccount ?? row.Account;
  const toAccount = cashReceipt ? row.CashAccount : row.Account;
  const validBusinessLinks = row.EntryBusinessLink.filter((link) => (
    !link.cashEntryId || (!!link.CashEntry && link.CashEntry.deletedAt == null)
  ));
  const feeRate = await resolveFundTransactionFeeRate(row);

  return {
    id: row.cashEntryId ?? row.id,
    cashEntryId: row.cashEntryId ?? null,
    fundTransactionId: row.id,
    date: formatDateUtc(row.applyDate),
    postedAt: primaryCashEntry?.postedAt ?? null,
    dayOrder: primaryCashEntry?.dayOrder ?? null,
    amount: signedFundTransactionAmount(row),
    currency: primaryCashEntry?.currency ?? "CNY",
    type: TransactionType.investment,
    categoryId: primaryCashEntry?.categoryId ?? null,
    categoryName: primaryCashEntry?.categoryName ?? null,
    accountId: account?.id ?? null,
    accountName: accountDisplayName(account, null),
    accountKind: account?.kind ?? null,
    accountLiabilityDirection: account?.liabilityDirection ?? null,
    accountIsSettlementAccount: isSettlementLiabilityAccountForDetail(account),
    accountInstitutionName: account?.Institution?.name ?? "",
    counterpartyInstitutionId: null,
    counterpartyInstitutionName: null,
    toAccountId: toAccount?.id ?? null,
    toAccountName: accountDisplayName(toAccount, null),
    toAccountKind: toAccount?.kind ?? null,
    toAccountLiabilityDirection: toAccount?.liabilityDirection ?? null,
    toAccountIsSettlementAccount: isSettlementLiabilityAccountForDetail(toAccount),
    toAccountInstitutionName: toAccount?.Institution?.name ?? "",
    note: row.note,
    fundSubtype: row.fundSubtype,
    fundCode: row.fundCode,
    fundName: row.fundName,
    wealthProductId: null,
    insuranceProductId: null,
    fundProductType: row.fundProductType,
    fundNav: row.nav ? toNumber(row.nav) : null,
    depositAnnualRate: null,
    depositInterest: null,
    businessNote: row.note ?? null,
    depositSourceEntryId: null,
    fundUnits: row.units ? toNumber(row.units) : null,
    fundFee: row.fee ? toNumber(row.fee) : null,
    feeRate,
    fundConfirmDate: row.confirmDate ? formatDateUtc(row.confirmDate) : null,
    fundArrivalDate: row.arrivalDate ? formatDateUtc(row.arrivalDate) : null,
    fundArrivalAmount: row.arrivalAmount ? toNumber(row.arrivalAmount) : null,
    refundAmount: row.refundAmount ? toNumber(row.refundAmount) : 0,
    source: row.source,
    businessLinkCount: validBusinessLinks.length,
    businessLinkLabels: validBusinessLinks.length > 0 ? ["基金交易"] : [],
    attachments: primaryCashEntry?.attachments ?? [],
    entryTags: primaryCashEntry?.entryTags ?? [],
  };
}

function linkedWealthTransactionIdOf(entry: {
  EntryBusinessLinkCash?: Array<{ wealthTransactionId?: string | null }> | null;
  EntryBusinessLinkBusiness?: Array<{ wealthTransactionId?: string | null }> | null;
}) {
  return [...(entry.EntryBusinessLinkCash ?? []), ...(entry.EntryBusinessLinkBusiness ?? [])]
    .find((link) => link.wealthTransactionId)?.wealthTransactionId ?? null;
}

function linkedStockTransactionOf(entry: {
  EntryBusinessLinkCash?: Array<{ stockTransactionId?: string | null; StockTransaction?: any | null }> | null;
  EntryBusinessLinkBusiness?: Array<{ stockTransactionId?: string | null; StockTransaction?: any | null }> | null;
}) {
  return [...(entry.EntryBusinessLinkCash ?? []), ...(entry.EntryBusinessLinkBusiness ?? [])]
    .find((link) => link.stockTransactionId && link.StockTransaction && !link.StockTransaction.deletedAt)
    ?.StockTransaction ?? null;
}

function linkedStockDetailFields(stockRow: any) {
  return {
    stockTransactionId: stockRow.id,
    stockTransaction: {
      id: stockRow.id,
      stockAccountId: stockRow.stockAccountId,
      cashAccountId: stockRow.cashAccountId ?? null,
      securityId: stockRow.securityId ?? null,
      market: stockRow.market ?? "",
      stockCode: stockRow.stockCode ?? "",
      // 名字只认 StockSecurity；交易行的 stockName 是历史快照。
      stockName: stockRow.StockSecurity?.stockName ?? stockRow.stockName ?? null,
      action: stockRow.action,
      source: stockRow.source ?? null,
      tradeDate: stockRow.tradeDate ? formatDateUtc(stockRow.tradeDate) : "",
      settleDate: stockRow.settleDate ? formatDateUtc(stockRow.settleDate) : null,
      grossAmount: stockRow.grossAmount == null ? null : toNumber(stockRow.grossAmount),
      netAmount: stockRow.netAmount == null ? null : toNumber(stockRow.netAmount),
      quantity: stockRow.quantity == null ? null : toNumber(stockRow.quantity),
      price: stockRow.price == null ? null : toNumber(stockRow.price),
      brokerTradeId: stockRow.brokerTradeId ?? null,
      note: stockRow.note ?? null,
    },
  };
}

function linkedExchangeFundTransactionOf(entry: {
  EntryBusinessLinkCash?: Array<{ exchangeFundTransactionId?: string | null; ExchangeFundTransaction?: any | null }> | null;
  EntryBusinessLinkBusiness?: Array<{ exchangeFundTransactionId?: string | null; ExchangeFundTransaction?: any | null }> | null;
}) {
  return [...(entry.EntryBusinessLinkCash ?? []), ...(entry.EntryBusinessLinkBusiness ?? [])]
    .find((link) => link.exchangeFundTransactionId && link.ExchangeFundTransaction && !link.ExchangeFundTransaction.deletedAt)
    ?.ExchangeFundTransaction ?? null;
}

function linkedExchangeFundDetailFields(row: any) {
  return {
    exchangeFundTransactionId: row.id,
    exchangeFundTransaction: {
      id: row.id,
      fundAccountId: row.fundAccountId,
      cashAccountId: row.cashAccountId ?? null,
      cashEntryId: row.cashEntryId ?? null,
      securityId: row.securityId ?? null,
      market: row.market ?? "",
      fundCode: row.fundCode ?? "",
      fundName: row.fundName ?? null,
      variant: row.variant ?? null,
      action: row.action,
      tradeDate: row.tradeDate ? formatDateUtc(row.tradeDate) : "",
      settleDate: row.settleDate ? formatDateUtc(row.settleDate) : null,
      grossAmount: row.grossAmount == null ? null : toNumber(row.grossAmount),
      netAmount: row.netAmount == null ? null : toNumber(row.netAmount),
      quantity: row.quantity == null ? null : toNumber(row.quantity),
      price: row.price == null ? null : toNumber(row.price),
      fee: row.fee == null ? null : toNumber(row.fee),
      note: row.note ?? null,
    },
  };
}

function linkedWealthDetailFields(record: any, wealthRow: any) {
  const action = normalizeFundSubtype(wealthRow.action);
  const isCashIn = isWealthCashInSubtype(action);
  const isOpening = wealthRow.source === "opening";
  const principalAmount = Math.abs(toNumber(wealthRow.grossAmount));
  const arrivalAmount = wealthRow.arrivalAmount == null ? null : Math.abs(toNumber(wealthRow.arrivalAmount));
  const cashAccount = wealthRow.CashAccount;
  const wealthAccount = wealthRow.Account;
  return {
    cashEntryId: wealthRow.cashEntryId ?? record.id,
    businessTransactionId: wealthRow.id,
    amount: isOpening || isCashIn ? principalAmount : -principalAmount,
    accountId: isOpening ? wealthRow.accountId : isCashIn ? wealthRow.accountId : wealthRow.cashAccountId,
    accountName: isOpening
      ? wealthAccount?.name ?? record.accountName
      : isCashIn ? wealthAccount?.name ?? record.accountName : cashAccount?.name ?? record.accountName,
    accountKind: isOpening
      ? wealthAccount?.kind ?? record.accountKind
      : isCashIn ? wealthAccount?.kind ?? record.accountKind : cashAccount?.kind ?? record.accountKind,
    accountInstitutionName: isOpening
      ? wealthAccount?.Institution?.name ?? record.accountInstitutionName ?? ""
      : isCashIn
        ? wealthAccount?.Institution?.name ?? record.accountInstitutionName ?? ""
        : cashAccount?.Institution?.name ?? record.accountInstitutionName ?? "",
    toAccountId: isOpening ? null : isCashIn ? wealthRow.cashAccountId : wealthRow.accountId,
    toAccountName: isOpening ? null : isCashIn ? cashAccount?.name ?? record.toAccountName : wealthAccount?.name ?? record.toAccountName,
    toAccountKind: isOpening ? null : isCashIn ? cashAccount?.kind ?? record.toAccountKind : wealthAccount?.kind ?? record.toAccountKind,
    toAccountInstitutionName: isOpening
      ? ""
      : isCashIn
        ? cashAccount?.Institution?.name ?? record.toAccountInstitutionName ?? ""
        : wealthAccount?.Institution?.name ?? record.toAccountInstitutionName ?? "",
    fundSubtype: action,
    fundCode: null,
    fundName: wealthRow.WealthProduct?.name ?? wealthRow.productName ?? record.fundName,
    wealthProductId: wealthRow.wealthProductId ?? null,
    fundProductType: "wealth",
    fundNav: wealthRow.nav == null ? null : toNumber(wealthRow.nav),
    fundUnits: wealthRow.units == null ? null : toNumber(wealthRow.units),
    fundFee: wealthRow.fee == null ? null : toNumber(wealthRow.fee),
    fundConfirmDate: wealthRow.confirmDate ? formatDateUtc(wealthRow.confirmDate) : null,
    fundArrivalDate: wealthRow.arrivalDate ? formatDateUtc(wealthRow.arrivalDate) : (record.fundArrivalDate ? formatDateUtc(record.fundArrivalDate) : null),
    fundArrivalAmount: arrivalAmount,
    depositAnnualRate: wealthRow.annualRate == null ? wealthRow.WealthProduct?.annualRate ?? null : toNumber(wealthRow.annualRate),
    depositInterest: wealthRow.interest == null ? null : toNumber(wealthRow.interest),
    realizedProfit: wealthRow.realizedProfit == null ? null : toNumber(wealthRow.realizedProfit),
    source: wealthRow.source ?? record.source,
    note: buildWealthCashFlowNote({
      action,
      productName: wealthRow.WealthProduct?.name ?? wealthRow.productName ?? record.fundName,
      units: wealthRow.units == null ? null : toNumber(wealthRow.units),
      userNote: wealthRow.note,
    }),
    businessNote: wealthRow.note ?? null,
  };
}

function linkedFundTransactionIdOf(entry: {
  EntryBusinessLinkCash?: Array<{ fundTransactionId?: string | null; linkType?: string | null }> | null;
  EntryBusinessLinkBusiness?: Array<{ fundTransactionId?: string | null; linkType?: string | null }> | null;
}) {
  return [...(entry.EntryBusinessLinkCash ?? []), ...(entry.EntryBusinessLinkBusiness ?? [])]
    .find((link) => link.fundTransactionId)
    ?.fundTransactionId ?? null;
}

// Fund (non-wealth) counterpart of linkedWealthDetailFields: a cash leg TxRecord carries no fund
// fields of its own, so every reader must back-fill them from the linked fund_transactions row.
function linkedFundDetailFields(record: any, fundRow: any): Record<string, unknown> {
  // 买入退款资金腿：这条流水自己就是「钱退回到现金账户」那一腿，`date` 是到账日、
  // `amount` 是退款金额。若沿用买入口径（申请日 / 买入金额 / 现金→基金方向），
  // 资金侧会把它显示成申请日当天又一笔买入，退款到账当天看不到这笔收入。
  if (isFundBuyRefundCashLeg(record)) {
    const refundDate = record.date ? formatDateUtc(record.date) : null;
    const refundAmount = Math.abs(toNumber(record.amount));
    const cashAccount = fundRow.CashAccount ?? null;
    const fundAccount = fundRow.Account ?? null;
    // 存储口径是「基金账户 → 现金账户」，展示口径与赎回腿完全一致：
    // 账户列=基金账户，对方账户=现金账户。历史单腿行（accountId=现金账户、
    // toAccountId=null）用 fund 行上的 cashAccountId 兜底，两个方向都对得上。
    const cashAccountId = fundRow.cashAccountId ?? record.toAccountId ?? record.accountId ?? null;
    const fundAccountId = fundRow.fundAccountId ?? record.accountId ?? null;
    return {
      date: refundDate,
      amount: refundAmount,
      cashEntryId: fundRow.cashEntryId ?? record.id,
      businessTransactionId: fundRow.id,
      fundTransactionId: fundRow.id,
      cashAccountId,
      accountId: fundAccountId,
      accountName: fundAccount?.name ?? record.accountName ?? "",
      accountKind: fundAccount?.kind ?? record.accountKind ?? null,
      toAccountId: cashAccountId,
      toAccountName: cashAccount?.name ?? record.toAccountName ?? "",
      toAccountKind: cashAccount?.kind ?? record.toAccountKind ?? null,
      fundSubtype: record.fundSubtype ?? null,
      fundCode: fundRow.fundCode ?? null,
      fundName: fundRow.fundName ?? null,
      fundProductType: fundRow.fundProductType ?? null,
      fundUnits: null,
      fundNav: null,
      fundFee: null,
      fundConfirmDate: null,
      fundArrivalDate: refundDate,
      fundArrivalAmount: refundAmount,
      source: record.source ?? TRANSACTION_SOURCE_REGULAR_INVEST_REFUND,
      note: record.note ?? fundRow.note,
      businessNote: fundRow.note ?? null,
    };
  }
  const isCashIn = isFundCashReceiptSubtype(fundRow.fundSubtype);
  const fundAccount = fundRow.Account ?? null;
  const cashAccount = fundRow.CashAccount ?? null;
  const fundAccountId = fundRow.fundAccountId ?? null;
  const cashAccountId = fundRow.cashAccountId ?? record.accountId;
  return {
    date: fundRow.applyDate ? formatDateUtc(fundRow.applyDate) : record.date,
    amount: signedFundTransactionAmount(fundRow),
    cashEntryId: fundRow.cashEntryId ?? record.id,
    businessTransactionId: fundRow.id,
    fundTransactionId: fundRow.id,
    cashAccountId,
    accountId: isCashIn ? fundAccountId : cashAccountId,
    accountName: isCashIn
      ? (fundAccount?.name ?? fundAccountId ?? "")
      : (cashAccount?.name ?? accountDisplayName(record.account, record.accountName)),
    accountKind: (isCashIn ? fundAccount?.kind : cashAccount?.kind) ?? record.accountKind ?? null,
    toAccountId: isCashIn ? cashAccountId : fundAccountId,
    toAccountName: isCashIn
      ? (cashAccount?.name ?? accountDisplayName(record.account, record.accountName))
      : (fundAccount?.name ?? fundAccountId ?? ""),
    toAccountKind: (isCashIn ? cashAccount?.kind : fundAccount?.kind) ?? record.toAccountKind ?? null,
    fundSubtype: fundRow.fundSubtype,
    fundCode: fundRow.fundCode ?? null,
    fundName: fundRow.fundName ?? null,
    fundProductType: fundRow.fundProductType ?? null,
    fundUnits: fundRow.units == null ? null : toNumber(fundRow.units),
    fundNav: fundRow.nav == null ? null : toNumber(fundRow.nav),
    fundFee: fundRow.fee == null ? null : toNumber(fundRow.fee),
    fundConfirmDate: fundRow.confirmDate ? formatDateUtc(fundRow.confirmDate) : null,
    fundArrivalDate: fundRow.arrivalDate ? formatDateUtc(fundRow.arrivalDate) : null,
    fundArrivalAmount: fundRow.arrivalAmount == null ? null : toNumber(fundRow.arrivalAmount),
    source: fundRow.source ?? record.source,
    // 备注以这条资金流水自己的备注为准（用户备注或系统生成的「基金买入 代码 名称」）；
    // 基金侧的「资金来源 X」只作为兜底，否则资金侧会显示成来源说明。
    note: record.note ?? fundRow.note,
    businessNote: fundRow.note ?? null,
  };
}

async function ensureFamilyMemberInstitutionInTx(input: {
  tx: InstitutionNameTx;
  householdId: string;
  personId: string | null;
  personName: string | null;
}) {
  if (input.personId) {
    const existing = await input.tx.institution.findFirst({
      where: {
        id: input.personId,
        householdId: input.householdId,
        type: "family_member",
      },
    });
    if (existing) return existing;
  }
  const normalizedName = String(input.personName ?? "").trim();
  if (!normalizedName) return null;
  const matched = await input.tx.institution.findFirst({
    where: {
      householdId: input.householdId,
      type: "family_member",
      OR: [{ name: normalizedName }, { shortName: normalizedName }],
    },
  });
  if (matched) return matched;
  await assertInstitutionDisplayNamesUnique(input.tx, {
    householdId: input.householdId,
    name: normalizedName,
  });
  return input.tx.institution.create({
    data: {
      householdId: input.householdId,
      type: "family_member",
      name: normalizedName,
      shortName: null,
    },
  });
}

async function resolveOwnerGroupFromPersonInTx(input: {
  tx: {
    accountGroup: {
      findFirst: typeof prisma.accountGroup.findFirst;
      create: typeof prisma.accountGroup.create;
    };
  };
  householdId: string;
  ownerGroupId: string | null;
  policyholderPerson: { id: string; name: string } | null;
}) {
  if (input.ownerGroupId) return input.ownerGroupId;
  const person = input.policyholderPerson;
  if (!person) return null;
  const name = person.name.trim();
  if (!name) return null;
  // FK-first: the owner group paired with this member wins; legacy
  // unlinked groups still resolve by name.
  const byLink = person.id
    ? await input.tx.accountGroup.findFirst({
        where: { householdId: input.householdId, institutionId: person.id },
      })
    : null;
  if (byLink) return byLink.id;
  const existing = await input.tx.accountGroup.findFirst({
    where: { householdId: input.householdId, name },
  });
  if (existing) return existing.id;
  const lastGroup = await input.tx.accountGroup.findFirst({
    where: { householdId: input.householdId },
    orderBy: { sortOrder: "desc" },
  });
  const created = await input.tx.accountGroup.create({
    data: {
      householdId: input.householdId,
      name,
      sortOrder: (lastGroup?.sortOrder ?? 0) + 1,
      institutionId: person.id || undefined,
    },
  });
  return created.id;
}

/**
 * 列表口径字段白名单。
 *
 * 明细行有 85 个字段，其中两类对列表没用：
 * 1. 值为 null 的（约 46%，`"xxx":null` 每行白背 1KB 上下）；
 * 2. 只在编辑弹窗回填时用的产品 id / 分期 / 金属 / 存款编辑态字段 —— 列表既不渲染，
 *    也不参与表头筛选、排序、合计。
 *
 * 所以列表响应只保留白名单内的键并丢掉 null；点开编辑时前端改用 `GET ?id=`
 * 取完整记录（那条分支保持全字段），因此这里删字段不会让编辑窗回填变空。
 *
 * 留在白名单里的「非渲染字段」：
 * - `businessTransactionId` / `insuranceProductId` / `insuranceAction`：行内
 *   「业务关联」按钮要靠它们解析业务类型；
 * - `reconciledAt` / `reconciledBalance`：行内锁标记与余额锚点；
 * - `businessLinkCount` / `businessLinkLabels`：关联状态的悬浮提示。
 */
const DETAIL_LIST_ENTRY_FIELDS: ReadonlySet<string> = new Set([
  "id",
  "date",
  "postedAt",
  "createdAt",
  "updatedAt",
  "entryOrigin",
  // 合并还款批次：客户端按它把同一次还款的几笔折叠成一行（不是渲染字段的普通列）。
  "transferGroupId",
  "dayOrder",
  "amount",
  "bookAmount",
  // 券 / 包抵扣：到达账户明细要按 amount + voucherAmount 显示全额（客户端
  // effectiveAmountForAccount 读取），裁掉它会让收款方只显示实付金额。
  "voucherAmount",
  "currency",
  "displayAmount",
  "displayCurrency",
  "displayRealizedProfit",
  "runningBalance",
  "reconciledAt",
  "reconciledBalance",
  "type",
  "source",
  "fundSubtype",
  "fundProductType",
  "categoryId",
  "categoryName",
  "accountId",
  "accountName",
  "accountKind",
  "accountLiabilityDirection",
  "accountIsSettlementAccount",
  "accountInstitutionName",
  "toAccountId",
  "toAccountName",
  "toAccountKind",
  "toAccountLiabilityDirection",
  "toAccountIsSettlementAccount",
  "toAccountInstitutionName",
  "relatedAccountId",
  "relatedAccountName",
  "counterpartyInstitutionName",
  "originalCurrency",
  "originalAmount",
  "locationName",
  "note",
  "toNote",
  "businessNote",
  "realizedProfit",
  "fundCode",
  "fundName",
  "fundUnits",
  "fundNav",
  "fundFee",
  "fundConfirmDate",
  "fundArrivalDate",
  "fundArrivalAmount",
  "depositAnnualRate",
  "depositInterest",
  "depositSourceEntryId",
  "depositMaturityAction",
  "depositInterestPayoutFrequency",
  "depositInterestCalcBasis",
  "propertyAssetId",
  "propertyAssetAccountId",
  "metalTypeName",
  "metalUnitName",
  "metalQuantity",
  "metalUnitPrice",
  "metalFee",
  "insuranceProductId",
  "insuranceAction",
  "insuranceProductName",
  "principalAmount",
  "interestAmount",
  "feeAmount",
  "installmentNo",
  "installmentTotal",
  "installmentPrincipal",
  "installmentInterest",
  "businessTransactionId",
  // 逆回购借出行：明细里点「编辑」要按存单品种分流到逆回购窗（不是债券窗），
  // 并回填期限/到期日/是否已回款。
  "bondInstrumentKind",
  "bondTransactionId",
  "bondEditEntryId",
  "bondStockAccountId",
  "bondCashAccountId",
  "bondUserNote",
  "bondRedeemed",
  "bondTermDays",
  "bondMaturityDate",
  "bondPrincipalAmount",
  "sourceBondTransactionId",
  "businessLinkCount",
  "businessLinkLabels",
  "attachments",
  "entryTags",
]);

/**
 * 列表行瘦身：只留白名单字段，并丢掉值为 null / undefined 的键。
 *
 * `undefined` 本来就会被 `JSON.stringify` 省略，null 则要显式剔除；前端读取这些
 * 字段一律走 `?? null` / `?.`，键缺失与 null 完全等价。只在序列化这一层裁剪，
 * 不改任何业务逻辑。仅用于分页列表；单条详情（`?id=`，编辑回填用）保持全字段。
 */
function pickListEntryFields<T extends Record<string, unknown>>(row: T): Partial<T> {
  const picked: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value === null || value === undefined) continue;
    if (!DETAIL_LIST_ENTRY_FIELDS.has(key)) continue;
    picked[key] = value;
  }
  return picked as Partial<T>;
}

function mapEntryTags(entry: { EntryTag: Array<{ tagId: string; Tag: { name: string; color: string | null } | null }> }) {
  return entry.EntryTag.map((et) => ({
    tagId: et.tagId,
    Tag: et.Tag ? { name: et.Tag.name, color: et.Tag.color } : null,
  }));
}

function mapEntryAttachments(entry: {
  Attachment?: Array<{ id: string; name: string | null; mimeType: string | null; url: string | null }> | null;
}) {
  return (entry.Attachment ?? []).map((attachment) => ({
    id: attachment.id,
    name: attachment.name || "attachment",
    mimeType: attachment.mimeType ?? null,
    url: attachment.url || `/api/v1/attachments/${encodeURIComponent(attachment.id)}`,
  }));
}

function mapFundLinkCandidate(entry: {
  id: string;
  date: Date;
  createdAt: Date;
  fundConfirmDate: Date | null;
  fundArrivalDate: Date | null;
  fundCode: string | null;
  fundSubtype: FundSubtype | null;
  fundUnits: unknown;
  source: string | null;
  accountId: string;
  toAccountId: string | null;
  amount: unknown;
  fundSourceEntryId: string | null;
}) {
  return {
    id: entry.id,
    date: formatDateUtc(entry.date),
    createdAt: entry.createdAt.toISOString(),
    fundConfirmDate: entry.fundConfirmDate ? formatDateUtc(entry.fundConfirmDate) : null,
    fundArrivalDate: entry.fundArrivalDate ? formatDateUtc(entry.fundArrivalDate) : null,
    fundCode: entry.fundCode ?? "",
    fundSubtype: entry.fundSubtype ?? "",
    fundUnits: entry.fundUnits ? toNumber(entry.fundUnits) : null,
    source: entry.source ?? null,
    accountId: entry.accountId,
    toAccountId: entry.toAccountId,
    amount: toNumber(entry.amount),
    fundSourceEntryId: entry.fundSourceEntryId ?? null,
  };
}

async function getFundLinkCandidateEntries(record: {
  id: string;
  type: TransactionType;
  fundCode: string | null;
  fundSubtype: FundSubtype | null;
  source: string | null;
  accountId: string;
  toAccountId: string | null;
}, householdId: string) {
  if (record.type !== TransactionType.investment || !record.fundCode) return [];
  const isBuy = record.fundSubtype === FundSubtype.buy;
  const isRefund = record.fundSubtype === FundSubtype.buy_failed && record.source === "regular_invest_refund";
  if (!isBuy && !isRefund) return [];

  const fundAccountId = isBuy ? record.toAccountId : record.accountId;
  const cashAccountId = isBuy ? record.accountId : record.toAccountId;
  if (!fundAccountId || !cashAccountId) return [];

  const entries = await prisma.txRecord.findMany({
    where: {
      householdId,
      deletedAt: null,
      type: TransactionType.investment,
      fundCode: record.fundCode,
      OR: [
        {
          fundSubtype: FundSubtype.buy,
          accountId: cashAccountId,
          toAccountId: fundAccountId,
        },
        {
          fundSubtype: FundSubtype.buy_failed,
          source: "regular_invest_refund",
          accountId: fundAccountId,
          toAccountId: cashAccountId,
        },
      ],
    },
    select: {
      id: true,
      date: true,
      createdAt: true,
      fundConfirmDate: true,
      fundArrivalDate: true,
      fundCode: true,
      fundSubtype: true,
      fundUnits: true,
      source: true,
      accountId: true,
      toAccountId: true,
      amount: true,
      fundSourceEntryId: true,
    },
    orderBy: [{ date: "asc" }, { createdAt: "asc" }],
  });

  return entries.map(mapFundLinkCandidate);
}

/* ────────────────── ETag：让刷新不再重算整份明细 ────────────────── */

/**
 * 明细列表数据的版本指纹。
 *
 * 刷新页面时浏览器带着 `If-None-Match` 回来：版本没变就 304、直接用本地那份 JSON。
 * 「全部」一次要传十几 MB，而真正贵的是服务端每次重排逐笔余额 —— 304 把这笔
 * 开销整个省掉。
 *
 * 指纹取「条目数 + 最新 updatedAt + 最新 createdAt + 标签数 + 附件数」：
 * - 条目数覆盖新增 / 软删除；
 * - `updatedAt` 覆盖改金额、改日期、改分类、对账钉余额、重排 dayOrder —— 这些
 *   都走 Prisma 写入，`@updatedAt` 会自动刷新；
 * - 标签 / 附件是关联表、没有 updatedAt，只能按条数近似。
 *
 * 已知盲区（写在这里，免得以后当成缓存 bug 排查）：Tag 改名、附件内容替换。
 * 这两类改动不改变明细里的数值，容忍度可以接受；要更严就把它们的时间戳也拼进来。
 */
function detailEtagOf(parts: Array<string | number | null | undefined>) {
  return `W/"${createHash("sha256").update(parts.map((part) => String(part ?? "")).join("|")).digest("base64url").slice(0, 40)}"`;
}

async function detailRowsVersion(accountIds: string[], householdId: string) {
  if (accountIds.length === 0) return "empty";
  const entryScope: Prisma.TxRecordWhereInput = {
    householdId,
    deletedAt: null,
    OR: [{ accountId: { in: accountIds } }, { toAccountId: { in: accountIds } }],
  };
  const [agg, tagCount, attachmentAgg] = await Promise.all([
    prisma.txRecord.aggregate({
      where: entryScope,
      _count: { _all: true },
      _max: { updatedAt: true, createdAt: true },
    }),
    prisma.entryTag.count({ where: { transactions: entryScope } }),
    prisma.attachment.aggregate({
      where: { transactions: entryScope },
      _count: { _all: true },
      _max: { updatedAt: true },
    }),
  ]);
  return [
    agg._count._all,
    agg._max.updatedAt?.toISOString() ?? "",
    agg._max.createdAt?.toISOString() ?? "",
    tagCount,
    attachmentAgg._count._all,
    attachmentAgg._max.updatedAt?.toISOString() ?? "",
  ].join("|");
}

/** 统一的缓存头。`private`：明细是私有数据，中间层不得缓存。 */
function detailCacheHeaders(etag: string) {
  return {
    ETag: etag,
    // 每次都回源校验（不发 body 的前提是没变），避免刚记完账刷新看到旧数。
    "Cache-Control": "private, max-age=0, must-revalidate",
    Vary: "Cookie, Accept-Language",
  };
}

function detailNotModifiedResponse(etag: string) {
  return new NextResponse(null, { status: 304, headers: detailCacheHeaders(etag) });
}

function detailCacheResponse(req: Request, etag: string, body: () => NextResponse) {
  if ((req.headers.get("if-none-match") ?? "") === etag) {
    return detailNotModifiedResponse(etag);
  }
  const response = body();
  Object.entries(detailCacheHeaders(etag)).forEach(([key, value]) => response.headers.set(key, value));
  return response;
}

/**
 * 列表响应的 ETag。
 *
 * 必须能在**跑分页查询之前**算出来：否则刷新「全部」时每个分块（5000 行、
 * 十几 MB）都要先整份 SQL 重算一遍才回 304 —— 传输省了、CPU 一点没省，
 * 用户看到的仍然是 6 个请求串行各等一两秒。
 *
 * 指纹只由「数据版本 + 请求参数」决定，不掺 `totalCount`：条目数增减已经
 * 体现在 `detailRowsVersion` 的计数里，掺进来只会让提前判定与最终响应
 * 两处的 etag 无法一致。
 */
async function detailListEtag(parts: {
  accountIds: string[];
  householdId: string;
  accountId: string;
  page: number;
  pageSize: number;
  sortAccountId?: string;
  sort: string;
  filters: unknown;
  dateRange: { from?: string | null; to?: string | null } | null;
}) {
  return detailEtagOf([
    await detailRowsVersion(parts.accountIds, parts.householdId),
    parts.accountId,
    String(parts.page),
    String(parts.pageSize),
    parts.sortAccountId ?? "",
    parts.sort,
    JSON.stringify(parts.filters),
    `${parts.dateRange?.from ?? ""}~${parts.dateRange?.to ?? ""}`,
  ]);
}

/* ────────────────── GET ────────────────── */

export async function GET(req: Request) {
  const url = new URL(req.url);
  const accountId = (url.searchParams.get("accountId") ?? "").trim();
  const entryId = (url.searchParams.get("id") ?? "").trim();
  // 合并还款批次：按 transferGroupId 取整组各腿，供资金账户里编辑单条腿时拉起合并还款窗。
  const repayGroupId = (url.searchParams.get("repayGroup") ?? "").trim();
  const page = Math.max(1, parseInt(url.searchParams.get("page") ?? "1", 10) || 1);
  const pageSize = Math.min(Math.max(1, parseInt(url.searchParams.get("pageSize") ?? "20", 10) || 20), DETAIL_ALL_PAGE_SIZE);
  // 表头漏斗 / 列排序下推：`filters` 是 JSON，`sort` 是 `key:asc|desc`。
  // 两者都只认白名单 key（见 detail-query-filters），非法输入静默丢弃。
  const detailFilters = (() => {
    const raw = url.searchParams.get("filters");
    if (!raw) return {};
    try {
      return normalizeDetailFilters(JSON.parse(raw));
    } catch {
      return {};
    }
  })();
  const detailSort = parseDetailSort(url.searchParams.get("sort"));
  // 工具栏「时间范围」双滑块 = 数据范围（`range=from~to`），与 `filters.date`
  // （日期列的取值筛选）互不影响：范围先裁数据集，列筛选在范围之内再挑。
  const detailDateRange = parseDetailDateRange(url.searchParams.get("range"));
  const wantsFacets = url.searchParams.get("facets") === "1";

  try {
    const scope = await getApiHouseholdScope(req);
    const { hidFilter } = scope;

    // 合并还款整组：资金账户明细里只看到自己那条腿，编辑时要取回同一批次的全部腿，
    // 才能按合并还款页签回填（否则会退化成普通转账 / 借入借出窗口）。
    if (repayGroupId) {
      const legs = await prisma.txRecord.findMany({
        where: {
          householdId: hidFilter.householdId,
          transferGroupId: repayGroupId,
          deletedAt: null,
          type: TransactionType.transfer,
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        include: {
          account: { include: { Institution: { select: { name: true } } } },
          toAccount: { include: { Institution: { select: { name: true } } } },
          EntryTag: { include: { Tag: true } },
        },
      });
      return NextResponse.json({
        ok: true,
        data: {
          legs: legs.map((leg) => ({
            id: leg.id,
            date: formatDateUtc(leg.date),
            accountId: leg.accountId,
            accountName: accountDisplayName(leg.account, leg.accountName),
            toAccountId: leg.toAccountId,
            toAccountName: accountDisplayName(leg.toAccount, leg.toAccountName),
            amount: toNumber(leg.amount),
            principalAmount: leg.principalAmount == null ? null : toNumber(leg.principalAmount),
            voucherAmount: leg.voucherAmount == null ? null : toNumber(leg.voucherAmount),
            note: leg.note,
            reconciledAt: leg.reconciledAt?.toISOString?.() ?? null,
            reconciledBalance: leg.reconciledBalance == null ? null : toNumber(leg.reconciledBalance),
            entryTags: mapEntryTags(leg),
          })),
        },
      });
    }

    // Single record lookup by ID
    if (entryId) {
      const record = await prisma.txRecord.findUnique({
        where: { id: entryId },
        include: {
          ...entryBusinessLinkSummaryInclude,
          EntryTag: { include: { Tag: true } },
          Attachment: { select: { id: true, name: true, mimeType: true, url: true } },
          account: { include: { Institution: { select: { name: true } } } },
          toAccount: { include: { Institution: { select: { name: true } } } },
          CreditCardInstallmentPlan: {
            select: {
              id: true, sourceType: true, sourceStatementMonth: true, status: true,
              sourceEntryId: true, installmentPrincipal: true, totalRuns: true,
              rateType: true, rate: true, originalAmount: true,
            },
          },
          CreditCardInstallmentSource: {
            select: {
              id: true, sourceType: true, status: true, installmentPrincipal: true,
              totalRuns: true, rateType: true, rate: true, originalAmount: true,
            },
          },
        },
      });
      if (!record || record.deletedAt || record.householdId !== hidFilter.householdId) {
        return NextResponse.json({ ok: false, code: "ENTRY_NOT_FOUND", error: "记录不存在" }, { status: 404 });
      }
      const linkedWealthTransactionId = linkedWealthTransactionIdOf(record);
      const linkedWealthTransaction = linkedWealthTransactionId
        ? await prisma.wealthTransaction.findFirst({
            where: { id: linkedWealthTransactionId, householdId: hidFilter.householdId, deletedAt: null },
            include: {
              WealthProduct: true,
              Account: { include: { Institution: { select: { name: true } } } },
              CashAccount: { include: { Institution: { select: { name: true } } } },
            },
          })
        : null;
      const linkedFundTransaction = record.type === TransactionType.investment
        ? await findFundTransactionForEntryId(prisma, { id: record.id, householdId: hidFilter.householdId, syncLegacy: false })
        : null;
      const linkedFundAccount = linkedFundTransaction?.fundAccountId
        ? await prisma.account.findFirst({
            where: { id: linkedFundTransaction.fundAccountId, ...hidFilter },
            select: { id: true, name: true },
          })
        : null;
      const linkedFundCashAccount = linkedFundTransaction?.cashAccountId
        ? await prisma.account.findFirst({
            where: { id: linkedFundTransaction.cashAccountId, ...hidFilter },
            select: { id: true, name: true },
          })
        : null;
      const linkedFundCashReceipt = linkedFundTransaction ? isFundCashReceiptSubtype(linkedFundTransaction.fundSubtype) : false;
      const linkedFundIsOpening = linkedFundTransaction?.source === "opening";
      const linkedFundCashAccountId = linkedFundTransaction?.cashAccountId ?? record.accountId;
      const linkedFundCandidateSeed = linkedFundTransaction
        ? {
            id: record.id,
            type: TransactionType.investment,
            fundCode: linkedFundTransaction.fundCode,
            fundSubtype: linkedFundTransaction.fundSubtype,
            source: linkedFundTransaction.source,
            accountId: linkedFundIsOpening
              ? linkedFundTransaction.fundAccountId
              : linkedFundCashReceipt
                ? linkedFundTransaction.fundAccountId
                : (linkedFundTransaction.cashAccountId ?? record.accountId),
            toAccountId: linkedFundIsOpening
              ? null
              : linkedFundCashReceipt
                ? (linkedFundTransaction.cashAccountId ?? record.accountId)
                : linkedFundTransaction.fundAccountId,
          }
        : null;
      const fundFeeRate = linkedFundTransaction
        ? await resolveFundTransactionFeeRate(linkedFundTransaction)
        : await resolveRecordFundFeeRate(record);
      const linkedStockTransaction = linkedStockTransactionOf(record);
      const linkedExchangeFundTransaction = linkedExchangeFundTransactionOf(record);
      // 编辑窗先按 id 取这一条完整记录再决定开哪个窗，逆回购存单标识必须在这里给出。
      const bondContext = await loadBondEntryContext(record);
      // 关联固定资产的支出：资产与资产账户挂在 property_transactions 上，明细行本身没有。
      const propertyLink = record.householdId
        ? await prisma.propertyTransaction.findFirst({
            where: { householdId: record.householdId, cashEntryId: record.id, deletedAt: null },
            select: { accountId: true, propertyAssetId: true },
          })
        : null;
      const entry = {
        id: record.id,
        date: formatDateUtc(record.date),
        postedAt: toDateOnlyLocal(record.postedAt),
        createdAt: record.createdAt?.toISOString?.() ?? null,
        updatedAt: record.updatedAt?.toISOString?.() ?? null,
        entryOrigin: record.entryOrigin ?? null,
        dayOrder: record.dayOrder,
        amount: toNumber(record.amount),
        currency: record.currency ?? record.account?.currency ?? record.toAccount?.currency ?? "CNY",
        type: record.type,
        categoryId: record.categoryId,
        categoryName: record.categoryName,
        accountId: record.accountId,
        accountName: accountDisplayName(record.account, record.accountName),
        accountKind: record.account?.kind ?? null,
        accountLiabilityDirection: record.account?.liabilityDirection ?? null,
        accountIsSettlementAccount: isSettlementLiabilityAccountForDetail(record.account),
        accountInstitutionName: record.account?.Institution?.name ?? "",
        counterpartyInstitutionId: record.counterpartyInstitutionId ?? null,
        counterpartyInstitutionName: record.counterpartyInstitutionName ?? null,
        originalCurrency: record.originalCurrency ?? null,
        originalAmount: record.originalAmount == null ? null : toNumber(record.originalAmount),
        voucherAmount: record.voucherAmount == null ? null : toNumber(record.voucherAmount),
        locationId: record.locationId ?? null,
        locationName: record.locationName ?? null,
        toAccountId: record.toAccountId,
        toAccountName: accountDisplayName(record.toAccount, record.toAccountName),
        toAccountKind: record.toAccount?.kind ?? null,
        toAccountCurrency: record.toAccount?.currency ?? null,
        // 转入卡侧的入账币种事实：编辑弹窗据此判「跨币种」，目标子户 meta 不在下拉
        // 里时入账金额也不会被误判同币种而只读。
        arrivalCurrency: record.toAccount?.currency ?? null,
        toAccountLiabilityDirection: record.toAccount?.liabilityDirection ?? null,
        toAccountIsSettlementAccount: isSettlementLiabilityAccountForDetail(record.toAccount),
        toAccountInstitutionName: record.toAccount?.Institution?.name ?? "",
        note: record.note,
        toNote: record.toNote,
        fundSubtype: record.fundSubtype,
        fundCode: record.fundCode,
        fundName: record.fundName,
        wealthProductId: record.wealthProductId ?? null,
        depositProductId: record.depositProductId ?? null,
        insuranceProductId: record.insuranceProductId ?? null,
        insuranceAction: record.insuranceAction ?? null,
        insuranceProductName: record.insuranceProductName ?? record.fundName ?? null,
        principalAmount: record.principalAmount ? toNumber(record.principalAmount) : null,
        interestAmount: record.interestAmount ? toNumber(record.interestAmount) : null,
        feeAmount: record.feeAmount ? toNumber(record.feeAmount) : null,
        realizedProfit: record.realizedProfit ? toNumber(record.realizedProfit) : null,
        fundProductType: record.fundProductType,
        metalTypeId: record.metalTypeId ?? null,
        metalTypeName: record.metalTypeName ?? null,
        metalUnitId: record.metalUnitId ?? null,
        metalUnitName: record.metalUnitName ?? null,
        metalQuantity: record.metalQuantity ? toNumber(record.metalQuantity) : null,
        metalUnitPrice: record.metalUnitPrice ? toNumber(record.metalUnitPrice) : null,
        metalFee: record.metalFee ? toNumber(record.metalFee) : null,
        fundNav: record.fundNav ? toNumber(record.fundNav) : null,
        depositAnnualRate: record.depositAnnualRate ? toNumber(record.depositAnnualRate) : null,
        depositInterest: record.depositInterest ? toNumber(record.depositInterest) : null,
        depositSourceEntryId: record.depositSourceEntryId ?? null,
        depositMaturityAction: record.depositMaturityAction ?? null,
        depositInterestPayoutFrequency: record.depositInterestPayoutFrequency ?? null,
        depositInterestCalcBasis: record.depositInterestCalcBasis ?? null,
        propertyAssetId: propertyLink?.propertyAssetId ?? null,
        propertyAssetAccountId: propertyLink?.accountId ?? null,
        fundSourceEntryId: record.fundSourceEntryId ?? null,
        fundUnits: record.fundUnits ? toNumber(record.fundUnits) : null,
        fundFee: record.fundFee ? toNumber(record.fundFee) : null,
        feeRate: fundFeeRate,
        fundConfirmDate: record.fundConfirmDate ? formatDateUtc(record.fundConfirmDate) : null,
        fundArrivalDate: record.fundArrivalDate ? formatDateUtc(record.fundArrivalDate) : null,
        fundArrivalAmount: record.fundArrivalAmount ? toNumber(record.fundArrivalAmount) : null,
        creditCardInstallmentPlanId: record.creditCardInstallmentPlanId,
        installmentNo: record.installmentNo,
        installmentTotal: record.installmentTotal,
        installmentPrincipal: record.installmentPrincipal ? toNumber(record.installmentPrincipal) : null,
        installmentInterest: record.installmentInterest ? toNumber(record.installmentInterest) : null,
        installmentRole: record.installmentRole,
        installmentSourceType: record.CreditCardInstallmentPlan?.sourceType ?? null,
        installmentSourceStatementMonth: record.CreditCardInstallmentPlan?.sourceStatementMonth ?? null,
        // 原消费自带的消费分期方案（由 sourceEntryId 反向关联）。编辑窗据此判断
        // 「已分期」：分期方案的参数不在行内，也不允许在编辑普通支出时改动。
        installmentPlan: record.CreditCardInstallmentSource?.[0]
          ? {
              id: record.CreditCardInstallmentSource[0].id,
              status: record.CreditCardInstallmentSource[0].status,
              principal: toNumber(record.CreditCardInstallmentSource[0].installmentPrincipal),
              totalRuns: record.CreditCardInstallmentSource[0].totalRuns,
              rateType: record.CreditCardInstallmentSource[0].rateType,
              rate: toNumber(record.CreditCardInstallmentSource[0].rate),
              originalAmount: toNumber(record.CreditCardInstallmentSource[0].originalAmount),
            }
          : null,
        source: record.source,
        ...bondContext,
        ...(linkedFundTransaction ? {
          date: formatDateUtc(linkedFundTransaction.applyDate),
          amount: linkedFundIsOpening
            ? Math.abs(toNumber(linkedFundTransaction.grossAmount))
            : signedFundTransactionAmount(linkedFundTransaction),
          businessTransactionId: linkedFundTransaction.id,
          fundTransactionId: linkedFundTransaction.id,
          cashAccountId: linkedFundIsOpening ? null : linkedFundCashAccountId,
          accountId: linkedFundIsOpening
            ? linkedFundTransaction.fundAccountId
            : linkedFundCashReceipt
              ? linkedFundTransaction.fundAccountId
              : linkedFundCashAccountId,
          accountName: linkedFundIsOpening
            ? (linkedFundAccount?.name ?? linkedFundTransaction.fundAccountId)
            : linkedFundCashReceipt
              ? (linkedFundAccount?.name ?? linkedFundTransaction.fundAccountId)
              : (linkedFundCashAccount?.name ?? accountDisplayName(record.account, record.accountName)),
          toAccountId: linkedFundIsOpening
            ? null
            : linkedFundCashReceipt
              ? linkedFundCashAccountId
              : linkedFundTransaction.fundAccountId,
          toAccountName: linkedFundIsOpening
            ? null
            : linkedFundCashReceipt
              ? (linkedFundCashAccount?.name ?? accountDisplayName(record.account, record.accountName))
              : (linkedFundAccount?.name ?? linkedFundTransaction.fundAccountId),
          fundSubtype: linkedFundTransaction.fundSubtype,
          fundCode: linkedFundTransaction.fundCode,
          fundName: linkedFundTransaction.fundName,
          fundProductType: linkedFundTransaction.fundProductType,
          fundUnits: linkedFundTransaction.units ? toNumber(linkedFundTransaction.units) : null,
          fundNav: linkedFundTransaction.nav ? toNumber(linkedFundTransaction.nav) : null,
          fundFee: linkedFundTransaction.fee ? toNumber(linkedFundTransaction.fee) : null,
          feeRate: fundFeeRate,
          fundConfirmDate: linkedFundTransaction.confirmDate ? formatDateUtc(linkedFundTransaction.confirmDate) : null,
          fundArrivalDate: linkedFundTransaction.arrivalDate ? formatDateUtc(linkedFundTransaction.arrivalDate) : null,
          fundArrivalAmount: linkedFundTransaction.arrivalAmount ? toNumber(linkedFundTransaction.arrivalAmount) : null,
          refundAmount: linkedFundTransaction.refundAmount ? toNumber(linkedFundTransaction.refundAmount) : 0,
          note: record.note ?? linkedFundTransaction.note,
          businessNote: linkedFundTransaction.note ?? null,
          source: linkedFundTransaction.source,
        } : {}),
        ...buildEntryBusinessLinkSummary(record),
        ...(linkedWealthTransaction ? linkedWealthDetailFields(record, linkedWealthTransaction) : {}),
        ...(linkedStockTransaction ? linkedStockDetailFields(linkedStockTransaction) : {}),
        ...(linkedExchangeFundTransaction ? linkedExchangeFundDetailFields(linkedExchangeFundTransaction) : {}),
        attachments: mapEntryAttachments(record),
        entryTags: mapEntryTags(record),
        linkedCandidateEntries: await getFundLinkCandidateEntries(linkedFundCandidateSeed ?? record, hidFilter.householdId),
      };
      return NextResponse.json({ ok: true, data: entry });
    }

    if (!accountId) {
      return NextResponse.json({ ok: false, code: "MISSING_ACCOUNT_ID", error: "缺少 accountId" }, { status: 400 });
    }

    const allCashScope = isAllCashDetailScope(accountId);
    let listAccountIds: string | string[] = accountId;
    let account: Awaited<ReturnType<typeof prisma.account.findUnique>> = null;
    if (allCashScope) {
      const cashAccounts = await prisma.account.findMany({
        where: { isPlaceholder: { not: true }, ...hidFilter },
        select: { id: true, kind: true, investProductType: true, Institution: { select: { type: true } } },
      });
      listAccountIds = cashLedgerAccountIdsOf(cashAccounts);
      if (listAccountIds.length === 0) {
        return NextResponse.json({
          ok: true,
          data: {
            accountId: ALL_CASH_DETAIL_SCOPE_ID,
            accountBalance: 0,
            totalCount: 0,
            page,
            pageSize,
            entries: [],
          },
        });
      }
    } else {
      account = await prisma.account.findUnique({ where: { id: accountId, ...hidFilter } });
      if (!account) {
        return NextResponse.json({ ok: false, code: "ACCOUNT_NOT_FOUND", error: "账户不存在" }, { status: 404 });
      }
      // Lazy materialization: create installment payment rows that became due
      // since the last daily job, so the detail list is correct even if the job
      // has not run yet. Non-fatal on failure.
      if (account.kind === AccountKind.bank_credit) {
        await materializeDueInstallmentPayments(prisma, {
          householdId: hidFilter.householdId ?? "",
          accountIds: [accountId],
        }).catch(logger.catchLog("分期到期落地失败", "transactions/detail"));
      }
    }

    const sortAccountId = allCashScope ? undefined : accountId;
    const normalizedListAccountIds = Array.isArray(listAccountIds) ? listAccountIds : [listAccountIds];

    // 只问「截至 YYYY-MM-DD 收盘的账户余额」（明细窗口的期初余额）。
    //
    // 余额必须在**全量账本**上折叠，可列表只拉窗口内的行 —— 与其为此把整份流水拉回来，
    // 不如单独问一个数字：客户端拿它当本地折叠的起点，窗口化取数省下的流量不吐回去。
    // 口径与列表逐分一致（同一条 `ledger_balanced` 折叠链）。
    // 合并视图（__all_cash__）没有唯一的「本行余额」，不给期初值。
    const openingBalanceBeforeParam = (url.searchParams.get("openingBalanceBefore") ?? "").trim();
    if (openingBalanceBeforeParam) {
      const openingBalance = allCashScope
        ? 0
        : await queryDetailOpeningBalanceBefore({
          accountIds: normalizedListAccountIds,
          householdId: hidFilter.householdId ?? "",
          sortAccountId: accountId,
          beforeYmd: openingBalanceBeforeParam,
        });
      return NextResponse.json({
        ok: true,
        data: {
          accountId,
          openingBalanceBefore: openingBalanceBeforeParam,
          openingBalance,
        },
      });
    }

    // Date locate mode: jump straight to the page containing the first entry
    // on or before the requested date.
    const locateDateParam = (url.searchParams.get("locateDate") ?? "").trim();
    if (locateDateParam) {
      const located = await locateDetailPage({
        accountIds: normalizedListAccountIds,
        householdId: hidFilter.householdId ?? "",
        dateYmd: locateDateParam,
        pageSize,
        sortAccountId,
        filters: detailFilters,
        dateRange: detailDateRange,
      });
      return NextResponse.json({
        ok: true,
        data: {
          accountId: allCashScope ? ALL_CASH_DETAIL_SCOPE_ID : account!.id,
          locateDate: locateDateParam,
          locatePage: located.page,
          locateIndex: located.index,
          totalCount: located.totalCount,
          page,
          pageSize,
        },
      });
    }

    // 只要时间轴两端（双滑块）。与筛选、范围都无关：滑轨代表「这份数据最早/最晚
    // 到哪天」，受范围或日期筛选影响就会缩成刚选的那段，再也拖不回去。
    if (url.searchParams.get("bounds") === "1") {
      const bounds = await queryDetailDateBounds({
        accountIds: normalizedListAccountIds,
        householdId: hidFilter.householdId ?? "",
        // 单账户明细要跟列表同口径（关联货基钱包会隐藏内部搬运腿），否则滑轨两端
        // 可能来自一条列表里看不到的行。
        sortAccountId: allCashScope ? null : account?.id ?? null,
      });
      return NextResponse.json({
        ok: true,
        data: {
          accountId: allCashScope ? ALL_CASH_DETAIL_SCOPE_ID : account!.id,
          dateBounds: bounds,
        },
      });
    }

    // 导出资金明细：按视图（单账户 / 全部收支）重新读一遍，日期只取导出弹层
    // 自己选的那一段。刻意不读取 `detailFilters`，也不继承表格时间轴的显示范围；
    // 行内容由 `@/lib/detail-export-rows` 统一生成，与表格逐列一致。
    if (url.searchParams.get("export") === "1") {
      const exportRows = await buildDetailExportRowsForScope({
        scopeAccountId: allCashScope ? ALL_CASH_DETAIL_SCOPE_ID : accountId,
        householdId: hidFilter.householdId ?? "",
        dateRange: detailDateRange,
        t: await getServerT(),
      });
      return NextResponse.json({
        ok: true,
        data: {
          accountId: allCashScope ? ALL_CASH_DETAIL_SCOPE_ID : account!.id,
          rows: exportRows,
          count: Math.max(0, exportRows.length - 1),
        },
      });
    }

    // 表头漏斗候选值（服务端 distinct）。只返回候选值，不重复算总数：调用方
    // 与分页请求并行发出，两边的筛选口径一致（同一个 `detailFilters`）。
    if (wantsFacets) {
      const facetResult = await queryDetailFacets({
        accountIds: normalizedListAccountIds,
        householdId: hidFilter.householdId ?? "",
        sortAccountId,
        filters: detailFilters,
        dateRange: detailDateRange,
      });
      return NextResponse.json({
        ok: true,
        data: {
          accountId: allCashScope ? ALL_CASH_DETAIL_SCOPE_ID : account!.id,
          facets: facetResult.facets,
          dateBounds: facetResult.dateBounds,
        },
      });
    }

    // Optional compact response for a browser with a completed all-cash snapshot.
    // Membership, order, visibility and balances still come from queryDetailPage.
    const projection = url.searchParams.get("projection");
    let gapIds: string[] | undefined;
    if (projection === "cash" || projection === "gaps") {
      if (!account || !isCashLedgerAccount(account) || pageSize > DETAIL_ALL_CHUNK_SIZE) {
        return NextResponse.json({ ok: false, code: "INVALID_DETAIL_PROJECTION" }, { status: 400 });
      }
      if (projection === "cash") {
        const result = await queryDetailPage({
          accountIds: [account.id], householdId: scope.householdId, page, pageSize,
          sortAccountId: account.id, includeRunningBalances: true, includeRowVersions: true,
          filters: detailFilters, dateRange: detailDateRange, sort: detailSort,
        });
        const refs = result.pageIds.map((id) => [id, result.rowVersions?.[id] ?? null, result.runningBalanceById[id]]);
        return NextResponse.json({ ok: true, data: { accountId, totalCount: result.totalCount, refs } },
          { headers: { "Cache-Control": "private, no-store" } });
      }
      let ids: unknown;
      try {
        ids = JSON.parse(url.searchParams.get("ids") ?? "null");
      } catch {
        return NextResponse.json({ ok: false, code: "INVALID_DETAIL_IDS" }, { status: 400 });
      }
      if (!Array.isArray(ids) || !ids.length || ids.length > 100 || !ids.every((id) => typeof id === "string" && id.length > 0 && id.length <= 128)) {
        return NextResponse.json({ ok: false, code: "INVALID_DETAIL_IDS" }, { status: 400 });
      }
      gapIds = Array.from(new Set<string>(ids));
    }

    // 提前 304：只算数据版本，不跑分页查询。刷新「全部」时浏览器会并发回校验
    // 6 个分块，命中 304 就应该是「几十毫秒返回」，而不是每个分块先把整份
    // 余额 + 关联明细重算一遍再丢掉。
    // 放在 bounds / facets / locateDate 之后：那三种请求的 body 形状不同，
    // 不能让它们共用列表的 ETag。
    const listEtag = gapIds ? null : await detailListEtag({
      accountIds: normalizedListAccountIds,
      householdId: hidFilter.householdId ?? "",
      accountId,
      page,
      pageSize,
      sortAccountId,
      sort: url.searchParams.get("sort") ?? "",
      filters: detailFilters,
      dateRange: detailDateRange,
    });
    if ((req.headers.get("if-none-match") ?? "") === listEtag) {
      return detailNotModifiedResponse(listEtag);
    }

    const [pageData, displayBalances] = await Promise.all([
      gapIds ? { pageIds: gapIds, runningBalanceById: {}, page: 1, totalCount: gapIds.length } : queryDetailPage({
        accountIds: normalizedListAccountIds,
        householdId: scope.householdId,
        page,
        pageSize,
        sortAccountId,
        includeRunningBalances: !allCashScope,
        filters: detailFilters,
        dateRange: detailDateRange,
        sort: detailSort,
      }),
      account && !gapIds ? loadAccountDisplayBalances(scope, [account]) : null,
    ]);
    const pageRows = pageData.pageIds.length > 0
      ? await prisma.txRecord.findMany({
          where: {
            id: { in: pageData.pageIds },
            ...(gapIds ? { OR: [{ accountId }, { toAccountId: accountId, OR: [{ source: null }, { source: { not: "fx_conversion" } }] }] } : {}),
            deletedAt: null,
            ...hidFilter,
          },
          include: {
            ...entryBusinessLinkSummaryInclude,
            EntryTag: { include: { Tag: true } },
            Attachment: { select: { id: true, name: true, mimeType: true, url: true } },
            account: { include: { Institution: { select: { name: true } } } },
            toAccount: { include: { Institution: { select: { name: true } } } },
            CreditCardInstallmentPlan: { select: { sourceType: true, sourceStatementMonth: true } },
          },
        })
      : [];
    const pageRowById = new Map(pageRows.map((row) => [row.id, row]));
    const pagedEntries = pageData.pageIds
      .map((id) => pageRowById.get(id))
      .filter((entry): entry is (typeof pageRows)[number] => !!entry);

    const pageLinkedWealthIds = Array.from(new Set(pagedEntries
      .map((entry) => linkedWealthTransactionIdOf(entry))
      .filter((id): id is string => !!id)));
    const pageLinkedWealthRows = pageLinkedWealthIds.length > 0
      ? await prisma.wealthTransaction.findMany({
          where: { id: { in: pageLinkedWealthIds }, householdId: hidFilter.householdId, deletedAt: null },
          include: {
            WealthProduct: true,
            Account: { include: { Institution: { select: { name: true } } } },
            CashAccount: { include: { Institution: { select: { name: true } } } },
          },
        })
      : [];
    const linkedWealthById = new Map(pageLinkedWealthRows.map((row) => [row.id, row]));

    const pageLinkedFundIds = Array.from(new Set(pagedEntries
      .map((entry) => linkedFundTransactionIdOf(entry))
      .filter((id): id is string => !!id)));
    const pageLinkedFundRows = pageLinkedFundIds.length > 0
      ? await prisma.fundTransaction.findMany({
          where: { id: { in: pageLinkedFundIds }, householdId: hidFilter.householdId, deletedAt: null },
          include: {
            Account: true,
            CashAccount: true,
          },
        })
      : [];
    const linkedFundById = new Map(pageLinkedFundRows.map((row) => [row.id, row]));

    // 债券/逆回购存单上下文（与单条详情同一份）：列表行要带 `bondInstrumentKind`，
    // 否则明细里点逆回购借出的「编辑」会被当成普通债券，弹出债券窗。
    // 只对当前页里确实是债券的行查一次，回款状态再按存单 id 批量取一次。
    const pageBondEntryIds = pagedEntries
      .filter((entry) => entry.fundProductType === "bond")
      .map((entry) => entry.id);
    // 借出腿与回款腿都是存单行（回款行的 cashEntryId 指向自己），一起查出来；
    // 回款行再按 sourceBondTransactionId 找原存单，编辑仍落到借出腿。
    const pageBondRows = pageBondEntryIds.length > 0
      ? await prisma.bondTransaction.findMany({
          where: {
            householdId: hidFilter.householdId,
            cashEntryId: { in: pageBondEntryIds },
            deletedAt: null,
          },
          select: {
            id: true,
            accountId: true,
            cashEntryId: true,
            cashAccountId: true,
            productName: true,
            instrumentKind: true,
            action: true,
            termDays: true,
            maturityDate: true,
            sourceBondTransactionId: true,
            grossAmount: true,
          },
        })
      : [];
    const pageBondBuyRows = pageBondRows.filter((row) => row.action === FundSubtype.buy);
    const pageBondRedeemRows = pageBondRows.filter(
      (row) => row.action === FundSubtype.redeem && row.sourceBondTransactionId,
    );
    const pageBondSourceLotIds = Array.from(
      new Set(pageBondRedeemRows.map((row) => row.sourceBondTransactionId as string)),
    );
    const pageBondSourceLotRows = pageBondSourceLotIds.length > 0
      ? await prisma.bondTransaction.findMany({
          where: { id: { in: pageBondSourceLotIds }, householdId: hidFilter.householdId, deletedAt: null },
          select: {
            id: true,
            accountId: true,
            cashEntryId: true,
            cashAccountId: true,
            productName: true,
            instrumentKind: true,
            termDays: true,
            maturityDate: true,
            grossAmount: true,
          },
        })
      : [];
    const pageBondSourceLotById = new Map(pageBondSourceLotRows.map((row) => [row.id, row]));
    const pageBondRedeemedLotIds = pageBondBuyRows.length > 0
      ? new Set(
          (await prisma.bondTransaction.findMany({
            where: {
              householdId: hidFilter.householdId,
              sourceBondTransactionId: { in: pageBondBuyRows.map((row) => row.id) },
              action: FundSubtype.redeem,
              deletedAt: null,
            },
            select: { sourceBondTransactionId: true },
          }))
            .map((row) => row.sourceBondTransactionId)
            .filter((id): id is string => !!id),
        )
      : new Set<string>();
    const pageBondContextByCashEntryId = new Map<string, {
      lotId: string;
      cashEntryId: string;
      stockAccountId: string | null;
      cashAccountId: string | null;
      productName: string | null;
      instrumentKind: string | null;
      termDays: number | null;
      maturityDate: Date | null;
      redeemed: boolean;
      bondPrincipalAmount: number | null;
      sourceBondTransactionId: string | null;
      businessTransactionId: string;
    }>();
    for (const row of pageBondBuyRows) {
      if (!row.cashEntryId) continue;
      pageBondContextByCashEntryId.set(row.cashEntryId, {
        lotId: row.id,
        cashEntryId: row.cashEntryId,
        stockAccountId: row.accountId ?? null,
        cashAccountId: row.cashAccountId ?? null,
        productName: row.productName ?? null,
        instrumentKind: row.instrumentKind ?? null,
        termDays: row.termDays ?? null,
        maturityDate: row.maturityDate ?? null,
        redeemed: pageBondRedeemedLotIds.has(row.id),
        bondPrincipalAmount: toNumber(row.grossAmount),
        sourceBondTransactionId: row.instrumentKind === "repo" ? null : (row.sourceBondTransactionId ?? null),
        businessTransactionId: row.id,
      });
    }
    for (const row of pageBondRedeemRows) {
      const lot = pageBondSourceLotById.get(row.sourceBondTransactionId as string);
      if (!lot || !row.cashEntryId || !lot.cashEntryId || lot.instrumentKind !== "repo") continue;
      pageBondContextByCashEntryId.set(row.cashEntryId, {
        lotId: lot.id,
        cashEntryId: lot.cashEntryId,
        stockAccountId: lot.accountId ?? null,
        cashAccountId: lot.cashAccountId ?? null,
        productName: lot.productName ?? null,
        instrumentKind: lot.instrumentKind ?? null,
        termDays: lot.termDays ?? null,
        maturityDate: lot.maturityDate ?? null,
        redeemed: true,
        bondPrincipalAmount: toNumber(lot.grossAmount),
        sourceBondTransactionId: null,
        businessTransactionId: lot.id,
      });
    }
    for (const row of pageBondRows) {
      if (!row.cashEntryId || pageBondContextByCashEntryId.has(row.cashEntryId)) continue;
      pageBondContextByCashEntryId.set(row.cashEntryId, {
        lotId: row.id,
        cashEntryId: row.cashEntryId,
        stockAccountId: row.accountId ?? null,
        cashAccountId: row.cashAccountId ?? null,
        productName: row.productName ?? null,
        instrumentKind: row.instrumentKind ?? null,
        termDays: row.termDays ?? null,
        maturityDate: row.maturityDate ?? null,
        redeemed: row.action === FundSubtype.redeem,
        bondPrincipalAmount: toNumber(row.grossAmount),
        sourceBondTransactionId: row.sourceBondTransactionId ?? null,
        businessTransactionId: row.id,
      });
    }
    // 备注给存单借出腿自己的（回款行的「到期自动回款」不能回填到存单）。
    const pageBondLendEntryIds = Array.from(
      new Set(Array.from(pageBondContextByCashEntryId.values()).map((context) => context.cashEntryId)),
    );
    const pageBondLendNoteById = new Map(
      (pageBondLendEntryIds.length > 0
        ? await prisma.txRecord.findMany({
            where: { id: { in: pageBondLendEntryIds }, ...hidFilter },
            select: { id: true, note: true },
          })
        : []
      ).map((row) => [row.id, row.note ?? ""]),
    );
    const pageEntryIds = pagedEntries.map((entry) => entry.id);
    const pagePropertyLinkByCashEntryId = new Map(
      (pageEntryIds.length > 0
        ? await prisma.propertyTransaction.findMany({
            where: {
              householdId: hidFilter.householdId,
              cashEntryId: { in: pageEntryIds },
              deletedAt: null,
            },
            select: { cashEntryId: true, accountId: true, propertyAssetId: true },
          })
        : []
      )
        .filter((row): row is { cashEntryId: string; accountId: string; propertyAssetId: string } => !!row.cashEntryId)
        .map((row) => [row.cashEntryId, row]),
    );

    const entries = pagedEntries.map((e) => {
      const linkedWealthId = linkedWealthTransactionIdOf(e);
      const linkedWealth = linkedWealthId ? linkedWealthById.get(linkedWealthId) ?? null : null;
      const linkedFundId = linkedFundTransactionIdOf(e);
      const linkedFund = linkedFundId ? linkedFundById.get(linkedFundId) ?? null : null;
      const linkedStockTransaction = linkedStockTransactionOf(e);
      const linkedExchangeFundTransaction = linkedExchangeFundTransactionOf(e);
      const bondContext = pageBondContextByCashEntryId.get(e.id) ?? null;
      return ({
      id: e.id,
      date: formatDateUtc(e.date),
      postedAt: toDateOnlyLocal(e.postedAt),
      createdAt: e.createdAt?.toISOString?.() ?? null,
      updatedAt: e.updatedAt?.toISOString?.() ?? null,
      entryOrigin: e.entryOrigin ?? null,
      // 合并还款批次：同一批转账共用一个 id，前端把被还款账户那侧的几笔折成一行。
      transferGroupId: e.transferGroupId ?? null,
      dayOrder: e.dayOrder,
      amount: toNumber(e.amount),
      currency: e.currency ?? e.account?.currency ?? e.toAccount?.currency ?? "CNY",
      runningBalance: pageData.runningBalanceById[e.id] ?? null,
      type: e.type,
      categoryId: e.categoryId,
      categoryName: e.categoryName,
      accountId: e.accountId,
      accountName: accountDisplayName(e.account, e.accountName),
      accountKind: e.account?.kind ?? null,
      accountLiabilityDirection: e.account?.liabilityDirection ?? null,
      accountIsSettlementAccount: isSettlementLiabilityAccountForDetail(e.account),
      accountInstitutionName: e.account?.Institution?.name ?? "",
      counterpartyInstitutionId: e.counterpartyInstitutionId ?? null,
      counterpartyInstitutionName: e.counterpartyInstitutionName ?? null,
      originalCurrency: e.originalCurrency ?? null,
      originalAmount: e.originalAmount == null ? null : toNumber(e.originalAmount),
      voucherAmount: e.voucherAmount == null ? null : toNumber(e.voucherAmount),
      locationId: e.locationId ?? null,
      locationName: e.locationName ?? null,
      // 对账锁定 + 余额锚点：RSC 直出与客户端分页取数必须给同款形状，
      // 否则客户端翻页/刷新后锁标记会凭空消失（行上的锁图标就靠这两个字段判断）。
      reconciledAt: e.reconciledAt?.toISOString?.() ?? null,
      reconciledBalance: e.reconciledBalance == null ? null : toNumber(e.reconciledBalance),
      toAccountId: e.toAccountId,
      toAccountName: accountDisplayName(e.toAccount, e.toAccountName),
      toAccountKind: e.toAccount?.kind ?? null,
      toAccountLiabilityDirection: e.toAccount?.liabilityDirection ?? null,
      toAccountIsSettlementAccount: isSettlementLiabilityAccountForDetail(e.toAccount),
      toAccountInstitutionName: e.toAccount?.Institution?.name ?? "",
      note: e.note,
      toNote: e.toNote,
      fundSubtype: e.fundSubtype,
      fundCode: e.fundCode,
      fundName: e.fundName,
      wealthProductId: e.wealthProductId ?? null,
      depositProductId: e.depositProductId ?? null,
      insuranceProductId: e.insuranceProductId ?? null,
      insuranceAction: e.insuranceAction ?? null,
      insuranceProductName: e.insuranceProductName ?? e.fundName ?? null,
    principalAmount: e.principalAmount ? toNumber(e.principalAmount) : null,
    interestAmount: e.interestAmount ? toNumber(e.interestAmount) : null,
    feeAmount: e.feeAmount ? toNumber(e.feeAmount) : null,
    realizedProfit: e.realizedProfit ? toNumber(e.realizedProfit) : null,
      fundProductType: e.fundProductType,
      metalTypeId: e.metalTypeId ?? null,
      metalTypeName: e.metalTypeName ?? null,
      metalUnitId: e.metalUnitId ?? null,
      metalUnitName: e.metalUnitName ?? null,
      metalQuantity: e.metalQuantity ? toNumber(e.metalQuantity) : null,
      metalUnitPrice: e.metalUnitPrice ? toNumber(e.metalUnitPrice) : null,
      metalFee: e.metalFee ? toNumber(e.metalFee) : null,
      fundNav: e.fundNav ? toNumber(e.fundNav) : null,
      depositAnnualRate: e.depositAnnualRate ? toNumber(e.depositAnnualRate) : null,
      depositInterest: e.depositInterest ? toNumber(e.depositInterest) : null,
      depositSourceEntryId: e.depositSourceEntryId ?? null,
      depositMaturityAction: e.depositMaturityAction ?? null,
      depositInterestPayoutFrequency: e.depositInterestPayoutFrequency ?? null,
      depositInterestCalcBasis: e.depositInterestCalcBasis ?? null,
      propertyAssetId: pagePropertyLinkByCashEntryId.get(e.id)?.propertyAssetId ?? null,
      propertyAssetAccountId: pagePropertyLinkByCashEntryId.get(e.id)?.accountId ?? null,
      fundSourceEntryId: e.fundSourceEntryId ?? null,
      fundUnits: e.fundUnits ? toNumber(e.fundUnits) : null,
      fundFee: e.fundFee ? toNumber(e.fundFee) : null,
      fundConfirmDate: e.fundConfirmDate ? formatDateUtc(e.fundConfirmDate) : null,
      fundArrivalDate: e.fundArrivalDate ? formatDateUtc(e.fundArrivalDate) : null,
      fundArrivalAmount: e.fundArrivalAmount ? toNumber(e.fundArrivalAmount) : null,
      creditCardInstallmentPlanId: e.creditCardInstallmentPlanId,
      installmentNo: e.installmentNo,
      installmentTotal: e.installmentTotal,
      installmentPrincipal: e.installmentPrincipal ? toNumber(e.installmentPrincipal) : null,
      installmentInterest: e.installmentInterest ? toNumber(e.installmentInterest) : null,
      installmentRole: e.installmentRole,
      installmentSourceType: e.CreditCardInstallmentPlan?.sourceType ?? null,
      installmentSourceStatementMonth: e.CreditCardInstallmentPlan?.sourceStatementMonth ?? null,
      source: e.source,
      ...(bondContext ? {
        bondInstrumentKind: bondContext.instrumentKind,
        bondTransactionId: bondContext.lotId,
        bondEditEntryId: bondContext.cashEntryId,
        bondStockAccountId: bondContext.stockAccountId,
        bondCashAccountId: bondContext.cashAccountId,
        bondUserNote: bondContext.instrumentKind === "repo"
          ? stripRepoNotePrefix(
              pageBondLendNoteById.get(bondContext.cashEntryId) ?? "",
              bondContext.productName,
            )
          : null,
        bondRedeemed: bondContext.redeemed,
        bondTermDays: bondContext.termDays,
        bondMaturityDate: bondContext.maturityDate ? formatDateUtc(bondContext.maturityDate) : null,
        bondPrincipalAmount: bondContext.bondPrincipalAmount,
        sourceBondTransactionId: bondContext.sourceBondTransactionId,
        businessTransactionId: bondContext.businessTransactionId,
      } : {}),
      ...buildEntryBusinessLinkSummary(e),
      ...(linkedWealth ? linkedWealthDetailFields(e, linkedWealth) : {}),
      ...(!linkedWealth && linkedFund ? linkedFundDetailFields(e, linkedFund) : {}),
      ...(linkedStockTransaction ? linkedStockDetailFields(linkedStockTransaction) : {}),
      ...(linkedExchangeFundTransaction ? linkedExchangeFundDetailFields(linkedExchangeFundTransaction) : {}),
      attachments: mapEntryAttachments(e),
      entryTags: mapEntryTags(e),
    });
    });
    if (listEtag === null) {
      return NextResponse.json({ ok: true, data: { accountId, entries: entries.map(pickListEntryFields) } },
        { headers: { "Cache-Control": "private, no-store" } });
    }
    const accountDisplayBalance = displayBalances?.balanceByAccountId.get(accountId) ?? 0;

    // 列表响应带 ETag：同一账户 + 同一范围/筛选/排序/页码，数据没变就回 304，
    // 浏览器直接拿本地那份（「全部」一次十几 MB，省下的是整份 SQL 重算 + 传输）。
    // ETag 已在上面（跑分页查询之前）算好，这里直接复用，两处口径必须完全相同。
    return detailCacheResponse(req, listEtag, () => NextResponse.json({
      ok: true,
      data: {
        accountId: allCashScope ? ALL_CASH_DETAIL_SCOPE_ID : account!.id,
        accountBalance: accountDisplayBalance,
        totalCount: pageData.totalCount,
        page: pageData.page,
        pageSize,
        entries: entries.map(pickListEntryFields),
      },
    }));
  } catch (err) {
    console.error("GET /api/v1/transactions/detail error:", err);
    return NextResponse.json({ ok: false, code: "INTERNAL_ERROR", error: "服务器错误" }, { status: 500 });
  }
}

/* ────────────────── POST (CREATE) ────────────────── */

/**
 * POST /api/v1/transactions/detail
 * Creates a transaction record
 *
 * Body (JSON):
 *   type: "expense" | "income" | "advance" | "transfer" | "investment"
 *   date: string (YYYY-MM-DD)
 *   postedAt?: string (YYYY-MM-DD; expense/income only, defaults to date)
 *   amount: number (advance: positive means paid on behalf of counterparty; negative means counterparty returned money)
 *   accountId: string
 *   categoryId?: string
 *   categoryName?: string
 *   toAccountId?: string (transfer; fund and deposit targets must use their specialized transaction payloads)
 *   toAccountName?: string
 *   note?: string
 *   tagIds?: string[]
 *   --- investment fields ---
 *   fundCode?: string
 *   fundName?: string
 *   wealthProductId?: string
 *   depositProductId?: string
 *   fundProductType?: "fund" | "money" | "wealth" | "deposit" | "metal"
 *   fundSubtype?: "buy" | "redeem" | "dividend_reinvest" | "dividend_cash" | "regular_invest" | "switch_in" | "switch_out" | "buy_failed"
 *   fundNav?: number
 *   fundUnits?: number
 *   fundFee?: number
 *   fundConfirmDate?: string (YYYY-MM-DD)
 *   fundArrivalDate?: string (YYYY-MM-DD)
 *   fundArrivalAmount?: number
 *   cashAccountId?: string
 *   counterpartyInstitutionId?: string (expense/income uses bank/payment institution id; advance uses Counterparty.id or legacy Institution.id)
 *   entryKind?: "transfer" | "liability" (transfer request metadata; not persisted)
 *   source?: string
 *
 * Response: { ok: true, data: { id, ... } } | { ok: false, code, error }
 */
export async function POST(req: Request) {
  try {
    const ctx = await getApiHouseholdScope(req);
    const body = await req.json().catch(() => null) as Record<string, unknown> | null;
    if (!body) {
      return NextResponse.json({ ok: false, code: "INVALID_REQUEST_BODY", error: "无效的请求体" }, { status: 400 });
    }

    const type = String(body.type ?? "").trim();
    const entryKind = parseTransferEntryKind(body.entryKind);
    const requestedSource = String(body.source ?? "").trim() || null;
    const dateStr = String(body.date ?? "").trim();
    const amountRaw = parseMoney(body.amount);
    const amountAbs = Math.abs(amountRaw);
    const note = String(body.note ?? "").trim();
    const toNote = String(body.toNote ?? "").trim();
    const counterpartyInstitutionId = String(body.counterpartyInstitutionId ?? "").trim();
    const tagIdsRaw = body.tagIds;
    const tagIds: string[] = Array.isArray(tagIdsRaw)
      ? tagIdsRaw.filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];

    const date = parseDateTimeInputToUtc(dateStr) ?? new Date();
    const postedAt = resolvePostedAtUtc(date, toDateOrNull(body.postedAt));
    const { householdId } = ctx;

    // Accounts involved in this transaction: used to track usage frequency so
    // entry forms can order account selectors by most-used-first.
    const earlyFundSubtypeForCreate = String(body.fundSubtype ?? body.subtype ?? "").trim();
    const usageAccountIds = [
      String(body.accountId ?? "").trim(),
      String(body.toAccountId ?? "").trim(),
      earlyFundSubtypeForCreate === FundSubtype.dividend_reinvest ? "" : String(body.cashAccountId ?? "").trim(),
    ].filter(Boolean);

    const earlyFundUnitsForCreate = parseMoney(body.fundUnits);
    const allowsZeroAmountInvestment =
      type === "investment" &&
      earlyFundSubtypeForCreate === FundSubtype.dividend_reinvest &&
      earlyFundUnitsForCreate > 0;
    if (!amountAbs && !allowsZeroAmountInvestment && !allowsZeroPostedAmountFx(body, type)) {
      return NextResponse.json({ ok: false, code: "INVALID_AMOUNT", error: "金额不正确" }, { status: 400 });
    }

    let createdId: string | undefined;
    let createdCashEntryId: string | undefined;
    let createdFundTransactionId: string | undefined;
    let createdPlanId: string | undefined;
    let changedInvestment = false;
    const createdBalanceEntryIds: string[] = [];
    const balanceChanges: EntryBalanceChange[] = [];

    if (type === "advance") {
      const accountId = String(body.accountId ?? "").trim();
      const categoryId = String(body.categoryId ?? "").trim();
      const categoryName = String(body.categoryName ?? "").trim();
      const preferredAdvanceAccountId = String(body.advanceAccountId ?? "").trim();
      if (!accountId || !counterpartyInstitutionId) {
        return NextResponse.json({ ok: false, code: "MISSING_ACCOUNT_OR_COUNTERPARTY", error: !accountId ? "请选择资金账户" : "请选择往来对象" }, { status: 400 });
      }
      const posting = await resolveMultiCurrencyPostingAccount({
        householdId, accountId, currency: String(body.currency ?? "").trim() || null,
      });
      if (!posting.ok) throw new DetailValidationError(posting.code, posting.error);
      await prisma.$transaction(async (tx) => {
        const [acc, cat] = await Promise.all([
          tx.account.findFirst({ where: { id: posting.account.id, householdId } }),
          resolveCategorySnapshot(tx, householdId, { categoryId, categoryName, type: "advance" }),
        ]);
        if (!acc) throw new Error("账户不存在");
        if (!isAdvanceFundingAccount(acc)) throw new Error("贷款、定期存款、基金/股票持仓和理财账户不能用于代付记账");
        const resolvedAdvance = await resolveOrCreateAdvanceAccount(tx, {
          householdId,
          cashAccountId: acc.id,
          liabilityObjectId: counterpartyInstitutionId,
          preferredAccountId: preferredAdvanceAccountId,
        });
        const transfer = resolveAdvanceTransfer({ amount: amountRaw, cashAccount: acc, advanceAccount: resolvedAdvance.account });
        const statementMonth = transferEntryStatementMonth(date, transfer.fromAccount, transfer.toAccount);
        const created = await tx.txRecord.create({
          data: {
            householdId,
            accountId: transfer.fromAccount.id,
            accountName: transfer.fromAccount.name,
            toAccountId: transfer.toAccount.id,
            toAccountName: transfer.toAccount.name,
            categoryId: cat?.id ?? null,
            categoryName: cat?.name ?? null,
            counterpartyInstitutionId: resolvedAdvance.objectId,
            counterpartyInstitutionName: resolvedAdvance.objectName,
            amount: transfer.transferAmount,
            currency: acc.currency,
            type: TransactionType.transfer,
            date,
            statementMonth,
            source: "advance",
            note: note || transfer.defaultNote,
          },
        });
        createdId = created.id;
        createdBalanceEntryIds.push(created.id);
        await attachEntryTags({ tx, entryId: created.id, householdId, tagIds });
      });
    } else if (type === "transfer") {
      const fromAccountId = String(body.fromAccountId ?? body.accountId ?? "").trim();
      const toAccountId = String(body.toAccountId ?? "").trim();
      if (!fromAccountId || !toAccountId) {
        return NextResponse.json({ ok: false, code: "MISSING_TRANSFER_ACCOUNTS", error: "转账需要选择转出/转入账户" }, { status: 400 });
      }
      if (fromAccountId === toAccountId) {
        return NextResponse.json({ ok: false, code: "SAME_TRANSFER_ACCOUNTS", error: "转出/转入账户不能相同" }, { status: 400 });
      }

      await prisma.$transaction(async (tx) => {
        const [initialFromAcc, initialToAcc] = await Promise.all([
          tx.account.findUnique({ where: { id: fromAccountId }, include: { Institution: true } }),
          tx.account.findUnique({ where: { id: toAccountId }, include: { Institution: true } }),
        ]);
        if (!initialFromAcc || !initialToAcc) throw new Error("账户不存在");
        // 入账币种：多币种资金账户按选定币种解析/建立子户；非信用卡多币种之间转账
        // 转出账户也按交易币种落到对应子户，两边同币种直接划转（不记入账金额）。
        const arrival = await resolveTransferArrivalAccount({
          householdId,
          fromAccountId,
          toAccountId,
          fromCurrency: initialFromAcc.currency,
          fromAccountKind: initialFromAcc.kind,
          fromAllowForeignCurrency: initialFromAcc.allowForeignCurrency,
          fromIsAggregate: initialFromAcc.isAggregate,
          fromParentId: initialFromAcc.parentId,
          fromCurrencyOverride: body.fromCurrency == null ? null : String(body.fromCurrency),
          paidAmountAbs: amountAbs,
          arrivalCurrency: body.arrivalCurrency == null ? null : String(body.arrivalCurrency),
          fundArrivalAmount: parseMoney(body.fundArrivalAmount),
        });
        if (!arrival.ok) throw transferArrivalError(arrival);
        const fromAcc = arrival.fromAccountId === initialFromAcc.id
          ? initialFromAcc
          : await tx.account.findUnique({ where: { id: arrival.fromAccountId }, include: { Institution: true } });
        if (!fromAcc) throw new Error("账户不存在");
        const toAcc = arrival.toAccountId === initialToAcc.id
          ? initialToAcc
          : await tx.account.findUnique({ where: { id: arrival.toAccountId }, include: { Institution: true } });
        if (!toAcc) throw new Error("账户不存在");
        const transferValidation = validateTransferAccounts({
          fromAcc,
          toAcc,
          entryKind,
          existing: requestedSource || note ? { source: requestedSource, note } : null,
          allowCrossCurrencyToMultiCurrency: true,
        });
        if (!transferValidation.ok) {
          throw new DetailValidationError("TRANSFER_ACCOUNTS_NOT_ALLOWED", transferValidation.error);
        }
        const { liabilityMode, transferCurrency } = transferValidation;
        const signedTransferAmount = liabilityMode === "collect_in" ? amountAbs : -amountAbs;
        const transferSource = transferSourceFor({ liabilityMode, canPreserveUnchangedSource: false });

        const transferStatementMonth = transferEntryStatementMonth(date, fromAcc, toAcc);
        const transferCategory = liabilityMode
          ? await ensureSettlementTransferCategory(tx, householdId)
          : isCreditCardRepaymentTransfer({
              type: TransactionType.transfer,
              accountKind: fromAcc.kind,
              toAccountKind: toAcc.kind,
            })
            ? await resolveCreditCardRepaymentCategory(tx, householdId)
            : null;
        const duplicate = await findRecentManualTransactionDuplicate(tx, {
          householdId,
          type: TransactionType.transfer,
          date,
          accountId: fromAcc.id,
          toAccountId: toAcc.id,
          amount: signedTransferAmount,
          categoryId: transferCategory?.id ?? null,
          note,
          source: transferSource,
        });
        if (duplicate) {
          createdId = duplicate.id;
          return;
        }

        const created = await createPlainLedgerEntry(tx, {
          householdId,
          type: TransactionType.transfer,
          date,
          amount: signedTransferAmount,
          account: fromAcc,
          toAccount: toAcc,
          category: transferCategory,
          note: note || null,
          currency: transferCurrency,
          source: transferSource,
          statementMonth: transferStatementMonth,
          extra: {
            toNote: (toNote || note) || null,
            principalAmount: liabilityMode ? amountAbs : null,
            interestAmount: liabilityMode ? 0 : null,
            feeAmount: liabilityMode ? 0 : null,
            fundArrivalAmount: arrival.fundArrivalAmount,
          },
        });
        createdId = created.id;
        createdBalanceEntryIds.push(created.id);

        await attachEntryTags({ tx, entryId: created.id, householdId, tagIds });
      });

    } else if (type === "expense") {
      const accountId = String(body.accountId ?? "").trim();
      const categoryId = String(body.categoryId ?? "").trim();
      const categoryName = String(body.categoryName ?? "").trim();
      const counterpartyInstitution = counterpartyInstitutionId
        ? await prisma.institution.findFirst({
            where: { id: counterpartyInstitutionId, householdId, type: { in: [...INCOME_EXPENSE_INSTITUTION_TYPES] } },
          })
        : null;
      if (counterpartyInstitutionId && !counterpartyInstitution) {
        return NextResponse.json({ ok: false, code: "INVALID_COUNTERPARTY_INSTITUTION", error: "收支对向方不能选择往来人员、往来组织或家庭成员" }, { status: 400 });
      }

      const posting = await resolveMultiCurrencyPostingAccount({
        householdId, accountId, currency: String(body.currency ?? "").trim() || null,
      });
      if (!posting.ok) throw new DetailValidationError(posting.code, posting.error);
      await prisma.$transaction(async (tx) => {
        const [acc, cat] = await Promise.all([
          tx.account.findFirst({ where: { id: posting.account.id, householdId }, include: { Institution: true } }),
          resolveCategorySnapshot(tx, householdId, { categoryId, categoryName, type: "expense" }),
        ]);
        if (!acc) throw new Error("账户不存在");
        if (!isIncomeExpensePostingAllowed(acc, cat?.name ?? null, "expense")) {
          throw new Error("贷款、定期存款、基金/股票持仓和理财账户不能用于普通收支记账");
        }

        const statementMonth = plainEntryStatementMonth(acc, type, date, postedAt);
        const duplicate = await findRecentManualTransactionDuplicate(tx, {
          householdId,
          type: TransactionType.expense,
          date,
          accountId: acc.id,
          amount: amountRaw,
          categoryId: cat?.id ?? null,
          note,
        });
        if (duplicate) {
          createdId = duplicate.id;
          return;
        }

        const created = await createPlainLedgerEntry(tx, {
          householdId,
          type: TransactionType.expense,
          date,
          postedAt,
          amount: amountRaw,
          account: acc,
          currency: posting.currency,
          category: cat,
          counterpartyInstitution,
          note: note || null,
          statementMonth,
        });
        createdId = created.id;
        createdBalanceEntryIds.push(created.id);

        if (counterpartyInstitution && note) {
          await upsertStatementInstitutionRuleFromUserEdit(tx, {
            householdId,
            institutionId: counterpartyInstitution.id,
            institutionName: counterpartyInstitution.name,
            keyword: note,
            transactionType: "expense",
            source: "user_transaction_institution_edit",
          });
        }
        await attachEntryTags({ tx, entryId: created.id, householdId, tagIds });
      });

    } else if (type === "income") {
      const accountId = String(body.accountId ?? "").trim();
      const categoryId = String(body.categoryId ?? "").trim();
      const categoryName = String(body.categoryName ?? "").trim();
      const depositLotId = String(body.depositSourceEntryId ?? "").trim();
      const requestedIncomeCurrency = String(body.currency ?? "").trim().toUpperCase() || null;
      if (depositLotId && (!accountId || !(await depositLotBelongsToAccount({ householdId, accountId, lotId: depositLotId })))) {
        return NextResponse.json(
          { ok: false, code: "DEPOSIT_LOT_NOT_FOUND", error: "Deposit lot does not belong to the selected account" },
          { status: 400 },
        );
      }
      const postingAccount = accountId
        ? await prisma.account.findFirst({ where: { id: accountId, householdId }, select: { kind: true, investProductType: true, currency: true } })
        : null;
      if (postingAccount && isDepositAccount(postingAccount) && !depositLotId) {
        return NextResponse.json(
          { ok: false, code: "DEPOSIT_LOT_REQUIRED", error: "Deposit account income must be linked to a deposit lot" },
          { status: 400 },
        );
      }
      // 多币种资金账户：外币收入自动懒升级并落到对应币种子户；改为本币后直接拒绝。
      let resolvedIncomeAccountId = accountId;
      if (postingAccount) {
        const preIncomeLot = depositLotId
          ? await prisma.txRecord.findUnique({ where: { id: depositLotId }, select: { currency: true } })
          : null;
        const desiredIncomeCurrency = preIncomeLot?.currency
          ? normalizeCurrency(preIncomeLot.currency)
          : (requestedIncomeCurrency ?? normalizeCurrency(postingAccount.currency ?? "CNY"));
        const resolvedIncome = await resolveMultiCurrencyPostingAccount({
          householdId,
          accountId,
          currency: desiredIncomeCurrency,
        });
        if (!resolvedIncome.ok) {
          throw new DetailValidationError(resolvedIncome.code, resolvedIncome.error);
        }
        resolvedIncomeAccountId = resolvedIncome.account.id;
      }
      const counterpartyInstitution = counterpartyInstitutionId
        ? await prisma.institution.findFirst({
            where: { id: counterpartyInstitutionId, householdId, type: { in: [...INCOME_EXPENSE_INSTITUTION_TYPES] } },
          })
        : null;
      if (counterpartyInstitutionId && !counterpartyInstitution) {
        return NextResponse.json({ ok: false, code: "INVALID_COUNTERPARTY_INSTITUTION", error: "收支对向方不能选择往来人员、往来组织或家庭成员" }, { status: 400 });
      }

      await prisma.$transaction(async (tx) => {
        const [acc, cat, incomeLot] = await Promise.all([
          resolvedIncomeAccountId
            ? tx.account.findUnique({ where: { id: resolvedIncomeAccountId }, include: { Institution: true } })
            : Promise.resolve(null),
          resolveCategorySnapshot(tx, householdId, { categoryId, categoryName, type: "income" }),
          depositLotId
            ? tx.txRecord.findUnique({ where: { id: depositLotId }, select: { currency: true } })
            : Promise.resolve(null),
        ]);

        // Income currency: deposit interest inherits the certificate currency; otherwise
        // the explicitly selected transaction currency wins, falling back to the posting
        // account. Without this the row stored a null currency and the detail table showed
        // every income as CNY (user report 2026-10-18).
        const incomeCurrency = incomeLot?.currency
          ? normalizeCurrency(incomeLot.currency)
          : (acc && supportsMultiCurrencyHierarchy(acc.kind) && requestedIncomeCurrency
              ? requestedIncomeCurrency
              : (acc ? normalizeCurrency(acc.currency) : undefined));

        const statementMonth = plainEntryStatementMonth(acc, type, date, postedAt);
        if (acc && !isIncomeExpensePostingAllowed(acc, cat?.name ?? null, "income")) {
          throw new Error("贷款、定期存款、基金/股票持仓和理财账户不能用于普通收支记账");
        }
        if (acc) {
          const duplicate = await findRecentManualTransactionDuplicate(tx, {
            householdId,
            type: TransactionType.income,
            date,
            accountId: acc.id,
            amount: amountRaw,
            categoryId: cat?.id ?? null,
            note,
          });
          if (duplicate) {
            createdId = duplicate.id;
            return;
          }
        }

        const created = await createPlainLedgerEntry(tx, {
          householdId,
          type: TransactionType.income,
          date,
          postedAt,
          amount: amountRaw,
          account: acc,
          category: cat,
          counterpartyInstitution,
          note: note || undefined,
          currency: incomeCurrency,
          statementMonth,
          extra: { depositSourceEntryId: depositLotId || undefined },
        });
        createdId = created.id;
        createdBalanceEntryIds.push(created.id);

        if (counterpartyInstitution && note) {
          await upsertStatementInstitutionRuleFromUserEdit(tx, {
            householdId,
            institutionId: counterpartyInstitution.id,
            institutionName: counterpartyInstitution.name,
            keyword: note,
            transactionType: "income",
            source: "user_transaction_institution_edit",
          });
        }
        await attachEntryTags({ tx, entryId: created.id, householdId, tagIds });
      });

    } else if (type === "investment") {
      changedInvestment = true;
      const accountId = String(body.accountId ?? "").trim();
      const subtype = String(body.fundSubtype ?? body.subtype ?? "buy").trim();
      let fundCode = String(body.fundCode ?? "").trim() || null;
      const fundProductType = String(body.fundProductType ?? body.productType ?? "").trim() || null;
      const metalTypeIdInput = String(body.metalTypeId ?? "").trim();
      const metalUnitIdInput = String(body.metalUnitId ?? "").trim();
      const metalQuantityRaw = parseMoney(body.metalQuantity ?? body.fundUnits);
      const metalUnitPriceRaw = parseMoney(body.metalUnitPrice ?? body.fundNav);
      const metalFeeRaw = parseMoney(body.metalFee ?? body.fundFee);
      const fundUnitsRaw = parseMoney(body.fundUnits);
      const fundNavRaw = parseMoney(body.fundNav);
      const depositAnnualRateRaw = parseMoney(body.depositAnnualRate);
      const depositInterestRaw = parseMoney(body.depositInterest);
      const fundFeeRaw = parseMoney(body.fundFee);
      const fundConfirmDateStr = String(body.fundConfirmDate ?? "").trim();
      const fundArrivalDateStr = String(body.fundArrivalDate ?? "").trim();
      const fundArrivalAmountRaw = parseMoney(body.fundArrivalAmount);
      const buyResultStatus = String(body.buyResultStatus ?? "normal").trim();
      const refundAmountRaw = parseMoney(body.refundAmount);
      const refundDateStr = String(body.refundDate ?? "").trim();
      const depositSourceEntryId = String(body.depositSourceEntryId ?? "").trim() || null;
      const cashAccountIdInput = String(body.cashAccountId ?? "").trim() || null;
      const fundConfirmDate = fundConfirmDateStr ? parseDateTimeInputToUtc(fundConfirmDateStr) : null;
      const fundArrivalDate = fundArrivalDateStr ? parseDateTimeInputToUtc(fundArrivalDateStr) : null;
      const fundArrivalAmount = fundArrivalAmountRaw > 0 ? fundArrivalAmountRaw : null;
      const refundAmount = refundAmountRaw > 0 ? Math.abs(refundAmountRaw) : null;
      const refundDate = refundDateStr ? dateFromYmd(refundDateStr) : null;
      const fundUnits = fundUnitsRaw > 0 ? fundUnitsRaw : null;
      const fundNav = fundNavRaw > 0 ? fundNavRaw : null;
      const fundFee = fundFeeRaw > 0 ? fundFeeRaw : null;
      const metalQuantity = metalQuantityRaw > 0 ? metalQuantityRaw : fundUnits;
      const metalUnitPrice = metalUnitPriceRaw > 0 ? metalUnitPriceRaw : fundNav;
      const metalFee = metalFeeRaw > 0 ? metalFeeRaw : null;
      const depositAnnualRate = depositAnnualRateRaw > 0 ? depositAnnualRateRaw : null;
      const depositInterest = depositInterestRaw >= 0 ? depositInterestRaw : null;

      if (!fundCode && note) {
        const codeMatch = note.match(/\b(\d{6})\b/);
        if (codeMatch) fundCode = codeMatch[1];
      }

      const fundNameInput = String(body.fundName ?? "").trim();
      const profileFundDisplayName = fundCode ? await resolveFundName(fundCode, { householdId }) : null;
      const inputFundDisplayName = fundCode ? normalizeFundDisplayName(fundCode, fundNameInput) : fundNameInput || null;
      const effectiveFundDisplayName = profileFundDisplayName ?? inputFundDisplayName;
      const wealthProductIdInput = String(body.wealthProductId ?? "").trim();
      const depositProductIdInput = String(body.depositProductId ?? "").trim();
      // 债券走债券专用落库路径（BondProduct + bond_transactions，买入行即存单），
      // 不复用理财拆账。
      if (fundProductType === "bond") {
        const created = await createBondEntry(bondEntryInputFromFormData(formDataFromJsonBody(body), householdId));
        const data = await loadApiDetailRecord(created.cashEntryId);
        await touchAccountUsage(usageAccountIds);
        await saveCreatedEntryUndo(prisma, ctx, [created.cashEntryId], "create", "新增明细");
        return NextResponse.json({ ok: true, data: data ?? { id: created.cashEntryId } });
      }
      if (fundProductType === "wealth" || fundProductType === "advisor") {
        const created = await createSplitWealthTransactionFromBody(body, householdId, tagIds);
        const data = await loadApiDetailRecord(created.cashEntryId);
        await touchAccountUsage(usageAccountIds);
        await saveCreatedEntryUndo(prisma, ctx, [created.cashEntryId], "create", "新增明细");
        return NextResponse.json({ ok: true, data: data ?? { id: created.cashEntryId } });
      }
      let insuranceProductId = String(body.insuranceProductId ?? "").trim() || null;
      const insuranceProductMasterId = String(body.insuranceProductMasterId ?? "").trim() || null;
      const ownerGroupId = String(body.ownerGroupId ?? "").trim() || null;
      const openingSourceRequested = String(body.source ?? "").trim() === "opening";
      const createInsurancePremiumPlan =
        !openingSourceRequested &&
        body.createInsurancePremiumPlan !== false &&
        body.createPremiumPlan !== false &&
        body.skipPlanCreation !== true;
      const backfillInsurancePremiumRecords =
        !openingSourceRequested && (
          body.insurancePremiumBackfillPastRecords === true ||
          body.backfillPastInsurancePremiumRecords === true
        );
      const skipDuplicateInsurancePremiumDate = body.skipDuplicateInsurancePremiumDate === true;

      const redeemLike = subtype === "redeem" || subtype === "switch_out";
      const validSubtypes = Object.values(FundSubtype);
      const fundSubtypeValue: FundSubtype = validSubtypes.includes(subtype as FundSubtype)
        ? (subtype as FundSubtype)
        : FundSubtype.buy;

      const isDividendCash = fundSubtypeValue === FundSubtype.dividend_cash;
      const isDividendReinvest = fundSubtypeValue === FundSubtype.dividend_reinvest;

      const sourceValue =
        fundProductType === "deposit"
          ? "deposit"
          : isDividendReinvest
            ? "dividend"
            : (String(body.source ?? "manual").trim() || "manual");
      let finalFundSubtype: FundSubtype = isDividendReinvest ? FundSubtype.buy : fundSubtypeValue;
      const isOpeningEntry = sourceValue === "opening";
      const isInsurance = sourceValue === "insurance" || (
        isOpeningEntry &&
        (Boolean(body.insuranceAction) || Boolean(insuranceProductId) || Boolean(insuranceProductMasterId))
      );
      const insuranceActionForEntry = isInsurance
        ? normalizeInsuranceAction(body.insuranceAction, redeemLike ? "refund" : "premium")
        : null;
      const insuranceCashInAction =
        isInsurance && (insuranceActionForEntry === "refund" || insuranceActionForEntry === "dividend" || insuranceActionForEntry === "maturity");
      if (isInsurance) {
        finalFundSubtype = insuranceCashInAction ? FundSubtype.redeem : FundSubtype.buy;
      }
      if (!accountId && fundProductType !== "deposit" && fundProductType !== "wealth" && fundProductType !== "advisor" && !isInsurance) {
        return NextResponse.json({ ok: false, code: "ACCOUNT_REQUIRED", error: "请选择账户" }, { status: 400 });
      }
      if (isInsurance && !insuranceProductId && !insuranceProductMasterId && !ownerGroupId && !String(body.policyholderPersonId ?? "").trim()) {
        return NextResponse.json({ ok: false, code: "POLICYHOLDER_REQUIRED", error: "请选择投保人" }, { status: 400 });
      }

      let finalInvestmentAccId = "";
      let scheduledInsurancePremiumPlanId: string | null = null;
      await prisma.$transaction(async (tx) => {
        let resolvedInsuranceProductName: string | null = null;
        let insuranceProductForPlan: {
          id: string;
          name: string;
          accountId: string;
          premiumFrequencyMonths: number | null;
          premiumAmount: unknown;
          paymentTermYears: unknown;
          startDate: Date | null;
        } | null = null;
        let investAcc =
          fundProductType === "deposit"
            ? await resolveOrCreateDepositAccount(tx, {
                householdId,
                requestedAccountId: accountId || null,
                cashAccountId: cashAccountIdInput,
                fundName: fundNameInput || note || null,
              })
            : (fundProductType === "wealth" || fundProductType === "advisor") && finalFundSubtype === FundSubtype.buy
              ? await resolveOrCreateWealthAccount(tx, {
                  householdId,
                  cashAccountId: cashAccountIdInput ?? "",
                  requestedAccountId: accountId || null,
                  accountProductType: fundProductType === "advisor" ? "advisor" : "wealth",
                })
              : accountId
                ? await tx.account.findUnique({ where: { id: accountId } })
                : null;

        if (isInsurance) {
          const policyholderPersonIdInput = String(body.policyholderPersonId ?? "").trim() || null;
          const insuredPersonIdInput = String(body.insuredPersonId ?? "").trim() || null;
          const policyholderPersonName = String(body.policyholderPersonName ?? "").trim() || null;
          const insuredPersonName = String(body.insuredPersonName ?? "").trim() || null;
          const beneficiaryName = String(body.beneficiaryName ?? "").trim() || null;
          const policyNo = String(body.policyNo ?? "").trim() || null;
          const policyholderPerson = await ensureFamilyMemberInstitutionInTx({
            tx,
            householdId,
            personId: policyholderPersonIdInput,
            personName: policyholderPersonName,
          });
          const insuredPerson = await ensureFamilyMemberInstitutionInTx({
            tx,
            householdId,
            personId: insuredPersonIdInput,
            personName: insuredPersonName,
          });
          const resolvedOwnerGroupId = await resolveOwnerGroupFromPersonInTx({
            tx,
            householdId,
            ownerGroupId,
            policyholderPerson,
          });
          let resolvedInsuranceProductId = insuranceProductId;
          let insuranceProduct =
            resolvedInsuranceProductId
              ? await tx.insuranceProduct.findFirst({
                  where: { id: resolvedInsuranceProductId, householdId },
                })
              : null;
          if (!insuranceProduct && insuranceProductMasterId) {
            if (!resolvedOwnerGroupId) throw new Error("请选择投保人");
            const productMaster = await tx.insuranceProductMaster.findFirst({
              where: { id: insuranceProductMasterId, householdId },
            });
            if (!productMaster) throw new Error("保险产品不存在");
            const account = await getOrCreateInsuranceAccount(tx, resolvedOwnerGroupId, householdId, productMaster.institutionId);
            insuranceProduct = await tx.insuranceProduct.create({
              data: {
                householdId,
                accountId: account.id,
                ownerGroupId: resolvedOwnerGroupId,
                institutionId: productMaster.institutionId,
                productMasterId: productMaster.id,
                policyNo,
                name: productMaster.name,
                shortName: productMaster.shortName,
                productType: productMaster.productType,
                accountingType: productMaster.accountingType,
                currency: productMaster.currency,
                status: "active",
                policyholderPersonId: policyholderPerson?.id ?? null,
                insuredPersonId: insuredPerson?.id ?? null,
                beneficiaryName: beneficiaryName || null,
                startDate: toDateOrNull(body.startDate),
                effectiveDate: toDateOrNull(body.effectiveDate) ?? toDateOrNull(body.startDate),
                premiumMode: String(body.premiumMode ?? "").trim() || null,
                premiumFrequencyMonths: positiveNumber(body.premiumFrequencyMonths) ?? null,
                premiumAmount: positiveNumber(body.premiumAmount) ?? amountAbs,
                paymentTermYears: positiveNumber(body.paymentTermYears) ?? null,
                coverageTermYears: positiveNumber(body.coverageTermYears) ?? null,
                coverageAmount: positiveNumber(body.coverageAmount) ?? null,
                cashValueEnabled: body.cashValueEnabled === false ? false : productMaster.accountingType !== "protection",
                note: String(body.productNote ?? body.note ?? "").trim() || productMaster.note || null,
              },
            });
            resolvedInsuranceProductId = insuranceProduct.id;
          }
          if (!insuranceProduct) throw new Error("请选择保险产品");
          if (!insuranceProduct) throw new Error("保险产品不存在");
          if (
            insuranceActionForEntry &&
            !isInsuranceActionAllowedForProduct(insuranceActionForEntry, {
              productType: insuranceProduct.productType,
            })
          ) {
            throw new DetailValidationError("INSURANCE_ACTION_NOT_ALLOWED", "该保单类型不支持此操作");
          }
          if (!insuranceProduct.ownerGroupId) throw new Error("该保险产品缺少投保人");
          if (resolvedOwnerGroupId && resolvedOwnerGroupId !== insuranceProduct.ownerGroupId) throw new Error("投保人与保险产品不一致");
          resolvedInsuranceProductName = insuranceProduct.name;
          insuranceProductForPlan = {
            id: insuranceProduct.id,
            name: insuranceProduct.name,
            accountId: insuranceProduct.accountId,
            premiumFrequencyMonths: insuranceProduct.premiumFrequencyMonths,
            premiumAmount: insuranceProduct.premiumAmount,
            paymentTermYears: insuranceProduct.paymentTermYears,
            startDate: insuranceProduct.startDate ?? insuranceProduct.effectiveDate ?? null,
          };
          insuranceProductId = resolvedInsuranceProductId;
          if (!investAcc) {
            investAcc = await tx.account.findUnique({ where: { id: insuranceProduct.accountId } });
          }
          if (!investAcc || !isInsuranceAccount(investAcc)) {
            if (!insuranceProduct.ownerGroupId) throw new Error("该保险产品缺少投保人");
            if (!insuranceProduct.institutionId) throw new Error("该保险产品缺少承保机构");
            investAcc = await getOrCreateInsuranceAccount(tx, insuranceProduct.ownerGroupId, householdId, insuranceProduct.institutionId);
            await tx.insuranceProduct.update({
              where: { id: insuranceProduct.id },
              data: { accountId: investAcc.id },
            });
            insuranceProductForPlan.accountId = investAcc.id;
          }
        }

        if (!investAcc) throw new Error("账户不存在");
        if (fundProductType === "deposit" && redeemLike) {
          if (!depositSourceEntryId) {
            throw new DetailValidationError("DEPOSIT_LOT_REQUIRED", "A deposit lot is required for redemption");
          }
          await assertDepositRedemptionDateAllowed({
            tx,
            householdId,
            lotId: depositSourceEntryId,
            depositAccountId: investAcc.id,
            redemptionDate: date,
          });
        }
        if (isInsurance) {
          if (!isInsuranceAccount(investAcc)) throw new Error("保险产品未关联保险账户");
        } else if (!isPureInvestmentAccount(investAcc) && !isDepositAccount(investAcc)) {
          throw new Error("请选择投资/存款账户");
        }
        finalInvestmentAccId = investAcc.id;
        const fundUnitsPrecisionAccount = await tx.account.findUnique({
          where: { id: investAcc.id },
          select: { fundUnitsDecimals: true },
        });
        const fundUnitsDecimals = normalizeFundUnitsDecimals(fundUnitsPrecisionAccount?.fundUnitsDecimals);
        const roundedFundUnits = fundUnits != null ? roundFundUnits(fundUnits, fundUnitsDecimals) : null;

        const cashAcc = cashAccountIdInput && !isDividendReinvest
          ? await tx.account.findUnique({ where: { id: cashAccountIdInput }, select: { id: true, name: true, kind: true, currency: true } })
          : null;

        const metalType = fundProductType === "metal" && metalTypeIdInput
          ? await tx.preciousMetalType.findFirst({
              where: {
                id: metalTypeIdInput,
                isActive: true,
                OR: [{ householdId }, { householdId: null }],
              },
            })
          : null;
        const metalUnit = fundProductType === "metal" && metalUnitIdInput
          ? await tx.preciousMetalUnit.findFirst({
              where: {
                id: metalUnitIdInput,
                isActive: true,
                OR: [{ householdId }, { householdId: null }],
              },
            })
          : null;
        if (fundProductType === "metal" && !metalType) throw new Error("请选择贵金属品种");
        if (fundProductType === "metal" && !metalUnit) throw new Error("请选择贵金属单位");
        // 债券走自己的 BondProduct 主数据（在 createBondEntry 内处理），理财与投顾组合共用 WealthProduct。
        const isWealthLike = fundProductType === "wealth" || fundProductType === "advisor";
        const wealthProduct = isWealthLike
          ? await resolveOrCreateWealthProduct(tx, {
              householdId,
              institutionId: investAcc.institutionId,
              productType: fundProductType === "advisor" ? "advisor" : "wealth",
              // 产品币种跟随买入账户（资金来源）；投资账户币种兜底。
              currency: cashAcc?.currency,
              fallbackCurrency: investAcc.currency,
              productId: wealthProductIdInput,
              name: fundNameInput,
            })
          : null;
        if (isWealthLike && !wealthProduct) throw new Error("请选择或新增理财产品");
        if (isWealthLike && wealthProduct) {
          if (!cashAcc) throw new Error("请选择理财资金账户");
          assertSameWealthCurrency(cashAcc, investAcc);
        }
        const depositProduct = fundProductType === "deposit"
          ? await resolveOrCreateDepositProduct(tx, {
              householdId,
              productId: depositProductIdInput,
              name: fundNameInput,
              institutionId: investAcc.institutionId ?? null,
              currency: investAcc.currency ?? "CNY",
              annualRate: depositAnnualRate,
            })
          : null;
        if (fundProductType === "deposit" && !depositProduct) throw new Error("Please select or add a deposit product");

        const isMetalProduct = fundProductType === "metal";
        const entryFundCode = isMetalProduct ? null : fundCode || null;
        const entryFundName = isMetalProduct ? null : resolvedInsuranceProductName || wealthProduct?.name || depositProduct?.name || effectiveFundDisplayName || fundCode || null;
        const isInsurancePremiumBuy = isInsurance && insuranceActionForEntry === "premium" && finalFundSubtype === FundSubtype.buy && !redeemLike;
        const premiumFrequencyMonths = insuranceProductForPlan
          ? Number(insuranceProductForPlan.premiumFrequencyMonths ?? 0)
          : 0;
        const premiumAmount = insuranceProductForPlan
          ? positiveNumber(insuranceProductForPlan.premiumAmount) ?? amountAbs
          : amountAbs;
        const insurancePremiumTotalRuns = insuranceProductForPlan
          ? insurancePremiumTotalCycles(insuranceProductForPlan.paymentTermYears, premiumFrequencyMonths)
          : null;
        const shouldUseInsurancePremiumPlan = !!(
          isInsurancePremiumBuy &&
          (createInsurancePremiumPlan || backfillInsurancePremiumRecords) &&
          insuranceProductForPlan &&
          cashAcc?.id &&
          insurancePremiumTotalRuns &&
          insurancePremiumTotalRuns > 1 &&
          premiumAmount > 0
        );

        if (
          skipDuplicateInsurancePremiumDate &&
          !shouldUseInsurancePremiumPlan &&
          isInsurance &&
          insuranceProductId &&
          insuranceActionForEntry === "premium" &&
          finalFundSubtype === FundSubtype.buy &&
          !redeemLike
        ) {
          const nextDay = new Date(date);
          nextDay.setUTCDate(nextDay.getUTCDate() + 1);
          const existingPremiumEntry = await tx.txRecord.findFirst({
            where: {
              householdId,
              insuranceProductId,
              source: "insurance",
              type: TransactionType.investment,
              fundSubtype: FundSubtype.buy,
              deletedAt: null,
              date: { gte: date, lt: nextDay },
            },
            select: { id: true },
          });
          if (existingPremiumEntry) {
            createdId = existingPremiumEntry.id;
            return;
          }
        }

        if (shouldUseInsurancePremiumPlan && insuranceProductForPlan && cashAcc?.id && insurancePremiumTotalRuns) {
          const anchorDate = startOfDayUtc(insuranceProductForPlan.startDate ?? date);
          const anchorDay = anchorDate.getUTCDate();
          const memo = encodeScheduledTaskMemo({
            type: "insurance_premium",
            title: `${insuranceProductForPlan.name} 缴费`,
            fromAccountId: cashAcc.id,
            toAccountId: investAcc.id,
            insuranceProductId: insuranceProductForPlan.id,
          });
          const existingPlan = await tx.regularInvestPlan.findFirst({
            where: {
              householdId,
              fundCode: "insurance_premium",
              memo: { contains: insuranceProductForPlan.id },
              status: { in: [RegularInvestStatus.active, RegularInvestStatus.paused, RegularInvestStatus.completed] },
            },
            orderBy: { createdAt: "desc" },
          });
          const existingExecutedRuns = existingPlan?.executedRuns ?? 0;
          // 用户手动改过的缴费计划（计划任务页保存 → manualOverride=true）：
          // 金额 / 缴费频率 / 执行日 / 起算日 / 总期数由用户说了算，记录缴费流水时
          // 不再用保单条款覆盖回去（否则「改好的执行日」会被静默改回保单口径，
          // 与保单页提示「生效日/缴费期变更不会自动同步保费计划任务」的口径相反）。
          const manualOverride = existingPlan?.manualOverride === true;
          const planTotalRuns = manualOverride
            ? existingPlan?.totalRuns ?? null
            : insurancePremiumTotalRuns;
          const existingCompleted =
            existingPlan?.status === RegularInvestStatus.completed &&
            (planTotalRuns == null || existingExecutedRuns >= planTotalRuns);
          const planData = {
            accountId: investAcc.id,
            accountName: investAcc.name,
            cashAccountId: cashAcc.id,
            cashAccountName: cashAcc.name,
            fundCode: "insurance_premium",
            fundName: `${insuranceProductForPlan.name} 缴费`,
            taskType: "insurance_premium",
            targetName: insuranceProductForPlan.name,
            insuranceProductName: insuranceProductForPlan.name,
            fundProductType: null,
            // amount / startDate 是必填列（create 分支也要有值）：
            // 手动覆盖时保留计划行自己的金额与起算日，不写保单口径。
            amount: manualOverride ? existingPlan?.amount ?? premiumAmount : premiumAmount,
            startDate: manualOverride ? existingPlan?.startDate ?? anchorDate : anchorDate,
            ...(manualOverride ? {} : {
              intervalUnit: premiumFrequencyMonths === 12 ? IntervalUnit.year : IntervalUnit.month,
              intervalValue: premiumFrequencyMonths === 12 ? 1 : premiumFrequencyMonths,
              executionDay: premiumFrequencyMonths === 12 ? null : anchorDay,
              totalRuns: insurancePremiumTotalRuns,
            }),
            nextRunDate: existingPlan?.nextRunDate ?? anchorDate,
            executedRuns: existingExecutedRuns,
            lastRunDate: existingPlan?.lastRunDate ?? null,
            feeRate: 0,
            confirmDays: 0,
            arrivalDays: 0,
            memo,
            skipPendingPreceding: false,
            status: manualOverride
              ? existingPlan?.status ?? RegularInvestStatus.active
              : existingCompleted ? RegularInvestStatus.completed : RegularInvestStatus.active,
          };
          if (existingPlan) {
            await tx.regularInvestPlan.update({
              where: { id: existingPlan.id },
              data: planData,
            });
            scheduledInsurancePremiumPlanId = existingPlan.id;
          } else {
            const createdPlan = await tx.regularInvestPlan.create({
              data: {
                householdId,
                ...planData,
              },
            });
            scheduledInsurancePremiumPlanId = createdPlan.id;
          }
          createdPlanId = scheduledInsurancePremiumPlanId;
          return;
        }

        let cashFlowAmount: number;
        let cashFlowDate = date;
        let signedAmount: number;

        if (isOpeningEntry) {
          // 期初建账：无资金腿，单边挂在资产账户上（资产增加记正数）。
          signedAmount = amountAbs;
          cashFlowAmount = 0;
        } else if (redeemLike || insuranceCashInAction) {
          signedAmount = fundArrivalAmount ?? Math.max(0, amountAbs + (depositInterest ?? 0) - (fundFee ?? 0));
          cashFlowAmount = signedAmount;
          cashFlowDate = fundArrivalDate ?? date;
        } else if (isDividendReinvest) {
          signedAmount = 0;
          cashFlowAmount = 0;
        } else if (isDividendCash && cashAcc) {
          signedAmount = amountAbs;
          cashFlowAmount = signedAmount;
          cashFlowDate = fundArrivalDate ?? date;
        } else {
          signedAmount = -amountAbs;
          cashFlowAmount = signedAmount;
        }

        const applyDateStr = date.toISOString().slice(0, 10);
        // 买入与赎回的确认日/到账日一律来自确认库（T+N 唯一来源）。
        const shouldDeriveFundDates =
          !isMetalProduct &&
          fundProductType !== "wealth" &&
          fundProductType !== "advisor" &&
          !!entryFundCode &&
          (finalFundSubtype === FundSubtype.buy || (redeemLike && fundProductType !== "deposit"));
        let computedConfirmDate: Date | null = fundConfirmDate;
        let computedArrivalDate: Date | null = fundArrivalDate;

        if (shouldDeriveFundDates && entryFundCode) {
          const resolved = await resolveFundDates(investAcc.id, entryFundCode, applyDateStr);
          const confirmStr = computedConfirmDate
            ? computedConfirmDate.toISOString().slice(0, 10)
            : resolved.confirmDate;
          computedConfirmDate = new Date(`${confirmStr}T00:00:00.000Z`);

          if (!computedArrivalDate) {
            const arrivalStr = computeFundArrivalDate(confirmStr, resolved.arrivalDays, resolved.tradingCalendar);
            computedArrivalDate = new Date(`${arrivalStr}T00:00:00.000Z`);
          }
        }

        const shouldDirectWriteFund =
          !isInsurance &&
          !isMetalProduct &&
          (!fundProductType || fundProductType === "fund" || fundProductType === "money") &&
          !!entryFundCode;

        if (shouldDirectWriteFund && entryFundCode) {
          const fundCashFlows: FundCashFlowInput[] = [];
          if (cashAcc && cashAcc.id !== investAcc.id && cashFlowAmount !== 0) {
            const primaryCashFlowKind =
              finalFundSubtype === FundSubtype.redeem || finalFundSubtype === FundSubtype.switch_out
                ? FundCashFlowKind.redeem_in
                : finalFundSubtype === FundSubtype.dividend_cash
                  ? FundCashFlowKind.dividend_in
                  : FundCashFlowKind.buy_out;
            fundCashFlows.push({
              kind: primaryCashFlowKind,
              date: cashFlowDate,
              accountId: cashAcc.id,
              accountName: cashAcc.name,
              amount: cashFlowAmount,
              currency: cashAcc.currency ?? investAcc.currency ?? "CNY",
              source: sourceValue,
              // 资金侧自动备注「基金买入 代码 名称」；用户自己写了备注就只保留用户备注。
              note: note || buildFundCashFlowNote({
                subtype: finalFundSubtype,
                fundCode: entryFundCode,
                fundName: entryFundName,
              }),
            });
          }

          const effectiveRefundDate = refundDate ?? computedArrivalDate ?? computedConfirmDate ?? date;
          if (
            finalFundSubtype === FundSubtype.buy &&
            buyResultStatus === "refund" &&
            refundAmount &&
            refundAmount > 0 &&
            cashAcc
          ) {
            fundCashFlows.push({
              kind: FundCashFlowKind.refund_in,
              date: effectiveRefundDate,
              accountId: cashAcc.id,
              accountName: cashAcc.name,
              amount: Math.abs(refundAmount),
              currency: cashAcc.currency ?? investAcc.currency ?? "CNY",
              source: "regular_invest_refund",
              note: regularInvestRefundNote(
                entryFundCode,
                entryFundName,
                refundAmount,
                date,
                cashAcc.currency ?? investAcc.currency ?? "CNY",
                note,
              ),
            });
          }

          const createdFund = await createFundTransactionWithCashFlows(tx, {
            householdId,
            fundAccountId: investAcc.id,
            cashAccountId: isDividendReinvest ? null : cashAcc?.id ?? null,
            fundCode: entryFundCode,
            fundName: entryFundName,
            fundProductType,
            fundSubtype: finalFundSubtype,
            source: sourceValue,
            entryOrigin: ENTRY_ORIGIN_MANUAL,
            applyDate: date,
            confirmDate: computedConfirmDate,
            arrivalDate: computedArrivalDate,
            grossAmount: isDividendReinvest ? 0 : amountAbs,
            refundAmount: buyResultStatus === "refund" ? refundAmount ?? 0 : 0,
            arrivalAmount: isDividendReinvest ? null : fundArrivalAmount ?? (redeemLike || isDividendCash ? Math.abs(cashFlowAmount) : null),
            fee: isDividendReinvest ? null : fundFee ?? null,
            nav: fundNav ?? null,
            units: roundedFundUnits ?? null,
            // 基金侧自动备注：买入写「资金来源 账户名」；没有资金腿的分红再投写「分红再投 代码 名称」。
            note: note || (isFundBuyLikeSubtype(finalFundSubtype) && cashAcc && cashAcc.id !== investAcc.id
              ? buildInvestmentSourceNote(cashAcc.name)
              : isDividendReinvest
                ? buildFundCashFlowNote({ subtype: finalFundSubtype, fundCode: entryFundCode, fundName: entryFundName })
                : "") || null,
            cashFlows: fundCashFlows,
          });
          createdFundTransactionId = createdFund.fundTransaction.id;
          createdCashEntryId = createdFund.cashEntry?.id ?? undefined;
          createdId = createdCashEntryId ?? createdFund.fundTransaction.id;
          createdBalanceEntryIds.push(...createdFund.cashEntries.map((entry) => entry.id));
          if (createdCashEntryId) {
            await attachEntryTags({ tx, entryId: createdCashEntryId, householdId, tagIds });
          }
        } else {
          const created = await tx.txRecord.create({
            data: {
              date,
              type: TransactionType.investment,
              accountId: isInsurance && cashAcc ? cashAcc.id : investAcc.id,
              accountName: isInsurance && cashAcc ? cashAcc.name : investAcc.name,
              toAccountId: isInsurance && cashAcc ? investAcc.id : null,
              toAccountName: isInsurance && cashAcc ? investAcc.name : null,
              amount: signedAmount,
              fundName: entryFundName,
              wealthProductId: wealthProduct?.id ?? undefined,
              depositProductId: depositProduct?.id ?? undefined,
              metalTypeId: metalType?.id ?? undefined,
              metalTypeName: metalType?.name ?? undefined,
              metalUnitId: metalUnit?.id ?? undefined,
              metalUnitName: metalUnit ? (metalUnit.symbol ? `${metalUnit.name}(${metalUnit.symbol})` : metalUnit.name) : undefined,
              metalQuantity: isMetalProduct ? (metalQuantity != null ? roundFundUnits(metalQuantity, resolveQuantityDecimals("metal", fundUnitsDecimals)) : undefined) : undefined,
              metalUnitPrice: isMetalProduct ? metalUnitPrice ?? undefined : undefined,
              metalFee: isMetalProduct ? metalFee ?? undefined : undefined,
              insuranceProductId: insuranceProductId ?? undefined,
              insuranceAction: insuranceActionForEntry ?? undefined,
              insuranceProductName: isInsurance ? entryFundName : undefined,
              fundProductType: isInsurance ? null : fundProductType as "fund" | "money" | "wealth" | "advisor" | "deposit" | "metal" | null | undefined,
              fundSubtype: finalFundSubtype,
              source: sourceValue,
              fundUnits: isMetalProduct ? undefined : roundedFundUnits ?? undefined,
              fundNav: isMetalProduct || fundProductType === "deposit" ? undefined : fundNav ?? undefined,
              depositAnnualRate: depositAnnualRate ?? undefined,
              depositInterest: depositInterest ?? undefined,
              depositSourceEntryId: depositSourceEntryId ?? undefined,
              fundFee: isMetalProduct ? undefined : fundFee ?? undefined,
              fundConfirmDate: isMetalProduct ? undefined : computedConfirmDate ?? undefined,
              fundArrivalDate: isMetalProduct ? undefined : computedArrivalDate ?? undefined,
              fundArrivalAmount: fundArrivalAmount ?? undefined,
              note: note || (isInsurance && !insuranceCashInAction && finalFundSubtype === FundSubtype.buy
                ? `${insuranceActionForEntry === "additional_premium" ? "追加保费" : insuranceActionForEntry === "renewal" ? "保险续保" : "保险缴费"}：${entryFundName}`
                : undefined),
              householdId,
            },
          });
          createdId = created.id;
          createdBalanceEntryIds.push(created.id);

          await attachEntryTags({ tx, entryId: created.id, householdId, tagIds });
          const shouldCreateCashEntry = !!cashAcc && !isInsurance && cashAcc.id !== investAcc.id && cashFlowAmount !== 0;
          if (shouldCreateCashEntry && cashAcc) {
            const cashEntry = await tx.txRecord.create({
              data: {
                date: cashFlowDate,
                type: TransactionType.investment,
                accountId: cashAcc.id,
                accountName: cashAcc.name,
                toAccountId: null,
                toAccountName: null,
                amount: cashFlowAmount,
                currency: cashAcc.currency ?? investAcc.currency ?? "CNY",
                source: `${sourceValue || "manual"}_cash_flow`,
                // 基金买入的资金侧备注带动作和代码；其它产品保持「名称即备注」。
                note: note || (isFundBuyLikeSubtype(finalFundSubtype)
                  ? buildFundCashFlowNote({ subtype: finalFundSubtype, fundCode: entryFundCode, fundName: entryFundName })
                  : entryFundName) || undefined,
                householdId,
              },
            });
            createdCashEntryId = cashEntry.id;
            createdBalanceEntryIds.push(cashEntry.id);
            const businessType: EntryBusinessType = isInsurance
              ? "insurance"
              : fundProductType === "wealth" || fundProductType === "advisor"
                ? "wealth"
                : fundProductType === "deposit"
                  ? "deposit"
                  : fundProductType === "metal"
                    ? "metal"
                    : "fund";
            if (businessType === "fund") {
              await upsertEntryBusinessCashFlowLink(tx, {
                householdId,
                cashEntryId: cashEntry.id,
                businessEntryId: created.id,
                businessType,
                cashFlowDirection: cashFlowAmount < 0 ? "outflow" : "inflow",
                source: sourceValue,
                note: "Split cash flow from business detail",
                metadata: {
                  splitRecord: true,
                  cashDate: cashFlowDate.toISOString(),
                },
              });
            }
          }
          await syncIndependentBusinessTransactionFromTxRecord(tx, {
            businessEntryId: created.id,
            cashEntryId: createdCashEntryId,
          });
          if (
            isInsurance &&
            insuranceProductId &&
            (insuranceActionForEntry === "refund" || insuranceActionForEntry === "maturity")
          ) {
            await applyInsuranceTerminalPolicyStatus(tx, {
              householdId,
              insuranceProductId,
              action: insuranceActionForEntry,
            });
          }
          if (
            finalFundSubtype === FundSubtype.buy &&
            sourceValue !== "insurance" &&
            !isMetalProduct &&
            buyResultStatus === "refund" &&
            refundAmount &&
            refundAmount > 0 &&
            cashAcc &&
            entryFundCode
          ) {
            const effectiveRefundDate = refundDate ?? computedArrivalDate ?? computedConfirmDate ?? date;
            const refundResult = await upsertFundBuyRefundRecord(tx, {
              householdId,
              buyEntryId: created.id,
              buyDate: date,
              refundDate: effectiveRefundDate,
              refundAmount,
              fundAccountId: investAcc.id,
              fundAccountName: investAcc.name,
              cashAccountId: cashAcc.id,
              cashAccountName: cashAcc.name,
              currency: investAcc.currency ?? "CNY",
              fundCode: entryFundCode,
              fundName: entryFundName,
              fundProductType,
              fundConfirmDate: computedConfirmDate,
              fundArrivalDate: effectiveRefundDate,
              regularInvestPlanId: created.regularInvestPlanId ?? null,
              note: regularInvestRefundNote(
                entryFundCode,
                entryFundName,
                refundAmount,
                date,
                investAcc.currency ?? "CNY",
                note,
              ),
            });
            if (refundResult?.created) {
              createdBalanceEntryIds.push(refundResult.record.id);
            } else if (refundResult?.previous) {
              balanceChanges.push({
                entryId: refundResult.record.id,
                previous: refundResult.previous,
              });
            }
          }
        }
      });

      if (scheduledInsurancePremiumPlanId && backfillInsurancePremiumRecords) {
        const plan = await prisma.regularInvestPlan.findFirst({
          where: { id: scheduledInsurancePremiumPlanId, householdId },
        });
        if (plan) {
          await executeNonFundScheduledTaskPlan({
            householdId,
            plan,
            now: date,
          });
        }
      }

      if (!isInsurance && fundProductType === "metal" && finalInvestmentAccId) {
        await recalcPreciousMetalPositions(finalInvestmentAccId).catch(logger.catchLog("操作失败", "route.ts"));
      } else if (!isInsurance && fundProductType !== "deposit" && finalInvestmentAccId) {
        await recalcFundPositions(finalInvestmentAccId, fundCode ? [fundCode] : undefined).catch(logger.catchLog("操作失败", "route.ts"));
      }
    } else {
      return NextResponse.json({ ok: false, code: "INVALID_TYPE", error: "类型不正确" }, { status: 400 });
    }

    const balanceChangesToApply = new Map<string, EntryBalanceChange>();
    for (const entryId of createdBalanceEntryIds) {
      balanceChangesToApply.set(entryId, { entryId });
    }
    for (const change of balanceChanges) {
      balanceChangesToApply.set(change.entryId, change);
    }
    await applyEntryChangesToAccountBalances(Array.from(balanceChangesToApply.values())).catch(
      logger.catchLog("操作失败", "route.ts"),
    );

    if (changedInvestment && createdId && !createdFundTransactionId) {
      await syncFundTransactionsFromTxRecords([createdId]).catch(logger.catchLog("sync fund transaction", "route.ts"));
      await syncIndependentBusinessTransactionFromTxRecord(prisma, { businessEntryId: createdId }).catch(
        logger.catchLog("sync independent business transaction", "route.ts"),
      );
      // 存单刚落地就立刻跑它自己的到期动作（生息/取息/到期），不等下一次页面自检，
      // 避免「加进去很久才有利息记录」。非存单条目在这里是空转（无存款计划即返回）。
      await runDueDepositPlansForLot({ householdId, lotId: createdId }).catch(
        logger.catchLog("run due deposit plans", "route.ts"),
      );
    }
    if (createdId) {
      const createdAccounts = await prisma.txRecord.findMany({
        where: { id: { in: [createdId, createdCashEntryId].filter((id): id is string => !!id) } },
        select: { accountId: true, toAccountId: true },
      });
      if (createdAccounts.length > 0) {
        await invalidateCreditCardCycleCacheForAccountIds(createdAccounts.flatMap((row) => [row.accountId, row.toAccountId])).catch(
          logger.catchLog("信用卡账单缓存失效失败", "route.ts"),
        );
      }
    }
    if (changedInvestment) revalidateAfterInvestChange();
    else revalidateAfterTxChange();
    await touchAccountUsage(usageAccountIds);
    // 一次「确认新增」= 一条撤销记录；createdBalanceEntryIds 含本次全部新建明细行。
    await saveCreatedEntryUndo(prisma, ctx, createdBalanceEntryIds, "create", "新增明细");

    // Return the record just created
    if (createdId) {
      if (createdFundTransactionId) {
        const createdFund = await loadApiFundTransactionRecord(createdFundTransactionId);
        if (createdFund) {
          return NextResponse.json({ ok: true, data: createdFund });
        }
      }
      const created = await prisma.txRecord.findUnique({
        where: { id: createdId },
        include: {
          ...entryBusinessLinkSummaryInclude,
          EntryTag: { include: { Tag: true } },
          Attachment: { select: { id: true, name: true, mimeType: true, url: true } },
          account: { include: { Institution: { select: { name: true } } } },
          toAccount: { include: { Institution: { select: { name: true } } } },
        },
      });
      if (created) {
        return NextResponse.json({
          ok: true,
          data: {
            id: created.id,
            date: formatDateUtc(created.date),
            postedAt: toDateOnlyLocal(created.postedAt),
            createdAt: created.createdAt?.toISOString?.() ?? null,
            updatedAt: created.updatedAt?.toISOString?.() ?? null,
            entryOrigin: created.entryOrigin ?? null,
            dayOrder: created.dayOrder,
            amount: toNumber(created.amount),
            currency: created.currency ?? created.account?.currency ?? created.toAccount?.currency ?? "CNY",
            type: created.type,
            categoryId: created.categoryId,
            categoryName: created.categoryName,
            accountId: created.accountId,
            accountName: accountDisplayName(created.account, created.accountName),
            accountKind: created.account?.kind ?? null,
            accountLiabilityDirection: created.account?.liabilityDirection ?? null,
            accountIsSettlementAccount: isSettlementLiabilityAccountForDetail(created.account),
            accountInstitutionName: created.account?.Institution?.name ?? "",
            toAccountId: created.toAccountId,
            toAccountName: accountDisplayName(created.toAccount, created.toAccountName),
            toAccountKind: created.toAccount?.kind ?? null,
            toAccountLiabilityDirection: created.toAccount?.liabilityDirection ?? null,
            toAccountIsSettlementAccount: isSettlementLiabilityAccountForDetail(created.toAccount),
            toAccountInstitutionName: created.toAccount?.Institution?.name ?? "",
            note: created.note,
            fundSubtype: created.fundSubtype,
            fundCode: created.fundCode,
            fundName: created.fundName,
            wealthProductId: created.wealthProductId ?? null,
            depositProductId: created.depositProductId ?? null,
            insuranceProductId: created.insuranceProductId ?? null,
            fundProductType: created.fundProductType,
            fundNav: created.fundNav ? toNumber(created.fundNav) : null,
            depositAnnualRate: created.depositAnnualRate ? toNumber(created.depositAnnualRate) : null,
            depositInterest: created.depositInterest ? toNumber(created.depositInterest) : null,
            depositSourceEntryId: created.depositSourceEntryId ?? null,
            fundUnits: created.fundUnits ? toNumber(created.fundUnits) : null,
            fundFee: created.fundFee ? toNumber(created.fundFee) : null,
            fundConfirmDate: created.fundConfirmDate ? formatDateUtc(created.fundConfirmDate) : null,
            fundArrivalDate: created.fundArrivalDate ? formatDateUtc(created.fundArrivalDate) : null,
            fundArrivalAmount: created.fundArrivalAmount ? toNumber(created.fundArrivalAmount) : null,
            source: created.source,
            ...buildEntryBusinessLinkSummary(created),
            attachments: mapEntryAttachments(created),
            entryTags: mapEntryTags(created),
          },
        });
      }
    }

    return NextResponse.json({ ok: true, data: { id: createdId, regularInvestPlanId: createdPlanId } });
  } catch (err) {
    if (err instanceof DetailValidationError) {
      return NextResponse.json({ ok: false, code: err.code, error: err.message }, { status: err.status });
    }
    const msg = err instanceof Error ? err.message : "创建失败";
    console.error("POST /api/v1/transactions/detail error:", err);
    return NextResponse.json({ ok: false, code: "INTERNAL_ERROR", error: msg }, { status: 500 });
  }
}

/* ────────────────── PUT (UPDATE) ────────────────── */

/**
 * PUT /api/v1/transactions/detail
 * Updates a transaction record.
 *
 * Body (JSON):
 *   id: string (required)
 *   date?: string (YYYY-MM-DD)
 *   postedAt?: string (YYYY-MM-DD; expense/income only, defaults to date)
 *   amount?: number
 *   type?: "expense" | "income" | "advance" | "transfer" | "investment"
 *   accountId?: string
 *   categoryId?: string
 *   toAccountId?: string (transfer; fund and deposit targets must use their specialized transaction payloads)
 *   toAccountName?: string
 *   note?: string
 *   tagIds?: string[]
 *   --- investment fields ---
 *   fundCode?: string
 *   fundName?: string
 *   wealthProductId?: string
 *   depositProductId?: string
 *   insuranceProductId?: string
 *   fundProductType?: string
 *   fundSubtype?: string
 *   fundNav?: number
 *   fundUnits?: number
 *   fundFee?: number
 *   fundConfirmDate?: string
 *   fundArrivalDate?: string
 *   fundArrivalAmount?: number
 *   cashAccountId?: string
 *   keepFundDetail?: boolean
 *
 * Response: { ok: true, data: { id, ... } } | { ok: false, code, error }
 */
export async function PUT(req: Request) {
  try {
    const ctx = await getApiHouseholdScope(req);
    const body = await req.json().catch(() => null) as Record<string, unknown> | null;
    if (!body) {
      return NextResponse.json({ ok: false, code: "INVALID_REQUEST_BODY", error: "无效的请求体" }, { status: 400 });
    }

    const type = String(body.type ?? "").trim();
    const entryKind = parseTransferEntryKind(body.entryKind);
    const entryId = String(body.id ?? body.entryId ?? "").trim();
    const productType = String(body.fundProductType ?? body.productType ?? "").trim();
    const businessTransactionId = String(body.businessTransactionId ?? "").trim();
    if (!entryId && !(type === "investment" && (productType === "wealth" || productType === "advisor" || productType === "bond") && businessTransactionId)) {
      return NextResponse.json({ ok: false, code: "MISSING_ID", error: "缺少 id" }, { status: 400 });
    }
    if (entryId) {
      const lockedEntry = await prisma.txRecord.findFirst({
        where: { id: entryId, householdId: ctx.householdId },
        select: { reconciledAt: true },
      });
      if (lockedEntry?.reconciledAt != null) {
        return NextResponse.json({ ok: false, code: "ENTRY_RECONCILED", error: "该记录已对账锁定，需先解除对账才能修改" }, { status: 409 });
      }
    }

    // 编辑前快照：只改备注/分类/标签/往来对象时账单口径没有变化，稍后可以跳过
    // 该卡 140+ 期账单重算（见文件末尾的 invalidate 调用）。
    const billImpactBefore = entryId
      ? await prisma.txRecord.findFirst({
          where: { id: entryId, householdId: ctx.householdId },
          select: CREDIT_BILL_IMPACT_SELECT,
        })
      : null;

    const dateStr = String(body.date ?? "").trim();
    const amountRaw = parseMoney(body.amount);
    const amountAbs = Math.abs(amountRaw);
    const note = String(body.note ?? "").trim();
    const toNote = String(body.toNote ?? "").trim();
    const counterpartyInstitutionId = String(body.counterpartyInstitutionId ?? "").trim();
    const tagIdsRaw = body.tagIds;
    const tagIds: string[] = Array.isArray(tagIdsRaw)
      ? tagIdsRaw.filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];

    const earlyFundSubtypeForEdit = String(body.fundSubtype ?? body.subtype ?? "").trim();
    const earlyFundUnitsForEdit = parseMoney(body.fundUnits);
    const allowsZeroAmountInvestmentEdit =
      type === "investment" &&
      earlyFundSubtypeForEdit === FundSubtype.dividend_reinvest &&
      earlyFundUnitsForEdit > 0;
    if (!amountAbs && !allowsZeroAmountInvestmentEdit && !allowsZeroPostedAmountFx(body, type)) {
      return NextResponse.json({ ok: false, code: "INVALID_AMOUNT", error: "金额不正确" }, { status: 400 });
    }

    const { householdId } = ctx;
    const undo = entryId ? await prepareEntryUndo(prisma, householdId, [entryId]) : null;
    const requestFundCode = String(body.fundCode ?? "").trim();
    const requestFundName = String(body.fundName ?? "").trim() || null;
    const profileEditFundDisplayName = requestFundCode ? await resolveFundName(requestFundCode, { householdId }) : null;
    const inputEditFundDisplayName = requestFundCode ? normalizeFundDisplayName(requestFundCode, requestFundName) : requestFundName;
    const effectiveEditFundDisplayName = profileEditFundDisplayName ?? inputEditFundDisplayName;
    const previousBalanceEntry = entryId
      ? await prisma.txRecord.findFirst({
          where: { id: entryId, householdId },
          select: BALANCE_ENTRY_SELECT,
        })
      : null;
    // An edit form only knows calendar days; a date-only value that keeps the
    // same day must not wipe an imported clock time, otherwise same-day order
    // silently changes on every unrelated edit.
    const date = preserveTimeOfDayUtc(
      parseDateTimeInputToUtc(dateStr) ?? new Date(),
      previousBalanceEntry?.date ?? null,
    );
    // body 没带 postedAt 字段（理财/存款/基金等编辑窗不收这个字段）时不能兜底成
    // 交易日期，否则原导入的入账日期会在每次编辑时被悄悄抹掉；只有请求里明确写空
    // （""）才视为「清空入账日期」并回落到交易日期。
    const bodyPostedAtProvided = body.postedAt !== undefined && body.postedAt !== null;
    const parsedPostedAt = bodyPostedAtProvided ? toDateOrNull(body.postedAt) : previousBalanceEntry?.postedAt ?? null;
    const postedAt = resolvePostedAtUtc(
      date,
      parsedPostedAt
        ? preserveTimeOfDayUtc(parsedPostedAt, previousBalanceEntry?.postedAt ?? null)
        : null,
    );
    const balanceChangesToApply = new Map<string, EntryBalanceChange>();
    if (entryId) {
      balanceChangesToApply.set(entryId, previousBalanceEntry
        ? { entryId, previous: previousBalanceEntry }
        : { entryId });
    }

    let oldAccountId: string | undefined;
    let oldToAccountId: string | undefined;
    // 多币种转账按交易币种解析后的转出/转入账户 id（可能落到子户，缓存失效要用解析后的）。
    let resolvedTransferFromAccountId: string | undefined;
    let resolvedTransferToAccountId: string | undefined;
    let investmentAccId: string | undefined;
    let advanceAccountId: string | undefined;
    let oldDepositSourceEntryId: string | null = null;
    let newDepositSourceEntryId: string | null = null;
    let changedInvestment = false;
    let pendingStatementInstitutionRuleInput: {
      householdId: string;
      institutionId: string;
      institutionName: string;
      keyword: string;
      transactionType: string;
      source: string;
    } | null = null;

    // 债券走债券专用编辑路径（editBondEntry）：按存单归属更新，条款快照与计划行同步刷新。
    if (type === "investment" && productType === "bond") {
      const updated = await editBondEntry(bondEntryInputFromFormData(formDataFromJsonBody(body), householdId, {
        entryId: entryId || null,
        businessTransactionId: businessTransactionId || null,
      }));
      await saveEntryUndo(prisma, ctx, undo, "edit", "编辑明细");
      const data = await loadApiDetailRecord(updated.cashEntryId);
      if (!data) {
        return NextResponse.json({ ok: false, code: "UPDATED_ENTRY_NOT_FOUND", error: "更新后记录不存在" }, { status: 404 });
      }
      return NextResponse.json({ ok: true, data });
    }

    if (type === "investment" && (productType === "wealth" || productType === "advisor")) {
      const updated = await editSplitWealthTransactionFromBody(body, householdId, tagIds);
      await saveEntryUndo(prisma, ctx, undo, "edit", "编辑明细");
      const data = await loadApiDetailRecord(updated.cashEntryId);
      if (!data) {
        return NextResponse.json({ ok: false, code: "UPDATED_ENTRY_NOT_FOUND", error: "更新后记录不存在" }, { status: 404 });
      }
      return NextResponse.json({ ok: true, data });
    }

    let posting: { id: string; currency: string } | null = null;
    const requestedIncomeCurrency = String(body.currency ?? "").trim().toUpperCase() || null;
    if (type === "income" || type === "expense" || type === "advance") {
      if (!billImpactBefore) throw new DetailValidationError("ENTRY_NOT_FOUND", "Entry not found");
      const lotId = type === "income" ? String(body.depositSourceEntryId ?? "").trim() : "";
      const lot = lotId
        ? await prisma.txRecord.findFirst({ where: { id: lotId, householdId }, select: { currency: true } })
        : null;
      const resolved = await resolveMultiCurrencyPostingAccount({
        householdId, accountId: String(body.accountId ?? "").trim(), currency: lot?.currency || requestedIncomeCurrency,
      });
      if (!resolved.ok) throw new DetailValidationError(resolved.code, resolved.error);
      posting = { id: resolved.account.id, currency: resolved.currency };
    }

    await prisma.$transaction(async (tx) => {
      const entry = await tx.txRecord.findUnique({ where: { id: entryId } });
      if (!entry) throw new Error("记录不存在");
      if (entry.householdId && entry.householdId !== householdId) {
        throw new Error("记录不属于当前账簿");
      }

      // Save old account IDs for balance recalculation
      oldAccountId = entry.accountId ?? undefined;
      oldToAccountId = entry.toAccountId ?? undefined;
      oldDepositSourceEntryId = entry.depositSourceEntryId;

      await replaceEntryTags({ tx, entryId, householdId: entry.householdId, tagIds });

      if (type === "transfer") {
        const fromAccountId = String(body.fromAccountId ?? body.accountId ?? "").trim();
        const toAccountId = String(body.toAccountId ?? "").trim();
        if (!fromAccountId || !toAccountId) throw new Error("转账需要选择转出/转入账户");
        if (fromAccountId === toAccountId) throw new Error("转出/转入账户不能相同");

        const [initialFromAcc, initialToAcc] = await Promise.all([
          tx.account.findUnique({ where: { id: fromAccountId } }),
          tx.account.findUnique({ where: { id: toAccountId } }),
        ]);
        if (!initialFromAcc || !initialToAcc) throw new Error("账户不存在");
        const arrival = await resolveTransferArrivalAccount({
          householdId,
          fromAccountId,
          toAccountId,
          fromCurrency: initialFromAcc.currency,
          fromAccountKind: initialFromAcc.kind,
          fromAllowForeignCurrency: initialFromAcc.allowForeignCurrency,
          fromIsAggregate: initialFromAcc.isAggregate,
          fromParentId: initialFromAcc.parentId,
          fromCurrencyOverride: body.fromCurrency == null ? null : String(body.fromCurrency),
          paidAmountAbs: amountAbs,
          arrivalCurrency: body.arrivalCurrency == null ? null : String(body.arrivalCurrency),
          fundArrivalAmount: parseMoney(body.fundArrivalAmount),
        });
        if (!arrival.ok) throw transferArrivalError(arrival);
        const fromAcc = arrival.fromAccountId === initialFromAcc.id
          ? initialFromAcc
          : await tx.account.findUnique({ where: { id: arrival.fromAccountId } });
        if (!fromAcc) throw new Error("账户不存在");
        const toAcc = arrival.toAccountId === initialToAcc.id
          ? initialToAcc
          : await tx.account.findUnique({ where: { id: arrival.toAccountId } });
        if (!toAcc) throw new Error("账户不存在");
        resolvedTransferFromAccountId = fromAcc.id;
        resolvedTransferToAccountId = toAcc.id;
        const bodyHasDepositLot = Object.prototype.hasOwnProperty.call(body, "depositSourceEntryId");
        const bodyDepositLotId = String(body.depositSourceEntryId ?? "").trim();
        // Allow in-place edits when the account pair is unchanged. Scheduled
        // deposit/bond interest transfers only adjust amount, date, or note;
        // changing the pair still uses the regular strict validation.
        const transferAccountsUnchanged = entry.accountId === fromAcc.id && entry.toAccountId === toAcc.id;
        if (transferAccountsUnchanged && bodyHasDepositLot && bodyDepositLotId) {
          const linkedLot = await tx.txRecord.findFirst({
            where: {
              id: bodyDepositLotId,
              householdId,
              deletedAt: null,
              type: "investment",
              fundProductType: "deposit",
              fundSubtype: "buy",
              toAccountId: { in: [fromAcc.id, toAcc.id] },
            },
            select: { id: true },
          });
          if (!linkedLot) throw new Error("DEPOSIT_LOT_NOT_FOUND");
        }
        const transferValidation = validateTransferAccounts({
          fromAcc,
          toAcc,
          entryKind,
          existing: entry,
          transferAccountsUnchanged,
          allowCrossCurrencyToMultiCurrency: true,
        });
        if (!transferValidation.ok) {
          throw new DetailValidationError("TRANSFER_ACCOUNTS_NOT_ALLOWED", transferValidation.error);
        }
        const { liabilityMode, transferCurrency, canPreserveUnchangedSource } = transferValidation;
        const signedTransferAmount = liabilityMode === "collect_in" ? amountAbs : -amountAbs;

        const transferStatementMonth = transferEntryStatementMonth(date, fromAcc, toAcc);
        const transferCategory = liabilityMode
          ? await ensureSettlementTransferCategory(tx, householdId)
          : isCreditCardRepaymentTransfer({
              type: TransactionType.transfer,
              accountKind: fromAcc.kind,
              toAccountKind: toAcc.kind,
            })
            ? await resolveCreditCardRepaymentCategory(tx, householdId)
            : null;

        await tx.txRecord.update({
          where: { id: entryId },
          data: {
            amount: signedTransferAmount,
            accountId: fromAcc.id,
            accountName: fromAcc.name,
            toAccountId: toAcc.id,
            toAccountName: toAcc.name,
            categoryId: transferCategory?.id ?? null,
            categoryName: transferCategory?.name ?? null,
            statementMonth: transferStatementMonth,
            date,
            postedAt,
            type: TransactionType.transfer,
            counterpartyInstitutionId: null,
            counterpartyInstitutionName: null,
            // 在「对方账户」里编辑转账时，备注只写第二备注，第一备注保持原值。
            note: String(body.noteScope ?? "").trim() === "toNote" ? (entry.note ?? null) : (note || null),
            toNote: String(body.noteScope ?? "").trim() === "toNote" ? (toNote || null) : ((toNote || note) || null),
            currency: transferCurrency,
            source: transferSourceFor({
              liabilityMode,
              canPreserveUnchangedSource,
              existingSource: entry.source,
            }),
            ...plainEntryClearedFields(),
            fundArrivalAmount: arrival.fundArrivalAmount,
            depositSourceEntryId: transferAccountsUnchanged
              ? (bodyHasDepositLot ? (bodyDepositLotId || null) : entry.depositSourceEntryId)
              : null,
            principalAmount: liabilityMode ? amountAbs : null,
            interestAmount: liabilityMode ? 0 : null,
            feeAmount: liabilityMode ? 0 : null,
          },
        });
        return;
      }

  if (type === "investment") {
    changedInvestment = true;
    const accountIdFormData = String(body.accountId ?? body.investAccountId ?? "").trim();
    const cashAccountIdFormData = String(body.cashAccountId ?? "").trim();
    const fundCode = String(body.fundCode ?? "").trim() || null;
    const wealthProductIdInput = String(body.wealthProductId ?? "").trim();
    const depositProductIdInput = String(body.depositProductId ?? "").trim();
    const metalTypeIdInput = String(body.metalTypeId ?? "").trim();
    const metalUnitIdInput = String(body.metalUnitId ?? "").trim();
    const insuranceProductId = String(body.insuranceProductId ?? "").trim() || entry.insuranceProductId || null;
    const ownerGroupIdFromBody = String(body.ownerGroupId ?? "").trim() || null;
    const productType = String(body.fundProductType ?? "fund").trim();
    const subtype = String(body.fundSubtype ?? body.subtype ?? "buy").trim();
    const validSubtypes = Object.values(FundSubtype);
    const fundSubtypeValue: FundSubtype = validSubtypes.includes(subtype as FundSubtype)
      ? (subtype as FundSubtype)
      : FundSubtype.buy;
    const isDividendReinvest = fundSubtypeValue === FundSubtype.dividend_reinvest;
    const isDividendCash = fundSubtypeValue === FundSubtype.dividend_cash;
    const finalFundSubtype: FundSubtype = isDividendReinvest ? FundSubtype.buy : fundSubtypeValue;
    const buyResultStatus = String(body.buyResultStatus ?? "normal").trim();
    // 只有请求真的带了退回口径时，才允许按「无退回」去撤掉退款腿：
    // 部分调用方只 PUT 少数字段（备注/标签），缺省值不能当成「用户清空了退回」。
    const buyRefundSpecified = body.buyResultStatus !== undefined || body.refundAmount !== undefined;
    const linkedRefundEntryId = String(body.linkedRefundEntryId ?? "").trim() || null;
    const refundAmountRaw = parseMoney(body.refundAmount);
    const refundDateStr = String(body.refundDate ?? "").trim();
    const refundAmount = refundAmountRaw > 0 ? Math.abs(refundAmountRaw) : null;
    const refundDate = refundDateStr ? dateFromYmd(refundDateStr) : null;
    const redeemLike = fundSubtypeValue === FundSubtype.redeem || fundSubtypeValue === FundSubtype.switch_out;
    const sourceValue = isDividendReinvest ? "dividend" : String(body.source ?? entry.source ?? "manual").trim();
    const isOpeningEdit = sourceValue === "opening";
    const isBuyFailedRefund = fundSubtypeValue === FundSubtype.buy_failed && sourceValue === "regular_invest_refund";
    const cashReceivingLike = redeemLike || isDividendCash || isBuyFailedRefund;
    const isInsuranceEdit = sourceValue === "insurance" || (
      sourceValue === "opening" &&
      (Boolean(body.insuranceAction) || Boolean(insuranceProductId) || Boolean(entry.insuranceAction))
    );
    const insuranceActionForEdit = isInsuranceEdit
      ? normalizeInsuranceAction(
          body.insuranceAction,
          normalizeInsuranceAction(
            entry.insuranceAction,
            redeemLike ? "refund" : "premium",
          ),
        )
      : null;
    const insuranceCashInEdit =
      isInsuranceEdit && (insuranceActionForEdit === "refund" || insuranceActionForEdit === "dividend" || insuranceActionForEdit === "maturity");

    let investAcc = isInsuranceEdit && !accountIdFormData
      ? null
      : accountIdFormData
        ? await tx.account.findUnique({ where: { id: accountIdFormData } })
        : null;
    let resolvedInsuranceProductName: string | null = null;

    if (isInsuranceEdit) {
      if (!insuranceProductId) throw new Error("请选择保险产品");
      const insuranceProduct = await tx.insuranceProduct.findFirst({
        where: { id: insuranceProductId, householdId },
      });
      if (!insuranceProduct) throw new Error("保险产品不存在");
      if (
        insuranceActionForEdit &&
        insuranceActionForEdit !== entry.insuranceAction &&
        !isInsuranceActionAllowedForProduct(insuranceActionForEdit, {
          productType: insuranceProduct.productType,
        })
      ) {
        throw new DetailValidationError("INSURANCE_ACTION_NOT_ALLOWED", "该保单类型不支持此操作");
      }
      if (!insuranceProduct.ownerGroupId) throw new Error("该保险产品缺少投保人");
      if (ownerGroupIdFromBody && ownerGroupIdFromBody !== insuranceProduct.ownerGroupId) throw new Error("投保人与保险产品不一致");
      resolvedInsuranceProductName = insuranceProduct.name;
      if (!investAcc) {
        investAcc = await tx.account.findUnique({ where: { id: insuranceProduct.accountId } });
      }
      if (!investAcc || !isInsuranceAccount(investAcc)) {
        const effectiveOwnerId = insuranceProduct.ownerGroupId || ownerGroupIdFromBody;
        if (!effectiveOwnerId) throw new Error("该保险产品缺少投保人");
        if (!insuranceProduct.institutionId) throw new Error("该保险产品缺少承保机构");
        investAcc = await getOrCreateInsuranceAccount(tx, effectiveOwnerId, householdId, insuranceProduct.institutionId);
        await tx.insuranceProduct.update({
          where: { id: insuranceProduct.id },
          data: { accountId: investAcc.id },
        });
      }
    }

    if ((productType === "wealth" || productType === "advisor") && !cashReceivingLike && !isOpeningEdit) {
      const requestedCashAccountId = cashAccountIdFormData || (entry.accountId !== investAcc?.id ? entry.accountId : "");
      investAcc = await resolveOrCreateWealthAccount(tx, {
        householdId,
        cashAccountId: requestedCashAccountId,
        requestedAccountId: investAcc?.id ?? (accountIdFormData || null),
        accountProductType: productType === "advisor" ? "advisor" : "wealth",
      });
    }

    if (!investAcc) throw new Error("请选择投资账户");
    if (productType === "deposit" && redeemLike) {
      const depositSourceEntryId = String(body.depositSourceEntryId ?? "").trim() || entry.depositSourceEntryId || null;
      if (!depositSourceEntryId) {
        throw new DetailValidationError("DEPOSIT_LOT_REQUIRED", "A deposit lot is required for redemption");
      }
      await assertDepositRedemptionDateAllowed({
        tx,
        householdId,
        lotId: depositSourceEntryId,
        depositAccountId: investAcc.id,
        redemptionDate: date,
      });
    }
    investmentAccId = investAcc.id;
    const hasFundUnits = Object.prototype.hasOwnProperty.call(body, "fundUnits");
    const fundUnitsInput = hasFundUnits ? positiveNumber(body.fundUnits) : null;
    const metalQuantityInput = positiveNumber(body.metalQuantity ?? body.fundUnits);
    const metalUnitPriceInput = positiveNumber(body.metalUnitPrice ?? body.fundNav);
    const metalFeeInput = positiveNumber(body.metalFee ?? body.fundFee);
    const fundUnitsDecimals = normalizeFundUnitsDecimals(investAcc.fundUnitsDecimals);
    const roundedFundUnits = fundUnitsInput != null ? roundFundUnits(fundUnitsInput, fundUnitsDecimals) : null;
    const roundedMetalQuantity = metalQuantityInput != null ? roundFundUnits(metalQuantityInput, resolveQuantityDecimals("metal", fundUnitsDecimals)) : roundedFundUnits;
    const isMetalProduct = productType === "metal";
    const metalType = productType === "metal" && metalTypeIdInput
      ? await tx.preciousMetalType.findFirst({
          where: {
            id: metalTypeIdInput,
            isActive: true,
            OR: [{ householdId }, { householdId: null }],
          },
        })
      : null;
    const metalUnit = productType === "metal" && metalUnitIdInput
      ? await tx.preciousMetalUnit.findFirst({
          where: {
            id: metalUnitIdInput,
            isActive: true,
            OR: [{ householdId }, { householdId: null }],
          },
        })
      : null;
    if (productType === "metal" && !metalType) throw new Error("请选择贵金属品种");
    if (productType === "metal" && !metalUnit) throw new Error("请选择贵金属单位");
    const fundNameInput = String(body.fundName ?? "").trim();
    // 买入账户（`cashAccId`）在这之后才解析，这里只能先用投资账户币种建产品；
    // 随后 `assertSameWealthCurrency` 会核对此币种与买入账户一致，不会留下偏差。
    const isWealthLikeProduct = productType === "wealth" || productType === "advisor";
    const wealthProduct = isWealthLikeProduct
      ? await resolveOrCreateWealthProduct(tx, {
          householdId,
          institutionId: investAcc.institutionId,
          productType: productType === "advisor" ? "advisor" : "wealth",
          currency: investAcc.currency,
          productId: wealthProductIdInput,
          name: fundNameInput,
        })
      : null;
    if (isWealthLikeProduct && !wealthProduct) throw new Error("请选择或新增理财产品");
    const depositProduct = productType === "deposit"
      ? await resolveOrCreateDepositProduct(tx, {
          householdId,
          productId: depositProductIdInput || entry.depositProductId,
          name: fundNameInput,
          institutionId: investAcc.institutionId ?? null,
          currency: investAcc.currency ?? entry.currency ?? "CNY",
        })
      : null;
    if (productType === "deposit" && !depositProduct) throw new Error("Please select or add a deposit product");

        let cashAccId: string | null = null;
        let cashAccName: string | null = null;
        let cashAccCurrency: string | null = null;
        if (cashAccountIdFormData) {
          const cashAcc = await tx.account.findUnique({ where: { id: cashAccountIdFormData } });
          if (cashAcc) { cashAccId = cashAcc.id; cashAccName = cashAcc.name; cashAccCurrency = cashAcc.currency; }
        }
        if (!cashAccId && !isDividendReinvest && !isOpeningEdit) {
          if (isInsuranceEdit) {
            // 保险 TxRecord 口径：accountId = 资金账户，toAccountId = 保险账户；
            // 兼容历史上方向相反的旧行：挑不是保险账户的那一侧当资金账户。
            for (const candidateId of [entry.accountId, entry.toAccountId]) {
              if (!candidateId || candidateId === investAcc.id) continue;
              const acc = await tx.account.findUnique({ where: { id: candidateId } });
              if (acc) { cashAccId = acc.id; cashAccName = acc.name; cashAccCurrency = acc.currency; break; }
            }
          } else if (redeemLike) {
            if (entry.toAccountId) {
              const acc = await tx.account.findUnique({ where: { id: entry.toAccountId } });
              if (acc) { cashAccId = acc.id; cashAccName = acc.name; cashAccCurrency = acc.currency; }
            }
          } else {
            if (entry.accountId && entry.accountId !== investAcc.id) {
              const acc = await tx.account.findUnique({ where: { id: entry.accountId } });
              if (acc) { cashAccId = acc.id; cashAccName = acc.name; cashAccCurrency = acc.currency; }
            }
          }
        }
        if (isWealthLikeProduct && wealthProduct && !isOpeningEdit) {
          if (!cashAccId) throw new Error("请选择理财资金账户");
          assertSameWealthCurrency({ name: cashAccName, currency: cashAccCurrency }, investAcc);
        }

        let recordAccountId: string;
        let recordAccountName: string;
        let recordToAccountId: string | null;
        let recordToAccountName: string | null;
        let signedAmount: number;

        const hasFundFee = Object.prototype.hasOwnProperty.call(body, "fundFee");
        const fundArrivalAmount = parseMoney(body.fundArrivalAmount);
        const depositSourceEntryId = String(body.depositSourceEntryId ?? "").trim() || null;
        const fundFee = hasFundFee ? parseMoney(body.fundFee) : toNumber(entry.fundFee);

        if (isInsuranceEdit) {
          if (sourceValue === "opening") {
            // 期初建账单边分录：挂在保险账户上、金额为正。
            recordAccountId = investAcc.id;
            recordAccountName = investAcc.name;
            recordToAccountId = null;
            recordToAccountName = null;
            signedAmount = insuranceCashInEdit ? -amountAbs : amountAbs;
          } else {
            // 保险 TxRecord 统一：accountId = 资金账户，toAccountId = 保险账户。
            recordAccountId = cashAccId ?? investAcc.id;
            recordAccountName = cashAccName ?? investAcc.name;
            recordToAccountId = investAcc.id;
            recordToAccountName = investAcc.name;
            signedAmount = insuranceCashInEdit ? amountAbs : -amountAbs;
          }
        } else if (isOpeningEdit) {
          // 期初建账：单边挂在投资账户上，无对向账户、金额为正。
          recordAccountId = investAcc.id;
          recordAccountName = investAcc.name;
          recordToAccountId = null;
          recordToAccountName = null;
          signedAmount = amountAbs;
        } else if (cashReceivingLike) {
          recordAccountId = investAcc.id;
          recordAccountName = investAcc.name;
          recordToAccountId = cashAccId ?? investAcc.id;
          recordToAccountName = cashAccName ?? investAcc.name;
          signedAmount = isDividendCash
            ? amountAbs
            : (fundArrivalAmount > 0
                ? fundArrivalAmount
                : Math.max(0, amountAbs - (fundFee > 0 ? fundFee : 0)));
        } else if (isDividendReinvest) {
          recordAccountId = investAcc.id;
          recordAccountName = investAcc.name;
          recordToAccountId = investAcc.id;
          recordToAccountName = investAcc.name;
          signedAmount = 0;
        } else {
          recordAccountId = cashAccId ?? investAcc.id;
          recordAccountName = cashAccName ?? investAcc.name;
          recordToAccountId = investAcc.id;
          recordToAccountName = investAcc.name;
          signedAmount = -amountAbs;
        }

        const recalculatedRefundUnits = (
          finalFundSubtype === FundSubtype.buy &&
          !isDividendReinvest &&
          sourceValue !== "insurance" &&
          !isMetalProduct &&
          buyResultStatus === "refund" &&
          refundAmount &&
          refundAmount > 0
        )
          ? calculateConfirmedBuyUnits({
              grossAmount: amountAbs,
              refundAmount,
              fee: fundFee > 0 ? fundFee : 0,
              nav: positiveNumber(body.fundNav) ?? toNumber(entry.fundNav),
              roundUnits: (value) => roundFundUnits(value, fundUnitsDecimals),
            })
          : null;

        const isFundLikeIndependentEdit =
          !isInsuranceEdit &&
          !isMetalProduct &&
          productType !== "wealth" &&
          productType !== "deposit" &&
          (!!fundCode && (productType === "fund" || productType === "money" || productType === "money_fund"));
        const independentFundTransaction = isFundLikeIndependentEdit
          ? await findFundTransactionForEntryId(tx, { id: entryId, householdId })
          : null;
        if (isFundLikeIndependentEdit && !independentFundTransaction) {
          throw new Error("基金交易不存在或尚未完成迁移");
        }
        let independentFundCategoryId: string | null = null;
        let independentFundCategoryName: string | null = null;
        if (independentFundTransaction && fundCode) {
          const confirmDateValue = toDateOrNull(body.fundConfirmDate);
          const arrivalDateValue = toDateOrNull(body.fundArrivalDate);
          const arrivalAmountValue = parseMoney(body.fundArrivalAmount) || null;
          const fundNameValue = profileEditFundDisplayName ?? inputEditFundDisplayName ?? normalizeFundDisplayName(fundCode, independentFundTransaction.fundName) ?? fundCode;
          const updateUnits = recalculatedRefundUnits ?? (hasFundUnits ? roundedFundUnits : independentFundTransaction.units);
          await tx.fundTransaction.update({
            where: { id: independentFundTransaction.id },
            data: {
              fundAccountId: investAcc.id,
              cashAccountId: isDividendReinvest ? null : cashAccId ?? null,
              cashEntryId: isDividendReinvest ? null : undefined,
              fundCode,
              fundName: fundNameValue,
              fundProductType: productType === "money_fund" ? "money" : (productType as any),
              fundSubtype: finalFundSubtype,
              source: sourceValue,
              applyDate: date,
              confirmDate: confirmDateValue,
              arrivalDate: arrivalDateValue,
              grossAmount: isDividendReinvest ? 0 : amountAbs,
              refundAmount: buyResultStatus === "refund" ? refundAmount ?? 0 : 0,
              arrivalAmount: isDividendReinvest ? null : arrivalAmountValue,
              fee: isDividendReinvest ? null : hasFundFee ? (fundFee > 0 ? fundFee : null) : independentFundTransaction.fee,
              nav: positiveNumber(body.fundNav),
              units: updateUnits,
              note: note || null,
            },
          });
          if (isDividendReinvest) {
            await detachFundTransactionCashFlow(tx, {
              householdId,
              fundTransactionId: independentFundTransaction.id,
              cashEntryId: independentFundTransaction.cashEntryId,
              source: sourceValue,
            });
          }
          independentFundCategoryName = getInvestmentCategoryName({
            fundProductType: productType === "money_fund" ? "money" : productType,
            fundSubtype: finalFundSubtype,
            source: sourceValue,
          });
          const independentFundCategory = independentFundCategoryName
            ? await resolveCategorySnapshot(tx, householdId, {
                categoryName: independentFundCategoryName,
                type: "investment",
              })
            : null;
          independentFundCategoryId = independentFundCategory?.id ?? null;
          independentFundCategoryName = independentFundCategory?.name ?? independentFundCategoryName;
          if (independentFundTransaction.cashEntryId && cashAccId && signedAmount !== 0 && !isDividendReinvest) {
            const cashFlowKind =
              finalFundSubtype === FundSubtype.redeem || finalFundSubtype === FundSubtype.switch_out
                ? FundCashFlowKind.redeem_in
                : finalFundSubtype === FundSubtype.dividend_cash
                  ? FundCashFlowKind.dividend_in
                  : FundCashFlowKind.buy_out;
            const cashFlowDate = getFundCashFlowDate({
              kind: cashFlowKind,
              applyDate: date,
              arrivalDate: arrivalDateValue,
              requestedDate: date,
            });
            await tx.fundTransactionCashFlow.upsert({
              where: { id: `cff_${independentFundTransaction.cashEntryId}` },
              create: {
                id: `cff_${independentFundTransaction.cashEntryId}`,
                fundTransactionId: independentFundTransaction.id,
                txRecordId: independentFundTransaction.cashEntryId,
                kind: cashFlowKind,
                amount: Math.abs(signedAmount),
                flowDate: cashFlowDate,
                accountId: cashAccId,
              },
              update: {
                kind: cashFlowKind,
                amount: Math.abs(signedAmount),
                flowDate: cashFlowDate,
                accountId: cashAccId,
              },
            });
            await upsertEntryBusinessCashFlowLink(tx, {
              householdId,
              cashEntryId: independentFundTransaction.cashEntryId,
              fundTransactionId: independentFundTransaction.id,
              businessType: "fund",
              cashFlowDirection: signedAmount < 0 ? "outflow" : "inflow",
              source: sourceValue,
              note: "Linked cash flow to fund transaction",
              metadata: {
                splitRecord: true,
                independentBusinessTransaction: true,
              },
            });
          }
        }

        await tx.txRecord.update({
          where: { id: entryId },
          data: {
            amount: signedAmount,
            accountId: recordAccountId,
            accountName: recordAccountName,
            categoryId: independentFundCategoryId,
            categoryName: independentFundCategoryName,
            toAccountId: recordToAccountId,
            toAccountName: recordToAccountName,
            fundCode: null,
            fundName: isFundLikeIndependentEdit || isMetalProduct ? null : (resolvedInsuranceProductName || wealthProduct?.name || depositProduct?.name || effectiveEditFundDisplayName || normalizeFundDisplayName(fundCode ?? "", entry.fundName) || entry.fundName),
            wealthProductId: wealthProduct?.id ?? null,
            depositProductId: depositProduct?.id ?? (productType === "deposit" ? null : entry.depositProductId),
            metalTypeId: metalType?.id ?? null,
            metalTypeName: metalType?.name ?? null,
            metalUnitId: metalUnit?.id ?? null,
            metalUnitName: metalUnit ? (metalUnit.symbol ? `${metalUnit.name}(${metalUnit.symbol})` : metalUnit.name) : null,
            metalQuantity: isMetalProduct ? roundedMetalQuantity : null,
            metalUnitPrice: isMetalProduct ? metalUnitPriceInput : null,
            metalFee: isMetalProduct ? (metalFeeInput ?? (hasFundFee ? (fundFee > 0 ? fundFee : null) : entry.metalFee != null ? toNumber(entry.metalFee) : null)) : null,
            insuranceProductId,
            insuranceAction: insuranceActionForEdit ?? entry.insuranceAction,
            insuranceProductName: isInsuranceEdit
              ? (resolvedInsuranceProductName ?? entry.insuranceProductName ?? entry.fundName)
              : entry.insuranceProductName,
            fundProductType: isFundLikeIndependentEdit || isInsuranceEdit ? null : (productType as any) || null,
            fundSubtype: isFundLikeIndependentEdit
              ? null
              : isInsuranceEdit
                ? (insuranceCashInEdit ? FundSubtype.redeem : FundSubtype.buy)
                : finalFundSubtype,
            fundConfirmDate: isFundLikeIndependentEdit || isMetalProduct ? null : toDateOrNull(body.fundConfirmDate),
            fundArrivalDate: isFundLikeIndependentEdit || isMetalProduct ? null : toDateOrNull(body.fundArrivalDate),
            fundArrivalAmount: isFundLikeIndependentEdit || isDividendReinvest ? null : parseMoney(body.fundArrivalAmount) || null,
            fundUnits: isFundLikeIndependentEdit || isMetalProduct ? null : (recalculatedRefundUnits ?? (hasFundUnits ? roundedFundUnits : entry.fundUnits)),
            fundNav: isFundLikeIndependentEdit || isMetalProduct ? null : positiveNumber(body.fundNav),
            fundFee: isFundLikeIndependentEdit || isMetalProduct || isDividendReinvest ? null : hasFundFee ? (fundFee > 0 ? fundFee : null) : entry.fundFee,
            depositAnnualRate: parseMoney(body.depositAnnualRate) || null,
            depositInterest: parseMoney(body.depositInterest) || null,
            depositSourceEntryId,
            source: sourceValue,
            date,
            postedAt,
            type: TransactionType.investment,
            note: note || null,
          },
        });
        newDepositSourceEntryId = depositSourceEntryId;
        if (
          isInsuranceEdit &&
          insuranceProductId &&
          (insuranceActionForEdit === "refund" || insuranceActionForEdit === "maturity")
        ) {
          await applyInsuranceTerminalPolicyStatus(tx, {
            householdId,
            insuranceProductId,
            action: insuranceActionForEdit,
          });
        }

        if (
          !isFundLikeIndependentEdit &&
          finalFundSubtype === FundSubtype.buy &&
          !isDividendReinvest &&
          sourceValue !== "insurance" &&
          !isMetalProduct &&
          buyResultStatus === "refund" &&
          refundAmount &&
          refundAmount > 0 &&
          fundCode &&
          cashAccId
        ) {
          const effectiveRefundDate =
            refundDate ??
            toDateOrNull(body.fundArrivalDate) ??
            toDateOrNull(body.fundConfirmDate) ??
            date;
          const refundResult = await upsertFundBuyRefundRecord(tx, {
            householdId,
            linkedRefundEntryId,
            buyEntryId: entry.id,
            buyDate: date,
            refundDate: effectiveRefundDate,
            refundAmount,
            fundAccountId: investAcc.id,
            fundAccountName: investAcc.name,
            cashAccountId: cashAccId,
            cashAccountName: cashAccName ?? "",
            currency: investAcc.currency ?? entry.currency ?? "CNY",
            fundCode,
            fundName: resolvedInsuranceProductName || wealthProduct?.name || effectiveEditFundDisplayName || normalizeFundDisplayName(fundCode ?? "", entry.fundName) || entry.fundName,
            fundProductType: productType,
            fundConfirmDate: toDateOrNull(body.fundConfirmDate),
            fundArrivalDate: effectiveRefundDate,
            regularInvestPlanId: entry.regularInvestPlanId ?? null,
            note: regularInvestRefundNote(
              fundCode,
              resolvedInsuranceProductName || wealthProduct?.name || effectiveEditFundDisplayName || fundCode,
              refundAmount,
              date,
              cashAccCurrency ?? investAcc.currency ?? entry.currency ?? "CNY",
              note,
            ),
          });
          if (refundResult) {
            balanceChangesToApply.set(refundResult.record.id, refundResult.created
              ? { entryId: refundResult.record.id }
              : { entryId: refundResult.record.id, previous: refundResult.previous });
          }
        } else if (finalFundSubtype === FundSubtype.buy && !isDividendReinvest && linkedRefundEntryId) {
          const linkedRefundEntry = await tx.txRecord.findFirst({
            where: {
              id: linkedRefundEntryId,
              householdId,
              fundSubtype: FundSubtype.buy_failed,
              source: "regular_invest_refund",
            },
            select: BALANCE_ENTRY_SELECT,
          });
          if (linkedRefundEntry) {
            const deleted = await tx.txRecord.updateMany({
              where: {
                id: linkedRefundEntry.id,
                householdId,
                fundSubtype: FundSubtype.buy_failed,
                source: "regular_invest_refund",
                deletedAt: null,
              },
              data: { deletedAt: new Date() },
            });
            if (deleted.count > 0) {
              balanceChangesToApply.set(linkedRefundEntry.id, {
                entryId: linkedRefundEntry.id,
                previous: linkedRefundEntry,
              });
            }
          }
        }
        // 退款腿可能挂在独立基金交易上，也可能是历史迁移行；两种都要能定位。
        const buyRefundFundTransactionId = independentFundTransaction?.id
          ?? (await tx.fundTransaction.findFirst({
            where: { cashEntryId: entryId, householdId, deletedAt: null },
            select: { id: true },
          }))?.id
          ?? null;
        if (
          independentFundTransaction &&
          finalFundSubtype === FundSubtype.buy &&
          !isDividendReinvest &&
          buyResultStatus === "refund" &&
          refundAmount &&
          refundAmount > 0 &&
          cashAccId
        ) {
          const effectiveRefundDate =
            refundDate ??
            toDateOrNull(body.fundArrivalDate) ??
            toDateOrNull(body.fundConfirmDate) ??
            date;
          const refundCashFlow = await upsertFundTransactionRefundCashFlow(tx, {
            householdId,
            fundTransactionId: independentFundTransaction.id,
            linkedRefundEntryId,
            refundDate: effectiveRefundDate,
            refundAmount,
            cashAccountId: cashAccId,
            cashAccountName: cashAccName ?? "",
            currency: cashAccCurrency ?? investAcc.currency ?? entry.currency ?? "CNY",
            source: "regular_invest_refund",
            note: regularInvestRefundNote(
              fundCode,
              effectiveEditFundDisplayName || fundCode,
              refundAmount,
              date,
              cashAccCurrency ?? investAcc.currency ?? entry.currency ?? "CNY",
              note,
            ),
          });
          if (refundCashFlow) {
            balanceChangesToApply.set(refundCashFlow.record.id, refundCashFlow.created
              ? { entryId: refundCashFlow.record.id }
              : { entryId: refundCashFlow.record.id, previous: refundCashFlow.previous });
          }
        } else if (
          buyRefundFundTransactionId &&
          finalFundSubtype === FundSubtype.buy &&
          !isDividendReinvest &&
          buyRefundSpecified &&
          !(buyResultStatus === "refund" && refundAmount && refundAmount > 0)
        ) {
          // 退回金额被改成 0 / 清空：退款腿（source=regular_invest_refund 的资金流水）一并撤掉，
          // 否则记录里仍留着那笔「买入退回」，买入行也继续显示部分退回。
          const refundFlows = await tx.fundTransactionCashFlow.findMany({
            where: { fundTransactionId: buyRefundFundTransactionId, kind: FundCashFlowKind.refund_in },
            select: { txRecordId: true },
          });
          const refundCandidateIds = Array.from(new Set([
            ...refundFlows.map((flow) => flow.txRecordId),
            linkedRefundEntryId,
          ].filter((id): id is string => !!id)));
          if (refundCandidateIds.length > 0) {
            // 先无条件摘掉流水指针：即使退款行在上面的分支里已被软删，
            // 残留的 refund_in 流水仍会让买入行显示「部分退回」。
            await tx.fundTransactionCashFlow.deleteMany({
              where: {
                fundTransactionId: buyRefundFundTransactionId,
                txRecordId: { in: refundCandidateIds },
              },
            });
            const refundEntries = await tx.txRecord.findMany({
              where: {
                id: { in: refundCandidateIds },
                householdId,
                source: "regular_invest_refund",
                deletedAt: null,
              },
              select: BALANCE_ENTRY_SELECT,
            });
            if (refundEntries.length > 0) {
              const refundEntryIdList = refundEntries.map((row) => row.id);
              await tx.entryBusinessLink.updateMany({
                where: { householdId, cashEntryId: { in: refundEntryIdList } },
                data: { deletedAt: new Date() },
              });
              await tx.txRecord.updateMany({
                where: { id: { in: refundEntryIdList }, householdId, deletedAt: null },
                data: { deletedAt: new Date() },
              });
              for (const row of refundEntries) {
                balanceChangesToApply.set(row.id, { entryId: row.id, previous: row });
              }
            }
          }
        }

if (!isInsuranceEdit && isMetalProduct) {
  await recalcPreciousMetalPositions(investAcc.id).catch(logger.catchLog("操作失败", "route.ts"));
} else if (!isInsuranceEdit) {
  await recalcFundPositions(investAcc.id, fundCode ? [fundCode] : undefined).catch(logger.catchLog("操作失败", "route.ts"));
}
return;
      }

      if (type === "advance") {
        const accountId = posting?.id;
        const categoryId = String(body.categoryId ?? "").trim();
        const preferredAdvanceAccountId = String(body.advanceAccountId ?? "").trim();
        if (!accountId) throw new Error("请选择资金账户");
        if (!counterpartyInstitutionId) throw new Error("请选择往来对象");
        const [acc, cat] = await Promise.all([
          tx.account.findUnique({ where: { id: accountId } }),
          resolveCategorySnapshot(tx, householdId, { categoryId, type: "advance" }),
        ]);
        if (!acc) throw new Error("账户不存在");
        if (!isAdvanceFundingAccount(acc)) throw new Error("贷款、定期存款、基金/股票持仓和理财账户不能用于代付记账");
        const resolvedAdvance = await resolveOrCreateAdvanceAccount(tx, {
          householdId,
          cashAccountId: acc.id,
          liabilityObjectId: counterpartyInstitutionId,
          preferredAccountId: preferredAdvanceAccountId,
        });
        advanceAccountId = resolvedAdvance.account.id;
        const transfer = resolveAdvanceTransfer({ amount: amountRaw, cashAccount: acc, advanceAccount: resolvedAdvance.account });
        const statementMonth = transferEntryStatementMonth(date, transfer.fromAccount, transfer.toAccount);
        await tx.txRecord.update({
          where: { id: entryId },
          data: {
            amount: transfer.transferAmount,
            currency: acc.currency,
            accountId: transfer.fromAccount.id,
            accountName: transfer.fromAccount.name,
            toAccountId: transfer.toAccount.id,
            toAccountName: transfer.toAccount.name,
            categoryId: cat?.id ?? null,
            categoryName: cat?.name ?? null,
            counterpartyInstitutionId: resolvedAdvance.objectId,
            counterpartyInstitutionName: resolvedAdvance.objectName,
            statementMonth,
            date,
            postedAt,
            type: TransactionType.transfer,
            source: "advance",
            note: note || transfer.defaultNote,
            toNote: null,
            fundCode: null,
            fundProductType: null,
            fundSubtype: null,
          },
        });
        return;
      }

      if (type !== "expense" && type !== "income") throw new Error("类型不正确");

      const accountId = posting?.id;
      const categoryId = String(body.categoryId ?? "").trim();
      const categoryName = String(body.categoryName ?? "").trim();
      const bodyHasDepositLot = Object.prototype.hasOwnProperty.call(body, "depositSourceEntryId");
      const bodyDepositLotId = String(body.depositSourceEntryId ?? "").trim();
      const counterpartyInstitution = counterpartyInstitutionId
        ? await tx.institution.findFirst({
            where: { id: counterpartyInstitutionId, householdId, type: { in: [...INCOME_EXPENSE_INSTITUTION_TYPES] } },
          })
        : null;
      if (counterpartyInstitutionId && !counterpartyInstitution) {
        throw new Error("收支对向方不能选择往来人员、往来组织或家庭成员");
      }
      const keepFundDetail = body.keepFundDetail === true;

      const [acc, cat] = await Promise.all([
        accountId ? tx.account.findUnique({ where: { id: accountId }, include: { Institution: true } }) : Promise.resolve(null),
        resolveCategorySnapshot(tx, householdId, {
          categoryId,
          categoryName,
          type: type === "income" ? "income" : "expense",
        }),
      ]);
      if (!acc) throw new Error("请选择账户");
      if (type === "income" && bodyHasDepositLot && bodyDepositLotId
        && !(await depositLotBelongsToAccount({ householdId, accountId: acc.id, lotId: bodyDepositLotId }))) {
        throw new Error("Deposit lot does not belong to the selected account");
      }
      if (type === "income" && bodyHasDepositLot && !bodyDepositLotId && isDepositAccount(acc)) {
        throw new Error("Deposit account income must be linked to a deposit lot");
      }
      // 账户没变时放行（编辑历史记录本身）；改挂账户按创建/批量共用的判定校验，
      // 存款账户在分类白名单内同样放行。
      const incomeExpenseCategoryName = cat?.name ?? categoryName ?? null;
      const sameAccount = accountId === entry.accountId;
      if (!sameAccount && !isIncomeExpensePostingAllowed(acc, incomeExpenseCategoryName, type === "income" ? "income" : "expense")) {
        throw new Error("贷款、定期存款、基金/股票持仓和理财账户不能用于普通收支记账");
      }

      const isFundTransaction = entry.toAccountId && entry.fundProductType;

      if (isFundTransaction) {
        if (keepFundDetail) {
          await tx.txRecord.update({
            where: { id: entryId },
            data: {
              accountId: entry.toAccountId ?? undefined,
              accountName: entry.toAccountName ?? "",
              amount: Math.abs(toNumber(entry.amount)),
            } as any,
          });
        } else {
          await tx.txRecord.update({
            where: { id: entryId },
            data: {
              toAccountId: null,
              toAccountName: null,
              fundCode: null,
              fundProductType: null,
              fundSubtype: null,
              fundUnits: null,
              fundNav: null,
              fundFee: null,
              fundConfirmDate: null,
              fundArrivalDate: null,
              fundArrivalAmount: null,
            },
          });
        }
      }

      const statementMonth = plainEntryStatementMonth(acc, type, date, postedAt);

      // Income currency: deposit interest follows the certificate currency; otherwise the
      // selected transaction currency wins, falling back to the posting account. Legacy
      // income rows stored no currency, so back-fill it on edit and follow the new account
      // when the account changes (user report 2026-10-18).
      let incomeCurrency: string | undefined;
      if (type === "income") {
        const incomeLotId = bodyHasDepositLot ? bodyDepositLotId : (entry.depositSourceEntryId ?? "");
        const incomeLotCurrency = incomeLotId
          ? (await tx.txRecord.findUnique({ where: { id: incomeLotId }, select: { currency: true } }))?.currency ?? null
          : null;
        if (incomeLotCurrency) {
          incomeCurrency = normalizeCurrency(incomeLotCurrency);
        } else if (requestedIncomeCurrency && supportsMultiCurrencyHierarchy(acc.kind)) {
          incomeCurrency = requestedIncomeCurrency;
        } else if (!entry.currency || entry.accountId !== acc.id) {
          incomeCurrency = normalizeCurrency(acc.currency);
        }
      }

      await tx.txRecord.update({
        where: { id: entryId },
        data: {
          amount: amountRaw,
          currency: type === "expense" ? posting?.currency : incomeCurrency,
          accountId: acc.id,
          accountName: acc.name,
          categoryId: cat ? cat.id : null,
          categoryName: cat?.name ?? null,
          counterpartyInstitutionId: counterpartyInstitution?.id ?? null,
          counterpartyInstitutionName: counterpartyInstitution?.name ?? null,
          statementMonth,
          toAccountId: null,
          toAccountName: null,
          ...plainEntryClearedFields(),
          ...(type === "income"
            ? { depositSourceEntryId: bodyHasDepositLot ? (bodyDepositLotId || null) : (entry.depositSourceEntryId ?? null) }
            : { depositSourceEntryId: null }),
        },
      });

      await tx.txRecord.update({
        where: { id: entry.id },
        data: {
          date,
          postedAt,
          type: type === "income" ? TransactionType.income : TransactionType.expense,
          note: note || null,
        },
      });
      if (body.counterpartyInstitutionId !== undefined && counterpartyInstitution && (type === "income" || type === "expense")) {
        const keyword = note || entry.note || "";
        if (keyword) {
          pendingStatementInstitutionRuleInput = {
            householdId,
            institutionId: counterpartyInstitution.id,
            institutionName: counterpartyInstitution.name,
            keyword,
            transactionType: type,
            source: "user_transaction_institution_edit",
          };
        }
      }
    }, TX_EDIT_TRANSACTION_OPTIONS);

    if ((body.categoryId !== undefined || body.categoryName !== undefined) && (type === "income" || type === "expense")) {
      const savedForLearning = await prisma.txRecord.findUnique({
        where: { id: entryId },
        select: {
          householdId: true,
          type: true,
          categoryId: true,
          categoryName: true,
          counterpartyInstitutionName: true,
          paymentChannelName: true,
          note: true,
        },
      });
      if (savedForLearning) {
        await upsertStatementCategoryRuleFromSavedRecord(prisma, savedForLearning, "user_category_edit");
      }
    }
    if (pendingStatementInstitutionRuleInput) {
      await upsertStatementInstitutionRuleFromUserEdit(prisma, pendingStatementInstitutionRuleInput);
    }

    if (changedInvestment) {
      await upsertLegacyCombinedEntryBusinessLinks([entryId]).catch(logger.catchLog("sync entry business link", "route.ts"));
      await syncIndependentBusinessTransactionFromTxRecord(prisma, { businessEntryId: entryId }).catch(
        logger.catchLog("sync independent business transaction", "route.ts"),
      );
    }
    const depositLotIdsToRefresh = new Set<string>();
    if (oldDepositSourceEntryId) depositLotIdsToRefresh.add(oldDepositSourceEntryId);
    if (newDepositSourceEntryId) depositLotIdsToRefresh.add(newDepositSourceEntryId);
    for (const lotId of depositLotIdsToRefresh) {
      await ensureDepositPlansForLot({ householdId, lotId }).catch(
        logger.catchLog("refresh deposit plans after detail edit", "route.ts"),
      );
      await runDueDepositPlansForLot({ householdId, lotId }).catch(
        logger.catchLog("run due deposit plans after detail edit", "route.ts"),
      );
    }

    // Refresh only the affected accounts. The entry-diff path advances stored
    // balances without folding the account's full history in the request.
    await applyEntryChangesToAccountBalances(Array.from(balanceChangesToApply.values())).catch(
      logger.catchLog("操作失败", "route.ts"),
    );

    // Invalidate credit-card cycle caches for all involved old/new accounts.
    const accountsToRecalc = new Set<string>();
    if (oldAccountId) accountsToRecalc.add(oldAccountId);
    if (oldToAccountId) accountsToRecalc.add(oldToAccountId);

    if (type === "transfer") {
      const fromAccountId = String(body.fromAccountId ?? body.accountId ?? "").trim();
      const toAccountId = String(body.toAccountId ?? "").trim();
      if (fromAccountId) accountsToRecalc.add(fromAccountId);
      if (toAccountId) accountsToRecalc.add(toAccountId);
      if (resolvedTransferFromAccountId) accountsToRecalc.add(resolvedTransferFromAccountId);
      if (resolvedTransferToAccountId) accountsToRecalc.add(resolvedTransferToAccountId);
    } else if (type === "investment") {
      if (investmentAccId) accountsToRecalc.add(investmentAccId);
      const cashId = String(body.cashAccountId ?? "").trim();
      const recalcFundSubtype = String(body.fundSubtype ?? body.subtype ?? "").trim();
      if (cashId && recalcFundSubtype !== FundSubtype.dividend_reinvest) accountsToRecalc.add(cashId);
    } else if (posting) {
      if (advanceAccountId) accountsToRecalc.add(advanceAccountId);
      accountsToRecalc.add(posting.id);
    }

    const billImpactAfter = await prisma.txRecord.findUnique({
      where: { id: entryId },
      select: CREDIT_BILL_IMPACT_SELECT,
    });
    await invalidateCreditCardCycleCacheForAccountIds(accountsToRecalc, {
      billImpact: { before: billImpactBefore, after: billImpactAfter },
    }).catch(
      logger.catchLog("信用卡账单缓存失效失败", "route.ts"),
    );
    if (changedInvestment) revalidateAfterInvestChange();
    else revalidateAfterTxChange();

    // Return the updated record
    const updated = await prisma.txRecord.findUnique({
      where: { id: entryId },
      include: {
        ...entryBusinessLinkSummaryInclude,
        EntryTag: { include: { Tag: true } },
        Attachment: { select: { id: true, name: true, mimeType: true, url: true } },
        account: { include: { Institution: { select: { name: true } } } },
        toAccount: { include: { Institution: { select: { name: true } } } },
      },
    });

    if (!updated) {
      return NextResponse.json({ ok: false, code: "UPDATED_ENTRY_NOT_FOUND", error: "更新后记录不存在" }, { status: 404 });
    }
    const mobile = body.mobileList === true;
    const balanceChanged = balanceChangesToApply.size !== 1 || balanceEntrySnapshotChanged(previousBalanceEntry, updated);
    const sameLegs = previousBalanceEntry && previousBalanceEntry.accountId === updated.accountId
      && previousBalanceEntry.toAccountId === updated.toAccountId;
    const stableRow = mobile && sameLegs && previousBalanceEntry.date.getTime() === updated.date.getTime()
      && previousBalanceEntry.type === updated.type && previousBalanceEntry.source === updated.source
      && balanceChangesToApply.size === 1;
    const viewAccountId = typeof body.viewAccountId === "string" ? body.viewAccountId : undefined;
    const [, balances] = await Promise.all([
      saveEntryUndo(prisma, ctx, undo, "edit", "编辑明细"),
      mobile && balanceChanged && sameLegs && accountsToRecalc.size === 1 && (type === "income" || type === "expense")
        ? readCashEditBalances(ctx, updated.account) : undefined,
    ]);

    return NextResponse.json({
      ok: true,
      ...(mobile ? {
        accountIds: [...accountsToRecalc], balanceChanged, balances,
        mobileRow: stableRow && (!viewAccountId || viewAccountId === updated.accountId || viewAccountId === updated.toAccountId)
          ? mobileEntryFields(updated, viewAccountId) : undefined,
      } : {}),
      data: {
        id: updated.id,
        date: formatDateUtc(updated.date),
        postedAt: toDateOnlyLocal(updated.postedAt),
        createdAt: updated.createdAt?.toISOString?.() ?? null,
        updatedAt: updated.updatedAt?.toISOString?.() ?? null,
        entryOrigin: updated.entryOrigin ?? null,
        dayOrder: updated.dayOrder,
        amount: toNumber(updated.amount),
        currency: updated.currency ?? updated.account?.currency ?? updated.toAccount?.currency ?? "CNY",
        type: updated.type,
        categoryId: updated.categoryId,
        categoryName: updated.categoryName,
        accountId: updated.accountId,
        accountName: accountDisplayName(updated.account, updated.accountName),
        accountKind: updated.account?.kind ?? null,
        accountLiabilityDirection: updated.account?.liabilityDirection ?? null,
        accountIsSettlementAccount: isSettlementLiabilityAccountForDetail(updated.account),
        accountInstitutionName: updated.account?.Institution?.name ?? "",
        counterpartyInstitutionId: updated.counterpartyInstitutionId ?? null,
        counterpartyInstitutionName: updated.counterpartyInstitutionName ?? null,
        toAccountId: updated.toAccountId,
        toAccountName: accountDisplayName(updated.toAccount, updated.toAccountName),
        toAccountKind: updated.toAccount?.kind ?? null,
        toAccountLiabilityDirection: updated.toAccount?.liabilityDirection ?? null,
        toAccountIsSettlementAccount: isSettlementLiabilityAccountForDetail(updated.toAccount),
        toAccountInstitutionName: updated.toAccount?.Institution?.name ?? "",
        note: updated.note,
        fundSubtype: updated.fundSubtype,
        fundCode: updated.fundCode,
        fundName: updated.fundName,
        wealthProductId: updated.wealthProductId ?? null,
        depositProductId: updated.depositProductId ?? null,
        insuranceProductId: updated.insuranceProductId ?? null,
        fundProductType: updated.fundProductType,
        metalTypeId: updated.metalTypeId ?? null,
        metalTypeName: updated.metalTypeName ?? null,
        metalUnitId: updated.metalUnitId ?? null,
        metalUnitName: updated.metalUnitName ?? null,
        metalQuantity: updated.metalQuantity ? toNumber(updated.metalQuantity) : null,
        metalUnitPrice: updated.metalUnitPrice ? toNumber(updated.metalUnitPrice) : null,
        metalFee: updated.metalFee ? toNumber(updated.metalFee) : null,
        fundNav: updated.fundNav ? toNumber(updated.fundNav) : null,
        depositAnnualRate: updated.depositAnnualRate ? toNumber(updated.depositAnnualRate) : null,
        depositInterest: updated.depositInterest ? toNumber(updated.depositInterest) : null,
        depositSourceEntryId: updated.depositSourceEntryId ?? null,
        fundUnits: updated.fundUnits ? toNumber(updated.fundUnits) : null,
        fundFee: updated.fundFee ? toNumber(updated.fundFee) : null,
        fundConfirmDate: updated.fundConfirmDate ? formatDateUtc(updated.fundConfirmDate) : null,
        fundArrivalDate: updated.fundArrivalDate ? formatDateUtc(updated.fundArrivalDate) : null,
        fundArrivalAmount: updated.fundArrivalAmount ? toNumber(updated.fundArrivalAmount) : null,
        source: updated.source,
        ...buildEntryBusinessLinkSummary(updated),
        attachments: mapEntryAttachments(updated),
        entryTags: mapEntryTags(updated),
      },
    });
  } catch (err) {
    if (err instanceof DetailValidationError) {
      return NextResponse.json({ ok: false, code: err.code, error: err.message }, { status: err.status });
    }
    const msg = err instanceof Error ? err.message : "更新失败";
    console.error("PUT /api/v1/transactions/detail error:", err);
    return NextResponse.json({ ok: false, code: "INTERNAL_ERROR", error: msg }, { status: 500 });
  }
}

/* ────────────────── DELETE ────────────────── */

/**
 * DELETE /api/v1/transactions/detail?id=xxx
 *
 * Soft-deletes one transaction record and any linked independent business record.
 *
 * Response: { ok: true, deletedCount, deletedEntryIds, removedEntryIds, accountIds } | { ok: false, code, error }
 */
export async function DELETE(req: Request) {
  try {
    const ctx = await getApiHouseholdScope(req);
    const url = new URL(req.url);
    const id = (url.searchParams.get("id") ?? "").trim();

    if (!id) {
      return NextResponse.json({ ok: false, code: "MISSING_ID", error: "Missing id" }, { status: 400 });
    }

    const { householdId } = ctx;
    const txRecord = await prisma.txRecord.findUnique({ where: { id } });

    if (!txRecord) {
      return NextResponse.json({ ok: false, code: "ENTRY_NOT_FOUND", error: `Entry not found (id: ${id})` }, { status: 404 });
    }

    // Verify household
    if (txRecord.householdId && txRecord.householdId !== householdId) {
      return NextResponse.json({ ok: false, code: "ENTRY_NOT_IN_HOUSEHOLD", error: "Entry does not belong to the current household" }, { status: 403 });
    }
    if (txRecord.deletedAt) {
      return NextResponse.json({ ok: false, code: "ENTRY_NOT_FOUND", error: `Entry not found (id: ${id})` }, { status: 404 });
    }

    const result = await softDeleteEntriesByIds(ctx, [id], undefined, { linkedAction: "deleteBusiness" });
    if (result.deletedCount === 0 && result.keptBusinessCount === 0) {
      return NextResponse.json({ ok: false, code: "ENTRY_NOT_FOUND", error: `Entry not found (id: ${id})` }, { status: 404 });
    }

    return NextResponse.json({
      ok: true,
      deletedCount: result.deletedCount,
      deletedEntryIds: result.deletedEntryIds,
      removedEntryIds: result.removedEntryIds,
      accountIds: result.accountIds,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Delete failed";
    console.error("DELETE /api/v1/transactions/detail error:", err);
    return NextResponse.json({ ok: false, code: "INTERNAL_ERROR", error: msg }, { status: 500 });
  }
}
