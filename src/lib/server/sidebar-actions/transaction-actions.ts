"use server";

import { isInvestmentCashIn } from "@/lib/invest/cash-direction";
import { randomUUID } from "node:crypto";

import { prisma } from "@/lib/db/prisma";
import { AccountKind, CreditCardInstallmentSourceType, FundCashFlowKind, TransactionType, FundProductType, FundSubtype, Prisma } from "@prisma/client";
import { recalcFundPositions } from "@/lib/fund/recalcPosition";
import { calculateConfirmedBuyUnits } from "@/lib/fund/refund-link";
import { recalcPreciousMetalPositions } from "@/lib/metal/recalcPosition";
import { calculateWealthCashDividendProfit, recalcWealthPositions } from "@/lib/wealth-position";
import {
  applyEntryChangesToAccountBalances,
  BALANCE_ENTRY_SELECT,
  recalcAndSaveAccountBalance,
  type EntryBalanceChange,
} from "@/lib/server/account-balance";
import { readCashEditBalances } from "@/lib/server/scoped-account-balances";
import { CREDIT_BILL_IMPACT_SELECT, invalidateCreditCardCycleCacheForAccountIds } from "@/lib/server/credit-card-cycle-cache";
import {
  classifyTransactionEditImpact,
  isTransferCounterpartyOnlyBalanceChange,
  TRANSACTION_LINKED_ASSET_IMPACT_FIELDS,
  transactionEditImpactSelect,
} from "@/lib/transaction-edit-impact";
import { depositLotBelongsToAccount } from "@/lib/server/deposit-lot-options";
import { isDepositRedemptionDateAllowed, loadDepositLotBalance, loadLatestDepositInterestDate } from "@/lib/server/deposit-lot-balance";
import { prepareEntryUndo, saveCreatedEntryUndo, saveEntryUndo } from "@/lib/server/entry-undo";
import { isEntryReconciled } from "@/lib/server/entry-reconcile";
import { fundArrivalDate as computeFundArrivalDate, resolveFundDates, setFundDateRuleAuto } from "@/lib/fund/confirmDays";
import { setFundFeeRateByDate } from "@/lib/fund/feeRate";
import { createFundTransactionWithCashFlows, detachFundTransactionCashFlow, findFundTransactionForEntryId, syncFundTransactionsFromTxRecords, upsertFundTransactionRefundCashFlow, type FundCashFlowInput } from "@/lib/fund/transactions";
import { regularInvestRefundNote } from "@/lib/fund/regular-invest-display";
import { normalizeFundDisplayName, resolveFundName } from "@/lib/fund/fundProfile";
import { syncIndependentBusinessTransactionFromTxRecord } from "@/lib/server/business-transactions";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { attachEntryTags, replaceEntryTags } from "@/lib/server/entry-tags";
import { upsertEntryBusinessCashFlowLink } from "@/lib/server/entry-business-link";
import { revalidateAfterFundShellChange, revalidateAfterInvestChange, revalidateAfterTxChange } from "@/lib/server/revalidate";
import { isAdvanceFundingAccount, isDepositAccount, isIncomeExpensePostingAccount, isIncomeExpensePostingAllowed, isLoanOrSettlementAccountKind, isPureInvestmentAccount, isSpecialCashTargetAccount, supportsMultiCurrencyHierarchy } from "@/lib/account-kind-utils";
import { inferTransferLiabilityMode, liabilitySourceForMode, ORDINARY_TRANSFER_SOURCE } from "@/lib/liability";
import { normalizeFundUnitsDecimals, resolveQuantityDecimals, roundFundUnits } from "@/lib/fund/unit-precision";
import { resolveOrCreateDepositAccount } from "@/lib/server/deposit-account";
import { resolveOrCreateDepositProduct } from "@/lib/server/deposit-product";
import { resolveOrCreateWealthProduct } from "@/lib/server/wealth-product";
import { resolveOrCreateWealthAccount } from "@/lib/server/wealth-account";
import { isWealthLikeProductType } from "@/lib/investment-config";
import { createBondEntry, editBondEntry, bondEntryInputFromFormData } from "@/lib/server/bond-transactions";
import { resolveOrCreateAdvanceAccount } from "@/lib/server/advance-account";
import { createCreditCardInstallmentPlan } from "@/lib/server/credit-card-installment";
import { ENTRY_ORIGIN_MANUAL, ENTRY_ORIGIN_SCHEDULED_TASK, isCreditCardRepaymentTransfer, statementMonthForTransfer, TRANSACTION_SOURCE_METAL_EXTRACT, TRANSACTION_SOURCE_MONEY_INCOME } from "@/lib/transaction-semantics";
import { updateMetalExtractEntry } from "@/lib/server/sidebar-actions/metal-actions";
import { ensureDefaultCategory, ensureSettlementTransferCategory, resolveCategorySnapshot, resolveCreditCardRepaymentCategory, SYSTEM_DEPOSIT_INTEREST_CATEGORY, SYSTEM_VOUCHER_CATEGORY } from "@/lib/default-categories";
import { getInvestmentCategoryName } from "@/lib/investment-category";
import { calculateDepositAccruedInterest, depositSegmentInterest, round2 } from "@/lib/deposit-maturity";
import { getCashFlowDate } from "@/lib/cash-flow-date";
import { buildWealthCashFlowNote } from "@/lib/wealth-cash-note";
import {
  buildFundCashFlowNote,
  buildInvestmentSourceNote,
  isAutoInvestmentSourceNote,
  isFundBuyLikeSubtype,
  isLegacyFundNameNote,
} from "@/lib/investment-cash-note";
import { linkExpenseToFixedAsset, syncLinkedFixedAssetTransactionFromCashEntry } from "@/lib/property/transactions";
import { normalizeCurrency, resolveSameCurrencyTransfer } from "@/lib/currency";
import { resolveMultiCurrencyPostingAccount, resolveTransferArrivalAccount } from "@/lib/server/account-hierarchy";
import { resolveTransferEntryCurrency } from "@/lib/server/entry-mutation-rules";
import { alignRepayRowsToExistingLegs } from "@/lib/repay-group-edit";
import { resolveAdvanceTransfer } from "@/lib/advance-transfer";
import { findRecentManualTransactionDuplicate } from "@/lib/server/transaction-dedupe";
import { getServerT } from "@/lib/server/i18n";
import { touchAccountUsage } from "@/lib/server/account-usage";
import { creditBillEffectiveDate } from "@/lib/credit/billing";
import { parseDateTimeInputToUtc, toStatementMonth, toNumber } from "@/lib/date-utils";
import { INCOME_EXPENSE_INSTITUTION_TYPES } from "@/lib/institution-rules";
import { assertWealthRedeemWithinRules } from "@/lib/server/wealth-redeem-guard";
import {
  isPeriodicDepositInterestPayout,
  normalizeDepositInterestPayoutInput,
  parseDepositInterestPayout,
} from "@/lib/deposit-interest-payout";
import {
  normalizeInstallmentPrincipalOverrides,
  type CreditCardInstallmentRateType,
} from "@/lib/credit/installment";

/**
 * Fund-shell product types (fund / money / metal / wealth) are rendered by
 * FundShell, which refetches its own data client-side. Their saves must not
 * trigger the full RSC re-render (see revalidateAfterFundShellChange).
 */
function isFundShellProductType(formData: FormData) {
  const fundProductType = String(formData.get("fundProductType") ?? "").trim();
  return fundProductType === "fund" || fundProductType === "money" || fundProductType === "metal" || fundProductType === "wealth" || fundProductType === "advisor";
}

/**
 * 表单里的每期本金拆分（installmentPrincipals = JSON number[]）。
 * 空值 = 等额分摊；非空时必须期数与分期期数一致、逐期非负、合计等于分期金额，
 * 否则抛本地化错误，不让用户以为改过的金额被保存了。
 */
function resolveInstallmentPrincipals(params: {
  raw: FormDataEntryValue | null | undefined;
  principal: number;
  totalRuns: number;
  t: (key: string) => string;
}): number[] | null {
  const text = String(params.raw ?? "").trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!Array.isArray(parsed)) throw new Error("invalid");
    const values = parsed.map((item) => Number(item));
    return normalizeInstallmentPrincipalOverrides({
      overrides: values,
      principal: params.principal,
      totalRuns: params.totalRuns,
    });
  } catch {
    throw new Error(params.t("sidebar.action.installmentPrincipalsInvalid"));
  }
}

type TransferEntryKind = "transfer" | "liability";

function parseTransferEntryKind(value: unknown): TransferEntryKind | null {
  const text = String(value ?? "").trim();
  return text === "transfer" || text === "liability" ? text : null;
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
  tx: Prisma.TransactionClient,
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
      record: await tx.txRecord.update({
        where: { id: existing.id },
        data: refundRecordData,
      }),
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
function parseMoneyInput(value: FormDataEntryValue | null) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return 0;
  const n = Number(raw.replace(/,/g, ""));
  if (!Number.isFinite(n)) return 0;
  return n;
}

/**
 * 券 / 包（红包、优惠券）抵扣金额。界面「金额」格填的是**实付**，券包是独立一栏，
 * 只用来还原「合计 = 实付 + 券包」；主交易按实付落库，券包另生成一条 income。
 * 非法值（负数、非数字）一律按 0 处理；合并还款时上限为还款金额（实付 = 还款金额 − 券包）。
 */
function parseVoucherAmount(rawValue: FormDataEntryValue | null, maxAmountAbs?: number): number {
  const raw = typeof rawValue === "string" ? rawValue.trim() : "";
  if (!raw) return 0;
  const n = Number(raw.replace(/,/g, ""));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return maxAmountAbs == null ? n : Math.min(n, Math.max(0, maxAmountAbs));
}

/**
 * 券 / 包抵扣是否适用于该往来方向（2026-11-21 用户口径）。
 *
 * 券包是「用户用券少付了现金」：只有当资金从现金账户流向往来款账户时才成立
 * ——借出 lend_out、还款 repay_out、提前还款 prepay_out 三个方向，主交易记实付
 * （总额−券包），对方往来款账户按总额体现（到达侧按主交易 voucherAmount 补到全额），
 * source=voucher 收入腿归属资金流出账户。
 *
 * 反方向 borrow_in（借入）/ collect_in（收回借出 / 收款）是资金流回用户现金账户，
 * 用户没有付款，券包不适用，仍按原口径记全额。
 */
function voucherAppliesToLiabilityMode(mode: ReturnType<typeof inferTransferLiabilityMode>): boolean {
  return mode === "lend_out" || mode === "repay_out" || mode === "prepay_out";
}

/**
 * 为主交易生成「券 / 包」收入分录（source=voucher）。
 *
 * 归属账户：资金流出账户（付款账户），而不是到达账户。券包是付款方得到的抵扣
 * 收入，收入报表与「全部收支记录」都按 accountId 归到流出账户；到达账户一侧
 * 仍由主交易的 voucherAmount 体现「实付 + 券包」全额。
 * 这条 income 与主交易同 date / postedAt，用 voucherSourceEntryId 指回主交易，
 * 便于编辑时反查回填；分类用系统分类「红包优惠券」。
 */
async function createVoucherIncomeEntry(
  tx: Prisma.TransactionClient,
  args: {
    householdId: string;
    sourceEntryId: string;
    accountId: string;
    accountName: string;
    voucherAmount: number;
    date: Date;
    postedAt: Date | null;
    currency: string | null;
    statementMonth: string | null;
    note: string | null;
  },
): Promise<void> {
  if (args.voucherAmount <= 0) return;
  // 确保系统分类存在（存量账簿可能还没同步过新版本号），保证 categoryId 非空。
  const category = await ensureDefaultCategory(tx, args.householdId, "income", SYSTEM_VOUCHER_CATEGORY, null, true);
  await tx.txRecord.create({
    data: {
      accountId: args.accountId,
      accountName: args.accountName,
      amount: round2(args.voucherAmount),
      type: TransactionType.income,
      date: args.date,
      postedAt: args.postedAt,
      categoryId: category?.id ?? null,
      categoryName: SYSTEM_VOUCHER_CATEGORY,
      currency: args.currency ?? "CNY",
      statementMonth: args.statementMonth,
      note: args.note ?? null,
      source: "voucher",
      voucherAmount: round2(args.voucherAmount),
      voucherSourceEntryId: args.sourceEntryId,
      ...{ householdId: args.householdId },
    },
  });
}

/**
 * 编辑主交易时同步其券包收入腿：有券包则更新/重建，清掉则软删。
 * 只有转账 / 代付调用（支出自 2026-11-21 起不再生成券包收入分录）。
 */
async function reconcileVoucherIncomeEntry(
  tx: Prisma.TransactionClient,
  args: {
    householdId: string;
    sourceEntryId: string;
    accountId: string;
    accountName: string;
    voucherAmount: number;
    date: Date;
    postedAt: Date | null;
    currency: string | null;
    statementMonth: string | null;
    note: string | null;
  },
): Promise<void> {
  const existing = await tx.txRecord.findFirst({
    where: { voucherSourceEntryId: args.sourceEntryId, source: "voucher", deletedAt: null },
    select: { id: true },
  });
  if (args.voucherAmount <= 0) {
    if (existing) await tx.txRecord.update({ where: { id: existing.id }, data: { deletedAt: new Date() } });
    return;
  }
  const data = {
    accountId: args.accountId,
    accountName: args.accountName,
    amount: round2(args.voucherAmount),
    date: args.date,
    postedAt: args.postedAt,
    currency: args.currency ?? "CNY",
    statementMonth: args.statementMonth,
    note: args.note ?? null,
    voucherAmount: round2(args.voucherAmount),
    deletedAt: null,
  };
  if (existing) {
    await tx.txRecord.update({ where: { id: existing.id }, data });
  } else {
    await createVoucherIncomeEntry(tx, args);
  }
}

/**
 * 债券弹窗 FormData → 债券录入输入。
 * 解析真源在 bond-transactions.ts（与 detail API 共用同一份字段映射）。
 */
async function assertWealthUnitsWhenRequiredInTx(
  t: (key: string, params?: Record<string, string | number>) => string,
  tx: Prisma.TransactionClient,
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
    throw new Error(t("sidebar.action.wealthUnitsRequired"));
  }
}
function parseOptionalDateTimeInput(value: FormDataEntryValue | null) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return null;
  // 墙上时间（YYYY-MM-DD HH:mm[:ss]）必须按 UTC 原样存，不能被 new Date 按进程时区偏移。
  const wallClock = parseDateTimeInputToUtc(raw);
  if (wallClock) return wallClock;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

function locationCounterpartyDisplayName(
  counterparty: { name: string; shortName: string | null } | null | undefined,
) {
  return counterparty?.shortName?.trim() || counterparty?.name?.trim() || null;
}

/**
 * Foreign-currency card expense (fxPostingV2): the amount the bank posts in the
 * card's own currency is often unknown when the entry is created — it only
 * shows up when the credit-card bill arrives. The form then sends amount = 0
 * together with the original foreign currency/amount as a settlement fact, so a
 * zero posted amount has to be accepted and filled in later.
 */
function allowsZeroPostedAmountFx(formData: FormData, type: string) {
  if (type !== "expense") return false;
  if (!String(formData.get("originalCurrency") ?? "").trim()) return false;
  const originalAmount = Number(formData.get("originalAmount"));
  return Number.isFinite(originalAmount) && originalAmount !== 0;
}

/**
 * 投资记账弹窗（基金 / 货币基金 / 贵金属）允许「只记份额（克数）、金额为 0」：
 * 赠送、实物交接、或导入后现金金额未知时，数量是唯一已知的事实。
 * 买入与赎回都适用（赎回时净值未知也按 0 记），前端会先弹一次确认；
 * 理财 / 投顾 / 债券 / 存单走各自的弹窗与写入链路，不在此列。
 */
const ZERO_AMOUNT_INVEST_PRODUCT_TYPES = new Set(["fund", "money", "metal"]);

function allowsZeroAmountInvestEntry(formData: FormData, type: string, subtype: string) {
  if (type !== "investment") return false;
  if (subtype !== FundSubtype.buy && subtype !== FundSubtype.redeem) return false;
  const productType = String(formData.get("fundProductType") ?? "").trim();
  if (!ZERO_AMOUNT_INVEST_PRODUCT_TYPES.has(productType)) return false;
  const quantityRaw = productType === "metal"
    ? String(formData.get("metalQuantity") ?? formData.get("fundUnits") ?? "")
    : String(formData.get("fundUnits") ?? "");
  const quantity = Number.parseFloat(quantityRaw);
  return Number.isFinite(quantity) && quantity > 0;
}

/**
 * 存款账户与投资账户是两套完全不同的资产：存单按本息、基金按份额 × 净值。
 * 一旦互相落账，余额、持仓与报表全错，所以服务端必须自己兜住——界面过滤只是第一道。
 * `investProductType` 为空的历史账户不做类型判断，否则老数据补录不了。
 */
function assertInvestEntryAccountCompatible(
  account: { kind: string; investProductType?: string | null },
  fundProductType: string | null | undefined,
  t: (key: string) => string,
) {
  if (!fundProductType) return;
  const depositAccount = isDepositAccount(account);
  if (depositAccount && fundProductType !== "deposit") {
    throw new Error(t("sidebar.action.depositAccountCannotHoldInvestEntry"));
  }
  if (!depositAccount && fundProductType === "deposit" && isPureInvestmentAccount(account)) {
    throw new Error(t("sidebar.action.depositEntryOnFundAccount"));
  }
  // 开放式基金看净值、货基看每万份收益，同样不能共用账户。
  const accountProductType = account.investProductType ?? null;
  if (
    (fundProductType === "fund" || fundProductType === "money") &&
    accountProductType &&
    accountProductType !== fundProductType
  ) {
    throw new Error(t("sidebar.action.investProductTypeMismatch"));
  }
}

async function createSplitWealthTransaction(
  t: (key: string, params?: Record<string, string | number>) => string,
  formData: FormData,
  householdId: string,
): Promise<string | null> {
  const dateStr = String(formData.get("date") ?? "").trim();
  const date = parseDateTimeInputToUtc(dateStr) ?? new Date();
  const subtypeInput = String(formData.get("subtype") ?? "buy").trim();
  const validSubtypes = Object.values(FundSubtype);
  const subtype: FundSubtype = validSubtypes.includes(subtypeInput as FundSubtype) ? (subtypeInput as FundSubtype) : FundSubtype.buy;
  const isRedeem = subtype === FundSubtype.redeem || subtype === FundSubtype.switch_out;
  const isDividend = subtype === FundSubtype.dividend_cash;
  const isDividendReinvest = subtype === FundSubtype.dividend_reinvest;
  const amountAbs = Math.abs(parseMoneyInput(formData.get("amount") ?? null));
  if (!amountAbs) throw new Error(t("txForm.alert.invalidAmount"));

  const entryFundProductType = String(formData.get("fundProductType") ?? "").trim();
  if (isDividendReinvest && entryFundProductType === "advisor") {
    throw new Error(t("wealthForm.alert.advisorDividendReinvestUnsupported"));
  }
  const requestedWealthAccountId = String(formData.get("accountId") ?? formData.get("toAccountId") ?? "").trim();
  const cashAccountId = String(formData.get("cashAccountId") ?? "").trim();
  const wealthSourceValue = String(formData.get("source") ?? "").trim() || "manual";
  // 期初建账：无资金来源、不生成现金腿，只在理财账户上落单边分录。
  const isOpeningEntry = wealthSourceValue === "opening";
  // 只服务理财与投顾组合：债券在 createTransaction 里已早退到 createBondEntry，不会走到这里。
  // fundProductType 携带账户侧类型（wealth / advisor），据此解析对应类型的投资账户。
  const productNameInput = String(formData.get("fundName") ?? "").trim();
  const wealthProductIdInput = String(formData.get("wealthProductId") ?? "").trim();
  const note = String(formData.get("note") ?? formData.get("memo") ?? "").trim();
  const unitsRaw = parseFloat(String(formData.get("fundUnits") ?? ""));
  const navRaw = parseFloat(String(formData.get("fundNav") ?? ""));
  const annualRateRaw = parseFloat(String(formData.get("depositAnnualRate") ?? ""));
  const interestRaw = parseFloat(String(formData.get("depositInterest") ?? ""));
  const feeRaw = parseFloat(String(formData.get("fundFee") ?? ""));
  const arrivalAmountRaw = parseMoneyInput(formData.get("fundArrivalAmount") ?? null);
  const arrivalDate = dateFromYmd(String(formData.get("fundArrivalDate") ?? "").trim()) ?? (isRedeem || isDividend ? date : null);
  // 分红再投：按除权日净值折份额（现金管理类净值恒 1 即 1:1），不产生现金流水。
  const reinvestNav = isDividendReinvest
    ? (Number.isFinite(navRaw) && navRaw > 0 ? navRaw : 1)
    : null;
  const units = isDividendReinvest
    ? (Number.isFinite(unitsRaw) && unitsRaw > 0
        ? unitsRaw
        : Number((amountAbs / (reinvestNav ?? 1)).toFixed(6)))
    : Number.isFinite(unitsRaw) && unitsRaw > 0 ? unitsRaw : null;
  const nav = isDividendReinvest ? reinvestNav : Number.isFinite(navRaw) && navRaw > 0 ? navRaw : null;
  const annualRate = Number.isFinite(annualRateRaw) && annualRateRaw > 0 ? annualRateRaw : null;
  const fee = isDividendReinvest ? null : Number.isFinite(feeRaw) && feeRaw >= 0 ? feeRaw : null;
  const interest = Number.isFinite(interestRaw)
    ? interestRaw
    : isDividend || isDividendReinvest
      ? amountAbs
      : null;
  const principalAmount = isRedeem && units && nav ? Number((units * nav).toFixed(2)) : amountAbs;
  const grossAmount = isDividendReinvest ? 0 : (isRedeem || isDividend) && !isDividend ? principalAmount : amountAbs;
  const arrivalAmount = isDividendReinvest
    ? null
    : isDividend
      ? (arrivalAmountRaw > 0 ? Math.abs(arrivalAmountRaw) : amountAbs)
      : isRedeem
        ? (arrivalAmountRaw > 0 ? Math.abs(arrivalAmountRaw) : Number(Math.max(0, principalAmount + (interest ?? 0) - Math.max(0, fee ?? 0)).toFixed(2)))
        : null;
  const reinvestedProfit = isDividendReinvest ? Number(((units ?? amountAbs) * (nav ?? 1)).toFixed(2)) : 0;

  let touchedAccountIds: string[] = [];
  let createdCashEntryId: string | null = null;
  await prisma.$transaction(async (tx) => {
    const cashAcc = isOpeningEntry || isDividendReinvest
      ? null
      : await tx.account.findUnique({
          where: { id: cashAccountId },
          select: { id: true, name: true, currency: true },
        });
    if (!cashAcc && !isOpeningEntry && !isDividendReinvest) throw new Error(isRedeem || isDividend ? t("sidebar.action.selectArrivalAccount") : t("txForm.alert.selectCashSourceAccount"));

    const wealthAcc = isRedeem || isDividend || isOpeningEntry || isDividendReinvest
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
    if (!wealthAcc) throw new Error(t("sidebar.action.selectWealthAccount"));

    const wealthProduct = await resolveOrCreateWealthProduct(tx, {
      householdId,
      institutionId: wealthAcc.institutionId,
      productType: entryFundProductType === "advisor" ? "advisor" : "wealth",
      // 产品币种跟随买入账户（资金来源账户）；期初无资金账户时用理财账户币种。
      currency: cashAcc?.currency,
      fallbackCurrency: wealthAcc.currency,
      productId: wealthProductIdInput,
      name: productNameInput,
      annualRate,
    });
    if (!wealthProduct) throw new Error(t("sidebar.action.selectOrCreateWealthProduct"));
    if (isRedeem) {
      await assertWealthRedeemWithinRules({
        householdId,
        accountId: wealthAcc.id,
        wealthProductId: wealthProduct.id,
        tradeDate: date,
        units,
      });
    }
    if (!isRedeem && !isDividend && !isOpeningEntry && !isDividendReinvest) {
      await assertWealthUnitsWhenRequiredInTx(t, tx, {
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
    const signedCashAmount = isOpeningEntry || isDividendReinvest
      ? amountAbs
      : isRedeem || isDividend ? Math.abs(arrivalAmount ?? amountAbs) : -amountAbs;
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
        date: isRedeem || isDividend ? (arrivalDate ?? date) : date,
        type: TransactionType.investment,
        accountId: isRedeem || isDividend || isOpeningEntry || isDividendReinvest ? wealthAcc.id : cashAcc!.id,
        accountName: isRedeem || isDividend || isOpeningEntry || isDividendReinvest ? wealthAcc.name : cashAcc!.name,
        toAccountId: isOpeningEntry || isDividendReinvest ? null : (isRedeem || isDividend ? cashAcc!.id : wealthAcc.id),
        toAccountName: isOpeningEntry || isDividendReinvest ? null : (isRedeem || isDividend ? cashAcc!.name : wealthAcc.name),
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
    createdCashEntryId = cashEntry.id;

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
        realizedProfit: isDividendReinvest
          ? reinvestedProfit
          : isDividend
            ? calculateWealthCashDividendProfit({ arrivalAmount, grossAmount })
            : isRedeem
              ? (interest ?? 0) - Math.max(0, fee ?? 0)
              : null,
        note: note || null,
      },
    });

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
    touchedAccountIds = Array.from(new Set([cashAcc?.id, wealthAcc.id].filter((id): id is string => Boolean(id))));
  });

  for (const id of touchedAccountIds) {
    await recalcWealthPositions(id).catch(() => {});
  }
  if (createdCashEntryId) {
    await applyEntryChangesToAccountBalances([{ entryId: createdCashEntryId }]).catch(() => {});
  }
  await invalidateCreditCardCycleCacheForAccountIds(touchedAccountIds).catch(() => {});
  revalidateAfterFundShellChange();
  return createdCashEntryId;
}
/**
 * 多币种资金账户非本币消费/转入的懒升级入口：同币种原样返回，非本币自动升级并按币种落到子户。
 * 已改为本币的账户直接拒绝非默认币种（前端与服务端都拦）。
 */
async function resolveMultiCurrencyPostingAccountOrThrow(params: {
  householdId: string;
  accountId: string;
  currency: string | null;
  t: (key: string) => string;
}): Promise<{ id: string; name: string; currency: string }> {
  const resolved = await resolveMultiCurrencyPostingAccount({
    householdId: params.householdId,
    accountId: params.accountId,
    currency: params.currency,
  });
  if (!resolved.ok) {
    if (resolved.code === "ACCOUNT_FOREIGN_CURRENCY_DISABLED") {
      throw new Error(params.t("sidebar.action.multiCurrencyDisabled"));
    }
    if (resolved.code === "ACCOUNT_NOT_FOUND") {
      throw new Error(params.t("sidebar.action.accountNotFound"));
    }
    throw new Error(resolved.error);
  }
  return { id: resolved.account.id, name: resolved.account.name, currency: resolved.account.currency };
}

/**
 * 转账入账币种 / 入账金额的统一解析（多币种资金账户）：取/建币种子户，跨币种时给出
 * 入账金额（手填优先，缺省按汇率折算）；关闭多币种、非多币种账户跨币种、缺汇率直接拒绝。
 */
async function resolveTransferArrivalOrThrow(params: {
  householdId: string;
  fromAccountId: string;
  toAccountId: string;
  fromCurrency: string | null | undefined;
  fromAccountKind?: string | null;
  fromAllowForeignCurrency?: boolean | null;
  fromIsAggregate?: boolean | null;
  fromParentId?: string | null;
  /** 交易货币（转出侧）显式选择：转出账户多币种时覆盖 fromCurrency 解析币种子户。 */
  fromCurrencyOverride?: string | null;
  paidAmountAbs: number;
  arrivalCurrency?: string | null;
  fundArrivalAmount?: number | null;
  t: (key: string) => string;
}) {
  const resolved = await resolveTransferArrivalAccount(params);
  if (!resolved.ok) {
    if (resolved.code === "ACCOUNT_FOREIGN_CURRENCY_DISABLED") {
      throw new Error(params.t("sidebar.action.multiCurrencyDisabled"));
    }
    if (resolved.code === "ACCOUNT_NOT_FOUND") {
      throw new Error(params.t("sidebar.action.accountNotFound"));
    }
    if (resolved.code === "FX_RATE_UNAVAILABLE") {
      throw new Error(params.t("txForm.alert.fxRateUnavailable"));
    }
    if (resolved.code === "ACCOUNT_CROSS_CURRENCY_NOT_ALLOWED") {
      throw new Error(params.t("txForm.alert.transferCurrencyMismatch"));
    }
    if (resolved.code === "ACCOUNT_TRANSFER_CURRENCY_LOCKED") {
      throw new Error(params.t("txForm.alert.transferCurrencyLocked"));
    }
    if (resolved.code === "ACCOUNT_TRANSFER_SAME_ACCOUNT") {
      throw new Error(params.t("sidebar.action.transferAccountsSame"));
    }
    throw new Error(resolved.error);
  }
  return resolved;
}

