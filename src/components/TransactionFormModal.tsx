"use client";

import { replaceCurrentRouteUrl } from "@/lib/client/route-url-sync";

import { ArrowLeftRight, ArrowRight, Minus, Plus, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { CalcInput } from "./CalcInput";
import { ClearableNoteField } from "./ClearableNoteField";
import { CurrencySmartSelect } from "./CurrencySmartSelect";
import { DateStepper } from "./DateStepper";
import { EntityCreateForm, NestedAddModal } from "./EntityCreateForm";
import { EntryAttachmentButton, uploadEntryAttachmentFiles } from "./EntryAttachmentPanel";
import { EntryConvertMenu, type ConvertSourceEntry } from "./BasicDetailSelection";
import { EntryModalShell } from "./EntryModalShell";
import type { FolderTabsCardItem } from "./FolderTabsCard";
import { GuideHotspot, firstVisibleGuideRect, type GuideRect } from "./GuideHotspot";
import { SmartSelect, SmartSelectOption } from "./SmartSelect";
import { UnifiedEntryLauncher } from "./UnifiedEntryLauncher";
import { useAccountSSFilter } from "./accountSSFilter";
import { isSettlementCounterpartyType } from "@/lib/account-kinds";
import { restrictAccountsByType } from "@/lib/client/account-dropdown-filter";
import { creditCardSelectionId, isCreditCardAggregateAccount, isCreditCardCurrencyChild, getCashTargetOperation, isAdvanceFundingAccount, isDepositAccount, isDepositPostingCategoryAllowed,  isFxAccount, isFxAccountKind, isIncomeExpenseOptionSourceAccount, isLoanOrSettlementAccountKind, isTransferOptionSourceAccount, supportsMultiCurrencyHierarchy } from "@/lib/account-kind-utils";
import { buildAccountDisplayOption, buildGroupedAccountOptions, counterpartyQualifiedAccountName, accountOptionFromParts, accountDropdownFields } from "@/lib/account-display";
import { institutionFullName } from "@/lib/institution-display";
import { recordRecentAccounts, sortByAccountUsage, useAccountUsage } from "@/lib/client/recentAccounts";
import { useResetEntryModalReconciledReadOnlyOnClose } from "@/lib/client/entryModalLock";
import { dispatchFinanceDataChanged, type FinanceDataChangedDetail } from "@/lib/client/refresh";
import { runDetailMutation } from "@/lib/client/detail-mutation";
import { runBackgroundCommit, type BackgroundCommitStep } from "@/lib/client/background-commit";
import {
  classifyTransactionEditImpact,
  isPostingAccountOnlyBalanceChange,
  isTransferCounterpartyOnlyBalanceChange,
  transactionEditAccountScopeUnchanged,
  transactionEditTransferCounterpartyChanged,
} from "@/lib/transaction-edit-impact";
import { isEntryConversionRequest } from "@/lib/client/entry-conversion";
import type { EntryEditField } from "@/lib/entry-edit-refresh";
/** 必填字段红框（统一实现，见该模块注释）。 */
import { REQUIRED_FIELD_CLASS } from "@/lib/client/required-field";
import type { DepositLotOption } from "@/lib/server/deposit-lot-options";
import {
  fetchSettingsAccountData,
  fetchSettingsCategories,
  fetchSettingsTags,
  notifySettingsDataChanged,
  SETTINGS_DATA_CHANGED_EVENT,
  type SettingsCategory,
  type SettingsDataChangedDetail,
} from "@/lib/client/settingsCache";
import { useCloseOnNavigation } from "@/lib/client/useCloseOnNavigation";
import { fetchScopedAccountBalances } from "@/lib/client/account-balances-fetch";
import { showConfirmDialog, showToast } from "@/lib/client/confirm-dialog";
import { parseDateTimeInputToUtc as dateInputToUtcDate, todayDateBusinessYmd, todayDateLocalYmd } from "@/lib/date-utils";
import {
  FIXED_ASSET_EXPENSE_CATEGORY_NAME,
  isFixedAssetAccountLike,
  isFixedAssetExpenseCategoryPath,
} from "@/lib/fixed-asset";
import { useI18n } from "@/lib/i18n";
import {
  buildCreditCardInstallmentSchedule,
  summarizeCreditCardInstallments,
  type CreditCardInstallmentRateType,
} from "@/lib/credit/installment";
import { formatAmountDraft, formatMoney, formatLocalizedMoney } from "@/lib/format";
import { filterIncomeExpenseInstitutions, INCOME_EXPENSE_INSTITUTION_TYPES } from "@/lib/institution-rules";
import { buildCategoryParentOptions, buildCategoryTreeOptions } from "@/components/categorySmartSelect";
import {
  buildCategoryQuickPickGroups,
  invalidateCategoryUsage,
  recordRecentCategory,
  useCategoryUsage,
} from "@/lib/client/category-usage";
import { readAccountDisplaySettings } from "@/lib/client/account-display-settings";
import { getAccountDropdownGroupByPreference } from "@/lib/client/appPreferences";
import { normalizeOptionalCurrency } from "@/lib/currency";

type TxType = "expense" | "income" | "advance" | "transfer" | "combined_repay" | "fx" | "investment";
type FxDirection = "buy" | "sell";
type TransactionActionResult =
  | { ok: true; balances?: FinanceDataChangedDetail["balances"]; data?: { id?: string | null; cashEntryId?: string | null } | null }
  | { ok: false; error: string };
type LiabilityTransferMode = "borrow_in" | "repay_out" | "lend_out" | "collect_in";


type AccountOption = {
  id: string;
  /** 账户本名（与 TxRecord.accountName 同口径）；`label` 是下拉展示标签。 */
  name?: string;
  label: string;
  icon?: string;
  accountLast4?: string;
  listLabel?: string;
  searchAliases?: string[];
  subLabel?: string;
  kind?: string | null;
  investProductType?: string | null;
  liabilityDirection?: string | null;
  institutionId?: string | null;
  institutionType?: string | null;
  institutionName?: string | null;
  counterpartyId?: string | null;
  /** 往来款/贷款账户挂的往来对象显示名（page.tsx 组装时带入，下拉标签靠它补「张三·欠款」）。 */
  counterpartyName?: string | null;
  /** 悬浮补充信息（标准账户下拉口径：只补行内看不到的机构/所有人/币种）。 */
  title?: string;
  /** 账户所有人（AccountGroup 名），合并还款的对象悬浮要带出来。 */
  ownerName?: string | null;
  isSettlementAccount?: boolean | null;
  isConsumerLoan?: boolean | null;
  currency?: string | null;
  billingDay?: number | null;
  isHeader?: boolean;
  isGroup?: boolean;
  parentId?: string;
  /** 多币种层级里的父账户 id（注意与下拉分组头的 `parentId` 区分）。 */
  accountParentId?: string | null;
  /** 多币种父账户（聚合账户）标记：它自己不能记账。 */
  isAggregate?: boolean | null;
  /** 信用卡是否开启多币种（默认 true）：关闭后禁止非本币消费与转入。 */
  allowForeignCurrency?: boolean | null;
};

type CategoryOption = {
  id: string;
  label: string;
  parentId: string | null;
  type: string;
  sortOrder?: number;
  isSystem?: boolean;
};

type AiPrefillItem = {
  rawText?: string;
  /** `advance`（代付）来自明细页「转换交易」；文本解析不会产出它。 */
  type?: "expense" | "income" | "advance" | "transfer" | "fx" | "investment";
  date?: string;
  amount?: number;
  account?: string;
  fromAccount?: string;
  toAccount?: string;
  category?: string;
  remark?: string;
  counterparty?: string;
};

type OpenFromAiDetail = {
  requestId: string;
  item: AiPrefillItem;
  source?: "launcher";
  defaultAccountId?: string;
  defaultFromAccountId?: string;
  defaultToAccountId?: string;
  /** FX window direction: buy = base currency -> foreign (购入外汇), sell = foreign -> base currency (卖出外汇). */
  fxDirection?: FxDirection;
  /** Locks the entry type: only this type is kept and the expense/income/advance tab switcher is hidden (e.g. stock-to-cash transfer only allows transfer). */
  lockedType?: TxType;
  /** Stock-to-cash transfer mode: the target account is fixed to the securities cash account of the current stock institution, and the source account is chosen from cash accounts of the same owner. */
  stockTransferMode?: boolean;
  stockCashAccountId?: string;
  stockCashAccountName?: string;
  /** Opens an expense with a fixed-asset account already selected. */
  fixedAssetAccountId?: string;
  fixedAssetAssetId?: string;
  /** Requires the expense to stay linked to a fixed asset, even before an account is selected. */
  fixedAssetRequired?: boolean;
  lockFixedAsset?: boolean;
};

function normalizeYmd(value: string | undefined) {
  const s = (value ?? "").trim();
  if (!s) return "";
  const d = new Date(s.replace(/[年/.]/g, "-").replace(/[月]/g, "-").replace(/[日]/g, ""));
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function toDateInputValue(value: string | null | undefined) {
  const raw = (value ?? "").trim();
  if (!raw) return "";
  const pad2 = (part: string) => String(Number(part)).padStart(2, "0");
  const withTime = (date: string, hour: string, minute: string, second?: string) => (
    `${date} ${pad2(hour)}:${minute}:${second ?? "00"}`
  );
  const compact = raw.match(/^(\d{4})(\d{2})(\d{2})(?:[\sT]+(\d{1,2})[:：](\d{2})(?:[:：](\d{2}))?)?/);
  if (compact) {
    const date = `${compact[1]}-${compact[2]}-${compact[3]}`;
    return compact[4] != null ? withTime(date, compact[4], compact[5]!, compact[6]) : date;
  }
  const normalized = raw
    .replace(/[/.]/g, "-")
    .replace("年", "-")
    .replace("月", "-")
    .replace("日", "")
    .replace(" ", "T");
  const ymd = normalized.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (ymd) {
    const date = `${ymd[1]}-${pad2(ymd[2]!)}-${pad2(ymd[3]!)}`;
    const clock = normalized.match(/[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
    return clock ? withTime(date, clock[1]!, clock[2]!, clock[3]) : date;
  }
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return "";
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, "0"),
    String(d.getDate()).padStart(2, "0"),
  ].join("-");
}

function parseMoneyDraft(value: string) {
  const parsed = Number(String(value ?? "").replace(/,/g, "").trim());
  return Number.isFinite(parsed) ? parsed : 0;
}

function normalizeCurrencyLabel(value: string | null | undefined) {
  const text = String(value ?? "CNY").trim().toUpperCase();
  return text || "CNY";
}

function formatFxRate(value: number) {
  if (!Number.isFinite(value) || value <= 0) return "";
  return value.toFixed(8).replace(/0+$/, "").replace(/\.$/, "");
}

function formatFxQuoteAmount(value: number, locale: string) {
  if (!Number.isFinite(value) || value <= 0) return "";
  return formatLocalizedMoney(value, locale);
}

/** 券包是次要输入（默认不改写、不抢焦点），用弱化底色与实付金额区分。 */
const VOUCHER_INPUT_CLASS = "!bg-slate-50 !text-slate-600";

function isForeignCurrency(value: string | null | undefined, baseCurrency: string) {
  return normalizeCurrencyLabel(value) !== normalizeCurrencyLabel(baseCurrency);
}

function storedAmountToDialogAmount(type: TxType, value: number) {
  if (type === "transfer") return Math.abs(value);
  return type === "expense" ? -value : value;
}

function dialogAmountToStoredAmount(type: TxType, value: string) {
  const parsed = parseMoneyDraft(value);
  return type === "expense" ? -parsed : parsed;
}

// 金额格填的是**实付**（现金实际付出多少），券/包抵扣另计：
// 「合计金额」= 实付 + 券包 = 这笔交易的总金额（服务端主交易仍按实付落库）。
// 分期本金同样按实付算，不按合计。
function totalAmountWithVoucher(amount: string, voucherAmount: string) {
  return Math.abs(parseMoneyDraft(amount)) + Math.abs(parseMoneyDraft(voucherAmount));
}

/**
 * 合并还款的「数字」一共是：还款金额 1 个 + 每个资金账户金额若干个。
 * 其中任意（总数 − 1）个有值时，把剩下那个算出来：分项都齐了就补还款金额（= 分项合计），
 * 否则补唯一空着的分项（= 还款金额 − 其余分项）。只由用户的输入触发，
 * 清空格子时不回填，否则旧数字删不掉、没法重输。
 */
function fillCombinedRepayRemainder<T extends { accountId: string; amount: string }>(
  rows: T[],
  totalDraft: string,
): { rows: T[]; amount: string | null } | null {
  const activeIndexes = rows.flatMap((row, index) => (row.accountId ? [index] : []));
  if (activeIndexes.length === 0) return null;
  const total = totalDraft.trim() ? Math.abs(parseMoneyDraft(totalDraft)) : null;
  const values = activeIndexes.map((index) => {
    const draft = rows[index].amount;
    return draft.trim() ? Math.abs(parseMoneyDraft(draft)) : null;
  });
  const missing = (total == null ? 1 : 0) + values.filter((value) => value == null).length;
  if (missing !== 1) return null;
  const round2 = (value: number) => Math.round(value * 100) / 100;
  const sum = round2(values.reduce<number>((acc, value) => acc + (value ?? 0), 0));
  if (total == null) {
    if (!(sum > 0)) return null;
    return { rows, amount: formatAmountDraft(sum) };
  }
  const blankIndex = values.findIndex((value) => value == null);
  if (blankIndex < 0) return null;
  const next = round2(total - sum);
  if (!(next > 0)) return null;
  const targetIndex = activeIndexes[blankIndex];
  return {
    rows: rows.map((row, index) => (index === targetIndex ? { ...row, amount: formatAmountDraft(next) } : row)),
    amount: null,
  };
}

function compactIds(ids: Array<string | null | undefined>) {
  return Array.from(new Set(ids.map((id) => String(id ?? "").trim()).filter(Boolean)));
}

function inferLiabilityTransferMode(
  sourceAccount: AccountOption | SmartSelectOption | undefined,
  targetAccount: AccountOption | SmartSelectOption | undefined,
): LiabilityTransferMode | null {
  const source = sourceAccount as AccountOption | undefined;
  const target = targetAccount as AccountOption | undefined;
  const isLiabilityAccount = (account: AccountOption | undefined): account is AccountOption =>
    account?.kind === "loan" || account?.kind === "settlement" || account?.isSettlementAccount === true;
  const sourceIsLiability = isLiabilityAccount(source);
  const targetIsLiability = isLiabilityAccount(target);
  if (sourceIsLiability === targetIsLiability) return null;
  if (sourceIsLiability) {
    return source.liabilityDirection === "receivable" ? "collect_in" : "borrow_in";
  }
  if (targetIsLiability) {
    return target.liabilityDirection === "receivable" ? "lend_out" : "repay_out";
  }
  return null;
}

function isLoanDialogAccount(account: AccountOption | SmartSelectOption | undefined) {
  const option = account as AccountOption | undefined;
  return option?.kind === "loan" && option.isSettlementAccount !== true;
}

function liabilityDialogEventName(sourceAccount: AccountOption | SmartSelectOption | undefined, targetAccount: AccountOption | SmartSelectOption | undefined) {
  return isLoanDialogAccount(sourceAccount) || isLoanDialogAccount(targetAccount) ? "mmh:loan:create" : "mmh:settlement:create";
}

function findAccountIdByLabel(input: string | undefined, options: AccountOption[]) {
  const raw = (input ?? "").trim();
  if (!raw) return "";
  const exact = options.find((o) => o.label === raw);
  if (exact) return exact.id;
  const bySuffix = options.find((o) => o.label.endsWith(`·${raw}`));
  if (bySuffix) return bySuffix.id;
  const lower = raw.toLowerCase();
  const fuzzy = options.find((o) => o.label.toLowerCase().includes(lower) || lower.includes(o.label.toLowerCase()));
  return fuzzy?.id ?? "";
}

function makeRequestId(prefix: string) {
  return prefix + "-" + Date.now() + "-" + Math.random().toString(16).slice(2);
}

function findCategoryIdByLabel(input: string | undefined, options: CategoryOption[]) {
  const raw = (input ?? "").trim();
  if (!raw) return "";
  const exact = options.find((o) => o.label === raw);
  if (exact) return exact.id;
  const suffix = options.find((o) => o.label.endsWith(`.${raw}`) || o.label.endsWith(raw));
  if (suffix) return suffix.id;
  const lower = raw.toLowerCase();
  const fuzzy = options.find((o) => o.label.toLowerCase().includes(lower) || lower.includes(o.label.toLowerCase()));
  return fuzzy?.id ?? "";
}

function getCategoryLeafName(label: string) {
  return label.includes(".") ? label.split(".").pop() ?? label : label;
}

export function buildCategoryOptionsFromSettings(categories: SettingsCategory[], type: string): CategoryOption[] {
  const byId = new Map(categories.map((category) => [category.id, category]));
  const pathFor = (category: SettingsCategory) => {
    const names: string[] = [];
    const seen = new Set<string>();
    let cursor: SettingsCategory | undefined = category;
    while (cursor && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      names.unshift(cursor.name);
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
    }
    return names.join(".");
  };
  return categories
    .filter((category) => category.type === type)
    .map((category) => ({
      id: category.id,
      label: pathFor(category),
      parentId: category.parentId ?? null,
      type: category.type,
      sortOrder: category.sortOrder,
      isSystem: category.isSystem,
    }));
}

function prepareAccountOptions(accounts: SettingsAccountRecord[]) {
  const settings = readAccountDisplaySettings();
  const groupBy = getAccountDropdownGroupByPreference();
  const prepared = accounts.map(account => {
    const display = buildAccountDisplayOption({ ...account, kind: account.kind ?? "other" }, undefined, settings);
    const option: AccountOption = { id: account.id, ...accountDropdownFields(display), ...settingsAccountMetadata(account) };
    return { account, display, option };
  });
  const options = prepared.map(row => row.option);
  const byId = new Map(options.map(option => [option.id, option]));
  function grouped(filter: (account: SettingsAccountRecord) => boolean) {
    const displays = prepared.filter(row => filter(row.account)).map(row => row.display);
    return buildGroupedAccountOptions(displays, groupBy).map(option =>
      option.isHeader || option.isGroup ? option : { ...option, ...byId.get(option.id) },
    );
  }
  return { options, grouped };
}

export function settingsAccountOptions(accounts: SettingsAccountRecord[]) {
  return prepareAccountOptions(accounts).options;
}

function settingsAccountMetadata(account: SettingsAccountRecord) {
  return {
    kind: account.kind ?? null,
    investProductType: account.investProductType ?? null,
    liabilityDirection: account.liabilityDirection ?? null,
    isSettlementAccount: account.isSettlementAccount ?? null,
    institutionId: account.institutionId ?? null,
    counterpartyId: account.counterpartyId ?? null,
    institutionType: account.Institution?.type ?? null,
    // 合并还款按「往来对象」聚合时，机构名/往来对象名是唯一能把同一对象下多笔款项
    // 归到一组的依据；缺了它们会退化成按单账户分组、「被还款项目」永远不出现。
    institutionName: account.Institution?.shortName?.trim() || account.Institution?.name || null,
    counterpartyName: account.Counterparty?.shortName?.trim() || account.Counterparty?.name || null,
    ownerName: account.AccountGroup?.name?.trim() || null,
    currency: account.currency ?? null,
    billingDay: account.billingDay ?? null,
    isAggregate: account.isAggregate === true,
    accountParentId: account.parentId ?? null,
    allowForeignCurrency: account.allowForeignCurrency !== false,
  };
}

type TagOption = {
  id: string;
  name: string;
  color?: string | null;
  isActive?: boolean | null;
};

type EditTagOption = {
  id?: string;
  tagId?: string;
  name?: string | null;
  label?: string | null;
  color?: string | null;
  Tag?: { name?: string | null; color?: string | null } | null;
};

type NestedFieldData = Record<string, Array<{ id: string; name: string; type?: string }>>;
type SubmitMode = "close" | "repeat";

/** 「保存并再记一笔」立即切到下一笔时留下的上一笔草稿，后台写库失败时用来把这一笔填回表单。 */
type RepeatDraftSnapshot = {
  amount: string;
  voucherAmount: string;
  fxToAmount: string;
  fxRate: string;
  fxFeeAmount: string;
  localAmount: string;
  transferArrivalAmount: string;
  installmentAmount: string;
  installmentAmountEdited: boolean;
  combinedRepayRows: { accountId: string; amount: string; voucher: string }[];
  pendingAttachmentFiles: File[];
  requestId: string | null;
  conversionEntry: boolean;
  repayTotalManual: boolean;
};

type SettingsAccountRecord = {
  id: string;
  name: string;
  kind?: string | null;
  isActive?: boolean | null;
  isPlaceholder?: boolean | null;
  groupId?: string | null;
  institutionId?: string | null;
  counterpartyId?: string | null;
  numberMasked?: string | null;
  investProductType?: string | null;
  liabilityDirection?: string | null;
  isSettlementAccount?: boolean | null;
  currency?: string | null;
  billingDay?: number | null;
  isAggregate?: boolean | null;
  parentId?: string | null;
  allowForeignCurrency?: boolean | null;
  Institution?: { name: string | null; shortName?: string | null; type?: string | null } | null;
  Counterparty?: { name: string | null; shortName?: string | null } | null;
  AccountGroup?: { id: string; name: string | null } | null;
};

export function TransactionFormModal({
  accounts,
  transferAccounts,
  expenseCategories,
  incomeCategories,
  advanceCategories,
  defaultAccountId,
  lastRepayToAccountId,
  lastRepayFromAccountId,
  isCreditCardAccount,
  showInvestment,
  action,
  editAction,
  allTags,
  accountSSOptions,
  transferAccountSSOptions,
  fixedAssetAccounts,
  fixedAssetAccountSSOptions,
  nestedFieldData,
  initialAdvance,
  hideTrigger = false,
  baseCurrency,
  guideTips = false,
}: {
  accounts: AccountOption[];
  transferAccounts: AccountOption[];
  expenseCategories: CategoryOption[];
  incomeCategories: CategoryOption[];
  advanceCategories?: CategoryOption[];
  defaultAccountId?: string;
  lastRepayToAccountId?: string;
  lastRepayFromAccountId?: string;
  isCreditCardAccount?: boolean;
  showInvestment?: boolean;
  action: (formData: FormData) => Promise<TransactionActionResult>;
  editAction?: (formData: FormData) => Promise<TransactionActionResult>;
  allTags?: TagOption[];
  /** Hierarchical SmartSelect options for spending account dropdown (grouped by AccountGroup) */
  accountSSOptions?: SmartSelectOption[];
  /** Hierarchical SmartSelect options for transfer account dropdown (grouped by AccountGroup) */
  transferAccountSSOptions?: SmartSelectOption[];
  /** Property investment accounts usable as fixed asset targets from normal expense entries */
  fixedAssetAccounts?: AccountOption[];
  /** Hierarchical SmartSelect options for fixed asset account dropdown */
  fixedAssetAccountSSOptions?: SmartSelectOption[];
  /** Groups & institutions data for NestedAddModal compact account creation */
  nestedFieldData?: NestedFieldData;
  /** Open directly in advance mode, restricted to the supplied settlement accounts. */
  initialAdvance?: { counterpartyId: string; accountIds: string[] };
  hideTrigger?: boolean;
  /** 账簿本位币；换汇页签用它区分本币/外币。 */
  baseCurrency?: string;
  /** 向导第四步打开的记账弹窗：在资金账户和下拉里的 + 号上显示向导说明热点。 */
  guideTips?: boolean;
}) {
  const { t, language } = useI18n();
  const baseCurrencyCode = normalizeCurrencyLabel(baseCurrency);
  const quickEntryConsumedRef = useRef<string | null>(null);
  const [open, setOpen] = useState(Boolean(initialAdvance));
  // 已「对账」的记录：编辑窗照常打开，但整张表单禁用（可查看、不可改）。由 `EntryModalShell` 统一处理。
  useResetEntryModalReconciledReadOnlyOnClose(open);
  const [txType, setTxType] = useState<TxType>(initialAdvance ? "advance" : "expense");
  const [lockedType, setLockedType] = useState<TxType | null>(initialAdvance ? "advance" : null);
  const [stockTransferMode, setStockTransferMode] = useState(false);
  const [stockCashAccountId, setStockCashAccountId] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [requestId, setRequestId] = useState<string | null>(null);
  /** 本次新建来自「转换交易」：保存后要删原记录，因此不提供「保存并再记一笔」。 */
  const [conversionEntry, setConversionEntry] = useState(false);
  const [editEntryId, setEditEntryId] = useState<string | null>(null);
  const [editEntryOriginalType, setEditEntryOriginalType] = useState<TxType | null>(null);
  const [editEntryHasFundDetail, setEditEntryHasFundDetail] = useState(false);
  const [editOriginalTransferAccounts, setEditOriginalTransferAccounts] = useState<{ fromAccountId: string; toAccountId: string } | null>(null);
  // Original balance-affecting values captured when an edit dialog opens,
  // used to decide whether the save changes any balance (refresh scope).
  const editOriginalRef = useRef<{
    type: TxType;
    amountStored: number;
    date: string;
    postedAt?: string | null;
    currency?: string | null;
    originalCurrency?: string | null;
    locationId?: string | null;
    voucherAmount?: number | null;
    /** 转账到账侧：入账币种与跨币种入账金额（fundArrivalAmount）。 */
    arrivalCurrency?: string | null;
    fundArrivalAmount?: number | null;
    counterpartyInstitutionId?: string | null;
    categoryId?: string | null;
    note?: string | null;
    tagIds?: string[];
    advanceAccountId?: string | null;
    accountId?: string;
    fromAccountId?: string;
    toAccountId?: string;
  } | null>(null);
  // True while the advance settlement account came from the record being
  // edited (or was picked explicitly by the user). The auto-default effect
  // must not substitute the counterparty's first settlement account for it.
  const advanceAccountPinnedRef = useRef(false);
  // 「对方账户」视角编辑转账：备注框里看到的是第二备注，保存时也只写第二备注，
  // 第一备注保持原值（用户明确要求：默认一个备注，只有在这一侧编辑才分开存）。
  const editNoteScopeRef = useRef<"" | "toNote">("");
  const [fromAccountIdEdited, setFromAccountIdEdited] = useState(false);
  const [categoryList, setCategoryList] = useState(expenseCategories);
  const [editCategoryFallback, setEditCategoryFallback] = useState<CategoryOption | null>(null);
  const [categoryNestedOpen, setCategoryNestedOpen] = useState(false);
  const [accountNestedOpen, setAccountNestedOpen] = useState(false);
  const [counterpartyNestedOpen, setCounterpartyNestedOpen] = useState(false);
  /** 交易地点（常用商户）下拉里新增 —— 新增的往来对象类型固定为「常用商户」 */
  const [locationNestedOpen, setLocationNestedOpen] = useState(false);
  const [institutionNestedOpen, setInstitutionNestedOpen] = useState(false);
  const [accountCreateTarget, setAccountCreateTarget] = useState<"account" | "from" | "to" | "advance">("account");
  const [tagList, setTagList] = useState(allTags ?? []);
  const [accountList, setAccountList] = useState(accounts);
  // 本次窗口内新建的往来款账户：`accounts` props 要等下一次取数才包含它，先本地兜住，
  // 否则刚建好的往来款账户在「往来款账户」下拉里看不到，必须退出重进才能选。
  const [localAdvanceAccounts, setLocalAdvanceAccounts] = useState<AccountOption[]>([]);
  const [transferAccountList, setTransferAccountList] = useState(transferAccounts);
  const [localAccountSSOpts, setLocalAccountSSOpts] = useState(accountSSOptions);
  const [localTransferAccountSSOpts, setLocalTransferAccountSSOpts] = useState(transferAccountSSOptions);
  const [fixedAssetAccountList, setFixedAssetAccountList] = useState(fixedAssetAccounts ?? []);
  const [localFixedAssetAccountSSOpts, setLocalFixedAssetAccountSSOpts] = useState(fixedAssetAccountSSOptions);
  const [localNestedFieldData, setLocalNestedFieldData] = useState<NestedFieldData | undefined>(nestedFieldData);
  const formRef = useRef<HTMLFormElement>(null);
  const submitModeRef = useRef<SubmitMode>("close");

  function mergeSmartSelectOptions(base?: SmartSelectOption[], extra?: SmartSelectOption[]) {
    const merged = [...(base ?? [])];
    const seen = new Set(merged.map((opt) => opt.id));
    for (const opt of extra ?? []) {
      if (!seen.has(opt.id)) merged.push(opt);
    }
    return merged;
  }

  function normalizeEditTagOptions(tags: EditTagOption[] | undefined): TagOption[] {
    const normalized: TagOption[] = [];
    const seen = new Set<string>();
    for (const tag of tags ?? []) {
      const id = String(tag.id ?? tag.tagId ?? "").trim();
      if (!id || seen.has(id)) continue;
      const name = String(tag.name ?? tag.label ?? tag.Tag?.name ?? "").trim();
      if (!name) continue;
      normalized.push({ id, name, color: tag.color ?? tag.Tag?.color ?? null });
      seen.add(id);
    }
    return normalized;
  }

  function mergeTagOptions(base: TagOption[], extra: TagOption[]) {
    if (extra.length === 0) return base;
    const merged = [...base];
    const byId = new Map(merged.map((tag, index) => [tag.id, index]));
    for (const tag of extra) {
      const existingIndex = byId.get(tag.id);
      if (existingIndex == null) {
        byId.set(tag.id, merged.length);
        merged.push(tag);
        continue;
      }
      const existing = merged[existingIndex];
      if (!existing.name && tag.name) {
        merged[existingIndex] = { ...existing, name: tag.name, color: existing.color ?? tag.color ?? null };
      }
    }
    return merged;
  }

  function appendAccountOptionWithGroup(
    base: SmartSelectOption[] | undefined,
    option: SmartSelectOption,
    groupId?: string,
    groupName?: string,
  ) {
    const next = [...(base ?? [])];
    // 只有「按所有人」分组时，新建账户才有确定的表头。按分组标签 / 按机构时
    // 新账户还没有这个维度（分组标签是用户之后填的），直接排到列表尾部，
    // 否则会挂到一个列表里不存在的 parentId 上。
    const headerId = getAccountDropdownGroupByPreference() === "owner" && groupId ? `group:${groupId}` : "";
    if (headerId && groupName?.trim() && !next.some((item) => item.id === headerId)) {
      next.push({ id: headerId, label: groupName.trim(), isHeader: true });
    }
    if (!next.some((item) => item.id === option.id)) {
      next.push({
        ...option,
        parentId: headerId || undefined,
      });
    }
    return next;
  }

  async function openAccountCreate(target: "account" | "from" | "to" | "advance") {
    setAccountCreateTarget(target);
    setAccountNestedOpen(true);
    void (async () => {
      const data = await fetchSettingsAccountData({ force: true }).catch(() => null);
      if (!data) return;
      setLocalNestedFieldData({
            groupId: (data.groups ?? []).filter((group: { name: string }) => group.name !== "未指定").map((group: { id: string; name: string }) => ({ id: group.id, name: group.name })),
            institutionId: (data.institutions ?? []).map((institution: { id: string; name: string; shortName?: string | null; type?: string | null }) => ({
              id: institution.id,
              name: institutionFullName(institution),
              type: institution.type ?? "",
            })),
            counterpartyId: (data.counterparties ?? [])
              .filter((counterparty: { type?: string | null }) => isSettlementCounterpartyType(counterparty.type))
              .map((counterparty: { id: string; name: string; shortName?: string | null; type?: string | null }) => ({
                id: counterparty.id,
                name: counterparty.shortName?.trim() || counterparty.name,
                type: counterparty.type ?? "other",
              })),
            merchantId: (data.counterparties ?? [])
              .filter((counterparty: { type?: string | null }) => counterparty.type === "merchant")
              .map((counterparty: { id: string; name: string; shortName?: string | null }) => ({
                id: counterparty.id,
                name: counterparty.shortName?.trim() || counterparty.name,
              })),
          });
    })();
  }

  useEffect(() => {
    setLocalNestedFieldData(nestedFieldData);
  }, [nestedFieldData]);

  useEffect(() => {
    if (accountSSOptions) {
      setLocalAccountSSOpts((prev) => mergeSmartSelectOptions(accountSSOptions, prev));
    }
  }, [accountSSOptions]);

  useEffect(() => {
    if (transferAccountSSOptions) {
      setLocalTransferAccountSSOpts((prev) => mergeSmartSelectOptions(transferAccountSSOptions, prev));
    }
  }, [transferAccountSSOptions]);

  // Keep the flat account lists in step with fresh prop data (e.g. after an
  // account rename on another view) so labels and counterparty bindings never
  // go stale while the dialog stays mounted. Locally created accounts reappear
  // in the next accounts fetch, so nothing is lost by the full resync.
  useEffect(() => {
    setAccountList(accounts);
  }, [accounts]);

  useEffect(() => {
    setTransferAccountList(transferAccounts);
  }, [transferAccounts]);

  useEffect(() => {
    setFixedAssetAccountList(fixedAssetAccounts ?? []);
  }, [fixedAssetAccounts]);

  useEffect(() => {
    if (fixedAssetAccountSSOptions) {
      setLocalFixedAssetAccountSSOpts((prev) => mergeSmartSelectOptions(fixedAssetAccountSSOptions, prev));
    }
  }, [fixedAssetAccountSSOptions]);

  const currentCategoryType = useMemo(() =>
    txType === "income" ? "income" :
    txType === "advance" ? "advance" :
    txType === "investment" ? "investment" : "expense",
  [txType]);

  /** Build parent category options with hierarchical display.
   * In transaction entry, new categories are created under an existing category,
   * so every existing category, including top-level categories, can be selected
   * as the parent.
   */
  const categoryParentOptions = useMemo(
    () => buildCategoryParentOptions(categoryList, t, currentCategoryType),
    [categoryList, currentCategoryType, t],
  );

  useEffect(() => {
    const nextCategoryList = txType === "income" ? incomeCategories : txType === "advance" ? (advanceCategories ?? []) : expenseCategories;
    const fallback = editCategoryFallback && editCategoryFallback.type === currentCategoryType
      ? editCategoryFallback
      : null;
    setCategoryList(() => {
      if (!fallback || nextCategoryList.some((category) => category.id === fallback.id)) return nextCategoryList;
      return [...nextCategoryList, fallback];
    });
    setCategoryId((current) => current && (nextCategoryList.some((c) => c.id === current) || fallback?.id === current) ? current : "");
  }, [currentCategoryType, editCategoryFallback, txType, incomeCategories, advanceCategories, expenseCategories]);

  // 用浏览器本地日期，不能用 toISOString：北京时间 00:00–08:00 的 UTC 日期还是昨天，
  // 会让「点击记账」默认成昨天（并顺带把流水记到昨天）。每次渲染取当前日期，
  // 页面跨天常驻时再打开弹窗也不会沿用旧值。
  const today = todayDateLocalYmd();

  const [date, setDate] = useState(today);
  const [postedAt, setPostedAt] = useState(() => toDateInputValue(today));
  const [postedAtEdited, setPostedAtEdited] = useState(false);
  const [amount, setAmount] = useState("");
  // 后台写库期间用户可能已经填下一笔：失败回调靠这个 ref 判断表单是否还停在刚清空的下一笔。
  const amountValueRef = useRef(amount);
  amountValueRef.current = amount;
  // 券 / 包（红包、优惠券）抵扣金额：amount 填**实付**，券包另计，合计金额 = 实付 + 券包。
  const [voucherAmount, setVoucherAmount] = useState("");
  const [fxToAmount, setFxToAmount] = useState("");
  const [fxRate, setFxRate] = useState("");
  const [fxFeeAmount, setFxFeeAmount] = useState("");
  const [fxDirection, setFxDirection] = useState<FxDirection>("buy");
  const [fxFromCurrencyDraft, setFxFromCurrencyDraft] = useState(baseCurrencyCode);
  const [fxToCurrencyDraft, setFxToCurrencyDraft] = useState("USD");
  const [fetchingFxRate, setFetchingFxRate] = useState(false);
  // Foreign-expense posting model: store the bank-posted local amount as `amount`
  // and keep the original settlement currency/amount as provenance fields.
  const [localAmount, setLocalAmount] = useState("");
  const [fxPostingV2, setFxPostingV2] = useState(true);
  const [createInstallment, setCreateInstallment] = useState(false);
  // 编辑一笔已分期的原消费时，分期方案只读回填（不允许在这个窗里改/关）。
  const [installmentLocked, setInstallmentLocked] = useState(false);
  const [installmentAmount, setInstallmentAmount] = useState("");
  const [installmentAmountEdited, setInstallmentAmountEdited] = useState(false);
  // 分期金额跟随「实付金额」（金额格本身就是实付），用户手改过则不再覆盖。
  const syncInstallmentFromPayment = (nextAmount: string) => {
    if (installmentLocked || installmentAmountEdited) return;
    const paid = Math.abs(parseMoneyDraft(nextAmount));
    setInstallmentAmount(paid > 0 ? formatAmountDraft(paid) : "");
  };
  const [installmentTotal, setInstallmentTotal] = useState("12");
  const [installmentRateType, setInstallmentRateType] = useState<CreditCardInstallmentRateType>("period_fee");
  const [installmentRate, setInstallmentRate] = useState("0");
  // 每期本金草稿（用户逐期调整）：空数组 = 等额分摊；长度必须等于期数。
  // 只做展示与提交用，服务端仍按「合计 = 分期金额」二次校验。
  const [installmentPrincipalDrafts, setInstallmentPrincipalDrafts] = useState<string[]>([]);
  const [accountId, setAccountId] = useState(defaultAccountId ?? "");
  // 选中账户的存款判定：分类下拉的存款白名单过滤依赖它（须在 accountId 声明之后）。
  const selectedAccountOption = useMemo(
    () => accountList.find((option) => option.id === accountId),
    [accountList, accountId],
  );
  const selectedAccountIsDeposit = isDepositAccount(selectedAccountOption ?? null);
  const [depositLotId, setDepositLotId] = useState("");
  const [depositLotOptions, setDepositLotOptions] = useState<DepositLotOption[]>([]);
  const [depositLotsLoading, setDepositLotsLoading] = useState(false);

  /** Build hierarchical SmartSelect options for category dropdown.
   * All real categories are selectable. Categories with children are collapsible
   * groups, and their caret toggles expansion without taking away selection.
   * 存款账户落账时只显示白名单分类（利息收入/存款手续费等，2026-09-18）。
   */
  const categorySSOptions = useMemo(() => {
    const options = buildCategoryTreeOptions(categoryList, t);
    if ((txType !== "income" && txType !== "expense") || !selectedAccountIsDeposit) return options;
    const allowed = options.filter((option) => {
      if (option.isGroup) return true;
      return isDepositPostingCategoryAllowed(option.sourceName ?? option.label, txType);
    });
    // 组头保留当且仅当组内有命中白名单的子项；没有命中子项的组整组隐藏。
    const groupIdsWithChildren = new Set(allowed.filter((option) => !option.isGroup && option.parentId).map((option) => option.parentId as string));
    const filtered = allowed.filter((option) => {
      if (!option.isGroup) return true;
      return groupIdsWithChildren.has(option.id);
    });
    return filtered.length > 0 ? filtered : options;
  }, [categoryList, t, txType, selectedAccountIsDeposit]);
  /**
   * 分类下拉搜索框下方的快捷分类：第一排「最近使用」前 5 个、第二排「常用分类」
   * 次数最多的若干（已排除第一排，保证两排不重复）。都限定在当前可见分类内，
   * 所以切换支出/收入、或存款账户白名单过滤后不会出现选不到的分类。
   */
  const categoryUsage = useCategoryUsage(open);
  const categoryQuickPicks = useMemo(
    () => buildCategoryQuickPickGroups({
      usage: categoryUsage,
      availableIds: categorySSOptions.map((option) => option.id),
      labels: { recent: t("categoryQuickPick.recent"), frequent: t("categoryQuickPick.frequent") },
    }),
    [categorySSOptions, categoryUsage, t],
  );
  const [fromAccountId, setFromAccountId] = useState(isCreditCardAccount ? (lastRepayFromAccountId ?? defaultAccountId ?? "") : "");
  const [toAccountId, setToAccountId] = useState(isCreditCardAccount ? (defaultAccountId ?? "") : "");
  const selectedTransferDepositAccountIds = useMemo(
    () => [fromAccountId, toAccountId].filter((id) => {
      const option = transferAccountList.find((item) => item.id === id)
        ?? accountList.find((item) => item.id === id);
      return isDepositAccount(option ?? null);
    }),
    [accountList, fromAccountId, toAccountId, transferAccountList],
  );
  const shouldLoadDepositLotOptions = (txType === "income" && selectedAccountIsDeposit)
    || (txType === "transfer" && Boolean(editEntryId) && selectedTransferDepositAccountIds.length > 0);
  const showDepositLotSelect = (txType === "income" && selectedAccountIsDeposit)
    || (txType === "transfer" && Boolean(editEntryId) && Boolean(depositLotId) && selectedTransferDepositAccountIds.length > 0);
  const depositLotAccountIds = useMemo(
    () => txType === "income" ? (accountId ? [accountId] : []) : selectedTransferDepositAccountIds,
    [accountId, selectedTransferDepositAccountIds, txType],
  );
  const [categoryId, setCategoryId] = useState("");
  useEffect(() => {
    if (!open || !shouldLoadDepositLotOptions || depositLotAccountIds.length === 0) {
      setDepositLotOptions([]);
      setDepositLotsLoading(false);
      return;
    }
    let cancelled = false;
    setDepositLotsLoading(true);
    const params = new URLSearchParams({
      accountIds: depositLotAccountIds.join(","),
      includeClosed: editEntryId ? "1" : "0",
    });
    fetch(`/api/v1/deposit/lots?${params.toString()}`, { cache: "no-store" })
      .then((res) => res.json().catch(() => null))
      .then((data) => {
        if (!cancelled) setDepositLotOptions(data?.ok && Array.isArray(data.lots) ? data.lots : []);
      })
      .catch(() => {
        if (!cancelled) setDepositLotOptions([]);
      })
      .finally(() => {
        if (!cancelled) setDepositLotsLoading(false);
      });
    return () => { cancelled = true; };
  }, [depositLotAccountIds, editEntryId, open, shouldLoadDepositLotOptions]);

  useEffect(() => {
    if (!open || !showDepositLotSelect || depositLotsLoading || depositLotOptions.length === 0) return;
    setDepositLotId((current) => {
      if (depositLotOptions.some((option) => option.id === current)) return current;
      if (editEntryId) return current;
      return depositLotOptions.length === 1 ? depositLotOptions[0].id : "";
    });
  }, [depositLotOptions, depositLotsLoading, editEntryId, open, showDepositLotSelect]);
  const [fixedAssetLinked, setFixedAssetLinked] = useState(false);
  const [fixedAssetAccountId, setFixedAssetAccountId] = useState("");
  const [fixedAssetAssetId, setFixedAssetAssetId] = useState("");
  const [fixedAssetLinkLocked, setFixedAssetLinkLocked] = useState(false);
  const [fixedAssetAccountNestedOpen, setFixedAssetAccountNestedOpen] = useState(false);
  const [fixedAssetAccountAutoOpen, setFixedAssetAccountAutoOpen] = useState(false);
  const [txCurrency, setTxCurrency] = useState("");
  const [convertingPostedAmount, setConvertingPostedAmount] = useState(false);
  // 转账转入多币种信用卡：选定入账币种与入账金额（跨币种时落 fundArrivalAmount）。
  const [transferArrivalCurrency, setTransferArrivalCurrency] = useState("");
  // 转账「交易货币」：转出侧落账币种（转出账户是多币种且开启时可改，决定从哪个币种子户扣款）。
  const [transferTxCurrency, setTransferTxCurrency] = useState("");
  const [transferArrivalAmount, setTransferArrivalAmount] = useState("");
  const [convertingTransferArrival, setConvertingTransferArrival] = useState(false);
  const [counterpartyInstitutionId, setCounterpartyInstitutionId] = useState(initialAdvance?.counterpartyId ?? "");
  const [advanceAccountId, setAdvanceAccountId] = useState("");
  const [locationId, setLocationId] = useState("");
  const [note, setNote] = useState("");
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  /**
   * 「合并还款」：被还款账户按「往来对象」分组（同一对象下的多笔往来款/贷款是一个组），
   * 组内多于一笔时再用「被还款项目」选具体是哪一笔；信用卡没有项目，账户本身就是还款目标。
   */
  const [repayObjectKey, setRepayObjectKey] = useState("");
  const [repayAccountId, setRepayAccountId] = useState("");
  /** 正在编辑的合并还款批次（`transferGroupId`）；新建时为空。 */
  const [repayGroupId, setRepayGroupId] = useState("");
  const [combinedRepayRows, setCombinedRepayRows] = useState<{ accountId: string; amount: string; voucher: string }[]>([
    { accountId: "", amount: "", voucher: "" },
  ]);
  /** 被还款账户的当前余额（选中后据此显示「剩余应还」并自动填入还款金额）。 */
  const [repayBalanceById, setRepayBalanceById] = useState<Map<string, number>>(new Map());
  /**
   * 已经按余额自动填过还款金额的目标账户。同一目标不再重复填：
   * 否则用户把还款金额清空（想用资金账户金额倒算总额）时会被立刻写回。
   */
  const repayAutoFilledTargetRef = useRef("");
  /**
   * 还款金额是用户手填的：分行改动（实付 / 券包 / 增删行）不再回头改写它。
   * 只有用户把还款金额清空，才回到「按分项合计倒算金额」的自动模式。
   */
  const repayTotalManualRef = useRef(false);
  /** 标签下拉选项与「就地新建」回调：收支页签与转账页签共用一套，避免两处各写一份新建逻辑。
   *  停用标签只在「新建」时从下拉里消失；编辑旧记录仍要能显示并保留它（含停用标签）。 */
  const tagSelectOptions = useMemo(
    () =>
      (editEntryId ? tagList : tagList.filter((tag) => tag.isActive !== false)).map((tag) => ({
        id: tag.id,
        label: tag.name,
        color: tag.color,
      })),
    [editEntryId, tagList],
  );
  async function createTagInline(name: string, color: string): Promise<SmartSelectOption> {
    const res = await fetch("/api/v1/tags", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, color }),
    });
    const data = await res.json();
    if (!data.ok || !data.tag) throw new Error(data.error ?? t("txForm.createFailed"));
    return { id: data.tag.id, label: data.tag.name, color: data.tag.color };
  }
  function handleTagCreated(tag: SmartSelectOption) {
    setTagList((prev) => [...prev, { id: tag.id, name: tag.label, color: tag.color ?? null }]);
    setSelectedTagIds((prev) => (prev.includes(tag.id) ? prev : [...prev, tag.id]));
  }
  const [pendingAttachmentFiles, setPendingAttachmentFiles] = useState<File[]>([]);
  const amountInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let cancelled = false;
    async function refreshAccountData() {
      const data = await fetchSettingsAccountData({ force: true }).catch(() => null);
      if (cancelled || !data) return;
      const rawAccounts = (data.accounts as SettingsAccountRecord[])
        .filter((account) => account.isPlaceholder !== true && account.isActive !== false);
      const { options: allOptions, grouped } = prepareAccountOptions(rawAccounts);
      const allowedKinds = new Set(
        [...accounts, ...accountList]
          .map((account) => account.kind)
          .filter((kind): kind is string => Boolean(kind)),
      );
      // 存款账户也进收支落账候选（2026-09-18）：分类在选中存款账户时收窄白名单。
      const postingOptions = allOptions.filter((option) => isIncomeExpenseOptionSourceAccount(option));
      const nextAccountOptions = restrictAccountsByType(postingOptions, (option) => !allowedKinds.size || allowedKinds.has(option.kind ?? ""));
      const nextFixedAssetAccountOptions = allOptions.filter(isFixedAssetAccountLike);
      const selectedIds = new Set([accountId, fromAccountId, toAccountId].filter(Boolean));
      setAccountList((prev) => {
        const selectedOnly = prev.filter((option) => selectedIds.has(option.id) && !nextAccountOptions.some((next) => next.id === option.id));
        return mergeSmartSelectOptions(nextAccountOptions, selectedOnly);
      });
      const transferOptions = allOptions.filter((option) => isTransferOptionSourceAccount(option));
      setTransferAccountList((prev) => {
        const selectedOnly = prev.filter((option) => selectedIds.has(option.id) && !transferOptions.some((next) => next.id === option.id));
        return mergeSmartSelectOptions(transferOptions, selectedOnly);
      });
      setFixedAssetAccountList((prev) => {
        const selectedOnly = prev.filter((option) => fixedAssetAccountId === option.id && !nextFixedAssetAccountOptions.some((next) => next.id === option.id));
        return mergeSmartSelectOptions(nextFixedAssetAccountOptions, selectedOnly);
      });
      const groupedAll = grouped(isTransferOptionSourceAccount);
      const groupedAccount = grouped(account =>
        isIncomeExpenseOptionSourceAccount(account) && (!allowedKinds.size || allowedKinds.has(account.kind ?? "")),
      );
      const groupedFixedAsset = grouped(isFixedAssetAccountLike);
      setLocalAccountSSOpts(groupedAccount);
      setLocalTransferAccountSSOpts(groupedAll);
      setLocalFixedAssetAccountSSOpts(groupedFixedAsset);
      setLocalNestedFieldData({
        groupId: (data.groups ?? []).map((group) => ({ id: group.id, name: group.name })),
        institutionId: (data.institutions ?? []).map((institution) => ({
          id: institution.id,
          name: institutionFullName(institution),
          type: institution.type ?? "",
        })),
        counterpartyId: (data.counterparties ?? []).map((counterparty) => ({
          id: counterparty.id,
          name: counterparty.shortName?.trim() || counterparty.name,
          type: counterparty.type ?? "organization",
        })),
      });
    }

    async function refreshCategories() {
      const next = await fetchSettingsCategories({ force: true }).catch(() => null);
      if (cancelled || !next) return;
      setCategoryList(buildCategoryOptionsFromSettings(next, currentCategoryType));
    }

    async function refreshTags() {
      const next = await fetchSettingsTags({ force: true }).catch(() => null);
      if (cancelled || !next) return;
      setTagList(next.map((tag) => ({ id: tag.id, name: tag.name, color: tag.color, isActive: tag.isActive })));
    }

    function onSettingsChanged(ev: Event) {
      const detail = (ev as CustomEvent<SettingsDataChangedDetail>).detail;
      const scope = detail?.scope ?? "all";
      if (scope === "accounts" || scope === "all") void refreshAccountData();
      if (scope === "categories" || scope === "all") void refreshCategories();
      if (scope === "tags" || scope === "all") void refreshTags();
    }

    window.addEventListener(SETTINGS_DATA_CHANGED_EVENT, onSettingsChanged as EventListener);
    return () => {
      cancelled = true;
      window.removeEventListener(SETTINGS_DATA_CHANGED_EVENT, onSettingsChanged as EventListener);
    };
  }, [
    accountId,
    accountList,
    accounts,
    currentCategoryType,
    fromAccountId,
    fixedAssetAccountId,
    toAccountId,
  ]);

  const {
    ownerFilter,
    ownerFilterLabel,
    cycleOwnerFilter,
    filteredOptions: accountSSOptionsFiltered,
    visibleOptionIds: accountVisibleOptionIds,
  } = useAccountSSFilter(localAccountSSOpts);
  const {
    filteredOptions: transferFiltered,
    visibleOptionIds: transferVisibleOptionIds,
  } = useAccountSSFilter(localTransferAccountSSOpts, ownerFilter);
  const {
    filteredOptions: fixedAssetFiltered,
    visibleOptionIds: fixedAssetVisibleOptionIds,
  } = useAccountSSFilter(localFixedAssetAccountSSOpts, ownerFilter);

  const accountMetaById = useMemo(() => {
    const map = new Map<string, AccountOption>();
    const add = (option: AccountOption | SmartSelectOption | undefined) => {
      if (!option?.id || option.isHeader || option.isGroup) return;
      const current = map.get(option.id);
      const next = option as AccountOption;
      if (!current || (!current.kind && next.kind)) {
        map.set(option.id, next);
      }
    };
    [...transferAccountList, ...accountList, ...fixedAssetAccountList].forEach(add);
    (localTransferAccountSSOpts ?? []).forEach(add);
    (localAccountSSOpts ?? []).forEach(add);
    (localFixedAssetAccountSSOpts ?? []).forEach(add);
    return map;
  }, [accountList, fixedAssetAccountList, localAccountSSOpts, localFixedAssetAccountSSOpts, localTransferAccountSSOpts, transferAccountList]);
  // Only selection IDs are projected. The saved record keeps its posting currency.
  const selectionId = useCallback((id?: string | null) => {
    const raw = id?.trim() ?? "";
    const meta = accountMetaById.get(raw);
    return meta ? creditCardSelectionId(meta) : raw;
  }, [accountMetaById]);
  const childCurrency = useCallback((id?: string | null) => {
    const meta = accountMetaById.get(id ?? "");
    return meta && isCreditCardCurrencyChild(meta) ? meta.currency ?? "" : "";
  }, [accountMetaById]);

  const accountUsage = useAccountUsage();
  // 往来款/贷款账户在下拉里要带往来对象名（与表格 listLabel 同口径）：SmartSelect
  // 只按 label/subLabel/title 搜索，账户名不含对象名时搜「钱手」搜不到该账户。
  // 注意：必须在第一个用到它的 useMemo（displayTransferOptions）**之前**定义 ——
  // 放到后面会踩 const 的 TDZ，渲染时直接 ReferenceError。
  const qualifyCounterpartyAccountLabel = useCallback(
    (option: AccountOption, fallbackCounterpartyName?: string): AccountOption => {
      if (option.kind !== "settlement" && option.kind !== "loan") return option;
      const counterpartyName = (option.counterpartyName ?? "").trim() || (fallbackCounterpartyName ?? "").trim();
      const label = (option.label ?? "").trim();
      if (!counterpartyName || !label) return option;
      const qualified = counterpartyQualifiedAccountName(label, { name: counterpartyName });
      return qualified === label ? option : { ...option, label: qualified };
    },
    [],
  );
  const displayTransferOptions = useMemo(() => {
    const source = (transferFiltered?.length ? transferFiltered : localTransferAccountSSOpts) ?? [];
    const filtered = source.filter((option) => !option.isHeader);
    let merged = mergeSmartSelectOptions(filtered, transferAccountList);
    const selectedIds = new Set([fromAccountId, toAccountId].filter(Boolean));
    const selectedOptions = merged.filter((option) => selectedIds.has(option.id));
    if (transferVisibleOptionIds) {
      merged = merged.filter((option) => transferVisibleOptionIds.has(option.id));
    }
    // Stock-to-cash transfer: the source account cannot be the securities cash account itself; keep only cash accounts of the same owner.
    if (stockTransferMode && stockCashAccountId) {
      merged = merged.filter((option) => option.id !== stockCashAccountId);
    }
    for (const option of selectedOptions) {
      if (!merged.some((item) => item.id === option.id)) merged.push(option);
    }
    // 转账下拉同样按「对象名·账户名」显示往来款账户：否则搜「钱手」搜不到它的往来款。
    const qualified = merged.filter(option => selectionId(option.id) === option.id)
      .map((option) => qualifyCounterpartyAccountLabel(option as AccountOption));
    return sortByAccountUsage(qualified, accountUsage);
  }, [accountUsage, fromAccountId, selectionId, localTransferAccountSSOpts, stockCashAccountId, stockTransferMode, toAccountId, transferAccountList, transferFiltered, transferVisibleOptionIds, qualifyCounterpartyAccountLabel]);

  // 「合并还款」可还款账户：信用卡 / 贷款 / 往来款。往来款/贷款按「往来对象」分组，
  // 同一对象下的多笔款项靠「被还款项目」再选一次；信用卡一张卡就是一个对象，没有项目。
  const repayTargetAccounts = useMemo(
    () => displayTransferOptions
      .map((option) => option as AccountOption & { groupName?: string | null })
      .map((option) => ({
        ...option,
        // 页面首屏选项用 `groupName` 表示所有人，设置页刷新出来的用 `ownerName`，合并期两边都认。
        ownerName: option.ownerName ?? option.groupName ?? null,
      }))
      .filter((option) => {
        if (option.kind !== "bank_credit" && option.kind !== "loan" && option.kind !== "settlement") return false;
        // 别人欠我的款项（应收）还进来是「收回」，资金方向相反，不放进还款目标。
        return option.kind === "bank_credit" || option.liabilityDirection !== "receivable";
      }),
    [displayTransferOptions],
  );
  type RepayTargetGroup = { key: string; label: string; accounts: AccountOption[] };
  const repayTargetGroups = useMemo<RepayTargetGroup[]>(() => {
    const groups = new Map<string, RepayTargetGroup>();
    for (const account of repayTargetAccounts) {
      const isCard = account.kind === "bank_credit";
      const counterpartyId = (account.counterpartyId ?? "").trim();
      // 只有「同一个往来对象」下的多笔款项才合成一个对象；同一家银行的两笔贷款是
      // 两个独立的还款目标，必须各自显示「机构·账户」，不能缩成「招行」这种对象名
      // （2026-12-02 用户口径：显示机构名称和账户名称，悬浮补其余信息）。
      const key = isCard || !counterpartyId ? `acc:${account.id}` : `cp:${counterpartyId}`;
      const label = isCard || !counterpartyId
        ? account.label
        : (account.counterpartyName ?? "").trim() || account.label;
      const existing = groups.get(key);
      if (existing) existing.accounts.push(account);
      else groups.set(key, { key, label, accounts: [account] });
    }
    return Array.from(groups.values()).map((group) => ({
      ...group,
      // 只有一笔时没有「被还款项目」，标签必须是账户本身（机构·账户），
      // 不能只留对象名；多笔时才用对象名当组标签，账户名进副行。
      label: group.accounts.length > 1 ? group.label : group.accounts[0].label,
      accounts: sortByAccountUsage(group.accounts, accountUsage),
    }));
  }, [accountUsage, repayTargetAccounts]);
  const repayObjectOptions = useMemo(
    () => repayTargetGroups.map((group) => {
      const multi = group.accounts.length > 1;
      const title = group.accounts.map(account => account.title || account.label).join("\n");
      return {
        id: group.key,
        label: group.label,
        subLabel: multi ? group.accounts.map((account) => account.label).join("、") : group.accounts[0].subLabel,
        accountLast4: multi ? undefined : group.accounts[0].accountLast4,
        searchAliases: group.accounts.flatMap(account => account.searchAliases ?? []),
        title: title || undefined,
      };
    }),
    [repayTargetGroups],
  );
  const selectedRepayGroup = useMemo(
    () => repayTargetGroups.find((group) => group.key === repayObjectKey) ?? null,
    [repayObjectKey, repayTargetGroups],
  );
  const repayProjectOptions = useMemo(
    () => (selectedRepayGroup && selectedRepayGroup.accounts.length > 1
      ? selectedRepayGroup.accounts.map((account) => ({
          id: account.id,
          label: account.label,
          subLabel: account.subLabel,
          accountLast4: account.accountLast4,
          searchAliases: account.searchAliases,
          title: account.title,
        }))
      : []),
    [selectedRepayGroup],
  );
  // 资金账户只能是现金 / 借记卡 / 电子钱包，且不能选成被还款账户。
  const repayFundingOptions = useMemo(
    () => displayTransferOptions
      .map((option) => option as AccountOption)
      .filter((option) => {
        if (option.kind !== "cash" && option.kind !== "bank_debit" && option.kind !== "ewallet") return false;
        return option.id !== repayAccountId;
      }),
    [displayTransferOptions, repayAccountId],
  );
  // 还款金额本身就是这笔还款的合计：每一行资金账户的「券包 + 实付」加起来就是它，
  // 所以界面上既不另起「合计金额」行，也不写一个合并出来的金额。
  const combinedRepayVoucher = combinedRepayRows
    .reduce((sum, row) => sum + Math.abs(parseMoneyDraft(row.voucher)), 0);
  // 校验用：真正参与落账的行（选了账户的）实付之和，应当等于「还款金额 − 券包」。
  const combinedRepayAllocated = combinedRepayRows
    .filter((row) => row.accountId)
    .reduce((sum, row) => sum + Math.abs(parseMoneyDraft(row.amount)), 0);
  // 只填了数字（实付或券包）、却还没选账户的行：先提示补账户，不能报「合计对不上」。
  const combinedRepayMissingAccountIndex = combinedRepayRows.findIndex(
    (row) => !row.accountId && (row.amount.trim() !== "" || row.voucher.trim() !== ""),
  );
  const combinedRepayMismatch = amount.trim() !== ""
    && combinedRepayMissingAccountIndex < 0
    && combinedRepayRows.some((row) => row.accountId)
    && Math.abs(Math.round((Math.abs(parseMoneyDraft(amount)) - combinedRepayVoucher - combinedRepayAllocated) * 100) / 100) > 0.005;
  /** 合并还款里资金账户要凑齐的数字（净额）草稿；净额 ≤ 0 时返回空串交给补数逻辑按分项合计。 */
  function repayNetDraft(grossDraft: string, voucherDraft: string) {
    if (!grossDraft.trim()) return "";
    const gross = Math.abs(parseMoneyDraft(grossDraft));
    const net = Math.round((gross - Math.abs(parseMoneyDraft(voucherDraft))) * 100) / 100;
    return net > 0.005 ? formatAmountDraft(net) : "";
  }
  /** 行内改了券包 / 实付后，还款金额 = Σ实付 + Σ券包。 */
  function syncRepayTotalFromRows(rows: { amount: string; voucher: string }[]) {
    const total = rows.reduce(
      (sum, row) => sum + Math.abs(parseMoneyDraft(row.amount)) + Math.abs(parseMoneyDraft(row.voucher)),
      0,
    );
    const rounded = Math.round(total * 100) / 100;
    setAmount(rounded > 0 ? formatAmountDraft(rounded) : "");
  }
  // 剩余应还的取数口径按账户类型不同：
  // - 贷款 / 往来款：余额本身就是负数欠款，取绝对值；
  // - 信用卡：`/api/v1/accounts/balances` 返回的是**本期账单剩余的正数**（侧边栏显示时才取负号），
  //   直接按「余额 < 0」判断会永远是 0，选中卡后既不显示也不自动填入（2026-12-02 修）。
  const repayBalanceKindById = useMemo(
    () => new Map(repayTargetAccounts.map((account) => [account.id, account.kind])),
    [repayTargetAccounts],
  );
  function remainingForRepayTarget(accountId: string) {
    const balance = repayBalanceById.get(accountId);
    if (typeof balance !== "number" || !Number.isFinite(balance)) return null;
    if (repayBalanceKindById.get(accountId) === "bank_credit") return Math.max(0, balance);
    return balance < 0 ? Math.abs(balance) : 0;
  }
  const repayRemaining = repayAccountId ? remainingForRepayTarget(repayAccountId) : null;
  function amountForRepayTarget(accountId: string) {
    const remaining = remainingForRepayTarget(accountId) ?? 0;
    return remaining > 0 ? formatAmountDraft(remaining) : "";
  }
  /** 改写还款金额（用户手填 / 换被还款账户）：剩下的实付出资由资金账户补齐。 */
  function applyRepayTotal(nextTotal: string) {
    setAmount(nextTotal);
    if (!nextTotal.trim()) return;
    const net = repayNetDraft(nextTotal, formatAmountDraft(combinedRepayVoucher));
    if (combinedRepayRows.length === 1) {
      const row = combinedRepayRows[0];
      if (row.amount !== net) setCombinedRepayRows([{ ...row, amount: net }]);
      return;
    }
    const filled = fillCombinedRepayRemainder(combinedRepayRows, net);
    if (filled) setCombinedRepayRows(filled.rows);
  }
  function handleRepayObjectChange(key: string) {
    setRepayObjectKey(key);
    const group = repayTargetGroups.find((item) => item.key === key);
    const nextId = group?.accounts[0]?.id ?? "";
    setRepayAccountId(nextId);
    repayTotalManualRef.current = false;
    applyRepayTotal(amountForRepayTarget(nextId));
  }
  function handleRepayProjectChange(accountId: string) {
    setRepayAccountId(accountId);
    repayTotalManualRef.current = false;
    applyRepayTotal(amountForRepayTarget(accountId));
  }
  function updateCombinedRepayRow(
    index: number,
    patch: Partial<{ accountId: string; amount: string; voucher: string }>,
  ) {
    let nextRows = combinedRepayRows.map((row, rowIndex) => (rowIndex === index ? { ...row, ...patch } : row));
    // 改这一行的券包时，保持「券包 + 实付」不变：券包多抵 10，这一行就少付 10。
    if (patch.voucher !== undefined && nextRows[index].amount.trim()) {
      const delta = Math.abs(parseMoneyDraft(patch.voucher))
        - Math.abs(parseMoneyDraft(combinedRepayRows[index].voucher));
      if (Math.abs(delta) > 0.005) {
        const prevAmount = Math.abs(parseMoneyDraft(nextRows[index].amount));
        const adjusted = Math.round(Math.max(0, prevAmount - delta) * 100) / 100;
        nextRows = nextRows.map((row, rowIndex) => (
          rowIndex === index ? { ...row, amount: adjusted > 0 ? formatAmountDraft(adjusted) : "" } : row
        ));
      }
    }
    setCombinedRepayRows(nextRows);
    // 还款金额是用户手填的时候不回写，避免「我改过的数被分行覆盖」。
    if (
      !repayTotalManualRef.current
      && (patch.amount !== undefined || patch.voucher !== undefined || patch.accountId !== undefined)
    ) {
      syncRepayTotalFromRows(nextRows);
    }
  }
  function addCombinedRepayRow() {
    setCombinedRepayRows((prev) => (prev.length >= 3 ? prev : [...prev, { accountId: "", amount: "", voucher: "" }]));
  }
  function removeCombinedRepayRow(index: number) {
    if (combinedRepayRows.length <= 1) return;
    const nextRows = combinedRepayRows.filter((_, rowIndex) => rowIndex !== index);
    setCombinedRepayRows(nextRows);
    if (!repayTotalManualRef.current) syncRepayTotalFromRows(nextRows);
  }
  // 打开合并还款页签时补齐默认值：优先当前账户/上次还款目标，资金账户优先当前账户。
  useEffect(() => {
    if (!open || txType !== "combined_repay") return;
    if (!repayObjectKey) {
      // 编辑整组时必须认「被还款账户」（detail.toAccountId）：从资金账户的某条腿打开时，
      // 当前账户是出资方而不是还款目标，按 defaultAccountId 反查会落空、下拉显示「请选择」。
      // 多币种信用卡的旧记录指向币种子户时，按父卡反查（下拉里只有父卡一项）。
      const preferredTargetId = selectionId(repayGroupId ? toAccountId : (defaultAccountId || toAccountId));
      const preferred = repayTargetGroups.find((group) =>
        group.accounts.some((account) => account.id === preferredTargetId));
      if (preferred) {
        setRepayObjectKey(preferred.key);
        setRepayAccountId(
          preferred.accounts.some((account) => account.id === preferredTargetId)
            ? String(preferredTargetId)
            : preferred.accounts[0].id,
        );
      }
    }
    setCombinedRepayRows((prev) => {
      if (prev.some((row) => row.accountId)) return prev;
      const preferred = repayFundingOptions.find((option) => option.id === defaultAccountId) ?? repayFundingOptions[0];
      if (!preferred) return prev;
      return prev.map((row, index) => (index === 0 ? { ...row, accountId: preferred.id } : row));
    });
  }, [defaultAccountId, selectionId, open, repayFundingOptions, repayGroupId, repayObjectKey, repayTargetGroups, toAccountId, txType]);

  // 合并还款：进入页签时取一次可还款账户的余额，用来显示「剩余应还」并自动填入金额。
  useEffect(() => {
    if (!open || txType !== "combined_repay") return;
    const ids = repayTargetAccounts.map((account) => account.id);
    if (ids.length === 0) return;
    let cancelled = false;
    fetchScopedAccountBalances(ids)
      .then((payload) => {
        if (cancelled || !payload) return;
        setRepayBalanceById(new Map(payload.data.map((item) => [item.id, item.balance])));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open, repayTargetAccounts, txType]);
  // 余额到位后补一次自动填入（只在还款金额还空着时，避免覆盖用户已经改过的金额）。
  // 同一目标只填一次：用户清空还款金额、想用资金账户的金额倒算总额时不会被立刻写回。
  useEffect(() => {
    if (!open || txType !== "combined_repay") return;
    if (!repayAccountId) return;
    if (amount.trim()) {
      repayAutoFilledTargetRef.current = repayAccountId;
      return;
    }
    if (repayAutoFilledTargetRef.current === repayAccountId) return;
    if (repayRemaining == null || repayRemaining <= 0) return;
    repayAutoFilledTargetRef.current = repayAccountId;
    setAmount(formatAmountDraft(repayRemaining));
  }, [amount, open, repayAccountId, repayRemaining, txType]);

  // 只有一个资金账户时，界面上不单独显示它的金额：这一行付的就是「实付」（还款金额 − 券包），
  // 所以金额列只在 2 个以上资金账户时才出现。行里仍要保留金额（提交与校验都读它），在这里同步。
  useEffect(() => {
    if (!open || txType !== "combined_repay") return;
    if (combinedRepayRows.length !== 1) return;
    const row = combinedRepayRows[0];
    if (!row.accountId) return;
    const netDraft = repayNetDraft(amount, formatAmountDraft(combinedRepayVoucher));
    if (row.amount === netDraft) return;
    setCombinedRepayRows([{ ...row, amount: netDraft }]);
  }, [amount, combinedRepayRows, combinedRepayVoucher, open, txType]);

  // Stock-to-cash transfer target: securities cash account of the current stock institution + cash accounts of the same owner.
  const stockTransferToOptions = useMemo(() => {
    const source = (transferFiltered?.length ? transferFiltered : localTransferAccountSSOpts) ?? [];
    const filtered = source.filter((option) => !option.isHeader);
    let merged = mergeSmartSelectOptions(filtered, transferAccountList);
    if (transferVisibleOptionIds) {
      merged = merged.filter((option) => transferVisibleOptionIds.has(option.id));
    }
    if (stockCashAccountId && !merged.some((option) => option.id === stockCashAccountId)) {
      const cashOption = transferAccountList.find((option) => option.id === stockCashAccountId)
        ?? localTransferAccountSSOpts?.find((option) => option.id === stockCashAccountId && !option.isHeader);
      if (cashOption) merged.push(cashOption);
    }
    return sortByAccountUsage(merged, accountUsage);
  }, [accountUsage, localTransferAccountSSOpts, stockCashAccountId, transferAccountList, transferFiltered, transferVisibleOptionIds]);

  const displayAccountOptions = useMemo(() => {
    let base = mergeSmartSelectOptions(accountSSOptionsFiltered, accountList);
    if (accountVisibleOptionIds) {
      base = base.filter((option) => accountVisibleOptionIds.has(option.id));
    }
    // 贷款 / 基金持仓 / 投顾与理财持仓是硬排除，不受「账户下拉限制类型」开关影响；
    // 券商/基金公司名下的结算资金账户（资金账户）照常可选——它会结息、也有分红与费用。
    // 存款账户（2026-09-18 用户口径）：也放行——分类在提交时校验白名单（利息收入/
    // 利息支出、手续费）。
    const filtered = base.filter((option) => option.isHeader || option.isGroup || (isIncomeExpenseOptionSourceAccount(option) && selectionId(option.id) === option.id));
    const qualified = filtered.map((option) => qualifyCounterpartyAccountLabel(option as AccountOption));
    return sortByAccountUsage(qualified, accountUsage);
  }, [accountSSOptionsFiltered, accountList, accountUsage, accountVisibleOptionIds, selectionId, qualifyCounterpartyAccountLabel]);
  // 代付资金侧硬排除贷款/往来款，不受「账户下拉限制类型」开关影响。
  const advanceCashAccountOptions = useMemo(
    () => displayAccountOptions.filter((option) => option.isHeader || option.isGroup || isAdvanceFundingAccount(option) || isCreditCardAggregateAccount(option)),
    [displayAccountOptions],
  );
  // 当前往来对象的显示名：往来款账户的下拉标签要能带上它，否则账户名里不含
  // 对象名（例如账户叫「欠款」）时，在搜索框里输入对象名搜不到这个账户。
  const advanceCounterpartyName = useMemo(() => {
    const id = counterpartyInstitutionId?.trim();
    if (!id) return "";
    const items = (localNestedFieldData ?? nestedFieldData)?.counterpartyId ?? [];
    return items.find((item) => item.id === id)?.name?.trim() ?? "";
  }, [counterpartyInstitutionId, localNestedFieldData, nestedFieldData]);
  const advanceAccountOptions = useMemo(() => {
    if (txType !== "advance") return [];
    const seen = new Set<string>();
    const options: AccountOption[] = [];
    // 名称里没有对象名时前置「对象名·」，与表格 listLabel 同口径：
    // SmartSelect 的搜索只匹配 label/subLabel/title，不带对象名就搜不出来。
    const qualify = (option: AccountOption): AccountOption =>
      qualifyCounterpartyAccountLabel(option, advanceCounterpartyName);
    // 本次窗口内新建的往来款账户排在最前：不依赖 accounts props 刷新，也不受
    // 「账户下拉限制类型」过滤器影响；人员未回填时先放行，回填后再按对象过滤。
    for (const option of localAdvanceAccounts) {
      if (option.isHeader || option.isGroup) continue;
      const counterpartyId = (option.counterpartyId ?? "").trim();
      if (counterpartyInstitutionId && counterpartyId !== counterpartyInstitutionId) continue;
      if (seen.has(option.id)) continue;
      seen.add(option.id);
      options.push(qualify(option));
    }
    if (!counterpartyInstitutionId) return options;
    for (const option of [...displayAccountOptions, ...accountList]) {
      if (option.isHeader || option.isGroup) continue;
      // 口径（2026-09-13）：代付的账户侧只能是往来款账户——挂往来对象的 kind=loan
      // 账户是贷款窗口建的贷款账户，不进代付账户下拉（服务端同样只认 settlement）。
      if (option.kind !== "settlement") continue;
      if (initialAdvance && !initialAdvance.accountIds.includes(option.id)) continue;
      // SS hierarchy options are plain SmartSelectOption rows without counterpartyId.
      const counterpartyId = ((option as Partial<AccountOption>).counterpartyId ?? "").trim();
      if (counterpartyId !== counterpartyInstitutionId) continue;
      if (seen.has(option.id)) continue;
      seen.add(option.id);
      options.push(qualify(option));
    }
    return options;
  }, [txType, counterpartyInstitutionId, advanceCounterpartyName, localAdvanceAccounts, displayAccountOptions, accountList, qualifyCounterpartyAccountLabel, initialAdvance]);
  const advanceAccountPlaceholder = useMemo(() => {
    if (!counterpartyInstitutionId || advanceAccountOptions.some((option) => option.id === advanceAccountId)) {
      return t("txForm.selectPlaceholder");
    }
    const objectName = (localNestedFieldData ?? nestedFieldData)?.counterpartyId
      ?.find((item) => item.id === counterpartyInstitutionId)?.name ?? "";
    return objectName ? t("txForm.advanceAccountAutoCreate", { name: objectName }) : t("liabilityTx.placeholder.autoReuseOrCreate");
  }, [advanceAccountId, advanceAccountOptions, counterpartyInstitutionId, localNestedFieldData, nestedFieldData, t]);
  // Auto-default to the counterparty's first existing settlement account;
  // empty selection means "resolve or create on save". A pinned account (edit
  // prefill or explicit user pick) is authoritative and is kept even while the
  // options are still loading, so the record's own account is never silently
  // swapped for the counterparty's first one.
  useEffect(() => {
    if (!open || txType !== "advance") return;
    setAdvanceAccountId((current) => {
      if (current && advanceAccountPinnedRef.current) return current;
      if (current && advanceAccountOptions.some((option) => option.id === current)) return current;
      if (initialAdvance && advanceAccountOptions.length !== 1) return "";
      return advanceAccountOptions[0]?.id ?? "";
    });
  }, [open, txType, advanceAccountOptions, initialAdvance]);
  // Advance-edit self-heal: some legacy advance rows store a dangling
  // counterparty ref from old/external data (e.g. `counterparty_<32hex>`) that
  // no longer matches any Counterparty row. The counterparty dropdown only
  // lists current Counterparty rows, so such a ref leaves both the counterparty
  // and settlement account fields empty when editing. The settlement account's
  // own counterpartyId binding is the source of truth for which counterparty
  // the row belongs to, so re-derive from it (also normalizes legacy prefixed
  // refs when the bare id still exists); saving then writes the canonical id
  // back server-side and the row self-heals.
  useEffect(() => {
    if (!open || txType !== "advance" || !counterpartyInstitutionId) return;
    const counterpartyOptions = (localNestedFieldData ?? nestedFieldData)?.counterpartyId ?? [];
    const bareId = counterpartyInstitutionId.replace(/^(?:counterparty|institution)[_:]/, "");
    const match = counterpartyOptions.find(
      (item) => isSettlementCounterpartyType(item.type) && (item.id === counterpartyInstitutionId || item.id === bareId),
    );
    if (match) {
      if (match.id !== counterpartyInstitutionId) setCounterpartyInstitutionId(match.id);
      return;
    }
    const settlementOption = accountList.find(
      (option) => option.id === advanceAccountId && !option.isHeader && !option.isGroup,
    );
    const derivedId = (settlementOption?.counterpartyId ?? "").trim();
    if (derivedId) setCounterpartyInstitutionId(derivedId);
  }, [open, txType, counterpartyInstitutionId, advanceAccountId, accountList, localNestedFieldData, nestedFieldData]);
  const displayFixedAssetAccountOptions = useMemo(() => {
    let base = mergeSmartSelectOptions(fixedAssetFiltered, fixedAssetAccountList);
    const selected = fixedAssetAccountList.find((option) => option.id === fixedAssetAccountId);
    if (fixedAssetVisibleOptionIds) {
      base = base.filter((option) => fixedAssetVisibleOptionIds.has(option.id));
    }
    if (selected && !base.some((option) => option.id === selected.id)) base.push(selected);
    return sortByAccountUsage(base, accountUsage);
  }, [accountUsage, fixedAssetAccountId, fixedAssetAccountList, fixedAssetFiltered, fixedAssetVisibleOptionIds]);
  const fixedAssetSelectableOptions = useMemo(
    () => displayFixedAssetAccountOptions.filter((option) => !option.isHeader && !option.isGroup),
    [displayFixedAssetAccountOptions],
  );
  const incomeExpenseInstitutionOptions = useMemo(
    () => filterIncomeExpenseInstitutions(localNestedFieldData?.institutionId ?? nestedFieldData?.institutionId ?? []),
    [localNestedFieldData, nestedFieldData],
  );
  /**
   * 弹窗内所有下拉共用的行为配置。**不要在这里设 `density: "compact"`**：
   * compact 会把触发框压成 `h-8 / px-2 / text-xs / 圆角 8`，而同一行的日期、金额是
   * `form-input` 的 `h-9 / px-3 / text-sm / 圆角 10`，两者并排时下拉矮 4px、文字小一号；
   * 切换子标签（支出/收入/转账/预支）后同一位置换成另一种控件，字段会上下错位、宽度观感也不同。
   * 故统一走默认尺寸，与 `form-input` 逐项对齐；只有弹层高度仍单独限制。
   */
  const accountSelectBehavior = useMemo(() => ({
    dropdownMaxHeight: 320,
  }), []);
  const fixedAssetAccountSelectBehavior = useMemo(() => ({
    ...accountSelectBehavior,
    autoOpen: fixedAssetAccountAutoOpen,
    onDropdownClose: () => setFixedAssetAccountAutoOpen(false),
  }), [accountSelectBehavior, fixedAssetAccountAutoOpen]);

  useEffect(() => {
    if (!open || txType !== "expense" || !fixedAssetLinked) return;
    if (fixedAssetAccountId) return;
    if (fixedAssetSelectableOptions.length !== 1) return;
    const [onlyOption] = fixedAssetSelectableOptions;
    setFixedAssetAccountId(onlyOption.id);
    setFixedAssetAssetId("");
    setFixedAssetAccountAutoOpen(false);
  }, [fixedAssetAccountId, fixedAssetLinked, fixedAssetSelectableOptions, open, txType]);

  const selectedAccountIsCreditCard = accountMetaById.get(accountId)?.kind === "bank_credit"
    || (isCreditCardAccount && accountId === (defaultAccountId ?? accountId));
  // 多币种资金账户（现金/借记卡/电子钱包/信用卡）开启多币种时允许选择交易币种；
  // 关闭多币种后不允许非本币消费，交易币种固定为账户币种。
  const selectedAccountMeta = accountMetaById.get(accountId);
  const selectedAccountKind = selectedAccountMeta?.kind ?? (selectedAccountIsCreditCard ? "bank_credit" : null);
  const selectedAccountSupportsMultiCurrency = supportsMultiCurrencyHierarchy(selectedAccountKind);
  const selectedAccountAllowsForeignCurrency = selectedAccountSupportsMultiCurrency
    && selectedAccountMeta?.allowForeignCurrency !== false;
  // 转入多币种资金账户且开启多币种：转账界面提供交易币种（转出侧）与入账币种（转入侧）两个下拉，
  // 以及跨币种时的入账金额（2026-12-23 用户裁定恢复双下拉）。
  const transferFromMeta = fromAccountId ? accountMetaById.get(fromAccountId) : undefined;
  const transferToMeta = toAccountId ? accountMetaById.get(toAccountId) : undefined;
  // 编辑态若转出/转入账户不在当前下拉里（兜底选项没有 currency），用原记录的币种兜底，
  // 否则会默认成 CNY，把外币同币种入账误判成跨币种而放开编辑。
  const transferFromAccountCurrency = normalizeCurrencyLabel(
    transferFromMeta?.currency ?? (editEntryId ? editOriginalRef.current?.currency : undefined),
  );
  const transferFromCurrency = transferTxCurrency
    ? normalizeCurrencyLabel(transferTxCurrency)
    : transferFromAccountCurrency;
  const transferToAccountCurrency = normalizeCurrencyLabel(
    transferToMeta?.currency ?? (editEntryId ? editOriginalRef.current?.arrivalCurrency : undefined),
  );
  const showTransferArrival = txType === "transfer"
    && supportsMultiCurrencyHierarchy(transferToMeta?.kind)
    && transferToMeta?.allowForeignCurrency !== false;
  // 转出账户选定后始终显示「交易货币」（2026-12-23 用户裁定：两侧相同单币种时也显示但不可编辑）；
  // 可编辑条件见 transferTxCurrencyEditable（转出侧多币种且未关闭）。
  const showTransferTxCurrency = txType === "transfer" && Boolean(fromAccountId);
  // 入账币种只在转入账户支持多币种且开启时显示；转入单币种资金账户（含关闭多币种的
  // 信用卡）不显示（2026-12-23 用户裁定：多币种信用卡向单币种资金账户转账不需要入账币种）。
  const showTransferCurrency = txType === "transfer"
    && Boolean(toAccountId)
    && showTransferArrival;
  // 转账两边有一侧是单币种账户（不支持多币种或已关闭多币种）时不允许修改入账币种，
  // 固定为入账账户币种；仅入账账户是信用卡（且已开启多币种）例外（2026-12-22 用户裁定）。
  const transferFromIsSingleCurrency = Boolean(transferFromMeta)
    && (!supportsMultiCurrencyHierarchy(transferFromMeta?.kind) || transferFromMeta?.allowForeignCurrency === false);
  const transferToIsSingleCurrency = Boolean(transferToMeta)
    && (!supportsMultiCurrencyHierarchy(transferToMeta?.kind) || transferToMeta?.allowForeignCurrency === false);
  const transferCurrencyEditable = showTransferArrival
    && (transferToMeta?.kind === "bank_credit" || (!transferFromIsSingleCurrency && !transferToIsSingleCurrency));
  const effectiveTransferArrivalCurrency = normalizeCurrencyLabel(
    transferCurrencyEditable ? (transferArrivalCurrency || transferToAccountCurrency) : transferToAccountCurrency,
  );
  // 交易货币可编辑 = 转出账户支持多币种且未关闭（单币种与聚合父卡只读，跟随账户币种）。
  // 币种子户（有上级）本身就是单币种记账单元，不参与此判定（对齐 isMultiCurrencyAccount：
  // 只有聚合父账户或根账户算多币种，2026-12-23 用户报障「墨斗鱼的现金 CNY」仍可编辑）。
  const transferFromIsMultiCurrency = Boolean(transferFromMeta)
    && supportsMultiCurrencyHierarchy(transferFromMeta?.kind)
    && transferFromMeta?.allowForeignCurrency !== false
    && (transferFromMeta?.isAggregate === true || !transferFromMeta?.accountParentId);
  const transferTxCurrencyEditable = showTransferTxCurrency && transferFromIsMultiCurrency;
  const transferArrivalSameCurrency = effectiveTransferArrivalCurrency === transferFromCurrency;
  // 多币种非信用卡资金账户之间转账（2026-12-22 用户裁定）：只有一个交易币种、一个交易金额，
  // 不显示入账金额——交易币种即两边落账币种，转出账户也落到该币种子户，不发生换汇。
  const transferPostsInTransactionCurrency = Boolean(transferToMeta)
    && transferToMeta?.kind !== "bank_credit"
    && transferFromMeta?.kind !== "bank_credit"
    && transferFromIsMultiCurrency;
  // 入账金额只属于信用卡（「本币入账」是信用卡特有的）：现金/借记卡/电子钱包之间转账不显示。
  const showTransferArrivalAmount = showTransferArrival
    && transferCurrencyEditable
    && transferToMeta?.kind === "bank_credit";
  const handleTransferToAccountChange = (nextToAccountId: string) => {
    setToAccountId(nextToAccountId);
    const nextToMeta = nextToAccountId ? accountMetaById.get(nextToAccountId) : undefined;
    setTransferArrivalCurrency(nextToAccountId ? normalizeCurrencyLabel(nextToMeta?.currency) : "");
    setTransferArrivalAmount("");
  };
  const advanceCard = txType === "advance" && selectedAccountIsCreditCard;
  const canChooseTxCurrency = (txType === "expense" || txType === "income" || advanceCard)
    && selectedAccountSupportsMultiCurrency
    && selectedAccountAllowsForeignCurrency;
  const fxFromCurrency = fromAccountId
    ? normalizeCurrencyLabel(accountMetaById.get(fromAccountId)?.currency)
    : fxFromCurrencyDraft;
  const fxToCurrency = toAccountId
    ? normalizeCurrencyLabel(accountMetaById.get(toAccountId)?.currency)
    : fxToCurrencyDraft;
  const fxComputedRate = useMemo(() => {
    const fromValue = parseMoneyDraft(amount);
    const toValue = parseMoneyDraft(fxToAmount);
    return fromValue > 0 && toValue > 0 ? toValue / fromValue : null;
  }, [amount, fxToAmount]);
  const fxFromAccountOptions = useMemo(
    () => displayTransferOptions.filter((option) => {
      const account = option as AccountOption;
      if (!isFxAccount(account)) return false;
      // 卖出外汇：换出侧必须是外币账户；购入时换出侧不限币种（默认本位币账户）。
      return fxDirection === "sell" ? isForeignCurrency(account.currency, baseCurrencyCode) : true;
    }),
    [displayTransferOptions, fxDirection, baseCurrencyCode],
  );
  const fxToAccountOptions = useMemo(
    () => displayTransferOptions.filter((option) => {
      const account = option as AccountOption;
      const currencyOk = fxDirection === "sell"
        ? !isForeignCurrency(account.currency, baseCurrencyCode)
        : isForeignCurrency(account.currency, baseCurrencyCode);
      return account.id !== fromAccountId
        && isFxAccount(account)
        && currencyOk;
    }),
    [displayTransferOptions, fromAccountId, fxDirection, baseCurrencyCode],
  );
  function formatFxAmount(value: number) {
    if (!Number.isFinite(value) || value <= 0) return "";
    return value.toFixed(2).replace(/\.00$/, "").replace(/(\.\d)0$/, "$1");
  }
  function updateFxFromAmount(value: string) {
    setAmount(value);
    const fromValue = parseMoneyDraft(value);
    const rateValue = parseMoneyDraft(fxRate);
    if (fromValue > 0 && rateValue > 0) setFxToAmount(formatFxAmount(fromValue * rateValue));
  }
  function updateFxRate(value: string) {
    setFxRate(value);
    const fromValue = parseMoneyDraft(amount);
    const rateValue = parseMoneyDraft(value);
    if (fromValue > 0 && rateValue > 0) setFxToAmount(formatFxAmount(fromValue * rateValue));
  }
  function updateFxToAmount(value: string) {
    setFxToAmount(value);
    const fromValue = parseMoneyDraft(amount);
    const toValue = parseMoneyDraft(value);
    if (fromValue > 0 && toValue > 0) setFxRate(formatFxRate(toValue / fromValue));
  }
  // 记账账户币种就是支出弹窗里的"本币"：交易货币留空表示跟随账户币种，
  // 只有用户显式选了别的币种才算外币支出。
  const txAccountCurrency = normalizeCurrencyLabel(accountMetaById.get(accountId)?.currency) || "CNY";
  const effectiveTxCurrency = txCurrency ? normalizeCurrencyLabel(txCurrency) : txAccountCurrency;
  const txPostingIsForeign = txType === "expense" && effectiveTxCurrency !== txAccountCurrency;
  const txIncomeIsForeign = txType === "income" && effectiveTxCurrency !== txAccountCurrency;
  // Income follows the selected transaction currency on multi-currency accounts; deposit
  // interest still follows the selected certificate currency. Legacy income rows stored a
  // null currency and the detail table showed them as CNY (user report 2026-10-18).
  const incomeLotCurrency = depositLotId
    ? depositLotOptions.find((lot) => lot.id === depositLotId)?.currency ?? null
    : null;
  const incomeCurrency = txType === "income"
    ? normalizeCurrencyLabel(incomeLotCurrency ?? effectiveTxCurrency)
    : effectiveTxCurrency;
  // 外币支出仅信用卡提供「本币入账金额」（银行按本币入账、原币作为事实留存的信用卡
  // 特有环节）：留空保持原币入账，填写后才记成本币入账 + 原币事实。
  // 现金 / 借记卡 / 电子钱包没有本币入账环节，外币消费直接按原币落账。
  const showPostedAmount = txPostingIsForeign && fxPostingV2 && selectedAccountIsCreditCard;
  // 信用卡消费的「分期」开关与「固定资产」开关一起放在合计行左侧。
  const showInstallmentToggle = txType === "expense" && selectedAccountIsCreditCard;
  // 金额行布局（支出）：交易货币 | 券包抵扣 | 实付金额。
  // 券包 / 实付是两个并列的输入框；券包是次要字段，宽屏下给固定窄列（6.5rem），
  // 窄屏下保持等分避免挤坏实付输入框；固定资产开关、分期开关与「本币入账金额 + 换算」
  // 放在下方合计行左侧，合计金额在右侧（2026-12-21 用户定）。
  // 默认焦点始终落在实付 / 还款金额格（amountInputRef），不落在券包。
  const expenseAmountRowClass = "grid grid-cols-[5.33rem_minmax(0,1fr)_minmax(0,1fr)] sm:grid-cols-[5.33rem_6.5rem_minmax(0,1fr)] items-end gap-3";
  // FT 页签（窗口顶部）：支出 / 收入 / 代付 / 转账。外汇窗没有页签；
  // 从某类账户进来时类型被锁定，只保留当前一个页签（不可切换）。
  const entryTabs = useMemo<FolderTabsCardItem[]>(() => {
    if (txType === "fx") return [];
    // 合并还款汇总行是一整组转账，没有单条 TxRecord：编辑时只保留这一个页签，
    // 避免被切成单条收支 / 转账（保存会指向并不存在的汇总 id）。
    if (editEntryId && editEntryOriginalType === "combined_repay") {
      return [{ id: "combined_repay", label: t("txForm.combinedRepay"), disabled: true }];
    }
    if (lockedType) {
      const label =
        lockedType === "transfer" ? t("transaction.type.transfer")
          : lockedType === "income" ? t("transaction.type.income")
            : lockedType === "advance" ? t("txForm.advance")
              : t("transaction.type.expense");
      return [{ id: lockedType, label, disabled: true }];
    }
    return [
      { id: "expense", label: t("transaction.type.expense") },
      { id: "income", label: t("transaction.type.income") },
      { id: "advance", label: t("txForm.advance") },
      { id: "transfer", label: t("transaction.type.transfer") },
      // 合并还款只在新建时出现（编辑是整组回填，见上）。
      ...(editEntryId ? [] : [{ id: "combined_repay", label: t("txForm.combinedRepay") }]),
    ];
  }, [editEntryId, editEntryOriginalType, lockedType, t, txType]);

  // 窗口底按钮行：在 FT 卡片**外面**（卡片按内容高度收在备注下面），由 `FolderTabsCard` 贴窗口底边。
  const entryFooter = (
    <>
      {!editEntryId && !conversionEntry ? (
        <button
          type="button"
          className="secondary-button h-9 px-3 border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100"
          onClick={() => {
            submitModeRef.current = "repeat";
            formRef.current?.requestSubmit();
          }}
          disabled={submitting}
        >
          {submitting ? t("txForm.saving") : t("txForm.saveAndRepeat")}
        </button>
      ) : null}
      <button
        type="submit"
        className="primary-button h-9 px-3"
        onClick={() => { submitModeRef.current = "close"; }}
        disabled={submitting}
      >
        {submitting ? t("txForm.saving") : editEntryId ? t("txForm.saveChanges") : t("common.save")}
      </button>
    </>
  );

  async function loadTxFxRate(refresh: boolean): Promise<number | null> {
    try {
      const params = new URLSearchParams({ from: effectiveTxCurrency, to: txAccountCurrency });
      if (refresh) params.set("refresh", "1");
      const res = await fetch(`/api/v1/fx-rates?${params.toString()}`, { cache: "no-store" });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok || !Array.isArray(data.rates)) return null;
      const rateRow = data.rates.find((rate: { fromCurrency?: string; toCurrency?: string }) =>
        normalizeCurrencyLabel(rate.fromCurrency) === effectiveTxCurrency
        && normalizeCurrencyLabel(rate.toCurrency) === txAccountCurrency);
      const rate = Number(rateRow?.rate);
      return Number.isFinite(rate) && rate > 0 ? rate : null;
    } catch {
      return null;
    }
  }

  // 「换算」：先取缓存汇率，取不到再强制刷新一次，然后按最新汇率折算入账金额。
  // 折算结果仍可手工改，也允许填 0。
  async function convertPostedAmount() {
    if (convertingPostedAmount || !txPostingIsForeign) return;
    setConvertingPostedAmount(true);
    try {
      const rate = (await loadTxFxRate(false)) ?? (await loadTxFxRate(true));
      if (!rate) {
        window.alert(t("txForm.alert.fxRateUnavailable"));
        return;
      }
      const originalValue = parseMoneyDraft(amount);
      const converted = formatFxAmount(Math.abs(originalValue) * rate);
      setLocalAmount(originalValue < 0 && converted ? `-${converted}` : converted);
    } finally {
      setConvertingPostedAmount(false);
    }
  }

  // 转账入账金额「换算」（双向）：填了实付 → 按转出币种 → 入账币种折算入账金额；
  // 只填了入账金额 → 反算实付金额。先取缓存汇率，取不到再强制刷新一次。
  async function convertTransferArrival() {
    if (convertingTransferArrival || !showTransferArrivalAmount || transferArrivalSameCurrency) return;
    const paidValue = Math.abs(parseMoneyDraft(amount));
    const arrivalValue = Math.abs(parseMoneyDraft(transferArrivalAmount));
    if (!(paidValue > 0) && !(arrivalValue > 0)) return;
    const fromCurrency = transferFromCurrency;
    const toCurrency = effectiveTransferArrivalCurrency;
    setConvertingTransferArrival(true);
    try {
      const fetchRate = async (refresh: boolean): Promise<number | null> => {
        const params = new URLSearchParams({ from: fromCurrency, to: toCurrency });
        if (refresh) params.set("refresh", "1");
        const res = await fetch(`/api/v1/fx-rates?${params.toString()}`, { cache: "no-store" });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data?.ok || !Array.isArray(data.rates)) return null;
        const rateRow = data.rates.find((rate: { fromCurrency?: string; toCurrency?: string }) =>
          normalizeCurrencyLabel(rate.fromCurrency) === fromCurrency
          && normalizeCurrencyLabel(rate.toCurrency) === toCurrency);
        const rate = Number(rateRow?.rate);
        return Number.isFinite(rate) && rate > 0 ? rate : null;
      };
      const rate = (await fetchRate(false)) ?? (await fetchRate(true));
      if (!rate) {
        window.alert(t("txForm.alert.fxRateUnavailable"));
        return;
      }
      if (paidValue > 0) {
        // 有实付：正向折算入账金额（转出币种 → 入账币种）。
        setTransferArrivalAmount(formatFxAmount(paidValue * rate));
      } else {
        // 只有入账金额：按汇率反算实付金额（入账币种 → 转出币种）。
        const reversePaid = Math.round((arrivalValue / rate) * 100) / 100;
        setAmount(formatAmountDraft(reversePaid));
        setTransferArrivalAmount(formatAmountDraft(arrivalValue));
      }
    } finally {
      setConvertingTransferArrival(false);
    }
  }

  async function fetchFxRateForForm() {    if (fetchingFxRate) return;
    if (!fxFromCurrency || !fxToCurrency || fxFromCurrency === fxToCurrency) {
      window.alert(t("txForm.alert.selectDifferentCurrencies"));
      return;
    }
    setFetchingFxRate(true);
    try {
      const params = new URLSearchParams({
        from: fxFromCurrency,
        to: fxToCurrency,
        refresh: "1",
      });
      const res = await fetch(`/api/v1/fx-rates?${params.toString()}`, { cache: "no-store" });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok || !Array.isArray(data.rates)) {
        throw new Error(data?.error || t("txForm.alert.fxFetchFailed"));
      }
      const rateRow = data.rates.find((rate: { fromCurrency?: string; toCurrency?: string }) =>
        normalizeCurrencyLabel(rate.fromCurrency) === fxFromCurrency &&
        normalizeCurrencyLabel(rate.toCurrency) === fxToCurrency
      );
      const rate = Number(rateRow?.rate);
      if (!Number.isFinite(rate) || rate <= 0) {
        throw new Error(t("txForm.alert.fxRateUnavailable"));
      }
      const formattedRate = formatFxRate(rate);
      setFxRate(formattedRate);
      const fromValue = parseMoneyDraft(amount);
      if (fromValue > 0) setFxToAmount(formatFxAmount(fromValue * rate));
    } catch (error) {
      window.alert(error instanceof Error ? error.message : t("txForm.alert.fxFetchFailedManual"));
    } finally {
      setFetchingFxRate(false);
    }
  }
  const fxCommonQuoteText = useMemo(() => {
    if (fxFromCurrency === fxToCurrency) return t("txForm.alert.sameCurrency");
    const fromValue = parseMoneyDraft(amount);
    const toValue = parseMoneyDraft(fxToAmount);
    if (fromValue <= 0 || toValue <= 0) return "";
    const quoteBase = 100;
    const quoteAmount = (fromValue / toValue) * quoteBase;
    if (!Number.isFinite(quoteAmount) || quoteAmount <= 0) return "";
    return t("txForm.fxCommonQuote", { base: quoteBase, to: fxToCurrency, amount: formatFxQuoteAmount(quoteAmount, language), from: fxFromCurrency });
  }, [amount, fxFromCurrency, language, fxToAmount, fxToCurrency, t]);
  const installmentPreview = useMemo(() => {
    if (!createInstallment) return null;
    const account = accountMetaById.get(accountId);
    const billingDay = Number(account?.billingDay);
    const firstDate = dateInputToUtcDate(date);
    if (!firstDate || !Number.isFinite(billingDay) || billingDay < 1 || billingDay > 31) return null;
    const totalRuns = Math.floor(Number(installmentTotal));
    // 用户逐期改过本金才把草稿交给排期；草稿还没铺满期数时按等额显示。
    // 输入中的空/非法值按 0 处理，让表格继续显示并把差额暴露在提示行里。
    const drafts = installmentPrincipalDrafts.length === totalRuns
      ? installmentPrincipalDrafts.map((value) => {
        const parsed = Number(String(value).replace(/,/g, "").trim());
        return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
      })
      : null;
    try {
      const rows = buildCreditCardInstallmentSchedule({
        principal: Number(installmentAmount),
        totalRuns,
        rateType: installmentRateType,
        rate: Number(installmentRate),
        billingDay,
        firstDate,
        principalOverrides: drafts,
      });
      return {
        rows,
        summary: summarizeCreditCardInstallments(rows),
      };
    } catch {
      return null;
    }
  }, [accountId, accountMetaById, createInstallment, date, installmentAmount, installmentPrincipalDrafts, installmentRate, installmentRateType, installmentTotal]);
  // 每期本金合计 vs 分期金额：只有真正改过（草稿铺满期数）才提示与拦截提交。
  const installmentPrincipalCheck = useMemo(() => {
    if (!createInstallment || installmentLocked || !installmentPreview) return null;
    const target = Math.round(Number(installmentAmount) * 100) / 100;
    if (!Number.isFinite(target) || target <= 0) return null;
    const sum = Math.round(installmentPreview.rows.reduce((total, row) => total + row.principal, 0) * 100) / 100;
    const diff = Math.round((sum - target) * 100) / 100;
    return {
      edited: installmentPrincipalDrafts.length === installmentPreview.rows.length,
      target,
      sum,
      diff,
      balanced: Math.abs(diff) < 0.005,
      schedule: installmentPreview.rows.map((row) => Math.round(row.principal * 100) / 100),
    };
  }, [createInstallment, installmentAmount, installmentLocked, installmentPreview, installmentPrincipalDrafts.length]);
  // 改金额/期数/费率/账户/日期都会让「等额基准」变，逐期草稿一律作废（回到等额分摊），
  // 否则会留下一份与分期金额对不上的旧排期。
  useEffect(() => {
    setInstallmentPrincipalDrafts([]);
  }, [accountId, createInstallment, date, installmentAmount, installmentRate, installmentRateType, installmentTotal]);

  function openSpecialTransferTargetIfNeeded() {
    if (txType !== "transfer") return false;
    const sourceAccount = accountMetaById.get(fromAccountId);
    const targetAccount = accountMetaById.get(toAccountId);
    const liabilityMode = inferLiabilityTransferMode(sourceAccount, targetAccount);
    const operation = liabilityMode ? "liability" : getCashTargetOperation(targetAccount);
    if (operation === "transfer") return false;

    // 「资金账户 ↔ 贷款账户」直接保存为普通转账，不再跳负债专用窗口
    // （2026-10-13 用户口径：允许资金账户向贷款账户输出资金）。
    // 服务端此时已放行这一对：按 liabilityDirection 与现金流记为 repay_out / lend_out /
    // borrow_in / collect_in（source=liability_*），贷款余额同步减少。
    // 例外：① 两侧都是贷款/往来款时服务端仍拒，这里先拦，别让用户白跑一趟；
    //       ② 编辑已有的负债记录仍跳专用窗口——利息/手续费拆分只有负债窗口能填。
    if (liabilityMode && !editEntryId) {
      if (
        isLoanOrSettlementAccountKind((sourceAccount as AccountOption | undefined)?.kind) &&
        isLoanOrSettlementAccountKind((targetAccount as AccountOption | undefined)?.kind)
      ) {
        window.alert(t("sidebar.action.settlementTransferNotAllowed"));
        return true;
      }
      return false;
    }

    // Settlement accounts are identified by the account kind, not by the entry
    // dialog. A transfer into/out of a settlement account is saved directly and
    // the server records it as a liability entry (borrow/lend/repay/collect) based on
    // the account's liabilityDirection and the cash flow.
    if (operation === "liability" && !liabilityMode) return false;

    if (editEntryId) {
      // Allow edits in place when the account pair is unchanged: scheduled
      // deposit/bond interest transfers use dedicated accounts, but their
      // amount/date/note can be corrected. Dedicated-window rules still block
      // account-pair changes and new records; liability pairs keep their own window.
      if (
        editOriginalTransferAccounts &&
        fromAccountId === editOriginalTransferAccounts.fromAccountId &&
        toAccountId === editOriginalTransferAccounts.toAccountId
      ) {
        // 账户对不变：普通转账照旧原地保存；带券包的往来款转账（从本弹窗记的，
        // 无利息/手续费拆分）也原地保存，否则会被下面重定向到借入借出窗口，
        // 那里没有券包字段、吞掉券包改动（2026-11-21 用户报障）。
        if (!liabilityMode) return false;
        if (Number(String(voucherAmount).replace(/,/g, "")) > 0) return false;
      }
      if (operation === "liability" && liabilityMode && editEntryOriginalType !== "transfer") {
        return false;
      }
      if (operation === "liability" && liabilityMode) {
        const isLiabilitySourceFlow = liabilityMode === "borrow_in" || liabilityMode === "collect_in";
        const cashAccountId = isLiabilitySourceFlow ? toAccountId : fromAccountId;
        const liabilityAccountId = isLiabilitySourceFlow ? fromAccountId : toAccountId;
        if (!cashAccountId) {
          window.alert(isLiabilitySourceFlow ? t("txForm.alert.selectCashInAccount") : t("txForm.alert.selectCashSourceAccount"));
          return true;
        }
        const amountNumber = Number(amount);
        if (!Number.isFinite(amountNumber) || amountNumber <= 0) {
          window.alert(t("txForm.alert.invalidAmount"));
          return true;
        }

        window.dispatchEvent(new CustomEvent(liabilityDialogEventName(sourceAccount, targetAccount), {
          detail: {
            requestId: requestId ?? makeRequestId(operation),
            editEntryId,
            mode: liabilityMode,
            defaultLiabilityAccountId: liabilityAccountId,
            defaultCashAccountId: cashAccountId,
            defaultDate: date,
            defaultPrincipal: amountNumber,
            defaultNote: note,
          },
        }));
        setOpen(false);
        resetDraft();
        return true;
      }
      window.alert(t("txForm.alert.specialTargetAccount"));
      return true;
    }
    const isLiabilitySourceFlow = liabilityMode === "borrow_in" || liabilityMode === "collect_in";
    const cashAccountId = isLiabilitySourceFlow ? toAccountId : fromAccountId;
    const liabilityAccountId = isLiabilitySourceFlow ? fromAccountId : toAccountId;
    if (!cashAccountId) {
      window.alert(isLiabilitySourceFlow ? t("txForm.alert.selectCashInAccount") : t("txForm.alert.selectCashSourceAccount"));
      return true;
    }
    const amountNumber = Number(amount);
    if (!Number.isFinite(amountNumber) || amountNumber <= 0) {
      window.alert(t("txForm.alert.invalidAmount"));
      return true;
    }

    const nextRequestId = requestId ?? makeRequestId(operation);
    const baseDetail = {
      requestId: nextRequestId,
      defaultCashAccountId: cashAccountId,
      defaultDate: date,
      defaultAmount: amountNumber,
    };

    if (operation === "investment") {
      const targetProductType = targetAccount?.investProductType;
      const productType = targetProductType === "metal" || targetProductType === "money"
        ? targetProductType
        : "fund";
      window.dispatchEvent(new CustomEvent("mmh:investment:create", {
        detail: {
          ...baseDetail,
          defaultAccountId: toAccountId,
          defaultProductType: productType,
        },
      }));
    } else if (operation === "wealth") {
      window.dispatchEvent(new CustomEvent("mmh:wealth:create", {
        detail: {
          ...baseDetail,
          defaultWealthAccountId: toAccountId,
        },
      }));
    } else if (operation === "deposit") {
      window.dispatchEvent(new CustomEvent("mmh:deposit:create", {
        detail: {
          ...baseDetail,
          defaultDepositAccountId: toAccountId,
          defaultSubtype: "buy",
        },
      }));
    } else if (operation === "liability") {
      window.dispatchEvent(new CustomEvent(liabilityDialogEventName(sourceAccount, targetAccount), {
        detail: {
          requestId: nextRequestId,
          mode: liabilityMode ?? (targetAccount?.liabilityDirection === "receivable" ? "lend_out" : "repay_out"),
          defaultLiabilityAccountId: liabilityAccountId,
          defaultCashAccountId: cashAccountId,
          defaultDate: date,
          defaultPrincipal: amountNumber,
        },
      }));
    }

    setOpen(false);
    resetDraft();
    return true;
  }
  useEffect(() => {
    if (!open || txType === "transfer" || !accountId) return;
    // 没有分组 SS 选项（概览/向导这类只传平铺 accounts 的入口）时保持平铺模式：
    // 这里若把 undefined 当成空列表补成「仅当前账户」，会把整份下拉收窄成一条。
    if (accountSSOptions === undefined && localAccountSSOpts === undefined) return;
    setLocalAccountSSOpts((prev) => {
      const currentOptions = prev ?? accountSSOptions ?? [];
      if (currentOptions.some((opt) => opt.id === accountId)) return prev;
      const fallback = accountList.find((opt) => opt.id === accountId);
      if (!fallback) return prev;
      return [...currentOptions, fallback];
    });
  }, [open, txType, accountId, accountList, accountSSOptions, localAccountSSOpts]);

  function resetDraft() {
    setSubmitting(false);
    setTxType("expense");
    setDate(today);
    setPostedAt(toDateInputValue(today));
    setPostedAtEdited(false);
    setAmount("");
    setVoucherAmount("");
    setFxToAmount("");
    setFxRate("");
    setFxFeeAmount("");
    setFxDirection("buy");
    setFxFromCurrencyDraft(baseCurrencyCode);
    setFxToCurrencyDraft("USD");
    setCreateInstallment(false);
    setInstallmentLocked(false);
    setInstallmentAmount("");
    setInstallmentAmountEdited(false);
    setInstallmentTotal("12");
    setInstallmentRateType("period_fee");
    setInstallmentRate("0");
    setAccountId(selectionId(defaultAccountId));
    if (isCreditCardAccount) {
      setFromAccountId(selectionId(lastRepayFromAccountId ?? defaultAccountId));
      setToAccountId(selectionId(defaultAccountId));
    } else {
      setFromAccountId("");
      setToAccountId("");
    }
    setCategoryId("");
    setEditCategoryFallback(null);
    setFixedAssetLinked(false);
    setFixedAssetAccountId("");
    setFixedAssetAssetId("");
    setFixedAssetLinkLocked(false);
    setFixedAssetAccountNestedOpen(false);
    setFixedAssetAccountAutoOpen(false);
    setTxCurrency(childCurrency(defaultAccountId));
    setTransferTxCurrency("");
    setTransferArrivalCurrency(isCreditCardAccount ? childCurrency(defaultAccountId) : "");
    setTransferArrivalAmount("");
    setConvertingTransferArrival(false);
    setCounterpartyInstitutionId("");
    setAdvanceAccountId("");
    advanceAccountPinnedRef.current = false;
    setLocationId("");
    setDepositLotId("");
    setDepositLotOptions([]);
    setLocalAmount("");
    setFxPostingV2(true);
    setNote("");
    setSelectedTagIds([]);
    setRepayObjectKey("");
    setRepayAccountId("");
    setRepayGroupId("");
    setCombinedRepayRows([{ accountId: "", amount: "", voucher: "" }]);
    repayAutoFilledTargetRef.current = "";
    repayTotalManualRef.current = false;
    setPendingAttachmentFiles([]);
    setRequestId(null);
    setConversionEntry(false);
    setEditEntryId(null);
    setEditEntryOriginalType(null);
    setEditEntryHasFundDetail(false);
    setEditOriginalTransferAccounts(null);
    setFromAccountIdEdited(false);
    editOriginalRef.current = null;
  }
  useCloseOnNavigation(open, () => {
    setOpen(false);
    resetDraft();
  });

  /**
   * 编辑窗标题栏的「转换」：与明细表头那颗按钮同一个组件（`EntryConvertMenu`）。
   * 源记录用**原类型** + 表单当前值（含尚未保存的日期/金额/备注），
   * 转换结果与从表头转换完全一致：目标窗保存成功后由明细页的 Watcher 删掉原记录。
   */
  const convertSourceEntry = useMemo<ConvertSourceEntry | null>(() => {
    if (!open || !editEntryId) return null;
    const originalType = editEntryOriginalType ?? txType;
    const isTransferLike = originalType === "transfer";
    const signedAmount = Number(amount) || 0;
    return {
      id: editEntryId,
      type: originalType,
      date,
      amount: signedAmount,
      bookAmount: signedAmount,
      note,
      accountId: isTransferLike ? fromAccountId : accountId,
      toAccountId: isTransferLike ? toAccountId : "",
      cashAccountId: isTransferLike ? fromAccountId : accountId,
      // 转账记录的方向取决于这一行属于哪个账户（行账户 = 流入侧 → 这笔是收款），
      // 转换菜单据此决定列「赎回」还是「买入」。取原记录的行账户，不受窗口里改账户影响。
      rowAccountId: isTransferLike ? String(editOriginalRef.current?.accountId ?? "") : "",
    };
  }, [open, editEntryId, editEntryOriginalType, txType, amount, date, note, accountId, fromAccountId, toAccountId]);

  /**
   * 保存并再记一笔：记账类型、账户、分类、日期、备注、标签保留（同一天连记多笔是常态，日期不动）；
   * 金额以及由金额派生出的分期/汇率/本币金额清空 —— 表单必须看得出已经换了一笔。
   * 同时清掉本笔的会话态（requestId、编辑标识、已上传附件）。
   */
  function repeatDraft() {
    setAmount("");
    setVoucherAmount("");
    setFxToAmount("");
    setFxRate("");
    setFxFeeAmount("");
    setLocalAmount("");
    setTransferArrivalAmount("");
    setInstallmentAmount("");
    setInstallmentAmountEdited(false);
    setCombinedRepayRows((prev) => prev.map((row) => ({ ...row, amount: "", voucher: "" })));
    repayTotalManualRef.current = false;
    setPendingAttachmentFiles([]);
    setRequestId(null);
    setConversionEntry(false);
    setEditEntryId(null);
    setEditEntryOriginalType(null);
    setEditEntryHasFundDetail(false);
    setEditOriginalTransferAccounts(null);
    editOriginalRef.current = null;
    editNoteScopeRef.current = "";
    if ((txType === "transfer" || txType === "fx") && !isCreditCardAccount && !fromAccountId && defaultAccountId
      && (txType !== "fx" || isFxAccountKind(accountMetaById.get(defaultAccountId)?.kind))) {
      setFromAccountId(defaultAccountId);
    }
    focusAmountInput();
  }

  function focusAmountInput() {
    if (txType === "fx" || txType === "investment") return;
    requestAnimationFrame(() => {
      amountInputRef.current?.focus();
    });
  }

  /** 在 repeatDraft 清空表单之前抓一份「这一笔」的草稿，后台保存失败时填回。 */
  function captureRepeatDraftSnapshot(): RepeatDraftSnapshot {
    return {
      amount,
      voucherAmount,
      fxToAmount,
      fxRate,
      fxFeeAmount,
      localAmount,
      transferArrivalAmount,
      installmentAmount,
      installmentAmountEdited,
      combinedRepayRows: combinedRepayRows.map((row) => ({ ...row })),
      pendingAttachmentFiles: [...pendingAttachmentFiles],
      requestId,
      conversionEntry,
      repayTotalManual: repayTotalManualRef.current,
    };
  }

  /** 后台保存失败且用户还没开始填下一笔时，把上一笔草稿填回表单。 */
  function restoreRepeatDraftSnapshot(snapshot: RepeatDraftSnapshot) {
    setAmount(snapshot.amount);
    setVoucherAmount(snapshot.voucherAmount);
    setFxToAmount(snapshot.fxToAmount);
    setFxRate(snapshot.fxRate);
    setFxFeeAmount(snapshot.fxFeeAmount);
    setLocalAmount(snapshot.localAmount);
    setTransferArrivalAmount(snapshot.transferArrivalAmount);
    setInstallmentAmount(snapshot.installmentAmount);
    setInstallmentAmountEdited(snapshot.installmentAmountEdited);
    setCombinedRepayRows(snapshot.combinedRepayRows);
    setPendingAttachmentFiles(snapshot.pendingAttachmentFiles);
    setRequestId(snapshot.requestId);
    setConversionEntry(snapshot.conversionEntry);
    repayTotalManualRef.current = snapshot.repayTotalManual;
  }

  function swapTransferAccounts() {
    const prevFrom = fromAccountId;
    const prevTo = toAccountId;
    setFromAccountId(selectionId(prevTo));
    setToAccountId(selectionId(prevFrom));
    setTransferTxCurrency(transferToMeta?.kind === "bank_credit" ? transferArrivalCurrency : "");
    setTransferArrivalCurrency(prevFrom ? transferFromCurrency : "");
    setTransferArrivalAmount("");
  }

  function switchType(nextType: TxType) {
    if (lockedType && nextType !== lockedType) return;
    const currentType = txType;
    if ((nextType === "transfer" || nextType === "fx") && currentType !== "transfer" && currentType !== "fx") {
      setAmount((value) => {
        const numericValue = Number(String(value).replace(/,/g, ""));
        return Number.isFinite(numericValue) && numericValue !== 0 ? formatAmountDraft(Math.abs(numericValue)) : value;
      });
      const currentAccountId = accountId || defaultAccountId || "";
      if (currentType === "income") {
        const nextToAccountId = selectionId(currentAccountId);
        setToAccountId(nextToAccountId);
        if (selectedAccountIsCreditCard) setTransferArrivalCurrency(effectiveTxCurrency);
        if (fromAccountId === nextToAccountId) setFromAccountId("");
        setFromAccountIdEdited(false);
      } else {
        const nextFromAccountId = selectionId(currentAccountId);
        setFromAccountId(nextFromAccountId);
        if (selectedAccountIsCreditCard) setTransferTxCurrency(effectiveTxCurrency);
        if (toAccountId === nextFromAccountId) setToAccountId("");
        setFromAccountIdEdited(true);
      }
      setCategoryId("");
      setEditCategoryFallback(null);
    } else if ((currentType === "transfer" || currentType === "fx") && nextType !== "transfer" && nextType !== "fx") {
      const transferFromAccountId = fromAccountId || editOriginalTransferAccounts?.fromAccountId || "";
      const transferToAccountId = toAccountId || editOriginalTransferAccounts?.toAccountId || "";
      const nextAccountId = selectionId(nextType === "income"
        ? transferToAccountId || transferFromAccountId || defaultAccountId || ""
        : transferFromAccountId || transferToAccountId || defaultAccountId || "");
      setAccountId(nextAccountId);
      if (accountMetaById.get(nextAccountId)?.kind === "bank_credit") {
        setTxCurrency(nextAccountId === transferToAccountId ? transferArrivalCurrency : transferFromCurrency);
      }
      setFromAccountIdEdited(false);
    }
    setTxType(nextType);
    if (nextType !== "transfer") {
      setTransferTxCurrency("");
      setTransferArrivalCurrency("");
      setTransferArrivalAmount("");
    }
    if (nextType !== "expense" && nextType !== "income" && nextType !== "advance") {
      // 交易币种属于多币种账户的收支；切到其它类型时清空，避免残留外币语义。
      setTxCurrency("");
    }
    if (nextType !== "expense") {
      setLocalAmount("");
      setFixedAssetLinked(false);
      setFixedAssetAccountId("");
      setFixedAssetAssetId("");
      setFixedAssetLinkLocked(false);
      setFixedAssetAccountNestedOpen(false);
      setFixedAssetAccountAutoOpen(false);
    }
  }

  function handleCategoryChange(nextCategoryId: string) {
    setCategoryId(nextCategoryId);
    if (txType !== "expense") return;
    const selected = categoryList.find((category) => category.id === nextCategoryId);
    if (!isFixedAssetExpenseCategoryPath(selected?.label)) return;
    setFixedAssetLinked(true);
    setFixedAssetAccountNestedOpen(true);
    setFixedAssetAccountAutoOpen(false);
  }

  useEffect(() => {
    function onOpenFromAi(ev: Event) {
      const detail = (ev as CustomEvent<OpenFromAiDetail>).detail;
      if (!detail?.requestId || !detail.item) return;

      const item = detail.item;
      const mappedType: TxType =
        item.type === "income"
          ? "income"
          : item.type === "advance"
            ? "advance"
            : item.type === "transfer"
              ? "transfer"
              : item.type === "fx"
                ? "fx"
              : item.type === "investment"
                ? "investment"
                : "expense";
      const effectiveType = detail.lockedType ?? mappedType;
      const effectiveFxDirection: FxDirection = detail.fxDirection === "sell" ? "sell" : "buy";

      setRequestId(detail.requestId);
      setConversionEntry(isEntryConversionRequest(detail.requestId));
      setOpen(true);
      setLockedType(detail.lockedType ?? null);
      setStockTransferMode(detail.stockTransferMode === true);
      setStockCashAccountId(detail.stockCashAccountId ?? "");
      const forcedFixedAssetAccountId = detail.fixedAssetAccountId?.trim() ?? "";
      const fixedAssetRequired = effectiveType === "expense" && (
        detail.fixedAssetRequired === true
        || detail.lockFixedAsset === true
        || Boolean(forcedFixedAssetAccountId)
      );
      setFixedAssetLinked(fixedAssetRequired);
      setFixedAssetAccountId(forcedFixedAssetAccountId);
      setFixedAssetAssetId(detail.fixedAssetAssetId?.trim() ?? "");
      setFixedAssetLinkLocked(effectiveType === "expense" && detail.lockFixedAsset === true);
      setFixedAssetAccountNestedOpen(false);
      setFixedAssetAccountAutoOpen(fixedAssetRequired && !forcedFixedAssetAccountId);
      setTxCurrency("");
      setTransferTxCurrency("");
      setTransferArrivalCurrency("");
      setTransferArrivalAmount("");
      setTxType(effectiveType);
      setFxDirection(effectiveFxDirection);

      const dateStr = normalizeYmd(item.date) || today;
      setDate(dateStr);
      setPostedAt(toDateInputValue(dateStr));
      setPostedAtEdited(false);

      const num = typeof item.amount === "number" && Number.isFinite(item.amount) ? item.amount : 0;
      setAmount(num > 0 ? formatAmountDraft(num) : "");

      const noteText = (item.remark ?? "").trim() || (item.counterparty ?? "").trim() || (item.rawText ?? "").trim();
      setNote(noteText);

      setFxToAmount("");
      setFxRate("");
      setFxFeeAmount("");

      if (effectiveType === "transfer" || effectiveType === "fx") {
        let nextFromAccountId = findAccountIdByLabel(item.fromAccount, transferAccounts) || detail.defaultFromAccountId || detail.defaultAccountId || (defaultAccountId ?? "");
        const requestedTargetId = findAccountIdByLabel(item.toAccount ?? item.account, transferAccounts) || detail.defaultToAccountId || "";
        const rawNextToAccountId = selectionId(requestedTargetId);
        const rawNextToAccount = transferAccounts.find((account) => account.id === rawNextToAccountId);
        const fromAccountForFx = transferAccounts.find((account) => account.id === nextFromAccountId);
        // 预填账户必须符合换汇规则：两侧都是资金账户，卖出时换出侧须为外币账户，购入时换入侧须为外币账户。
        if (effectiveType === "fx" && fromAccountForFx && (
          !isFxAccount(fromAccountForFx)
          || (effectiveFxDirection === "sell" && !isForeignCurrency(fromAccountForFx.currency, baseCurrencyCode))
        )) {
          nextFromAccountId = "";
        }
        const nextToAccountId = effectiveType === "fx" && rawNextToAccount && (
          !isFxAccount(rawNextToAccount)
          || (effectiveFxDirection === "sell"
            ? isForeignCurrency(rawNextToAccount.currency, baseCurrencyCode)
            : !isForeignCurrency(rawNextToAccount.currency, baseCurrencyCode))
        )
          ? ""
          : rawNextToAccountId;
        // Stock-to-cash transfer: the target account is fixed to the securities cash account of the current stock institution.
        const effectiveToAccountId = detail.stockTransferMode
          ? (detail.stockCashAccountId || nextToAccountId)
          : nextToAccountId;
        const effectiveFromAccountId = detail.stockTransferMode && effectiveToAccountId === nextFromAccountId
          ? ""
          : nextFromAccountId;
        setFromAccountId(selectionId(effectiveFromAccountId));
        setTransferTxCurrency(childCurrency(effectiveFromAccountId));
        setToAccountId(effectiveToAccountId);
        if (effectiveType === "transfer") {
          const effectiveToOption = transferAccounts.find((account) => account.id === effectiveToAccountId)
            ?? (effectiveToAccountId ? accountMetaById.get(effectiveToAccountId) : undefined);
          setTransferArrivalCurrency(effectiveToAccountId ? childCurrency(requestedTargetId) || normalizeCurrencyLabel(effectiveToOption?.currency) : "");
          setTransferArrivalAmount("");
        }
        if (effectiveType === "fx") {
          const fromCurrency = transferAccounts.find((account) => account.id === effectiveFromAccountId)?.currency;
          const toCurrency = transferAccounts.find((account) => account.id === effectiveToAccountId)?.currency;
          if (effectiveFxDirection === "sell") {
            setFxFromCurrencyDraft(effectiveFromAccountId ? normalizeCurrencyLabel(fromCurrency) : "USD");
            setFxToCurrencyDraft(baseCurrencyCode);
          } else {
            setFxFromCurrencyDraft(normalizeCurrencyLabel(fromCurrency));
            setFxToCurrencyDraft(toCurrency ? normalizeCurrencyLabel(toCurrency) : "USD");
          }
        }
        setCategoryId("");
        setAccountId("");
      } else {
        const initialId = findAccountIdByLabel(item.account, accounts) || detail.defaultAccountId || defaultAccountId;
        setAccountId(selectionId(initialId));
        setTxCurrency(childCurrency(initialId));

        const rawCat = (item.category ?? "").trim();
        const withTypePrefix = rawCat ? `支出.${rawCat}` : "";
        const nextCatId = fixedAssetRequired
          ? findCategoryIdByLabel(FIXED_ASSET_EXPENSE_CATEGORY_NAME, expenseCategories)
            || findCategoryIdByLabel(withTypePrefix, expenseCategories)
            || findCategoryIdByLabel(rawCat, expenseCategories)
          : findCategoryIdByLabel(withTypePrefix, expenseCategories)
            || findCategoryIdByLabel(rawCat, expenseCategories);
        setCategoryId(nextCatId);

        setFromAccountId(selectionId(detail.defaultAccountId || defaultAccountId));
        setToAccountId("");
      }
    }

    window.addEventListener("mmh:create-transaction:open", onOpenFromAi as EventListener);
    return () => window.removeEventListener("mmh:create-transaction:open", onOpenFromAi as EventListener);
  }, [accountMetaById, accounts, baseCurrencyCode, defaultAccountId, expenseCategories, incomeCategories, lastRepayFromAccountId, lastRepayToAccountId, selectionId, childCurrency, today, transferAccounts]);

  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get("quickEntry") !== "1") return;
    const key = url.searchParams.toString();
    if (quickEntryConsumedRef.current === key) return;
    quickEntryConsumedRef.current = key;
    window.dispatchEvent(
      new CustomEvent("mmh:create-transaction:open", {
        detail: {
          requestId: `url-${Date.now()}`,
          source: "launcher",
          item: { type: "expense" },
          defaultAccountId: defaultAccountId ?? "",
        },
      }),
    );
    url.searchParams.delete("quickEntry");
    replaceCurrentRouteUrl(`${url.pathname}${url.search}${url.hash}`);
  }, [defaultAccountId]);

  useEffect(() => {
    function onOpenEdit(ev: Event) {
      const detail = (ev as CustomEvent<{
        requestId: string;
        entryId: string;
        type: TxType;
        date: string;
        dateTime?: string | null;
        postedAt?: string | null;
        postedAtDateTime?: string | null;
        amount: number;
        note: string;
        toNote?: string;
        /** "toNote" 表示当前在转账的对方（转入）账户里编辑，备注只写第二备注。 */
        noteTarget?: "" | "toNote";
        accountId?: string;
        accountLabel?: string;
        categoryId?: string;
        depositSourceEntryId?: string | null;
        counterpartyInstitutionId?: string;
        advanceAccountId?: string;
        accountName?: string;
        fromAccountName?: string;
        fromAccountId?: string;
        toAccountId?: string;
        toAccountName?: string;
        fundSubtype?: string;
        hasFundDetail?: boolean;
        cashAccountId?: string;
        fundCode?: string;
        fundName?: string;
        fundUnits?: number;
        fundNav?: number;
        fundFee?: number;
        fundProductType?: string;
        tagIds?: string[];
        tags?: EditTagOption[];
        categoryName?: string;
        fixedAssetAccountId?: string;
        fixedAssetAssetId?: string;
        fixedAssetLinked?: boolean;
        currency?: string | null;
        locationId?: string;
        locationName?: string;
        originalCurrency?: string | null;
        originalAmount?: number | null;
        voucherAmount?: number | null;
        /** 转账到账侧：入账币种（目标子户币种）与入账金额 fundArrivalAmount。 */
        arrivalCurrency?: string | null;
        fundArrivalAmount?: number | null;
        installmentPlan?: {
          id: string;
          status: string;
          principal: number;
          totalRuns: number;
          rateType: string;
          rate: number;
          originalAmount: number;
        } | null;
        /** 合并还款汇总行：本次编辑对应的一整组转账（同一 `transferGroupId`）。 */
        repayGroupId?: string | null;
        repayGroupRows?: Array<{ accountId: string; amount: number; voucher: number }>;
      }>).detail;
      if (!detail?.requestId || !detail.entryId) return;
      // 编辑既有记录永远不是「从某账户锁定类型」的入口：上一次新建留下的 lockedType /
      // 股票转出模式必须清掉，否则编辑窗顶部会只剩一个灰页签，收支代转就没法切了
      // （而切页签正是这四类之间唯一的转换方式，2026-11-17）。
      setLockedType(null);
      setStockTransferMode(false);
      setStockCashAccountId("");
      setRequestId(detail.requestId);
      setEditEntryId(detail.entryId);
      setEditEntryOriginalType(detail.type);
      setEditEntryHasFundDetail(detail.hasFundDetail ?? false);
      editNoteScopeRef.current = detail.type === "transfer" && detail.noteTarget === "toNote" ? "toNote" : "";
      const editTransferTargetMeta = detail.type === "transfer" && detail.toAccountId
        ? accountMetaById.get(detail.toAccountId)
        : undefined;
      const editHasArrivalAmount = detail.type === "transfer"
        && detail.fundArrivalAmount != null
        && Number.isFinite(Number(detail.fundArrivalAmount))
        && Math.abs(Number(detail.fundArrivalAmount)) > 0;
      // 入账币种判定：优先行上带的入账币种（目标子户币种事实）；目标子户 meta 在
      // 下拉里时也可用它的币种。都不在时才回退交易币种——fundArrivalAmount>0 就是
      // 「跨币种入账」的既有事实，此时绝不能回退成转出币种，否则入账金额格会被
      // 误判同币种而只读（2026-12-21 报障：编辑跨币种还款时入账金额改不了）。
      const editTransferArrivalCurrency = detail.type === "transfer"
        ? normalizeCurrencyLabel(
            detail.arrivalCurrency
              ?? (editHasArrivalAmount || editTransferTargetMeta?.kind === "bank_credit" ? editTransferTargetMeta?.currency : undefined)
              ?? detail.currency,
          )
        : null;
      if (detail.type !== "transfer") {
        setTransferTxCurrency("");
        setTransferArrivalCurrency("");
        setTransferArrivalAmount("");
      }
      editOriginalRef.current = {
        type: detail.type,
        amountStored: Number(detail.amount),
        date: toDateInputValue(detail.dateTime ?? detail.date) || today,
        postedAt: detail.postedAt ?? null,
        currency: detail.currency ?? null,
        originalCurrency: detail.originalCurrency ?? null,
        locationId: detail.locationId ?? null,
        voucherAmount: detail.voucherAmount == null ? null : Number(detail.voucherAmount),
        arrivalCurrency: editTransferArrivalCurrency,
        fundArrivalAmount: detail.fundArrivalAmount == null ? null : Number(detail.fundArrivalAmount),
        counterpartyInstitutionId: detail.counterpartyInstitutionId ?? null,
        categoryId: detail.categoryId ?? null,
        note: detail.note ?? null,
        tagIds: detail.tagIds ?? [],
        advanceAccountId: detail.advanceAccountId ?? null,
        accountId: detail.accountId ?? undefined,
        fromAccountId: detail.fromAccountId ?? undefined,
        toAccountId: detail.toAccountId ?? undefined,
      };
      const editInstallmentPlan = detail.installmentPlan ?? null;
      setCreateInstallment(Boolean(editInstallmentPlan));
      setInstallmentLocked(Boolean(editInstallmentPlan));
      setInstallmentAmountEdited(false);
      setInstallmentAmount(editInstallmentPlan ? formatAmountDraft(editInstallmentPlan.principal) : "");
      setInstallmentTotal(editInstallmentPlan ? String(editInstallmentPlan.totalRuns) : "12");
      setInstallmentRateType((editInstallmentPlan?.rateType as CreditCardInstallmentRateType) ?? "period_fee");
      setInstallmentRate(editInstallmentPlan ? String(editInstallmentPlan.rate) : "0");
      setFixedAssetLinked(detail.fixedAssetLinked === true || Boolean(detail.fixedAssetAccountId));
      setFixedAssetAccountId(detail.fixedAssetAccountId?.trim() ?? "");
      setFixedAssetAssetId(detail.fixedAssetAssetId?.trim() ?? "");
      setFixedAssetLinkLocked(false);
      setFixedAssetAccountNestedOpen(false);
      setFixedAssetAccountAutoOpen(false);
      // Foreign-currency expense: the transaction currency differs from the
      // posting account's own currency (e.g. JPY spend on a CNY credit card),
      // or the row carries settlement facts (originalCurrency) under the
      // local-posting model.
      const postingCurrency = detail.currency || childCurrency(detail.accountId);
      const editRecordCurrency = normalizeCurrencyLabel(postingCurrency);
      const editAccountId = detail.type === "transfer" ? "" : selectionId(detail.accountId ?? defaultAccountId);
      const editAccountCurrency = normalizeCurrencyLabel(accountMetaById.get(editAccountId)?.currency);
      // originalCurrency 必须保留「空 = 没有原币事实」的语义：normalizeCurrencyLabel
      // 会把 null 折成 "CNY"，旧模型外币行（currency=USD、无 originalCurrency）会被
      // 误判成新模型行——交易货币回落 CNY、实付金额进看不见的本币入账格而显示为空。
      const editOriginalCurrency = String(detail.originalCurrency ?? "").trim().toUpperCase();
      const editForeignTxn = detail.type === "expense" && (
        (Boolean(editOriginalCurrency) && editOriginalCurrency !== editAccountCurrency)
        || (Boolean(postingCurrency) && editRecordCurrency !== editAccountCurrency)
      );
      const editIncomeForeign = (detail.type === "income" || detail.type === "advance")
        && Boolean(postingCurrency)
        && editRecordCurrency !== editAccountCurrency;
      setTxCurrency(editForeignTxn ? (editOriginalCurrency || editRecordCurrency) : editIncomeForeign ? editRecordCurrency : "");
      // 本币入账模型只属于信用卡；非信用卡外币行直接按原币落账。
      setFxPostingV2(editForeignTxn && accountMetaById.get(editAccountId)?.kind === "bank_credit");
      setLocationId(detail.locationId?.trim() ?? "");
      setOpen(true);
      setTxType(detail.type);
      setDate(toDateInputValue(detail.dateTime ?? detail.date) || today);
      setPostedAt(toDateInputValue(detail.postedAtDateTime ?? detail.postedAt ?? detail.dateTime ?? detail.date ?? today));
      setPostedAtEdited(Boolean(detail.postedAt));
      const numericAmount = Number(detail.amount);
      const originalNumeric = Number(detail.originalAmount);
      const dialogAmount = Number.isFinite(numericAmount) ? storedAmountToDialogAmount(detail.type, numericAmount) : 0;
      if (editForeignTxn && editOriginalCurrency) {
        // New-model row: dialog shows the original settlement amount; the posted
        // local amount goes into the dedicated local-amount field.
        // 落库的 originalAmount / amount 与支出同符号（负=消费，正=退款），
        // 弹窗里支出金额格正数=消费、负数=退款，回填时取相反数保留负号（退款）。
        const originalDialog = Number.isFinite(originalNumeric) && originalNumeric !== 0 ? -originalNumeric : 0;
        const localDialog = Number.isFinite(numericAmount) && numericAmount !== 0 ? -numericAmount : 0;
        setAmount(originalDialog !== 0 ? formatAmountDraft(originalDialog) : "");
        setLocalAmount(localDialog !== 0 ? formatAmountDraft(localDialog) : "");
      } else {
        // 金额格是实付，落库主交易 amount 也是实付，回填直接用；券包单独一格，「合计金额」由两者相加得到。
        const editVoucher = Number(detail.voucherAmount ?? 0);
        const voucher = Number.isFinite(editVoucher) && editVoucher > 0 ? editVoucher : 0;
        setVoucherAmount(voucher > 0 ? formatAmountDraft(voucher) : "");
        setAmount(dialogAmount !== 0 ? formatAmountDraft(dialogAmount) : "");
        setLocalAmount("");
      }
      setNote(detail.note ?? "");
      setCounterpartyInstitutionId(detail.counterpartyInstitutionId ?? "");
      setAdvanceAccountId(detail.advanceAccountId ?? "");
      advanceAccountPinnedRef.current = Boolean(detail.advanceAccountId);
      setEditCategoryFallback(detail.categoryId && detail.categoryName
        ? { id: detail.categoryId, label: detail.categoryName, parentId: null, type: detail.type === "income" ? "income" : "expense" }
        : null);
      const detailTags = normalizeEditTagOptions(detail.tags);
      const nextTagIds = detail.tagIds?.length ? detail.tagIds : detailTags.map((tag) => tag.id);
      setTagList((prev) => {
        const knownIds = new Set([...prev.map((tag) => tag.id), ...detailTags.map((tag) => tag.id)]);
        const missingSelectedTags = nextTagIds
          .filter((id) => !knownIds.has(id))
          .map((id) => ({ id, name: t("txForm.unknownTag"), color: null }));
        return mergeTagOptions(prev, [...detailTags, ...missingSelectedTags]);
      });
      setSelectedTagIds(nextTagIds);
      if (detail.type === "combined_repay") {
        // 合并还款汇总行：按整组回填各资金来源行，还款金额 = Σ实付 + Σ券包。
        const nextRepayRows = (detail.repayGroupRows ?? [])
          .filter((row) => row && row.accountId)
          .map((row) => {
            const paid = Math.abs(Number(row.amount) || 0);
            const voucher = Math.abs(Number(row.voucher) || 0);
            return {
              accountId: row.accountId,
              amount: paid > 0 ? formatAmountDraft(paid) : "",
              voucher: voucher > 0 ? formatAmountDraft(voucher) : "",
            };
          });
        const fundingExtras = nextRepayRows
          .map((row) => transferAccountList.find((opt) => opt.id === row.accountId)
            ?? (transferAccountSSOptions ?? []).find((opt) => opt.id === row.accountId && !opt.isHeader && !opt.isGroup) as AccountOption | undefined)
          .filter((option): option is AccountOption => !!option);
        if (fundingExtras.length > 0) {
          setLocalTransferAccountSSOpts((prev) => mergeSmartSelectOptions(prev ?? transferAccountSSOptions, fundingExtras));
          setTransferAccountList((prev) => mergeSmartSelectOptions(prev, fundingExtras));
        }
        setRepayGroupId(String(detail.repayGroupId ?? ""));
        // 对象键留空由下方 effect 按 toAccountId 反查，避免依赖机构/往来对象的拼键规则。
        // 多币种信用卡的旧记录指向币种子户时，按父卡「一张卡」回填。
        const nextRepayTargetId = selectionId(detail.toAccountId ?? "");
        setRepayObjectKey("");
        setRepayAccountId(nextRepayTargetId);
        setCombinedRepayRows(nextRepayRows.length > 0 ? nextRepayRows : [{ accountId: "", amount: "", voucher: "" }]);
        setAccountId("");
        setCategoryId("");
        setFromAccountId("");
        setToAccountId(nextRepayTargetId);
        setEditOriginalTransferAccounts(null);
        setFromAccountIdEdited(false);
        // 还款金额是既有事实：不让「剩余应还」自动填覆盖，也不因分行改动回写。
        repayTotalManualRef.current = true;
        repayAutoFilledTargetRef.current = nextRepayTargetId;
      } else if (detail.type === "transfer") {
        const nextToAccountId = selectionId(detail.toAccountId ?? "");
        const nextFromAccountId = selectionId(detail.fromAccountId && selectionId(detail.fromAccountId) !== nextToAccountId
          ? detail.fromAccountId
          : detail.accountId);
        const fallbackTransferOption = (id: string, label?: string): AccountOption | null => {
          if (!id) return null;
          const existing = transferAccountList.find((opt) => opt.id === id)
            ?? (transferAccountSSOptions ?? []).find((opt) => opt.id === id && !opt.isHeader && !opt.isGroup) as AccountOption | undefined;
          if (existing) return existing;
          const text = (label ?? "").trim();
          return text ? { id, label: text } : null;
        };
        const transferExtras = [
          fallbackTransferOption(nextFromAccountId, detail.fromAccountName ?? detail.accountName),
          fallbackTransferOption(nextToAccountId, detail.toAccountName),
        ].filter((option): option is AccountOption => !!option);
        setLocalTransferAccountSSOpts((prev) => {
          return mergeSmartSelectOptions(prev ?? transferAccountSSOptions, transferExtras);
        });
        setTransferAccountList((prev) => mergeSmartSelectOptions(prev, transferExtras));
        setAccountId("");
        setCategoryId("");
        setFromAccountId(nextFromAccountId);
        setToAccountId(nextToAccountId);
        // 交易货币回填：原记录转出币种 ≠ 转出账户币种（转出侧落到别的币种子户）时选中它；
        // 一致时留空跟随账户币种。
        const editFromMeta = nextFromAccountId ? accountMetaById.get(nextFromAccountId) : undefined;
        const editFromAccountCurrency = normalizeCurrencyLabel(
          editFromMeta?.currency ?? (detail.currency ?? null),
        );
        const editRecordCurrency = normalizeCurrencyLabel(detail.currency || childCurrency(detail.fromAccountId || detail.accountId) || editFromAccountCurrency);
        setTransferTxCurrency(
          editRecordCurrency && editFromAccountCurrency && editRecordCurrency !== editFromAccountCurrency
            ? editRecordCurrency
            : "",
        );
        setTransferArrivalCurrency(nextToAccountId ? editTransferArrivalCurrency ?? "" : "");
        const editArrivalAmount = Number(detail.fundArrivalAmount);
        setTransferArrivalAmount(Number.isFinite(editArrivalAmount) && editArrivalAmount > 0 ? formatAmountDraft(editArrivalAmount) : "");
        setEditOriginalTransferAccounts({ fromAccountId: nextFromAccountId, toAccountId: nextToAccountId });
        setFromAccountIdEdited(true);
      } else {
        const nextAccountId = editAccountId;
        // 存款利息收入等「收入/支出落账账户不在下拉候选内」的记录（如定期存款账户），
        // 必须靠载荷里的账户名兜底补一个选项，否则编辑弹窗会带不出账户、显示为空。
        // 两个字段都要看：明细面板发 accountName，其它入口可能发 accountLabel。
        // 注意用 || 而不是 ??：明细面板会给 accountLabel 传空串 ""，?? 不会跳过空串。
        const accountLabelFallback = (detail.accountLabel || detail.accountName || "").trim();
        setLocalAccountSSOpts((prev) => {
          const extra = accountList.find((opt) => opt.id === nextAccountId);
          if (extra) {
            return mergeSmartSelectOptions(prev ?? accountSSOptions, [extra]);
          }
          if (nextAccountId && accountLabelFallback) {
            return mergeSmartSelectOptions(prev ?? accountSSOptions, [{ id: nextAccountId, label: accountLabelFallback }]);
          }
          return prev ?? accountSSOptions;
        });
        setAccountId(nextAccountId);
        setCategoryId(detail.categoryId ?? "");
        setDepositLotId(detail.depositSourceEntryId ?? "");
        setFromAccountId("");
        setToAccountId(detail.toAccountId ?? "");
        setEditOriginalTransferAccounts(null);
        setFromAccountIdEdited(false);
      }
    }

    window.addEventListener("mmh:transaction:edit", onOpenEdit as EventListener);
    return () => window.removeEventListener("mmh:transaction:edit", onOpenEdit as EventListener);
  }, [
    accountList,
    accountMetaById,
    accountSSOptions,
    defaultAccountId,
    childCurrency,
    selectionId,
    today,
    transferAccountList,
    transferAccountSSOptions,
    t,
  ]);

  useEffect(() => {
    if (!open || (txType !== "expense" && txType !== "income" && txType !== "transfer") || postedAtEdited) return;
    setPostedAt(toDateInputValue(date || today));
  }, [date, open, postedAtEdited, today, txType]);

  useEffect(() => {
    if (!open || txType !== "fx" || !editEntryId) return;
    let cancelled = false;
    fetch(`/api/v1/fx-conversions?entryId=${encodeURIComponent(editEntryId)}`)
      .then((response) => response.json())
      .then((data) => {
        if (cancelled || !data?.ok || !data.conversion) return;
        const conversion = data.conversion as {
          date?: string;
          fromAccountId?: string;
          toAccountId?: string;
          fromCurrency?: string;
          toCurrency?: string;
          fromAmount?: number;
          toAmount?: number;
          exchangeRate?: number;
          feeAmount?: number | null;
          note?: string | null;
        };
        setDate(conversion.date || today);
        setFromAccountId(conversion.fromAccountId ?? "");
        setToAccountId(conversion.toAccountId ?? "");
        const fromCurrencyLabel = normalizeCurrencyLabel(conversion.fromCurrency);
        const toCurrencyLabel = normalizeCurrencyLabel(conversion.toCurrency);
        // 方向以换入侧币种为准：外币 -> 本位币视为卖出，其余（本位币->外币、外币->外币）沿用购入表单。
        setFxDirection(toCurrencyLabel === baseCurrencyCode ? "sell" : "buy");
        setFxFromCurrencyDraft(fromCurrencyLabel);
        setFxToCurrencyDraft(toCurrencyLabel);
        setAmount(formatFxAmount(Number(conversion.fromAmount ?? 0)));
        setFxToAmount(formatFxAmount(Number(conversion.toAmount ?? 0)));
        setFxRate(formatFxRate(Number(conversion.exchangeRate ?? 0)));
        setFxFeeAmount(conversion.feeAmount == null ? "" : formatFxAmount(Number(conversion.feeAmount)));
        setNote(conversion.note ?? "");
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [editEntryId, open, today, txType]);

  useEffect(() => {
    if (!open || txType === "fx" || txType === "investment") return;
    focusAmountInput();
  }, [open, txType]);

  useEffect(() => {
    if (!open || !isCreditCardAccount || txType !== "transfer") return;
    if (fromAccountIdEdited || !toAccountId) return;
    if (accountMetaById.get(toAccountId)?.kind !== "bank_credit") return;
    fetch(`/api/v1/fund/last-repay-account?accountId=${encodeURIComponent(toAccountId)}`)
      .then(r => r.json())
      .then(d => {
        if (d.ok && d.repayAccountId) setFromAccountId(selectionId(d.repayAccountId));
      })
      .catch(() => {});
  }, [accountMetaById, open, isCreditCardAccount, txType, toAccountId, fromAccountIdEdited, selectionId]);

  function currentFinanceRefreshDetail(): FinanceDataChangedDetail {
    const original = editOriginalRef.current;
    const accountIds = txType === "transfer" || txType === "fx"
      ? compactIds([fromAccountId, toAccountId, original?.fromAccountId, original?.toAccountId])
      : txType === "investment"
        ? compactIds([accountId, fromAccountId, toAccountId, defaultAccountId])
        : compactIds([
            accountId,
            toAccountId,
            defaultAccountId,
            original?.accountId,
            original?.toAccountId,
            txType === "advance" ? advanceAccountId : "",
            original?.advanceAccountId,
            fixedAssetLinked ? fixedAssetAccountId : "",
          ]);

    // A save only skips the heavy refresh when editing an existing record and
    // every balance-affecting field (type, amount, date, accounts) is unchanged.
    // 金额格 = 实付 = 落库 amount，券包另记 voucherAmount、不进这条比较。
    const currentStoredAmount = dialogAmountToStoredAmount(txType, amount);
    const beforeImpact = original
      ? {
          date: dateInputToUtcDate(original.date),
          postedAt: original.postedAt ? dateInputToUtcDate(original.postedAt) : dateInputToUtcDate(original.date),
          type: original.type,
          amount: original.amountStored,
          accountId: original.type === "transfer" || original.type === "fx"
            ? original.fromAccountId
            : original.accountId,
          toAccountId: original.type === "advance" ? original.advanceAccountId : original.toAccountId,
        }
      : null;
    const afterImpact = {
      date: dateInputToUtcDate(date),
      postedAt: dateInputToUtcDate(postedAt || date),
      type: txType,
      amount: currentStoredAmount,
      accountId: txType === "transfer" || txType === "fx" ? fromAccountId : accountId,
      toAccountId: txType === "advance" ? advanceAccountId : toAccountId,
    };
    const balanceChanged = !editEntryId || !beforeImpact
      ? true
      : classifyTransactionEditImpact(beforeImpact, afterImpact).balance;
    const balanceAccountIds = beforeImpact && isTransferCounterpartyOnlyBalanceChange(beforeImpact, afterImpact)
      ? compactIds([original?.toAccountId, toAccountId])
      : beforeImpact && isPostingAccountOnlyBalanceChange(beforeImpact, afterImpact)
        ? compactIds([beforeImpact.accountId, afterImpact.accountId])
        : undefined;
    // 编辑前后的账户集合：明细页据此判断这一行还在不在当前视图的账户范围内
    // （还在就只需就地换账户名，不必重取整份明细）。
    const accountScope = beforeImpact
      ? {
          before: compactIds([beforeImpact.accountId, beforeImpact.toAccountId]),
          after: compactIds([afterImpact.accountId, afterImpact.toAccountId]),
        }
      : undefined;

    return {
      reason: "transaction-save",
      accountIds: accountIds.length > 0 ? accountIds : undefined,
      balanceAccountIds: balanceAccountIds?.length ? balanceAccountIds : undefined,
      accountScope: accountScope && accountScope.before.length > 0 && accountScope.after.length > 0
        ? accountScope
        : undefined,
      entryIds: editEntryId ? [editEntryId] : undefined,
      balanceChanged,
    };
  }

  function optimisticRowUpdate() {
    if (!editEntryId || !editOriginalRef.current) return null;
    const original = editOriginalRef.current;
    // 入账币种/入账金额改了：目标子户或到账金额可能变化，不做乐观行补丁，交给服务端落库后重取。
    if (txType === "transfer") {
      const nextArrivalAmountRaw = showTransferArrivalAmount ? parseMoneyDraft(transferArrivalAmount) : 0;
      const nextArrivalStored = showTransferArrivalAmount
        && effectiveTransferArrivalCurrency !== transferFromCurrency
        && nextArrivalAmountRaw > 0
        ? Math.round(nextArrivalAmountRaw * 100) / 100
        : null;
      const originalArrivalStored = original.fundArrivalAmount == null
        ? null
        : Math.abs(Number(original.fundArrivalAmount));
      const arrivalCurrencyChanged = showTransferArrival
        && normalizeCurrencyLabel(original.arrivalCurrency) !== effectiveTransferArrivalCurrency;
      if (arrivalCurrencyChanged
        || Math.abs((originalArrivalStored ?? 0) - (nextArrivalStored ?? 0)) >= 0.005) {
        return null;
      }
    }
    // 收入 ↔ 支出互换仍是同一条流水：只改 type 与金额符号，行位置、所属账户、
    // 结果集成员都没变，必须照常走「先改界面、后台写库」。以前这里一刀切
    // `original.type !== txType` 就 return null，于是改一个类型既不乐观补丁、
    // 也不上报 editFields，前端退化成「等服务端 + 整份重取」——「全部收支」
    // 两万行按 5000 一块重拉，用户点一次保存要等二十几秒。
    const incomeExpenseSwap = (original.type === "income" || original.type === "expense")
      && (txType === "income" || txType === "expense");
    if (!["expense", "income", "advance", "transfer"].includes(txType)
      || (original.type !== txType && !incomeExpenseSwap)) return null;
    // 金额格填的是实付，落库 amount 也是实付；券包单独一格，不参与金额比较
    // （这里以前把券包加回来，带券包的支出改个备注都会被误判成「改金额」）。
    const currentAmount = dialogAmountToStoredAmount(txType, amount);
    const dateChanged = original.date !== date;
    const amountChanged = txType === "transfer"
      ? Math.abs(Math.abs(original.amountStored) - Math.abs(currentAmount)) >= 0.005
      : (txType === "expense" || txType === "income")
        && Math.abs(original.amountStored - currentAmount) >= 0.005;
    const transferCounterpartyChanged = txType === "transfer"
      && transactionEditTransferCounterpartyChanged(
        original,
        { fromAccountId, toAccountId },
      );
    const accountsUnchanged = transactionEditAccountScopeUnchanged(
      txType,
      original,
      txType === "transfer"
        ? { fromAccountId, toAccountId }
        : { accountId },
    );
    const impactBefore = {
      date: original.date,
      postedAt: original.postedAt,
      type: original.type,
      amount: original.amountStored,
      accountId: original.type === "transfer" || original.type === "fx"
        ? original.fromAccountId ?? original.accountId
        : original.accountId,
      toAccountId: original.type === "advance" ? original.advanceAccountId : original.toAccountId,
    };
    const impactAfter = {
      date: dateInputToUtcDate(date),
      postedAt: dateInputToUtcDate(postedAt || date),
      type: txType,
      amount: currentAmount,
      accountId: txType === "transfer" || txType === "fx" ? fromAccountId : accountId,
      toAccountId: txType === "advance" ? advanceAccountId : toAccountId,
    };
    const safeTransferCounterpartyEdit = transferCounterpartyChanged
      && isTransferCounterpartyOnlyBalanceChange(impactBefore, impactAfter);
    // 只换本行记账账户（支出 / 收入 / 代付换资金账户，或转账 A→B 改成 C→B）：
    // 与只换转账对方账户对称，行还在原地，只是「账户」那一列换了值，可以在本行
    // 就地补丁；明细页按当前视图范围决定是就地换账户名还是重取。
    const safePostingAccountEdit = !accountsUnchanged
      && isPostingAccountOnlyBalanceChange(impactBefore, impactAfter);
    if (!accountsUnchanged && !safeTransferCounterpartyEdit && !safePostingAccountEdit) return null;
    if (txType === "advance" && (original.advanceAccountId ?? "") !== advanceAccountId) return null;
    // 多币种信用卡父卡只是选择入口，服务端按入账币种落到子卡，行上的 accountId
    // 不能直接补成父卡 ID，交给落库后的服务端结果。
    if (safePostingAccountEdit) {
      const targetAccountId = txType === "transfer" ? fromAccountId : accountId;
      if (accountMetaById.get(targetAccountId)?.isAggregate === true) return null;
    }

    const editImpact = classifyTransactionEditImpact(impactBefore, impactAfter);

    const patch: Record<string, unknown> = {
      date: dateInputToUtcDate(date)?.toISOString() ?? null,
      postedAt: dateInputToUtcDate(postedAt || date)?.toISOString() ?? null,
    };
    // 类型翻转必须一起补到行上：收入/支出的标签、金额符号、颜色都读它。
    if (original.type !== txType) patch.type = txType;
    if (txType === "transfer") {
      if (editNoteScopeRef.current === "toNote") patch.toNote = note || null;
      else patch.note = note || null;
      patch.toNote = note || null;
    } else {
      patch.note = note || null;
    }
    if (txType === "expense" || txType === "income" || txType === "advance") {
      const selectedCategory = categoryList.find((category) => category.id === categoryId)
        ?? (editCategoryFallback?.id === categoryId ? editCategoryFallback : null);
      patch.categoryId = categoryId || null;
      patch.categoryName = selectedCategory ? getCategoryLeafName(selectedCategory.label) : null;
    }
    if (txType === "expense" || txType === "income" || txType === "transfer") {
      const selectedCounterparty = incomeExpenseInstitutionOptions.find(
        (institution) => institution.id === counterpartyInstitutionId,
      );
      patch.counterpartyInstitutionId = counterpartyInstitutionId || null;
      patch.counterpartyInstitutionName = selectedCounterparty?.name ?? null;
    }
    if (safeTransferCounterpartyEdit) {
      const selectedToAccount = transferAccountList.find((option) => option.id === toAccountId)
        ?? accountList.find((option) => option.id === toAccountId);
      patch.toAccountId = toAccountId || null;
      patch.toAccountName = selectedToAccount?.label ?? null;
    }
    if (safePostingAccountEdit) {
      const nextAccountId = txType === "transfer" ? fromAccountId : accountId;
      const selectedAccount = (txType === "transfer" ? transferAccountList : accountList)
        .find((option) => option.id === nextAccountId)
        ?? accountList.find((option) => option.id === nextAccountId)
        ?? transferAccountList.find((option) => option.id === nextAccountId);
      patch.accountId = nextAccountId || null;
      patch.accountName = selectedAccount?.name ?? selectedAccount?.label ?? null;
    }
    if (txType === "expense") {
      const voucher = Math.abs(parseMoneyDraft(voucherAmount));
      patch.voucherAmount = voucher > 0 ? voucher : null;
      patch.locationId = locationId || null;
      const merchant = ((localNestedFieldData ?? nestedFieldData)?.merchantId ?? [])
        .find((item) => item.id === locationId);
      patch.locationName = (merchant as { name?: string; shortName?: string | null } | undefined)?.shortName?.trim()
        || merchant?.name
        || null;
    } else if (txType === "income") {
      // 支出→收入：券包只属于支出，服务端会清零，界面这一行也同步清掉。
      patch.voucherAmount = null;
    }
    patch.entryTags = selectedTagIds.map((tagId) => {
      const tag = tagList.find((item) => item.id === tagId);
      return {
        tagId,
        Tag: tag ? { name: tag.name, color: tag.color ?? "" } : null,
      };
    });
    const balanceAccountId = accountId;
    const balanceAccount = accountMetaById.get(balanceAccountId);
    const amountCanBeRecalculated = (txType === "expense" || txType === "income")
      && !original.originalCurrency
      && !fxPostingV2
      && !txCurrency
      && !fixedAssetLinked
      && !fixedAssetAccountId
      && !createInstallment
      && (!original.currency || !balanceAccount?.currency || normalizeCurrencyLabel(original.currency) === normalizeCurrencyLabel(balanceAccount.currency));
    if (amountChanged && !amountCanBeRecalculated) return null;
    if (amountChanged && amountCanBeRecalculated) patch.amount = currentAmount;
    const balanceContext = amountChanged && amountCanBeRecalculated && !dateChanged
      ? {
          accountId: balanceAccountId,
          accountKind: balanceAccount?.kind ?? null,
          todayKey: todayDateBusinessYmd(),
        }
      : undefined;
    if (editImpact.balance && !balanceContext && !safeTransferCounterpartyEdit && !safePostingAccountEdit) {
      patch.runningBalance = null;
    }
    // 这次编辑到底动了哪些维度：交给明细页用同一张表判断要不要重取，
    // 不再用「有没有动余额」一刀切（金额只动余额，不动行集合与顺序）。
    const changedFields: EntryEditField[] = [];
    if (original.type !== txType) changedFields.push("type");
    if (amountChanged) changedFields.push("amount");
    if (dateChanged) changedFields.push("date");
    else if (original.postedAt && postedAt
      && (dateInputToUtcDate(original.postedAt)?.getTime() ?? null) !== (dateInputToUtcDate(postedAt)?.getTime() ?? null)) {
      changedFields.push("postedAt");
    }
    if (transferCounterpartyChanged) changedFields.push("transferCounterparty");
    if (safePostingAccountEdit) changedFields.push("account");
    if (["expense", "income", "advance"].includes(txType)
      && String(original.categoryId ?? "") !== String(categoryId ?? "")) changedFields.push("category");
    if (["expense", "income", "transfer"].includes(txType)
      && String(original.counterpartyInstitutionId ?? "") !== String(counterpartyInstitutionId ?? "")) {
      changedFields.push("counterparty");
    }
    const originalTagIds = Array.from(new Set((original.tagIds ?? []).map(String))).sort();
    const nextTagIds = Array.from(new Set(selectedTagIds.map(String))).sort();
    if (originalTagIds.length !== nextTagIds.length
      || originalTagIds.some((tagId, index) => tagId !== nextTagIds[index])) {
      changedFields.push("tags");
    }
    if ((note ?? "") !== (original.note ?? "")) changedFields.push("note");
    if (txType === "expense"
      && String(original.locationId ?? "") !== String(locationId ?? "")) changedFields.push("location");
    return {
      patch,
      balanceContext,
      changedFields,
    };
  }

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (submitting) return;
    if (initialAdvance) {
      if (!advanceAccountOptions.some(option => option.id === advanceAccountId)) {
        window.alert(t("reimburse.alert.advanceAccountRequired"));
        return;
      }
      if (!(parseMoneyDraft(amount) > 0)) {
        window.alert(t("reimburse.alert.itemAmountInvalid"));
        return;
      }
    }

    if (openSpecialTransferTargetIfNeeded()) return;

    if (editEntryId && editEntryOriginalType === "investment" && txType !== "investment" && editEntryHasFundDetail) {
      const confirmed = await showConfirmDialog({
        title: t("txForm.fundDetailTitle"),
        message: t("txForm.fundDetailMessage"),
      });
      if (!confirmed) {
        const formData = new FormData(e.currentTarget);
        formData.set("type", txType);
        formData.set("date", date);
        if (txType === "expense" || txType === "income" || txType === "transfer" || txType === "combined_repay") formData.set("postedAt", postedAt);
        formData.set("amount", String(dialogAmountToStoredAmount(txType, amount)));
        // 默认一个备注：note 与 toNote 同值。
        // 例外——在转账的对方账户里编辑时，备注只写第二备注，第一备注由服务端保留原值。
        const toNoteOnly = txType === "transfer" && editNoteScopeRef.current === "toNote";
        formData.set("noteScope", toNoteOnly ? "toNote" : "");
        formData.set("note", toNoteOnly ? "" : note);
        formData.set("toNote", txType === "transfer" ? note : "");
        formData.set("entryId", editEntryId);
        formData.set("keepFundDetail", "true");
        setSubmitting(true);
        try {
          const optimisticUpdate = optimisticRowUpdate();
          const res = await runDetailMutation({
            entryId: editEntryId,
            optimisticPatch: optimisticUpdate?.patch,
            balanceContext: optimisticUpdate?.balanceContext,
            persist: () => (editAction ?? action)(formData),
          });
          if (!res.ok) {
            window.alert(res.error);
            return;
          }
          requestAnimationFrame(() => {
            const refreshDetail = currentFinanceRefreshDetail();
            refreshDetail.balances = res.balances;
            if (optimisticUpdate) {
              refreshDetail.editFields = optimisticUpdate.changedFields;
              refreshDetail.rowEditPatch = optimisticUpdate.patch;
            }
            recordRecentAccounts(refreshDetail.accountIds ?? []);
            dispatchFinanceDataChanged(refreshDetail);
          });
          resetDraft();
        } catch (err) {
          window.alert(String(err));
        } finally {
          setSubmitting(false);
        }
        return;
      }
    }

    const shouldLinkFixedAsset = txType === "expense" && (fixedAssetLinked || Boolean(fixedAssetAccountId));
    if (shouldLinkFixedAsset && !fixedAssetAccountId) {
      window.alert(t("txForm.alert.selectFixedAssetAccount"));
      return;
    }

    // Required account validation: transfers need both a source and a
    // destination account; income/expense/advance need a posting account.
    if (txType === "transfer") {
      if (!fromAccountId) {
        window.alert(t("txForm.alert.selectTransferFromAccount"));
        return;
      }
      if (!toAccountId) {
        window.alert(t("txForm.alert.selectTransferToAccount"));
        return;
      }
    } else if ((txType === "income" || txType === "expense" || txType === "advance") && !accountId) {
      window.alert(t("txForm.alert.selectAccount"));
      return;
    }

    // 关闭多币种的资金账户不允许非本币收支（服务端同样会拒绝，这里先拦一道）。
    if ((txPostingIsForeign || txIncomeIsForeign) && accountId) {
      const postingMeta = accountMetaById.get(accountId);
      if (supportsMultiCurrencyHierarchy(postingMeta?.kind) && postingMeta?.allowForeignCurrency === false) {
        window.alert(t("txForm.alert.multiCurrencyDisabled"));
        return;
      }
    }

    // 合并还款：被还款账户 + 最多三行资金账户，各行金额必须为正，且与券包相加等于还款金额。
    if (txType === "combined_repay") {
      if (!repayAccountId) {
        window.alert(t("txForm.repayAccountRequired"));
        return;
      }
      if (combinedRepayMissingAccountIndex >= 0) {
        window.alert(t("txForm.repayRowAccountRequired", { index: combinedRepayMissingAccountIndex + 1 }));
        return;
      }
      const rows = combinedRepayRows.filter((row) => row.accountId);
      if (rows.length === 0 || rows.some((row) => !(Math.abs(parseMoneyDraft(row.amount)) > 0))) {
        window.alert(t("txForm.repayRowAmountInvalid"));
        return;
      }
      if (rows.some((row) => row.accountId === repayAccountId)
        || new Set(rows.map((row) => row.accountId)).size !== rows.length) {
        window.alert(t("txForm.repayRowDuplicate"));
        return;
      }
      const total = Math.abs(parseMoneyDraft(amount));
      const netTotal = Math.max(0, Math.round((total - combinedRepayVoucher) * 100) / 100);
      const allocated = rows.reduce((sum, row) => sum + Math.abs(parseMoneyDraft(row.amount)), 0);
      if (!(netTotal > 0) || Math.abs(Math.round((netTotal - allocated) * 100) / 100) > 0.005) {
        window.alert(t("txForm.repayRowsMismatch"));
        return;
      }
      // 关闭多币种的账户不接受非本币资金账户还款（服务端同样会拒绝）。
      const repayTargetMeta = accountMetaById.get(repayAccountId);
      if (supportsMultiCurrencyHierarchy(repayTargetMeta?.kind) && repayTargetMeta?.allowForeignCurrency === false) {
        const targetCurrency = normalizeCurrencyLabel(repayTargetMeta.currency);
        const hasForeignRow = rows.some((row) => (
          normalizeCurrencyLabel(accountMetaById.get(row.accountId)?.currency) !== targetCurrency
        ));
        if (hasForeignRow) {
          window.alert(t("txForm.alert.multiCurrencyDisabled"));
          return;
        }
      }
    }

    // 转账入账侧统一解析（2026-12-22 用户裁定，统一信用卡与父账户两套多币种逻辑）：
    // 目标账户支持多币种且未关闭时，入账币种由转账界面的币种选择决定，服务端按它解析/
    // 懒升级币种子户并落 fundArrivalAmount；关闭多币种或非多币种账户的跨币种转入直接拦下。
    // 交易货币（转出侧）：转出账户多币种且开启时可改，随 fromCurrency 一并提交，
    // 服务端按它把转出侧（含信用卡父卡）解析/懒升级到对应币种子户。
    let transferToAccountId = toAccountId;
    let transferArrivalCurrencyPayload = "";
    let transferArrivalAmountPayload = "";
    let transferFromCurrencyPayload = "";
    if (txType === "transfer" && fromAccountId && toAccountId) {
      const fromMeta = accountMetaById.get(fromAccountId);
      const toMeta = accountMetaById.get(toAccountId);
      const fromCurrency = normalizeCurrencyLabel(fromMeta?.currency);
      const toCurrency = normalizeCurrencyLabel(toMeta?.currency);
      const fromSupportsMultiCurrency = supportsMultiCurrencyHierarchy(fromMeta?.kind);
      const fromMultiCurrencyEnabled = fromSupportsMultiCurrency && fromMeta?.allowForeignCurrency !== false;
      const toSupportsMultiCurrency = supportsMultiCurrencyHierarchy(toMeta?.kind);
      const toMultiCurrencyEnabled = toSupportsMultiCurrency && toMeta?.allowForeignCurrency !== false;
      if (fromMeta && toMeta) {
        // 交易货币（转出侧）显式选择时提交；空值 = 跟随转出账户币种。
        const selectedTxCurrency = normalizeOptionalCurrency(transferTxCurrency);
        if (selectedTxCurrency && selectedTxCurrency !== fromCurrency && fromMultiCurrencyEnabled) {
          transferFromCurrencyPayload = selectedTxCurrency;
        }
        if (toSupportsMultiCurrency && !toMultiCurrencyEnabled) {
          // 关闭多币种的资金账户拒绝任何跨币种转入（服务端同样会拒绝）。
          if (fromCurrency !== toCurrency) {
            window.alert(t("txForm.alert.multiCurrencyDisabled"));
            return;
          }
        } else if (toMultiCurrencyEnabled) {
          // 交易货币（转出侧）显式选择后，跨币种判断按它算（不是转出账户默认币种）。
          const effectiveFromCurrency = transferFromCurrencyPayload || fromCurrency;
          // 入账币种不可改（任一侧单币种且入账账户非信用卡）时 effectiveTransferArrivalCurrency
          // 已锁定为入账账户币种，这里统一按它提交。
          const arrivalCurrency = effectiveTransferArrivalCurrency;
          transferArrivalCurrencyPayload = arrivalCurrency;
          // 多币种非信用卡之间转账：金额按交易币种从两边对应币种子户直接划转，不涉及换汇。
          if (arrivalCurrency !== effectiveFromCurrency && !transferPostsInTransactionCurrency) {
            const paidValue = parseMoneyDraft(amount);
            if (showTransferArrivalAmount) {
              // 入账币种 ≠ 转出币种时，实付与入账金额都必须是正数：缺任何一个无法
              // 确定两边的账（2026-12-21 用户裁定），不能静默按汇率折算。
              const arrivalValue = parseMoneyDraft(transferArrivalAmount);
              if (!(paidValue > 0) || !(arrivalValue > 0)) {
                window.alert(t("txForm.alert.crossCurrencyAmountsRequired", { fromCurrency: effectiveFromCurrency, arrivalCurrency }));
                return;
              }
              transferArrivalAmountPayload = String(Math.round(arrivalValue * 100) / 100);
            } else if (!(paidValue > 0)) {
              // 入账币种锁定且不显示入账金额：跨币种入账金额交给服务端按汇率折算。
              window.alert(t("txForm.alert.crossCurrencyAmountsRequired", { fromCurrency: effectiveFromCurrency, arrivalCurrency }));
              return;
            }
          }
        } else if (fromCurrency !== toCurrency) {
          // 非多币种账户（存款/投资/往来款等）不支持跨币种普通转账；服务端同样会拒绝。
          window.alert(t("txForm.alert.transferCurrencyMismatch"));
          return;
        }
      }
    }

    // 存款账户落账的分类白名单（2026-09-18）：收入只允许利息收入类，
    // 支出只允许利息支出/手续费类。其余分类请挂在普通资金账户上。
    if ((txType === "income" || txType === "expense") && accountId) {
      const selected = accountList.find((option) => option.id === accountId);
      const selectedCategory = categoryList.find((category) => category.id === categoryId);
      const selectedCategoryName = getCategoryLeafName(selectedCategory?.label ?? "");
      if (isDepositAccount(selected ?? null) && !isDepositPostingCategoryAllowed(selectedCategoryName, txType)) {
        window.alert(t("txForm.alert.depositCategoryRestricted"));
        return;
      }
      if (txType === "income" && isDepositAccount(selected ?? null) && !depositLotId) {
        window.alert(depositLotsLoading ? t("txForm.alert.loadingDepositLot") : t("txForm.alert.selectDepositLot"));
        return;
      }
    }

    if (txType === "fx") {
      const fromValue = parseMoneyDraft(amount);
      const toValue = parseMoneyDraft(fxToAmount);
      const feeValue = String(fxFeeAmount ?? "").trim() ? parseMoneyDraft(fxFeeAmount) : null;
      if (!fromAccountId) {
        window.alert(t("txForm.alert.selectFromAccount"));
        return;
      }
      if (!isFxAccountKind(accountMetaById.get(fromAccountId)?.kind)) {
        window.alert(t("txForm.alert.fromAccountFundOnly"));
        return;
      }
      if (fxDirection === "sell" && !isForeignCurrency(accountMetaById.get(fromAccountId)?.currency, baseCurrencyCode)) {
        window.alert(t("txForm.alert.sellFromAccountForeignOnly"));
        return;
      }
      if (toAccountId && fromAccountId === toAccountId) {
        window.alert(t("txForm.alert.accountsSame"));
        return;
      }
      if (fxDirection === "buy") {
        if (toAccountId && !isForeignCurrency(accountMetaById.get(toAccountId)?.currency, baseCurrencyCode)) {
          window.alert(t("txForm.alert.toAccountForeignOnly"));
          return;
        }
        if (!toAccountId && !isForeignCurrency(fxToCurrencyDraft, baseCurrencyCode)) {
          window.alert(t("txForm.alert.toCurrencyForeignOnly"));
          return;
        }
      } else {
        if (toAccountId && isForeignCurrency(accountMetaById.get(toAccountId)?.currency, baseCurrencyCode)) {
          window.alert(t("txForm.alert.sellToAccountBaseOnly"));
          return;
        }
      }
      if (fxFromCurrency === fxToCurrency) {
        window.alert(t("txForm.alert.sameCurrencyUseTransfer"));
        return;
      }
      if (fromValue <= 0 || toValue <= 0) {
        window.alert(t("txForm.alert.amountsPositive"));
        return;
      }
      if (feeValue != null && feeValue <= 0) {
        window.alert(t("txForm.alert.feePositiveOrEmpty"));
        return;
      }
      const keepOpenForRepeatFx = submitModeRef.current === "repeat" && !editEntryId;
      const repeatSnapshotFx = keepOpenForRepeatFx ? captureRepeatDraftSnapshot() : null;
      setSubmitting(true);
      if (!keepOpenForRepeatFx) setOpen(false);
      setSubmitting(false);
      if (keepOpenForRepeatFx) {
        // 保存并再记一笔：表单立刻换到下一笔，写库交给后台；不占用下一笔的提交状态。
        submitModeRef.current = "close";
        repeatDraft();
      }
      let fxAttachmentEntryId: string | null = null;
      const fxSteps: BackgroundCommitStep[] = [
        {
          label: t("liabilityShell.saving"),
          run: async () => {
            const res = await fetch("/api/v1/fx-conversions", {
              method: editEntryId ? "PATCH" : "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                entryId: editEntryId,
                date,
                fromAccountId,
                toAccountId,
                toCurrency: fxToCurrencyDraft,
                fromAmount: fromValue,
                toAmount: toValue,
                exchangeRate: fxComputedRate,
                feeAmount: feeValue,
                note,
              }),
            });
            const data = await res.json().catch(() => null);
            if (!res.ok || !data?.ok) {
              return { ok: false, error: data?.error ?? t("txForm.alert.fxSaveFailed") };
            }
            fxAttachmentEntryId = editEntryId || data?.entries?.fromEntry?.id || data?.conversion?.fromEntryId || null;
            return { ok: true };
          },
        },
      ];
      const fxAttachmentFiles = pendingAttachmentFiles;
      if (fxAttachmentFiles.length > 0) {
        fxSteps.push({
          label: t("attachments.uploading"),
          run: async () => {
            if (!fxAttachmentEntryId) return { ok: true };
            try {
              await uploadEntryAttachmentFiles(fxAttachmentEntryId, fxAttachmentFiles);
            } catch (attachmentError) {
              showToast({
                message: t("attachments.saveAfterCreateFailed", {
                  reason: attachmentError instanceof Error ? attachmentError.message : t("attachments.uploadFailed"),
                }),
                tone: "error",
                duration: 9000,
              });
            }
            return { ok: true };
          },
        });
      }
      runBackgroundCommit({
        id: `transaction-fx-save:${editEntryId ?? `new:${Date.now()}`}`,
        title: t("entry.kind.fx"),
        steps: fxSteps,
        successLabel: t("backgroundTask.done"),
        onSuccess: () => {
          submitModeRef.current = "close";
          if (requestId) {
            window.dispatchEvent(new CustomEvent(editEntryId ? "mmh:transaction:edit:success" : "mmh:create-transaction:success", { detail: { requestId } }));
          }
          void notifySettingsDataChanged({ scope: "accounts", reason: "fx:auto-account", prefetch: true });
          requestAnimationFrame(() => {
            const refreshDetail = currentFinanceRefreshDetail();
            recordRecentAccounts(refreshDetail.accountIds ?? []);
            dispatchFinanceDataChanged(refreshDetail);
          });
          if (!keepOpenForRepeatFx) resetDraft();
        },
        onFailure: (errorCode) => {
          submitModeRef.current = "close";
          showToast({
            message: `${t("txForm.alert.fxSaveFailed")}：${errorCode || t("txForm.alert.fxSaveFailed")}`,
            tone: "error",
            duration: 9000,
          });
          if (keepOpenForRepeatFx) {
            if (repeatSnapshotFx && !amountValueRef.current.trim()) restoreRepeatDraftSnapshot(repeatSnapshotFx);
            return;
          }
          setOpen(true);
        },
      });
      return;
    }

    let formData: FormData;
    if (txType === "investment") {
      formData = new FormData(e.currentTarget);
      formData.set("type", "investment");
      formData.set("date", date);
      formData.set("amount", amount);
      formData.set("note", note);
      formData.set("toNote", "");
      formData.set("counterpartyInstitutionId", counterpartyInstitutionId);
      if (editEntryId) formData.set("entryId", editEntryId);
    } else {
      formData = new FormData();
      formData.set("type", txType);
      formData.set("date", date);
      if (txType === "expense" || txType === "income" || txType === "transfer" || txType === "combined_repay") formData.set("postedAt", postedAt);
      formData.set("amount", String(dialogAmountToStoredAmount(txType, amount)));
      // 券 / 包抵扣：支出 / 转账 / 代付 / 合并还款页签有该字段。
      if (txType === "expense" || txType === "transfer" || txType === "advance") {
        formData.set("voucherAmount", voucherAmount);
      }
      // 合并还款的券包是按资金账户分行填的，落账用各行合计。
      if (txType === "combined_repay") {
        formData.set("voucherAmount", String(Math.round(combinedRepayVoucher * 100) / 100));
      }
      // 默认一个备注：note 与 toNote 同值。
      // 例外——在转账的对方账户里编辑时，备注只写第二备注，第一备注由服务端保留原值。
      const toNoteOnly = txType === "transfer" && editNoteScopeRef.current === "toNote";
      formData.set("noteScope", toNoteOnly ? "toNote" : "");
      formData.set("note", toNoteOnly ? "" : note);
      formData.set("toNote", txType === "transfer" ? note : "");
      formData.set("counterpartyInstitutionId", counterpartyInstitutionId);
      if (editEntryId) formData.set("entryId", editEntryId);
      if (txType === "transfer") {
        formData.set("fromAccountId", fromAccountId);
        // 交易货币（转出侧）：显式选择时提交，服务端按它解析/懒升级转出币种子户。
        if (transferFromCurrencyPayload) formData.set("fromCurrency", transferFromCurrencyPayload);
        // 外币转账可能刚自动建了币种子账户，落账要用子账户 id。
        formData.set("toAccountId", transferToAccountId);
        if (transferArrivalCurrencyPayload) formData.set("arrivalCurrency", transferArrivalCurrencyPayload);
        if (transferArrivalAmountPayload) formData.set("fundArrivalAmount", transferArrivalAmountPayload);
        if (showDepositLotSelect) formData.set("depositSourceEntryId", depositLotId);
        } else if (txType === "income") {
          formData.set("accountId", accountId);
          formData.set("categoryId", categoryId);
          formData.set("depositSourceEntryId", depositLotId);
          if (toAccountId) formData.set("toAccountId", toAccountId);
          // 多币种账户收入可选交易货币；未显式选择时由服务端跟随账户/存单币种。
          const normalizedIncomeCurrency = normalizeOptionalCurrency(txCurrency ? effectiveTxCurrency : "");
          if (normalizedIncomeCurrency) formData.set("currency", normalizedIncomeCurrency);
        } else if (txType === "advance") {
          formData.set("accountId", accountId);
          if (advanceCard) formData.set("currency", effectiveTxCurrency);
          formData.set("categoryId", categoryId);
          formData.set("counterpartyInstitutionId", counterpartyInstitutionId);
          formData.set("advanceAccountId", advanceAccountId);
        } else if (txType === "combined_repay") {
          formData.set("toAccountId", repayAccountId);
          // 编辑：汇总行 id 是伪造的，服务端按批次 id 找整组。
          if (editEntryId && repayGroupId) formData.set("repayGroupId", repayGroupId);
          formData.set(
            "combinedRepayRows",
            JSON.stringify(
              combinedRepayRows
                .filter((row) => row.accountId)
                .map((row) => ({ accountId: row.accountId, amount: Math.abs(parseMoneyDraft(row.amount)) })),
            ),
          );
        } else {
          formData.set("accountId", accountId);
          formData.set("categoryId", categoryId);
          const normalizedTxCurrency = normalizeOptionalCurrency(effectiveTxCurrency);
          if (txPostingIsForeign && normalizedTxCurrency) {
            if (fxPostingV2 && selectedAccountIsCreditCard) {
              // 信用卡本币入账：本币入账金额留空 = 没有用本币入账，仍按原币落账
              // （currency=USD, amount=-30）；填了才切换成「本币入账 + 原币事实」：
              // amount = 入账金额，原币/原金额进 originalCurrency/originalAmount（2026-12-21 用户口径）。
              // 支出允许填负数表示退款（正数=流出，负数=流入/退款）：落库 amount /
              // originalAmount 取相反数（负=消费，正=退款），本币入账金额方向跟随实付金额。
              const localValue = parseMoneyDraft(localAmount);
              const originalValue = parseMoneyDraft(amount);
              if (originalValue === 0) {
                window.alert(t("txForm.alert.invalidAmount"));
                return;
              }
              const direction = originalValue < 0 ? -1 : 1;
              if (localValue !== 0) {
                formData.set("amount", String(-(Math.abs(localValue) * direction)));
                formData.set("currency", "");
                formData.set("originalCurrency", normalizedTxCurrency);
                formData.set("originalAmount", String(-originalValue));
              } else {
                formData.set("amount", String(-originalValue));
                formData.set("currency", normalizedTxCurrency);
                formData.set("originalCurrency", "");
                formData.set("originalAmount", "");
              }
            } else {
              // 非信用卡外币支出（以及未迁移的旧行）：没有本币入账环节，直接按所选原币落账。
              formData.set("currency", normalizedTxCurrency);
            }
          } else {
            // Explicitly reset to the posting account's currency on edit;
            // the server treats an empty value as "use account currency".
            formData.set("currency", "");
          }
          if (shouldLinkFixedAsset) {
            formData.set("fixedAssetAccountId", fixedAssetAccountId);
            if (fixedAssetAssetId) formData.set("fixedAssetAssetId", fixedAssetAssetId);
          }
          formData.set("locationId", locationId);
      }
      formData.set("tagIds", JSON.stringify(selectedTagIds));
      if (txType === "expense" && createInstallment && !installmentLocked) {
        // 逐期本金可改，但确认时合计必须等于分期金额（用户 2026-11-24 口径）。
        if (installmentPrincipalCheck?.edited) {
          if (!installmentPrincipalCheck.balanced) {
            window.alert(t("txForm.alert.installmentPrincipalsMismatch", {
              sum: installmentPrincipalCheck.sum.toFixed(2),
              target: installmentPrincipalCheck.target.toFixed(2),
            }));
            return;
          }
          formData.set("installmentPrincipals", JSON.stringify(installmentPrincipalCheck.schedule));
        }
        formData.set("createInstallment", "true");
        formData.set("installmentAmount", installmentAmount);
        formData.set("installmentTotal", installmentTotal);
        formData.set("installmentRateType", installmentRateType);
        formData.set("installmentRate", installmentRate);
      }
    }
    // 「最近使用」按这次保存用到的分类记：编辑旧记录时入账日期不会前移，只靠服务端
    // 按 TxRecord.date 的聚合永远进不了第一排，所以保存成功后本地再记一份。
    const savedCategoryId = String(formData.get("categoryId") ?? "").trim();
    // 本地校验已经全部过完，剩下的只是写库。窗口先关：编辑的行靠乐观补丁立即变样，
    // 新建的直接回到列表；落库 / 附件都在后台跑，失败再把弹窗原样打开（草稿一直没清）。
    // 「保存并再记一笔」窗口不消失，表单立刻清成下一笔，写库同样在后台跑。
    const keepOpenForRepeat = submitModeRef.current === "repeat" && !editEntryId;
    const repeatSnapshot = keepOpenForRepeat ? captureRepeatDraftSnapshot() : null;
    setSubmitting(true);
    if (!keepOpenForRepeat) setOpen(false);
    setSubmitting(false);
    if (keepOpenForRepeat) {
      submitModeRef.current = "close";
      repeatDraft();
    }

    const optimisticUpdate = editEntryId ? optimisticRowUpdate() : null;
    const refreshDetail = editEntryId ? currentFinanceRefreshDetail() : null;
    if (refreshDetail && optimisticUpdate) {
      refreshDetail.editFields = optimisticUpdate.changedFields;
      refreshDetail.rowEditPatch = optimisticUpdate.patch;
    }

    let attachmentEntryId: string | null = null;
    const steps: BackgroundCommitStep[] = [
      {
        label: t("liabilityShell.saving"),
        run: async () => {
          // runDetailMutation 同步打缓存补丁再返回落库 Promise，所以关窗时行已经是新的。
          const res = editEntryId
            ? await runDetailMutation({
                entryId: editEntryId,
                optimisticPatch: optimisticUpdate?.patch,
                balanceContext: optimisticUpdate?.balanceContext,
                persist: () => (editAction ?? action)(formData),
              })
            : await action(formData);
          if (!res.ok) return { ok: false, error: res.error };
          if (refreshDetail) {
            refreshDetail.balances = res.balances;
            recordRecentAccounts(refreshDetail.accountIds ?? []);
            dispatchFinanceDataChanged(refreshDetail);
          }
          attachmentEntryId = editEntryId || res.data?.id || res.data?.cashEntryId || null;
          return { ok: true };
        },
      },
    ];
    const attachmentFiles = pendingAttachmentFiles;
    if (attachmentFiles.length > 0) {
      steps.push({
        label: t("attachments.uploading"),
        run: async () => {
          if (!attachmentEntryId) return { ok: true };
          try {
            await uploadEntryAttachmentFiles(attachmentEntryId, attachmentFiles);
          } catch (attachmentError) {
            // 记录已经落库了，附件失败只提示，不把整笔保存判成失败、也不重开弹窗。
            showToast({
              message: t("attachments.saveAfterCreateFailed", {
                reason: attachmentError instanceof Error ? attachmentError.message : t("attachments.uploadFailed"),
              }),
              tone: "error",
              duration: 9000,
            });
          }
          return { ok: true };
        },
      });
    }

    runBackgroundCommit({
      id: `transaction-save:${editEntryId ?? `new:${Date.now()}`}`,
      title: editEntryId ? t("txForm.editEntry") : t("txForm.record"),
      steps,
      successLabel: t("backgroundTask.done"),
      onSuccess: () => {
        submitModeRef.current = "close";
        if (requestId) {
          window.dispatchEvent(
            new CustomEvent(editEntryId ? "mmh:transaction:edit:success" : "mmh:create-transaction:success", { detail: { requestId } }),
          );
        }
        recordRecentCategory(savedCategoryId);
        invalidateCategoryUsage();
        if (!refreshDetail) requestAnimationFrame(() => {
          const detail = currentFinanceRefreshDetail();
          recordRecentAccounts(detail.accountIds ?? []);
          dispatchFinanceDataChanged(detail);
        });
        if (!keepOpenForRepeat) resetDraft();
      },
      onFailure: (errorCode) => {
        submitModeRef.current = "close";
        showToast({
          message: `${t("txForm.alert.saveFailed")}：${errorCode || t("txForm.alert.saveFailed")}`,
          tone: "error",
          duration: 9000,
        });
        if (keepOpenForRepeat) {
          if (repeatSnapshot && !amountValueRef.current.trim()) restoreRepeatDraftSnapshot(repeatSnapshot);
          return;
        }
        setOpen(true);
      },
    });
  }

  // 向导说明热点（仅 guideTips）：高亮资金账户、入账日期、固定资产开关，以及任意下拉里出现的 + 号（新增账户/分类/往来对象…）。
  const [guideRects, setGuideRects] = useState<{
    width: number;
    height: number;
    account: GuideRect | null;
    postedAt: GuideRect | null;
    fixedAsset: GuideRect | null;
    createButton: GuideRect | null;
  } | null>(null);
  const guideNestedDialogOpen =
    categoryNestedOpen || accountNestedOpen || counterpartyNestedOpen || locationNestedOpen || institutionNestedOpen || fixedAssetAccountNestedOpen;
  useEffect(() => {
    if (!guideTips || !open || guideNestedDialogOpen) {
      setGuideRects(null);
      return;
    }
    let frameId = 0;
    let lastKey = "";
    const measure = () => {
      const viewport = { width: window.innerWidth, height: window.innerHeight };
      // 下拉展开时（含 + 号的菜单浮在字段上方）只高亮下拉里的 + 号，字段本身的框先收起来。
      const dropdownOpen = Boolean(document.querySelector('[data-smart-select-dropdown="true"]'));
      const account = dropdownOpen
        ? null
        : firstVisibleGuideRect(document, viewport, "[data-tx-guide-account] [data-smart-select-trigger]");
      const postedAt = dropdownOpen ? null : firstVisibleGuideRect(document, viewport, "[data-tx-guide-posted-at]");
      const fixedAsset = dropdownOpen ? null : firstVisibleGuideRect(document, viewport, "[data-tx-guide-fixed-asset]");
      const createButton = firstVisibleGuideRect(document.body, viewport, "[data-smart-select-create-button]");
      const next = { width: viewport.width, height: viewport.height, account, postedAt, fixedAsset, createButton };
      const key = JSON.stringify(next);
      if (key !== lastKey) {
        lastKey = key;
        setGuideRects(next);
      }
      frameId = window.requestAnimationFrame(measure);
    };
    frameId = window.requestAnimationFrame(measure);
    return () => window.cancelAnimationFrame(frameId);
  }, [guideTips, open, guideNestedDialogOpen]);

  return (
    <>
      {!hideTrigger ? (
        <UnifiedEntryLauncher
          defaultAction="transaction"
          actions={[
            { key: "transaction", label: t("txForm.record") },
            {
              key: "fx",
              label: t("entry.kind.fxGroup"),
              children: [
                { key: "fx", label: t("entry.kind.fx") },
                { key: "fx-sell", label: t("entry.kind.fxSell") },
              ],
            },
            { key: "investment", label: t("txForm.fundMetal"), disabled: !showInvestment },
            { key: "wealth", label: t("investment.product.wealth") },
            { key: "bond", label: t("bondForm.title.create") },
            { key: "deposit-buy", label: t("txForm.depositIn") },
            { key: "insurance", label: t("account.kind.insurance") },
          ]}
          context={{
            defaultAccountId: defaultAccountId ?? "",
            defaultCashAccountId: defaultAccountId ?? "",
            defaultDepositAccountId: defaultAccountId ?? "",
            defaultInsuranceAccountId: defaultAccountId ?? "",
          }}
        />
      ) : null}

      {open ? (
        <EntryModalShell
          open={open}
          heightKey="transaction-form"
          panelClassName="mobile-transaction-modal"
          wheelScrollBehind
          title={txType === "fx"
            ? (fxDirection === "sell" ? t("txForm.fxSellTitle") : t("txForm.fxBuyTitle"))
            : editEntryId ? t("txForm.editEntry") : t("txForm.addEntry")}
          headerExtra={convertSourceEntry ? (
            <EntryConvertMenu
              entry={convertSourceEntry}
              cashAccountId={convertSourceEntry.cashAccountId}
              onBeforeConvert={() => {
                // 转换要先让出窗口：目标窗与编辑窗共用同一份表单状态，
                // 与「切换到投资/理财等录入窗」的既有做法一致（先关窗清草稿，再派发）。
                setOpen(false);
                resetDraft();
              }}
            />
          ) : undefined}
          onClose={() => {
            setOpen(false);
            resetDraft();
          }}
          onSubmit={onSubmit}
          formRef={formRef}
          tabs={entryTabs}
          activeTabId={txType}
          onTabChange={(id) => switchType(id as TxType)}
          rulerLabels={entryTabs.map((tab) => tab.label)}
          footer={entryFooter}
        >
            <div className="space-y-4">
              {txType === "investment" && (
                <div className="space-y-2 pt-1">
                  <div className="text-xs font-medium text-slate-500 mb-1">{t("txForm.chooseInvestmentType")}</div>
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      resetDraft();
                      window.dispatchEvent(new CustomEvent("mmh:investment:create", {
                        detail: { requestId: `create-${Date.now()}`, defaultAccountId, defaultCashAccountId: accountId, defaultDate: date, defaultAmount: Number(amount) || undefined },
                      }));
                    }}
                    className="segment-button segment-button-active h-10 w-full"
                  >
                    {t("txForm.fund")}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      resetDraft();
                      window.dispatchEvent(new CustomEvent("mmh:investment:create", {
                        detail: { requestId: `create-${Date.now()}`, defaultCashAccountId: accountId, defaultProductType: "metal" },
                      }));
                    }}
                    className="h-10 w-full rounded-[10px] border border-yellow-200 bg-yellow-50 text-sm text-yellow-700 transition-colors hover:bg-yellow-100"
                  >
                    {t("investment.product.metal")}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      resetDraft();
                      window.dispatchEvent(new CustomEvent("mmh:wealth:create", {
                        detail: { requestId: `create-${Date.now()}`, defaultCashAccountId: accountId },
                      }));
                    }}
                    className="h-10 w-full rounded-[10px] border border-amber-200 bg-amber-50 text-sm text-amber-700 transition-colors hover:bg-amber-100"
                  >
                    {t("investment.product.wealth")}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      resetDraft();
                      window.dispatchEvent(new CustomEvent("mmh:deposit:create", {
                        detail: { requestId: `create-${Date.now()}`, defaultCashAccountId: accountId },
                      }));
                    }}
                    className="h-10 w-full rounded-[10px] border border-emerald-200 bg-emerald-50 text-sm text-emerald-700 transition-colors hover:bg-emerald-100"
                  >
                    {t("txForm.deposit")}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      resetDraft();
                      window.dispatchEvent(new CustomEvent("mmh:insurance:create", {
                        detail: { requestId: `create-${Date.now()}`, defaultCashAccountId: accountId },
                      }));
                    }}
                    className="h-10 w-full rounded-[10px] border border-sky-200 bg-sky-50 text-sm text-sky-700 transition-colors hover:bg-sky-100"
                  >
                    {t("account.kind.insurance")}
                  </button>
                </div>
              )}

              {(txType === "expense" || txType === "income" || txType === "advance") && (
                <div className="space-y-3">
                  {txType === "advance" ? (
                    <>
                      <div className="grid grid-cols-2 gap-3">
                        <div className="space-y-1">
                          <div className="form-label">{t("detail.column.date")}</div>
                          <DateStepper name="date" value={date} onChange={setDate} withTime />
                        </div>
                        <div className="space-y-1">
                          <div className="form-label">{t("txForm.cashAccount")}</div>
                          <div className={REQUIRED_FIELD_CLASS} data-tx-guide-account="true">
                            <SmartSelect mode="single" value={accountId}
                              onChange={(id: string) => { setAccountId(id); setTxCurrency(""); }}
                              options={advanceCashAccountOptions} placeholder={t("txForm.selectPlaceholder")}
                              onCreateClick={() => { void openAccountCreate("account"); }}
                              onCycleOwnerFilter={cycleOwnerFilter}
                              ownerFilterLabel={ownerFilterLabel}
                              behavior={accountSelectBehavior} />
                          </div>
                        </div>
                      </div>
                      <div className="grid grid-cols-2 gap-3">
                        <div className="space-y-1">
                          <div className="form-label">{t("txForm.counterparty")}</div>
                          <SmartSelect
                            mode="single"
                            value={counterpartyInstitutionId}
                            onChange={(id: string) => { advanceAccountPinnedRef.current = false; setCounterpartyInstitutionId(id); setAdvanceAccountId(""); }}
                            options={((initialAdvance ? nestedFieldData : localNestedFieldData ?? nestedFieldData)?.counterpartyId ?? [])
                              .filter((item) => isSettlementCounterpartyType(item.type))
                              .map((item) => ({ id: item.id, label: item.name }))}
                            placeholder={t("txForm.selectPlaceholder")}
                            onCreateClick={initialAdvance ? undefined : () => setCounterpartyNestedOpen(true)}
                            createLabel={t("txForm.addCounterparty")}
                            searchable
                          />
                        </div>
                        <div className="space-y-1">
                          <div className="form-label">{t("txForm.advanceAccount")}</div>
                          <SmartSelect
                            mode="single"
                            value={advanceAccountId}
                            onChange={(id: string) => { advanceAccountPinnedRef.current = Boolean(id); setAdvanceAccountId(id); }}
                            options={advanceAccountOptions}
                            placeholder={initialAdvance ? t("txForm.selectPlaceholder") : advanceAccountPlaceholder}
                            onCreateClick={initialAdvance ? undefined : () => { void openAccountCreate("advance"); }}
                            createLabel={t("txForm.addAdvanceAccount")}
                            behavior={{ ...accountSelectBehavior, clearable: true }}
                          />
                        </div>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="grid grid-cols-2 gap-3">
                        <div className="space-y-1">
                          <div className="form-label">{t("detail.column.date")}</div>
                          <DateStepper name="date" value={date} onChange={setDate} withTime />
                        </div>
                        <div className="space-y-1">
                          <div className="form-label">
                            {isCreditCardAccount ? t("txForm.recordAccount") : (txType === "income" ? t("txForm.receiveAccount") : t("txForm.cashAccount"))}
                          </div>
                          <div className={REQUIRED_FIELD_CLASS} data-tx-guide-account="true">
                            <SmartSelect mode="single" value={accountId}
                              onChange={(id: string) => {
                                setAccountId(id);
                                // 换账户后交易币种跟随新账户，避免把信用卡外币选值带到现金/借记卡上。
                                setTxCurrency("");
                                setLocalAmount("");
                              }}
                              options={displayAccountOptions} placeholder={t("txForm.selectPlaceholder")}
                              onCreateClick={() => { void openAccountCreate("account"); }}
                              onCycleOwnerFilter={cycleOwnerFilter}
                              ownerFilterLabel={ownerFilterLabel}
                              behavior={accountSelectBehavior} />
                          </div>
                        </div>
                      </div>
                      <div className="grid grid-cols-2 gap-3">
                        <div className="space-y-1" data-tx-guide-posted-at="true">
                          <div className="form-label">{t("detail.column.postedAt")}</div>
                          <DateStepper
                            value={postedAt}
                            onChange={(value) => {
                              setPostedAt(toDateInputValue(value));
                              setPostedAtEdited(true);
                            }}
                            className="form-input"
                            withTime
                          />
                        </div>
                        <div className="space-y-1">
                          <div className="form-label">{t("detail.column.counterparty")}</div>
                          <SmartSelect
                            mode="single"
                            value={counterpartyInstitutionId}
                            onChange={setCounterpartyInstitutionId}
                            options={incomeExpenseInstitutionOptions.map((item) => ({ id: item.id, label: item.name }))}
                            placeholder={t("stockFee.optional")}
                            createLabel={t("txForm.addCounterparty")}
                            searchable
                          />
                        </div>
                      </div>
                    </>
                  )}

                  <div className={(txType === "expense" ? "grid grid-cols-3" : "grid grid-cols-2") + " gap-3"}>
                    <div className="space-y-1">
                      <div className="form-label">{t("detail.column.category")}</div>
                      <SmartSelect mode="single" value={categoryId} onChange={handleCategoryChange}
                        options={categorySSOptions} placeholder={t("txForm.uncategorized")}
                        onCreateClick={() => setCategoryNestedOpen(true)}
                        behavior={{
                          hierarchy: true,
                          search: true,
                          initialCollapsedAll: true,
                          accordionGroups: true,
                          selectableGroups: true,
                          groupSelectOnDoubleClick: false,
                          minDropdownWidth: 560,
                          dropdownMaxHeight: 420,
                          expandedGroupColumns: 4,
                          quickPicks: categoryQuickPicks,
                        }}
                      />
                    </div>
                    <div className="space-y-1">
                      <div className="form-label">{t("detail.column.tags")}</div>
                      <SmartSelect mode="multi" value={selectedTagIds}
                        onChange={(ids) => setSelectedTagIds(ids)}
                        options={tagSelectOptions} placeholder={t("txForm.selectTags")}
                        onInlineCreate={createTagInline}
                        onCreated={handleTagCreated}
                        behavior={{ removableChips: true }}
                      />
                    </div>
                    {txType === "expense" ? (
                      <div className="space-y-1">
                        <div className="form-label">{t("txForm.location")}</div>
                        <SmartSelect
                          mode="single"
                          value={locationId}
                          onChange={setLocationId}
                          options={((localNestedFieldData ?? nestedFieldData)?.merchantId ?? [])
                            .map((item) => ({ id: item.id, label: item.name }))}
                          placeholder={t("stockFee.optional")}
                          searchable
                          onCreateClick={() => setLocationNestedOpen(true)}
                          createLabel={t("txForm.addMerchant")}
                        />
                      </div>
                    ) : null}
                  </div>

                  {showDepositLotSelect ? (
                    <div className="space-y-1">
                      <div className="form-label">{t("txForm.depositLot")}</div>
                      <div className={REQUIRED_FIELD_CLASS}>
                        <SmartSelect
                          mode="single"
                          value={depositLotId}
                          onChange={setDepositLotId}
                          options={depositLotOptions.map((lot) => ({
                            id: lot.id,
                            // 老存单 fundName 为 null，真实名称在 DepositProduct.name（接口以 productName 返回）。
                            // 只回退 fundName 会显示成「未命名存款」（2026-10-01 实测：编辑利息收入时关联存单下拉显示占位名）。
                            label: (lot.fundName ?? "").trim() || (lot.productName ?? "").trim() || t("sidebar.deposit.unnamed"),
                            subLabel: [
                              lot.startDate ?? "",
                              lot.maturityDate ?? "",
                              formatLocalizedMoney(lot.remainingAmount, language),
                            ].filter(Boolean).join(" · "),
                          }))}
                          placeholder={depositLotsLoading ? t("common.loading") : t("txForm.selectPlaceholder")}
                          behavior={{ ...accountSelectBehavior, clearable: false }}
                        />
                      </div>
                    </div>
                  ) : null}

                  <div className={txType === "expense" || advanceCard
                    ? expenseAmountRowClass
                    : txType === "income"
                      ? "grid grid-cols-[5.33rem_minmax(0,1fr)] items-end gap-3"
                      : txType === "advance"
                        ? "grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-end gap-3 sm:grid-cols-[6.5rem_minmax(0,1fr)]"
                        : "space-y-1"}>
                    {txType === "expense" ? (
                      <div className="min-w-0 space-y-1">
                        <div className="form-label">{t("txForm.txnCurrency")}</div>
                        {canChooseTxCurrency ? (
                          <CurrencySmartSelect
                            value={effectiveTxCurrency}
                            onChange={(code) => { setTxCurrency(code); setFxPostingV2(true); }}
                            onSubmitted={(code) => { setTxCurrency(code); setFxPostingV2(true); }}
                            labelSystem={(code) => t(`entityForm.currency.${code.toLowerCase()}`, { defaultValue: code })}
                            placeholder={t("txForm.txnCurrency")}
                            labelMode="code"
                            minDropdownWidth={168}
                            density="regular"
                          />
                        ) : (
                          <div className="flex h-9 items-center rounded-[10px] border border-slate-200 bg-slate-50 px-3 text-sm font-medium text-slate-600">
                            {effectiveTxCurrency}
                          </div>
                        )}
                      </div>
                    ) : null}
                    {txType === "expense" ? (
                      <div className="min-w-0 space-y-1">
                        <div className="form-label">{t("txForm.voucherAmount")}</div>
                        <CalcInput
                          value={voucherAmount}
                          onChange={(value) => {
                            setVoucherAmount(value);
                          }}
                          placeholder={t("txForm.voucherAmountPlaceholder")}
                          label={t("txForm.voucherAmount")}
                          precision={2}
                          inputClassName={VOUCHER_INPUT_CLASS}
                        />
                      </div>
                    ) : null}
                    {txType === "income" || advanceCard ? (
                      <div className="min-w-0 space-y-1">
                        <div className="form-label">{t("txForm.txnCurrency")}</div>
                        {canChooseTxCurrency ? (
                          <CurrencySmartSelect
                            value={effectiveTxCurrency}
                            onChange={(code) => setTxCurrency(code)}
                            onSubmitted={(code) => setTxCurrency(code)}
                            labelSystem={(code) => t(`entityForm.currency.${code.toLowerCase()}`, { defaultValue: code })}
                            placeholder={t("txForm.txnCurrency")}
                            labelMode="code"
                            minDropdownWidth={168}
                            density="regular"
                          />
                        ) : (
                          <div className="flex h-9 items-center rounded-[10px] border border-slate-200 bg-slate-50 px-3 text-sm font-medium text-slate-600">
                            {incomeCurrency}
                          </div>
                        )}
                      </div>
                    ) : null}
                    {txType === "advance" ? (
                      <div className="min-w-0 space-y-1">
                        <div className="form-label">{t("txForm.voucherAmount")}</div>
                        <CalcInput
                          value={voucherAmount}
                          onChange={setVoucherAmount}
                          placeholder={t("txForm.voucherAmountPlaceholder")}
                          label={t("txForm.voucherAmount")}
                          precision={2}
                          inputClassName={VOUCHER_INPUT_CLASS}
                        />
                      </div>
                    ) : null}
                    <div className="min-w-0 space-y-1">
                      <div className="form-label">{txType === "income" ? t("txForm.amount") : t("txForm.paidAmount")}</div>
                      <CalcInput ref={amountInputRef} value={amount} onChange={(value) => {
                        setAmount(value);
                        if (createInstallment) syncInstallmentFromPayment(value);
                      }} placeholder={initialAdvance ? t("txForm.amountExample") : txType === "expense" ? t("txForm.amountPlaceholderExpense") : t("txForm.amountPlaceholderIncome")} label={txType === "income" ? t("txForm.amount") : t("txForm.paidAmount")} precision={2} />
                    </div>
                  </div>

                  {(txType === "expense" || txType === "advance") ? (
                    <div className="flex flex-wrap items-end justify-between gap-3 border-t border-slate-200 pt-2">
                      {txType === "expense" ? (
                        <div className="flex min-w-0 flex-wrap items-end gap-3">
                          <div className="space-y-1" data-tx-guide-fixed-asset="true">
                            <div className="form-label">{t("txForm.fixedAssetToggle")}</div>
                            <button
                              type="button"
                              role="switch"
                              aria-checked={fixedAssetLinked}
                              aria-disabled={fixedAssetLinkLocked}
                              aria-label={t("txForm.fixedAssetToggle")}
                              onClick={() => {
                                if (fixedAssetLinkLocked) return;
                                setFixedAssetLinked((current) => {
                                  const next = !current;
                                  if (next) {
                                    setFixedAssetAccountAutoOpen(true);
                                  } else {
                                    setFixedAssetAccountId("");
                                    setFixedAssetAccountAutoOpen(false);
                                  }
                                  return next;
                                });
                              }}
                              className={[
                                "flex h-9 w-12 items-center justify-center rounded-[10px] border px-2 text-xs font-medium transition",
                                fixedAssetLinkLocked ? "cursor-not-allowed opacity-80" : "",
                                fixedAssetLinked
                                  ? "border-blue-300 bg-blue-50 text-blue-700"
                                  : "border-slate-200 bg-white text-slate-500 hover:bg-slate-50",
                              ].join(" ")}
                            >
                              <span
                                className={[
                                  "relative h-4 w-7 shrink-0 rounded-full transition",
                                  fixedAssetLinked ? "bg-blue-600" : "bg-slate-300",
                                ].join(" ")}
                              >
                                <span
                                  className={[
                                    "absolute top-0.5 h-3 w-3 rounded-full bg-white shadow-sm transition",
                                    fixedAssetLinked ? "left-3.5" : "left-0.5",
                                  ].join(" ")}
                                />
                              </span>
                            </button>
                          </div>
                          {showInstallmentToggle ? (
                            <div className="space-y-1">
                              <div className="form-label">{t("txForm.installment")}</div>
                              <button
                                type="button"
                                role="switch"
                                aria-checked={createInstallment}
                                aria-label={t("txForm.installment")}
                                title={installmentLocked ? t("txForm.installmentAlreadySet") : undefined}
                                disabled={installmentLocked}
                                onClick={() => {
                                  if (installmentLocked) return;
                                  const next = !createInstallment;
                                  setCreateInstallment(next);
                                  if (next) syncInstallmentFromPayment(amount);
                                }}
                                className={[
                                  "flex h-9 w-12 items-center justify-center rounded-[10px] border px-2 text-xs font-medium transition",
                                  installmentLocked
                                    ? "cursor-not-allowed border-blue-200 bg-blue-50 text-blue-400 opacity-70"
                                    : createInstallment
                                      ? "border-blue-300 bg-blue-50 text-blue-700"
                                      : "border-slate-200 bg-white text-slate-500 hover:bg-slate-50",
                                ].join(" ")}
                              >
                                <span
                                  className={[
                                    "relative h-4 w-7 shrink-0 rounded-full transition",
                                    createInstallment ? "bg-blue-600" : "bg-slate-300",
                                  ].join(" ")}
                                >
                                  <span
                                    className={[
                                      "absolute top-0.5 h-3 w-3 rounded-full bg-white shadow-sm transition",
                                      createInstallment ? "left-3.5" : "left-0.5",
                                    ].join(" ")}
                                  />
                                </span>
                              </button>
                            </div>
                          ) : null}
                          {showPostedAmount ? (
                            <>
                              <div className="w-36 min-w-0 space-y-1">
                                <div className="form-label">{t("txForm.localAmount")}</div>
                                <CalcInput
                                  value={localAmount}
                                  onChange={setLocalAmount}
                                  placeholder={t("txForm.localAmountPlaceholder")}
                                  label={t("txForm.localAmount")}
                                  precision={2}
                                />
                              </div>
                              <div className="space-y-1">
                                <button
                                  type="button"
                                  onClick={() => { void convertPostedAmount(); }}
                                  disabled={convertingPostedAmount}
                                  title={t("txForm.convertAmount")}
                                  aria-label={t("txForm.convertAmount")}
                                  className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-slate-200 bg-white text-slate-500 transition-colors hover:bg-slate-50 hover:text-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
                                >
                                  <RefreshCw className={`h-3.5 w-3.5 ${convertingPostedAmount ? "animate-spin" : ""}`} />
                                </button>
                              </div>
                            </>
                          ) : null}
                        </div>
                      ) : null}
                      <div className="ml-auto flex shrink-0 items-baseline gap-2">
                        <span className="text-sm text-slate-500">{t("txForm.totalAmount")}</span>
                        <span className="text-lg font-semibold tabular-nums text-slate-900">
                          {formatAmountDraft(totalAmountWithVoucher(amount, voucherAmount))}
                        </span>
                      </div>
                    </div>
                  ) : null}

                  {txType === "expense" && fixedAssetLinked ? (
                    <div className="space-y-1">
                      <div className="form-label">{t("txForm.fixedAssetAccount")}</div>
                      <SmartSelect
                        mode="single"
                        value={fixedAssetAccountId}
                        onChange={(id: string) => {
                          setFixedAssetAccountId(id);
                          setFixedAssetAssetId("");
                        }}
                        options={displayFixedAssetAccountOptions}
                        placeholder={t("txForm.selectFixedAssetAccount")}
                        onCreateClick={() => setFixedAssetAccountNestedOpen(true)}
                        createLabel={t("txForm.createFixedAssetAccount")}
                        onCycleOwnerFilter={cycleOwnerFilter}
                        ownerFilterLabel={ownerFilterLabel}
                        behavior={fixedAssetAccountSelectBehavior}
                      />
                    </div>
                  ) : null}

                  {showInstallmentToggle && createInstallment ? (
                    <div className="border-y border-slate-200 py-3 space-y-3">
                      {installmentLocked ? (
                        <div className="rounded-md bg-blue-50 px-3 py-2 text-xs text-blue-700">
                          {t("txForm.installmentAlreadySet")}
                        </div>
                      ) : null}
                      <div className="grid grid-cols-3 gap-3">
                            <div className="space-y-1">
                              <div className="form-label">{t("txForm.installmentAmount")}</div>
                              <CalcInput value={installmentAmount} onChange={(value) => {
                                if (installmentLocked) return;
                                setInstallmentAmount(value);
                                setInstallmentAmountEdited(true);
                              }} disabled={installmentLocked} placeholder={t("txForm.installmentAmountPlaceholder")} label={t("txForm.installmentAmount")} precision={2} />
                            </div>
                            <div className="space-y-1">
                              <div className="form-label">{t("txForm.periods")}</div>
                              <input
                                type="number"
                                min={2}
                                max={120}
                                step={1}
                                disabled={installmentLocked}
                                value={installmentTotal}
                                onChange={(event) => setInstallmentTotal(event.target.value)}
                                className="form-input"
                              />
                            </div>
                            <div className="space-y-1">
                              <div className="form-label">{installmentRateType === "annual_interest" ? t("txForm.annualRatePercent") : t("txForm.periodRatePercent")}</div>
                              <input
                                type="number"
                                min={0}
                                max={100}
                                step="0.0001"
                                disabled={installmentLocked}
                                value={installmentRate}
                                onChange={(event) => setInstallmentRate(event.target.value)}
                                className="form-input"
                              />
                            </div>
                          </div>
                          <div className="flex items-center justify-between gap-3">
                            <div className="inline-flex h-8 overflow-hidden rounded border border-slate-200 bg-white">
                              <button type="button" disabled={installmentLocked} onClick={() => setInstallmentRateType("period_fee")}
                                className={`px-3 text-xs disabled:cursor-not-allowed disabled:opacity-60 ${installmentRateType === "period_fee" ? "bg-slate-800 text-white" : "text-slate-600 hover:bg-slate-50"}`}>
                                {t("txForm.periodFee")}
                              </button>
                              <button type="button" disabled={installmentLocked} onClick={() => setInstallmentRateType("annual_interest")}
                                className={`border-l border-slate-200 px-3 text-xs disabled:cursor-not-allowed disabled:opacity-60 ${installmentRateType === "annual_interest" ? "bg-slate-800 text-white" : "text-slate-600 hover:bg-slate-50"}`}>
                                {t("txForm.annualRate")}
                              </button>
                            </div>
                            {installmentPreview ? (
                              <div className="text-xs tabular-nums text-slate-500">
                                {t("txForm.installmentSummary", { first: installmentPreview.summary.firstPayment.toFixed(2), interest: installmentPreview.summary.totalInterest.toFixed(2), total: installmentPreview.summary.totalPayment.toFixed(2) })}
                              </div>
                            ) : null}
                          </div>
                          {installmentPreview ? (
                            <div className="space-y-1">
                              <div className={`flex flex-wrap items-center justify-between gap-2 text-xs ${installmentPrincipalCheck?.edited && !installmentPrincipalCheck.balanced ? "text-red-600" : "text-slate-500"}`}>
                                {installmentPrincipalCheck?.edited ? (
                                  <span className="tabular-nums">
                                    {t("txForm.installmentPrincipalTotal", {
                                      sum: installmentPrincipalCheck.sum.toFixed(2),
                                      target: installmentPrincipalCheck.target.toFixed(2),
                                    })}
                                    {installmentPrincipalCheck.balanced
                                      ? null
                                      : ` · ${t("txForm.installmentPrincipalDiff", { diff: Math.abs(installmentPrincipalCheck.diff).toFixed(2) })}`}
                                  </span>
                                ) : (
                                  <span>{installmentLocked ? t("txForm.installmentAlreadySet") : t("txForm.installmentPrincipalEditHint")}</span>
                                )}
                                {installmentLocked ? null : (
                                  <button
                                    type="button"
                                    onClick={() => setInstallmentPrincipalDrafts([])}
                                    disabled={!installmentPrincipalCheck?.edited}
                                    className="text-xs text-slate-500 underline disabled:cursor-not-allowed disabled:no-underline disabled:opacity-50"
                                  >
                                    {t("txForm.installmentPrincipalReset")}
                                  </button>
                                )}
                              </div>
                              <div className="max-h-48 overflow-auto rounded-md border border-slate-200">
                                <table className="min-w-full text-xs tabular-nums">
                                  <thead className="sticky top-0 bg-slate-50 text-slate-500">
                                    <tr>
                                      <th className="px-2 py-1 text-left font-medium">{t("txForm.periods")}</th>
                                      <th className="px-2 py-1 text-left font-medium">{t("detail.column.date")}</th>
                                      <th className="px-2 py-1 text-right font-medium">{t("txForm.principal")}</th>
                                      <th className="px-2 py-1 text-right font-medium">{installmentRateType === "annual_interest" ? t("txForm.interest") : t("txForm.fee")}</th>
                                      <th className="px-2 py-1 text-right font-medium">{t("txForm.dueAmount")}</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {installmentPreview.rows.map((row) => (
                                      <tr key={row.installmentNo} className="border-t border-slate-100">
                                        <td className="px-2 py-1 text-slate-600">{row.installmentNo}/{installmentTotal}</td>
                                        <td className="px-2 py-1 text-slate-600">{row.date.toISOString().slice(0, 10)}</td>
                                        <td className="px-2 py-1 text-right text-slate-700">
                                          {installmentLocked ? row.principal.toFixed(2) : (
                                            <input
                                              type="text"
                                              inputMode="decimal"
                                              aria-label={`${t("txForm.principal")} ${row.installmentNo}`}
                                              value={
                                                installmentPrincipalCheck?.edited
                                                  ? installmentPrincipalDrafts[row.installmentNo - 1] ?? ""
                                                  : row.principal.toFixed(2)
                                              }
                                              onChange={(event) => {
                                                const next = installmentPreview.rows.map((item) => item.principal.toFixed(2));
                                                next[row.installmentNo - 1] = event.target.value;
                                                setInstallmentPrincipalDrafts(next);
                                              }}
                                              className="w-24 rounded border border-slate-200 px-1 py-0.5 text-right text-xs tabular-nums text-slate-800 focus:border-slate-400 focus:outline-none"
                                            />
                                          )}
                                        </td>
                                        <td className="px-2 py-1 text-right text-slate-700">{row.interest.toFixed(2)}</td>
                                        <td className="px-2 py-1 text-right font-medium text-slate-800">{row.payment.toFixed(2)}</td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            </div>
                          ) : null}
                    </div>
                  ) : null}

                  {/* Row 5: note + attachment */}
                  <div className="space-y-1">
                    <div className="form-label">{t("detail.column.remark")}</div>
                    <div className="flex items-start gap-2">
                      <ClearableNoteField
                        wrapperClassName="flex-1"
                        name="note"
                        placeholder={t("stockFee.optional")}
                        value={note}
                        onValueChange={setNote}
                        className="form-input"
                      />
                      <EntryAttachmentButton
                        entryId={editEntryId}
                        pendingFiles={pendingAttachmentFiles}
                        onPendingFilesChange={setPendingAttachmentFiles}
                      />
                    </div>
                  </div>
                </div>
              )}

              {txType === "fx" && (
                <div className="space-y-3">
                  <div className="space-y-1">
                    <div className="form-label">{t("detail.column.date")}</div>
                    <DateStepper name="date" value={date} onChange={setDate} withTime />
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <div className="form-label">{t("txForm.fxFromAccount")}</div>
                      <SmartSelect mode="single" value={fromAccountId} onChange={(v) => {
                        setFromAccountId(v);
                        const currency = normalizeCurrencyLabel(accountMetaById.get(v)?.currency);
                        if (currency) setFxFromCurrencyDraft(currency);
                        if (v && v === toAccountId) setToAccountId("");
                      }}
                        options={fxFromAccountOptions}
                        placeholder={fxDirection === "sell" ? t("txForm.fxSellFromAccountPlaceholder") : t("txForm.fxFromAccountPlaceholder")}
                        onCreateClick={() => { void openAccountCreate("from"); }} createLabel={t("txForm.addDebitAccount")}
                        onCycleOwnerFilter={cycleOwnerFilter} ownerFilterLabel={ownerFilterLabel}
                        behavior={accountSelectBehavior} />
                    </div>
                    <div className="space-y-1">
                      <div className="form-label">{t("txForm.fxToAccount")}</div>
                      <SmartSelect mode="single" value={toAccountId} onChange={(v) => {
                        setToAccountId(v);
                        const currency = normalizeCurrencyLabel(accountMetaById.get(v)?.currency);
                        if (currency) setFxToCurrencyDraft(currency);
                      }}
                        options={fxToAccountOptions}
                        placeholder={fxDirection === "sell"
                          ? t("txForm.fxSellToAccountPlaceholder")
                          : t("txForm.fxToAccountPlaceholder", { currency: fxToCurrencyDraft })}
                        onCreateClick={() => { void openAccountCreate("to"); }} createLabel={t("settings.accounts.add")}
                        onCycleOwnerFilter={cycleOwnerFilter} ownerFilterLabel={ownerFilterLabel}
                        behavior={accountSelectBehavior} />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <div className="form-label">{t("txForm.fxFromCurrency")}</div>
                      {fromAccountId || fxDirection === "buy" ? (
                        <div className="form-input flex h-9 items-center bg-slate-50 text-slate-700">
                          {fromAccountId ? fxFromCurrency : t("txForm.fxCurrencyAuto")}
                        </div>
                      ) : (
                        <CurrencySmartSelect
                          value={fxFromCurrencyDraft}
                          onChange={setFxFromCurrencyDraft}
                          labelSystem={(code) => t(`entityForm.currency.${code.toLowerCase()}`, { defaultValue: code })}
                          excludeCodes={[baseCurrencyCode]}
                          showRequestButton={false}
                          density="regular"
                        />
                      )}
                    </div>
                    <div className="space-y-1">
                      <div className="form-label">{t("txForm.fxToCurrency")}</div>
                      {toAccountId || fxDirection === "sell" ? (
                        <div className="form-input flex h-9 items-center bg-slate-50 text-slate-700">
                          {fxToCurrency}
                        </div>
                      ) : (
                        <CurrencySmartSelect
                          value={fxToCurrencyDraft}
                          onChange={setFxToCurrencyDraft}
                          labelSystem={(code) => t(`entityForm.currency.${code.toLowerCase()}`, { defaultValue: code })}
                          excludeCodes={[baseCurrencyCode]}
                          showRequestButton={false}
                          density="regular"
                        />
                      )}
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <div className="form-label">{t("txForm.fxFromAmountLabel", { currency: fxFromCurrency })}</div>
                      <CalcInput value={amount} onChange={updateFxFromAmount} placeholder={t("txForm.exampleAmount")} label={t("txForm.fxFromAmount")} precision={2} />
                    </div>
                    <div className="space-y-1">
                      <div className="form-label">{t("txForm.fxRateLabel")}</div>
                      <div className="flex items-center gap-2">
                        <div className="min-w-0 flex-1">
                          <CalcInput value={fxRate} onChange={updateFxRate} placeholder={t("txForm.fxRatePlaceholder", { from: fxFromCurrency, to: fxToCurrency })} label={t("txForm.fxRate")} precision={8} />
                        </div>
                        <button
                          type="button"
                          onClick={() => void fetchFxRateForForm()}
                          disabled={fetchingFxRate || fxFromCurrency === fxToCurrency}
                          className="secondary-button h-9 shrink-0 gap-1 px-2 text-[11px] disabled:opacity-50"
                          title={t("txForm.fxFetchTitle")}
                        >
                          <RefreshCw className={`h-3 w-3 ${fetchingFxRate ? "animate-spin" : ""}`} />
                          {fetchingFxRate ? t("txForm.fxFetching") : t("txForm.fxFetch")}
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <div className="form-label">{t("txForm.fee")}</div>
                      <CalcInput value={fxFeeAmount} onChange={setFxFeeAmount} placeholder={t("txForm.fxFeePlaceholder")} label={t("txForm.fee")} precision={2} />
                    </div>
                    <div className="space-y-1">
                      <div className="form-label">{t("txForm.fxToAmountLabel", { currency: fxToCurrency })}</div>
                      <CalcInput value={fxToAmount} onChange={updateFxToAmount} placeholder={t("txForm.exampleAmount")} label={t("txForm.fxToAmount")} precision={2} />
                    </div>
                  </div>

                  <div className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
                    {fxCommonQuoteText || t("txForm.fxQuoteHint")}
                  </div>

                  <div className="space-y-1">
                    <div className="form-label">{t("detail.column.remark")}</div>
                    <div className="flex items-start gap-2">
                      <ClearableNoteField
                        wrapperClassName="flex-1"
                        name="note"
                        placeholder={fxDirection === "sell" ? t("txForm.fxSellNotePlaceholder") : t("txForm.fxNotePlaceholder")}
                        value={note}
                        onValueChange={setNote}
                        className="form-input"
                      />
                      <EntryAttachmentButton
                        entryId={editEntryId}
                        pendingFiles={pendingAttachmentFiles}
                        onPendingFilesChange={setPendingAttachmentFiles}
                      />
                    </div>
                  </div>
                </div>
              )}

              {txType === "combined_repay" && (
                <div className="space-y-3">
                  {/* 上：日期 + 被还款账户（往来对象 / 信用卡） */}
                  <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)] gap-3">
                    <div className="space-y-1">
                      <div className="form-label">{t("detail.column.date")}</div>
                      <DateStepper name="date" value={date} onChange={setDate} withTime />
                    </div>
                    <div className="col-span-2 space-y-1">
                      <div className="flex items-baseline justify-between">
                        <div className="form-label">{t("txForm.repayAccount")}</div>
                        {repayRemaining != null ? (
                          <span className="text-[11px] text-slate-500">
                            {t("txForm.repayRemaining", { amount: formatMoney(repayRemaining) })}
                          </span>
                        ) : null}
                      </div>
                      <div className={REQUIRED_FIELD_CLASS}>
                        <SmartSelect
                          mode="single"
                          value={repayObjectKey}
                          onChange={handleRepayObjectChange}
                          options={repayObjectOptions}
                          placeholder={t("txForm.selectPlaceholder")}
                          behavior={{ hierarchy: false, search: true, clearable: false }}
                        />
                      </div>
                    </div>
                  </div>

                  {/* 中：被还款项目（同一往来对象有多笔时才出现）+ 还款金额（就是这笔还款的合计） */}
                  <div className={repayProjectOptions.length > 0 ? "grid grid-cols-2 gap-3" : "space-y-1"}>
                    {repayProjectOptions.length > 0 ? (
                      <div className="space-y-1">
                        <div className="form-label">{t("txForm.repayProject")}</div>
                        <div className={REQUIRED_FIELD_CLASS}>
                          <SmartSelect
                            mode="single"
                            value={repayAccountId}
                            onChange={handleRepayProjectChange}
                            options={repayProjectOptions}
                            placeholder={t("txForm.selectPlaceholder")}
                            behavior={{ hierarchy: false, search: true, clearable: false }}
                          />
                        </div>
                      </div>
                    ) : null}
                    <div className="space-y-1">
                      <div className="form-label">{t("txForm.repayAmount")}</div>
                      <CalcInput
                        ref={amountInputRef}
                        value={amount}
                        onChange={(value) => {
                          // 手填还款金额后，分行改动不再回写这个数；清空则回到自动倒算。
                          repayTotalManualRef.current = value.trim() !== "";
                          applyRepayTotal(value);
                        }}
                        placeholder={t("txForm.amountExample")}
                        label={t("txForm.repayAmount")}
                        precision={2}
                      />
                      {/* 行内实时校验：各行「券包 + 实付」必须正好等于还款金额；不一致时保存也会被拦下。 */}
                      {combinedRepayMismatch ? (
                        <p className="text-xs text-rose-600">{t("txForm.repayRowsMismatch")}</p>
                      ) : null}
                    </div>
                  </div>

                  {/* 下：资金账户，可加到 3 行。每一行都是「账户（约一半）| 券包 | 实付金额 | 加/删」。 */}
                  <div className="space-y-2">
                    {/* 窄屏：账户独占一行，标签留在组头上。 */}
                    <div className="form-label sm:hidden">{t("txForm.fundingAccount")}</div>
                    {/* 桌面：三列表头同排，和下面每一行的列宽一一对齐（末列固定为按钮的宽度）。 */}
                    <div className="hidden grid-cols-[minmax(0,1fr)_6.5rem_9rem_2.25rem] items-end gap-2 sm:grid">
                      <div className="form-label">{t("txForm.fundingAccount")}</div>
                      <div className="form-label">{t("txForm.voucherAmount")}</div>
                      <div className="form-label whitespace-nowrap">{t("txForm.paidAmount")}</div>
                      <span aria-hidden="true" />
                    </div>
                    {combinedRepayRows.map((row, index) => (
                      <div key={index} className="space-y-2">
                        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2 sm:grid-cols-[minmax(0,1fr)_6.5rem_9rem_auto]">
                          <div className={REQUIRED_FIELD_CLASS}>
                            <SmartSelect
                              mode="single"
                              value={row.accountId}
                              onChange={(value) => updateCombinedRepayRow(index, { accountId: value })}
                              options={repayFundingOptions}
                              placeholder={t("txForm.selectPlaceholder")}
                              behavior={{ hierarchy: false, search: true, clearable: false }}
                            />
                          </div>
                          <div className="hidden sm:block">
                            <CalcInput
                              value={row.voucher}
                              onChange={(value) => updateCombinedRepayRow(index, { voucher: value })}
                              placeholder={t("txForm.voucherAmountPlaceholder")}
                              label={t("txForm.voucherAmount")}
                              precision={2}
                              inputClassName={VOUCHER_INPUT_CLASS}
                            />
                          </div>
                          <div className="hidden sm:block">
                            <CalcInput
                              value={row.amount}
                              onChange={(value) => updateCombinedRepayRow(index, { amount: value })}
                              placeholder={t("txForm.amount")}
                              label={t("txForm.paidAmount")}
                              precision={2}
                            />
                          </div>
                          {/* 首行行尾是「+」加一行，不显示删除；新增出来的行才是「−」删掉自己。 */}
                          {index === 0 ? (
                            <button
                              type="button"
                              className="secondary-button h-9 w-9 px-0 text-slate-600"
                              onClick={addCombinedRepayRow}
                              disabled={combinedRepayRows.length >= 3}
                              title={t("txForm.addFundingAccount")}
                            >
                              <Plus className="w-4 h-4" />
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="secondary-button h-9 w-9 px-0 text-slate-600"
                              onClick={() => removeCombinedRepayRow(index)}
                              title={t("txForm.removeFundingAccount")}
                            >
                              <Minus className="w-4 h-4" />
                            </button>
                          )}
                        </div>
                        {/* 窄屏：账户占一整行后，券包与实付金额另起一行（桌面端不渲染）。 */}
                        <div className="flex items-end gap-2 sm:hidden">
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="form-label">{t("txForm.voucherAmount")}</div>
                            <CalcInput
                              value={row.voucher}
                              onChange={(value) => updateCombinedRepayRow(index, { voucher: value })}
                              placeholder={t("txForm.voucherAmountPlaceholder")}
                              label={t("txForm.voucherAmount")}
                              precision={2}
                              inputClassName={VOUCHER_INPUT_CLASS}
                            />
                          </div>
                          <div className="min-w-0 flex-[1.4] space-y-1">
                            <div className="form-label whitespace-nowrap">{t("txForm.paidAmount")}</div>
                            <CalcInput
                              value={row.amount}
                              onChange={(value) => updateCombinedRepayRow(index, { amount: value })}
                              placeholder={t("txForm.amount")}
                              label={t("txForm.paidAmount")}
                              precision={2}
                            />
                          </div>
                        </div>
                        {/* 填了金额却没选账户：提示补选这一行的资金来源账户。 */}
                        {index === combinedRepayMissingAccountIndex ? (
                          <p className="text-xs text-rose-600">
                            {t("txForm.repayRowAccountRequired", { index: index + 1 })}
                          </p>
                        ) : null}
                      </div>
                    ))}
                  </div>

                  {/* 备注 + 附件 */}
                  <div className="space-y-1">
                    <div className="form-label">{t("detail.column.remark")}</div>
                    <div className="flex items-start gap-2">
                      <ClearableNoteField
                        wrapperClassName="flex-1"
                        name="note"
                        placeholder={t("stockFee.optional")}
                        value={note}
                        onValueChange={setNote}
                        className="form-input"
                      />
                      <EntryAttachmentButton
                        entryId={editEntryId}
                        pendingFiles={pendingAttachmentFiles}
                        onPendingFilesChange={setPendingAttachmentFiles}
                      />
                    </div>
                  </div>
                </div>
              )}

              {txType === "transfer" && (
                <div className="space-y-3">
                  {/* Row 1: date | income/expense institution */}
                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <div className="form-label">{t("detail.column.date")}</div>
                      <DateStepper name="date" value={date} onChange={setDate} withTime />
                    </div>
                    <div className="space-y-1">
                      <div className="form-label">{t("detail.column.counterparty")}</div>
                      <SmartSelect
                        mode="single"
                        value={counterpartyInstitutionId}
                        onChange={setCounterpartyInstitutionId}
                        options={incomeExpenseInstitutionOptions.map((item) => ({ id: item.id, label: item.name }))}
                        placeholder={t("stockFee.optional")}
                        onCreateClick={() => setInstitutionNestedOpen(true)}
                        createLabel={t("txForm.addInstitution")}
                        searchable
                      />
                    </div>
                  </div>

                  {/* Row 2: from account | swap | to account */}
                  {stockTransferMode ? (
                    <div className="grid grid-cols-[1fr_auto_1fr] gap-3 items-end">
                      <div className="space-y-1">
                        <div className="form-label">{t("txForm.transferFrom")}</div>
                        <div className={REQUIRED_FIELD_CLASS} data-tx-guide-account="true">
                          <SmartSelect mode="single" value={fromAccountId} onChange={v => { setFromAccountId(v); setFromAccountIdEdited(true); setTransferTxCurrency(""); setTransferArrivalAmount(""); }}
                            options={displayTransferOptions} placeholder={t("txForm.selectPlaceholder")}
                            onCreateClick={() => { void openAccountCreate("from"); }} createLabel={t("settings.accounts.add")}
                            onCycleOwnerFilter={cycleOwnerFilter} ownerFilterLabel={ownerFilterLabel}
                            behavior={accountSelectBehavior} />
                        </div>
                      </div>
                      <div className="flex flex-col items-center pb-0.5">
                        <div className="h-6 flex items-center justify-center text-emerald-600 mb-1"><ArrowRight className="w-4 h-4" /></div>
                        <button type="button" className="secondary-button h-9 w-9 px-0 text-slate-700"
                          onClick={swapTransferAccounts} disabled={!fromAccountId && !toAccountId} title={t("txForm.swapAccounts")}><ArrowLeftRight className="w-4 h-4" /></button>
                      </div>
                      <div className="space-y-1">
                        <div className="form-label">{t("txForm.transferTo")}</div>
                        <div className={REQUIRED_FIELD_CLASS}>
                          <SmartSelect mode="single" value={toAccountId} onChange={handleTransferToAccountChange}
                            options={stockTransferToOptions} placeholder={t("txForm.selectPlaceholder")}
                            onCycleOwnerFilter={cycleOwnerFilter} ownerFilterLabel={ownerFilterLabel}
                            behavior={accountSelectBehavior} />
                        </div>
                      </div>
                    </div>
                  ) : isCreditCardAccount ? (
                    <div className="grid grid-cols-[1fr_auto_1fr] gap-3 items-end">
                      <div className="space-y-1">
                        <div className="form-label">{t("txForm.transferFrom")}</div>
                        <div className={REQUIRED_FIELD_CLASS} data-tx-guide-account="true">
                          <SmartSelect mode="single" value={fromAccountId} onChange={v => { setFromAccountId(v); setFromAccountIdEdited(true); setTransferTxCurrency(""); setTransferArrivalAmount(""); }}
                            options={displayTransferOptions} placeholder={t("txForm.selectPlaceholder")}
                            onCreateClick={() => { void openAccountCreate("from"); }} createLabel={t("settings.accounts.add")}
                            onCycleOwnerFilter={cycleOwnerFilter} ownerFilterLabel={ownerFilterLabel}
                            behavior={accountSelectBehavior} />
                        </div>
                      </div>
                      <div className="flex flex-col items-center pb-0.5">
                        <div className="h-6 flex items-center justify-center text-emerald-600 mb-1"><ArrowRight className="w-4 h-4" /></div>
                        <button type="button" className="secondary-button h-9 w-9 px-0 text-slate-700"
                          onClick={swapTransferAccounts} disabled={!fromAccountId && !toAccountId} title={t("txForm.swapAccounts")}><ArrowLeftRight className="w-4 h-4" /></button>
                      </div>
                      <div className="space-y-1">
                        <div className="form-label">{t("txForm.transferTo")}</div>
                        <div className={REQUIRED_FIELD_CLASS}>
                          <SmartSelect mode="single" value={toAccountId} onChange={handleTransferToAccountChange}
                            options={displayTransferOptions} placeholder={t("txForm.selectPlaceholder")}
                            onCreateClick={() => { void openAccountCreate("to"); }} createLabel={t("settings.accounts.add")}
                            onCycleOwnerFilter={cycleOwnerFilter} ownerFilterLabel={ownerFilterLabel}
                            behavior={accountSelectBehavior} />
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="grid grid-cols-[1fr_auto_1fr] gap-3 items-end">
                      <div className="space-y-1">
                        <div className="form-label">{t("txForm.transferFrom")}</div>
                        <div className={REQUIRED_FIELD_CLASS} data-tx-guide-account="true">
                          <SmartSelect mode="single" value={fromAccountId} onChange={(v) => { setFromAccountId(v); setTransferTxCurrency(""); setTransferArrivalAmount(""); }}
                            options={displayTransferOptions} placeholder={t("txForm.selectPlaceholder")}
                            onCreateClick={() => { void openAccountCreate("from"); }} createLabel={t("settings.accounts.add")}
                            onCycleOwnerFilter={cycleOwnerFilter} ownerFilterLabel={ownerFilterLabel}
                            behavior={accountSelectBehavior} />
                        </div>
                      </div>
                      <div className="flex items-center justify-center pb-0.5">
                        <button type="button" className="secondary-button h-9 w-9 px-0 text-slate-700"
                          onClick={swapTransferAccounts} disabled={!fromAccountId && !toAccountId} title={t("txForm.swapAccountsTitle")}><ArrowLeftRight className="w-4 h-4" /></button>
                      </div>
                      <div className="space-y-1">
                        <div className="form-label">{t("txForm.transferTo")}</div>
                        <div className={REQUIRED_FIELD_CLASS}>
                          <SmartSelect mode="single" value={toAccountId} onChange={handleTransferToAccountChange}
                            options={displayTransferOptions} placeholder={t("txForm.selectPlaceholder")}
                            onCreateClick={() => { void openAccountCreate("to"); }} createLabel={t("settings.accounts.add")}
                            onCycleOwnerFilter={cycleOwnerFilter} ownerFilterLabel={ownerFilterLabel}
                            behavior={accountSelectBehavior} />
                        </div>
                      </div>
                    </div>
                  )}

                  {showDepositLotSelect ? (
                    <div className="space-y-1">
                      <div className="form-label">{t("txForm.depositLot")}</div>
                      <div className={REQUIRED_FIELD_CLASS}>
                        <SmartSelect
                          mode="single"
                          value={depositLotId}
                          onChange={setDepositLotId}
                          options={depositLotOptions.map((lot) => ({
                            id: lot.id,
                            label: (lot.fundName ?? "").trim() || (lot.productName ?? "").trim() || t("sidebar.deposit.unnamed"),
                            subLabel: [lot.startDate ?? "", lot.maturityDate ?? "", formatLocalizedMoney(lot.remainingAmount, language)].filter(Boolean).join(" · "),
                          }))}
                          placeholder={depositLotsLoading ? t("common.loading") : t("txForm.selectPlaceholder")}
                          behavior={{ ...accountSelectBehavior, clearable: false }}
                        />
                      </div>
                    </div>
                  ) : null}

                  {/* Row 3: posted date | tags */}
                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1" data-tx-guide-posted-at="true">
                      <div className="form-label">{t("detail.column.postedAt")}</div>
                      <DateStepper
                        value={postedAt}
                        onChange={(value) => {
                          setPostedAt(toDateInputValue(value));
                          setPostedAtEdited(true);
                        }}
                        className="form-input"
                        withTime
                      />
                    </div>
                    <div className="space-y-1">
                      <div className="form-label">{t("detail.column.tags")}</div>
                      <SmartSelect mode="multi" value={selectedTagIds}
                        onChange={(ids) => setSelectedTagIds(ids)}
                        options={tagSelectOptions} placeholder={t("txForm.selectTags")}
                        onInlineCreate={createTagInline}
                        onCreated={handleTagCreated}
                        behavior={{ removableChips: true }}
                      />
                    </div>
                  </div>

                  {/* Row 4: 交易货币（转出侧多币种时可选，决定从哪个币种子户扣款）+ 券包 + 实付金额 + 入账币种 + 入账金额（仅转入信用卡时）。
                      2026-12-23 用户裁定恢复「交易币种 + 入账币种」双下拉：转出侧/转入侧各一个下拉。
                      多币种现金（借记卡、电子钱包）之间转账只有一个入账币种、一个交易金额，不要入账金额；
                      任一侧是单币种账户时入账币种不可改（入账账户为信用卡除外），也不显示入账金额。
                      合计金额（实付 + 券包）是汇总值，单独一行（2026-12-05 用户定） */}
                  {/* Row 4: 交易货币（转出侧，单币种时只读）+ 券包 + 实付金额。
                      入账币种 + 入账金额 + 换算按钮放到合计金额左边（2026-12-23 用户裁定）。
                      多币种现金（借记卡、电子钱包）之间转账只有一个入账币种、一个交易金额，不要入账金额；
                      任一侧是单币种账户时入账币种不可改（入账账户为信用卡除外），也不显示入账金额。 */}
                  <div className={showTransferTxCurrency
                    ? "grid grid-cols-2 items-end gap-3 sm:grid-cols-[5.33rem_6.5rem_minmax(0,1fr)]"
                    : "grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-end gap-3 sm:grid-cols-[6.5rem_minmax(0,1fr)]"}>
                    {showTransferTxCurrency ? (
                      <div className="min-w-0 space-y-1">
                        <div className="form-label">{t("txForm.txnCurrency")}</div>
                        {transferTxCurrencyEditable ? (
                          <CurrencySmartSelect
                            value={transferTxCurrency || transferFromAccountCurrency}
                            onChange={(code) => {
                              setTransferTxCurrency(code === transferFromAccountCurrency ? "" : code);
                              setTransferArrivalAmount("");
                            }}
                            onSubmitted={(code) => {
                              setTransferTxCurrency(code === transferFromAccountCurrency ? "" : code);
                              setTransferArrivalAmount("");
                            }}
                            labelSystem={(code) => t(`entityForm.currency.${code.toLowerCase()}`, { defaultValue: code })}
                            placeholder={t("txForm.txnCurrency")}
                            labelMode="code"
                            minDropdownWidth={168}
                            density="regular"
                          />
                        ) : (
                          <div className="flex h-9 items-center rounded-[10px] border border-slate-200 bg-slate-50 px-3 text-sm font-medium text-slate-600">
                            {transferFromAccountCurrency}
                          </div>
                        )}
                      </div>
                    ) : null}
                    <div className="space-y-1">
                      <div className="form-label">{t("txForm.voucherAmount")}</div>
                      <CalcInput
                        value={voucherAmount}
                        onChange={setVoucherAmount}
                        placeholder={t("txForm.voucherAmountPlaceholder")}
                        label={t("txForm.voucherAmount")}
                        precision={2}
                        inputClassName={VOUCHER_INPUT_CLASS}
                      />
                    </div>
                    <div className="min-w-0 space-y-1">
                      <div className="form-label">{t("txForm.paidAmount")}</div>
                      <CalcInput ref={amountInputRef} value={amount} onChange={setAmount} placeholder={t("txForm.amountExample")} label={t("txForm.paidAmount")} precision={2} />
                    </div>
                  </div>

                  {showTransferCurrency ? (
                    <div className="flex flex-wrap items-end justify-between gap-3 border-t border-slate-200 pt-2">
                      <div className="flex min-w-0 flex-wrap items-end gap-3">
                        <div className="min-w-0 space-y-1">
                          <div className="form-label">{t("txForm.arrivalCurrency")}</div>
                          {transferCurrencyEditable ? (
                            <CurrencySmartSelect
                              value={effectiveTransferArrivalCurrency}
                              onChange={(code) => {
                                setTransferArrivalCurrency(code);
                                setTransferArrivalAmount("");
                              }}
                              onSubmitted={(code) => {
                                setTransferArrivalCurrency(code);
                                setTransferArrivalAmount("");
                              }}
                              labelSystem={(code) => t(`entityForm.currency.${code.toLowerCase()}`, { defaultValue: code })}
                              placeholder={t("txForm.arrivalCurrency")}
                              labelMode="code"
                              minDropdownWidth={168}
                              density="regular"
                            />
                          ) : (
                            <div className="flex h-9 items-center rounded-[10px] border border-slate-200 bg-slate-50 px-3 text-sm font-medium text-slate-600">
                              {effectiveTransferArrivalCurrency}
                            </div>
                          )}
                        </div>
                        {showTransferArrivalAmount ? (
                          <>
                            <div className="w-36 min-w-0 space-y-1">
                              <div className="form-label">{t("txForm.arrivalAmount")}</div>
                              <CalcInput
                                value={transferArrivalSameCurrency ? amount : transferArrivalAmount}
                                onChange={setTransferArrivalAmount}
                                placeholder={transferArrivalSameCurrency ? t("txForm.amountExample") : t("txForm.arrivalAmountPlaceholder")}
                                label={t("txForm.arrivalAmount")}
                                precision={2}
                                readOnly={transferArrivalSameCurrency}
                              />
                            </div>
                            <div className="space-y-1">
                              <button
                                type="button"
                                onClick={() => { void convertTransferArrival(); }}
                                disabled={convertingTransferArrival || transferArrivalSameCurrency}
                                title={t("txForm.convertAmount")}
                                aria-label={t("txForm.convertAmount")}
                                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-slate-200 bg-white text-slate-500 transition-colors hover:bg-slate-50 hover:text-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
                              >
                                <RefreshCw className={`h-3.5 w-3.5 ${convertingTransferArrival ? "animate-spin" : ""}`} />
                              </button>
                            </div>
                          </>
                        ) : null}
                      </div>
                      <div className="ml-auto flex shrink-0 items-baseline gap-2">
                        <span className="text-sm text-slate-500">{t("txForm.totalAmount")}</span>
                        <span className="text-lg font-semibold tabular-nums text-slate-900">
                          {formatAmountDraft(totalAmountWithVoucher(amount, voucherAmount))}
                        </span>
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-baseline justify-between gap-3 border-t border-slate-200 pt-2">
                      <span className="text-sm text-slate-500">{t("txForm.totalAmount")}</span>
                      <span className="text-lg font-semibold tabular-nums text-slate-900">
                        {formatAmountDraft(totalAmountWithVoucher(amount, voucherAmount))}
                      </span>
                    </div>
                  )}

                  {/* Row 5: note + attachment */}
                  <div className="space-y-1">
                    <div className="form-label">{t("detail.column.remark")}</div>
                    <div className="flex items-start gap-2">
                      <ClearableNoteField
                        wrapperClassName="flex-1"
                        name="note"
                        placeholder={t("stockFee.optional")}
                        value={note}
                        onValueChange={setNote}
                        className="form-input"
                      />
                      <EntryAttachmentButton
                        entryId={editEntryId}
                        pendingFiles={pendingAttachmentFiles}
                        onPendingFilesChange={setPendingAttachmentFiles}
                      />
                    </div>
                  </div>
                </div>
              )}

              <input type="hidden" name="type" value={txType} />
            </div>

        </EntryModalShell>
      ) : null}

      {guideTips && open && guideRects && typeof document !== "undefined"
        ? createPortal(
            <>
              <GuideHotspot
                position="fixed"
                zIndex={30010}
                desktopOnly
                rect={guideRects.account}
                guideWidth={guideRects.width}
                guideHeight={guideRects.height}
                title={t("txForm.guide.account.title")}
                text={t("txForm.guide.account.text")}
              />
              <GuideHotspot
                position="fixed"
                zIndex={30010}
                desktopOnly
                rect={guideRects.postedAt}
                guideWidth={guideRects.width}
                guideHeight={guideRects.height}
                title={t("txForm.guide.postedAt.title")}
                text={t("txForm.guide.postedAt.text")}
              />
              <GuideHotspot
                position="fixed"
                zIndex={30010}
                desktopOnly
                rect={guideRects.fixedAsset}
                guideWidth={guideRects.width}
                guideHeight={guideRects.height}
                title={t("txForm.guide.fixedAsset.title")}
                text={t("txForm.guide.fixedAsset.text")}
              />
              <GuideHotspot
                position="fixed"
                zIndex={30010}
                desktopOnly
                rect={guideRects.createButton}
                guideWidth={guideRects.width}
                guideHeight={guideRects.height}
                tone="emerald"
                title={t("txForm.guide.create.title")}
                text={t("txForm.guide.create.text")}
              />
            </>,
            document.body,
          )
        : null}
    {open && categoryNestedOpen && createPortal(
      <NestedAddModal
        mode="compact"
        key={currentCategoryType}
        entityType="category"
        open={categoryNestedOpen}
        onClose={() => setCategoryNestedOpen(false)}
        defaultType={currentCategoryType}
        hiddenFields={["type"]}
        parentCategories={categoryParentOptions}
        existingNames={categoryList.map((category) => getCategoryLeafName(category.label))}
        onCreated={(id, name, extra) => {
          const parentId = extra?.parentId;
          const type = extra?.type ?? currentCategoryType;
          if (parentId) {
            const parent = categoryList.find(c => c.id === parentId);
            const fullLabel = parent ? `${parent.label}.${name}` : name;
            setCategoryList(prev => [...prev, { id, label: fullLabel, parentId, type }]);
          } else {
            // Should not happen — parentId is always required in this context
            const typePrefix = currentCategoryType === "expense" ? "支出" : currentCategoryType === "income" ? "收入" : currentCategoryType;
            setCategoryList(prev => [...prev, { id, label: `${typePrefix}.${name}`, parentId: null, type }]);
          }
          setCategoryId(id);
        }}
      />,
      document.body,
    )}
    {open && accountNestedOpen && createPortal(
      <NestedAddModal
        mode="compact"
        entityType="account"
        open={accountNestedOpen}
        onClose={() => setAccountNestedOpen(false)}
        title={accountCreateTarget === "advance" ? t("txForm.addAdvanceAccount") : undefined}
        allowedAccountKinds={accountCreateTarget === "advance" ? ["settlement"] : undefined}
        extraFields={accountCreateTarget === "advance" ? { counterpartyId: counterpartyInstitutionId } : undefined}
        hiddenFields={accountCreateTarget === "advance" ? ["counterpartyId"] : undefined}
        onCreated={(id, name, extra) => {
          const kind = extra?.kind || "bank_debit";
          const groupId = extra?.groupId?.trim();
          const groupName = extra?.groupName?.trim();
          // 往来对象要跟着新建的账户一起进本地候选：下拉标签靠它补「钱手·往来款」，
          // 否则刚建的往来款账户既搜不到对象名，也认不出归属。
          const createdCounterpartyId = (extra?.counterpartyId ?? "").trim();
          const createdCounterpartyName = (extra?.counterpartyName ?? "").trim();
          const option = {
            id,
            ...accountOptionFromParts({ ...extra, name, kind, groupName }, readAccountDisplaySettings()),
            kind,
            currency: extra?.currency,
            counterpartyId: createdCounterpartyId,
            counterpartyName: createdCounterpartyName,
          };
          setAccountList(prev => [...prev, option]);
          setTransferAccountList(prev => [...prev, option]);
          setLocalAccountSSOpts(prev => appendAccountOptionWithGroup(prev, option, groupId, groupName));
          setLocalTransferAccountSSOpts(prev => appendAccountOptionWithGroup(prev, option, groupId, groupName));
          if (accountCreateTarget === "advance") {
            // 下拉里新建的往来款账户：本次窗口内先用本地列表兜住（等 accounts 刷新
            // 太晚，用户会以为没建成）；同时把「在账户弹窗里嵌套新建的往来对象」
            // 回填到外层，否则 advanceAccountOptions 拿不到对象 id，直接是空列表。
            const ownerCounterpartyId = createdCounterpartyId || (counterpartyInstitutionId || "").trim();
            setLocalAdvanceAccounts((prev) => [
              ...prev.filter((item) => item.id !== id),
              { ...option, counterpartyId: ownerCounterpartyId },
            ]);
            if (ownerCounterpartyId && ownerCounterpartyId !== counterpartyInstitutionId) {
              const ownerName = createdCounterpartyName;
              if (ownerName) {
                setLocalNestedFieldData((prev) => {
                  if (!prev) return prev;
                  const items = prev.counterpartyId ?? [];
                  if (items.some((item) => item.id === ownerCounterpartyId)) return prev;
                  return { ...prev, counterpartyId: [...items, { id: ownerCounterpartyId, name: ownerName }] };
                });
              }
              setCounterpartyInstitutionId(ownerCounterpartyId);
            }
            advanceAccountPinnedRef.current = true;
            setAdvanceAccountId(id);
          } else if (accountCreateTarget === "from") setFromAccountId(id);
          else if (accountCreateTarget === "to") setToAccountId(id);
          else setAccountId(id);
          setAccountNestedOpen(false);
          setAccountCreateTarget("account");
        }}
        nestedFieldData={localNestedFieldData ?? nestedFieldData}
      />,
      document.body,
    )}
    {open && fixedAssetAccountNestedOpen && createPortal(
      <NestedAddModal
        mode="compact"
        entityType="account"
        open={fixedAssetAccountNestedOpen}
        onClose={() => setFixedAssetAccountNestedOpen(false)}
        title={t("txForm.createFixedAssetAccount")}
        nameLabel={t("txForm.fixedAssetAccountName")}
        namePlaceholder={t("txForm.fixedAssetAccountPlaceholder")}
        defaultType="investment"
        extraFields={{ kind: "investment", investProductType: "property" }}
        hiddenFields={["kind", "investProductType", "institutionId", "fundUnitsDecimals", "tradingCalendar", "costBasisMethod"]}
        onCreated={(id, name, extra) => {
          const kind = "investment";
          const groupId = extra?.groupId?.trim();
          const groupName = extra?.groupName?.trim();
          const option = {
            id,
            ...accountOptionFromParts({ ...extra, name, kind, groupName, investProductType: "property" }, readAccountDisplaySettings()),
            kind,
            investProductType: "property",
            currency: extra?.currency,
          };
          setFixedAssetAccountList((prev) => [...prev, option]);
          setLocalFixedAssetAccountSSOpts((prev) => appendAccountOptionWithGroup(prev, option, groupId, groupName));
          setFixedAssetLinked(true);
          setFixedAssetAccountId(id);
          setFixedAssetAccountNestedOpen(false);
          setFixedAssetAccountAutoOpen(false);
        }}
        nestedFieldData={localNestedFieldData ?? nestedFieldData}
      />,
      document.body,
    )}
    {open && locationNestedOpen && createPortal(
      <NestedAddModal
        mode="compact"
        entityType="counterparty"
        open={locationNestedOpen}
        onClose={() => setLocationNestedOpen(false)}
        title={t("txForm.addMerchant")}
        defaultType="merchant"
        allowedCounterpartyTypes={["merchant"]}
        hiddenFields={["type"]}
        existingNames={((localNestedFieldData ?? nestedFieldData)?.merchantId ?? []).map((item) => item.name)}
        onCreated={(id, name, extra) => {
          setLocalNestedFieldData((prev) => ({
            ...(prev ?? nestedFieldData ?? {}),
            merchantId: [...((prev ?? nestedFieldData)?.merchantId ?? []), { id, name, type: extra?.type ?? "merchant" }],
          }));
          setLocationId(id);
          setLocationNestedOpen(false);
        }}
      />,
      document.body,
    )}
    {open && counterpartyNestedOpen && createPortal(
      <EntityCreateForm
        mode="full"
        layout="modal"
        entityType="counterparty"
        open={counterpartyNestedOpen}
        onClose={() => setCounterpartyNestedOpen(false)}
        defaultType="person"
        allowedCounterpartyTypes={["person", "organization"]}
        existingNames={(localNestedFieldData?.counterpartyId ?? nestedFieldData?.counterpartyId ?? []).map((item) => item.name)}
        onCreated={(id, name, extra) => {
          const next = { id, name, type: extra?.type ?? "person" };
          setLocalNestedFieldData((prev) => ({
            ...(prev ?? nestedFieldData ?? {}),
            counterpartyId: [...((prev ?? nestedFieldData)?.counterpartyId ?? []), next],
          }));
          advanceAccountPinnedRef.current = false;
          setAdvanceAccountId("");
          setCounterpartyInstitutionId(id);
          setCounterpartyNestedOpen(false);
        }}
      />,
      document.body,
    )}
    {open && institutionNestedOpen && createPortal(
      <NestedAddModal
        mode="compact"
        entityType="institution"
        open={institutionNestedOpen}
        onClose={() => setInstitutionNestedOpen(false)}
        defaultType="payment"
        title={t("txForm.addInstitution")}
        nameLabel={t("txForm.institutionName")}
        namePlaceholder={t("txForm.institutionNamePlaceholder")}
        allowedInstitutionTypes={[...INCOME_EXPENSE_INSTITUTION_TYPES]}
        existingNames={incomeExpenseInstitutionOptions.map((item) => item.name)}
        onCreated={(id, name, extra) => {
          const next = { id, name, type: extra?.type ?? "payment" };
          setLocalNestedFieldData((prev) => {
            const base = prev ?? nestedFieldData ?? {};
            return {
              ...base,
              institutionId: [...(base.institutionId ?? []), next],
              counterpartyId: base.counterpartyId ?? [],
            };
          });
          setCounterpartyInstitutionId(id);
          setInstitutionNestedOpen(false);
        }}
      />,
      document.body,
    )}
    </>
  );
}