export async function createTransaction(formData: FormData) {
  "use server";
  const t = await getServerT();
  const type = String(formData.get("type") ?? "").trim();
  const entryKind = parseTransferEntryKind(formData.get("entryKind"));
  const dateStr = String(formData.get("date") ?? "").trim();
  const postedAtInput = parseOptionalDateTimeInput(formData.get("postedAt"));
  const amountRaw = parseMoneyInput(formData.get("amount") ?? null);
  const amountAbs = Math.abs(amountRaw);
  // 券 / 包抵扣：界面金额格填的是**实付**，主交易按实付落库，券包只用来还原「合计 = 实付 + 券包」。
  // 合并还款例外：还款金额 = 各行实付 + 券包，所以实付部分要减掉券包。
  // 四舍五入到分，避免分期本金上限因为浮点误差把「实付金额」这类正好相等的值判成超限。
  const voucherAmount = ["expense", "transfer", "advance", "combined_repay"].includes(type)
    ? parseVoucherAmount(formData.get("voucherAmount"), type === "combined_repay" ? amountAbs : undefined)
    : 0;
  const paidAmountAbs = type === "combined_repay"
    ? Math.max(0, round2(amountAbs - voucherAmount))
    : round2(amountAbs);
  const note = String(formData.get("note") ?? "").trim();
  const toNote = String(formData.get("toNote") ?? "").trim();
  const counterpartyInstitutionId = String(formData.get("counterpartyInstitutionId") ?? "").trim();
  const tagIdsRaw = String(formData.get("tagIds") ?? "[]");
  const tagIds: string[] = JSON.parse(tagIdsRaw).filter((id: string) => typeof id === "string" && id.length > 0);
  const createInstallment = formData.get("createInstallment") === "true";
  const installmentAmount = parseMoneyInput(formData.get("installmentAmount"));
  const installmentTotal = Number.parseInt(String(formData.get("installmentTotal") ?? "0"), 10);
  const installmentRate = Number(String(formData.get("installmentRate") ?? "0"));
  const installmentRateType = String(formData.get("installmentRateType") ?? "period_fee") as CreditCardInstallmentRateType;
  // 每期本金拆分（用户逐期调整分期金额）；不提交 = 等额分摊。
  const installmentPrincipalsRaw = formData.get("installmentPrincipals");

  const date = parseDateTimeInputToUtc(dateStr) ?? new Date();
  const postedAt = postedAtInput ?? date;
  const ctx = await getHouseholdScope();
  const { householdId } = ctx;
  let createdEntryId: string | null = null;
  // 本次确认新建的全部 TxRecord id：投资分支逐腿收集，普通分支在公共成功尾补入。
  // 一次确认只写一条撤销记录，绝不按腿循环调用 saveEntryUndo。
  const createdInvestmentEntryIds: string[] = [];
  // 「合并还款」：多个资金账户各一笔转账，涉及的账户单独收集（公共尾要按这些清账单缓存）。
  const combinedRepayAccountIds: string[] = [];
  let touchedFixedAsset = false;
  const fixedAssetAccountIdsToRefresh = new Set<string>();

  const earlyFundSubtype =
    String(formData.get("fundSubtype") ?? formData.get("subtype") ?? "").trim() ||
    String(formData.get("subtype") ?? "").trim();
  const earlyFundUnitsRaw = Number.parseFloat(String(formData.get("fundUnits") ?? ""));
  const allowsZeroAmountInvestment =
    type === "investment" &&
    earlyFundSubtype === FundSubtype.dividend_reinvest &&
    Number.isFinite(earlyFundUnitsRaw) &&
    earlyFundUnitsRaw > 0;

  if (
    !amountAbs &&
    !allowsZeroAmountInvestment &&
    !allowsZeroAmountInvestEntry(formData, type, earlyFundSubtype) &&
    !allowsZeroPostedAmountFx(formData, type)
  ) {
    return { ok: false as const, error: t("txForm.alert.invalidAmount") };
  }

  try {
    if (type === "combined_repay") {
      // 「合并还款」：一个被还款账户 + 最多 3 个资金账户，每个资金账户各落一笔转账
      // （用户 2026-12 口径：不新增数据结构，明细里就是几笔同日转账）。
      const targetAccountId = String(formData.get("toAccountId") ?? "").trim();
      const rowsRaw = String(formData.get("combinedRepayRows") ?? "[]");
      let repayRows: { accountId: string; amount: number }[] = [];
      try {
        const parsed = JSON.parse(rowsRaw);
        if (Array.isArray(parsed)) {
          repayRows = parsed
            .map((row: { accountId?: unknown; amount?: unknown }) => ({
              accountId: String(row?.accountId ?? "").trim(),
              amount: round2(Math.abs(Number(row?.amount) || 0)),
            }))
            .filter((row) => row.accountId && row.amount > 0);
        }
      } catch {
        repayRows = [];
      }
      if (!targetAccountId) return { ok: false as const, error: t("sidebar.action.combinedRepayTargetRequired") };
      if (repayRows.length === 0) return { ok: false as const, error: t("sidebar.action.combinedRepayRowsRequired") };
      if (repayRows.length > 3) return { ok: false as const, error: t("sidebar.action.combinedRepayRowLimit") };
      if (new Set(repayRows.map((row) => row.accountId)).size !== repayRows.length) {
        return { ok: false as const, error: t("sidebar.action.combinedRepaySameAccount") };
      }
      if (repayRows.some((row) => row.accountId === targetAccountId)) {
        return { ok: false as const, error: t("sidebar.action.combinedRepaySameAccount") };
      }
      // 资金账户付的是实付金额 = 还款金额 − 券包（券包部分记作流出账户的红包收入腿，
      // 被还款账户本金仍含券包）。
      if (Math.abs(round2(repayRows.reduce((sum, row) => sum + row.amount, 0)) - paidAmountAbs) > 0.005) {
        return { ok: false as const, error: t("sidebar.action.combinedRepayAmountMismatch") };
      }

      const createdIds: string[] = [];
      const createdOutflowById = new Map<string, { id: string; name: string }>();
      // 同一批的各笔转账共用一个批次 id：被还款账户的明细据此折叠成一行展示。
      const transferGroupId = randomUUID();
      // 多币种信用卡：每行资金账户的币种可能不同，先按币种解析出对应的币种子户再开事务。
      const combinedRepayTargetByRow = new Map<string, string>();
      const repayTargetPreview = await prisma.account.findUnique({
        where: { id: targetAccountId },
        select: { id: true, kind: true },
      });
      if (repayTargetPreview?.kind === AccountKind.bank_credit) {
        for (const row of repayRows) {
          const funding = await prisma.account.findUnique({
            where: { id: row.accountId },
            select: { id: true, currency: true },
          });
          if (!funding) continue;
          const resolvedTarget = await resolveMultiCurrencyPostingAccountOrThrow({
            householdId,
            accountId: targetAccountId,
            currency: normalizeCurrency(funding.currency),
            t,
          });
          combinedRepayTargetByRow.set(row.accountId, resolvedTarget.id);
        }
      }
      await prisma.$transaction(async (tx) => {
        const target = await tx.account.findUnique({ where: { id: targetAccountId }, include: { Institution: true } });
        if (!target) throw new Error(t("sidebar.action.accountNotFound"));
        const targetIsLiability = isLoanOrSettlementAccountKind(target.kind);
        if (target.kind !== AccountKind.bank_credit && !targetIsLiability) {
          throw new Error(t("sidebar.action.combinedRepayTargetNotLiability"));
        }
        if (targetIsLiability && String(target.liabilityDirection ?? "") === "receivable") {
          // 别人欠我的款项是「收回」，不是还款，资金方向相反。
          throw new Error(t("sidebar.action.combinedRepayTargetNotLiability"));
        }
        const counterpartyInstitution = counterpartyInstitutionId
          ? await tx.institution.findUnique({ where: { id: counterpartyInstitutionId } })
          : null;
        // 券包收入腿跟着第一笔主腿走（币种 / 账单月口径一致）。
        let voucherCurrency: string | null = null;
        let voucherStatementMonth: string | null = null;
        // 往来款本金要按「到达账户的总额」记：券包按各行出资比例摊进本金，最后一行吃余数。
        let voucherAssigned = 0;

        for (const [rowIndex, row] of repayRows.entries()) {
          const fromAcc = await tx.account.findUnique({ where: { id: row.accountId }, include: { Institution: true } });
          if (!fromAcc) throw new Error(t("sidebar.action.accountNotFound"));
          const fromKind = String(fromAcc.kind ?? "");
          const fromIsCash = (fromKind === "cash" || fromKind === "bank_debit" || fromKind === "ewallet")
            && isIncomeExpensePostingAccount(fromAcc);
          if (!fromIsCash) throw new Error(t("sidebar.action.combinedRepayFundingNotCash"));
          if (isSpecialCashTargetAccount(fromAcc)) {
            throw new Error(t("sidebar.action.specialTargetTransferNotAllowed"));
          }

          const resolvedTargetId = combinedRepayTargetByRow.get(row.accountId);
          const rowTarget = resolvedTargetId
            ? (await tx.account.findUnique({ where: { id: resolvedTargetId }, include: { Institution: true } })) ?? target
            : target;

          const liabilityMode = inferTransferLiabilityMode({
            fromAccount: fromAcc,
            toAccount: target,
            entryKind: null,
            source: null,
            note,
          });
          if (targetIsLiability && liabilityMode !== "repay_out") {
            throw new Error(t("sidebar.action.combinedRepayTargetNotLiability"));
          }
          const rowCurrency = resolveSameCurrencyTransfer(fromAcc, rowTarget);
          const signedAmount = -row.amount;
          const transferStatementMonth = statementMonthForTransfer(date, fromAcc, rowTarget);
          const voucherShare = liabilityMode && paidAmountAbs > 0
            ? (rowIndex === repayRows.length - 1
                ? round2(voucherAmount - voucherAssigned)
                : round2(voucherAmount * (row.amount / paidAmountAbs)))
            : 0;
          voucherAssigned = round2(voucherAssigned + voucherShare);
          if (voucherCurrency === null) {
            voucherCurrency = rowCurrency;
            voucherStatementMonth = transferStatementMonth;
          }
          const transferSource = liabilityMode ? liabilitySourceForMode(liabilityMode) : ORDINARY_TRANSFER_SOURCE;
          const transferCategory = liabilityMode
            ? await ensureSettlementTransferCategory(tx, householdId)
            : isCreditCardRepaymentTransfer({
                type: TransactionType.transfer,
                accountKind: fromAcc.kind,
                toAccountKind: target.kind,
              })
              ? await resolveCreditCardRepaymentCategory(tx, householdId)
              : null;

          const duplicate = await findRecentManualTransactionDuplicate(tx, {
            householdId,
            type: TransactionType.transfer,
            date,
            accountId: fromAcc.id,
            toAccountId: rowTarget.id,
            amount: signedAmount,
            categoryId: transferCategory?.id ?? null,
            note,
            source: transferSource,
          });
          if (duplicate) continue;

          const created = await tx.txRecord.create({
            data: {
              accountId: fromAcc.id,
              accountName: fromAcc.name,
              toAccountId: rowTarget.id,
              toAccountName: rowTarget.name,
              amount: signedAmount,
              type: TransactionType.transfer,
              date,
              postedAt,
              categoryId: transferCategory?.id ?? null,
              categoryName: transferCategory?.name ?? null,
              counterpartyInstitutionId: counterpartyInstitution?.id ?? null,
              counterpartyInstitutionName: counterpartyInstitution?.name ?? null,
              note: note || null,
              toNote: (toNote || note) || null,
              currency: rowCurrency,
              statementMonth: transferStatementMonth,
              source: transferSource,
              principalAmount: liabilityMode ? round2(row.amount + voucherShare) : null,
              interestAmount: liabilityMode ? 0 : null,
              feeAmount: liabilityMode ? 0 : null,
              transferGroupId,
              ...{ householdId },
            },
          });
          createdIds.push(created.id);
          createdOutflowById.set(created.id, { id: fromAcc.id, name: fromAcc.name });
          await attachEntryTags({ tx, entryId: created.id, householdId, tagIds });
        }

        // 券包收入记到资金流出账户（第一笔出资账户，与 voucherSourceEntryId 指回的主腿一致）：
        // 资金账户只付还款金额减券包，被还款账户仍按还款金额（含券包）减债。
        // 有重复腿被跳过时不补这条，避免单边入账。
        if (voucherAmount > 0 && createdIds.length === repayRows.length) {
          const voucherOutflow = createdOutflowById.get(createdIds[0]);
          await tx.txRecord.update({
            where: { id: createdIds[0] },
            data: { voucherAmount: round2(voucherAmount) },
          });
          if (voucherOutflow) {
            await createVoucherIncomeEntry(tx, {
              householdId,
              sourceEntryId: createdIds[0],
              accountId: voucherOutflow.id,
              accountName: voucherOutflow.name,
              voucherAmount,
              date,
              postedAt,
              currency: voucherCurrency,
              statementMonth: voucherStatementMonth,
              note: "券包抵扣",
            });
          }
        }
      });

      if (createdIds.length > 0) {
        combinedRepayAccountIds.push(targetAccountId, ...combinedRepayTargetByRow.values(), ...repayRows.map((row) => row.accountId));
        await applyEntryChangesToAccountBalances(createdIds.map((entryId) => ({ entryId }))).catch(() => {});
        createdEntryId = createdIds[0];
        // 公共尾会把 createdEntryId 再收进撤销组，这里只补其余几笔，避免重复登记。
        createdInvestmentEntryIds.push(...createdIds.slice(1));
      }
    } else if (type === "transfer") {
      const formFromAccountId = String(formData.get("fromAccountId") ?? "").trim();
      const formToAccountId = String(formData.get("toAccountId") ?? "").trim();
      const requestedSource = String(formData.get("source") ?? "").trim() || null;
      if (!formFromAccountId || !formToAccountId) return { ok: false as const, error: t("sidebar.action.transferAccountsRequired") };
      if (formFromAccountId === formToAccountId) return { ok: false as const, error: t("sidebar.action.transferAccountsSame") };
      const fromAccountId = formFromAccountId;
      const toAccountId = formToAccountId;
      // 多币种资金账户 / 入账币种：按用户选择的入账币种解析/建立币种子户（缺省 = 目标账户币种）；
      // 已开启多币种的资金账户允许跨币种转入，入账金额落 fundArrivalAmount。
      const arrivalCurrencyField = formData.get("arrivalCurrency");
      const arrivalCurrencyRaw = typeof arrivalCurrencyField === "string" ? arrivalCurrencyField.trim() : null;
      const arrivalAmountRaw = parseMoneyInput(formData.get("fundArrivalAmount"));
      // 交易货币（转出侧）：表单显式选择时覆盖转出币种，服务端按它解析/懒升级转出币种子户。
      const fromCurrencyField = formData.get("fromCurrency");
      const fromCurrencyOverride = typeof fromCurrencyField === "string" ? fromCurrencyField.trim().toUpperCase() || null : null;
      let resolvedTransferFromAccountId = fromAccountId;
      let resolvedTransferToAccountId = toAccountId;
      let transferFundArrivalAmount: number | null = null;
      const preTransferFrom = await prisma.account.findUnique({
        where: { id: fromAccountId },
        select: { id: true, currency: true, kind: true, allowForeignCurrency: true, isAggregate: true, parentId: true },
      });
      if (preTransferFrom) {
        const arrival = await resolveTransferArrivalOrThrow({
          householdId,
          fromAccountId,
          toAccountId,
          fromCurrency: preTransferFrom.currency,
          fromAccountKind: preTransferFrom.kind,
          fromAllowForeignCurrency: preTransferFrom.allowForeignCurrency,
          fromIsAggregate: preTransferFrom.isAggregate,
          fromParentId: preTransferFrom.parentId,
          fromCurrencyOverride,
          paidAmountAbs: amountAbs,
          arrivalCurrency: arrivalCurrencyRaw,
          fundArrivalAmount: arrivalAmountRaw,
          t,
        });
        resolvedTransferFromAccountId = arrival.fromAccountId;
        resolvedTransferToAccountId = arrival.toAccountId;
        transferFundArrivalAmount = arrival.fundArrivalAmount;
      }

      await prisma.$transaction(async (tx) => {
        const [fromAcc, toAcc] = await Promise.all([
          tx.account.findUnique({ where: { id: resolvedTransferFromAccountId }, include: { Institution: true } }),
          tx.account.findUnique({ where: { id: resolvedTransferToAccountId }, include: { Institution: true } }),
        ]);
        if (!fromAcc || !toAcc) throw new Error(t("sidebar.action.accountNotFound"));
        const counterpartyInstitution = counterpartyInstitutionId
          ? await tx.institution.findUnique({ where: { id: counterpartyInstitutionId } })
          : null;
        const fromIsLiability = isLoanOrSettlementAccountKind(fromAcc.kind);
        const toIsLiability = isLoanOrSettlementAccountKind(toAcc.kind);
        const liabilitySideCount = Number(fromIsLiability) + Number(toIsLiability);
        if (liabilitySideCount === 2) {
          throw new Error(t("sidebar.action.settlementTransferNotAllowed"));
        }
        if (entryKind === "liability" && liabilitySideCount !== 1) {
          throw new Error(t("sidebar.action.settlementTransferNotAllowed"));
        }

        const specialCounterparty =
          liabilitySideCount === 1
            ? isSpecialCashTargetAccount(fromIsLiability ? toAcc : fromAcc)
            : isSpecialCashTargetAccount(fromAcc) || isSpecialCashTargetAccount(toAcc);
        // 存款账户作为**转出方**的普通转账放行（2026-12-23 honker 裁定）：利息转回
        // 银行卡允许手工记（与自动取息生成的「利息收入+转账」对齐）；存款作转入仍
        // 走存款专用窗口（普通转账造不出存单 buy 行）。金额上限 = 本金余额 + 未转走
        // 的利息（2026-12-23 澄清：本金到期也允许在本金+利息范围内提取）；超出上限
        // 必须走「存单取回」，否则普通转账行不参与存单现金价值折叠，账会挂空。
        const depositOutflowAllowed = isDepositAccount(fromAcc) && !isDepositAccount(toAcc);
        if (specialCounterparty && !depositOutflowAllowed) {
          throw new Error(t("sidebar.action.specialTargetTransferNotAllowed"));
        }
        if (depositOutflowAllowed) {
          const { loadDepositWithdrawableAmount } = await import("@/lib/server/deposit-lot-balance");
          const withdrawable = await loadDepositWithdrawableAmount({
            householdId,
            accountId: fromAcc.id,
            client: tx,
          });
          if (amountAbs > withdrawable.total + 0.005) {
            throw new Error(
              t("sidebar.action.depositTransferExceedsWithdrawable", {
                total: withdrawable.total.toFixed(2),
                principal: withdrawable.principal.toFixed(2),
                interest: withdrawable.interest.toFixed(2),
              }),
            );
          }
        }

        const transferCurrency = resolveTransferEntryCurrency(fromAcc, toAcc);
        const liabilityMode = inferTransferLiabilityMode({
          fromAccount: fromAcc,
          toAccount: toAcc,
          entryKind,
          source: requestedSource,
          note,
        });
        // 券包作用于普通转账，以及用户付款方向的往来（借出/还款/提前还款）；
        // 借入/收回应收款是资金流回现金账户，用户没付款，不拆实付。
        const appliedVoucher = !liabilityMode || voucherAppliesToLiabilityMode(liabilityMode) ? voucherAmount : 0;
        // 金额格是实付：转出账户扣实付，收款账户按主交易 voucherAmount 显示「实付 + 券包」；
        // 券包收入腿归属转出账户。
        const signedTransferAmount = liabilityMode === "collect_in" ? amountAbs : -amountAbs;
        const transferSource = liabilityMode ? liabilitySourceForMode(liabilityMode) : ORDINARY_TRANSFER_SOURCE;

        const transferStatementMonth = statementMonthForTransfer(date, fromAcc, toAcc);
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
        if (duplicate) return;

        const created = await tx.txRecord.create({
          data: {accountId: fromAcc.id,
            accountName: fromAcc.name,
            toAccountId: toAcc.id,
            toAccountName: toAcc.name,
            amount: signedTransferAmount,
            type: TransactionType.transfer,
            date,
            postedAt,
            categoryId: transferCategory?.id ?? null,
            categoryName: transferCategory?.name ?? null,
            counterpartyInstitutionId: counterpartyInstitution?.id ?? null,
            counterpartyInstitutionName: counterpartyInstitution?.name ?? null,
            note: note || null,
            toNote: (toNote || note) || null,
            currency: transferCurrency,
            statementMonth: transferStatementMonth,
            source: transferSource,
            // 债务减少 = 实付 + 券包（券包部分记在流出账户的红包收入腿）。
            principalAmount: liabilityMode ? round2(amountAbs + appliedVoucher) : null,
            interestAmount: liabilityMode ? 0 : null,
            feeAmount: liabilityMode ? 0 : null,
            voucherAmount: appliedVoucher > 0 ? round2(appliedVoucher) : null,
            fundArrivalAmount: transferFundArrivalAmount,
            ...{ householdId },
          },
        });
        createdEntryId = created.id;
        await attachEntryTags({ tx, entryId: created.id, householdId, tagIds });
        if (appliedVoucher > 0) {
          await createVoucherIncomeEntry(tx, {
            householdId,
            sourceEntryId: created.id,
            accountId: fromAcc.id,
            accountName: fromAcc.name,
            voucherAmount: appliedVoucher,
            date,
            postedAt,
            currency: transferCurrency,
            statementMonth: transferStatementMonth,
            note: note ? `券包抵扣：${note}` : "券包抵扣",
          });
        }
      });

      if (createdEntryId) {
        await applyEntryChangesToAccountBalances([{ entryId: createdEntryId }]).catch(() => {});
      }
    } else if (type === "expense") {
      const accountId = String(formData.get("accountId") ?? "").trim();
      const categoryId = String(formData.get("categoryId") ?? "").trim();
      const fixedAssetAccountId = String(formData.get("fixedAssetAccountId") ?? "").trim();
      const fixedAssetAssetId = String(formData.get("fixedAssetAssetId") ?? "").trim();
      const recordCurrency = String(formData.get("currency") ?? "").trim().toUpperCase() || null;
      const locationIdInput = String(formData.get("locationId") ?? "").trim() || null;
      const originalCurrencyInput = String(formData.get("originalCurrency") ?? "").trim().toUpperCase() || null;
      const originalAmountInputRaw = Number(formData.get("originalAmount"));
      const originalAmountInput = Number.isFinite(originalAmountInputRaw) && originalAmountInputRaw !== 0 ? originalAmountInputRaw : null;
      // 多币种资金账户：外币消费自动懒升级并落到对应币种子户；改为本币后直接拒绝。
      let resolvedExpenseAccountId = accountId;
      const preExpenseAcc = accountId
        ? await prisma.account.findUnique({ where: { id: accountId }, select: { id: true, kind: true, currency: true } })
        : null;
      if (preExpenseAcc) {
        const resolvedExpense = await resolveMultiCurrencyPostingAccountOrThrow({
          householdId,
          accountId,
          currency: recordCurrency ?? normalizeCurrency(preExpenseAcc.currency),
          t,
        });
        resolvedExpenseAccountId = resolvedExpense.id;
      }

      await prisma.$transaction(async (tx) => {
        const [acc, cat] = await Promise.all([
          tx.account.findUnique({ where: { id: resolvedExpenseAccountId }, include: { Institution: true } }),
          categoryId ? tx.category.findUnique({ where: { id: categoryId } }) : Promise.resolve(null),
        ]);
        if (!acc) throw new Error(t("sidebar.action.accountNotFound"));
        // 存款账户参与收支（2026-09-18）：分类在白名单内即放行（收入=存款利息，
        // 支出=存款手续费/利息支出），其余分类仍拒。
        if (!isIncomeExpensePostingAllowed(acc, cat?.name ?? null, "expense")) {
          throw new Error(t("sidebar.action.investmentNoIncomeExpense"));
        }
        // 消费分期同样按实付分期（2026-11-24 用户口径）：券包抵扣后卡上欠的钱就是实付
        // （paidAmountAbs），按总额分期会把券包金额变成一笔不存在的欠款。本金上限 = 实付。
        if (createInstallment && acc.kind !== AccountKind.bank_credit) throw new Error(t("sidebar.action.installmentCreditCardOnly"));
        if (createInstallment && (installmentAmount <= 0 || installmentAmount > paidAmountAbs)) {
          throw new Error(t("sidebar.action.installmentAmountInvalid"));
        }
        if (createInstallment && installmentRateType !== "annual_interest" && installmentRateType !== "period_fee") {
          throw new Error(t("sidebar.action.installmentRateTypeInvalid"));
        }

        const statementMonth =
          (acc.kind === AccountKind.bank_credit || acc.kind === AccountKind.loan) && acc.billingDay
            ? toStatementMonth(creditBillEffectiveDate({ type, date, postedAt }) ?? date, acc.billingDay, acc.billingDayTxPeriod)
            : null;
        const paidAmountRaw = amountRaw < 0 ? -paidAmountAbs : paidAmountAbs;
        const duplicate = createInstallment
          ? null
          : await findRecentManualTransactionDuplicate(tx, {
              householdId,
              type: TransactionType.expense,
              date,
              accountId: acc.id,
              amount: paidAmountRaw,
              categoryId: cat?.id ?? null,
              note,
            });
        if (duplicate) return;

        const locationCounterparty = locationIdInput
          ? await tx.counterparty.findFirst({ where: { id: locationIdInput, householdId }, select: { name: true, shortName: true } })
          : null;
        // ID stays the source of truth even if the merchant was deleted in the
        // meantime; the name snapshot falls back to null when it is gone.
        const locationNameInput = locationIdInput
          ? (locationCounterpartyDisplayName(locationCounterparty) ?? null)
          : null;
        const created = await tx.txRecord.create({
          data: {accountId: acc.id,
            accountName: acc.name,
            categoryId: cat?.id ?? null,
            categoryName: cat?.name ?? null,
            amount: paidAmountRaw,
            type: TransactionType.expense,
            date,
            currency: recordCurrency ?? normalizeCurrency(acc.currency),
            postedAt,
            note: note || null,
            statementMonth,
            originalCurrency: originalCurrencyInput && originalCurrencyInput !== recordCurrency ? originalCurrencyInput : null,
            originalAmount: originalCurrencyInput && originalCurrencyInput !== recordCurrency ? originalAmountInput : null,
            locationId: locationIdInput,
            locationName: locationNameInput,
            voucherAmount: voucherAmount > 0 ? round2(voucherAmount) : null,
            ...{ householdId },
          },
        });
        createdEntryId = created.id;
        await attachEntryTags({ tx, entryId: created.id, householdId, tagIds });
        // 纯支出只记实付（主交易 amount 已按 总额−券包 落库），不再生成券包收入分录。
        // 券包收入只在转账 / 代付时生成，用于两边分别记总额与实付。

        if (fixedAssetAccountId) {
          await linkExpenseToFixedAsset(tx, {
            householdId,
            propertyAccountId: fixedAssetAccountId,
            propertyAssetId: fixedAssetAssetId || undefined,
            cashEntry: created,
            propertyName: undefined,
          });
          fixedAssetAccountIdsToRefresh.add(fixedAssetAccountId);
          touchedFixedAsset = true;
        }

        if (createInstallment) {
          if (!statementMonth) throw new Error(t("sidebar.action.creditCardMissingBillingDay"));
          const principalOverrides = resolveInstallmentPrincipals({
            raw: installmentPrincipalsRaw,
            principal: installmentAmount,
            totalRuns: installmentTotal,
            t,
          });
          await createCreditCardInstallmentPlan(tx, {
            householdId,
            account: { id: acc.id, name: acc.name },
            sourceType: CreditCardInstallmentSourceType.transaction,
            sourceEntryId: created.id,
            // 原金额 = 实付（合并还款已扣券包），与主交易落库金额一致。
            originalAmount: paidAmountAbs,
            principalOverrides,
            principal: installmentAmount,
            totalRuns: installmentTotal,
            rateType: installmentRateType,
            rate: installmentRate,
            adjustmentDate: date,
            adjustmentStatementMonth: statementMonth,
            billingDay: acc.billingDay ?? 1,
            firstPaymentDate: date,
            firstPaymentStatementMonth: statementMonth,
            category: cat ? { id: cat.id, name: cat.name } : null,
            label: note || cat?.name || t("creditBill.creditCardExpense"),
            tagIds,
          });
        }
      });

      if (createdEntryId) {
        await applyEntryChangesToAccountBalances([{ entryId: createdEntryId }]).catch(() => {});
      }
    } else if (type === "advance") {
      const accountId = String(formData.get("accountId") ?? "").trim();
      const categoryId = String(formData.get("categoryId") ?? "").trim();
      const counterpartyInstitutionId = String(formData.get("counterpartyInstitutionId") ?? "").trim();
      const preferredAdvanceAccountId = String(formData.get("advanceAccountId") ?? "").trim();
      if (!accountId) return { ok: false as const, error: t("investForm.selectCashAccount") };
      if (!counterpartyInstitutionId) return { ok: false as const, error: t("liabilityTx.placeholder.selectCounterparty") };
      const posting = await resolveMultiCurrencyPostingAccountOrThrow({
        householdId, accountId, currency: String(formData.get("currency") ?? "").trim() || null, t,
      });
      await prisma.$transaction(async (tx) => {
        const [acc, cat] = await Promise.all([
          tx.account.findUnique({ where: { id: posting.id }, include: { Institution: true } }),
          categoryId ? tx.category.findUnique({ where: { id: categoryId } }) : Promise.resolve(null),
        ]);
        if (!acc) throw new Error(t("sidebar.action.accountNotFound"));
        if (!isAdvanceFundingAccount(acc)) throw new Error(t("sidebar.action.advanceNoIncomeExpense"));
        const resolvedAdvance = await resolveOrCreateAdvanceAccount(tx, {
          householdId,
          cashAccountId: acc.id,
          liabilityObjectId: counterpartyInstitutionId,
          preferredAccountId: preferredAdvanceAccountId,
        });
        const advanceAccount = resolvedAdvance.account;
        if (advanceAccount.id === acc.id) throw new Error(t("sidebar.action.cashAccountSameAsSettlement"));
        // 金额格是实付：主交易记实付，收款侧按 voucherAmount 显示合计（实付 + 券包）；
        // 券包收入腿记到付款账户。
        const paidAmountRaw = amountRaw < 0 ? -paidAmountAbs : paidAmountAbs;
        const transfer = resolveAdvanceTransfer({ amount: paidAmountRaw, cashAccount: acc, advanceAccount });
        const statementMonth = statementMonthForTransfer(date, transfer.fromAccount, transfer.toAccount);

        const created = await tx.txRecord.create({
          data: {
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
            toNote: null,
            voucherAmount: voucherAmount > 0 ? round2(voucherAmount) : null,
            householdId,
          },
        });
        createdEntryId = created.id;
        await attachEntryTags({ tx, entryId: created.id, householdId, tagIds });
        // 代付：券包收入记到资金流出账户（付款账户）。
        if (voucherAmount > 0) {
          await createVoucherIncomeEntry(tx, {
            householdId,
            sourceEntryId: created.id,
            accountId: transfer.fromAccount.id,
            accountName: transfer.fromAccount.name,
              voucherAmount,
              date,
              postedAt,
              currency: normalizeCurrency(acc.currency),
              statementMonth,
              note: note ? `券包抵扣：${note}` : "券包抵扣",
          });
        }
      });

      if (createdEntryId) {
        await applyEntryChangesToAccountBalances([{ entryId: createdEntryId }]).catch(() => {});
      }
    } else if (type === "income") {
      const accountId = String(formData.get("accountId") ?? "").trim();
      const categoryId = String(formData.get("categoryId") ?? "").trim();
      const depositLotId = String(formData.get("depositSourceEntryId") ?? "").trim();
      const recordCurrency = String(formData.get("currency") ?? "").trim().toUpperCase() || null;
      if (depositLotId && (!accountId || !(await depositLotBelongsToAccount({ householdId, accountId, lotId: depositLotId })))) {
        throw new Error("DEPOSIT_LOT_NOT_FOUND");
      }

      // 多币种资金账户：外币收入自动懒升级并落到对应币种子户；改为本币后直接拒绝。
      let resolvedIncomeAccountId = accountId;
      const preIncomeAcc = accountId
        ? await prisma.account.findUnique({ where: { id: accountId }, select: { id: true, kind: true, currency: true } })
        : null;
      const preIncomeLot = depositLotId
        ? await prisma.txRecord.findUnique({ where: { id: depositLotId }, select: { currency: true } })
        : null;
      if (preIncomeAcc) {
        const desiredIncomeCurrency = preIncomeLot?.currency
          ? normalizeCurrency(preIncomeLot.currency)
          : (recordCurrency ?? normalizeCurrency(preIncomeAcc.currency));
        const resolvedIncome = await resolveMultiCurrencyPostingAccountOrThrow({
          householdId,
          accountId,
          currency: desiredIncomeCurrency,
          t,
        });
        resolvedIncomeAccountId = resolvedIncome.id;
      }

      await prisma.$transaction(async (tx) => {
        const [acc, cat, incomeLot] = await Promise.all([
          resolvedIncomeAccountId
            ? tx.account.findUnique({ where: { id: resolvedIncomeAccountId }, include: { Institution: true } })
            : Promise.resolve(null),
          categoryId ? tx.category.findUnique({ where: { id: categoryId } }) : Promise.resolve(null),
          depositLotId
            ? tx.txRecord.findUnique({ where: { id: depositLotId }, select: { currency: true } })
            : Promise.resolve(null),
        ]);

        // Income currency: deposit interest inherits the certificate currency; otherwise
        // the explicitly selected transaction currency wins, falling back to the posting
        // account (legacy rows stored a null currency and showed as CNY, 2026-10-18).
        const incomeCurrency = incomeLot?.currency
          ? normalizeCurrency(incomeLot.currency)
          : (acc && supportsMultiCurrencyHierarchy(acc.kind) && recordCurrency
              ? recordCurrency
              : (acc ? normalizeCurrency(acc.currency) : undefined));

        const statementMonth =
          acc && (acc.kind === AccountKind.bank_credit || acc.kind === AccountKind.loan) && acc.billingDay
            ? toStatementMonth(creditBillEffectiveDate({ type, date, postedAt }) ?? date, acc.billingDay, acc.billingDayTxPeriod)
            : null;
        if (acc && !isIncomeExpensePostingAllowed(acc, cat?.name ?? null, "income")) {
          throw new Error(t("sidebar.action.investmentNoIncomeExpense"));
        }
        if (acc && isDepositAccount(acc) && !depositLotId) {
          throw new Error("DEPOSIT_LOT_REQUIRED");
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
          if (duplicate) return;
        }

        const created = await tx.txRecord.create({
          data: { accountId: acc?.id ?? undefined,
            accountName: acc?.name ?? t("common.unknownAccount"),
            categoryId: cat?.id ?? undefined,
            categoryName: cat?.name ?? undefined,
            amount: amountRaw,
            type: TransactionType.income,
            date,
            postedAt,
            currency: incomeCurrency,
            note: note || undefined,
            statementMonth: statementMonth ?? undefined,
            depositSourceEntryId: depositLotId || undefined,
            ...{ householdId },
          } as any,
        });
        createdEntryId = created.id;
        await attachEntryTags({ tx, entryId: created.id, householdId, tagIds });
      });

      if (createdEntryId) {
        await applyEntryChangesToAccountBalances([{ entryId: createdEntryId }]).catch(() => {});
      }
    } else if (type === "investment") {
      const entryProductType = String(formData.get("fundProductType") ?? "").trim();
      // 债券走债券专用落库路径（BondProduct + bond_transactions，买入行即存单），
      // 不再借道理财拆账；理财保持原路径。
      if (entryProductType === "bond") {
        const created = await createBondEntry(bondEntryInputFromFormData(formData, householdId));
        createdInvestmentEntryIds.push(created.cashEntryId);
        await saveCreatedEntryUndo(prisma, ctx, createdInvestmentEntryIds, "create", "新增明细");
        return { ok: true as const };
      }
      if (entryProductType === "wealth" || entryProductType === "advisor") {
        const cashEntryId = await createSplitWealthTransaction(t, formData, householdId);
        if (cashEntryId) createdInvestmentEntryIds.push(cashEntryId);
        await saveCreatedEntryUndo(prisma, ctx, createdInvestmentEntryIds, "create", "新增明细");
        return { ok: true as const };
      }
      let createdInvestmentEntryId: string | null = null;
      let createdFundTransactionId: string | null = null;
      // createdInvestmentEntryIds 上提到函数作用域：公共成功尾要用它写唯一一条撤销记录。
      const accountId = String(formData.get("accountId") ?? "").trim();
      const subtype =
        String(formData.get("fundSubtype") ?? formData.get("subtype") ?? "").trim() ||
        String(formData.get("subtype") ?? "buy").trim() ||
        "buy";
      let fundCode = String(formData.get("fundCode") ?? "").trim() || null;
      const fundProductType = String(formData.get("fundProductType") ?? "").trim() || null;
      const metalQuantityRaw = parseFloat(String(formData.get("metalQuantity") ?? formData.get("fundUnits") ?? ""));
      const metalUnitPriceRaw = parseFloat(String(formData.get("metalUnitPrice") ?? formData.get("fundNav") ?? ""));
      const metalFeeRaw = parseFloat(String(formData.get("metalFee") ?? formData.get("fundFee") ?? ""));
      const fundUnitsRaw = parseFloat(String(formData.get("fundUnits") ?? ""));
      const fundNavRaw = parseFloat(String(formData.get("fundNav") ?? ""));
      const depositAnnualRateRaw = parseFloat(String(formData.get("depositAnnualRate") ?? ""));
      const depositInterestRaw = parseFloat(String(formData.get("depositInterest") ?? ""));
      const fundFeeRaw = parseFloat(String(formData.get("fundFee") ?? ""));
      const fundConfirmDateStr = String(formData.get("fundConfirmDate") ?? "").trim();
      const fundArrivalDateStr = String(formData.get("fundArrivalDate") ?? "").trim();
      const fundArrivalAmountRaw = parseFloat(String(formData.get("fundArrivalAmount") ?? ""));
      const buyResultStatus = String(formData.get("buyResultStatus") ?? "normal").trim();
      const refundAmountRaw = parseFloat(String(formData.get("refundAmount") ?? ""));
      const refundDateStr = String(formData.get("refundDate") ?? "").trim();
      const depositPrincipalAmountRaw = parseFloat(String(formData.get("depositPrincipalAmount") ?? ""));
      const recordCurrency = String(formData.get("currency") ?? "").trim().toUpperCase() || null;
      const depositSourceEntryId = String(formData.get("depositSourceEntryId") ?? "").trim() || null;
      const depositMaturityActionRaw = String(formData.get("depositMaturityAction") ?? "").trim();
      const DEPOSIT_MATURITY_ACTIONS = ["redeem", "renew_principal", "renew_principal_interest"];
      const depositMaturityAction = DEPOSIT_MATURITY_ACTIONS.includes(depositMaturityActionRaw) ? depositMaturityActionRaw : null;
      const depositInterestPayoutRaw = String(formData.get("depositInterestPayoutFrequency") ?? "").trim();
      const depositInterestPayoutFrequency = normalizeDepositInterestPayoutInput(depositInterestPayoutRaw);
      const depositInterestCalcBasisRaw = String(formData.get("depositInterestCalcBasis") ?? "").trim();
      const depositInterestCalcBasis = depositInterestCalcBasisRaw === "monthly" ? "monthly" : depositInterestCalcBasisRaw === "daily" ? "daily" : null;
      const cashAccountIdInput = String(formData.get("cashAccountId") ?? "").trim() || null;
      const fundConfirmDate = fundConfirmDateStr ? parseDateTimeInputToUtc(fundConfirmDateStr) : null;
      const fundArrivalDate = fundArrivalDateStr ? parseDateTimeInputToUtc(fundArrivalDateStr) : null;
      const fundArrivalAmount = Number.isFinite(fundArrivalAmountRaw) && fundArrivalAmountRaw > 0 ? fundArrivalAmountRaw : null;
      const refundAmount = Number.isFinite(refundAmountRaw) && refundAmountRaw > 0 ? Math.abs(refundAmountRaw) : null;
      const refundDate = refundDateStr ? new Date(`${refundDateStr.slice(0, 10)}T00:00:00.000Z`) : null;
      const depositPrincipalAmount = Number.isFinite(depositPrincipalAmountRaw) && depositPrincipalAmountRaw > 0 ? depositPrincipalAmountRaw : null;
      const fundUnits = Number.isFinite(fundUnitsRaw) && fundUnitsRaw > 0 ? fundUnitsRaw : null;
      const fundNav = Number.isFinite(fundNavRaw) && fundNavRaw > 0 ? fundNavRaw : null;
      const metalQuantity = Number.isFinite(metalQuantityRaw) && metalQuantityRaw > 0 ? metalQuantityRaw : fundUnits;
      const metalUnitPrice = Number.isFinite(metalUnitPriceRaw) && metalUnitPriceRaw > 0 ? metalUnitPriceRaw : fundNav;
      const metalFee = Number.isFinite(metalFeeRaw) && metalFeeRaw > 0 ? metalFeeRaw : null;
      const depositAnnualRate = Number.isFinite(depositAnnualRateRaw) && depositAnnualRateRaw > 0 ? depositAnnualRateRaw : null;
      const depositInterest = Number.isFinite(depositInterestRaw) && depositInterestRaw >= 0 ? depositInterestRaw : null;
      const fundFee = Number.isFinite(fundFeeRaw) && fundFeeRaw > 0 ? fundFeeRaw : null;

      if (!fundCode && note) {
        const codeMatch = note.match(/\b(\d{6})\b/);
        if (codeMatch) fundCode = codeMatch[1];
      }

      const fundNameInput = String(formData.get("fundName") ?? "").trim();
      const wealthProductIdInput = String(formData.get("wealthProductId") ?? "").trim();
      const depositProductIdInput = String(formData.get("depositProductId") ?? "").trim();
      const metalTypeIdInput = String(formData.get("metalTypeId") ?? "").trim();
      const metalUnitIdInput = String(formData.get("metalUnitId") ?? "").trim();
      const effectiveAccountId = accountId || (fundProductType === "deposit" ? "__auto_deposit__" : isWealthLikeProductType(fundProductType) ? "__auto_wealth__" : "");
      if (!effectiveAccountId) return { ok: false as const, error: t("investForm.selectAccount") };

      const redeemLike = subtype === "redeem" || subtype === "switch_out";
      const validSubtypes = Object.values(FundSubtype);
      const fundSubtypeValue: FundSubtype = validSubtypes.includes(subtype as FundSubtype) ? (subtype as FundSubtype) : FundSubtype.buy;

      const isDividendCash = fundSubtypeValue === FundSubtype.dividend_cash;
      const isDividendReinvest = fundSubtypeValue === FundSubtype.dividend_reinvest;

      // Map source field: dividend_reinvest → source='dividend', otherwise use form source or 'manual'
      const rawSourceValue = String(formData.get("source") ?? "manual").trim() || "manual";
      const sourceValue = fundProductType === "deposit"
        ? (rawSourceValue === "opening" ? "opening" : "deposit")
        : isDividendReinvest
          ? "dividend"
          : rawSourceValue;
      // 存款期初建账：无资金来源账户，只在存款账户上落单边分录（source=opening）。
      const isOpeningDeposit = fundProductType === "deposit" && sourceValue === "opening";
      // dividend_reinvest → fundSubtype='buy'
      const finalFundSubtype: FundSubtype = isDividendReinvest ? FundSubtype.buy : fundSubtypeValue;

      let finalInvestmentAccId = "";
      let calculatedDepositRedemptionInterest: number | null = null;
      let calculatedDepositRedemptionArrival: number | null = null;
      let calculatedDepositRedemptionAnnualRate: number | null = null;
      // 取回/转出（redeemLike）的产品身份一律**继承被取回的存单**：存单才是身份，
      // 取回只是它的子行，取回弹窗里也没有产品字段可填。下面 redeemLike 分支取到
      // sourceLot 后回填，产品解析与落库都以它为准。
      let inheritedDepositProductId: string | null = null;
      let inheritedDepositFundName: string | null = null;
      // 取回行的币种同样继承存单：外币存单到期必须按原币种入账原外币账户。存款账户
      // 可能因历史迁移被并到人民币账户上，只按账户币种落库会把外币本息写成人民币。
      let inheritedDepositCurrency: string | null = null;
      await prisma.$transaction(async (tx) => {
        // accountId is unified as the investment (fund) account.
        const investAcc =
          fundProductType === "deposit"
            ? await resolveOrCreateDepositAccount(tx, {
                householdId,
                requestedAccountId: accountId || null,
                cashAccountId: cashAccountIdInput,
                fundName: fundNameInput || note || null,
                currency: recordCurrency,
              })
            : isWealthLikeProductType(fundProductType) && finalFundSubtype === FundSubtype.buy
              ? await resolveOrCreateWealthAccount(tx, {
                  householdId,
                  cashAccountId: cashAccountIdInput ?? "",
                  requestedAccountId: accountId || null,
                  accountProductType: fundProductType === "advisor" ? "advisor" : "wealth",
                })
              : await tx.account.findUnique({ where: { id: accountId } });
        if (!investAcc) throw new Error(t("sidebar.action.accountNotFound"));
        if (!isPureInvestmentAccount(investAcc) && !isDepositAccount(investAcc)) throw new Error(t("sidebar.action.selectInvestmentDepositAccount"));
        assertInvestEntryAccountCompatible(investAcc, fundProductType, t);
        if (fundProductType === "deposit" && redeemLike) {
          if (!depositSourceEntryId) throw new Error(t("depositForm.alert.selectRedeemLot"));
          const sourceLot = await tx.txRecord.findFirst({
            where: {
              id: depositSourceEntryId,
              householdId,
              deletedAt: null,
              type: TransactionType.investment,
              fundProductType: "deposit",
              fundSubtype: FundSubtype.buy,
              toAccountId: investAcc.id,
            },
            select: {
              id: true,
              date: true,
              fundConfirmDate: true,
              fundArrivalDate: true,
              fundName: true,
              currency: true,
              depositProductId: true,
              depositAnnualRate: true,
              DepositProduct: { select: { annualRate: true } },
            },
          });
          if (!sourceLot) throw new Error(t("depositForm.alert.selectRedeemLot"));
          inheritedDepositProductId = sourceLot.depositProductId ?? null;
          inheritedDepositFundName = sourceLot.fundName ?? null;
          inheritedDepositCurrency = sourceLot.currency ?? null;
          const latestInterestDate = await loadLatestDepositInterestDate({
            householdId,
            lotId: sourceLot.id,
            client: tx,
          });
          if (!isDepositRedemptionDateAllowed(date, latestInterestDate)) {
            throw new Error(t("depositForm.alert.redeemBeforeInterest"));
          }
          const lotBalance = await loadDepositLotBalance({
            householdId,
            lotId: sourceLot.id,
            client: tx,
          });
          if (!lotBalance) throw new Error(t("depositForm.alert.principalExceedsRemaining"));
          // 没填本金时不能拿「取回金额」当本金：取回金额通常含息，当本金会多扣。
          // 存单剩余本金是本金的上限，取两者较小值才能把利息留给 `depositInterest`。
          const redemptionPrincipal = depositPrincipalAmount ?? Math.min(amountAbs, lotBalance.remainingPrincipal);
          if (redemptionPrincipal <= 0 || redemptionPrincipal > lotBalance.remainingPrincipal + 0.0001) {
            throw new Error(t("depositForm.alert.principalExceedsRemaining"));
          }
          const startDate = sourceLot.fundConfirmDate ?? sourceLot.date;
          const cappedEndDate = sourceLot.fundArrivalDate && date > sourceLot.fundArrivalDate
            ? sourceLot.fundArrivalDate
            : date;
          const annualRate = sourceLot.depositAnnualRate != null
            ? toNumber(sourceLot.depositAnnualRate)
            : sourceLot.DepositProduct?.annualRate != null
              ? toNumber(sourceLot.DepositProduct.annualRate)
              : depositAnnualRate ?? 0;
          calculatedDepositRedemptionAnnualRate = annualRate > 0 ? annualRate : null;
          const hasCalculationInputs = annualRate > 0 && !!startDate;
          const calculatedInterest = hasCalculationInputs
            ? calculateDepositAccruedInterest({
                principal: redemptionPrincipal,
                annualRatePercent: annualRate,
                startDate,
                endDate: cappedEndDate,
              })
            : 0;
          calculatedDepositRedemptionInterest = hasCalculationInputs ? calculatedInterest : null;
          calculatedDepositRedemptionArrival = hasCalculationInputs
            ? Number((redemptionPrincipal + calculatedInterest).toFixed(2))
            : null;
          const redemptionArrival = calculatedDepositRedemptionArrival ?? fundArrivalAmount ?? amountAbs;
          if (!(redemptionArrival > 0) || redemptionArrival + 0.0001 < redemptionPrincipal) {
            throw new Error(t("txForm.alert.invalidAmount"));
          }
        }
        finalInvestmentAccId = investAcc.id;
        const fundUnitsPrecisionAccount = await tx.account.findUnique({
          where: { id: investAcc.id },
          select: { fundUnitsDecimals: true },
        });
        const fundUnitsDecimals = normalizeFundUnitsDecimals(fundUnitsPrecisionAccount?.fundUnitsDecimals, 2);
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
        if (fundProductType === "metal" && !metalType) throw new Error(t("sidebar.action.selectMetalType"));
        if (fundProductType === "metal" && !metalUnit) throw new Error(t("sidebar.action.selectMetalUnit"));

        // 债券走自己的 BondProduct 主数据（在 createBondEntry 内处理），理财与投顾组合共用 WealthProduct。
        const wealthProduct = isWealthLikeProductType(fundProductType)
          ? await resolveOrCreateWealthProduct(tx, {
              householdId,
              institutionId: investAcc.institutionId,
              productType: fundProductType === "advisor" ? "advisor" : "wealth",
              // 买入账户（资金来源）优先，其次表单记录的币种，最后投资账户。
              currency: cashAcc?.currency ?? recordCurrency,
              fallbackCurrency: investAcc.currency,
              productId: wealthProductIdInput,
              name: fundNameInput,
              annualRate: depositAnnualRate,
            })
          : null;
        if (isWealthLikeProductType(fundProductType) && !wealthProduct) throw new Error(t("sidebar.action.selectOrCreateWealthProduct"));
        const depositProduct = fundProductType === "deposit"
          ? await resolveOrCreateDepositProduct(tx, {
              householdId,
              // 取回/转出只认「存单上已有的产品」：显式传 id 优先，其次继承存单的产品；
              // **不带名称**，避免为一次取回凭空创建产品主数据（也不触发遗留产品的机构认领）。
              productId: redeemLike
                ? (depositProductIdInput || inheritedDepositProductId || "")
                : depositProductIdInput,
              name: redeemLike
                ? ""
                : fundNameInput,
              institutionId: investAcc.institutionId ?? null,
              currency: recordCurrency ?? investAcc.currency ?? "CNY",
              annualRate: depositAnnualRate,
            })
          : null;
        // 取回/转出不再强制要求存款产品（弹窗没有产品字段；老存单可能既无产品关联
        // 也无产品名，强制要求会让它永远存不进去 —— 2026-10-01 实测「未到期存单点
        // 取回后保存报『请选择或新增存款产品』」）。存入（buy）仍必须解析出产品。
        if (fundProductType === "deposit" && !depositProduct && !redeemLike) throw new Error(t("sidebar.action.selectOrCreateDepositProduct"));

        const isMetalProduct = fundProductType === "metal";
        const isWealthProduct = isWealthLikeProductType(fundProductType);
        const entryFundCode = isMetalProduct || isWealthProduct ? null : fundCode || null;
        const profileCreateFundDisplayName = entryFundCode
          ? await resolveFundName(entryFundCode, { householdId })
          : null;
        const inputCreateFundDisplayName = entryFundCode
          ? normalizeFundDisplayName(entryFundCode, fundNameInput)
          : fundNameInput || null;
        const effectiveCreateFundDisplayName = profileCreateFundDisplayName ?? inputCreateFundDisplayName;
        // fundName stores fund/deposit product names; precious metal names come from metalTypeName.
        // 取回/转出的名称同样继承存单（老存单名称为空时保持为空，与自动到期取回一致）。
        const entryFundName = isMetalProduct
          ? null
          : (wealthProduct?.name || depositProduct?.name || effectiveCreateFundDisplayName || entryFundCode || (redeemLike ? inheritedDepositFundName : null) || null);


        // Create the TxRecord, including all fund fields directly.
        // Rule: toAccountId = the cash receiving side.
        // buy/dividend_cash: accountId=cash (source), toAccountId=investment (receiver)
        // redeem/switch_out: accountId=investment (source), toAccountId=cash (receiver)
        // dividend_reinvest: accountId=investment (source), toAccountId=investment (receiver)
        let recordAccountId: string;
        let recordAccountName: string;
        let recordToAccountId: string;
        let recordToAccountName: string;
        let signedAmount: number;

        if (redeemLike) {
          recordAccountId = investAcc.id;
          recordAccountName = investAcc.name;
          recordToAccountId = cashAcc?.id ?? investAcc.id;
          recordToAccountName = cashAcc?.name ?? investAcc.name;
          signedAmount = calculatedDepositRedemptionArrival ?? fundArrivalAmount ?? Math.max(0, amountAbs + (depositInterest ?? 0) - (fundFee ?? 0));
        } else if (isDividendReinvest) {
          recordAccountId = investAcc.id;
          recordAccountName = investAcc.name;
          recordToAccountId = investAcc.id;
          recordToAccountName = investAcc.name;
          signedAmount = 0;
        } else if (isDividendCash && cashAcc) {
          // Cash dividend: investment account (source) → cash account (receiver), positive amount (cash inflow).
          recordAccountId = investAcc.id;
          recordAccountName = investAcc.name;
          recordToAccountId = cashAcc.id;
          recordToAccountName = cashAcc.name;
          signedAmount = amountAbs;
        } else {
          // 存款期初建账：无现金腿，账户记在存款账户上（toAccountId 仍指向存款账户，存单查询口径不变），
          // 金额为正（与理财/保险期初一致，表示资产）。
          recordAccountId = isOpeningDeposit ? investAcc.id : (cashAcc?.id ?? investAcc.id);
          recordAccountName = isOpeningDeposit ? investAcc.name : (cashAcc?.name ?? investAcc.name);
          recordToAccountId = investAcc.id;
          recordToAccountName = investAcc.name;
          signedAmount = isOpeningDeposit ? amountAbs : -amountAbs;
        }
        const entryArrivalAmount =
          fundProductType === "deposit" && !redeemLike && !isDividendCash && !isDividendReinvest
            ? (depositPrincipalAmount ?? amountAbs)
            : calculatedDepositRedemptionArrival ?? fundArrivalAmount;
        const effectiveDepositInterest = fundProductType === "deposit" && redeemLike && calculatedDepositRedemptionInterest != null
          ? calculatedDepositRedemptionInterest
          : fundProductType === "deposit" && redeemLike && entryArrivalAmount != null
          ? Math.max(0, Number((Math.abs(entryArrivalAmount) - (depositPrincipalAmount ?? amountAbs)).toFixed(2)))
          : depositInterest;

        const applyDateStr = date.toISOString().slice(0, 10);
        // 买入与赎回的确认日/到账日一律来自确认库（T+N 唯一来源）；现金分红不涉及份额确认，保持原口径。
        const shouldDeriveFundDates =
          !isMetalProduct &&
          !isWealthProduct &&
          !!entryFundCode &&
          (finalFundSubtype === FundSubtype.buy || (redeemLike && fundProductType !== "deposit"));
        let computedConfirmDate: Date | null = fundConfirmDate;
        let computedArrivalDate: Date | null = fundArrivalDate;

        if (shouldDeriveFundDates && entryFundCode) {
          const resolved = await resolveFundDates(investAcc.id, entryFundCode, applyDateStr);
          const confirmStr = computedConfirmDate
            ? computedConfirmDate.toISOString().slice(0, 10)
            : resolved.confirmDate;
          if (confirmStr < applyDateStr) console.warn(`[createTransaction] confirmDate ${confirmStr} < applyDate ${applyDateStr}`);
          computedConfirmDate = new Date(`${confirmStr}T00:00:00.000Z`);

          if (!computedArrivalDate) {
            const arrivalStr = computeFundArrivalDate(confirmStr, resolved.arrivalDays, resolved.tradingCalendar);
            computedArrivalDate = new Date(`${arrivalStr}T00:00:00.000Z`);
          }
        }

        const shouldDirectWriteFund =
          sourceValue !== "insurance" &&
          !isMetalProduct &&
          !isWealthProduct &&
          (!fundProductType || fundProductType === "fund" || fundProductType === "money") &&
          !!entryFundCode;

        if (shouldDirectWriteFund && entryFundCode) {
          const fundCashFlows: FundCashFlowInput[] = [];
          if (cashAcc && cashAcc.id !== investAcc.id && signedAmount !== 0 && !isDividendReinvest) {
            const primaryCashFlowKind =
              finalFundSubtype === FundSubtype.redeem || finalFundSubtype === FundSubtype.switch_out
                ? FundCashFlowKind.redeem_in
                : finalFundSubtype === FundSubtype.dividend_cash
                  ? FundCashFlowKind.dividend_in
                  : FundCashFlowKind.buy_out;
            fundCashFlows.push({
              kind: primaryCashFlowKind,
              date: redeemLike || isDividendCash ? computedArrivalDate ?? date : date,
              accountId: cashAcc.id,
              accountName: cashAcc.name,
              amount: signedAmount,
              currency: recordCurrency ?? cashAcc.currency ?? investAcc.currency ?? "CNY",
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
              currency: recordCurrency ?? cashAcc.currency ?? investAcc.currency ?? "CNY",
              source: "regular_invest_refund",
              note: regularInvestRefundNote(
                entryFundCode,
                entryFundName,
                refundAmount,
                date,
                recordCurrency ?? cashAcc.currency ?? investAcc.currency ?? "CNY",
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
            arrivalAmount: isDividendReinvest ? null : entryArrivalAmount ?? (redeemLike || isDividendCash ? Math.abs(signedAmount) : null),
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
          createdInvestmentEntryId = createdFund.cashEntry?.id ?? createdFund.fundTransaction.id;
          createdEntryId = createdFund.cashEntry?.id ?? createdInvestmentEntryId;
          createdInvestmentEntryIds.push(...createdFund.cashEntries.map((entry) => entry.id));
        } else {
          const created = await tx.txRecord.create({
            data: {
              date,
              type: TransactionType.investment,
              accountId: recordAccountId,
              accountName: recordAccountName,
              toAccountId: recordToAccountId,
              toAccountName: recordToAccountName,
              amount: signedAmount,
              currency: recordCurrency
                ?? (fundProductType === "deposit" ? inheritedDepositCurrency ?? investAcc.currency : cashAcc?.currency)
                ?? "CNY",
              fundName: entryFundName,
              wealthProductId: wealthProduct?.id ?? undefined,
              // 取回/转出继承存单的产品关联（存单没有就留空），其余存款行走解析出的产品。
              depositProductId: fundProductType === "deposit" && redeemLike
                ? inheritedDepositProductId ?? undefined
                : depositProduct?.id ?? undefined,
              metalTypeId: metalType?.id ?? undefined,
              metalTypeName: metalType?.name ?? undefined,
              metalUnitId: metalUnit?.id ?? undefined,
              metalUnitName: metalUnit ? (metalUnit.symbol ? `${metalUnit.name}(${metalUnit.symbol})` : metalUnit.name) : undefined,
              metalQuantity: isMetalProduct ? (metalQuantity != null ? roundFundUnits(metalQuantity, resolveQuantityDecimals("metal", fundUnitsDecimals)) : undefined) : undefined,
              metalUnitPrice: isMetalProduct ? metalUnitPrice ?? undefined : undefined,
              metalFee: isMetalProduct ? metalFee ?? undefined : undefined,
              insuranceAction: sourceValue === "insurance" ? (redeemLike ? "refund" : "premium") : undefined,
              insuranceProductName: sourceValue === "insurance" ? entryFundName : undefined,
              fundProductType: sourceValue === "insurance" ? null : fundProductType as "fund" | "money" | "wealth" | "advisor" | "deposit" | "metal" | null | undefined,
              fundSubtype: finalFundSubtype,
              source: sourceValue,
              fundUnits: isMetalProduct ? undefined : roundedFundUnits ?? undefined,
              fundNav: isMetalProduct || fundProductType === "deposit" ? undefined : fundNav ?? undefined,
              depositAnnualRate:
                fundProductType === "deposit" && redeemLike
                  ? calculatedDepositRedemptionAnnualRate ?? depositAnnualRate ?? undefined
                  : depositAnnualRate ?? undefined,
              depositInterest: effectiveDepositInterest ?? undefined,
              depositSourceEntryId: depositSourceEntryId ?? undefined,
              depositMaturityAction: redeemLike || isDividendCash || isDividendReinvest ? null : depositMaturityAction ?? undefined,
              depositInterestPayoutFrequency: redeemLike || isDividendCash || isDividendReinvest ? null : depositInterestPayoutFrequency ?? undefined,
              depositInterestCalcBasis: redeemLike || isDividendCash || isDividendReinvest ? null : depositInterestCalcBasis ?? undefined,
              fundFee: isMetalProduct ? undefined : fundFee ?? undefined,
              fundConfirmDate: isMetalProduct ? undefined : computedConfirmDate ?? undefined,
              // 金属赎回的到账日同样落库：资金账户侧明细用它当「生效日」（2026-10-17）。
              fundArrivalDate: computedArrivalDate ?? undefined,
              fundArrivalAmount: entryArrivalAmount ?? undefined,
              note: note || undefined,
              ...{ householdId },
            },
          });
          createdInvestmentEntryId = created.id;
          createdEntryId = created.id;
          createdInvestmentEntryIds.push(created.id);
          if (
            finalFundSubtype === FundSubtype.buy &&
            sourceValue !== "insurance" &&
            !isMetalProduct &&
            !isWealthProduct &&
            buyResultStatus === "refund" &&
            refundAmount &&
            refundAmount > 0 &&
            cashAcc &&
            entryFundCode
          ) {
            const refundEntry = await upsertFundBuyRefundRecord(tx, {
              householdId,
              buyEntryId: created.id,
              buyDate: date,
              refundDate: refundDate ?? computedArrivalDate ?? computedConfirmDate ?? date,
              refundAmount,
              fundAccountId: investAcc.id,
              fundAccountName: investAcc.name,
              cashAccountId: cashAcc.id,
              cashAccountName: cashAcc.name,
              currency: recordCurrency ?? cashAcc.currency ?? investAcc.currency ?? "CNY",
              fundCode: entryFundCode,
              fundName: entryFundName,
              fundProductType,
              fundConfirmDate: computedConfirmDate,
              fundArrivalDate: refundDate ?? computedArrivalDate ?? computedConfirmDate ?? date,
              regularInvestPlanId: created.regularInvestPlanId ?? null,
              note: note || `${t("detailView.buyRefund")} ${entryFundName || entryFundCode}`,
            });
            if (refundEntry?.record?.id) createdInvestmentEntryIds.push(refundEntry.record.id);
          }
        }
      });
      if (createdInvestmentEntryId && !createdFundTransactionId) {
        if (!isWealthLikeProductType(fundProductType)) {
          await syncFundTransactionsFromTxRecords([createdInvestmentEntryId]).catch((e) => {
            console.error("createTransaction sync fund transaction:", e);
          });
        }
        await syncIndependentBusinessTransactionFromTxRecord(prisma, { businessEntryId: createdInvestmentEntryId }).catch((e) => {
          console.error("createTransaction sync independent business transaction:", e);
        });
        if (fundProductType === "deposit") {
          // 存单刚落地就立刻跑它自己的到期动作（生息/取息/到期），
          // 不等下一次页面自检，避免「加进去很久才有利息记录」。
          const { runDueDepositPlansForLot } = await import("@/lib/server/deposit-plan-tasks");
          await runDueDepositPlansForLot({ householdId, lotId: createdInvestmentEntryId }).catch((e) => {
            console.error("createTransaction run due deposit plans:", e);
          });
        }
      }

      if (sourceValue !== "insurance" && fundProductType === "metal" && finalInvestmentAccId) {
        await recalcPreciousMetalPositions(finalInvestmentAccId).catch(() => {});
      } else if (sourceValue !== "insurance" && fundProductType !== "deposit" && !isWealthLikeProductType(fundProductType) && finalInvestmentAccId) {
        await recalcFundPositions(finalInvestmentAccId, fundCode ? [fundCode] : undefined).catch(() => {});
      }
      if (createdInvestmentEntryIds.length > 0) {
        await applyEntryChangesToAccountBalances(
          Array.from(new Set(createdInvestmentEntryIds)).map((entryId) => ({ entryId })),
        ).catch(() => {});
      }
    } else {
      return { ok: false as const, error: t("sidebar.action.invalidType") };
    }

    const touchedAccountIds =
      type === "combined_repay"
        ? combinedRepayAccountIds
        : type === "transfer"
        ? [String(formData.get("fromAccountId") ?? "").trim(), String(formData.get("toAccountId") ?? "").trim()]
        : type === "investment"
          ? [
              String(formData.get("accountId") ?? "").trim(),
              earlyFundSubtype === FundSubtype.dividend_reinvest ? "" : String(formData.get("cashAccountId") ?? "").trim(),
            ]
          : [String(formData.get("accountId") ?? "").trim(), ...fixedAssetAccountIdsToRefresh];
    await invalidateCreditCardCycleCacheForAccountIds(touchedAccountIds).catch(() => {});
    await touchAccountUsage(touchedAccountIds);
    // 普通收支 / 转账 / 垫付的新增保存与编辑保存同口径：不 purge 当前所在的 "/"，
    // 否则 action 响应会带回整棵首页 RSC payload，用户看到的就是「记一笔 =
    // 全页面刷新」。明细由 BasicDetailPanel 按当前页重取，余额由 LiveAccountBalance /
    // SidebarClient 打补丁刷新；tag 失效保证下次导航仍最新。
    // 投资 / 固定资产分支只跳过当前 "/" 的 purge：/invest 等路由照旧失效，
    // 首页明细与余额由 finance:changed 的局部刷新链路补齐。
    if (type === "investment" && isFundShellProductType(formData)) revalidateAfterFundShellChange();
    else if (type === "investment" || touchedFixedAsset) revalidateAfterInvestChange({ skipHomePath: true });
    else revalidateAfterTxChange({ skipHomePath: true });
    // 一次「确认新增」= 一条撤销记录。投资分支的 id 可能是业务单 id，不能混进来。
    if (type !== "investment" && createdEntryId) createdInvestmentEntryIds.push(createdEntryId);
    await saveCreatedEntryUndo(prisma, ctx, createdInvestmentEntryIds, "create", "新增明细");
    return { ok: true as const, accountIds: touchedAccountIds.filter(Boolean), data: createdEntryId ? { id: createdEntryId } : undefined };
  } catch (e) {
    const msg = e instanceof Error ? e.message : t("txForm.alert.saveFailed");
    return { ok: false as const, error: msg };
  }
}
async function editSplitWealthTransaction(
  t: (key: string, params?: Record<string, string | number>) => string,
  formData: FormData,
  householdId: string,
) {
  const entryId = String(formData.get("entryId") ?? "").trim();
  if (!entryId) throw new Error(t("sidebar.action.missingParams"));
  const businessTransactionId = String(formData.get("businessTransactionId") ?? "").trim();
  const dateStr = String(formData.get("date") ?? "").trim();
  if (!dateStr) throw new Error(t("sidebar.action.applyDateRequired"));
  const date = parseDateTimeInputToUtc(dateStr) ?? new Date();
  const subtypeInput = String(formData.get("subtype") ?? "buy").trim();
  const validSubtypes = Object.values(FundSubtype);
  const subtype: FundSubtype = validSubtypes.includes(subtypeInput as FundSubtype) ? (subtypeInput as FundSubtype) : FundSubtype.buy;
  // 编辑理财/投顾交易：账户侧类型跟随提交的 fundProductType（advisor → 投顾口径的分类与备注）。
  const editWealthProductType = String(formData.get("fundProductType") ?? "").trim();
  const isRedeem = subtype === FundSubtype.redeem || subtype === FundSubtype.switch_out;
  const isDividend = subtype === FundSubtype.dividend_cash;
  const isDividendReinvest = subtype === FundSubtype.dividend_reinvest;
  if (isDividendReinvest && editWealthProductType === "advisor") {
    throw new Error(t("wealthForm.alert.advisorDividendReinvestUnsupported"));
  }
  const amountAbs = Math.abs(parseMoneyInput(formData.get("amount") ?? null));
  if (!amountAbs) throw new Error(t("txForm.alert.invalidAmount"));

  const requestedWealthAccountId = String(formData.get("toAccountId") ?? formData.get("accountId") ?? "").trim();
  const cashAccountId = String(formData.get("cashAccountId") ?? "").trim();
  const productNameInput = String(formData.get("fundName") ?? "").trim();
  const wealthProductIdInput = String(formData.get("wealthProductId") ?? "").trim();
  const note = String(formData.get("memo") ?? formData.get("note") ?? "").trim();
  const unitsRaw = parseFloat(String(formData.get("fundUnits") ?? ""));
  const navRaw = parseFloat(String(formData.get("fundNav") ?? ""));
  const annualRateRaw = parseFloat(String(formData.get("depositAnnualRate") ?? ""));
  const interestRaw = parseFloat(String(formData.get("depositInterest") ?? ""));
  const feeRaw = parseFloat(String(formData.get("fundFee") ?? ""));
  const arrivalAmountRaw = parseMoneyInput(formData.get("fundArrivalAmount") ?? null);
  const arrivalDate = dateFromYmd(String(formData.get("fundArrivalDate") ?? "").trim()) ?? (isRedeem || isDividend ? date : null);
  // 分红再投：按除权日净值折份额（现金管理类净值恒 1 即 1:1），不产生现金流水。
  const reinvestNav = isDividendReinvest
    ? (Number.isFinite(navRaw) && navRaw > 0 ? navRaw : 1)
    : null;
  const units = isDividendReinvest
    ? (Number.isFinite(unitsRaw) && unitsRaw > 0
        ? unitsRaw
        : Number((amountAbs / (reinvestNav ?? 1)).toFixed(6)))
    : Number.isFinite(unitsRaw) && unitsRaw > 0 ? unitsRaw : null;
  const nav = isDividendReinvest ? reinvestNav : Number.isFinite(navRaw) && navRaw > 0 ? navRaw : null;
  const annualRate = Number.isFinite(annualRateRaw) && annualRateRaw > 0 ? annualRateRaw : null;
  const fee = isDividendReinvest ? null : Number.isFinite(feeRaw) && feeRaw >= 0 ? feeRaw : null;
  const interest = Number.isFinite(interestRaw)
    ? interestRaw
    : isDividend || isDividendReinvest
      ? amountAbs
      : null;
  const principalAmount = isRedeem && units && nav ? Number((units * nav).toFixed(2)) : amountAbs;
  const grossAmount = isDividendReinvest ? 0 : (isRedeem || isDividend) && !isDividend ? principalAmount : amountAbs;
  const arrivalAmount = isDividendReinvest
    ? null
    : isDividend
      ? (arrivalAmountRaw > 0 ? Math.abs(arrivalAmountRaw) : amountAbs)
      : isRedeem
        ? (arrivalAmountRaw > 0 ? Math.abs(arrivalAmountRaw) : Number(Math.max(0, principalAmount + (interest ?? 0) - Math.max(0, fee ?? 0)).toFixed(2)))
        : null;
  const reinvestedProfit = isDividendReinvest ? Number(((units ?? amountAbs) * (nav ?? 1)).toFixed(2)) : 0;

  const touchedAccountIds = new Set<string>();
  const balanceChange = await prisma.$transaction(async (tx) => {
    const link = await tx.entryBusinessLink.findFirst({
      where: {
        householdId,
        businessType: "wealth",
        deletedAt: null,
        OR: [
          { cashEntryId: entryId },
          ...(businessTransactionId ? [{ wealthTransactionId: businessTransactionId }] : []),
          { wealthTransactionId: entryId },
          { businessEntryId: entryId },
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
        : await tx.wealthTransaction.findFirst({
            where: { householdId, OR: [{ id: entryId }, { cashEntryId: entryId }] },
          });
    }
    if (!wealthRow) {
      const legacy = await tx.txRecord.findFirst({
        where: { id: entryId, householdId, deletedAt: null, type: TransactionType.investment, fundProductType: "wealth" },
      });
      if (!legacy) throw new Error(t("sidebar.action.wealthRecordNotFound"));
      await syncIndependentBusinessTransactionFromTxRecord(tx, { businessEntryId: legacy.id });
      wealthRow = await tx.wealthTransaction.findFirst({
        where: { householdId, OR: [{ id: legacy.id }, { cashEntryId: legacy.id }] },
      });
    }
    if (!wealthRow) throw new Error(t("sidebar.action.wealthRecordNotFound"));
    const isOpeningEntry =
      String(formData.get("source") ?? "").trim() === "opening" || wealthRow.source === "opening";

    const oldCashEntry = wealthRow.cashEntryId
      ? await tx.txRecord.findUnique({
          where: { id: wealthRow.cashEntryId },
          select: BALANCE_ENTRY_SELECT,
        })
      : null;
    if (oldCashEntry) {
      touchedAccountIds.add(oldCashEntry.accountId);
      if (oldCashEntry.toAccountId) touchedAccountIds.add(oldCashEntry.toAccountId);
    }
    touchedAccountIds.add(wealthRow.accountId);
    if (wealthRow.cashAccountId) touchedAccountIds.add(wealthRow.cashAccountId);

    const fallbackCashAccountId =
      cashAccountId ||
      wealthRow.cashAccountId ||
      (isRedeem || isDividend ? oldCashEntry?.toAccountId : oldCashEntry?.accountId) ||
      "";
    const cashAcc = isOpeningEntry || isDividendReinvest
      ? null
      : await tx.account.findUnique({
          where: { id: fallbackCashAccountId },
          select: { id: true, name: true, currency: true },
        });
    if (!cashAcc && !isOpeningEntry && !isDividendReinvest) throw new Error(isRedeem || isDividend ? t("sidebar.action.selectArrivalAccount") : t("txForm.alert.selectCashSourceAccount"));
    const wealthAcc = await tx.account.findUnique({
      where: { id: requestedWealthAccountId || wealthRow.accountId },
      select: { id: true, name: true, institutionId: true, currency: true, investProductType: true },
    });
    if (!wealthAcc) throw new Error(t("sidebar.action.selectWealthAccount"));

    const resolvedWealthProductId = wealthProductIdInput || wealthRow.wealthProductId || "";
    const resolvedProductNameInput = productNameInput || wealthRow.productName || "";
    const wealthProduct = await resolveOrCreateWealthProduct(tx, {
      householdId,
      institutionId: wealthAcc.institutionId,
      productType: wealthAcc.investProductType === "advisor" ? "advisor" : "wealth",
      // 产品币种跟随买入账户（资金来源账户）；理财账户币种兜底。
      currency: cashAcc?.currency,
      fallbackCurrency: wealthAcc.currency,
      productId: resolvedWealthProductId,
      name: resolvedProductNameInput,
      annualRate,
    });
    if (!wealthProduct) throw new Error(t("sidebar.action.selectOrCreateWealthProduct"));
    if (isRedeem) {
      await assertWealthRedeemWithinRules({
        householdId,
        accountId: wealthAcc.id,
        wealthProductId: wealthProduct.id,
        tradeDate: date,
        units,
        excludeEntryId: wealthRow.id,
      });
    }
    if (!isRedeem && !isDividend && wealthAcc.investProductType !== "bond" && !isOpeningEntry && !isDividendReinvest) {
      await assertWealthUnitsWhenRequiredInTx(t, tx, {
        householdId,
        accountId: wealthAcc.id,
        wealthProductId: wealthProduct.id,
        productName: wealthProduct.name,
        units,
      });
    }

    const signedCashAmount = isOpeningEntry || isDividendReinvest
      ? amountAbs
      : isRedeem || isDividend ? Math.abs(arrivalAmount ?? amountAbs) : -amountAbs;
    const investmentCategoryName = getInvestmentCategoryName({
      fundProductType: editWealthProductType === "advisor" ? "advisor" : "wealth",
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
      productType: editWealthProductType === "advisor" ? "advisor" : "wealth",
    });
    const cashEntryData = {
      householdId,
      date: isRedeem || isDividend ? (arrivalDate ?? date) : date,
      type: TransactionType.investment,
      accountId: isOpeningEntry || isRedeem || isDividend || isDividendReinvest ? wealthAcc.id : cashAcc!.id,
      accountName: isOpeningEntry || isRedeem || isDividend || isDividendReinvest ? wealthAcc.name : cashAcc!.name,
      toAccountId: isOpeningEntry || isDividendReinvest ? null : (isRedeem || isDividend ? cashAcc!.id : wealthAcc.id),
      toAccountName: isOpeningEntry || isDividendReinvest ? null : (isRedeem || isDividend ? cashAcc!.name : wealthAcc.name),
      amount: signedCashAmount,
      categoryId: investmentCategory?.id ?? null,
      categoryName: investmentCategory?.name ?? investmentCategoryName ?? null,
      currency: cashAcc?.currency ?? wealthAcc.currency ?? "CNY",
      source: isOpeningEntry ? "opening" : "manual",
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
        source: isOpeningEntry ? "opening" : "manual",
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
        realizedProfit: isDividendReinvest
          ? reinvestedProfit
          : isDividend
            ? calculateWealthCashDividendProfit({ arrivalAmount, grossAmount })
            : isRedeem
              ? (interest ?? 0) - Math.max(0, fee ?? 0)
              : null,
        note: note || null,
        deletedAt: null,
      },
    });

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
    return { entryId: cashEntry.id, previous: oldCashEntry };
  });

  for (const id of touchedAccountIds) {
    await recalcWealthPositions(id).catch(() => {});
  }
  await applyEntryChangesToAccountBalances([balanceChange]).catch(() => {});
  await invalidateCreditCardCycleCacheForAccountIds(Array.from(touchedAccountIds)).catch(() => {});
  revalidateAfterFundShellChange();
}
export async function editInvestment(formData: FormData) {
  "use server";
  const t = await getServerT();
  const { householdId } = await getHouseholdScope();
  const entryId = String(formData.get("entryId") ?? "").trim();
  // 「对账」锁定守卫：已对账的记录不可修改（编辑窗只读），需先解除对账。
  // 放在最前面：债券 / 理财 / 基金等分支各自走不同的编辑实现，统一在这里拦。
  if (entryId && (await isEntryReconciled(entryId))) {
    return { ok: false as const, error: t("reconcile.lockedError") };
  }
  // 提取实物明细（贵金属 → 固定资产）只认「提取数量」：金额由平均成本重算并同步固定资产，
  // 品种/单位/账户沿用原明细，避免被通用投资编辑改成普通买卖。
  if (entryId) {
    const metalExtractEntry = await prisma.txRecord.findFirst({
      where: { id: entryId, householdId, source: TRANSACTION_SOURCE_METAL_EXTRACT },
      select: { id: true },
    });
    if (metalExtractEntry) {
      const result = await updateMetalExtractEntry(formData);
      return result.ok
        ? { ok: true as const }
        : { ok: false as const, error: result.message || "保存提取实物明细失败" };
    }
  }
  const subtype =
    String(formData.get("fundSubtype") ?? formData.get("subtype") ?? "").trim() ||
    String(formData.get("subtype") ?? "buy").trim() ||
    "buy";
  const dateStr = String(formData.get("date") ?? "").trim();
  const amountRaw = parseFloat(String(formData.get("amount") ?? ""));
  const memo = String(formData.get("memo") ?? "").trim();
  const fundCode = String(formData.get("fundCode") ?? "").trim() || null;
  const fundName = String(formData.get("fundName") ?? "").trim() || null;
  const wealthProductIdInput = String(formData.get("wealthProductId") ?? "").trim();
  const depositProductIdInput = String(formData.get("depositProductId") ?? "").trim();
  const fundProductType = String(formData.get("fundProductType") ?? "").trim() || null;
  if (fundProductType === "bond") {
    try {
      await editBondEntry(bondEntryInputFromFormData(formData, householdId, {
        entryId,
        businessTransactionId: String(formData.get("businessTransactionId") ?? "").trim() || null,
      }));
      return { ok: true as const };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : t("investForm.alert.saveFailed") };
    }
  }
  if (isWealthLikeProductType(fundProductType)) {
    try {
      await editSplitWealthTransaction(t, formData, householdId);
      return { ok: true as const };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : t("investForm.alert.saveFailed") };
    }
  }
  const metalTypeIdInput = String(formData.get("metalTypeId") ?? "").trim();
  const metalUnitIdInput = String(formData.get("metalUnitId") ?? "").trim();
  const buyResultStatus = String(formData.get("buyResultStatus") ?? "normal").trim();
  // 只有调用方真的带了退回口径时，才允许按「无退回」撤掉退款腿；
  // 缺省值不能当成「用户清空了退回」。
  const buyRefundSpecified = formData.has("buyResultStatus") || formData.has("refundAmount");
  const linkedRefundEntryId = String(formData.get("linkedRefundEntryId") ?? "").trim() || null;
  const refundAmountRaw = parseFloat(String(formData.get("refundAmount") ?? ""));
  const refundDateStr = String(formData.get("refundDate") ?? "").trim();

  // Detect which fields were passed (distinguish "not updated" vs "cleared").
  const hasFundUnits = formData.has("fundUnits");
  const hasFundNav = formData.has("fundNav");
  const hasDepositAnnualRate = formData.has("depositAnnualRate");
  const hasDepositInterest = formData.has("depositInterest");
  const hasFundFee = formData.has("fundFee");
  const hasFundConfirmDate = formData.has("fundConfirmDate");
  const hasCashAccountId = formData.has("cashAccountId");
  const hasFundArrivalDate = formData.has("fundArrivalDate");
  const hasFundArrivalAmount = formData.has("fundArrivalAmount");
  const hasDepositSourceEntryId = formData.has("depositSourceEntryId");
  const hasDepositMaturityAction = formData.has("depositMaturityAction");
  const hasDepositInterestPayout = formData.has("depositInterestPayoutFrequency");
  const hasConfirmDays = formData.has("confirmDays");
  const feeRateWasEdited = String(formData.get("feeRateEdited") ?? "").trim() === "1";
  const hasFeeRate = feeRateWasEdited && formData.has("feeRate");
  const hasArrivalDays = formData.has("arrivalDays");

  const fundUnitsStr = String(formData.get("fundUnits") ?? "").trim();
  const fundNavStr = String(formData.get("fundNav") ?? "").trim();
  const fundFeeStr = String(formData.get("fundFee") ?? "").trim();
  const metalQuantityStr = String(formData.get("metalQuantity") ?? formData.get("fundUnits") ?? "").trim();
  const metalUnitPriceStr = String(formData.get("metalUnitPrice") ?? formData.get("fundNav") ?? "").trim();
  const metalFeeStr = String(formData.get("metalFee") ?? formData.get("fundFee") ?? "").trim();
  const depositAnnualRateStr = String(formData.get("depositAnnualRate") ?? "").trim();
  const depositInterestStr = String(formData.get("depositInterest") ?? "").trim();
  const fundConfirmDateStr = String(formData.get("fundConfirmDate") ?? "").trim();
  const cashAccountIdStr = String(formData.get("cashAccountId") ?? "").trim();
  const fundArrivalDateStr = String(formData.get("fundArrivalDate") ?? "").trim();
  const fundArrivalAmountStr = String(formData.get("fundArrivalAmount") ?? "").trim();
  const depositSourceEntryIdStr = String(formData.get("depositSourceEntryId") ?? "").trim();
  const depositPrincipalAmountRaw = parseFloat(String(formData.get("depositPrincipalAmount") ?? ""));
  const depositMaturityActionStr = String(formData.get("depositMaturityAction") ?? "").trim();
  const depositInterestPayoutStr = String(formData.get("depositInterestPayoutFrequency") ?? "").trim();
  const confirmDaysStr = String(formData.get("confirmDays") ?? "").trim();
  const arrivalDaysStr = String(formData.get("arrivalDays") ?? "").trim();
  const feeRateStr = String(formData.get("feeRate") ?? "").trim();

  // Empty string → null (clear), value present → parsed number.
  const fundUnitsRaw = fundUnitsStr ? parseFloat(fundUnitsStr) : NaN;
  const fundNavRaw = fundNavStr ? parseFloat(fundNavStr) : NaN;
  const fundFeeRaw = fundFeeStr ? parseFloat(fundFeeStr) : NaN;
  const metalQuantityRaw = metalQuantityStr ? parseFloat(metalQuantityStr) : NaN;
  const metalUnitPriceRaw = metalUnitPriceStr ? parseFloat(metalUnitPriceStr) : NaN;
  const metalFeeRaw = metalFeeStr ? parseFloat(metalFeeStr) : NaN;
  const fundArrivalAmountRaw = fundArrivalAmountStr ? parseFloat(fundArrivalAmountStr) : NaN;
  const refundAmount = Number.isFinite(refundAmountRaw) && refundAmountRaw > 0 ? Math.abs(refundAmountRaw) : null;
  const refundDate = refundDateStr ? dateFromYmd(refundDateStr) : null;
  const depositAnnualRateRaw = depositAnnualRateStr ? parseFloat(depositAnnualRateStr) : NaN;
  const depositInterestRaw = depositInterestStr ? parseFloat(depositInterestStr) : NaN;
  const confirmDaysRaw = confirmDaysStr ? parseInt(confirmDaysStr, 10) : NaN;
  const arrivalDaysRaw = arrivalDaysStr ? parseInt(arrivalDaysStr, 10) : NaN;
  const feeRateRaw = feeRateStr ? parseFloat(feeRateStr) : NaN;

  const fundUnits: number | null | undefined = hasFundUnits
    ? (Number.isFinite(fundUnitsRaw) && fundUnitsRaw > 0 ? fundUnitsRaw : null)
    : undefined; // undefined means do not update.
  const fundUnitsExplicitlyCleared = hasFundUnits && fundUnits === null;
  const fundNav: number | null | undefined = hasFundNav
    ? (Number.isFinite(fundNavRaw) && fundNavRaw > 0 ? fundNavRaw : null)
    : undefined;
  const depositAnnualRate: number | null | undefined = hasDepositAnnualRate
    ? (Number.isFinite(depositAnnualRateRaw) && depositAnnualRateRaw > 0 ? depositAnnualRateRaw : null)
    : undefined;
  const depositInterest: number | null | undefined = hasDepositInterest
    ? (Number.isFinite(depositInterestRaw) && depositInterestRaw >= 0 ? depositInterestRaw : null)
    : undefined;
  const fundFee: number | null | undefined = hasFundFee
    ? (Number.isFinite(fundFeeRaw) && fundFeeRaw >= 0 ? fundFeeRaw : null)
    : undefined;
  const metalQuantity: number | null = Number.isFinite(metalQuantityRaw) && metalQuantityRaw > 0 ? metalQuantityRaw : fundUnits ?? null;
  const metalUnitPrice: number | null = Number.isFinite(metalUnitPriceRaw) && metalUnitPriceRaw > 0 ? metalUnitPriceRaw : fundNav ?? null;
  const metalFee: number | null = Number.isFinite(metalFeeRaw) && metalFeeRaw > 0 ? metalFeeRaw : fundFee ?? null;
  const fundConfirmDate = hasFundConfirmDate
    ? (fundConfirmDateStr ? parseDateTimeInputToUtc(fundConfirmDateStr) : null)
    : undefined;
  const cashAccountId = hasCashAccountId
    ? (cashAccountIdStr || null)
    : undefined;
  const fundArrivalDate = hasFundArrivalDate
    ? (fundArrivalDateStr ? parseDateTimeInputToUtc(fundArrivalDateStr) : null)
    : undefined;
  const fundArrivalAmount: number | null | undefined = hasFundArrivalAmount
    ? (Number.isFinite(fundArrivalAmountRaw) && fundArrivalAmountRaw > 0 ? fundArrivalAmountRaw : null)
    : undefined;
  const depositMaturityAction: string | null | undefined = hasDepositMaturityAction
    ? (["redeem", "renew_principal", "renew_principal_interest"].includes(depositMaturityActionStr) ? depositMaturityActionStr : null)
    : undefined;
  const depositInterestPayout: string | null | undefined = hasDepositInterestPayout
    ? normalizeDepositInterestPayoutInput(depositInterestPayoutStr)
    : undefined;
  const hasDepositInterestCalcBasis = formData.has("depositInterestCalcBasis");
  const depositInterestCalcBasisStr = String(formData.get("depositInterestCalcBasis") ?? "").trim();
  const depositInterestCalcBasis: string | null | undefined = hasDepositInterestCalcBasis
    ? (["daily", "monthly"].includes(depositInterestCalcBasisStr) ? depositInterestCalcBasisStr : null)
    : undefined;
  const confirmDays: number | null | undefined = hasConfirmDays
    ? (Number.isFinite(confirmDaysRaw) && confirmDaysRaw >= 0 ? confirmDaysRaw : null)
    : undefined;
  const feeRate: number | null | undefined = hasFeeRate
    ? (Number.isFinite(feeRateRaw) && feeRateRaw >= 0 ? feeRateRaw : null)
    : undefined;
  const arrivalDays: number | null | undefined = hasArrivalDays
    ? (Number.isFinite(arrivalDaysRaw) && arrivalDaysRaw >= 0 ? arrivalDaysRaw : null)
    : undefined;

  if (!entryId) return { ok: false as const, error: t("sidebar.action.missingParams") };
  const amountAbs = Number.isFinite(amountRaw) ? Math.abs(amountRaw) : 0;
  if (!dateStr) return { ok: false as const, error: t("sidebar.action.applyDateRequired") };
  const date = parseDateTimeInputToUtc(dateStr) ?? new Date();
  const redeemLike = subtype === "redeem" || subtype === "switch_out";
  const validSubtypes = Object.values(FundSubtype);
  const fundSubtypeValue: FundSubtype = validSubtypes.includes(subtype as FundSubtype) ? (subtype as FundSubtype) : FundSubtype.buy;
  const isDividendReinvest = fundSubtypeValue === FundSubtype.dividend_reinvest;
  const isDividendCash = fundSubtypeValue === FundSubtype.dividend_cash;
  if (
    !amountAbs &&
    !(isDividendReinvest && fundUnits != null && fundUnits > 0) &&
    !allowsZeroAmountInvestEntry(formData, "investment", subtype)
  ) {
    return { ok: false as const, error: t("txForm.alert.invalidAmount") };
  }

  try {
    const profileFundDisplayName = fundCode ? await resolveFundName(fundCode, { householdId }) : null;
    const inputFundDisplayName = fundCode ? normalizeFundDisplayName(fundCode, fundName) : fundName;
    const effectiveFundDisplayName = profileFundDisplayName ?? inputFundDisplayName;

    // Query the TxRecord directly.
    let txRecord = await prisma.txRecord.findUnique({
      where: { id: entryId },
    });

    if (!txRecord) return { ok: false as const, error: t("sidebar.action.fundRecordNotFound") };
    const balanceChangesToApply = new Map<string, EntryBalanceChange>([
      [txRecord.id, { entryId: txRecord.id, previous: txRecord }],
    ]);
    if (txRecord.fundSubtype === FundSubtype.buy_failed && txRecord.source === "regular_invest_refund") {
      const sourceBuy = txRecord.fundSourceEntryId
        ? await prisma.txRecord.findFirst({
            where: {
              id: txRecord.fundSourceEntryId,
              householdId,
              deletedAt: null,
              type: TransactionType.investment,
              fundSubtype: FundSubtype.buy,
            },
          })
        : null;
      if (!sourceBuy || !sourceBuy.accountId || !sourceBuy.toAccountId || !sourceBuy.fundCode) {
        return { ok: false as const, error: t("sidebar.action.buyRefundMissingBuy") };
      }
      const [fundAccount, cashAccount] = await Promise.all([
        prisma.account.findUnique({ where: { id: sourceBuy.toAccountId }, select: { id: true, name: true, currency: true } }),
        prisma.account.findUnique({ where: { id: sourceBuy.accountId }, select: { id: true, name: true } }),
      ]);
      if (!fundAccount || !cashAccount) return { ok: false as const, error: t("sidebar.action.buyRefundAccountsNotFound") };
      const nextRefundAmount = refundAmount ?? amountAbs;
      const nextRefundDate = refundDate ?? fundArrivalDate ?? date;
      await prisma.$transaction(async (tx) => {
        const refundResult = await upsertFundBuyRefundRecord(tx, {
          householdId,
          linkedRefundEntryId: txRecord.id,
          buyEntryId: sourceBuy.id,
          buyDate: sourceBuy.date,
          refundDate: nextRefundDate,
          refundAmount: nextRefundAmount,
          fundAccountId: fundAccount.id,
          fundAccountName: fundAccount.name,
          cashAccountId: cashAccount.id,
          cashAccountName: cashAccount.name,
          currency: sourceBuy.currency ?? fundAccount.currency ?? "CNY",
          fundCode: sourceBuy.fundCode,
          fundName: sourceBuy.fundName,
          fundProductType: sourceBuy.fundProductType,
          fundConfirmDate: sourceBuy.fundConfirmDate ?? sourceBuy.date,
          fundArrivalDate: nextRefundDate,
          regularInvestPlanId: sourceBuy.regularInvestPlanId ?? null,
          note: regularInvestRefundNote(
            sourceBuy.fundCode,
            sourceBuy.fundName,
            nextRefundAmount,
            sourceBuy.date,
            sourceBuy.currency ?? fundAccount.currency ?? "CNY",
            memo || txRecord.note,
          ),
        });
        if (refundResult) {
          balanceChangesToApply.set(refundResult.record.id, refundResult.created
            ? { entryId: refundResult.record.id }
            : { entryId: refundResult.record.id, previous: refundResult.previous });
        }
      });
      await syncFundTransactionsFromTxRecords([sourceBuy.id]).catch((e) => {
        console.error("editInvestment sync linked refund fund transaction:", e);
      });
      await recalcFundPositions(sourceBuy.toAccountId, sourceBuy.fundCode ? [sourceBuy.fundCode] : undefined).catch((e) => { console.error("editInvestment recalc linked refund fund positions:", e); });
      await applyEntryChangesToAccountBalances(Array.from(balanceChangesToApply.values())).catch((e) => {
        console.error("editInvestment update linked refund balances:", e);
      });
      revalidateAfterFundShellChange();
      return { ok: true as const };
    }

    const existingFundTransactionForRecalc = !isWealthLikeProductType(fundProductType) && fundProductType !== "metal"
      ? await findFundTransactionForEntryId(prisma, { id: entryId, householdId }).catch(() => null)
      : null;
    // Buy: cash account -> fund account; redeem / cash dividend / buy_failed refund: fund account -> cash account.
    // Migrated independent fund rows keep the fund subtype on FundTransaction while TxRecord fund fields are cleared.
    const oldFundSubtype = existingFundTransactionForRecalc?.fundSubtype ?? txRecord.fundSubtype;
    const isOldRedeemOrRefund = isInvestmentCashIn(oldFundSubtype)
      || (oldFundSubtype === "buy_failed" && txRecord.source === "regular_invest_refund");
    const oldInvestmentAccId = existingFundTransactionForRecalc?.fundAccountId ?? ((isOldRedeemOrRefund ? txRecord.accountId : txRecord.toAccountId) ?? "");
    const oldCashAccId = existingFundTransactionForRecalc?.cashAccountId ?? ((isOldRedeemOrRefund ? txRecord.toAccountId : txRecord.accountId) ?? "");
    const oldFundCode = existingFundTransactionForRecalc?.fundCode ?? null;
    const oldDepositSourceEntryId = txRecord.depositSourceEntryId;
    // 存款买入记录自身被重新编辑保存时，才允许重建/刷新它的系统计划。
    // 用户手动删除计划后，自动执行入口不会再自愈；编辑保存是明确的重新生成动作。
    const oldDepositBuyLotId = txRecord.fundProductType === "deposit" && txRecord.fundSubtype === FundSubtype.buy
      ? txRecord.id
      : null;
    let newDepositSourceEntryId: string | null = null;

    // Detect whether a new fund account was passed (via the toAccountId field).
    const hasNewToAccountId = formData.has("toAccountId");
    const newToAccountIdStr = String(formData.get("toAccountId") ?? "").trim();
    const newToAccountId = hasNewToAccountId && newToAccountIdStr ? newToAccountIdStr : null;
    let usedIndependentFundTransaction = false;
    let independentFundCategoryId: string | null = null;
    let independentFundCategoryName: string | null = null;

    await prisma.$transaction(async (tx) => {
      const requestedInvestmentAccountId = newToAccountId ?? oldInvestmentAccId;
      const requestedCashAccountId = isDividendReinvest ? "" : cashAccountId ?? oldCashAccId;
      const resolvedWealthAccount = isWealthLikeProductType(fundProductType) && !redeemLike
        ? await resolveOrCreateWealthAccount(tx, {
            householdId,
            cashAccountId: requestedCashAccountId,
            requestedAccountId: requestedInvestmentAccountId || null,
            accountProductType: fundProductType === "advisor" ? "advisor" : "wealth",
          })
        : null;
      // Query the cash account info first (if needed).
      const cashAccountInfo = requestedCashAccountId
        ? await tx.account.findUnique({ where: { id: requestedCashAccountId }, select: { id: true, name: true, currency: true } })
        : null;

      // Query the new fund account info (if needed).
      const newInvestmentAccountInfo = resolvedWealthAccount ?? (newToAccountId
        ? await tx.account.findUnique({ where: { id: newToAccountId }, select: { id: true, name: true, kind: true, investProductType: true, fundUnitsDecimals: true, institutionId: true, currency: true } })
        : null);
      const existingInvestmentAccountInfo = !newInvestmentAccountInfo && oldInvestmentAccId
        ? await tx.account.findUnique({ where: { id: oldInvestmentAccId }, select: { id: true, name: true, kind: true, investProductType: true, fundUnitsDecimals: true, institutionId: true, currency: true } })
        : null;
      const finalInvestmentAccountInfo = newInvestmentAccountInfo ?? existingInvestmentAccountInfo;
      // 与创建路径同一套硬校验：编辑时把基金流水改挂到存款账户（或反之）同样拒绝。
      if (finalInvestmentAccountInfo) {
        assertInvestEntryAccountCompatible(
          {
            kind: (finalInvestmentAccountInfo as { kind?: string }).kind ?? "investment",
            investProductType: (finalInvestmentAccountInfo as { investProductType?: string | null }).investProductType ?? null,
          },
          fundProductType,
          t,
        );
      }
      const finalFundAccountId = finalInvestmentAccountInfo?.id ?? oldInvestmentAccId;
      const finalFundAccountName = finalInvestmentAccountInfo?.name ?? txRecord.toAccountName ?? txRecord.accountName ?? "";
      const finalCashAccountId = isDividendReinvest ? "" : cashAccountInfo?.id ?? oldCashAccId;
      const finalCashAccountName = isDividendReinvest ? "" : cashAccountInfo?.name ?? txRecord.accountName ?? "";
      const fundUnitsDecimals = normalizeFundUnitsDecimals(
        finalInvestmentAccountInfo?.fundUnitsDecimals,
        2,
      );
      const roundedFundUnits = fundUnits != null ? roundFundUnits(fundUnits, fundUnitsDecimals) : null;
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
      if (fundProductType === "metal" && !metalType) throw new Error(t("sidebar.action.selectMetalType"));
      if (fundProductType === "metal" && !metalUnit) throw new Error(t("sidebar.action.selectMetalUnit"));
      // 债券走自己的 BondProduct 主数据（在 editBondEntry 内处理），理财与投顾组合共用 WealthProduct。
      const wealthProduct = isWealthLikeProductType(fundProductType)
        ? await resolveOrCreateWealthProduct(tx, {
            householdId,
            institutionId: finalInvestmentAccountInfo?.institutionId,
            productType: fundProductType === "advisor" ? "advisor" : "wealth",
            // 产品币种跟随买入账户（资金账户）；老记录没有现金账户时退回投资账户币种。
            currency: cashAccountInfo?.currency ?? finalInvestmentAccountInfo?.currency,
            productId: wealthProductIdInput,
            name: fundName,
          })
        : null;
      if (isWealthLikeProductType(fundProductType) && !wealthProduct) throw new Error(t("sidebar.action.selectOrCreateWealthProduct"));
      // 取回/转出的产品身份继承：先取本条记录自己的关联，下面 redeemLike 分支取到
      // sourceLot 后可在它为空时补上存单上的关联（老记录两者都可能为空）。
      let inheritedDepositProductId: string | null = txRecord.depositProductId ?? null;
      let inheritedDepositFundName: string | null = txRecord.fundName ?? null;
      const depositProduct = fundProductType === "deposit" && !redeemLike
        ? await resolveOrCreateDepositProduct(tx, {
            householdId,
            productId: depositProductIdInput || txRecord.depositProductId,
            name: fundName,
            institutionId: finalInvestmentAccountInfo?.institutionId ?? null,
            currency: finalInvestmentAccountInfo?.currency ?? txRecord.currency ?? "CNY",
            annualRate: depositAnnualRate ?? undefined,
          })
        : null;
      // 同创建路径：取回/转出不再强制要求存款产品（编辑弹窗没有产品字段可填）。
      if (fundProductType === "deposit" && !depositProduct && !redeemLike) throw new Error(t("sidebar.action.selectOrCreateDepositProduct"));

      const effectiveDepositSourceEntryId = fundProductType === "deposit"
        ? (hasDepositSourceEntryId ? depositSourceEntryIdStr || null : txRecord.depositSourceEntryId)
        : null;
      newDepositSourceEntryId = effectiveDepositSourceEntryId;
      let effectiveDepositInterest = depositInterest;
      let effectiveFundArrivalAmount = fundArrivalAmount;
      let effectiveDepositAnnualRate = depositAnnualRate;
      if (fundProductType === "deposit" && redeemLike) {
        if (!effectiveDepositSourceEntryId) throw new Error(t("depositForm.alert.selectRedeemLot"));
        const sourceLot = await tx.txRecord.findFirst({
          where: {
            id: effectiveDepositSourceEntryId,
            householdId,
            deletedAt: null,
            type: TransactionType.investment,
            fundProductType: "deposit",
            fundSubtype: FundSubtype.buy,
            toAccountId: finalFundAccountId,
          },
          select: {
            id: true,
            date: true,
            fundConfirmDate: true,
            fundArrivalDate: true,
            fundName: true,
            depositProductId: true,
            depositAnnualRate: true,
            DepositProduct: { select: { annualRate: true } },
          },
        });
        if (!sourceLot) throw new Error(t("depositForm.alert.selectRedeemLot"));
        // 记录自身没带产品/名称时，从被取回的存单补上，保证编辑不会把继承关系抹掉。
        inheritedDepositProductId = inheritedDepositProductId ?? sourceLot.depositProductId ?? null;
        inheritedDepositFundName = inheritedDepositFundName ?? sourceLot.fundName ?? null;
        const latestInterestDate = await loadLatestDepositInterestDate({
          householdId,
          lotId: sourceLot.id,
          client: tx,
        });
        if (!isDepositRedemptionDateAllowed(date, latestInterestDate)) {
          throw new Error(t("depositForm.alert.redeemBeforeInterest"));
        }
        const lotBalance = await loadDepositLotBalance({
          householdId,
          lotId: sourceLot.id,
          excludeEntryId: entryId,
          client: tx,
        });
        const redemptionPrincipal = Number.isFinite(depositPrincipalAmountRaw) && depositPrincipalAmountRaw > 0
          ? Math.abs(depositPrincipalAmountRaw)
          : amountAbs;
        if (!lotBalance || redemptionPrincipal <= 0 || redemptionPrincipal > lotBalance.remainingPrincipal + 0.0001) {
          throw new Error(t("depositForm.alert.principalExceedsRemaining"));
        }
        const startDate = sourceLot.fundConfirmDate ?? sourceLot.date;
        const cappedEndDate = sourceLot.fundArrivalDate && date > sourceLot.fundArrivalDate
          ? sourceLot.fundArrivalDate
          : date;
        const annualRate = sourceLot.depositAnnualRate != null
          ? toNumber(sourceLot.depositAnnualRate)
          : sourceLot.DepositProduct?.annualRate != null
            ? toNumber(sourceLot.DepositProduct.annualRate)
            : depositAnnualRate ?? toNumber(txRecord.depositAnnualRate);
        effectiveDepositAnnualRate = annualRate > 0 ? annualRate : depositAnnualRate;
        const hasCalculationInputs = annualRate > 0 && !!startDate;
        const calculatedInterest = hasCalculationInputs
          ? calculateDepositAccruedInterest({
              principal: redemptionPrincipal,
              annualRatePercent: annualRate,
              startDate,
              endDate: cappedEndDate,
            })
          : 0;
        // 用户在取款弹窗里明确改过利息 / 到账金额时，以用户输入为准 —— 银行实际
        // 到账与公式估算不一致是常态，编辑保存必须能纠正；只有用户没动过的字段
        // 才按存单条款重算（2026-10-01 报的「编辑时添加利息，保存后数字丢失」）。
        const userEditedInterest = String(formData.get("depositInterestEdited") ?? "").trim() === "1";
        const userEditedArrival = String(formData.get("fundArrivalAmountEdited") ?? "").trim() === "1";
        const suppliedInterest = userEditedInterest && typeof depositInterest === "number" ? depositInterest : null;
        const suppliedArrival = userEditedArrival && typeof fundArrivalAmount === "number" ? fundArrivalAmount : null;
        let arrival: number;
        if (suppliedInterest != null) {
          // 利息为准，到账额 = 本金 + 利息（未同时手改到账额时）。
          arrival = suppliedArrival ?? Number((redemptionPrincipal + suppliedInterest).toFixed(2));
          effectiveDepositInterest = suppliedInterest;
        } else if (suppliedArrival != null) {
          // 到账额为准，利息 = 到账额 − 本金。
          arrival = suppliedArrival;
          effectiveDepositInterest = Number((suppliedArrival - redemptionPrincipal).toFixed(2));
        } else if (hasCalculationInputs) {
          arrival = Number((redemptionPrincipal + calculatedInterest).toFixed(2));
          effectiveDepositInterest = calculatedInterest;
        } else {
          arrival = fundArrivalAmount ?? Math.abs(Number(txRecord.fundArrivalAmount ?? txRecord.amount ?? 0));
          effectiveDepositInterest = Number((arrival - redemptionPrincipal).toFixed(2));
        }
        if (!(arrival > 0) || arrival + 0.0001 < redemptionPrincipal) {
          throw new Error(t("txForm.alert.invalidAmount"));
        }
        effectiveFundArrivalAmount = arrival;
      }

      // Build the TxRecord update data.
      const sourceValue = fundProductType === "deposit"
        ? "deposit"
        : isDividendReinvest
          ? "dividend"
          : (String(formData.get("source") ?? txRecord.source ?? "manual").trim() || "manual");
      const finalFundSubtype: FundSubtype = isDividendReinvest ? FundSubtype.buy : fundSubtypeValue;
      const isBuyFailedRefund =
        finalFundSubtype === FundSubtype.buy_failed &&
        sourceValue === "regular_invest_refund";
      const signedAmount = isDividendReinvest
        ? 0
        : (redeemLike || isBuyFailedRefund)
          ? (effectiveFundArrivalAmount ?? Math.max(0, amountAbs + (effectiveDepositInterest ?? 0) - (fundFee ?? 0)))
          : (isDividendCash ? amountAbs : -amountAbs);
      const isMetalProduct = fundProductType === "metal";
      const isWealthProduct = isWealthLikeProductType(fundProductType);
      // 基金手动买入的自动备注：资金侧「基金买入 代码 名称」，基金侧「资金来源 账户名」。
      // 上一条资金腿的账户名快照用来识别「资金来源 X」是不是系统当初自动写的 ——
      // 只有和它完全一致时才当作自动文案重算，用户改过的备注一律保留。
      const isFundProductForNote =
        !isMetalProduct &&
        !isWealthProduct &&
        fundProductType !== "deposit" &&
        (!fundProductType || fundProductType === "fund" || fundProductType === "money" || fundProductType === "money_fund");
      const previousCashAccountName = redeemLike || isDividendCash || isBuyFailedRefund
        ? txRecord.toAccountName
        : txRecord.accountName;
      const noteFundName = wealthProduct?.name || depositProduct?.name || effectiveFundDisplayName || fundName || null;
      // 历史数据：旧表单没填备注时把基金名称写进了 note，这里按「等于基金名称」识别为系统默认值，
      // 保存时重算成「基金买入 代码 名称」/「资金来源 账户」，让老行也能自愈。
      const customNote = memo
        && !isAutoInvestmentSourceNote(memo, previousCashAccountName)
        && !isLegacyFundNameNote(memo, noteFundName ?? txRecord.fundName)
        ? memo
        : "";
      const updateData: any = {
        date,
        fundCode: isMetalProduct || isWealthProduct ? null : fundCode,
        fundName: isMetalProduct ? null : (wealthProduct?.name || depositProduct?.name || effectiveFundDisplayName || (redeemLike ? inheritedDepositFundName : null) || null),
        wealthProductId: wealthProduct?.id ?? null,
        // 取回/转出保持继承来的产品关联（存单没有就留空），别把它改写成解析结果。
        depositProductId: fundProductType === "deposit" && redeemLike
          ? inheritedDepositProductId
          : depositProduct?.id ?? (fundProductType === "deposit" ? null : txRecord.depositProductId),
        fundProductType,
        metalTypeId: metalType?.id ?? null,
        metalTypeName: metalType?.name ?? null,
        metalUnitId: metalUnit?.id ?? null,
        metalUnitName: metalUnit ? (metalUnit.symbol ? `${metalUnit.name}(${metalUnit.symbol})` : metalUnit.name) : null,
        metalQuantity: isMetalProduct ? (metalQuantity != null ? roundFundUnits(metalQuantity, resolveQuantityDecimals("metal", fundUnitsDecimals)) : null) : null,
        metalUnitPrice: isMetalProduct ? metalUnitPrice : null,
        metalFee: isMetalProduct ? metalFee : null,
        fundSubtype: finalFundSubtype,
        source: sourceValue,
        fundUnits: isMetalProduct ? null : (hasFundUnits ? roundedFundUnits : txRecord.fundUnits),
        fundNav: isMetalProduct || fundProductType === "deposit" ? null : fundNav ?? null,
        depositAnnualRate: effectiveDepositAnnualRate ?? null,
        depositInterest: effectiveDepositInterest ?? null,
        depositSourceEntryId: effectiveDepositSourceEntryId,
        // Deposit maturity / payout options are only sent by the deposit form.
        // Other edit entry points (fund / metal / wealth modals) must leave the
        // stored values untouched instead of clearing them to null.
        ...(fundProductType === "deposit" && depositMaturityAction !== undefined
          ? { depositMaturityAction }
          : {}),
        ...(fundProductType === "deposit" && depositInterestPayout !== undefined
          ? { depositInterestPayoutFrequency: depositInterestPayout }
          : {}),
        ...(fundProductType === "deposit" && depositInterestCalcBasis !== undefined
          ? { depositInterestCalcBasis }
          : {}),
        fundFee: isMetalProduct ? null : fundFee ?? null,
        // Deposit buy records reuse fundConfirmDate as the interest segment
        // start (renewal / last payout date); the deposit form never sends it,
        // so preserve the stored value instead of clearing it on every edit.
        fundConfirmDate: isMetalProduct
          ? null
          : fundConfirmDate ?? (fundProductType === "deposit" && !redeemLike ? txRecord.fundConfirmDate : null),
        // 金属赎回同样保留到账日：资金账户侧明细用它当「生效日」（2026-10-17）。
        fundArrivalDate: fundArrivalDate ?? null,
        fundArrivalAmount: effectiveFundArrivalAmount ?? null,
        note: (isFundProductForNote
          ? customNote || buildFundCashFlowNote({
              subtype: finalFundSubtype,
              fundCode,
              fundName: noteFundName,
            })
          : memo) || null,
      };
      if (
        !isMetalProduct &&
        !isWealthProduct &&
        finalFundSubtype === FundSubtype.buy &&
        buyResultStatus === "refund" &&
        !fundUnitsExplicitlyCleared &&
        refundAmount &&
        refundAmount > 0
      ) {
        const recalculatedUnits = calculateConfirmedBuyUnits({
          grossAmount: amountAbs,
          refundAmount,
          fee: fundFee ?? toNumber(txRecord.fundFee),
          nav: fundNav ?? toNumber(txRecord.fundNav),
          roundUnits: (value) => roundFundUnits(value, fundUnitsDecimals),
        });
        if (recalculatedUnits != null) {
          updateData.fundUnits = recalculatedUnits;
        }
      }

        // Buy: cash account -> fund account; redeem/cash dividend/buy refund: fund account -> cash account.
        if (redeemLike || isDividendCash || isBuyFailedRefund) {
          updateData.accountId = finalFundAccountId;
          updateData.accountName = finalFundAccountName;
          updateData.toAccountId = finalCashAccountId || finalFundAccountId;
          updateData.toAccountName = finalCashAccountName || finalFundAccountName;
          updateData.amount = isDividendCash ? amountAbs : signedAmount;
          updateData.deletedAt = null;
        } else if (fundSubtypeValue === FundSubtype.dividend_reinvest) {
          updateData.accountId = finalFundAccountId;
          updateData.accountName = finalFundAccountName;
          updateData.toAccountId = finalFundAccountId;
          updateData.toAccountName = finalFundAccountName;
          updateData.amount = 0;
          updateData.deletedAt = null;
        } else {
          updateData.accountId = finalCashAccountId || finalFundAccountId;
          updateData.accountName = finalCashAccountName || finalFundAccountName;
          updateData.toAccountId = finalFundAccountId;
          updateData.toAccountName = finalFundAccountName;
          updateData.amount = signedAmount;
          updateData.deletedAt = null;
        }

      const isFundLikeIndependentEdit =
        !isMetalProduct &&
        !isWealthProduct &&
        fundProductType !== "deposit" &&
        !!fundCode &&
        (!fundProductType || fundProductType === "fund" || fundProductType === "money" || fundProductType === "money_fund");
      let independentFundTransaction: Awaited<ReturnType<typeof findFundTransactionForEntryId>> = null;
      if (isFundLikeIndependentEdit) {
        independentFundTransaction = await findFundTransactionForEntryId(tx, { id: entryId, householdId });
        if (!independentFundTransaction) throw new Error(t("sidebar.action.fundTransactionNotMigrated"));
        usedIndependentFundTransaction = true;
        const businessUnits = updateData.fundUnits;
        const businessNav = fundNav ?? independentFundTransaction.nav;
        const businessFee = isDividendReinvest ? null : fundFee ?? independentFundTransaction.fee;
        await tx.fundTransaction.update({
          where: { id: independentFundTransaction.id },
          data: {
            fundAccountId: finalFundAccountId,
            cashAccountId: isDividendReinvest ? null : finalCashAccountId || null,
            cashEntryId: isDividendReinvest ? null : undefined,
            fundCode,
            fundName: profileFundDisplayName ?? inputFundDisplayName ?? normalizeFundDisplayName(fundCode, independentFundTransaction.fundName) ?? fundCode,
            fundProductType: fundProductType === "money_fund" ? "money" : ((fundProductType || "fund") as any),
            fundSubtype: finalFundSubtype,
            source: sourceValue,
            applyDate: date,
            confirmDate: fundConfirmDate ?? null,
            arrivalDate: fundArrivalDate ?? null,
            grossAmount: isDividendReinvest ? 0 : amountAbs,
            refundAmount: buyResultStatus === "refund" ? refundAmount ?? 0 : 0,
            arrivalAmount: isDividendReinvest ? null : fundArrivalAmount ?? null,
            fee: businessFee,
            nav: businessNav,
            units: businessUnits,
            // 基金侧自动备注：买入写「资金来源 账户名」。
            note: customNote || (isFundBuyLikeSubtype(finalFundSubtype)
              && finalCashAccountId
              && finalCashAccountId !== finalFundAccountId
              ? buildInvestmentSourceNote(finalCashAccountName)
              : "") || null,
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
          fundProductType: fundProductType === "money_fund" ? "money" : (fundProductType || "fund"),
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
        if (independentFundTransaction.cashEntryId && finalCashAccountId && updateData.amount !== 0 && !isDividendReinvest) {
          const cashFlowDate = getCashFlowDate({
            direction: redeemLike || isDividendCash || isBuyFailedRefund ? "inflow" : "outflow",
            operationDate: date,
            settlementDate: isBuyFailedRefund ? fundArrivalDate ?? date : fundArrivalDate,
            fallbackDate: date,
          });
          const cashFlowKind =
            finalFundSubtype === FundSubtype.redeem || finalFundSubtype === FundSubtype.switch_out
              ? FundCashFlowKind.redeem_in
              : finalFundSubtype === FundSubtype.dividend_cash
                ? FundCashFlowKind.dividend_in
                : FundCashFlowKind.buy_out;
          await tx.fundTransactionCashFlow.upsert({
            where: { id: `cff_${independentFundTransaction.cashEntryId}` },
            create: {
              id: `cff_${independentFundTransaction.cashEntryId}`,
              fundTransactionId: independentFundTransaction.id,
              txRecordId: independentFundTransaction.cashEntryId,
              kind: cashFlowKind,
              amount: Math.abs(Number(updateData.amount)),
              flowDate: cashFlowDate,
              accountId: finalCashAccountId,
            },
            update: {
              kind: cashFlowKind,
              amount: Math.abs(Number(updateData.amount)),
              flowDate: cashFlowDate,
              accountId: finalCashAccountId,
            },
          });
          await upsertEntryBusinessCashFlowLink(tx, {
            householdId,
            cashEntryId: independentFundTransaction.cashEntryId,
            fundTransactionId: independentFundTransaction.id,
            businessType: "fund",
            cashFlowDirection: Number(updateData.amount) < 0 ? "outflow" : "inflow",
            source: sourceValue,
            note: "Linked cash flow to fund transaction",
            metadata: {
              splitRecord: true,
              independentBusinessTransaction: true,
            },
          });
        }
        Object.assign(updateData, {
          fundCode: null,
          fundName: null,
          fundProductType: null,
          fundSubtype: null,
          fundUnits: null,
          fundNav: null,
          fundFee: null,
          fundConfirmDate: null,
          fundArrivalDate: null,
          fundArrivalAmount: null,
        });
      }

      await tx.txRecord.update({
        where: { id: entryId },
        data: usedIndependentFundTransaction
          ? {
              ...updateData,
              categoryId: independentFundCategoryId,
              categoryName: independentFundCategoryName,
            }
          : updateData,
      });
      if (
        !isFundLikeIndependentEdit &&
        finalFundSubtype === FundSubtype.buy &&
        sourceValue !== "insurance" &&
        !isMetalProduct &&
        !isWealthProduct &&
        buyResultStatus === "refund" &&
        refundAmount &&
        refundAmount > 0 &&
        fundCode &&
        finalFundAccountId &&
        finalCashAccountId
      ) {
        const effectiveRefundDate = refundDate ?? fundArrivalDate ?? fundConfirmDate ?? date;
        const refundResult = await upsertFundBuyRefundRecord(tx, {
          householdId,
          linkedRefundEntryId,
          buyEntryId: entryId,
          buyDate: date,
          refundDate: effectiveRefundDate,
          refundAmount,
          fundAccountId: finalFundAccountId,
          fundAccountName: finalFundAccountName,
          cashAccountId: finalCashAccountId,
          cashAccountName: finalCashAccountName,
          currency: finalInvestmentAccountInfo?.currency ?? txRecord.currency ?? "CNY",
          fundCode,
          fundName: wealthProduct?.name || effectiveFundDisplayName,
          fundProductType,
          fundConfirmDate: fundConfirmDate ?? null,
          fundArrivalDate: effectiveRefundDate,
          regularInvestPlanId: txRecord.regularInvestPlanId ?? null,
          note: regularInvestRefundNote(
            fundCode,
            wealthProduct?.name || effectiveFundDisplayName || fundCode,
            refundAmount,
            date,
            finalInvestmentAccountInfo?.currency ?? txRecord.currency ?? "CNY",
            customNote,
          ),
        });
        if (refundResult) {
          balanceChangesToApply.set(refundResult.record.id, refundResult.created
            ? { entryId: refundResult.record.id }
            : { entryId: refundResult.record.id, previous: refundResult.previous });
        }
      } else if (finalFundSubtype === FundSubtype.buy && linkedRefundEntryId) {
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
      // 买入退款腿可能挂在独立基金交易上，也可能是历史 TxRecord 迁移来的行；
      // 两种都要能定位，否则「取消退回」在缺 fundCode 的编辑请求里会静默失败。
      const buyRefundFundTransactionId = independentFundTransaction?.id ?? existingFundTransactionForRecalc?.id ?? null;
      if (
        independentFundTransaction &&
        finalFundSubtype === FundSubtype.buy &&
        buyResultStatus === "refund" &&
        refundAmount &&
        refundAmount > 0 &&
        finalCashAccountId
      ) {
        const effectiveRefundDate = refundDate ?? fundArrivalDate ?? fundConfirmDate ?? date;
        const refundCashFlow = await upsertFundTransactionRefundCashFlow(tx, {
          householdId,
          fundTransactionId: independentFundTransaction.id,
          linkedRefundEntryId,
          refundDate: effectiveRefundDate,
          refundAmount,
          cashAccountId: finalCashAccountId,
          cashAccountName: finalCashAccountName,
          currency: finalInvestmentAccountInfo?.currency ?? txRecord.currency ?? "CNY",
          source: "regular_invest_refund",
          note: regularInvestRefundNote(
            fundCode,
            effectiveFundDisplayName ?? fundName,
            refundAmount,
            date,
            finalInvestmentAccountInfo?.currency ?? txRecord.currency ?? "CNY",
            customNote,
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
        buyRefundSpecified &&
        !(buyResultStatus === "refund" && refundAmount && refundAmount > 0)
      ) {
        // 退回金额被改成 0 / 清空（把「买入 X / 退回 X」改成不退回）：退款腿必须一起撤掉。
        // 独立基金交易的退款腿是一条 source=regular_invest_refund 的资金流水（fundSubtype 留空），
        // 只把 fund_transactions.refundAmount 归零会留下那条「买入退回」记录，
        // 买入行也会继续按它显示部分退回。
        const refundFlows = await tx.fundTransactionCashFlow.findMany({
          where: { fundTransactionId: buyRefundFundTransactionId, kind: FundCashFlowKind.refund_in },
          select: { txRecordId: true },
        });
        const refundCandidateIds = Array.from(new Set([
          ...refundFlows.map((flow) => flow.txRecordId),
          linkedRefundEntryId,
        ].filter((id): id is string => !!id)));
        if (refundCandidateIds.length > 0) {
          // 先无条件摘掉资金流水指针：即使退款行在上面的分支里已经被软删，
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
    }, { maxWait: 10_000, timeout: 20_000 });
    if (!usedIndependentFundTransaction) {
      await syncIndependentBusinessTransactionFromTxRecord(prisma, { businessEntryId: entryId }).catch((e) => {
        console.error("editInvestment sync independent business transaction:", e);
      });
    }
    const depositLotIdsToRefresh = new Set<string>();
    if (oldDepositBuyLotId && fundProductType === "deposit" && fundSubtypeValue === FundSubtype.buy) {
      depositLotIdsToRefresh.add(oldDepositBuyLotId);
    }
    if (oldDepositSourceEntryId) depositLotIdsToRefresh.add(oldDepositSourceEntryId);
    if (fundProductType === "deposit" && redeemLike && newDepositSourceEntryId) {
      depositLotIdsToRefresh.add(newDepositSourceEntryId);
    }
    if (depositLotIdsToRefresh.size > 0) {
      const planTasks = await import("@/lib/server/deposit-plan-tasks");
      await Promise.all([...depositLotIdsToRefresh].map((lotId) =>
        planTasks.ensureDepositPlansForLot({ householdId, lotId }).catch((e) => {
          console.error("editInvestment refresh deposit plans:", e);
        }),
      ));
    }
    await applyEntryChangesToAccountBalances(Array.from(balanceChangesToApply.values())).catch((e) => {
      console.error("editInvestment update account balances:", e);
    });
    if (depositLotIdsToRefresh.size > 0) {
      // 条款改完立刻按新条款补跑到期动作，不必等下一次页面自检。
      // 放在余额改动落地之后，避免计划生成的流水先占住旧余额。
      const planTasks = await import("@/lib/server/deposit-plan-tasks");
      await Promise.all([...depositLotIdsToRefresh].map((lotId) =>
        planTasks.runDueDepositPlansForLot({ householdId, lotId }).catch((e) => {
          console.error("editInvestment run due deposit plans:", e);
        }),
      ));
    }

    // Recalculate positions: if the fund account changed, recalculate both the old and new accounts.
    const finalInvestmentAccId = newToAccountId ?? oldInvestmentAccId;
    const recalcCodes = Array.from(new Set([oldFundCode, fundCode].filter((code): code is string => !!code)));

    const wasMetal = txRecord.fundProductType === "metal" || !!txRecord.metalTypeId;
    const isMetalProduct = fundProductType === "metal";
    if (wasMetal || isMetalProduct) {
      if (oldInvestmentAccId) await recalcPreciousMetalPositions(oldInvestmentAccId).catch((e) => { console.error("editInvestment recalc old metal positions:", e); });
      if (finalInvestmentAccId && finalInvestmentAccId !== oldInvestmentAccId) {
        await recalcPreciousMetalPositions(finalInvestmentAccId).catch((e) => { console.error("editInvestment recalc new metal positions:", e); });
      }
    }
    if (!isMetalProduct && !isWealthLikeProductType(fundProductType)) {
      if (oldInvestmentAccId && oldInvestmentAccId !== finalInvestmentAccId) {
        // Fund account changed: recalculate both the old and new accounts.
        await recalcFundPositions(oldInvestmentAccId, recalcCodes.length > 0 ? recalcCodes : undefined).catch((e) => { console.error("editInvestment recalc old fund positions:", e); });
        await recalcFundPositions(finalInvestmentAccId, recalcCodes.length > 0 ? recalcCodes : undefined).catch((e) => { console.error("editInvestment recalc new fund positions:", e); });
      } else if (finalInvestmentAccId) {
        // Fund account unchanged: recalculate only that account.
        await recalcFundPositions(finalInvestmentAccId, recalcCodes.length > 0 ? recalcCodes : undefined).catch((e) => { console.error("editInvestment recalc fund positions:", e); });
      }
    }

    // Update the T+N confirm/arrival days in the unified store.
    // 设置页保存过（manualOverride）的行这里只读，不会再被交易表单覆盖。
    if (fundProductType !== "metal" && !isWealthLikeProductType(fundProductType) && finalInvestmentAccId && fundCode) {
      await setFundDateRuleAuto(finalInvestmentAccId, fundCode, { days: confirmDays, arrivalDays }).catch(() => {});
    }

    // Update the fee-rate rule only when the user explicitly edited the rate.
    if (fundProductType !== "metal" && !isWealthLikeProductType(fundProductType) && finalInvestmentAccId && fundCode && feeRateWasEdited && feeRate !== undefined && feeRate !== null) {
      await setFundFeeRateByDate(finalInvestmentAccId, fundCode, feeRate, fundConfirmDate ?? date, redeemLike ? "redeem" : "buy").catch(() => {});
    }

    const accountIds = [...new Set([oldInvestmentAccId, finalInvestmentAccId, oldCashAccId, cashAccountId]
      .filter((id): id is string => Boolean(id)))];
    await invalidateCreditCardCycleCacheForAccountIds(accountIds).catch(error => console.error("Investment billing refresh failed", error));
    if (isFundShellProductType(formData)) revalidateAfterFundShellChange();
    else revalidateAfterInvestChange({ skipHomePath: fundProductType === "deposit" });
    return { ok: true as const, accountIds };
  } catch (e) {
    return { ok: false as const, error: e instanceof Error ? e.message : t("investForm.alert.saveFailed") };
  }
}
/**
 * Renew a held deposit lot (bank-style auto-renewal applied at maturity).
 * The old certificate is RETIRED and a NEW certificate is created — the same
 * lot is never mutated, so the closed term keeps its own history and only the
 * successor carries the new maturity.
 * - Interest accrues from the current segment start (the buy record's
 *   fundConfirmDate slot, else the deposit date) to the maturity date, using
 *   the shared segment rule (whole-month spans by N/12, otherwise days/365).
 * - Mode "renew_principal_interest": the old lot is redeemed for principal +
 *   interest and a new lot starts on the maturity date with that full amount as
 *   its principal. Both legs use the original funding account, so the external
 *   cash flow is zero and the deposit account grows by the compounded interest.
 * - Mode "renew_principal": the principal rolls into a new lot, and the term
 *   interest is paid out to the chosen cash account through the usual
 *   income + transfer pair.
 * The successor keeps the product, payout frequency, calc basis and rate
 * (unless overridden), and its maturity defaults to the original term rolled
 * forward from the current maturity. Plan rows follow along: the closed lot's
 * depm_/depi_ rows complete, the new lot gets its own.
 *
 * Two callers share this action:
 *   - the automatic maturity task, which passes entryId / renewMode /
 *     newMaturityDate only, and
 *   - the deposit create dialog opened from a certificate row's 续存 button,
 *     which passes the whole deposit-buy payload (date / amount / fundName /
 *     depositProductId / depositAnnualRate / fundArrivalDate /
 *     depositMaturityAction / depositInterestPayoutFrequency /
 *     depositInterestCalcBasis / cashAccountId / note). Each field falls back
 *     to the old lot's value when absent. `date` is the withdrawal date and the
 *     new certificate's start date; `amount` is its principal.
 */
export async function renewDeposit(
  formData: FormData,
): Promise<{ ok: true; newLotId: string | null; accountIds: string[] } | { ok: false; error: string }> {
  "use server";
  const t = await getServerT();
  const { householdId } = await getHouseholdScope();
  const entryId = String(formData.get("entryId") ?? "").trim();
  if (!entryId) return { ok: false as const, error: t("sidebar.action.missingParams") };
  let mode = String(formData.get("renewMode") ?? "renew_principal_interest").trim();
  if (mode !== "renew_principal_interest" && mode !== "renew_principal") {
    return { ok: false as const, error: t("deposit.renew.invalidMode") };
  }
  const newRateRaw = parseFloat(String(formData.get("newAnnualRate") ?? ""));
  // 创建窗口提交的是存款存入表单的标准字段名，这里同时接受两套（新的覆盖优先）。
  const buyRateRaw = parseFloat(String(formData.get("depositAnnualRate") ?? ""));
  const interestRaw = parseFloat(String(formData.get("interest") ?? ""));
  const newMaturityDate =
    dateFromYmd(String(formData.get("newMaturityDate") ?? "").trim()) ??
    dateFromYmd(String(formData.get("fundArrivalDate") ?? "").trim());
  // 取出日 = 新存单起存日；不传时取旧存单到期日。
  const redeemDateOverride = dateFromYmd(String(formData.get("date") ?? "").trim());
  const amountRaw = parseFloat(String(formData.get("amount") ?? ""));
  const fundNameOverride = String(formData.get("fundName") ?? "").trim();
  const productIdOverride = String(formData.get("depositProductId") ?? "").trim();
  const payoutFrequencyOverride = String(formData.get("depositInterestPayoutFrequency") ?? "").trim();
  const calcBasisOverride = String(formData.get("depositInterestCalcBasis") ?? "").trim();
  const maturityActionOverride = String(formData.get("depositMaturityAction") ?? "").trim();
  const noteOverride = String(formData.get("note") ?? "").trim();
  const cashAccountId = String(formData.get("cashAccountId") ?? "").trim();
  if (mode === "renew_principal" && !cashAccountId) {
    return { ok: false as const, error: t("deposit.renew.selectCashAccount") };
  }

  try {
    const buy = await prisma.txRecord.findFirst({
      where: {
        id: entryId,
        householdId,
        type: TransactionType.investment,
        fundProductType: "deposit",
        fundSubtype: FundSubtype.buy,
        deletedAt: null,
      },
    });
    if (!buy) return { ok: false as const, error: t("deposit.renew.notFound") };
    const lotBalance = await loadDepositLotBalance({ householdId, lotId: buy.id });
    if (!lotBalance || lotBalance.settled) return { ok: false as const, error: t("deposit.renew.lotClosed") };

    // Deposits that pay out interest periodically cannot roll interest into the
    // principal (it has already been paid out), so clamp to principal renewal.
    const payoutFrequency = buy.depositInterestPayoutFrequency;
    if (isPeriodicDepositInterestPayout(payoutFrequency) && mode === "renew_principal_interest") {
      mode = "renew_principal";
    }

    const principal = lotBalance.remainingPrincipal;
    const annualRate = toNumber(buy.depositAnnualRate);
    const effectiveNewRate = Number.isFinite(newRateRaw) && newRateRaw > 0
      ? newRateRaw
      : Number.isFinite(buyRateRaw) && buyRateRaw > 0
        ? buyRateRaw
        : (annualRate > 0 ? annualRate : null);
    if (!(principal > 0)) return { ok: false as const, error: t("deposit.renew.missingPrincipal") };
    if (effectiveNewRate == null || effectiveNewRate <= 0) return { ok: false as const, error: t("deposit.renew.missingRate") };
    const maturityDate = buy.fundArrivalDate;
    if (!maturityDate) return { ok: false as const, error: t("deposit.renew.missingMaturity") };
    const segmentStart = buy.fundConfirmDate ?? buy.date;
    // 整月跨度按 月数/12（6 个月 2000 元 1.3% → 13.00），其余按 天数/365。
    // 计息区间固定取旧存单自己那一段（上次付息日/起存日 → 到期日），不随取出日移动。
    const accruedInterest = interestRaw != null && Number.isFinite(interestRaw)
      ? Math.max(0, interestRaw)
      : depositSegmentInterest({
          principal,
          annualRatePercent: effectiveNewRate,
          startDate: segmentStart,
          endDate: maturityDate,
        });

    // 取出日 = 新存单起存日。默认取旧存单到期日（自动到期与旧续存弹窗都不传 date）。
    const redeemDate = redeemDateOverride ?? maturityDate;
    const originalTermDays = Math.max(1, Math.round((maturityDate.getTime() - buy.date.getTime()) / 86400000));
    let newMaturity = newMaturityDate;
    if (!newMaturity) {
      const rolled = new Date(maturityDate.getTime());
      newMaturity = new Date(Date.UTC(rolled.getUTCFullYear(), rolled.getUTCMonth(), rolled.getUTCDate()));
      newMaturity.setUTCDate(newMaturity.getUTCDate() + originalTermDays);
    }
    if (newMaturity.getTime() <= redeemDate.getTime()) {
      return { ok: false as const, error: t("deposit.renew.maturityMustMove") };
    }

    const depositAccount = await prisma.account.findUnique({
      where: { id: buy.toAccountId ?? "" },
      select: { id: true, name: true, currency: true },
    });
    if (!depositAccount) return { ok: false as const, error: t("sidebar.action.accountNotFound") };
    // 续存的「取出 / 再存入」都在存款账户内部结转：这两条腿的对手方取**存款账户自身**
    // （与 createTransaction 里「无现金账户 → 用投资账户自身」的约定一致）。
    // 现实中本息续存钱根本没离开定期存款，借记卡上不该出现「到期取出 / 续存存入」两条腿。
    // 只有本金续存的**利息**是真到账，才走用户选的资金账户。
    const payoutAccount = mode === "renew_principal"
      ? await prisma.account.findUnique({
          where: { id: cashAccountId },
          select: { id: true, name: true, currency: true },
        })
      : null;
    if (mode === "renew_principal" && !payoutAccount) {
      return { ok: false as const, error: t("sidebar.action.accountNotFound") };
    }

    const currency = buy.currency ?? depositAccount.currency ?? "CNY";
    const rolledAmount = round2(principal + accruedInterest);
    // 新存单本金：创建窗口显式传 amount 时以它为准；否则本息续存滚入本息，本金续存只滚本金。
    const newPrincipal = Number.isFinite(amountRaw) && amountRaw > 0
      ? round2(amountRaw)
      : (mode === "renew_principal_interest" ? rolledAmount : principal);
    // 新存单字段：创建窗口传什么就用什么，没传沿用旧存单。
    const newFundName = fundNameOverride || buy.fundName;
    const newProductId = productIdOverride || buy.depositProductId;
    const newPayoutFrequency = payoutFrequencyOverride || buy.depositInterestPayoutFrequency;
    const newCalcBasis = calcBasisOverride || buy.depositInterestCalcBasis;
    const newMaturityAction = maturityActionOverride === "redeem" ||
      maturityActionOverride === "renew_principal" ||
      maturityActionOverride === "renew_principal_interest"
      ? maturityActionOverride
      : mode;
    const entryOrigin = String(formData.get("entryOrigin") ?? "").trim() === ENTRY_ORIGIN_SCHEDULED_TASK
      ? ENTRY_ORIGIN_SCHEDULED_TASK
      : ENTRY_ORIGIN_MANUAL;

    let redeemEntryId: string | null = null;
    let newLotId: string | null = null;
    let interestEntryId: string | null = null;
    let transferEntryId: string | null = null;

    await prisma.$transaction(async (tx) => {
      // ① 旧存单到期取出：写一条 redeem 扣掉本金部分，旧存单随之结清（明细
      //    保留、不再挂到期提醒）。本息续存取出本息，本金续存只取本金。
      const redeemArrival = mode === "renew_principal_interest" ? newPrincipal : principal;
      const redeem = await tx.txRecord.create({
        data: {
          date: redeemDate,
          type: TransactionType.investment,
          accountId: depositAccount.id,
          accountName: depositAccount.name,
          toAccountId: depositAccount.id,
          toAccountName: depositAccount.name,
          amount: redeemArrival,
          currency,
          fundName: newFundName,
          fundCode: buy.fundCode,
          fundProductType: "deposit",
          fundSubtype: FundSubtype.redeem,
          source: "deposit",
          entryOrigin,
          depositAnnualRate: effectiveNewRate,
          ...(mode === "renew_principal_interest" && accruedInterest > 0
            ? { depositInterest: accruedInterest }
            : {}),
          depositSourceEntryId: buy.id,
          fundArrivalDate: redeemDate,
          fundArrivalAmount: redeemArrival,
          note: `${t("deposit.renew.redeemNote", { name: newFundName ?? "" })}`,
          householdId,
        },
      });
      redeemEntryId = redeem.id;

      // ② 新存单：取出日起息、滚入后的金额为本金，沿用产品/付息方式/计息基准，
      //    到期行为取本次实际生效的续存方式。
      const newLot = await tx.txRecord.create({
        data: {
          date: redeemDate,
          type: TransactionType.investment,
          accountId: depositAccount.id,
          accountName: depositAccount.name,
          toAccountId: depositAccount.id,
          toAccountName: depositAccount.name,
          amount: -newPrincipal,
          currency,
          fundName: newFundName,
          fundCode: buy.fundCode,
          fundProductType: "deposit",
          fundSubtype: FundSubtype.buy,
          source: "deposit",
          entryOrigin,
          depositProductId: newProductId,
          depositAnnualRate: effectiveNewRate,
          depositMaturityAction: newMaturityAction,
          depositInterestPayoutFrequency: newPayoutFrequency,
          depositInterestCalcBasis: newCalcBasis,
          fundArrivalDate: newMaturity,
          fundArrivalAmount: newPrincipal,
          note: noteOverride || `${t("deposit.renew.newLotNote", { name: newFundName ?? "" })}`,
          householdId,
        },
      });
      newLotId = newLot.id;

      // ③ 本金续存：利息照旧走「生息 + 取息」两条腿（与 payDepositInterest 同口径）。
      //    这是本次唯一真实的对外现金流，落到用户选的资金账户。
      if (mode === "renew_principal" && accruedInterest > 0 && payoutAccount) {
        const interestCategory = await resolveCategorySnapshot(tx, householdId, {
          categoryName: SYSTEM_DEPOSIT_INTEREST_CATEGORY,
          type: "income",
        });
        const interestEntry = await tx.txRecord.create({
          data: {
            date: redeemDate,
            postedAt: redeemDate,
            type: TransactionType.income,
            accountId: depositAccount.id,
            accountName: depositAccount.name,
            amount: accruedInterest,
            currency,
            categoryId: interestCategory?.id ?? null,
            categoryName: interestCategory?.name ?? SYSTEM_DEPOSIT_INTEREST_CATEGORY,
            source: "deposit",
            entryOrigin,
            depositSourceEntryId: buy.id,
            note: `${t("deposit.renew.payoutNote", { name: newFundName ?? "" })}`,
            ...{ householdId },
          },
        });
        interestEntryId = interestEntry.id;
        const transferEntry = await tx.txRecord.create({
          data: {
            date: redeemDate,
            type: TransactionType.transfer,
            accountId: depositAccount.id,
            accountName: depositAccount.name,
            toAccountId: payoutAccount.id,
            toAccountName: payoutAccount.name,
            amount: -accruedInterest,
            currency,
            source: "deposit",
            entryOrigin,
            depositSourceEntryId: buy.id,
            note: `${t("deposit.renew.payoutTransferNote", { name: newFundName ?? "" })}`,
            ...{ householdId },
          },
        });
        transferEntryId = transferEntry.id;
      }
    });

    // 业务行投影：存款明细 / 存单卡片读的是这两张表。
    for (const businessEntryId of [redeemEntryId, newLotId, interestEntryId, transferEntryId]) {
      if (!businessEntryId) continue;
      await syncIndependentBusinessTransactionFromTxRecord(prisma, { businessEntryId }).catch((e) => {
        console.error("renewDeposit sync business transaction:", e);
      });
    }

    // 计划行：旧存单结清后其 depm_/depi_ 置完成（不再提醒），新存单生成自己的计划。
    const { ensureDepositPlansForLot, runDueDepositPlansForLot } = await import("@/lib/server/deposit-plan-tasks");
    await ensureDepositPlansForLot({ householdId, lotId: buy.id }).catch((e) => {
      console.error("renewDeposit refresh closed lot plans:", e);
    });
    if (newLotId) {
      await ensureDepositPlansForLot({ householdId, lotId: newLotId }).catch((e) => {
        console.error("renewDeposit create successor lot plans:", e);
      });
      // 续存出的新存单若本身已到期/已到付息日，当场补跑，不等下一次页面自检。
      await runDueDepositPlansForLot({ householdId, lotId: newLotId }).catch((e) => {
        console.error("renewDeposit run due deposit plans:", e);
      });
    }

    // 余额：续存的取出/存入在存款账户内部抵消，存款账户净增本息（2000 → 2013）；
    // 本金续存另有「利息 → 资金账户」一条真实现金流。
    await recalcAndSaveAccountBalance(depositAccount.id).catch(() => {});
    if (payoutAccount && payoutAccount.id !== depositAccount.id) {
      await recalcAndSaveAccountBalance(payoutAccount.id).catch(() => {});
    }
    const accountIds = [...new Set([depositAccount.id, ...(payoutAccount ? [payoutAccount.id] : [])])];
    await invalidateCreditCardCycleCacheForAccountIds(accountIds).catch(error => console.error("Deposit billing refresh failed", error));
    revalidateAfterInvestChange({ skipHomePath: true });
    // newLotId 让自动到期任务能沿着续存链继续补跑后续期数。
    return { ok: true as const, newLotId, accountIds };
  } catch (e) {
    console.error("renewDeposit failed:", e);
    return { ok: false as const, error: e instanceof Error ? e.message : t("txForm.alert.saveFailed") };
  }
}

/**
 * Record one periodic interest payout for a deposit that pays interest during
 * the term (monthly / yearly payout frequency; bank-style monthly-interest
 * certificates). Accrued interest defaults to principal x annual rate x days
 * / 365 from the current interest segment start (the buy record's
 * fundConfirmDate slot: last payout date, renewal date, or the deposit date)
 * to the payout date, capped at the maturity date. The payout is recorded as
 * a deposit dividend_cash entry (cash flow only, principal untouched) and the
 * segment start moves to the payout date so later accruals never double count.
 */
export async function payDepositInterest(formData: FormData) {
  "use server";
  const t = await getServerT();
  const { householdId } = await getHouseholdScope();
  const entryId = String(formData.get("entryId") ?? "").trim();
  if (!entryId) return { ok: false as const, error: t("sidebar.action.missingParams") };
  const amountRaw = parseFloat(String(formData.get("amount") ?? ""));
  const amountOverride = Number.isFinite(amountRaw) && amountRaw >= 0 ? amountRaw : null;
  const payoutDate = dateFromYmd(String(formData.get("date") ?? "").trim()) ?? new Date();
  const cashAccountId = String(formData.get("cashAccountId") ?? "").trim();
  if (!cashAccountId) return { ok: false as const, error: t("deposit.payInterest.selectCashAccount") };

  try {
    const buy = await prisma.txRecord.findFirst({
      where: {
        id: entryId,
        householdId,
        type: TransactionType.investment,
        fundProductType: "deposit",
        fundSubtype: FundSubtype.buy,
        deletedAt: null,
      },
    });
    if (!buy) return { ok: false as const, error: t("deposit.renew.notFound") };
    const lotBalance = await loadDepositLotBalance({ householdId, lotId: buy.id });
    if (!lotBalance || lotBalance.settled) return { ok: false as const, error: t("deposit.renew.lotClosed") };
    // 旧版本产生的存单可能缺取息频率（到期取息口径）甚至缺利率：手工取息不能被
    // 这两个缺失字段挡死（2026-12-23 用户裁定：手工取回利息的操作必须保留）。
    // 利息段计算（起息日 → 付息日）不依赖频率；频率缺失只影响「按月均分」分支。
    const payoutFrequency = buy.depositInterestPayoutFrequency;

    const principal = lotBalance.remainingPrincipal;
    const annualRate = toNumber(buy.depositAnnualRate);
    if (!(principal > 0)) return { ok: false as const, error: t("deposit.renew.missingPrincipal") };
    // 利率缺失时允许用户手工填利息金额（amountOverride）；没填金额才拦。
    if (!(annualRate > 0) && amountOverride == null) {
      return { ok: false as const, error: t("deposit.payInterest.missingRateManual") };
    }
    const maturityDate = buy.fundArrivalDate;
    // 缺到期日的旧存单：不设付息日上限，允许手工记到任意日期。
    const effectivePayoutDate = maturityDate && payoutDate.getTime() > maturityDate.getTime()
      ? maturityDate
      : payoutDate;
    const segmentStart = buy.fundConfirmDate ?? buy.date;
    if (effectivePayoutDate.getTime() < segmentStart.getTime()) {
      return { ok: false as const, error: t("deposit.payInterest.dateBeforeSegment") };
    }
    const segmentDays = Math.max(0, Math.round((effectivePayoutDate.getTime() - segmentStart.getTime()) / 86400000));
    if (segmentDays <= 0) return { ok: false as const, error: t("deposit.payInterest.noAccrual") };
    // 按月均分（monthly 基准 + 月频率）：每满一个取息周期固定 本金×年利率÷12×期数；
    // 其余走统一分段计息（整月跨度按 月数/12，否则 天数/365）。
    const frequency = parseDepositInterestPayout(payoutFrequency);
    const accruedInterest = amountOverride != null
      ? amountOverride
      : buy.depositInterestCalcBasis === "monthly" && frequency.kind === "periodic" && frequency.unit === "month"
        ? Number(((principal * (annualRate / 100) * frequency.interval) / 12).toFixed(2))
        : depositSegmentInterest({
            principal,
            annualRatePercent: annualRate,
            startDate: segmentStart,
            endDate: effectivePayoutDate,
          });
    if (!(accruedInterest > 0)) return { ok: false as const, error: t("deposit.payInterest.noAccrual") };

    const depositAccount = await prisma.account.findUnique({
      where: { id: buy.toAccountId ?? "" },
      select: { id: true, name: true, currency: true },
    });
    if (!depositAccount) return { ok: false as const, error: t("sidebar.action.accountNotFound") };
    const cashAccount = await prisma.account.findUnique({
      where: { id: cashAccountId },
      select: { id: true, name: true, currency: true },
    });
    if (!cashAccount) return { ok: false as const, error: t("sidebar.action.accountNotFound") };
    const { ensureDepositPlansForLot } = await import("@/lib/server/deposit-plan-tasks");
    const { payoutPlanId } = await ensureDepositPlansForLot({ householdId, lotId: buy.id });

    // Two-record model (user's bookkeeping convention): the deposit account
    // produces the interest as income, then transfers it to the funding
    // source account. Net effect on the deposit balance is zero; the card
    // receives the cash; the income lands in 收支统计 under 存款利息.
    const interestCategory = await resolveCategorySnapshot(prisma, householdId, {
      categoryName: SYSTEM_DEPOSIT_INTEREST_CATEGORY,
      type: "income",
    });
    let interestEntryId: string | null = null;
    let transferEntryId: string | null = null;
    await prisma.$transaction(async (tx) => {
      const interestEntry = await tx.txRecord.create({
        data: {
          date: effectivePayoutDate,
          postedAt: effectivePayoutDate,
          type: TransactionType.income,
          accountId: depositAccount.id,
          accountName: depositAccount.name,
          amount: accruedInterest,
          currency: buy.currency ?? depositAccount.currency ?? "CNY",
          categoryId: interestCategory?.id ?? null,
          categoryName: interestCategory?.name ?? SYSTEM_DEPOSIT_INTEREST_CATEGORY,
          source: "deposit",
          entryOrigin: ENTRY_ORIGIN_MANUAL,
          depositSourceEntryId: buy.id,
          regularInvestPlanId: payoutPlanId ?? null,
          note: `${t("deposit.renew.payoutNote", { name: buy.fundName ?? "" })}`,
          ...{ householdId },
        },
      });
      interestEntryId = interestEntry.id;
      const transferEntry = await tx.txRecord.create({
        data: {
          date: effectivePayoutDate,
          type: TransactionType.transfer,
          accountId: depositAccount.id,
          accountName: depositAccount.name,
          toAccountId: cashAccount.id,
          toAccountName: cashAccount.name,
          amount: -accruedInterest,
          currency: buy.currency ?? depositAccount.currency ?? "CNY",
          source: "deposit",
          entryOrigin: ENTRY_ORIGIN_MANUAL,
          depositSourceEntryId: buy.id,
          regularInvestPlanId: payoutPlanId ?? null,
          note: `${t("deposit.renew.payoutTransferNote", { name: buy.fundName ?? "" })}`,
          ...{ householdId },
        },
      });
      transferEntryId = transferEntry.id;
      // Next interest segment starts on the payout date.
      await tx.txRecord.update({
        where: { id: buy.id },
        data: { fundConfirmDate: effectivePayoutDate },
      });
    });

    await syncIndependentBusinessTransactionFromTxRecord(prisma, { businessEntryId: buy.id }).catch((e) => {
      console.error("payDepositInterest sync buy business transaction:", e);
    });
    await applyEntryChangesToAccountBalances([
      { entryId: buy.id, previous: buy },
      ...(interestEntryId ? [{ entryId: interestEntryId }] : []),
      ...(transferEntryId ? [{ entryId: transferEntryId }] : []),
    ]).catch(() => {});
    revalidateAfterInvestChange({ skipHomePath: true });
    return { ok: true as const, accountIds: [depositAccount.id, cashAccount.id] };
  } catch (e) {
    console.error("payDepositInterest failed:", e);
    return { ok: false as const, error: e instanceof Error ? e.message : t("txForm.alert.saveFailed") };
  }
}

/**
 * Rebuild the full interest schedule for a periodic-payout deposit: every
 * payout date from the deposit start through today (plus dates proven by
 * soft-deleted interest records, so a mistaken bulk delete can be undone),
 * generating a 利息收入 + 转账 pair for each missing date. Existing (live)
 * interest entries are never duplicated; fundConfirmDate advances to the
 * last scheduled payout.
 */
export async function updateTransactionFromDialog(formData: FormData) {
  "use server";
  const t = await getServerT();

  // 合并还款没有单一 TxRecord（明细里的汇总行 id 是客户端伪造的 `repayGroup:<组 id>`），
  // 整组编辑单独走一条路径，不进下面的单条编辑流程。
  if (String(formData.get("type") ?? "").trim() === "combined_repay") {
    return updateCombinedRepayGroupFromDialog(formData);
  }

  const entryId = String(formData.get("entryId") ?? "").trim();
  if (!entryId) return { ok: false as const, error: t("sidebar.action.missingEntryId") };
  // 「对账」锁定守卫：已对账的记录不可修改（编辑窗只读），需先解除对账。
  if (await isEntryReconciled(entryId)) {
    return { ok: false as const, error: t("reconcile.lockedError") };
  }

  const type = String(formData.get("type") ?? "").trim();
  const entryKind = parseTransferEntryKind(formData.get("entryKind"));
  const dateStr = String(formData.get("date") ?? "").trim();
  const postedAtInput = parseOptionalDateTimeInput(formData.get("postedAt"));
  const amountRaw = parseMoneyInput(formData.get("amount") ?? null);
  const amountAbs = Math.abs(amountRaw);
  // 券 / 包抵扣：编辑窗金额格填的是**实付**，主交易按实付落库，券包单独一格。
  // 界面没带该字段时沿用原值，避免把原本拆过券包的交易在编辑后错误放大。
  const formVoucherRaw = formData.get("voucherAmount");
  const voucherAmount = formVoucherRaw != null
    ? parseVoucherAmount(formVoucherRaw)
    : 0;
  const note = String(formData.get("note") ?? "").trim();
  const toNote = String(formData.get("toNote") ?? "").trim();
  // 在「对方账户」里编辑转账时，备注只写第二备注（toNote），第一备注保持原值。
  const noteScope = String(formData.get("noteScope") ?? "").trim();
  const counterpartyInstitutionId = String(formData.get("counterpartyInstitutionId") ?? "").trim();
  const tagIdsRaw = String(formData.get("tagIds") ?? "[]");
  const tagIds: string[] = JSON.parse(tagIdsRaw).filter((id: string) => typeof id === "string" && id.length > 0);
  // 编辑普通支出时也可以补设消费分期（原来只有新建才带开关）。已分期的记录在
  // 前端只做只读回填、不会再提交 createInstallment，这里再做一次服务端去重兜底。
  const editCreateInstallment = formData.get("createInstallment") === "true";
  const editInstallmentAmount = parseMoneyInput(formData.get("installmentAmount"));
  const editInstallmentTotal = Number.parseInt(String(formData.get("installmentTotal") ?? "0"), 10);
  const editInstallmentRate = Number(String(formData.get("installmentRate") ?? "0"));
  const editInstallmentRateType = String(formData.get("installmentRateType") ?? "period_fee") as CreditCardInstallmentRateType;
  // 每期本金拆分；不提交 = 等额分摊。
  const editInstallmentPrincipalsRaw = formData.get("installmentPrincipals");

  const date = parseDateTimeInputToUtc(dateStr) ?? new Date();
  const postedAt = postedAtInput ?? date;
  const earlyEditFundSubtype =
    String(formData.get("fundSubtype") ?? formData.get("subtype") ?? "").trim() ||
    String(formData.get("subtype") ?? "").trim();
  const earlyEditFundUnitsRaw = Number.parseFloat(String(formData.get("fundUnits") ?? ""));
  const allowsZeroAmountInvestmentEdit =
    type === "investment" &&
    earlyEditFundSubtype === FundSubtype.dividend_reinvest &&
    Number.isFinite(earlyEditFundUnitsRaw) &&
    earlyEditFundUnitsRaw > 0;
  if (
    !amountAbs &&
    !allowsZeroAmountInvestmentEdit &&
    !allowsZeroAmountInvestEntry(formData, type, earlyEditFundSubtype) &&
    !allowsZeroPostedAmountFx(formData, type)
  ) {
    return { ok: false as const, error: t("txForm.alert.invalidAmount") };
  }

  try {
    const ctx = await getHouseholdScope();
    const undo = await prepareEntryUndo(prisma, ctx.householdId, [entryId]);
    const previousImpactEntry = await prisma.txRecord.findUnique({
      where: { id: entryId },
      select: {
        ...BALANCE_ENTRY_SELECT,
        ...CREDIT_BILL_IMPACT_SELECT,
        ...transactionEditImpactSelect(TRANSACTION_LINKED_ASSET_IMPACT_FIELDS),
      },
    });
    const previousBalanceEntry = previousImpactEntry;
    const billImpactBefore = previousImpactEntry;
    const undoEntryIndex = undo?.entryIds.indexOf(entryId) ?? -1;
    const originalTagIds = (undoEntryIndex >= 0
      ? undo?.snapshots[undoEntryIndex]?._entryTagIds as string[] | undefined
      : undefined) ?? [];
    const tagsChanged = classifyTransactionEditImpact(
      { tagIds: originalTagIds },
      { tagIds },
    ).presentation;
    let investRecalcAccountId: string | null = null;
    let investRecalcFundCode: string | null = null;
    const fixedAssetAccountId = String(formData.get("fixedAssetAccountId") ?? "").trim();
    const fixedAssetAssetId = String(formData.get("fixedAssetAssetId") ?? "").trim();
    let touchedFixedAsset = false;
    const fixedAssetAccountIdsToRecalc = new Set<string>();
    let independentFundCategoryId: string | null = null;
    let independentFundCategoryName: string | null = null;
    const touchedAccountIds = new Set<string>();
    // 多币种资金账户：编辑时同样按提交的入账币种解析目标子户（含懒升级）；改为本币后拒绝非默认币种。
    let editedCashAccount: Parameters<typeof readCashEditBalances>[1] = null;
    let resolvedEditExpenseAccountId = String(formData.get("accountId") ?? "").trim();
    let resolvedEditTransferFromAccountId = String(formData.get("fromAccountId") ?? "").trim();
    let resolvedEditTransferToAccountId = String(formData.get("toAccountId") ?? "").trim();
    let editTransferFundArrivalAmount: number | null = null;
    if (type === "transfer") {
      const editFromId = String(formData.get("fromAccountId") ?? "").trim();
      const editToId = resolvedEditTransferToAccountId;
      const editArrivalCurrencyField = formData.get("arrivalCurrency");
      const editArrivalCurrencyRaw = typeof editArrivalCurrencyField === "string" ? editArrivalCurrencyField.trim() : null;
      const editArrivalAmountRaw = parseMoneyInput(formData.get("fundArrivalAmount"));
      const editFromCurrencyField = formData.get("fromCurrency");
      const editFromCurrencyOverride = typeof editFromCurrencyField === "string" ? editFromCurrencyField.trim().toUpperCase() || null : null;
      const preFrom = editFromId
        ? await prisma.account.findUnique({ where: { id: editFromId }, select: { id: true, currency: true, kind: true, allowForeignCurrency: true, isAggregate: true, parentId: true } })
        : null;
      if (preFrom) {
        const arrival = await resolveTransferArrivalOrThrow({
          householdId: ctx.householdId,
          fromAccountId: editFromId,
          toAccountId: editToId,
          fromCurrency: preFrom.currency,
          fromAccountKind: preFrom.kind,
          fromAllowForeignCurrency: preFrom.allowForeignCurrency,
          fromIsAggregate: preFrom.isAggregate,
          fromParentId: preFrom.parentId,
          fromCurrencyOverride: editFromCurrencyOverride,
          paidAmountAbs: amountAbs,
          arrivalCurrency: editArrivalCurrencyRaw,
          fundArrivalAmount: editArrivalAmountRaw,
          t,
        });
        resolvedEditTransferFromAccountId = arrival.fromAccountId;
        resolvedEditTransferToAccountId = arrival.toAccountId;
        editTransferFundArrivalAmount = arrival.fundArrivalAmount;
      }
    } else if (type === "expense" || type === "income" || type === "advance") {
      const editAccountId = resolvedEditExpenseAccountId;
      const preAcc = editAccountId
        ? await prisma.account.findUnique({ where: { id: editAccountId }, select: { id: true, kind: true, currency: true } })
        : null;
      if (preAcc) {
        const formCurrencyRaw = formData.get("currency");
        const formCurrency = formCurrencyRaw != null ? String(formCurrencyRaw).trim().toUpperCase() : "";
        let desiredCurrency = formCurrency || normalizeCurrency(preAcc.currency);
        if (type === "income") {
          const editDepositLotId = String(formData.get("depositSourceEntryId") ?? "").trim();
          if (editDepositLotId) {
            const editLot = await prisma.txRecord.findUnique({ where: { id: editDepositLotId }, select: { currency: true } });
            if (editLot?.currency) desiredCurrency = normalizeCurrency(editLot.currency);
          }
        }
        const resolvedPosting = await resolveMultiCurrencyPostingAccountOrThrow({
          householdId: ctx.householdId,
          accountId: editAccountId,
          currency: desiredCurrency,
          t,
        });
        resolvedEditExpenseAccountId = resolvedPosting.id;
      }
    }
    await prisma.$transaction(async (tx) => {
      const entry = await tx.txRecord.findUnique({
        where: { id: entryId },

      });
      if (!entry) throw new Error(t("sidebar.action.recordNotFound"));
      if (entry.accountId) touchedAccountIds.add(entry.accountId);
      if (entry.toAccountId) touchedAccountIds.add(entry.toAccountId);

      if (tagsChanged) {
        await replaceEntryTags({ tx, entryId, householdId: entry.householdId, tagIds });
      }

      if (type === "transfer") {
        const formFromAccountId = String(formData.get("fromAccountId") ?? "").trim();
        const formToAccountId = String(formData.get("toAccountId") ?? "").trim();
        if (!formFromAccountId || !formToAccountId) throw new Error(t("sidebar.action.transferAccountsRequired"));
        if (formFromAccountId === formToAccountId) throw new Error(t("sidebar.action.transferAccountsSame"));
        const fromAccountId = resolvedEditTransferFromAccountId || formFromAccountId;
        const toAccountId = resolvedEditTransferToAccountId;

        const [fromAcc, toAcc] = await Promise.all([
          tx.account.findUnique({ where: { id: fromAccountId } }),
          tx.account.findUnique({ where: { id: toAccountId } }),
        ]);
        if (!fromAcc || !toAcc) throw new Error(t("sidebar.action.accountNotFound"));
        const formHasDepositLot = formData.has("depositSourceEntryId");
        const formDepositLotId = String(formData.get("depositSourceEntryId") ?? "").trim();
        const counterpartyInstitution = counterpartyInstitutionId
          ? await tx.institution.findUnique({ where: { id: counterpartyInstitutionId } })
          : null;
        touchedAccountIds.add(fromAcc.id);
        touchedAccountIds.add(toAcc.id);
        // Allow unchanged account pairs for scheduled deposit/bond interest
        // transfers. Editing amount/date/note is safe; changing the pair still
        // uses the normal validation rules.
        const transferAccountsUnchanged = entry.accountId === fromAccountId && entry.toAccountId === toAccountId;
        if (transferAccountsUnchanged && formHasDepositLot && formDepositLotId) {
          const linkedLot = await tx.txRecord.findFirst({
            where: {
              id: formDepositLotId,
              householdId: ctx.householdId,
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
        const fromIsLiability = isLoanOrSettlementAccountKind(fromAcc.kind);
        const toIsLiability = isLoanOrSettlementAccountKind(toAcc.kind);
        const liabilitySideCount = Number(fromIsLiability) + Number(toIsLiability);
        if (liabilitySideCount === 2) {
          throw new Error(t("sidebar.action.settlementTransferNotAllowed"));
        }
        if (entryKind === "liability" && liabilitySideCount !== 1) {
          throw new Error(t("sidebar.action.settlementTransferNotAllowed"));
        }

        const liabilityMode = inferTransferLiabilityMode({
          fromAccount: fromAcc,
          toAccount: toAcc,
          entryKind,
          source: entry.source,
          note: entry.note,
        });
        const canPreserveUnchangedSource =
          transferAccountsUnchanged &&
          !entryKind &&
          !liabilityMode &&
          !!entry.source &&
          entry.source !== "manual" &&
          !entry.source.startsWith("liability_");
        const specialCounterparty =
          liabilitySideCount === 1
            ? isSpecialCashTargetAccount(fromIsLiability ? toAcc : fromAcc)
            : isSpecialCashTargetAccount(fromAcc) || isSpecialCashTargetAccount(toAcc);
        // 与创建路径同口径（2026-12-23 honker 裁定）：存款作为转出方的普通转账放行
        // （利息转回银行卡），存款作转入仍拒绝。
        const depositOutflowAllowed =
          isDepositAccount(fromAcc) && !isDepositAccount(toAcc);
        if (specialCounterparty && !canPreserveUnchangedSource && !depositOutflowAllowed) {
          throw new Error(t("sidebar.action.specialTargetTransferNotAllowed"));
        }
        // 与创建路径同口径：存款转出的金额上限 = 本金余额 + 未转走利息。
        // 编辑时排除本行自身，否则原金额会被当成「已转走」重复扣减。
        if (depositOutflowAllowed) {
          const { loadDepositWithdrawableAmount } = await import("@/lib/server/deposit-lot-balance");
          const withdrawable = await loadDepositWithdrawableAmount({
            householdId: ctx.householdId,
            accountId: fromAcc.id,
            excludeEntryId: entry.id,
            client: tx,
          });
          if (amountAbs > withdrawable.total + 0.005) {
            throw new Error(
              t("sidebar.action.depositTransferExceedsWithdrawable", {
                total: withdrawable.total.toFixed(2),
                principal: withdrawable.principal.toFixed(2),
                interest: withdrawable.interest.toFixed(2),
              }),
            );
          }
        }

        const transferCurrency = resolveTransferEntryCurrency(fromAcc, toAcc);
        const entryHadLiabilitySemantics =
          String(entry.source ?? "").startsWith("liability_") ||
          (liabilitySideCount === 1 &&
            (entry.principalAmount != null ||
              Math.abs(toNumber(entry.interestAmount)) > 0.005 ||
              Math.abs(toNumber(entry.feeAmount)) > 0.005));
        if (
          !liabilityMode &&
          entryHadLiabilitySemantics &&
          (Math.abs(toNumber(entry.interestAmount)) > 0.005 ||
            Math.abs(toNumber(entry.feeAmount)) > 0.005 ||
            Math.abs(toNumber(entry.realizedProfit)) > 0.005)
        ) {
          throw new Error(t("sidebar.action.liabilityWithInterestNoTransfer"));
        }
        // 券包作用于普通转账及用户付款方向的往来（借出/还款/提前还款）；
        // 借入/收回应收款不拆实付。金额格是实付：转出账户扣实付，
        // 另一边按主交易 voucherAmount 体现「实付 + 券包」；source=voucher 收入腿归属流出账户。
        const editAppliedVoucher = !liabilityMode || voucherAppliesToLiabilityMode(liabilityMode) ? voucherAmount : 0;
        const signedTransferAmount = liabilityMode === "collect_in"
          ? amountAbs
          : -amountAbs;

        const transferStatementMonth = statementMonthForTransfer(date, fromAcc, toAcc);
        const transferCategory = liabilityMode
          ? await ensureSettlementTransferCategory(tx, ctx.householdId)
          : isCreditCardRepaymentTransfer({
              type: TransactionType.transfer,
              accountKind: fromAcc.kind,
              toAccountKind: toAcc.kind,
            })
            ? await resolveCreditCardRepaymentCategory(tx, ctx.householdId)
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
            voucherAmount: editAppliedVoucher > 0 ? round2(editAppliedVoucher) : null,
            counterpartyInstitutionId: counterpartyInstitution?.id ?? null,
            counterpartyInstitutionName: counterpartyInstitution?.name ?? null,
            // 默认一个备注两端口径一致；只有在对方账户里改备注时才落到 toNote，第一备注原样保留。
            note: noteScope === "toNote" ? (entry.note ?? null) : (note || null),
            toNote: noteScope === "toNote" ? (toNote || null) : ((toNote || note) || null),
            currency: transferCurrency,
            source: liabilityMode
              ? liabilitySourceForMode(liabilityMode)
              : canPreserveUnchangedSource
                ? entry.source
                : ORDINARY_TRANSFER_SOURCE,
            principalAmount: liabilityMode ? round2(amountAbs + editAppliedVoucher) : null,
            interestAmount: liabilityMode ? 0 : null,
            feeAmount: liabilityMode ? 0 : null,
            realizedProfit: null,
            fundArrivalAmount: editTransferFundArrivalAmount,
            depositSourceEntryId: transferAccountsUnchanged
              ? (formHasDepositLot ? (formDepositLotId || null) : entry.depositSourceEntryId)
              : null,
          },
        });
        // 券包收入腿跟随主交易更新：有券包则更新/重建到资金流出账户，清掉则软删。
        await reconcileVoucherIncomeEntry(tx, {
          householdId: ctx.householdId,
          sourceEntryId: entryId,
          accountId: fromAcc.id,
          accountName: fromAcc.name,
          voucherAmount: editAppliedVoucher,
          date,
          postedAt,
          currency: transferCurrency ?? normalizeCurrency(fromAcc.currency),
          statementMonth: transferStatementMonth,
          note: note ? `券包抵扣：${note}` : "券包抵扣",
        });
        return;
      }

      if (type === "investment") {
        // Edit mode: accountId=investment account (unified), cashAccountId=cash account.
        const accountIdFormData = String(formData.get("accountId") ?? "").trim();
        const cashAccountIdFormData = String(formData.get("cashAccountId") ?? "").trim();
        const fundCode = String(formData.get("fundCode") ?? "").trim();
        const productType = String(formData.get("productType") ?? "fund").trim();
        const subtype =
          String(formData.get("fundSubtype") ?? formData.get("subtype") ?? "").trim() ||
          String(formData.get("subtype") ?? "buy").trim() ||
          "buy";
        const redeemLike = subtype === "redeem" || subtype === "switch_out";
        const isDividendReinvest = subtype === FundSubtype.dividend_reinvest;
        const isInsuranceEntry = entry.source === "insurance" || !!entry.insuranceProductId;

        const investAcc = accountIdFormData ? await tx.account.findUnique({ where: { id: accountIdFormData } }) : null;
        if (!investAcc) throw new Error(t("sidebar.action.selectInvestmentAccount"));
        touchedAccountIds.add(investAcc.id);

        // Cash account: prefer the form value; otherwise infer from the original record.
        let cashAccId: string | null = null;
        let cashAccName: string | null = null;
        if (cashAccountIdFormData) {
          const cashAcc = await tx.account.findUnique({ where: { id: cashAccountIdFormData } });
          if (cashAcc) { cashAccId = cashAcc.id; cashAccName = cashAcc.name; touchedAccountIds.add(cashAcc.id); }
        }
        // Fallback: infer the cash account from the original record.
        if (!cashAccId && !isDividendReinvest) {
          if (redeemLike) {
            // Redeem records: toAccountId is the cash account (receiver).
            if (entry.toAccountId) {
              const acc = await tx.account.findUnique({ where: { id: entry.toAccountId } });
              if (acc) { cashAccId = acc.id; cashAccName = acc.name; touchedAccountIds.add(acc.id); }
            }
          } else {
            // Buy records: accountId is the cash account (source).
            if (entry.accountId && entry.accountId !== investAcc.id) {
              const acc = await tx.account.findUnique({ where: { id: entry.accountId } });
              if (acc) { cashAccId = acc.id; cashAccName = acc.name; touchedAccountIds.add(acc.id); }
            }
          }
        }

        // Determine record direction: toAccountId = cash receiving side.
        let recordAccountId: string;
        let recordAccountName: string;
        let recordToAccountId: string;
        let recordToAccountName: string;
        let signedAmount: number;

        const fundArrivalAmount = parseFloat(String(formData.get("fundArrivalAmount") ?? ""));
        const fundFee = parseFloat(String(formData.get("fundFee") ?? ""));

        if (redeemLike) {
          recordAccountId = investAcc.id;
          recordAccountName = investAcc.name;
          recordToAccountId = cashAccId ?? investAcc.id;
          recordToAccountName = cashAccName ?? investAcc.name;
          signedAmount = Number.isFinite(fundArrivalAmount) && fundArrivalAmount > 0
            ? fundArrivalAmount
            : Math.max(0, amountAbs - (Number.isFinite(fundFee) && fundFee > 0 ? fundFee : 0));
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

        const isFundLikeIndependentEdit =
          !isInsuranceEntry &&
          !!fundCode &&
          (productType === "fund" || productType === "money" || productType === "money_fund");
        const independentFundTransaction = isFundLikeIndependentEdit
          ? await findFundTransactionForEntryId(tx, { id: entryId, householdId: ctx.householdId })
          : null;
        if (isFundLikeIndependentEdit && !independentFundTransaction) {
          throw new Error(t("sidebar.action.fundTransactionNotMigrated"));
        }
        const independentFundNameInput = String(formData.get("fundName") ?? "").trim() || null;
        const independentProfileFundName = isFundLikeIndependentEdit
          ? await resolveFundName(fundCode, { householdId: ctx.householdId })
          : null;
        const independentFundDisplayName = isFundLikeIndependentEdit
          ? independentProfileFundName
            ?? normalizeFundDisplayName(fundCode, independentFundNameInput)
            ?? normalizeFundDisplayName(fundCode, independentFundTransaction?.fundName)
            ?? fundCode
          : null;
        if (independentFundTransaction) {
          const arrivalAmount = Number.isFinite(fundArrivalAmount) && fundArrivalAmount > 0 ? fundArrivalAmount : null;
          const fee = isDividendReinvest ? null : Number.isFinite(fundFee) && fundFee > 0 ? fundFee : independentFundTransaction.fee;
          await tx.fundTransaction.update({
            where: { id: independentFundTransaction.id },
            data: {
              fundAccountId: investAcc.id,
              cashAccountId: isDividendReinvest ? null : cashAccId ?? null,
              cashEntryId: isDividendReinvest ? null : undefined,
              fundCode,
              fundName: independentFundDisplayName,
              fundProductType: productType === "money_fund" ? "money" : (productType as any),
              fundSubtype: isDividendReinvest ? FundSubtype.buy : (subtype as any),
              source: isDividendReinvest ? "dividend" : entry.source,
              applyDate: date,
              grossAmount: isDividendReinvest ? 0 : amountAbs,
              arrivalAmount: isDividendReinvest ? null : arrivalAmount,
              fee,
              note: note || null,
            },
          });
          if (isDividendReinvest) {
            await detachFundTransactionCashFlow(tx, {
              householdId: ctx.householdId,
              fundTransactionId: independentFundTransaction.id,
              cashEntryId: independentFundTransaction.cashEntryId,
              source: "dividend",
            });
          }
          independentFundCategoryName = getInvestmentCategoryName({
            fundProductType: productType === "money_fund" ? "money" : productType,
            fundSubtype: isDividendReinvest ? FundSubtype.buy : subtype,
            source: isDividendReinvest ? "dividend" : entry.source,
          });
          const independentFundCategory = independentFundCategoryName
            ? await resolveCategorySnapshot(tx, ctx.householdId, {
                categoryName: independentFundCategoryName,
                type: "investment",
              })
            : null;
          independentFundCategoryId = independentFundCategory?.id ?? null;
          independentFundCategoryName = independentFundCategory?.name ?? independentFundCategoryName;
          if (independentFundTransaction.cashEntryId && cashAccId && signedAmount !== 0 && !isDividendReinvest) {
            const cashFlowKind =
              subtype === "redeem" || subtype === "switch_out"
                ? FundCashFlowKind.redeem_in
                : subtype === "dividend_cash"
                  ? FundCashFlowKind.dividend_in
                  : FundCashFlowKind.buy_out;
            await tx.fundTransactionCashFlow.upsert({
              where: { id: `cff_${independentFundTransaction.cashEntryId}` },
              create: {
                id: `cff_${independentFundTransaction.cashEntryId}`,
                fundTransactionId: independentFundTransaction.id,
                txRecordId: independentFundTransaction.cashEntryId,
                kind: cashFlowKind,
                amount: Math.abs(signedAmount),
                flowDate: getCashFlowDate({
                  direction: redeemLike ? "inflow" : "outflow",
                  operationDate: date,
                  settlementDate: independentFundTransaction.arrivalDate,
                  fallbackDate: date,
                }),
                accountId: cashAccId,
              },
              update: {
                kind: cashFlowKind,
                amount: Math.abs(signedAmount),
                flowDate: getCashFlowDate({
                  direction: redeemLike ? "inflow" : "outflow",
                  operationDate: date,
                  settlementDate: independentFundTransaction.arrivalDate,
                  fallbackDate: date,
                }),
                accountId: cashAccId,
              },
            });
            await upsertEntryBusinessCashFlowLink(tx, {
              householdId: ctx.householdId,
              cashEntryId: independentFundTransaction.cashEntryId,
              fundTransactionId: independentFundTransaction.id,
              businessType: "fund",
              cashFlowDirection: signedAmount < 0 ? "outflow" : "inflow",
              source: entry.source,
              note: "Linked cash flow to fund transaction",
              metadata: {
                splitRecord: true,
                independentBusinessTransaction: true,
              },
            });
          }
        }

        // Update the TxRecord.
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
            insuranceAction: isInsuranceEntry ? (redeemLike ? "refund" : "premium") : entry.insuranceAction,
            insuranceProductName: isInsuranceEntry ? (entry.fundName ?? null) : entry.insuranceProductName,
            fundProductType: isFundLikeIndependentEdit || isInsuranceEntry ? null : (productType as any) || null,
            fundSubtype: isFundLikeIndependentEdit ? null : isDividendReinvest ? FundSubtype.buy : (subtype as any) || null,
            source: isDividendReinvest ? "dividend" : entry.source,
            date,
            type: TransactionType.investment,
            note: note || null,
          },
        });

        investRecalcAccountId = investAcc.id;
        investRecalcFundCode = fundCode || null;
        return;
      }

      if (type === "advance") {
        const accountId = resolvedEditExpenseAccountId;
        const categoryId = String(formData.get("categoryId") ?? "").trim();
        const liabilityObjectId = String(formData.get("counterpartyInstitutionId") ?? "").trim();
        const preferredAdvanceAccountId = String(formData.get("advanceAccountId") ?? "").trim();
        if (!accountId) throw new Error(t("investForm.selectCashAccount"));
        if (!liabilityObjectId) throw new Error(t("liabilityTx.placeholder.selectCounterparty"));
        const [acc, cat] = await Promise.all([
          tx.account.findUnique({ where: { id: accountId } }),
          categoryId ? tx.category.findUnique({ where: { id: categoryId } }) : Promise.resolve(null),
        ]);
        if (!acc) throw new Error(t("sidebar.action.accountNotFound"));
        if (!isAdvanceFundingAccount(acc)) throw new Error(t("sidebar.action.advanceNoIncomeExpense"));
        const resolvedAdvance = await resolveOrCreateAdvanceAccount(tx, {
          householdId: ctx.householdId,
          cashAccountId: acc.id,
          liabilityObjectId,
          preferredAccountId: preferredAdvanceAccountId,
        });
        // 金额格是实付：主交易记实付，收款侧按 voucherAmount 显示合计（实付 + 券包）；
        // 券包收入腿记到付款账户。
        const paidAmountRaw = amountRaw < 0 ? -amountAbs : amountAbs;
        const transfer = resolveAdvanceTransfer({ amount: paidAmountRaw, cashAccount: acc, advanceAccount: resolvedAdvance.account });
        const statementMonth = statementMonthForTransfer(date, transfer.fromAccount, transfer.toAccount);
        touchedAccountIds.add(acc.id);
        touchedAccountIds.add(resolvedAdvance.account.id);
        await tx.txRecord.update({
          where: { id: entryId },
          data: {
            amount: transfer.transferAmount,
            currency: acc.currency,
            voucherAmount: voucherAmount > 0 ? round2(voucherAmount) : null,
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
        await reconcileVoucherIncomeEntry(tx, {
          householdId: ctx.householdId,
          sourceEntryId: entryId,
          accountId: transfer.fromAccount.id,
          accountName: transfer.fromAccount.name,
          voucherAmount,
          date,
          postedAt,
          currency: normalizeCurrency(acc.currency),
          statementMonth,
          note: note ? `券包抵扣：${note}` : "券包抵扣",
        });
        return;
      }

      if (type !== "expense" && type !== "income") throw new Error(t("sidebar.action.invalidType"));
      const accountId = resolvedEditExpenseAccountId;
      const categoryId = String(formData.get("categoryId") ?? "").trim();
      const keepFundDetail = formData.get("keepFundDetail") === "true";
      const formHasDepositLot = formData.has("depositSourceEntryId");
      const formDepositLotId = String(formData.get("depositSourceEntryId") ?? "").trim();

      const [acc, cat, counterpartyInstitution] = await Promise.all([
        accountId ? tx.account.findUnique({ where: { id: accountId }, include: { Institution: true } }) : Promise.resolve(null),
        categoryId ? tx.category.findUnique({ where: { id: categoryId } }) : Promise.resolve(null),
        counterpartyInstitutionId
          ? tx.institution.findFirst({
              where: {
                id: counterpartyInstitutionId,
                householdId: ctx.householdId,
                type: { in: [...INCOME_EXPENSE_INSTITUTION_TYPES] },
              },
            })
          : Promise.resolve(null),
      ]);
      if (!acc) throw new Error(t("investForm.selectAccount"));
      if (counterpartyInstitutionId && !counterpartyInstitution) {
        throw new Error("收支对向方不能选择往来人员、往来组织或家庭成员");
      }
      touchedAccountIds.add(acc.id);
      editedCashAccount = acc;
      if (type === "income" && formHasDepositLot && formDepositLotId
        && !(await depositLotBelongsToAccount({ householdId: ctx.householdId, accountId: acc.id, lotId: formDepositLotId }))) {
        throw new Error("DEPOSIT_LOT_NOT_FOUND");
      }
      if (type === "income" && formHasDepositLot && !formDepositLotId && isDepositAccount(acc)) {
        throw new Error("DEPOSIT_LOT_REQUIRED");
      }
      // 账户没变时放行：系统生成的存款利息收入等历史记录本来就落在定期存款账户上，
      // 用户编辑它们只是为了改金额/备注/分类/日期，不应该因为「原账户不是普通记账账户」而被拦住。
      // 账户改了才按创建/批量共用的 isIncomeExpensePostingAllowed 校验（存款白名单同样放行）。
      if (acc.id !== entry.accountId && !isIncomeExpensePostingAllowed(acc, cat?.name ?? null, type === "income" ? "income" : "expense")) {
        throw new Error(t("sidebar.action.investmentNoIncomeExpense"));
      }

      // Check whether this is a fund transaction (via toAccountId + fundProductType).
      const isFundTransaction = entry.toAccountId && entry.fundProductType;

      const statementMonth =
        (acc.kind === AccountKind.bank_credit || acc.kind === AccountKind.loan) && acc.billingDay
          ? toStatementMonth(creditBillEffectiveDate({ type, date, postedAt }) ?? date, acc.billingDay, acc.billingDayTxPeriod)
          : null;

      // 支出编辑：金额格是实付，主交易直接按实付落库（合计 = 实付 + 券包只用于展示）。
      // 消费分期同样按实付分期，分期本金上限也是实付。
      const editAppliedVoucher = type === "expense" ? voucherAmount : 0;
      const editPaidAbs = round2(amountAbs);
      // 编辑支出补设分期：沿用新建消费分期同样的守卫（仅信用卡 / 必须有账单月 /
      // 金额在 0~实付之间 / 费率类型合法），并按 sourceEntryId 唯一约束去重。
      const editWantsInstallment = type === "expense" && editCreateInstallment;
      if (editWantsInstallment) {
        if (acc.kind !== AccountKind.bank_credit) throw new Error(t("sidebar.action.installmentCreditCardOnly"));
        if (!statementMonth) throw new Error(t("sidebar.action.creditCardMissingBillingDay"));
        if (editInstallmentAmount <= 0 || editInstallmentAmount > editPaidAbs) {
          throw new Error(t("sidebar.action.installmentAmountInvalid"));
        }
        if (editInstallmentRateType !== "annual_interest" && editInstallmentRateType !== "period_fee") {
          throw new Error(t("sidebar.action.installmentRateTypeInvalid"));
        }
        const alreadyInstalled = entry.creditCardInstallmentPlanId
          || await tx.creditCardInstallmentPlan.findFirst({ where: { sourceEntryId: entryId }, select: { id: true } });
        if (alreadyInstalled) throw new Error(t("txForm.installmentAlreadySet"));
      }
      // 支出不再生成券包收入分录，存量分录在编辑时一律软删，
      // 避免主交易记实付后又多出一条券包收入。
      const editPaidAmount = amountRaw < 0 ? -editPaidAbs : editPaidAbs;
      if (type === "expense") {
        const existingVoucherEntry = await tx.txRecord.findFirst({
          where: { voucherSourceEntryId: entryId, source: "voucher", deletedAt: null },
          select: { id: true },
        });
        if (existingVoucherEntry) {
          await tx.txRecord.update({
            where: { id: existingVoucherEntry.id },
            data: { deletedAt: new Date() },
          });
        }
      }
      const expenseOrIncomeData: Record<string, unknown> = {
        amount: editPaidAmount,
        voucherAmount: editAppliedVoucher > 0 ? round2(editAppliedVoucher) : null,
        accountId: acc.id,
        accountName: acc.name,
        categoryId: cat ? cat.id : null,
        categoryName: cat?.name ?? null,
        counterpartyInstitutionId: counterpartyInstitution?.id ?? null,
        counterpartyInstitutionName: counterpartyInstitution?.name ?? null,
        statementMonth,
        ...(type === "income" && formHasDepositLot
          ? { depositSourceEntryId: formDepositLotId || null }
          : type === "expense" ? { depositSourceEntryId: null } : {}),
        toAccountId: null,
        toAccountName: null,
        // 钱包货基收益行（source=money_fund_income）的基金代码/产品类型是「这笔收益
        // 来自哪只货基」的来源标记，编辑金额/日期/备注时不能顺手清掉（2026-11-20）。
        fundCode: entry.source === TRANSACTION_SOURCE_MONEY_INCOME ? entry.fundCode : null,
        fundProductType: entry.source === TRANSACTION_SOURCE_MONEY_INCOME ? entry.fundProductType : null,
            toNote: null,
            date,
            postedAt,
            type: type === "income" ? TransactionType.income : TransactionType.expense,
            note: note || null,
      };
      // The expense form always sends a currency field: a non-empty value sets
      // the transaction currency; an empty value resets it to the account currency.
      const formCurrencyRaw = formData.get("currency");
      if (type === "expense" && formCurrencyRaw != null) {
        const formCurrency = String(formCurrencyRaw).trim().toUpperCase();
        expenseOrIncomeData.currency = formCurrency || normalizeCurrency(acc.currency);
      }
      // Income currency: deposit interest follows the certificate currency; otherwise the
      // selected transaction currency wins, falling back to the posting account. Legacy
      // income rows stored no currency, so back-fill it on edit and follow the new account
      // when the account changes (user report 2026-10-18).
      if (type === "income") {
        const incomeLotCurrency = formHasDepositLot && formDepositLotId
          ? (await tx.txRecord.findUnique({ where: { id: formDepositLotId }, select: { currency: true } }))?.currency ?? null
          : null;
        const formIncomeCurrency = formCurrencyRaw != null ? String(formCurrencyRaw).trim().toUpperCase() : "";
        if (incomeLotCurrency) {
          expenseOrIncomeData.currency = normalizeCurrency(incomeLotCurrency);
        } else if (formIncomeCurrency && supportsMultiCurrencyHierarchy(acc.kind)) {
          expenseOrIncomeData.currency = formIncomeCurrency;
        } else if (!entry.currency || entry.accountId !== acc.id) {
          expenseOrIncomeData.currency = normalizeCurrency(acc.currency);
        }
      }
      // Settlement facts (originalCurrency/originalAmount) and the tx location.
      // The form sends empty values to clear them on edit.
      if (type === "expense") {
        const formOriginalCurrency = String(formData.get("originalCurrency") ?? "").trim().toUpperCase() || null;
        const formOriginalAmountRaw = Number(formData.get("originalAmount"));
        const formOriginalAmount = Number.isFinite(formOriginalAmountRaw) && formOriginalAmountRaw !== 0 ? formOriginalAmountRaw : null;
        const effectiveCurrency = typeof expenseOrIncomeData.currency === "string"
          ? expenseOrIncomeData.currency
          : normalizeCurrency(acc.currency);
        expenseOrIncomeData.originalCurrency = formOriginalCurrency && formOriginalCurrency !== effectiveCurrency ? formOriginalCurrency : null;
        expenseOrIncomeData.originalAmount = formOriginalCurrency && formOriginalCurrency !== effectiveCurrency ? formOriginalAmount : null;
        const formLocationId = String(formData.get("locationId") ?? "").trim() || null;
        if (formLocationId && entry.householdId) {
          const locationCounterparty = await tx.counterparty.findFirst({
            where: { id: formLocationId, householdId: entry.householdId },
            select: { name: true, shortName: true },
          });
          expenseOrIncomeData.locationId = formLocationId;
          expenseOrIncomeData.locationName = locationCounterpartyDisplayName(locationCounterparty);
        } else if (!formLocationId) {
          expenseOrIncomeData.locationId = null;
          expenseOrIncomeData.locationName = null;
        }
      }
      if (isFundTransaction && !keepFundDetail) {
        expenseOrIncomeData.fundSubtype = null;
        expenseOrIncomeData.fundUnits = null;
        expenseOrIncomeData.fundNav = null;
        expenseOrIncomeData.fundFee = null;
        expenseOrIncomeData.fundConfirmDate = null;
        expenseOrIncomeData.fundArrivalDate = null;
        expenseOrIncomeData.fundArrivalAmount = null;
      }

      await tx.txRecord.update({
        where: { id: entryId },
        data: expenseOrIncomeData,
      });

      if (editWantsInstallment) {
        const editPrincipalOverrides = resolveInstallmentPrincipals({
          raw: editInstallmentPrincipalsRaw,
          principal: editInstallmentAmount,
          totalRuns: editInstallmentTotal,
          t,
        });
        await createCreditCardInstallmentPlan(tx, {
          householdId: ctx.householdId,
          account: { id: acc.id, name: acc.name },
          sourceType: CreditCardInstallmentSourceType.transaction,
          sourceEntryId: entryId,
          // 原金额 = 实付（合并还款已扣券包），与主交易落库金额一致。
          originalAmount: editPaidAbs,
          principalOverrides: editPrincipalOverrides,
          principal: editInstallmentAmount,
          totalRuns: editInstallmentTotal,
          rateType: editInstallmentRateType,
          rate: editInstallmentRate,
          adjustmentDate: date,
          adjustmentStatementMonth: statementMonth!,
          billingDay: acc.billingDay ?? 1,
          firstPaymentDate: date,
          firstPaymentStatementMonth: statementMonth!,
          category: cat ? { id: cat.id, name: cat.name } : null,
          label: note || cat?.name || t("creditBill.creditCardExpense"),
          tagIds,
        });
      }

    });

    if (investRecalcAccountId) {
      await recalcFundPositions(
        investRecalcAccountId,
        investRecalcFundCode ? [investRecalcFundCode] : undefined,
      ).catch(() => {});
    }

    const updatedEntry = await prisma.txRecord.findUnique({ where: { id: entryId } });
    const editImpact = classifyTransactionEditImpact(
      previousImpactEntry ? { ...previousImpactEntry, tagIds: originalTagIds } : null,
      updatedEntry ? { ...updatedEntry, tagIds } : null,
    );
    const existingFixedAssetLink = type === "expense" && fixedAssetAccountId
      ? await prisma.propertyTransaction.findFirst({
          where: { householdId: ctx.householdId, cashEntryId: entryId, deletedAt: null },
          select: { accountId: true, propertyAssetId: true },
        })
      : null;
    const fixedAssetLinkChanged = Boolean(fixedAssetAccountId) && (
      !existingFixedAssetLink ||
      existingFixedAssetLink.accountId !== fixedAssetAccountId ||
      Boolean(fixedAssetAssetId && existingFixedAssetLink.propertyAssetId !== fixedAssetAssetId)
    );
    if (updatedEntry) {
      if (type === "expense" && fixedAssetAccountId && (fixedAssetLinkChanged || editImpact.linkedAsset)) {
        await linkExpenseToFixedAsset(prisma, {
          householdId: ctx.householdId,
          propertyAccountId: fixedAssetAccountId,
          propertyAssetId: fixedAssetAssetId || undefined,
          cashEntry: updatedEntry,
          propertyName: undefined,
        });
        touchedAccountIds.add(fixedAssetAccountId);
        fixedAssetAccountIdsToRecalc.add(fixedAssetAccountId);
        touchedFixedAsset = true;
      } else if (editImpact.linkedAsset) {
        const syncResult = await syncLinkedFixedAssetTransactionFromCashEntry(prisma, {
          householdId: ctx.householdId,
          cashEntry: updatedEntry,
        });
        if (syncResult.touched) {
          touchedFixedAsset = true;
          for (const accountId of syncResult.accountIds) {
            touchedAccountIds.add(accountId);
            fixedAssetAccountIdsToRecalc.add(accountId);
          }
        }
      }
    }
    const balanceEntryChanged = editImpact.balance;
    if (balanceEntryChanged || type === "investment" || touchedFixedAsset) {
      const transferCounterpartyOnlyBalanceChange = type === "transfer"
        && isTransferCounterpartyOnlyBalanceChange(previousBalanceEntry, updatedEntry);
      const balanceAccountIds = transferCounterpartyOnlyBalanceChange
        ? [previousBalanceEntry?.toAccountId, updatedEntry?.toAccountId]
        : undefined;
      await applyEntryChangesToAccountBalances(
        [{ entryId, previous: previousBalanceEntry }],
        balanceAccountIds ? { accountIds: balanceAccountIds } : undefined,
      ).catch(() => {});
    }
    await invalidateCreditCardCycleCacheForAccountIds(touchedAccountIds, {
      billImpact: { before: billImpactBefore, after: updatedEntry },
    }).catch(() => {});
    // 普通收支 / 转账 / 垫付的编辑保存：不 purge 当前所在的 "/"（revalidatePath("/")
    // 会让 action 响应带回整棵首页的 RSC payload，用户看到的就是「改一条记录 =
    // 全页面刷新」）。明细行由 DetailViewClient 按当前页重取，余额由
    // LiveAccountBalance / SidebarClient 打补丁刷新；tag 失效保证下次导航仍最新。
    // 投资 / 固定资产分支只跳过当前 "/" 的 purge：/invest 等路由照旧失效，
    // 首页明细与余额由 finance:changed 的局部刷新链路补齐。
    if (type === "investment" && isFundShellProductType(formData)) revalidateAfterFundShellChange();
    else if (type === "investment" || touchedFixedAsset) revalidateAfterInvestChange({ skipHomePath: true });
    else revalidateAfterTxChange({ skipHomePath: true });
    const [, balances] = await Promise.all([
      saveEntryUndo(prisma, ctx, undo, "edit", t("sidebar.undo.editEntry")),
      balanceEntryChanged && !touchedFixedAsset && touchedAccountIds.size === 1
        && previousBalanceEntry?.accountId === updatedEntry?.accountId
        ? readCashEditBalances(ctx, editedCashAccount) : undefined,
    ]);
    return { ok: true as const, balances };
  } catch (e) {
    const msg = e instanceof Error ? e.message : t("investForm.alert.saveFailed");
    return { ok: false as const, error: msg };
  }
}

/**
 * 合并还款（同一 `transferGroupId` 的一整组转账）的编辑保存。
 *
 * 明细里的合并还款汇总行没有自己的 TxRecord，因此不能走单条编辑：这里按提交的
 * 各资金来源行与组内现有腿按顺序一一对应——改账户 / 实付 / 券包、多出的行补建腿、
 * 少掉的行软删；券包合计同步到第一条腿与 `source=voucher` 的收入腿，最后按账户
 * 重算余额并让信用卡账单缓存失效。
 */
async function updateCombinedRepayGroupFromDialog(formData: FormData) {
  const t = await getServerT();
  const ctx = await getHouseholdScope();

  // 汇总行 id 形如 `repayGroup:<transferGroupId>`；优先用表单里的批次 id。
  const entryId = String(formData.get("entryId") ?? "").trim();
  let groupId = String(formData.get("repayGroupId") ?? "").trim();
  if (!groupId && entryId.startsWith("repayGroup:")) groupId = entryId.slice("repayGroup:".length);
  if (!groupId && entryId) {
    const probe = await prisma.txRecord.findUnique({
      where: { id: entryId },
      select: { transferGroupId: true },
    });
    groupId = String(probe?.transferGroupId ?? "");
  }
  if (!groupId) return { ok: false as const, error: t("sidebar.action.recordNotFound") };

  const targetAccountId = String(formData.get("toAccountId") ?? "").trim();
  if (!targetAccountId) return { ok: false as const, error: t("sidebar.action.combinedRepayTargetRequired") };
  const dateStr = String(formData.get("date") ?? "").trim();
  const date = parseDateTimeInputToUtc(dateStr) ?? new Date();
  const postedAt = parseOptionalDateTimeInput(formData.get("postedAt")) ?? date;
  const amountAbs = Math.abs(parseMoneyInput(formData.get("amount") ?? null));
  // 还款金额 = 各行实付 + 券包，资金账户只付实付部分（与新建同一口径）。
  const voucherAmount = parseVoucherAmount(formData.get("voucherAmount"), amountAbs);
  const paidAmountAbs = Math.max(0, round2(amountAbs - voucherAmount));
  const note = String(formData.get("note") ?? "").trim();
  const counterpartyInstitutionId = String(formData.get("counterpartyInstitutionId") ?? "").trim();
  let tagIds: string[] = [];
  try {
    const parsedTags = JSON.parse(String(formData.get("tagIds") ?? "[]"));
    if (Array.isArray(parsedTags)) {
      tagIds = parsedTags.filter((id): id is string => typeof id === "string" && id.length > 0);
    }
  } catch {
    tagIds = [];
  }

  let repayRows: { accountId: string; amount: number }[] = [];
  try {
    const parsed = JSON.parse(String(formData.get("combinedRepayRows") ?? "[]"));
    if (Array.isArray(parsed)) {
      repayRows = parsed
        .map((row: { accountId?: unknown; amount?: unknown }) => ({
          accountId: String(row?.accountId ?? "").trim(),
          amount: round2(Math.abs(Number(row?.amount) || 0)),
        }))
        .filter((row) => row.accountId && row.amount > 0);
    }
  } catch {
    repayRows = [];
  }
  if (repayRows.length === 0) return { ok: false as const, error: t("sidebar.action.combinedRepayRowsRequired") };
  if (repayRows.length > 3) return { ok: false as const, error: t("sidebar.action.combinedRepayRowLimit") };
  if (new Set(repayRows.map((row) => row.accountId)).size !== repayRows.length) {
    return { ok: false as const, error: t("sidebar.action.combinedRepaySameAccount") };
  }
  if (repayRows.some((row) => row.accountId === targetAccountId)) {
    return { ok: false as const, error: t("sidebar.action.combinedRepaySameAccount") };
  }
  if (Math.abs(round2(repayRows.reduce((sum, row) => sum + row.amount, 0)) - paidAmountAbs) > 0.005) {
    return { ok: false as const, error: t("sidebar.action.combinedRepayAmountMismatch") };
  }

  // 组内现有腿按创建顺序对齐（明细汇总行展开也是这个顺序）。
  const legs = await prisma.txRecord.findMany({
    where: {
      householdId: ctx.householdId,
      transferGroupId: groupId,
      deletedAt: null,
      type: TransactionType.transfer,
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  if (legs.length === 0) return { ok: false as const, error: t("sidebar.action.recordNotFound") };
  for (const leg of legs) {
    if (await isEntryReconciled(leg.id)) return { ok: false as const, error: t("reconcile.lockedError") };
  }
  const legIds = legs.map((leg) => leg.id);
  const existingVoucherLegs = await prisma.txRecord.findMany({
    where: {
      householdId: ctx.householdId,
      source: "voucher",
      deletedAt: null,
      voucherSourceEntryId: { in: legIds },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const undo = await prepareEntryUndo(prisma, ctx.householdId, [...legIds, ...existingVoucherLegs.map((leg) => leg.id)]);
  // 组内现有腿按账户对回提交行：明细汇总行的展开顺序受当页排序影响，不能按下标硬对。
  const { legByRow, leftovers } = alignRepayRowsToExistingLegs(repayRows, legs);

  const changes: EntryBalanceChange[] = [];
  const touchedAccountIds = new Set<string>([targetAccountId]);
  let firstLegId = "";
  let firstLegOutflow: { id: string; name: string } | null = null;

  try {
    // 多币种信用卡：编辑合并还款时同样按每行资金账户币种解析目标子户。
    const combinedRepayTargetByRow = new Map<string, string>();
    const targetPreview = await prisma.account.findUnique({
      where: { id: targetAccountId },
      select: { id: true, kind: true },
    });
    if (targetPreview?.kind === AccountKind.bank_credit) {
      for (const row of repayRows) {
        const funding = await prisma.account.findUnique({
          where: { id: row.accountId },
          select: { id: true, currency: true },
        });
        if (!funding) continue;
        const resolvedTarget = await resolveMultiCurrencyPostingAccountOrThrow({
          householdId: ctx.householdId,
          accountId: targetAccountId,
          currency: normalizeCurrency(funding.currency),
          t,
        });
        combinedRepayTargetByRow.set(row.accountId, resolvedTarget.id);
      }
    }
    await prisma.$transaction(async (tx) => {
      const target = await tx.account.findUnique({ where: { id: targetAccountId }, include: { Institution: true } });
      if (!target) throw new Error(t("sidebar.action.accountNotFound"));
      const targetIsLiability = isLoanOrSettlementAccountKind(target.kind);
      if (target.kind !== AccountKind.bank_credit && !targetIsLiability) {
        throw new Error(t("sidebar.action.combinedRepayTargetNotLiability"));
      }
      if (targetIsLiability && String(target.liabilityDirection ?? "") === "receivable") {
        throw new Error(t("sidebar.action.combinedRepayTargetNotLiability"));
      }
      const counterpartyInstitution = counterpartyInstitutionId
        ? await tx.institution.findUnique({ where: { id: counterpartyInstitutionId } })
        : null;
      // 券包收入腿跟着第一笔主腿走（币种 / 账单月口径一致）。
      let voucherCurrency: string | null = null;
      let voucherStatementMonth: string | null = null;
      // 往来款本金 = 到达账户总额：券包按各行实付比例摊进本金，最后一行吃余数。
      let voucherAssigned = 0;

      for (const [rowIndex, row] of repayRows.entries()) {
        const fromAcc = await tx.account.findUnique({ where: { id: row.accountId }, include: { Institution: true } });
        if (!fromAcc) throw new Error(t("sidebar.action.accountNotFound"));
        const fromKind = String(fromAcc.kind ?? "");
        const fromIsCash = (fromKind === "cash" || fromKind === "bank_debit" || fromKind === "ewallet")
          && isIncomeExpensePostingAccount(fromAcc);
        if (!fromIsCash) throw new Error(t("sidebar.action.combinedRepayFundingNotCash"));
        if (isSpecialCashTargetAccount(fromAcc)) {
          throw new Error(t("sidebar.action.specialTargetTransferNotAllowed"));
        }
        const resolvedTargetId = combinedRepayTargetByRow.get(row.accountId);
        const rowTarget = resolvedTargetId
          ? (await tx.account.findUnique({ where: { id: resolvedTargetId }, include: { Institution: true } })) ?? target
          : target;
        if (resolvedTargetId) touchedAccountIds.add(resolvedTargetId);
        const liabilityMode = inferTransferLiabilityMode({
          fromAccount: fromAcc,
          toAccount: target,
          entryKind: null,
          source: null,
          note,
        });
        if (targetIsLiability && liabilityMode !== "repay_out") {
          throw new Error(t("sidebar.action.combinedRepayTargetNotLiability"));
        }
        touchedAccountIds.add(fromAcc.id);
        if (rowIndex === 0) firstLegOutflow = { id: fromAcc.id, name: fromAcc.name };

        const rowCurrency = resolveSameCurrencyTransfer(fromAcc, rowTarget);
        const transferStatementMonth = statementMonthForTransfer(date, fromAcc, rowTarget);
        const voucherShare = liabilityMode && paidAmountAbs > 0
          ? (rowIndex === repayRows.length - 1
              ? round2(voucherAmount - voucherAssigned)
              : round2(voucherAmount * (row.amount / paidAmountAbs)))
          : 0;
        voucherAssigned = round2(voucherAssigned + voucherShare);
        const transferSource = liabilityMode ? liabilitySourceForMode(liabilityMode) : ORDINARY_TRANSFER_SOURCE;
        const transferCategory = liabilityMode
          ? await ensureSettlementTransferCategory(tx, ctx.householdId)
          : isCreditCardRepaymentTransfer({
              type: TransactionType.transfer,
              accountKind: fromAcc.kind,
              toAccountKind: target.kind,
            })
            ? await resolveCreditCardRepaymentCategory(tx, ctx.householdId)
            : null;

        const recordData = {
          accountId: fromAcc.id,
          accountName: fromAcc.name,
          toAccountId: rowTarget.id,
          toAccountName: rowTarget.name,
          amount: -row.amount,
          type: TransactionType.transfer,
          date,
          postedAt,
          categoryId: transferCategory?.id ?? null,
          categoryName: transferCategory?.name ?? null,
          counterpartyInstitutionId: counterpartyInstitution?.id ?? null,
          counterpartyInstitutionName: counterpartyInstitution?.name ?? null,
          note: note || null,
          toNote: note || null,
          currency: rowCurrency,
          statementMonth: transferStatementMonth,
          source: transferSource,
          principalAmount: liabilityMode ? round2(row.amount + voucherShare) : null,
          interestAmount: liabilityMode ? 0 : null,
          feeAmount: liabilityMode ? 0 : null,
          voucherAmount: rowIndex === 0 && voucherAmount > 0 ? round2(voucherAmount) : null,
          transferGroupId: groupId,
        };

        const existing = legByRow[rowIndex] ?? null;
        if (existing) {
          if (existing.accountId) touchedAccountIds.add(existing.accountId);
          if (existing.toAccountId) touchedAccountIds.add(existing.toAccountId);
          await tx.txRecord.update({ where: { id: existing.id }, data: recordData });
          await replaceEntryTags({ tx, entryId: existing.id, householdId: ctx.householdId, tagIds });
          changes.push({ entryId: existing.id, previous: existing });
          if (!firstLegId) firstLegId = existing.id;
        } else {
          const created = await tx.txRecord.create({ data: { ...recordData, ...{ householdId: ctx.householdId } } });
          await attachEntryTags({ tx, entryId: created.id, householdId: ctx.householdId, tagIds });
          changes.push({ entryId: created.id });
          if (!firstLegId) firstLegId = created.id;
        }
      }

      // 资金来源行变少：多出来的旧腿软删（余额按 previous 反算回去）。
      for (const extra of leftovers) {
        if (extra.accountId) touchedAccountIds.add(extra.accountId);
        if (extra.toAccountId) touchedAccountIds.add(extra.toAccountId);
        await tx.txRecord.update({ where: { id: extra.id }, data: { deletedAt: new Date() } });
        changes.push({ entryId: extra.id, previous: extra });
      }

      // 券包收入腿：复用指向新首腿的那一条，其余软删；合计为 0 则一并软删。
      const reusableVoucherLeg = existingVoucherLegs.find((leg) => leg.voucherSourceEntryId === firstLegId) ?? null;
      for (const leg of existingVoucherLegs) {
        if (leg.id === reusableVoucherLeg?.id) continue;
        await tx.txRecord.update({ where: { id: leg.id }, data: { deletedAt: new Date() } });
        changes.push({ entryId: leg.id, previous: leg });
      }
      const voucherCategory = voucherAmount > 0
        ? await ensureDefaultCategory(tx, ctx.householdId, "income", SYSTEM_VOUCHER_CATEGORY, null, true)
        : null;
      // 券包收入腿记到第一笔主腿的资金流出账户（与 voucherSourceEntryId 指回的主腿一致）。
      const voucherData = {
        accountId: firstLegOutflow?.id ?? target.id,
        accountName: firstLegOutflow?.name ?? target.name,
        amount: round2(voucherAmount),
        type: TransactionType.income,
        date,
        postedAt,
        categoryId: voucherCategory?.id ?? null,
        categoryName: SYSTEM_VOUCHER_CATEGORY,
        currency: voucherCurrency ?? undefined,
        statementMonth: voucherStatementMonth,
        note: "券包抵扣",
        source: "voucher",
        voucherAmount: round2(voucherAmount),
        voucherSourceEntryId: firstLegId,
      };
      if (reusableVoucherLeg) {
        if (voucherAmount > 0) {
          await tx.txRecord.update({ where: { id: reusableVoucherLeg.id }, data: voucherData });
          changes.push({ entryId: reusableVoucherLeg.id, previous: reusableVoucherLeg });
        } else {
          await tx.txRecord.update({ where: { id: reusableVoucherLeg.id }, data: { deletedAt: new Date() } });
          changes.push({ entryId: reusableVoucherLeg.id, previous: reusableVoucherLeg });
        }
      } else if (voucherAmount > 0) {
        const createdVoucher = await tx.txRecord.create({ data: { ...voucherData, ...{ householdId: ctx.householdId } } });
        changes.push({ entryId: createdVoucher.id });
      }
    });

    if (changes.length > 0) {
      await applyEntryChangesToAccountBalances(changes).catch(() => {});
    }
    await invalidateCreditCardCycleCacheForAccountIds(touchedAccountIds).catch(() => {});
    revalidateAfterTxChange({ skipHomePath: true });
    await saveEntryUndo(prisma, ctx, undo, "edit", t("sidebar.undo.editEntry"));
    return { ok: true as const };
  } catch (e) {
    const msg = e instanceof Error ? e.message : t("investForm.alert.saveFailed");
    return { ok: false as const, error: msg };
  }
}
