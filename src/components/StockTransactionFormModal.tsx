"use client";

import { accountOptionFromParts } from "@/lib/account-display";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";

import { EntryAttachmentButton, uploadEntryAttachmentFiles } from "./EntryAttachmentPanel";
import { CalcInput } from "./CalcInput";
import { ClearableNoteField } from "./ClearableNoteField";
import { DateStepper } from "./DateStepper";
import { EntityCreateForm } from "./EntityCreateForm";
import { RepoEntryFields, type RepoCashAccountOption, type RepoEntryEditing, type RepoEntryFieldsHandle } from "./repo-entry/RepoEntryFields";
import { SmartSelect, type SmartSelectOption } from "./SmartSelect";
import { STOCK_HOLDING_COLLAPSED_GROUPS, buildStockHoldingSelectOptions } from "./stockHoldingSelect";
import { useAccountSSFilter } from "./accountSSFilter";
import { dispatchFinanceDataChanged } from "@/lib/client/refresh";
import { runBackgroundCommit, type BackgroundCommitStep } from "@/lib/client/background-commit";
import { showToast } from "@/lib/client/confirm-dialog";
import { isEntryConversionRequest } from "@/lib/client/entry-conversion";
import { useCloseOnNavigation } from "@/lib/client/useCloseOnNavigation";
/** 记账弹窗整窗外壳：宽度/标题栏/表单/FT 页签卡片/固定页脚/高度锁定统一由它负责。 */
import { EntryModalShell } from "@/components/EntryModalShell";
import { EntryConvertHeaderAction } from "@/components/EntryConvertHeaderAction";
import { recordRecentAccounts, sortByAccountUsage, useAccountUsage } from "@/lib/client/recentAccounts";
import {
  invalidateStockHoldingsCache,
  readStockHoldingsCache,
  stockHoldingsCacheKey,
  writeStockHoldingsCache,
  type StockHoldingRow,
} from "@/lib/client/stock-holdings-cache";
import { formatAmountDraft, formatMoneyWithCurrencyCode as formatMoney } from "@/lib/format";
import { stripRepoNotePrefix } from "@/lib/repo";
import { formatStockQuantity, stockQuantityDecimals } from "@/lib/stock/market";
import { todayDateLocalYmd as todayDateInputValue } from "@/lib/date-utils";
import { useI18n } from "@/lib/i18n";

type StockTransactionAction =
  | "buy"
  | "sell"
  | "dividend"
  | "bonus_share"
  | "split_share"
  | "merge_share"
  | "fee_adjustment"
  | "tax_adjustment"
  | "tax_refund";

type StockModalAction = "buy" | "sell" | "dividend" | "share_change" | "tax" | "repo";

/**
 * 「股息税」页签下的三个底层动作：
 * - tax_adjustment：券商补扣红利税（资金流出、冲减历史收益）
 * - tax_refund：券商退还多扣的红利税（资金流入、回补历史收益）
 * - fee_adjustment：纯费用调整（资金流出）
 */
type StockAdjustAction = Extract<StockTransactionAction, "tax_adjustment" | "tax_refund" | "fee_adjustment">;

/** 明细页「编辑」逆回购借出行时携带的最小信息，条款再由 /api/v1/repo/overview 补齐。 */
type RepoEditEventDetail = {
  entryId: string;
  lotId?: string | null;
  stockAccountId?: string | null;
  cashAccountId?: string | null;
  code?: string | null;
  principal?: number | null;
  tradeDate?: string | null;
  termDays?: number | null;
  maturityDate?: string | null;
  settled?: boolean;
  note?: string | null;
};
type StockDividendMode = "cash" | "shares" | "cash_shares";
type SubmitMode = "close" | "repeat";

type AccountOption = {
  id: string;
  name?: string;
  label: string;
  subLabel?: string;
  title?: string;
  hoverTitle?: string;
  kind?: string | null;
  groupId?: string | null;
  groupName?: string | null;
  institutionId?: string | null;
  institutionType?: string | null;
  investProductType?: string | null;
  currency?: string | null;
};

type CreatedAccountPayload = {
  id: string;
  name: string;
  kind?: string | null;
  currency?: string | null;
  investProductType?: string | null;
  groupId?: string | null;
  institutionId?: string | null;
  AccountGroup?: { id?: string; name?: string | null } | null;
  Institution?: { id?: string; name?: string | null; shortName?: string | null; type?: string | null } | null;
};

type CreatedAccountResponse = {
  ok?: boolean;
  error?: string;
  account?: CreatedAccountPayload;
  brokerageCashAccount?: CreatedAccountPayload | null;
};

type StockAccountCreatedExtra = {
  kind?: string;
  groupId?: string;
  groupName?: string;
  institutionId?: string;
  institutionName?: string;
  institutionShortName?: string;
  currency?: string;
  brokerageCashAccount?: CreatedAccountPayload | null;
};

type InvestmentAccountsResponse = {
  ok?: boolean;
  accounts?: Array<{
    id: string;
    name: string;
    investProductType?: string | null;
    currency?: string | null;
    institutionName?: string | null;
    institutionId?: string | null;
    institutionType?: string | null;
    groupId?: string | null;
    groupName?: string | null;
  }>;
};

type StockSecurityLookupResponse = {
  ok?: boolean;
  error?: string;
  data?: {
    security?: {
      id: string;
      market: string;
      stockCode: string;
      stockName?: string | null;
      currency?: string | null;
      exchange?: string | null;
    } | null;
  };
};

type SellStockHolding = StockHoldingRow;

type StockHoldingsResponse = {
  ok?: boolean;
  error?: string;
  data?: {
    holdings?: SellStockHolding[];
  };
};

type StockFeeEstimateResponse = {
  ok?: boolean;
  error?: string;
  data?: {
    grossAmount?: number;
    fees?: {
      fee?: number | null;
      commission?: number | null;
      stampTax?: number | null;
      transferFee?: number | null;
      exchangeFee?: number | null;
      regulatoryFee?: number | null;
      otherFee?: number | null;
    };
    totalFee?: number;
    cashAmount?: number;
    updatedMarketDefaultCount?: number;
  };
};

type FeeDraftKey = "stampTax" | "commission" | "surcharge" | "transferFee";
type FeeDraftState = Record<FeeDraftKey, string>;

/** 「保存并再记一笔」立即切到下一笔时留下的上一笔草稿，后台写库失败时用来把这一笔填回表单。 */
type StockRepeatDraftSnapshot = {
  quantity: string;
  price: string;
  grossAmount: string;
  netAmount: string;
  feeEstimate: NonNullable<StockFeeEstimateResponse["data"]> | null;
  feeEstimateLoading: boolean;
  feeEstimateError: string;
  feeEstimateStatus: string;
  feeDraft: FeeDraftState;
  feeManualOverride: Record<FeeDraftKey, boolean>;
  feeTotalOverride: string | null;
  amountTotalOverride: string | null;
  note: string;
  requestId: string | null;
  conversionEntry: boolean;
  pendingAttachmentFiles: File[];
  attachmentEntryId: string | null;
  autoCreateAttempted: boolean;
  cashAccountTouched: boolean;
};

const EMPTY_FEE_DRAFT: FeeDraftState = {
  stampTax: "",
  commission: "",
  surcharge: "",
  transferFee: "",
};
const FEE_DRAFT_KEYS: FeeDraftKey[] = ["stampTax", "commission", "surcharge", "transferFee"];

type StockCreateEventDetail = {
  requestId?: string;
  defaultStockAccountId?: string;
  defaultCashAccountId?: string;
  defaultDate?: string;
  defaultAmount?: number;
  defaultAction?: StockModalAction;
  /** 持仓页当前选中的股票：任何页签打开窗口都先落到这只，不用再点下拉。 */
  defaultSecurityId?: string;
  defaultStockCode?: string;
  defaultStockName?: string;
  defaultMarket?: string;
  /** 期初建账：无资金来源、不生成现金分录，source 记 opening。 */
  opening?: boolean;
};

type StockEditEventDetail = {
  requestId?: string;
  transaction: {
    id: string;
    stockAccountId: string;
    cashAccountId?: string | null;
    securityId?: string | null;
    market: string;
    stockCode: string;
    stockName?: string | null;
    action: string;
    source?: string | null;
    tradeDate: string;
    settleDate?: string | null;
    grossAmount?: number | null;
    netAmount?: number | null;
    quantity?: number | null;
    price?: number | null;
    brokerTradeId?: string | null;
    note?: string | null;
  };
};

const STOCK_ACTIONS: Array<{ key: StockModalAction; labelKey: string; tone: string }> = [
  { key: "buy", labelKey: "stockPanel.action.buy", tone: "bg-blue-600 text-white border-blue-600" },
  { key: "sell", labelKey: "stockPanel.action.sell", tone: "bg-orange-600 text-white border-orange-600" },
  { key: "dividend", labelKey: "stockPanel.action.dividend", tone: "bg-emerald-600 text-white border-emerald-600" },
  { key: "share_change", labelKey: "stockTx.action.shareChange", tone: "bg-violet-600 text-white border-violet-600" },
  // 股息红利税被券商补扣、或纯费用调整：只有一笔扣款，不碰持股数量与成本。
  { key: "tax", labelKey: "stockTx.action.taxTab", tone: "bg-rose-600 text-white border-rose-600" },
  // 逆回购并入这个窗口：只有一个「借出」动作，到期自动回款，所以没有回款页签。
  { key: "repo", labelKey: "repoForm.tabTitle", tone: "bg-teal-600 text-white border-teal-600" },
];

const SHARE_CHANGE_ACTIONS = [
  { key: "bonus_share", labelKey: "stockTx.shareChange.bonusShare" },
  { key: "split_share", labelKey: "stockTx.shareChange.splitShare" },
  { key: "merge_share", labelKey: "stockTx.shareChange.mergeShare" },
];

const ADJUST_ACTIONS: Array<{ key: StockAdjustAction; labelKey: string }> = [
  { key: "tax_adjustment", labelKey: "stockTx.adjustType.tax" },
  { key: "tax_refund", labelKey: "stockTx.adjustType.taxRefund" },
  { key: "fee_adjustment", labelKey: "stockTx.adjustType.fee" },
];
function parseNumber(value: string) {
  const num = Number(String(value).replace(/,/g, "").trim());
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

function sumFeeValues(values: Array<number | null | undefined>) {
  return values.reduce<number>((sum, value) => sum + Math.max(0, Number(value ?? 0)), 0);
}

function feeDraftValue(value: number | null | undefined) {
  return value == null || !Number.isFinite(Number(value)) ? "" : String(Number(value));
}

/** 汇总框（费用小计 / 金额合计）显示的值：纯数字两位小数，不带币种后缀。 */
function formatStockAmountValue(value: number) {
  return Number.isFinite(value) ? value.toFixed(2) : "";
}

/**
 * 手改「费用小计」后，把总额按原比例摊回四个明细框（残差分给「附加费」）。
 * 必须摊回去：明细才是提交给后端的费用字段，只改汇总框不摊明细，后端仍按旧费用记账，
 * 现金和持仓成本就跟用户看到的对不上了。正负调整都能表达（每项都非负）。
 */
function distributeFeeDraftTotal(total: number, draft: FeeDraftState): FeeDraftState {
  if (!(total > 0)) return { ...EMPTY_FEE_DRAFT };
  const current = FEE_DRAFT_KEYS.map((key) => Math.max(0, parseFeeDraftValue(draft[key]) ?? 0));
  const sum = current.reduce((acc, value) => acc + value, 0);
  if (sum <= 0) {
    // 还没有任何明细（估算没回来或都被清空）：整体记到附加费，它本来就是「其他费用」的兜底项。
    return { ...EMPTY_FEE_DRAFT, surcharge: formatStockAmountValue(total) };
  }
  const parts = current.map((value) => Math.round((total * value / sum) * 100) / 100);
  const surchargeIndex = FEE_DRAFT_KEYS.indexOf("surcharge");
  const partsSum = parts.reduce((acc, value) => acc + value, 0);
  parts[surchargeIndex] = Math.max(0, Math.round((parts[surchargeIndex] + (total - partsSum)) * 100) / 100);
  const next = { ...EMPTY_FEE_DRAFT };
  FEE_DRAFT_KEYS.forEach((key, index) => {
    next[key] = formatStockAmountValue(parts[index]);
  });
  return next;
}

function parseFeeDraftValue(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function normalizeStockCode(value: string) {
  return value.trim().toUpperCase();
}

function hasUsableDisplayStockName(value: string, stockCode: string) {
  const name = value.trim();
  const code = normalizeStockCode(stockCode);
  return Boolean(name && name !== code);
}

function inferStockMarketFromCode(value: string) {
  const code = normalizeStockCode(value);
  if (/^\d{6}$/.test(code)) return "CN";
  if (/^\d{5}$/.test(code)) return "HK";
  if (/^[A-Z][A-Z0-9.-]{0,9}$/.test(code)) return "US";
  return "CN";
}

function currencyForStockMarket(market: string, fallbackCurrency?: string | null) {
  const normalizedMarket = market.trim().toUpperCase();
  if (normalizedMarket === "CN" || normalizedMarket === "CN_SH" || normalizedMarket === "CN_SZ") return "CNY";
  if (normalizedMarket === "HK") return "HKD";
  if (normalizedMarket === "US") return "USD";
  return (fallbackCurrency || "CNY").toUpperCase();
}

function sameBrokerageFundingAccount(stockAccount: AccountOption | null, cashAccount: AccountOption) {
  if (!stockAccount?.institutionId || cashAccount.institutionId !== stockAccount.institutionId) return false;
  if (stockAccount.groupId && cashAccount.groupId && cashAccount.groupId !== stockAccount.groupId) return false;
  if (stockAccount.currency && cashAccount.currency && cashAccount.currency !== stockAccount.currency) return false;
  return true;
}

function isSelectableStockFundingAccount(account: AccountOption) {
  return account.kind === "cash" || account.kind === "bank_debit" || account.kind === "ewallet";
}

function mergeAccounts(primary: AccountOption[], secondary: AccountOption[]) {
  const result: AccountOption[] = [];
  const seen = new Set<string>();
  for (const item of [...primary, ...secondary]) {
    if (!item.id || seen.has(item.id)) continue;
    seen.add(item.id);
    result.push(item);
  }
  return result;
}

function mergeOptions(primary: SmartSelectOption[] | undefined, secondary: SmartSelectOption[] | undefined) {
  const result: SmartSelectOption[] = [];
  const seen = new Set<string>();
  for (const item of [...(primary ?? []), ...(secondary ?? [])]) {
    if (!item.id || seen.has(item.id)) continue;
    seen.add(item.id);
    result.push(item);
  }
  return result;
}

function createdAccountToOption(account: NonNullable<CreatedAccountResponse["account"]>, t: (key: string) => string): AccountOption {
  // 走统一入口：按「账户显示格式」渲染，不再手拼机构·名称。
  const label = accountOptionFromParts({
    id: account.id,
    name: account.name,
    kind: account.kind ?? "investment",
    institutionName: account.Institution?.name,
    institutionShortName: account.Institution?.shortName,
    currency: account.currency,
    groupName: account.AccountGroup?.name,
  }).label;
  return {
    id: account.id,
    name: account.name,
    label,
    subLabel: [
      account.AccountGroup?.name ?? "",
      t("stockPanel.stockAccountTitle"),
    ].filter(Boolean).join(" · "),
    kind: account.kind ?? "investment",
    groupId: account.groupId ?? account.AccountGroup?.id ?? null,
    groupName: account.AccountGroup?.name ?? null,
    institutionId: account.institutionId ?? account.Institution?.id ?? null,
    institutionType: account.Institution?.type ?? null,
    investProductType: "stock",
    currency: account.currency ?? "CNY",
  };
}

function createdCashAccountToOption(account: CreatedAccountPayload, t: (key: string) => string): AccountOption {
  const institutionName = account.Institution?.shortName?.trim() || account.Institution?.name?.trim() || "";
  const groupName = account.AccountGroup?.name?.trim() || "";
  const labelParts = account.name.includes(institutionName)
    ? [groupName, account.name]
    : [groupName, institutionName, account.name];
  const label = labelParts.filter(Boolean).join("·") || account.name;
  return {
    id: account.id,
    name: account.name,
    label,
    subLabel: [
      account.AccountGroup?.name ?? "",
      t("stockTx.brokerageCashAccountSubLabel"),
    ].filter(Boolean).join(" · "),
    kind: account.kind ?? "ewallet",
    groupId: account.groupId ?? account.AccountGroup?.id ?? null,
    groupName: account.AccountGroup?.name ?? null,
    institutionId: account.institutionId ?? account.Institution?.id ?? null,
    institutionType: account.Institution?.type ?? null,
    investProductType: account.investProductType ?? null,
    currency: account.currency ?? "CNY",
  };
}

function inferBrokerageNameFromStockAccount(account: AccountOption | null, defaultStockAccountName: string) {
  if (!account) return "";
  const accountName = account.name?.trim() || "";
  const groupName = account.groupName?.trim() || "";
  for (const label of [account.label, account.title, account.hoverTitle]) {
    const parts = (label ?? "").split("·").map((part) => part.trim()).filter(Boolean);
    // Data matching: exclude a generic stock-account label part from the parsed brokerage name.
    const candidate = parts.find((part) => part !== accountName && part !== groupName && part !== defaultStockAccountName);
    if (candidate) return candidate;
  }
  return "";
}

function investmentAccountToOption(account: NonNullable<InvestmentAccountsResponse["accounts"]>[number], t: (key: string) => string): AccountOption {
  // 走统一入口：按「账户显示格式」渲染，不再手拼机构·名称。
  const label = accountOptionFromParts({
    id: account.id,
    name: account.name,
    kind: "investment",
    institutionName: account.institutionName,
    currency: account.currency,
    groupName: account.groupName,
    investProductType: "stock",
  }).label;
  return {
    id: account.id,
    name: account.name,
    label,
    subLabel: t("stockPanel.stockAccountTitle"),
    kind: "investment",
    investProductType: "stock",
    groupId: account.groupId ?? null,
    groupName: account.groupName ?? null,
    institutionId: account.institutionId ?? null,
    institutionType: account.institutionType ?? null,
    currency: account.currency ?? "CNY",
  };
}

function accountToSmartOption(account: AccountOption): SmartSelectOption {
  return {
    id: account.id,
    label: account.label,
    subLabel: account.subLabel,
    title: account.title ?? account.hoverTitle,
    parentId: account.groupId ? `group:${account.groupId}` : undefined,
    kind: account.kind ?? null,
    investProductType: "stock",
    institutionId: account.institutionId ?? null,
    currency: account.currency ?? null,
  };
}

function cashAccountToSmartOption(account: AccountOption): SmartSelectOption {
  return {
    id: account.id,
    label: account.label,
    subLabel: account.subLabel,
    title: account.title ?? account.hoverTitle,
    parentId: account.groupId ? `group:${account.groupId}` : undefined,
    kind: account.kind ?? null,
    investProductType: account.investProductType ?? null,
    institutionId: account.institutionId ?? null,
    currency: account.currency ?? null,
  };
}

function resolveDefaultCashAccountId(params: {
  explicitCashAccountId?: string;
  stockAccountId?: string;
  stockAccounts: AccountOption[];
  cashAccounts: AccountOption[];
  fallbackCashAccountId?: string;
}) {
  const cashIds = new Set(params.cashAccounts.map((account) => account.id));
  const stockAccount = params.stockAccounts.find((account) => account.id === params.stockAccountId) ?? null;
  const explicit = params.explicitCashAccountId?.trim();
  if (explicit && (cashIds.has(explicit) || explicit === params.stockAccountId)) return explicit;

  const fallback = params.fallbackCashAccountId?.trim();
  if (fallback && cashIds.has(fallback)) return fallback;

  const sameInstitutionCash = params.cashAccounts.find((account) => sameBrokerageFundingAccount(stockAccount, account)) ?? null;
  if (sameInstitutionCash?.id) return sameInstitutionCash.id;

  return "";
}

function quantityLabelForAction(t: (key: string) => string, action: StockTransactionAction) {
  if (action === "bonus_share") return t("stockTx.quantity.bonusShare");
  if (action === "split_share") return t("stockTx.quantity.splitShare");
  if (action === "merge_share") return t("stockTx.quantity.mergeShare");
  return t("stockTx.quantity");
}

function amountLabelForAction(t: (key: string) => string, action: StockModalAction) {
  if (action === "dividend") return t("stockTx.dividendAmount");
  if (action === "tax") return t("stockTx.adjustAmount");
  return t("stockPanel.colGrossAmount");
}

export function StockTransactionFormModal({
  defaultStockAccountId,
  defaultCashAccountId,
  stockAccounts = [],
  stockAccountSSOptions,
  cashAccounts = [],
  cashAccountSSOptions,
  editInvestmentAction,
  embedded = false,
}: {
  defaultStockAccountId?: string;
  defaultCashAccountId?: string;
  stockAccounts?: AccountOption[];
  stockAccountSSOptions?: SmartSelectOption[];
  cashAccounts?: AccountOption[];
  cashAccountSSOptions?: SmartSelectOption[];
  /** 明细页的编辑动作：逆回购行编辑保存时复用，服务端按原行仍按逆回购落账。 */
  editInvestmentAction?: (formData: FormData) => Promise<{ ok: boolean; error?: string }>;
  /** 嵌入统一「期初建账」窗口：不画自己的整窗外壳，直接以「期初建账」口径打开表单。 */
  embedded?: boolean;
}) {
  const today = useMemo(() => todayDateInputValue(), []);
  const accountUsage = useAccountUsage();
  const { t, language } = useI18n();

  const [open, setOpen] = useState(false);
  const [requestId, setRequestId] = useState<string | null>(null);
  /** 本次新建来自「转换交易」：保存后要删原记录，因此不提供「保存并再记一笔」。 */
  const [conversionEntry, setConversionEntry] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [stockAccountId, setStockAccountId] = useState(defaultStockAccountId ?? "");
  const [cashAccountId, setCashAccountId] = useState(defaultCashAccountId ?? "");
  const [localStockAccounts, setLocalStockAccounts] = useState<AccountOption[]>(stockAccounts);
  const [localStockSSOptions, setLocalStockSSOptions] = useState<SmartSelectOption[] | undefined>(stockAccountSSOptions);
  const [localCashAccounts, setLocalCashAccounts] = useState<AccountOption[]>(cashAccounts);
  const [localCashSSOptions, setLocalCashSSOptions] = useState<SmartSelectOption[] | undefined>(cashAccountSSOptions);
  const [autoCreatingAccount, setAutoCreatingAccount] = useState(false);
  const [autoCreateError, setAutoCreateError] = useState("");
  const [nestedAccountOpen, setNestedAccountOpen] = useState(false);
  const [nestedCashAccountOpen, setNestedCashAccountOpen] = useState(false);
  const autoCreateAttemptedRef = useRef(false);
  const cashAccountTouchedRef = useRef(false);
  const feeManualOverrideRef = useRef<Record<FeeDraftKey, boolean>>({
    stampTax: false,
    commission: false,
    surcharge: false,
    transferFee: false,
  });

  const [action, setAction] = useState<StockModalAction>("buy");
  const [openingMode, setOpeningMode] = useState(false);
  const [dividendMode, setDividendMode] = useState<StockDividendMode>("cash");
  const [shareChangeAction, setShareChangeAction] = useState<Extract<StockTransactionAction, "bonus_share" | "split_share" | "merge_share">>("bonus_share");
  // 税费调整页签：默认「股息/红利税」，编辑历史 fee_adjustment 行时保持原类型。
  const [adjustAction, setAdjustAction] = useState<StockAdjustAction>("tax_adjustment");
  const [market, setMarket] = useState("CN");
  const [stockCode, setStockCode] = useState("");
  const [stockName, setStockName] = useState("");
  const [selectedSecurityId, setSelectedSecurityId] = useState("");
  /**
   * 打开弹窗时要默认选中的股票（来自持仓页当前选中行）。持仓列表是异步拉的，
   * 先把它存下来，等列表回来后匹配上再选中，用掉一次即清空。
   */
  const [prefillStock, setPrefillStock] = useState<{ securityId: string; stockCode: string } | null>(null);
  const [sellHoldings, setSellHoldings] = useState<SellStockHolding[]>([]);
  const [sellHoldingsLoading, setSellHoldingsLoading] = useState(false);
  const [sellHoldingsError, setSellHoldingsError] = useState("");
  /** 当前 sellHoldings 属于哪个「账户 + 口径 + 交易日」：改日期后要等这一份落地才重新对齐。 */
  const [sellHoldingsKey, setSellHoldingsKey] = useState("");
  /** 记账成功后自增：让持仓下拉重拉一次（缓存已作废），「保存并再记一笔」不会拿着旧数量。 */
  const [holdingsRefreshTick, setHoldingsRefreshTick] = useState(0);
  const [tradeDate, setTradeDate] = useState(today);
  // 到账日 / 交割日：留空表示与交易日期相同。资金账户侧明细把它当「生效日」
  // （排序、日期列、余额），投资账户侧仍显示交易日期（2026-10-17）。
  const [settleDate, setSettleDate] = useState("");
  const [quantity, setQuantity] = useState("");
  // 后台写库期间用户可能已经填下一笔：失败回调靠这个 ref 判断表单是否还停在刚清空的下一笔。
  const quantityValueRef = useRef(quantity);
  quantityValueRef.current = quantity;
  const [price, setPrice] = useState("");
  const [grossAmount, setGrossAmount] = useState("");
  const [netAmount, setNetAmount] = useState("");
  const [stockLookupLoading, setStockLookupLoading] = useState(false);
  const [feeEstimate, setFeeEstimate] = useState<NonNullable<StockFeeEstimateResponse["data"]> | null>(null);
  const [feeEstimateLoading, setFeeEstimateLoading] = useState(false);
  const [feeEstimateError, setFeeEstimateError] = useState("");
  const [feeEstimateStatus, setFeeEstimateStatus] = useState("");
  const [feeDraft, setFeeDraft] = useState<FeeDraftState>(EMPTY_FEE_DRAFT);
  /**
   * 「费用小计 / 金额合计」自动算，但允许手改：值非 null 表示用户改过，以用户的值为准，
   * 清空输入即回到自动。改小计会把总额摊回四个明细框，改合计则作为实际收付金额提交。
   */
  const [feeTotalOverride, setFeeTotalOverride] = useState<string | null>(null);
  const [amountTotalOverride, setAmountTotalOverride] = useState<string | null>(null);
  const [pendingAttachmentFiles, setPendingAttachmentFiles] = useState<File[]>([]);
  const [attachmentEntryId, setAttachmentEntryId] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  // 「逆回购」页签由 RepoEntryFields 自己发请求，这里只借用状态位锁页脚按钮。
  const [repoSubmitting, setRepoSubmitting] = useState(false);
  const [repoResetKey, setRepoResetKey] = useState(0);
  // 逆回购编辑：从明细页「编辑」进来时回填存单条款，保存走 editInvestmentAction。
  const [repoEditing, setRepoEditing] = useState<RepoEntryEditing | null>(null);
  const repoFieldsRef = useRef<RepoEntryFieldsHandle>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const submitModeRef = useRef<SubmitMode>("close");

  const resetFeeDraft = useCallback(() => {
    feeManualOverrideRef.current = {
      stampTax: false,
      commission: false,
      surcharge: false,
      transferFee: false,
    };
    setFeeDraft({ ...EMPTY_FEE_DRAFT });
    setFeeTotalOverride(null);
    setAmountTotalOverride(null);
    setPendingAttachmentFiles([]);
    setAttachmentEntryId(null);
  }, []);

  const updateFeeDraft = useCallback((key: FeeDraftKey, value: string) => {
    feeManualOverrideRef.current[key] = value.trim().length > 0;
    setFeeDraft((prev) => ({ ...prev, [key]: value }));
    // 改了某个明细，小计与合计要重新按明细自动算，否则会跟手改值打架。
    setFeeTotalOverride(null);
    setAmountTotalOverride(null);
  }, []);

  useEffect(() => {
    setLocalStockAccounts((prev) => mergeAccounts(stockAccounts, prev));
  }, [stockAccounts]);

  useEffect(() => {
    setLocalStockSSOptions((prev) => mergeOptions(stockAccountSSOptions, prev));
  }, [stockAccountSSOptions]);

  useEffect(() => {
    setLocalCashAccounts((prev) => mergeAccounts(cashAccounts, prev));
  }, [cashAccounts]);

  useEffect(() => {
    setLocalCashSSOptions((prev) => mergeOptions(cashAccountSSOptions, prev));
  }, [cashAccountSSOptions]);

  const stockAccountOptions = useMemo<SmartSelectOption[]>(
    () => {
      const fallback = localStockAccounts.map(accountToSmartOption);
      const scoped = (localStockSSOptions ?? []).filter((option) => option.isHeader || option.investProductType === "stock" || localStockAccounts.some((account) => account.id === option.id));
      return mergeOptions(scoped.length > 0 ? scoped : fallback, fallback);
    },
    [localStockAccounts, localStockSSOptions],
  );
  const { ownerFilterLabel, cycleOwnerFilter, filteredOptions } = useAccountSSFilter(stockAccountOptions);
  const selectedAccount = localStockAccounts.find((account) => account.id === stockAccountId) ?? null;
  const eligibleCashAccounts = useMemo(
    () => localCashAccounts.filter(isSelectableStockFundingAccount),
    [localCashAccounts],
  );
  const eligibleCashAccountOptions = useMemo<SmartSelectOption[]>(() => {
    const fallback = eligibleCashAccounts.map(cashAccountToSmartOption);
    const eligibleIds = new Set(eligibleCashAccounts.map((account) => account.id));
    const scoped = (localCashSSOptions ?? []).filter((option) => option.isHeader || eligibleIds.has(option.id));
    return mergeOptions(scoped.length > 0 ? scoped : fallback, fallback);
  }, [eligibleCashAccounts, localCashSSOptions]);
  const selectedCashAccount = eligibleCashAccounts.find((account) => account.id === cashAccountId)
    ?? null;
  // 逆回购页签复用同一批资金账户（现金 / 借记卡 / 电子钱包）。
  const repoCashAccounts = useMemo<RepoCashAccountOption[]>(
    () => eligibleCashAccounts.map((account) => ({
      id: account.id,
      label: account.label,
      title: account.hoverTitle ?? account.title ?? null,
      kind: account.kind ?? null,
      institutionId: account.institutionId ?? null,
    })),
    [eligibleCashAccounts],
  );
  /**
   * 持仓下拉（卖出 / 分红 / 股本变动 / 股息税共用）：当前持仓一组、已清仓一组。
   * 分组、parentId、默认收起都在 buildStockHoldingSelectOptions 里统一处理，
   * 各页签只是数据源不同：股息税 includeZero=1 拉全量；分红按交易日回放但带 includeZero
   * （登记日后清仓的仍在分红名单）；卖出/股本变动按交易日回放、只认正持仓。
   */
  const holdingSelectOptions = useMemo<SmartSelectOption[]>(() => {
    // 编辑历史行时那只股票可能已经不在持仓表里（换过账户、或资料被清理），补进列表避免下拉显示空白。
    const extras: SmartSelectOption[] = selectedSecurityId
      ? [{
          id: selectedSecurityId,
          label: stockName?.trim() || stockCode || t("stockTx.taxHoldingStock"),
          subLabel: stockCode,
        }]
      : [];
    return buildStockHoldingSelectOptions(
      sellHoldings,
      { active: t("stockTx.holdingGroupActive"), closed: t("stockTx.holdingGroupClosed") },
      (holding, closed) => (closed
        ? `${holding.stockCode} · ${t("stockTx.holdingGroupClosed")}`
        : `${holding.stockCode} · ${t("stockTx.holdingCurrentQuantitySubLabel", { quantity: formatStockQuantity(holding.quantity, holding.market, holding.stockCode, language) })}`),
      extras,
    );
  }, [language, selectedSecurityId, sellHoldings, stockCode, stockName, t]);
  const selectedSellHolding = sellHoldings.find((holding) => holding.securityId === selectedSecurityId) ?? null;

  /**
   * 切页签 / 改交易日后要按新口径重新对齐「当前这只股票」：持仓列表可能换了一份
   * （股息税 includeZero=1；分红按交易日回放但带 includeZero；卖出/股本变动只含正持仓），
   * 数量也要跟着重算。记下来源：改日期时如果这一天已经没有这只股票的持仓，要把它清掉；
   * 切页签则保留代码。分红带 includeZero 后已清仓股票仍在列表里，不会被误清。
   */
  const pendingHoldingResyncRef = useRef<"tab" | "date" | null>(null);
  /** 用户自己填过数量：切页签重算时不要拿持仓量覆盖它（换股票 / 重新打开时复位）。 */
  const quantityEditedRef = useRef(false);

  function changeModalAction(nextAction: StockModalAction) {
    // 离开逆回购页签就退出编辑态，否则标题与「保存并继续」的显示会错位。
    if (nextAction !== "repo") setRepoEditing(null);
    // 页签换了口径（费用规则/成交额算法都不同），手改过的汇总值不再适用。
    setFeeTotalOverride(null);
    setAmountTotalOverride(null);
    setAction(nextAction);
    if (nextAction !== "dividend") setDividendMode("cash");
    if (nextAction === "tax") setAdjustAction("tax_adjustment");
    // 逆回购跟股票无关，切过去要清干净；其余页签保留当前这只股票，
    // 用户不用为了换个动作再点一次下拉。
    if (nextAction === "repo") {
      setSelectedSecurityId("");
      setStockCode("");
      setStockName("");
      setQuantity("");
      return;
    }
    // 买入和卖出填的都是股数，切页签保留已填数量（2026-11-18：页签切换不该把数字清掉）；
    // 分红/股本变动/股息税的数量口径不同，仍然清空。
    if (nextAction !== "buy" && nextAction !== "sell") setQuantity("");
    if (nextAction === "buy") {
      // 买入靠代码输入框识别证券，留着 securityId 会让代码和证券对不上（用户接着改代码时尤其危险）。
      setSelectedSecurityId("");
      return;
    }
    pendingHoldingResyncRef.current = "tab";
  }

  function handleTradeDateChange(value: string) {
    setTradeDate(value);
    // 费率按交易日取规则，手改过的费用与合计一并回到自动。
    setFeeTotalOverride(null);
    setAmountTotalOverride(null);
    // 卖出/分红/股本变动的可选持仓按交易日回放：这里只把这一笔的数量清掉，
    // 已选的股票保留，等新日期的持仓列表落地后按同一只重新对齐、数量按当日可卖重算
    // （2026-12-10：此前整只清空，改个日期就得重新选一遍）。
    if (action === "sell" || action === "dividend" || action === "share_change") {
      if (editingId) return;
      setQuantity("");
      quantityEditedRef.current = false;
      pendingHoldingResyncRef.current = "date";
    }
  }

  function selectHolding(id: string) {
    const holding = sellHoldings.find((item) => item.securityId === id) ?? null;
    if (!holding) return;
    setSelectedSecurityId(holding.securityId);
    setMarket(holding.market);
    setStockCode(holding.stockCode);
    setStockName(holding.stockName?.trim() || holding.stockCode);
    setQuantity(action === "sell" ? formatStockQuantity(holding.quantity, holding.market, holding.stockCode, language) : "");
    // 换了一只股票：数量按新持仓带出，之前手填的合计也不再对应这笔成交。
    quantityEditedRef.current = false;
    setAmountTotalOverride(null);
  }

  const isDividendCash = action === "dividend" && dividendMode === "cash";
  const isDividendShares = action === "dividend" && dividendMode === "shares";
  const isDividendCashShares = action === "dividend" && dividendMode === "cash_shares";
  const isHoldingSelectionAction = action === "sell" || action === "dividend" || action === "share_change";
  // 逆回购不写 stock_transactions（走 /api/v1/repo/lend），这里只是为了类型收敛。
  const transactionAction: StockTransactionAction = action === "repo"
    ? "buy"
    : action === "share_change"
      ? shareChangeAction
      : isDividendShares
        ? "bonus_share"
        : action === "tax"
          ? adjustAction
          : action;
  const isBuySell = action === "buy" || action === "sell";
  const isDividendAction = action === "dividend";
  const isShareAction = action === "share_change";
  const isAdjustAction = action === "tax";
  // 股息税必须挂在一只有持仓的股票上（清仓后的补扣挂已清仓的那只），所以它和卖出/分红/股本变动
  // 一样走「持仓下拉」，而不是手输代码。
  const needsHoldingPicker = isHoldingSelectionAction || isAdjustAction;
  // 只有分红（登记日之后清仓仍会分红）与股息税补扣要能选到已清仓的股票；卖出/股本变动
  // 必须只给当日正持仓，否则「可卖数量」会拿到 0、甚至能卖出已清仓的股票。
  const includeClosedCandidates = isDividendAction || isAdjustAction;
  const isTaxRefundAction = adjustAction === "tax_refund";
  // 退税是资金回流，字段名要说「退还金额」，不能让用户以为又要扣一笔。
  const adjustAmountLabel = t(isTaxRefundAction ? "stockTx.refundAmount" : "stockTx.adjustAmount");
  const adjustAmountPlaceholder = t(isTaxRefundAction ? "stockTx.refundAmountPlaceholder" : "stockTx.adjustAmountPlaceholder");
  const isCashAmountAction = action === "buy" || action === "sell" || isDividendCash || isDividendCashShares || isAdjustAction;
  const showQuantityField = isBuySell || isShareAction || isDividendShares || isDividendCashShares;
  const showPriceField = isBuySell;
  const showAmountField = isCashAmountAction;
  const showNetAmount = isDividendCash || isDividendCashShares;
  const quantityFieldLabel = (isDividendShares || isDividendCashShares) ? t("stockTx.dividendShares") : quantityLabelForAction(t, transactionAction);
  const quantityPrecision = stockQuantityDecimals(market);
  const grossFromQuantity = parseNumber(quantity) * parseNumber(price);
  const effectiveGrossAmount = isBuySell ? grossFromQuantity : parseNumber(grossAmount);
  const previewCashAmount = action === "sell" || action === "dividend"
    ? Math.max(0, parseNumber(netAmount) || effectiveGrossAmount)
    : action === "buy"
      ? effectiveGrossAmount
      : 0;
  const displayCurrency = currencyForStockMarket(market, selectedCashAccount?.currency || selectedAccount?.currency);
  // 港币/美股必须用同币种账户：记账层不换算金额、报表直接取账户币种，
  // 币种对不上就是静默错账（服务端 stockMarketCurrencyMismatch 同规则硬拦截）。
  const marketNeedsCurrencyMatch = market === "HK" || market === "US";
  const stockAccountCurrencyMismatch = marketNeedsCurrencyMatch && selectedAccount?.currency
    ? selectedAccount.currency.toUpperCase() !== displayCurrency
    : false;
  const cashAccountCurrencyMismatch = marketNeedsCurrencyMatch && selectedCashAccount?.currency
    ? selectedCashAccount.currency.toUpperCase() !== displayCurrency
    : false;
  const feeInputConfigs = [
    {
      key: "stampTax" as const,
      labelKey: "stockFee.feeType.stamp_tax",
      estimateValue: feeEstimate?.fees?.stampTax ?? null,
    },
    {
      key: "commission" as const,
      labelKey: "stockFee.feeType.commission",
      estimateValue: feeEstimate?.fees?.commission ?? null,
    },
    {
      key: "surcharge" as const,
      labelKey: "stockTx.feeType.surcharge",
      estimateValue: feeEstimate
        ? sumFeeValues([
            feeEstimate.fees?.exchangeFee,
            feeEstimate.fees?.regulatoryFee,
            feeEstimate.fees?.otherFee,
            feeEstimate.fees?.fee,
          ])
        : null,
    },
    {
      key: "transferFee" as const,
      labelKey: "stockFee.feeType.transfer_fee",
      estimateValue: feeEstimate?.fees?.transferFee ?? null,
    },
  ] as const;
  const feeDraftStampTax = parseFeeDraftValue(feeDraft.stampTax);
  const feeDraftCommission = parseFeeDraftValue(feeDraft.commission);
  const feeDraftSurcharge = parseFeeDraftValue(feeDraft.surcharge);
  const feeDraftTransferFee = parseFeeDraftValue(feeDraft.transferFee);
  const feeResolvedStampTax = feeDraftStampTax ?? feeEstimate?.fees?.stampTax ?? undefined;
  const feeResolvedCommission = feeDraftCommission ?? feeEstimate?.fees?.commission ?? undefined;
  const feeResolvedSurcharge = feeDraftSurcharge ?? (feeEstimate
    ? sumFeeValues([
        feeEstimate.fees?.exchangeFee,
        feeEstimate.fees?.regulatoryFee,
        feeEstimate.fees?.otherFee,
        feeEstimate.fees?.fee,
      ])
    : undefined);
  const feeResolvedTransferFee = feeDraftTransferFee ?? feeEstimate?.fees?.transferFee ?? undefined;
  const feeDraftTotal = sumFeeValues([feeResolvedStampTax, feeResolvedCommission, feeResolvedSurcharge, feeResolvedTransferFee]);
  const hasFeeDraftValue = FEE_DRAFT_KEYS.some((key) => feeDraft[key].trim().length > 0);
  const feeCardVisible = Boolean(feeEstimate || hasFeeDraftValue);
  /** 费用小计的实际取值：手改优先；金额合计与提交的净额都跟着它走。 */
  const feeTotalValue = feeTotalOverride != null ? Math.max(0, parseNumber(feeTotalOverride)) : feeDraftTotal;
  const autoAmountTotal = action === "buy"
    ? effectiveGrossAmount + feeTotalValue
    : Math.max(0, effectiveGrossAmount - feeTotalValue);
  /** 金额合计的实际取值：用户手改过就用他的数（提交时作为实际收付金额）。 */
  const amountTotalValue = amountTotalOverride != null ? Math.max(0, parseNumber(amountTotalOverride)) : autoAmountTotal;
  const finalCashAmountLabel = action === "buy" ? t("stockTx.expectedPayable") : t("stockTx.expectedArrival");
  const feeBreakdownTitle = feeCardVisible
    ? [
        t("stockTx.feeBreakdownLine", { label: t("stockFee.feeType.stamp_tax"), value: formatMoney(feeResolvedStampTax ?? 0, displayCurrency) }),
        t("stockTx.feeBreakdownLine", { label: t("stockFee.feeType.commission"), value: formatMoney(feeResolvedCommission ?? 0, displayCurrency) }),
        t("stockTx.feeBreakdownLine", { label: t("stockTx.feeType.surcharge"), value: formatMoney(feeResolvedSurcharge ?? 0, displayCurrency) }),
        t("stockTx.feeBreakdownLine", { label: t("stockFee.feeType.transfer_fee"), value: formatMoney(feeResolvedTransferFee ?? 0, displayCurrency) }),
        t("stockTx.feeBreakdownTotal", { amount: formatMoney(feeTotalValue, displayCurrency) }),
        t("stockTx.feeBreakdownFinal", {
          label: finalCashAmountLabel,
          amount: formatMoney(amountTotalValue, displayCurrency),
        }),
      ].join("\n")
    : feeEstimateLoading
      ? t("stockTx.calculatingFees")
      : feeEstimateError || t("stockTx.feeAutoHint");
  // 这两个汇总框的值只是金额数字（不带币种）：币种由「资金账户」和上方费用框的
  // placeholder 体现，写成 `0.00 CNY` 既挤占宽度，也让计算框里出现的不是数字。
  // 手改过就显示用户输入（保留未格式化的原文，免得打字被打断），否则显示自动算的值。
  // 费用卡已经有数就继续显示它：改数量/单价时估算会重跑，不能每敲一下就把汇总变成「计算中」。
  const feeTotalDisplay = feeTotalOverride
    ?? (feeCardVisible
      ? formatStockAmountValue(feeDraftTotal)
      : feeEstimateLoading
        ? t("stockTx.calculating")
        : "-");
  const finalCashAmountDisplay = amountTotalOverride
    ?? (feeCardVisible
      ? formatStockAmountValue(autoAmountTotal)
      : feeEstimateLoading
        ? t("stockTx.calculating")
        : "-");

  /** 改数量/单价：手填的那笔「金额合计」就不再对应这次成交，回到自动。 */
  function handleQuantityInput(value: string) {
    quantityEditedRef.current = true;
    setQuantity(value);
    setAmountTotalOverride(null);
  }

  function handlePriceInput(value: string) {
    setPrice(value);
    setAmountTotalOverride(null);
  }

  /** 清空汇总框 = 回到「完全自动」：连手工覆盖过的费用明细一起还给费用规则。 */
  function clearManualFeeTotals() {
    feeManualOverrideRef.current = {
      stampTax: false,
      commission: false,
      surcharge: false,
      transferFee: false,
    };
    setFeeDraft({ ...EMPTY_FEE_DRAFT });
    setFeeTotalOverride(null);
    setAmountTotalOverride(null);
  }

  /** 手改「费用小计」：值即实际总费用，同时摊回四个明细框，保证明细与提交值一致。 */
  function applyFeeTotalInput(value: string) {
    if (value.trim().length === 0) {
      clearManualFeeTotals();
      return;
    }
    setFeeTotalOverride(value);
    // 合计要跟着新费用重算，手改过的那份就不作数了。
    setAmountTotalOverride(null);
    FEE_DRAFT_KEYS.forEach((key) => {
      feeManualOverrideRef.current[key] = true;
    });
    setFeeDraft(distributeFeeDraftTotal(Math.max(0, parseNumber(value)), feeDraft));
  }

  /**
   * 手改「金额合计」：这就是这笔实际要付/要收的钱数，反算成单价 ——
   * 买入 付出 = 成交额 + 费用，卖出 到账 = 成交额 − 费用，解出成交额再除以股数。
   * 费用明细保持不动（用户只是告诉了总钱数）。
   */
  function applyAmountTotalInput(value: string) {
    if (value.trim().length === 0) {
      clearManualFeeTotals();
      return;
    }
    setAmountTotalOverride(value);
    if (!isBuySell) return;
    const quantityValue = parseNumber(quantity);
    if (!(quantityValue > 0)) return;
    const target = parseNumber(value);
    const gross = action === "buy" ? target - feeTotalValue : target + feeTotalValue;
    const nextPrice = Math.max(0, gross) / quantityValue;
    setPrice(nextPrice > 0 ? String(Number(nextPrice.toFixed(4))) : "");
  }
  const accountCreateFieldData = useMemo(() => {
    const accounts = mergeAccounts(localStockAccounts, localCashAccounts);
    const groups = new Map<string, { id: string; name: string }>();
    const institutions = new Map<string, { id: string; name: string; type?: string }>();
    for (const account of accounts) {
      if (account.groupId) groups.set(account.groupId, { id: account.groupId, name: account.groupName || t("settings.accounts.owner") });
      if (account.institutionId) {
        const label = account.label.split("·")[0] || account.institutionId;
        institutions.set(account.institutionId, {
          id: account.institutionId,
          name: label,
          type: account.institutionType ?? "brokerage",
        });
      }
    }
    return {
      groupId: Array.from(groups.values()),
      institutionId: Array.from(institutions.values()),
    };
  }, [localCashAccounts, localStockAccounts, t]);
  const existingStockAccountNames = useMemo(
    () => localStockAccounts.map((account) => account.name || account.label),
    [localStockAccounts],
  );
  const existingCashAccountNames = useMemo(
    () => localCashAccounts.map((account) => account.name || account.label),
    [localCashAccounts],
  );
  const cashAccountCreateExtraFields = useMemo(() => ({
    ...(selectedAccount?.groupId ? { groupId: selectedAccount.groupId } : {}),
    ...(selectedAccount?.institutionId ? { institutionId: selectedAccount.institutionId } : {}),
    ...(selectedAccount?.currency ? { currency: selectedAccount.currency } : {}),
  }), [selectedAccount]);
  const cashAccountCreateReadOnlyFields = useMemo(() => [
    ...(selectedAccount?.groupId ? ["groupId"] : []),
    ...(selectedAccount?.institutionId ? ["institutionId"] : []),
    ...(selectedAccount?.currency ? ["currency"] : []),
  ], [selectedAccount]);

  const resetDraft = useCallback((detail?: StockCreateEventDetail) => {
    const nextStockAccountId =
      detail?.defaultStockAccountId ||
      defaultStockAccountId ||
      localStockAccounts[0]?.id ||
      "";
    const nextCashAccountId = resolveDefaultCashAccountId({
      explicitCashAccountId: detail?.defaultCashAccountId,
      stockAccountId: nextStockAccountId,
      stockAccounts: localStockAccounts,
      cashAccounts: localCashAccounts,
      fallbackCashAccountId: defaultCashAccountId,
    });
    setRequestId(detail?.requestId ?? null);
    setConversionEntry(isEntryConversionRequest(detail?.requestId));
    setEditingId(null);
    setRepoEditing(null);
    setOpeningMode(Boolean(detail?.opening));
    setAction(STOCK_ACTIONS.find((item) => item.key === detail?.defaultAction)?.key ?? "buy");
    setDividendMode("cash");
    setAdjustAction("tax_adjustment");
    // 持仓页选了某只股票：任何页签（含默认落在的「买入」）打开窗口都先把它填进去，
    // 之后切到卖出，下拉里已经是这只，不用再点一次。
    const prefillCode = normalizeStockCode(detail?.defaultStockCode ?? "");
    setMarket(detail?.defaultMarket || (prefillCode ? inferStockMarketFromCode(prefillCode) : "CN"));
    setStockCode(prefillCode);
    setStockName(detail?.defaultStockName?.trim() || "");
    setSelectedSecurityId("");
    setPrefillStock(
      detail?.defaultSecurityId || prefillCode
        ? { securityId: detail?.defaultSecurityId ?? "", stockCode: prefillCode }
        : null,
    );
    setSellHoldings([]);
    setSellHoldingsLoading(false);
    setSellHoldingsError("");
    setSellHoldingsKey("");
    setTradeDate(detail?.defaultDate ?? todayDateInputValue());
    setSettleDate("");
    setQuantity("");
    quantityEditedRef.current = false;
    setPrice("");
    setGrossAmount(detail?.defaultAmount ? String(detail.defaultAmount) : "");
    setNetAmount("");
    setStockLookupLoading(false);
    setFeeEstimate(null);
    setFeeEstimateLoading(false);
    setFeeEstimateError("");
    setFeeEstimateStatus("");
    resetFeeDraft();
    setNote("");
    setAutoCreateError("");
    autoCreateAttemptedRef.current = false;
    cashAccountTouchedRef.current = false;
    setStockAccountId(nextStockAccountId);
    setCashAccountId(detail?.opening ? "" : nextCashAccountId);
  }, [defaultCashAccountId, defaultStockAccountId, localCashAccounts, localStockAccounts, resetFeeDraft]);

  const resetDraftForEdit = useCallback((detail: StockEditEventDetail) => {
    const tx = detail.transaction;
    const nextStockAccountId = tx.stockAccountId || defaultStockAccountId || localStockAccounts[0]?.id || "";
    setRequestId(detail.requestId ?? null);
    setConversionEntry(false);
    setEditingId(tx.id);
    setOpeningMode(tx.source === "opening");
    // Backfill the action: within dividend, distinguish cash vs bonus shares; share_change maps to capital changes.
    if (tx.action === "buy" || tx.action === "sell") {
      setAction(tx.action);
      setDividendMode("cash");
    } else if (tx.action === "dividend" || tx.action === "bonus_share") {
      setAction("dividend");
      setDividendMode(tx.action === "bonus_share" ? "shares" : "cash");
    } else if (tx.action === "split_share" || tx.action === "merge_share") {
      setAction("share_change");
      setShareChangeAction(tx.action as Extract<StockTransactionAction, "bonus_share" | "split_share" | "merge_share">);
    } else if (tx.action === "tax_adjustment" || tx.action === "tax_refund" || tx.action === "fee_adjustment") {
      // 税费调整行（股息红利税补扣/退还、费用调整）回到「股息税」页签，别再落到买入里改错动作。
      setAction("tax");
      setAdjustAction(tx.action);
      setDividendMode("cash");
    } else {
      setAction("buy");
      setDividendMode("cash");
    }
    setMarket(tx.market || "CN");
    setStockCode(normalizeStockCode(tx.stockCode));
    setStockName(tx.stockName?.trim() || tx.stockCode);
    setSelectedSecurityId(tx.securityId ?? "");
    setPrefillStock(null);
    setSellHoldings([]);
    setSellHoldingsLoading(false);
    setSellHoldingsError("");
    setSellHoldingsKey("");
    setTradeDate(tx.tradeDate || todayDateInputValue());
    setSettleDate(tx.settleDate ?? "");
    setQuantity(tx.quantity == null ? "" : formatStockQuantity(Number(tx.quantity), tx.market, tx.stockCode, language));
    quantityEditedRef.current = true;
    setPrice(tx.price == null ? "" : String(Number(tx.price)));
    setGrossAmount(tx.grossAmount == null ? "" : formatAmountDraft(tx.grossAmount));
    setNetAmount(tx.netAmount == null ? "" : formatAmountDraft(tx.netAmount));
    setStockLookupLoading(false);
    setFeeEstimate(null);
    setFeeEstimateLoading(false);
    setFeeEstimateError("");
    setFeeEstimateStatus("");
    resetFeeDraft();
    setNote(tx.note ?? "");
    setAutoCreateError("");
    autoCreateAttemptedRef.current = true;
    cashAccountTouchedRef.current = true;
    setStockAccountId(nextStockAccountId);
    setCashAccountId(tx.cashAccountId ?? "");
  }, [defaultStockAccountId, localStockAccounts, language, resetFeeDraft]);

  const close = useCallback(() => {
    if (submitting) return;
    setOpen(false);
  }, [submitting]);

  /**
   * 保存并再记一笔：日期、股票账户、资金账户、股票都留在原处；
   * 数量、单价、成交额、费用、备注清空，让用户清楚表单已经换了一笔。
   */
  const repeatDraft = useCallback(() => {
    setQuantity("");
    setPrice("");
    setGrossAmount("");
    setNetAmount("");
    setFeeEstimate(null);
    setFeeEstimateLoading(false);
    setFeeEstimateError("");
    setFeeEstimateStatus("");
    resetFeeDraft();
    setNote("");
    setRequestId(null);
    setConversionEntry(false);
    setEditingId(null);
    setPendingAttachmentFiles([]);
    setAttachmentEntryId(null);
    submitModeRef.current = "close";
    autoCreateAttemptedRef.current = true;
    cashAccountTouchedRef.current = false;
  }, [resetFeeDraft]);

  /** 在 repeatDraft 清空表单之前抓一份「这一笔」的草稿，后台保存失败时填回。 */
  function captureRepeatDraftSnapshot(): StockRepeatDraftSnapshot {
    return {
      quantity,
      price,
      grossAmount,
      netAmount,
      feeEstimate,
      feeEstimateLoading,
      feeEstimateError,
      feeEstimateStatus,
      feeDraft: { ...feeDraft },
      feeManualOverride: { ...feeManualOverrideRef.current },
      feeTotalOverride,
      amountTotalOverride,
      note,
      requestId,
      conversionEntry,
      pendingAttachmentFiles: [...pendingAttachmentFiles],
      attachmentEntryId,
      autoCreateAttempted: autoCreateAttemptedRef.current,
      cashAccountTouched: cashAccountTouchedRef.current,
    };
  }

  /** 后台保存失败且用户还没开始填下一笔时，把上一笔草稿填回表单。 */
  function restoreRepeatDraftSnapshot(snapshot: StockRepeatDraftSnapshot) {
    setQuantity(snapshot.quantity);
    setPrice(snapshot.price);
    setGrossAmount(snapshot.grossAmount);
    setNetAmount(snapshot.netAmount);
    setFeeEstimate(snapshot.feeEstimate);
    setFeeEstimateLoading(snapshot.feeEstimateLoading);
    setFeeEstimateError(snapshot.feeEstimateError);
    setFeeEstimateStatus(snapshot.feeEstimateStatus);
    setFeeDraft(snapshot.feeDraft);
    feeManualOverrideRef.current = snapshot.feeManualOverride;
    setFeeTotalOverride(snapshot.feeTotalOverride);
    setAmountTotalOverride(snapshot.amountTotalOverride);
    setNote(snapshot.note);
    setRequestId(snapshot.requestId);
    setConversionEntry(snapshot.conversionEntry);
    setPendingAttachmentFiles(snapshot.pendingAttachmentFiles);
    setAttachmentEntryId(snapshot.attachmentEntryId);
    autoCreateAttemptedRef.current = snapshot.autoCreateAttempted;
    cashAccountTouchedRef.current = snapshot.cashAccountTouched;
  }

  useCloseOnNavigation(open, () => setOpen(false));

  // 嵌入模式（统一期初建账窗口）：挂载即以「期初建账」口径打开。
  useEffect(() => {
    if (!embedded) return;
    resetDraft({ requestId: `opening-stock-${Date.now()}`, opening: true, defaultAction: "buy" });
    setOpen(true);
  }, [embedded, resetDraft]);

  useEffect(() => {
    function onOpen(event: Event) {
      const detail = (event as CustomEvent<StockCreateEventDetail>).detail ?? {};
      resetDraft(detail);
      setOpen(true);
    }
    window.addEventListener("mmh:stock:create", onOpen);
    return () => window.removeEventListener("mmh:stock:create", onOpen);
  }, [resetDraft]);

  useEffect(() => {
    function onEditOpen(event: Event) {
      const detail = (event as CustomEvent<StockEditEventDetail>).detail;
      if (!detail?.transaction?.id) return;
      resetDraftForEdit(detail);
      setOpen(true);
    }
    window.addEventListener("mmh:stock:edit", onEditOpen);
    return () => window.removeEventListener("mmh:stock:edit", onEditOpen);
  }, [resetDraftForEdit]);

  // 明细页「编辑」逆回购借出行：切到逆回购页签并回填存单条款。
  // 明细行只有现金侧字段（金额/日期/备注），年化、期限、到期日、是否已回款要回存单侧取。
  useEffect(() => {
    async function onRepoEdit(event: Event) {
      const detail = (event as CustomEvent<RepoEditEventDetail>).detail;
      if (!detail?.entryId) return;
      resetDraft({
        defaultAction: "repo",
        defaultStockAccountId: detail.stockAccountId ?? undefined,
        defaultCashAccountId: detail.cashAccountId ?? undefined,
      });
      setRepoEditing({
        entryId: detail.entryId,
        lotId: detail.lotId ?? "",
        // 明细详情已判断过是否回款；overview 拿不到时也不能放开金额/日期。
        settled: Boolean(detail.settled),
        code: detail.code ?? "",
        termDays: detail.termDays ?? 1,
        principal: Math.abs(Number(detail.principal ?? 0)),
        annualRate: null,
        tradeDate: detail.tradeDate ?? today,
        maturityDate: detail.maturityDate ?? "",
        fee: null,
        cashAccountId: detail.cashAccountId ?? "",
        note: detail.note ?? "",
      });
      setOpen(true);
      const accountId = detail.stockAccountId?.trim();
      if (!accountId) return;
      try {
        const res = await fetch(`/api/v1/repo/overview?accountId=${encodeURIComponent(accountId)}`);
        const data = (await res.json().catch(() => null)) as
          | {
              ok?: boolean;
              data?: {
                lots?: Array<{
                  id: string;
                  name: string;
                  code: string | null;
                  termDays: number | null;
                  annualRate: number | null;
                  startDate: string | null;
                  maturityDate: string | null;
                  clearedDate: string | null;
                  fee: number | null;
                  /** 借出时的本金（不含手续费）。 */
                  lentPrincipal?: number | null;
                  principal?: number | null;
                  /** 借出腿的用户备注（已去掉系统前缀）。 */
                  note?: string | null;
                }>;
              };
            }
          | null;
        const lot = (data?.data?.lots ?? []).find((item) => item.id === detail.lotId);
        if (!lot) return;
        setRepoEditing((prev) =>
          prev && prev.entryId === detail.entryId
            ? {
                ...prev,
                code: lot.code ?? prev.code,
                termDays: lot.termDays ?? prev.termDays,
                annualRate: lot.annualRate,
                tradeDate: lot.startDate ?? prev.tradeDate,
                maturityDate: lot.maturityDate ?? prev.maturityDate,
                fee: lot.fee,
                // 借出金额按存单上的本金回填：明细行金额是「本金 + 手续费」，
                // 拿它当本金保存会把手续费再加一次，每改一次条款本金就涨一点。
                principal: Math.abs(Number(lot.lentPrincipal ?? lot.principal ?? 0)) || prev.principal,
                settled: Boolean(lot.clearedDate) || prev.settled,
                note: stripRepoNotePrefix(lot.note ?? detail.note ?? "", lot.name),
              }
            : prev,
        );
      } catch {
        /* 取不到存单就按明细行给的字段编辑，金额与日期仍然可改 */
      }
    }
    window.addEventListener("mmh:repo:edit", onRepoEdit);
    return () => window.removeEventListener("mmh:repo:edit", onRepoEdit);
  }, [resetDraft, today]);

  const ensureDefaultStockAccount = useCallback(async () => {
    if (autoCreatingAccount || autoCreateAttemptedRef.current || localStockAccounts.length > 0) return;
    autoCreateAttemptedRef.current = true;
    setAutoCreatingAccount(true);
    setAutoCreateError("");
    try {
      const existingRes = await fetch("/api/v1/accounts/investment");
      const existingData = await existingRes.json().catch(() => null) as InvestmentAccountsResponse | null;
      const existingStockAccounts = existingData?.ok
        ? (existingData.accounts ?? []).filter((account) => account.investProductType === "stock")
        : [];
      if (existingStockAccounts.length > 0) {
        const options = existingStockAccounts.map((account) => investmentAccountToOption(account, t));
        const nextStockAccountId = options[0]?.id ?? "";
        setLocalStockAccounts((prev) => mergeAccounts(options, prev));
        setLocalStockSSOptions((prev) => mergeOptions(prev, options.map(accountToSmartOption)));
        setStockAccountId(nextStockAccountId);
        setCashAccountId(resolveDefaultCashAccountId({
          explicitCashAccountId: defaultCashAccountId,
          stockAccountId: nextStockAccountId,
          stockAccounts: options,
          cashAccounts: localCashAccounts,
          fallbackCashAccountId: defaultCashAccountId,
        }));
        return;
      }

      const seedCashAccount = localCashAccounts.find((account) => account.id === cashAccountId)
        ?? localCashAccounts.find((account) => account.id === defaultCashAccountId)
        ?? null;
      if (!seedCashAccount?.institutionId) return;
      const res = await fetch("/api/v1/accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          // Kept as data: this is the stored default account name for auto-created stock accounts.
          name: t("stockTx.defaultStockAccountName"),
          kind: "investment",
          investProductType: "stock",
          groupId: seedCashAccount?.groupId ?? undefined,
          institutionId: seedCashAccount?.institutionId ?? undefined,
          currency: seedCashAccount?.currency ?? "CNY",
        }),
      });
      const data = await res.json().catch(() => null) as CreatedAccountResponse | null;
      if (!res.ok || !data?.ok || !data.account?.id) {
        throw new Error(data?.error ?? t("stockTx.error.autoCreateStockAccountFailed"));
      }
      const option = createdAccountToOption(data.account, t);
      const brokerageCashOption = data.brokerageCashAccount ? createdCashAccountToOption(data.brokerageCashAccount, t) : null;
      setLocalStockAccounts((prev) => mergeAccounts([option], prev));
      setLocalStockSSOptions((prev) => mergeOptions(prev, [accountToSmartOption(option)]));
      if (brokerageCashOption) {
        setLocalCashAccounts((prev) => mergeAccounts([brokerageCashOption], prev));
        setLocalCashSSOptions((prev) => mergeOptions(prev, [cashAccountToSmartOption(brokerageCashOption)]));
      }
      setStockAccountId(option.id);
      setCashAccountId((prev) => brokerageCashOption?.id || prev || resolveDefaultCashAccountId({
        stockAccountId: option.id,
        stockAccounts: [option],
        cashAccounts: brokerageCashOption ? mergeAccounts([brokerageCashOption], localCashAccounts) : localCashAccounts,
        fallbackCashAccountId: defaultCashAccountId,
      }));
      requestAnimationFrame(() => {
        dispatchFinanceDataChanged({
          reason: "stock-account-auto-create",
          accountIds: [option.id, brokerageCashOption?.id ?? ""].filter((id): id is string => Boolean(id)),
        });
      });
    } catch (error) {
      setAutoCreateError(error instanceof Error ? error.message : t("stockTx.error.autoCreateStockAccountFailed"));
    } finally {
      setAutoCreatingAccount(false);
    }
  }, [autoCreatingAccount, cashAccountId, defaultCashAccountId, localCashAccounts, localStockAccounts.length, t]);

  function handleStockAccountCreated(id: string, name: string, extra?: StockAccountCreatedExtra) {
    // 走统一入口：按「账户显示格式」渲染，不再手拼机构·名称。
    const display = accountOptionFromParts({
      id,
      name,
      kind: "investment",
      institutionName: extra?.institutionName,
      institutionShortName: extra?.institutionShortName,
      currency: extra?.currency,
      groupName: extra?.groupName,
    });
    const option: AccountOption = {
      id,
      name,
      label: display.label,
      subLabel: [extra?.groupName ?? "", t("stockPanel.stockAccountTitle")].filter(Boolean).join(" · "),
      kind: "investment",
      investProductType: "stock",
      groupId: extra?.groupId ?? null,
      groupName: extra?.groupName ?? null,
      institutionId: extra?.institutionId ?? null,
      institutionType: "brokerage",
      currency: extra?.currency ?? "CNY",
    };
    const brokerageCashOption = extra?.brokerageCashAccount ? createdCashAccountToOption(extra.brokerageCashAccount, t) : null;
    setLocalStockAccounts((prev) => mergeAccounts([option], prev));
    setLocalStockSSOptions((prev) => mergeOptions(prev, [accountToSmartOption(option)]));
    if (brokerageCashOption) {
      setLocalCashAccounts((prev) => mergeAccounts([brokerageCashOption], prev));
      setLocalCashSSOptions((prev) => mergeOptions(prev, [cashAccountToSmartOption(brokerageCashOption)]));
    }
    cashAccountTouchedRef.current = false;
    setStockAccountId(id);
    setCashAccountId(brokerageCashOption?.id ?? "");
    setNestedAccountOpen(false);
    requestAnimationFrame(() => {
      dispatchFinanceDataChanged({
        reason: "stock-account:create",
        accountIds: [id, brokerageCashOption?.id ?? ""].filter((item): item is string => Boolean(item)),
      });
    });
  }

  function openNestedCashAccountCreate() {
    if (!selectedAccount?.id) {
      window.alert(t("stockTx.alert.selectStockAccount"));
      return;
    }
    if (!selectedAccount.institutionId) {
      window.alert(t("stockTx.alert.selectStockAccountWithBroker"));
      return;
    }
    setNestedCashAccountOpen(true);
  }

  function handleCashAccountCreated(id: string, name: string, extra?: StockAccountCreatedExtra) {
    const institutionName = extra?.institutionShortName?.trim()
      || extra?.institutionName?.trim()
      || inferBrokerageNameFromStockAccount(selectedAccount, t("stockTx.defaultStockAccountName"));
    const groupName = extra?.groupName ?? selectedAccount?.groupName ?? "";
    const labelParts = name.includes(institutionName)
      ? [groupName, name]
      : [groupName, institutionName, name];
    const option: AccountOption = {
      id,
      name,
      label: labelParts.filter(Boolean).join("·") || name,
      subLabel: [groupName, t("stockTx.brokerageCashAccountSubLabel")].filter(Boolean).join(" · "),
      kind: extra?.kind ?? "ewallet",
      groupId: extra?.groupId ?? selectedAccount?.groupId ?? null,
      groupName: groupName || null,
      institutionId: extra?.institutionId ?? selectedAccount?.institutionId ?? null,
      institutionType: "brokerage",
      investProductType: null,
      currency: extra?.currency ?? selectedAccount?.currency ?? "CNY",
    };
    setLocalCashAccounts((prev) => mergeAccounts([option], prev));
    setLocalCashSSOptions((prev) => mergeOptions(prev, [cashAccountToSmartOption(option)]));
    cashAccountTouchedRef.current = true;
    setCashAccountId(id);
    setNestedCashAccountOpen(false);
    requestAnimationFrame(() => {
      dispatchFinanceDataChanged({
        reason: "stock-funding-account:create",
        accountIds: [id, stockAccountId].filter((item): item is string => Boolean(item)),
      });
    });
  }

  useEffect(() => {
    if (!open) return;
    if (localStockAccounts.length > 0) return;
    void ensureDefaultStockAccount();
  }, [ensureDefaultStockAccount, localStockAccounts.length, open]);

  useEffect(() => {
    if (!stockAccountId && localStockAccounts.length > 0) {
      setStockAccountId(defaultStockAccountId || localStockAccounts[0]?.id || "");
    }
  }, [defaultStockAccountId, localStockAccounts, stockAccountId]);

  useEffect(() => {
    if (!open || editingId || cashAccountTouchedRef.current) return;
    const nextCashAccountId = resolveDefaultCashAccountId({
      stockAccountId,
      stockAccounts: localStockAccounts,
      cashAccounts: localCashAccounts,
      fallbackCashAccountId: defaultCashAccountId,
    });
    setCashAccountId((prev) => (prev === nextCashAccountId ? prev : nextCashAccountId));
  }, [defaultCashAccountId, editingId, localCashAccounts, localStockAccounts, open, stockAccountId]);

  useEffect(() => {
    if (!open) return;
    const code = normalizeStockCode(stockCode);
    if (!code) {
      setStockName("");
      setStockLookupLoading(false);
      return;
    }
    if (hasUsableDisplayStockName(stockName, code)) {
      setStockLookupLoading(false);
      return;
    }

    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setStockLookupLoading(true);
      try {
        const lookupMarket = inferStockMarketFromCode(code);
        const params = new URLSearchParams({ market: lookupMarket, code, localOnly: "1" });
        const res = await fetch(`/api/v1/stocks/securities?${params.toString()}`, {
          signal: controller.signal,
          cache: "no-store",
        });
        const data = await res.json().catch(() => null) as StockSecurityLookupResponse | null;
        if (!res.ok || !data?.ok) throw new Error(data?.error ?? t("stockTx.error.stockNameLookupFailed"));
        const security = data.data?.security ?? null;
        const nextName = security?.stockName?.trim() ?? "";
        if (nextName && nextName !== code) {
          setStockName(nextName);
          if (security?.market) setMarket(security.market);
        } else {
          setStockName("");
        }
      } catch (error) {
        if ((error as Error)?.name !== "AbortError") setStockName("");
      } finally {
        if (!controller.signal.aborted) setStockLookupLoading(false);
      }
    }, 150);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, stockCode, stockName, t]);

  /**
   * 买入页签不显示持仓下拉，但用户经常就地切到卖出/分红。
   * 先在后台把这一天的卖出口径静默取好写进缓存：切过去时下拉立刻有值，不用再干等。
   * 缓存已有同一份就跳过，不重复请求。
   */
  useEffect(() => {
    if (!open || needsHoldingPicker || editingId || !stockAccountId || !tradeDate || action === "repo") return;
    const preloadKey = stockHoldingsCacheKey(stockAccountId, { tradeDate });
    if (readStockHoldingsCache(preloadKey)) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      fetch(`/api/v1/stocks/holdings?${new URLSearchParams({ accountId: stockAccountId, tradeDate }).toString()}`, {
        signal: controller.signal,
        cache: "no-store",
      })
        .then((res) => res.json().catch(() => null))
        .then((data: StockHoldingsResponse | null) => {
          if (!data?.ok) return;
          writeStockHoldingsCache(preloadKey, Array.isArray(data.data?.holdings) ? data.data.holdings : []);
        })
        .catch(() => undefined);
    }, 400);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [action, editingId, needsHoldingPicker, open, stockAccountId, tradeDate]);

  useEffect(() => {
    // 股息税不看交易日：清仓后的补扣要能选到那只已清仓的股票，取全量持仓（includeZero=1）；
    // 分红仍按交易日回放（避免选到那天之后才买入的股票），但登记日后清仓的也还在分红名单里，
    // 所以额外带 includeZero=1；卖出/股本变动只认当日正持仓，不能放开。
    if (!open || !needsHoldingPicker || !stockAccountId || (!isAdjustAction && !tradeDate)) {
      setSellHoldingsLoading(false);
      return;
    }
    const controller = new AbortController();
    const params = new URLSearchParams({ accountId: stockAccountId });
    if (isAdjustAction) {
      params.set("includeZero", "1");
    } else {
      params.set("tradeDate", tradeDate);
      if (isDividendAction) params.set("includeZero", "1");
    }
    // 三种口径各自的缓存：卖出 `date|交易日`、分红 `all|交易日`、股息税 `all|`，互不串味。
    const cacheKey = stockHoldingsCacheKey(stockAccountId, {
      includeZero: includeClosedCandidates,
      tradeDate: isAdjustAction ? undefined : tradeDate,
    });
    // 上次同样的账户/口径/交易日拉过就先用它把下拉填上：不转圈、立刻能选。
    // 请求照样发，回来再覆盖成最新结果（刚记过账时也靠这一下校准）。
    const cachedRows = readStockHoldingsCache(cacheKey);
    setSellHoldingsError("");
    setSellHoldings(cachedRows ?? []);
    setSellHoldingsKey(cachedRows ? cacheKey : "");
    setSellHoldingsLoading(!cachedRows);
    fetch(`/api/v1/stocks/holdings?${params.toString()}`, {
      signal: controller.signal,
      cache: "no-store",
    })
      .then((res) => res.json().catch(() => null))
      .then((data: StockHoldingsResponse | null) => {
        if (!data?.ok) throw new Error(data?.error ?? t("stockTx.error.holdingsLoadFailed"));
        const rows = Array.isArray(data.data?.holdings) ? data.data.holdings : [];
        writeStockHoldingsCache(cacheKey, rows);
        setSellHoldings(rows);
        setSellHoldingsKey(cacheKey);
      })
      .catch((error) => {
        if ((error as Error)?.name === "AbortError") return;
        // 有缓存就继续用缓存，别把已经能选的下拉清空。
        if (!cachedRows) {
          setSellHoldings([]);
          setSellHoldingsKey("");
        }
        setSellHoldingsError(error instanceof Error ? error.message : t("stockTx.error.holdingsLoadFailed"));
      })
      .finally(() => {
        if (!controller.signal.aborted) setSellHoldingsLoading(false);
      });
    return () => controller.abort();
  }, [holdingsRefreshTick, isAdjustAction, isDividendAction, includeClosedCandidates, needsHoldingPicker, open, stockAccountId, tradeDate, t]);

  /**
   * 打开时的默认持仓：
   * 1. 持仓页已经选中某只股票 → 直接落到它（卖出/分红不必再点一次下拉）；
   * 2. 否则股息税仍回落到当前持仓第一只（与持仓卡片排序一致）。
   * 持仓列表是异步拉的，这里等它回来再判定；prefill 只消费一次，
   * 之后切换页签由 changeModalAction + pendingHoldingResync 保持这只股票。
   */
  useEffect(() => {
    if (!open || editingId || selectedSecurityId) return;
    if (prefillStock) {
      if (sellHoldingsLoading || sellHoldings.length === 0) return;
      const code = normalizeStockCode(prefillStock.stockCode);
      const picked = (prefillStock.securityId
        ? sellHoldings.find((holding) => holding.securityId === prefillStock.securityId)
        : undefined)
        ?? (code
          ? sellHoldings.find((holding) => normalizeStockCode(holding.stockCode) === code)
          : undefined)
        ?? null;
      setPrefillStock(null);
      if (picked) {
        setSelectedSecurityId(picked.securityId);
        setMarket(picked.market);
        setStockCode(picked.stockCode);
        setStockName(picked.stockName?.trim() || picked.stockCode);
        if (action === "sell") setQuantity(formatStockQuantity(picked.quantity, picked.market, picked.stockCode, language));
        return;
      }
    }
    if (!isAdjustAction) return;
    const first = sellHoldings.find((holding) => Number(holding.quantity) > 0) ?? sellHoldings[0] ?? null;
    if (!first) return;
    setSelectedSecurityId(first.securityId);
    setMarket(first.market);
    setStockCode(first.stockCode);
    setStockName(first.stockName?.trim() || first.stockCode);
  }, [action, editingId, isAdjustAction, language, open, prefillStock, selectedSecurityId, sellHoldings, sellHoldingsLoading]);

  /**
   * 切页签（买入/卖出/分红/股本变动/股息税）或改交易日时保留当前这只股票：
   * 等新页签/新日期对应的持仓列表回来后按 securityId（回退代码）重新对齐，
   * 卖出还要把数量换成当日可卖数量——换了口径后的持仓可能和上一页签不一样。
   */
  useEffect(() => {
    if (!open || !pendingHoldingResyncRef.current) return;
    if (!needsHoldingPicker) {
      pendingHoldingResyncRef.current = null;
      return;
    }
    if (editingId) {
      // 编辑历史行时数量是用户填的，别拿持仓量覆盖。
      pendingHoldingResyncRef.current = null;
      return;
    }
    // 新页签/新日期的持仓列表还没落地就再等一次：
    // 切页签那一帧 sellHoldings 仍是旧值，这里提前收工会把选中值丢掉。
    if (sellHoldingsLoading) return;
    const expectedKey = stockHoldingsCacheKey(stockAccountId, {
      includeZero: includeClosedCandidates,
      tradeDate: isAdjustAction ? undefined : tradeDate,
    });
    // 列表可能还是上一个交易日的（改日期后请求还没回来），按缓存键认人，别拿旧日期算数量。
    if (sellHoldingsKey !== expectedKey) return;
    if (sellHoldings.length === 0 && sellHoldingsError) return;
    const resyncReason = pendingHoldingResyncRef.current;
    pendingHoldingResyncRef.current = null;
    // 打开时带进来的那只股票到这里就交出去了，别留着让「改交易日」又被它选回来。
    setPrefillStock(null);
    const code = normalizeStockCode(stockCode);
    const holding = (selectedSecurityId
      ? sellHoldings.find((item) => item.securityId === selectedSecurityId)
      : undefined)
      ?? (code
        ? sellHoldings.find((item) => normalizeStockCode(item.stockCode) === code)
        : undefined)
      ?? null;
    if (holding) {
      setSelectedSecurityId(holding.securityId);
      setMarket(holding.market);
      setStockCode(holding.stockCode);
      setStockName(holding.stockName?.trim() || holding.stockCode);
    } else if (resyncReason === "date") {
      // 改到的这一天确实没有这只股票的持仓（例如在买入之前/已清仓）：清掉选择，
      // 避免拿别的日期的可卖数量提交卖出。切页签时保留代码，买回卖出仍能沿用。
      setSelectedSecurityId("");
      setStockCode("");
      setStockName("");
    }
    // 用户自己填过数量就留着；没填过才按新页签/新日期口径带出（卖出 = 当日可卖数量）。
    if (!quantityEditedRef.current) {
      setQuantity(action === "sell" && holding ? formatStockQuantity(holding.quantity, holding.market, holding.stockCode, language) : "");
    }
    setAmountTotalOverride(null);
  }, [action, editingId, isAdjustAction, includeClosedCandidates, language, needsHoldingPicker, open, selectedSecurityId, sellHoldings, sellHoldingsError, sellHoldingsKey, sellHoldingsLoading, stockAccountId, stockCode, tradeDate]);

  const loadFeeEstimate = useCallback(async (refresh = false) => {
    const normalizedCode = normalizeStockCode(stockCode);
    if (editingId || openingMode || !open || !isBuySell || !stockAccountId || effectiveGrossAmount <= 0 || !normalizedCode) {
      setFeeEstimate(null);
      setFeeEstimateLoading(false);
      setFeeEstimateError("");
      setFeeEstimateStatus("");
      return;
    }
    setFeeEstimateLoading(true);
    setFeeEstimateError("");
    if (!refresh) setFeeEstimateStatus("");
    try {
      const params = new URLSearchParams({
        accountId: stockAccountId,
        estimate: "1",
        direction: action,
        tradeDate,
        market,
        stockCode: normalizedCode,
        grossAmount: effectiveGrossAmount.toFixed(2),
      });
      if (refresh) params.set("refresh", "1");
      const res = await fetch(`/api/v1/stocks/fee-rules?${params.toString()}`, { cache: "no-store" });
      const data = await res.json().catch(() => null) as StockFeeEstimateResponse | null;
      if (!res.ok || !data?.ok) throw new Error(data?.error ?? t("stockTx.error.feeEstimateFailed"));
      setFeeEstimate(data.data ?? null);
      const nextDraft: FeeDraftState = {
        stampTax: feeDraftValue(data.data?.fees?.stampTax),
        commission: feeDraftValue(data.data?.fees?.commission),
        surcharge: feeDraftValue(sumFeeValues([
          data.data?.fees?.exchangeFee,
          data.data?.fees?.regulatoryFee,
          data.data?.fees?.otherFee,
          data.data?.fees?.fee,
        ])),
        transferFee: feeDraftValue(data.data?.fees?.transferFee),
      };
      setFeeDraft((prev) => ({
        stampTax: feeManualOverrideRef.current.stampTax ? prev.stampTax : nextDraft.stampTax,
        commission: feeManualOverrideRef.current.commission ? prev.commission : nextDraft.commission,
        surcharge: feeManualOverrideRef.current.surcharge ? prev.surcharge : nextDraft.surcharge,
        transferFee: feeManualOverrideRef.current.transferFee ? prev.transferFee : nextDraft.transferFee,
      }));
      setFeeEstimateStatus(refresh ? t("stockTx.feeRateRefreshed") : "");
    } catch (error) {
      setFeeEstimateError(error instanceof Error ? error.message : t("stockTx.error.feeEstimateFailed"));
      if (refresh) setFeeEstimateStatus("");
    } finally {
      setFeeEstimateLoading(false);
    }
  }, [action, editingId, effectiveGrossAmount, isBuySell, market, open, openingMode, stockAccountId, stockCode, t, tradeDate]);

  useEffect(() => {
    if (editingId || openingMode || !open || !isBuySell || effectiveGrossAmount <= 0) {
      setFeeEstimate(null);
      setFeeEstimateLoading(false);
      setFeeEstimateError("");
      setFeeEstimateStatus("");
      return;
    }
    const timer = window.setTimeout(() => {
      void loadFeeEstimate(false);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [effectiveGrossAmount, editingId, isBuySell, loadFeeEstimate, open, openingMode]);

  useEffect(() => {
    if (editingId || openingMode || !open || !isBuySell || !stockAccountId) return;
    const controller = new AbortController();
    void fetch(`/api/v1/stocks/fee-rules?${new URLSearchParams({ accountId: stockAccountId, list: "1" }).toString()}`, {
      cache: "no-store",
      signal: controller.signal,
    }).catch(() => null);
    return () => controller.abort();
  }, [editingId, isBuySell, open, openingMode, stockAccountId]);

  useEffect(() => {
    if (!open) return;
    if (!editingId) {
      setAttachmentEntryId(null);
      return;
    }
    if (!stockAccountId) return;
    let cancelled = false;
    fetch(`/api/v1/stocks/transactions?${new URLSearchParams({ accountId: stockAccountId, limit: "500" }).toString()}`, { cache: "no-store" })
      .then((response) => response.json().catch(() => null) as Promise<{ ok?: boolean; data?: { transactions?: Array<{ id: string; cashEntryId?: string | null }> } }>)
      .then((result) => {
        if (cancelled) return;
        const current = result?.ok ? result.data?.transactions?.find((item) => item.id === editingId) ?? null : null;
        setAttachmentEntryId(current?.cashEntryId ?? null);
      })
      .catch(() => {
        if (!cancelled) setAttachmentEntryId(null);
      });
    return () => {
      cancelled = true;
    };
  }, [editingId, open, stockAccountId]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting || repoSubmitting) return;
    if (action === "repo") {
      // 逆回购页签自己发请求（借出即锁定利率与到期日，到期自动回款），页脚按钮只做转发。
      await repoFieldsRef.current?.submit();
      return;
    }
    if (!stockAccountId) {
      window.alert(t("stockTx.alert.selectStockAccount"));
      return;
    }
    const normalizedCode = normalizeStockCode(stockCode);
    if (needsHoldingPicker && !selectedSecurityId) {
      window.alert(isAdjustAction
        ? t("stockTx.alert.selectTaxHoldingStock")
        : action === "sell" || action === "share_change"
          ? t("stockTx.alert.selectHoldingStock")
          : t("stockTx.alert.selectDividendStock"));
      return;
    }
    if (!needsHoldingPicker && !normalizedCode) {
      window.alert(t("stockTx.alert.enterStockCode"));
      return;
    }
    if (isBuySell && (!parseNumber(quantity) || !parseNumber(price) || effectiveGrossAmount <= 0)) {
      window.alert(t("stockTx.alert.quantityAndPriceRequired"));
      return;
    }
    if (action === "sell" && selectedSellHolding && parseNumber(quantity) > selectedSellHolding.quantity + 0.000001) {
      window.alert(t("stockTx.alert.sellQuantityExceeds", { quantity: formatStockQuantity(selectedSellHolding.quantity, selectedSellHolding.market, selectedSellHolding.stockCode, language) }));
      return;
    }
    // A 股按整股成交：只拦小数，不强制 100 股整手（零股卖出、ETF 都合法）。
    if (showQuantityField && stockQuantityDecimals(market) === 0 && quantity.trim() && !Number.isInteger(parseNumber(quantity))) {
      window.alert(t("stockTx.alert.quantityIntegerOnly"));
      return;
    }
    if ((isDividendShares || isDividendCashShares) && !parseNumber(quantity)) {
      window.alert(t("stockTx.alert.enterDividendShares"));
      return;
    }
    if (isShareAction && !parseNumber(quantity)) {
      window.alert(t("stockTx.alert.enterShareChangeQuantity"));
      return;
    }
    if (isCashAmountAction && effectiveGrossAmount <= 0) {
      window.alert(t("stockTx.alert.enterAmount"));
      return;
    }
    const feeOverrides = isBuySell
      ? feeManualOverrideRef.current.surcharge
        ? {
            fee: 0,
            exchangeFee: 0,
            regulatoryFee: 0,
            otherFee: feeDraftSurcharge ?? 0,
            commission: feeDraftCommission,
            stampTax: feeDraftStampTax,
            transferFee: feeDraftTransferFee,
          }
        : {
            fee: feeEstimate?.fees?.fee ?? undefined,
            exchangeFee: feeEstimate?.fees?.exchangeFee ?? undefined,
            regulatoryFee: feeEstimate?.fees?.regulatoryFee ?? undefined,
            otherFee: feeEstimate?.fees?.otherFee ?? undefined,
            commission: feeDraftCommission ?? feeEstimate?.fees?.commission ?? undefined,
            stampTax: feeDraftStampTax ?? feeEstimate?.fees?.stampTax ?? undefined,
            transferFee: feeDraftTransferFee ?? feeEstimate?.fees?.transferFee ?? undefined,
          }
      : {};
    setSubmitting(true);
    try {
      const commonPayload = {
        stockAccountId,
        cashAccountId: openingMode ? undefined : (selectedCashAccount?.id || cashAccountId || undefined),
        securityId: selectedSecurityId || undefined,
        market,
        stockCode: normalizedCode,
        stockName: stockName.trim() || normalizedCode,
        tradeDate,
        settleDate: openingMode ? undefined : settleDate || undefined,
        note: note.trim() || undefined,
        source: openingMode ? "opening" : editingId ? undefined : "manual",
      };
      const postTransaction = async (body: Record<string, unknown>) => {
        const res = await fetch(editingId ? `/api/v1/stocks/transactions?id=${encodeURIComponent(editingId)}` : "/api/v1/stocks/transactions", {
          method: editingId ? "PATCH" : "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const data = await res.json().catch(() => null) as { ok?: boolean; error?: string; data?: { transaction?: { id?: string; cashEntryId?: string | null } | null } } | null;
        if (!res.ok || !data?.ok) {
          throw new Error(data?.error ?? t("stockTx.error.saveFailed"));
        }
        return data;
      };
      // 「保存并再记一笔」要留着窗口填下一笔：表单立刻换到下一笔，写库留在后台；
      // 其余先在本地校验通过后关窗，两段请求（现金分红 + 送转股）与附件都放后台，失败再原样重开。
      const keepOpen = submitModeRef.current === "repeat" && !editingId;
      const repeatSnapshot = keepOpen ? captureRepeatDraftSnapshot() : null;
      let lastData: Awaited<ReturnType<typeof postTransaction>> | null = null;
      if (!keepOpen) {
        setOpen(false);
        setSubmitting(false);
        submitModeRef.current = "close";
      } else {
        setSubmitting(false);
        repeatDraft();
      }
      const steps: BackgroundCommitStep[] = [
        {
          label: t("liabilityShell.saving"),
          run: async () => {
            try {
              if (isDividendCashShares && !editingId) {
                // Split one "cash dividend + bonus/transferred shares" entry into two independent business records:
                // 1) dividend: cash dividend (dividend amount + net arrival -> securities cash account)
                lastData = await postTransaction({
                  ...commonPayload,
                  action: "dividend",
                  grossAmount: effectiveGrossAmount || undefined,
                  netAmount: netAmount || undefined,
                });
                // 2) bonus_share: bonus/transferred shares (only adds holding quantity, no cash flow)
                await postTransaction({
                  ...commonPayload,
                  action: "bonus_share",
                  quantity: quantity || undefined,
                  grossAmount: 0,
                });
              } else {
                lastData = await postTransaction({
                  ...commonPayload,
                  action: transactionAction,
                  ...feeOverrides,
                  quantity: showQuantityField ? quantity || undefined : undefined,
                  price: showPriceField ? price || undefined : undefined,
                  grossAmount: showAmountField ? effectiveGrossAmount || undefined : undefined,
                  // 「金额合计」手改过就是这笔的实际收付金额（后端 netAmount 优先于 成交额±费用）。
                  netAmount: showNetAmount ? netAmount || undefined : amountTotalOverride != null ? amountTotalValue : undefined,
                });
              }
              return { ok: true };
            } catch (error) {
              return { ok: false, error: error instanceof Error ? error.message : t("stockTx.error.saveFailed") };
            }
          },
        },
      ];
      const attachmentFiles = pendingAttachmentFiles;
      if (attachmentFiles.length > 0) {
        steps.push({
          label: t("attachments.uploading"),
          run: async () => {
            const targetId = lastData?.data?.transaction?.cashEntryId ?? attachmentEntryId ?? null;
            if (!targetId) return { ok: true };
            try {
              await uploadEntryAttachmentFiles(targetId, attachmentFiles);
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
        id: `stock-save:${editingId ?? `new:${Date.now()}`}`,
        title: t("stockTx.title"),
        steps,
        successLabel: t("backgroundTask.done"),
        onSuccess: () => {
          submitModeRef.current = "close";
          if (requestId) {
            window.dispatchEvent(new CustomEvent(editingId ? "mmh:stock:edit:success" : "mmh:stock:create:success", { detail: { requestId } }));
          }
          // 持仓已经变了：缓存作废并让持仓下拉重拉，「保存并再记一笔」时数量才是新的。
          invalidateStockHoldingsCache(stockAccountId);
          setHoldingsRefreshTick((prev) => prev + 1);
          requestAnimationFrame(() => {
            const accountIds = Array.from(new Set([stockAccountId, selectedCashAccount?.id].filter((id): id is string => Boolean(id))));
            recordRecentAccounts(accountIds);
            dispatchFinanceDataChanged({
              reason: editingId ? "stock-transaction-update" : "stock-transaction-save",
              accountIds,
              entryIds: [lastData?.data?.transaction?.cashEntryId ?? "", lastData?.data?.transaction?.id ?? ""].filter(Boolean),
            });
          });
          if (keepOpen) return;
          if (editingId) setEditingId(null);
          resetDraft();
        },
        onFailure: (errorCode) => {
          submitModeRef.current = "close";
          showToast({
            message: `${t("stockTx.error.saveFailed")}：${errorCode || t("stockTx.error.saveFailed")}`,
            tone: "error",
            duration: 9000,
          });
          if (keepOpen) {
            if (repeatSnapshot && !quantityValueRef.current.trim()) restoreRepeatDraftSnapshot(repeatSnapshot);
            return;
          }
          setOpen(true);
        },
      });
    } catch (error) {
      submitModeRef.current = "close";
      setSubmitting(false);
      window.alert(error instanceof Error ? error.message : t("stockTx.error.saveFailed"));
    }
  }

  /**
   * 逆回购保存成功：保存并继续 → 留在页签换一张草稿；否则关窗。
   * 账务刷新已经由 RepoEntryFields 自己派发，这里只负责窗口生命周期。
   */
  const handleRepoSaved = useCallback(() => {
    if (submitModeRef.current === "repeat" && !editingId && !repoEditing) {
      submitModeRef.current = "close";
      setRepoResetKey((prev) => prev + 1);
      return;
    }
    setOpen(false);
    setRepoEditing(null);
  }, [editingId, repoEditing]);

  if ((!open && !embedded) || (!embedded && typeof document === "undefined")) return null;

  return (
    <EntryModalShell
        open={open}
        embedded={embedded}
        heightKey="stock-tx"
        width="md"
        title={repoEditing ? t("repoForm.editTitle") : editingId ? t("stockTx.editTitle") : t("stockTx.title")}
        onClose={close}
        headerExtra={(
          <EntryConvertHeaderAction
            source={editingId || repoEditing?.entryId ? {
              entryId: editingId ?? repoEditing?.entryId ?? null,
              type: "stock",
              // 卖出 / 现金分红是钱进来，买入是钱出去：转换菜单只列同向目标。
              inflow: action === "sell" || action === "dividend",
              date: repoEditing ? repoEditing.tradeDate : tradeDate,
              amount: repoEditing
                ? repoEditing.principal
                : (Number(quantity) || 0) * (Number(price) || 0),
              note: repoEditing ? repoEditing.note : note,
              accountId: stockAccountId,
              cashAccountId: repoEditing ? repoEditing.cashAccountId : cashAccountId,
            } : null}
            onBeforeConvert={close}
          />
        )}
        closeTitle={t("stockTx.close")}
        onSubmit={submit}
        formRef={formRef}
        tabs={openingMode
          ? [{ id: "buy", label: t("openingSetup.button") }]
          : STOCK_ACTIONS
          // 逆回购是「新借一笔」，编辑已有股票交易时不出这个页签。
          .filter((item) => !(editingId && item.key === "repo"))
          .map((item) => ({ id: item.key, label: t(item.labelKey) }))}
        activeTabId={action}
        onTabChange={(id) => {
          if (!openingMode) changeModalAction(id as StockModalAction);
        }}
        footer={(
          <>
            {!editingId && !repoEditing && !conversionEntry && !openingMode ? (
              <button
                type="button"
                disabled={submitting || repoSubmitting || autoCreatingAccount}
                className="secondary-button h-9 px-4 text-sm disabled:opacity-50"
                onClick={() => {
                  submitModeRef.current = "repeat";
                  formRef.current?.requestSubmit();
                }}
              >
                {submitting || repoSubmitting ? t("txForm.saving") : t("txForm.saveAndRepeat")}
              </button>
            ) : null}
            <button
              type="submit"
              disabled={submitting || repoSubmitting || autoCreatingAccount}
              className="primary-button h-9 px-4 text-sm disabled:opacity-50"
            >
              {submitting || repoSubmitting ? t("stockTx.saving") : t("common.save")}
            </button>
          </>
        )}
        overlays={
                  <>
            <EntityCreateForm
                    mode="compact"
                    entityType="account"
                    open={nestedAccountOpen}
                    onClose={() => setNestedAccountOpen(false)}
                    onCreated={(id, name, extra) => handleStockAccountCreated(id, name, extra as StockAccountCreatedExtra)}
                    title={t("stockTx.addStockAccount")}
                    nameLabel={t("stockTx.stockAccountNameLabel")}
                    namePlaceholder={t("stockTx.stockAccountNamePlaceholder")}
                    defaultType="investment"
                    extraFields={{ kind: "investment", investProductType: "stock" }}
                    hiddenFields={["kind", "investProductType", "fundUnitsDecimals", "tradingCalendar"]}
                    nestedFieldData={accountCreateFieldData}
                    existingNames={existingStockAccountNames}
                  />
                  <EntityCreateForm
                    mode="compact"
                    entityType="account"
                    open={nestedCashAccountOpen}
                    onClose={() => setNestedCashAccountOpen(false)}
                    onCreated={(id, name, extra) => handleCashAccountCreated(id, name, extra as StockAccountCreatedExtra)}
                    title={t("stockTx.addCashAccount")}
                    nameLabel={t("stockTx.cashAccountNameLabel")}
                    namePlaceholder={t("stockTx.cashAccountNamePlaceholder")}
                    defaultType="ewallet"
                    extraFields={cashAccountCreateExtraFields}
                    hiddenFields={[]}
                    allowedAccountKinds={["bank_debit", "ewallet"]}
                    readOnlyFields={cashAccountCreateReadOnlyFields}
                    nestedFieldData={accountCreateFieldData}
                    existingNames={existingCashAccountNames}
                  />
                  </>
        }
      >

        {action === "repo" ? (
          <>
            <RepoEntryFields
              ref={repoFieldsRef}
              accountId={stockAccountId}
              institutionId={selectedAccount?.institutionId ?? null}
              cashAccounts={repoCashAccounts}
              defaultCashAccountId={cashAccountId || defaultCashAccountId || null}
              resetKey={repoResetKey}
              onCreateCashAccount={openNestedCashAccountCreate}
              createCashAccountLabel={t("stockTx.addCashAccount")}
              onSubmittingChange={setRepoSubmitting}
              onSaved={handleRepoSaved}
              isRepeatSubmit={() => submitModeRef.current === "repeat"}
              editing={repoEditing}
              editAction={editInvestmentAction}
            />
          </>
        ) : (
          <>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <div className="form-label">{t("stockTx.tradeDateLabel")}</div>
                  <DateStepper value={tradeDate} onChange={handleTradeDateChange} />
                </div>
                <div className="space-y-1">
                  <div className="form-label">{t("stockPanel.stockAccountTitle")}</div>
                  <SmartSelect
                    mode="single"
                    value={stockAccountId}
                    onChange={(id) => {
                      cashAccountTouchedRef.current = false;
                      setStockAccountId(id);
                      if (isHoldingSelectionAction) {
                        setSelectedSecurityId("");
                        setStockCode("");
                        setStockName("");
                        setQuantity("");
                      }
                    }}
                    options={sortByAccountUsage(filteredOptions ?? stockAccountOptions, accountUsage)}
                    placeholder={autoCreatingAccount ? t("stockTx.autoCreatingStockAccount") : t("stockTx.selectStockAccount")}
                    onCreateClick={() => setNestedAccountOpen(true)}
                    createLabel={t("stockTx.addStockAccount")}
                    onCycleOwnerFilter={cycleOwnerFilter}
                    ownerFilterLabel={ownerFilterLabel}
                    behavior={{ search: true, minDropdownWidth: 280 }}
                  />
                  {autoCreateError ? <div className="text-[11px] text-rose-600">{autoCreateError}</div> : null}
                  {stockAccountCurrencyMismatch ? (
                    <div className="text-[11px] text-rose-600">
                      {t("stockTx.marketCurrencyStockMismatch", {
                        market,
                        currency: displayCurrency,
                        actual: selectedAccount?.currency ?? "",
                      })}
                    </div>
                  ) : null}
                </div>
              </div>

              {!openingMode ? (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <div className="form-label">{t("txForm.cashAccount")}</div>
                  <SmartSelect
                    mode="single"
                    value={selectedCashAccount?.id ?? cashAccountId}
                    onChange={(value) => {
                      cashAccountTouchedRef.current = true;
                      setCashAccountId(value);
                    }}
                    options={sortByAccountUsage(eligibleCashAccountOptions, accountUsage)}
                    placeholder={eligibleCashAccountOptions.length > 0 ? t("stockTx.selectCashAccount") : t("stockTx.addCashAccount")}
                    onCreateClick={openNestedCashAccountCreate}
                    createLabel={t("stockTx.addCashAccount")}
                    behavior={{ search: true, minDropdownWidth: 260 }}
                  />
                  {cashAccountCurrencyMismatch ? (
                    <div className="text-[11px] text-rose-600">
                      {t("stockTx.marketCurrencyCashMismatch", {
                        market,
                        currency: displayCurrency,
                        actual: selectedCashAccount?.currency ?? "",
                      })}
                    </div>
                  ) : null}
                </div>
              </div>
              ) : null}

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                {needsHoldingPicker ? (
                  <div className="space-y-1 sm:col-span-3">
                    <div className="form-label">{isAdjustAction ? t("stockTx.taxHoldingStock") : action === "sell" || action === "share_change" ? t("stockTx.holdingStock") : t("stockTx.dividendStock")}</div>
                    <SmartSelect
                      mode="single"
                      value={selectedSecurityId}
                      onChange={selectHolding}
                      options={holdingSelectOptions}
                      placeholder={sellHoldingsLoading
                        ? t("stockTx.loadingHoldings")
                        : isAdjustAction
                          ? t("stockTx.selectTaxHoldingStock")
                          : action === "sell"
                            ? t("stockTx.selectSellableStock")
                            : action === "share_change"
                              ? t("stockTx.selectHoldingStock")
                              : t("stockTx.selectDividendHoldingStock")}
                      behavior={{
                        search: true,
                        minDropdownWidth: 300,
                        // 「已清仓」是查历史用的分组，默认收起；选中里面的股票时会自动展开。
                        defaultCollapsedGroupIds: STOCK_HOLDING_COLLAPSED_GROUPS,
                      }}
                    />
                    {sellHoldingsError ? <div className="text-[11px] text-rose-600">{sellHoldingsError}</div> : null}
                  </div>
                ) : (
                  <>
                    <div className="space-y-1">
                      <div className="form-label">{t("stockTx.stockCodeLabel")}</div>
                      <input
                        value={stockCode}
                        onChange={(event) => {
                          const nextCode = event.target.value.toUpperCase();
                          setStockCode(nextCode);
                          setStockName("");
                          // 代码被改写后旧的证券绑定就失效了，否则会拿 A 的 securityId 去记 B 的买入。
                          setSelectedSecurityId("");
                          // 打开时带进来的那只也不作数了，否则切到卖出会被它按旧代码拉回去。
                          setPrefillStock(null);
                          setMarket(inferStockMarketFromCode(nextCode));
                        }}
                        className="form-input"
                        placeholder="600519 / 00700 / AAPL"
                      />
                    </div>
                    <div className="space-y-1 sm:col-span-2">
                      <div className="form-label">{t("stockTx.stockNameLabel")}</div>
                      <div className="flex h-9 items-center rounded-[10px] border border-slate-200 bg-slate-50 px-3 text-sm text-slate-700">
                        {stockLookupLoading ? t("stockTx.searching") : stockName || ""}
                      </div>
                    </div>
                  </>
                )}
              </div>

              {isBuySell ? (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <div className="form-label">{quantityFieldLabel}</div>
                    <CalcInput value={quantity} onChange={handleQuantityInput} placeholder={t("stockTx.quantityPlaceholder")} label={quantityFieldLabel} precision={quantityPrecision} />
                  </div>
                  <div className="space-y-1">
                    <div className="form-label">{openingMode ? t("stockTx.openingCostPriceLabel") : t("stockTx.priceLabel")}</div>
                    <CalcInput value={price} onChange={handlePriceInput} placeholder={t("stockTx.pricePlaceholder")} label={openingMode ? t("stockTx.openingCostPriceLabel") : t("stockTx.priceLabel")} precision={4} />
                  </div>
                </div>
              ) : null}

              {isBuySell && !openingMode ? (
                <div className="grid grid-cols-1 items-end gap-3 sm:grid-cols-3">
                  <div className="space-y-1">
                    <div className="form-label">{t("stockTx.settleDateLabel")}</div>
                    <DateStepper value={settleDate} onChange={setSettleDate} min={tradeDate} />
                  </div>
                  <div className="pb-2 text-xs text-slate-500 sm:col-span-2">{t("stockTx.settleDateHint")}</div>
                </div>
              ) : null}

              {isDividendAction ? (
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
                  <div className="space-y-1 sm:w-40 sm:shrink-0">
                    <div className="form-label">{t("stockTx.dividendModeLabel")}</div>
                    <select
                      value={dividendMode}
                      onChange={(event) => {
                        const nextMode = event.target.value as StockDividendMode;
                        setDividendMode(nextMode);
                        setQuantity("");
                        setGrossAmount("");
                        setNetAmount("");
                      }}
                      className="form-input"
                    >
                      <option value="cash">{t("stockTx.dividendMode.cash")}</option>
                      <option value="shares">{t("stockTx.dividendMode.shares")}</option>
                      <option value="cash_shares">{t("stockTx.dividendMode.cashShares")}</option>
                    </select>
                  </div>
                  <div className={`grid flex-1 grid-cols-1 gap-3 ${dividendMode === "cash_shares" ? "sm:grid-cols-3" : dividendMode === "cash" ? "sm:grid-cols-2" : "sm:grid-cols-1"}`}>
                    {dividendMode === "shares" ? (
                      <div className="space-y-1">
                        <div className="form-label">{t("stockTx.dividendShares")}</div>
                        <CalcInput value={quantity} onChange={setQuantity} placeholder={t("stockTx.dividendShares")} label={t("stockTx.dividendShares")} precision={quantityPrecision} />
                      </div>
                    ) : (
                      <>
                        <div className="space-y-1">
                          <div className="form-label">{t("stockTx.dividendAmount")}</div>
                          <CalcInput value={grossAmount} onChange={setGrossAmount} placeholder={t("stockTx.dividendAmount")} label={t("stockTx.dividendAmount")} precision={2} />
                        </div>
                        <div className="space-y-1">
                          <div className="form-label">{t("stockTx.netArrival")}</div>
                          <CalcInput value={netAmount} onChange={setNetAmount} placeholder={previewCashAmount > 0 ? previewCashAmount.toFixed(2) : t("stockFee.optional")} label={t("stockTx.netAmountLabel")} precision={2} />
                        </div>
                        {dividendMode === "cash_shares" ? (
                          <div className="space-y-1">
                            <div className="form-label">{t("stockTx.dividendShares")}</div>
                            <CalcInput value={quantity} onChange={setQuantity} placeholder={t("stockTx.dividendShares")} label={t("stockTx.dividendShares")} precision={quantityPrecision} />
                          </div>
                        ) : null}
                      </>
                    )}
                  </div>
                </div>
              ) : null}

              {isAdjustAction ? (
                <div className="space-y-2">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
                    <div className="space-y-1 sm:w-52 sm:shrink-0">
                      <div className="form-label">{t("stockTx.adjustTypeLabel")}</div>
                      <select
                        value={adjustAction}
                        onChange={(event) => setAdjustAction(event.target.value as StockAdjustAction)}
                        className="form-input"
                      >
                        {ADJUST_ACTIONS.map((item) => <option key={item.key} value={item.key}>{t(item.labelKey)}</option>)}
                      </select>
                    </div>
                    <div className="flex-1 space-y-1">
                      <div className="form-label">{adjustAmountLabel}</div>
                      <CalcInput
                        value={grossAmount}
                        onChange={setGrossAmount}
                        placeholder={adjustAmountPlaceholder}
                        label={adjustAmountLabel}
                        precision={2}
                      />
                    </div>
                  </div>
                  <div className="text-[11px] leading-relaxed text-slate-500">
                    {t(isTaxRefundAction ? "stockTx.adjustRenderHint" : "stockTx.adjustHint")}
                  </div>
                </div>
              ) : null}

              <div className={`grid grid-cols-1 gap-3 ${isBuySell ? "sm:grid-cols-1" : "sm:grid-cols-3"}`}>
                {isShareAction ? (
                  <div className="space-y-2 sm:col-span-3">
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
                      <div className="space-y-1 sm:w-40 sm:shrink-0">
                        <div className="form-label">{t("stockTx.shareChangeTypeLabel")}</div>
                        <select
                          value={shareChangeAction}
                          onChange={(event) => setShareChangeAction(event.target.value as typeof shareChangeAction)}
                          className="form-input"
                        >
                          {SHARE_CHANGE_ACTIONS.map((item) => <option key={item.key} value={item.key}>{t(item.labelKey)}</option>)}
                        </select>
                      </div>
                      <div className="flex-1 space-y-1">
                        <div className="form-label">{quantityFieldLabel}</div>
                        <CalcInput value={quantity} onChange={handleQuantityInput} placeholder={t("stockTx.shareChangeQuantity")} label={quantityFieldLabel} precision={quantityPrecision} />
                      </div>
                    </div>
                    <div className="text-[11px] leading-relaxed text-slate-500">
                      {t("stockTx.shareChangeHint")}
                    </div>
                  </div>
                ) : null}
                {showQuantityField && !isBuySell && !isDividendAction && !isShareAction ? (
                  <div className="space-y-1">
                    <div className="form-label">{quantityFieldLabel}</div>
                    <CalcInput value={quantity} onChange={handleQuantityInput} placeholder={t("stockTx.quantityPlaceholder")} label={quantityFieldLabel} precision={quantityPrecision} />
                  </div>
                ) : null}
                {showAmountField && !isBuySell && !isDividendAction && !isAdjustAction ? (
                  <div className="space-y-1">
                    <div className="form-label">{amountLabelForAction(t, action)}</div>
                    <CalcInput
                      value={grossAmount}
                      onChange={setGrossAmount}
                      placeholder={t("txForm.amount")}
                      label={amountLabelForAction(t, action)}
                      precision={2}
                    />
                  </div>
                ) : null}
                {showNetAmount && !isDividendAction ? (
                  <div className="space-y-1">
                    <div className="form-label">{t("stockTx.netArrival")}</div>
                    <CalcInput value={netAmount} onChange={setNetAmount} placeholder={previewCashAmount > 0 ? previewCashAmount.toFixed(2) : t("stockFee.optional")} label={t("stockTx.netAmountLabel")} precision={2} />
                  </div>
                ) : null}
              </div>

              {isBuySell && !editingId && !openingMode ? (
                <div className="space-y-2">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
                    {feeInputConfigs.map((item) => (
                      <div key={item.key} className="space-y-1">
                        <div className="form-label">{t(item.labelKey)}</div>
                        <CalcInput
                          value={feeDraft[item.key] || (item.estimateValue == null ? "" : feeDraftValue(item.estimateValue))}
                          onChange={(value) => updateFeeDraft(item.key, value)}
                          placeholder={item.estimateValue == null ? t("stockFee.optional") : formatMoney(item.estimateValue, displayCurrency)}
                          label={t(item.labelKey)}
                          ariaLabel={t(item.labelKey)}
                          precision={2}
                        />
                      </div>
                    ))}
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <div className="space-y-1">
                      <div className="form-label">{t("stockTx.feeSubtotal")}</div>
                      <div title={feeBreakdownTitle}>
                        <CalcInput
                          value={feeTotalDisplay}
                          onChange={applyFeeTotalInput}
                          label={t("stockTx.feeSubtotal")}
                          ariaLabel={t("stockTx.feeSubtotal")}
                          precision={2}
                          inputClassName="text-right font-semibold"
                        />
                      </div>
                    </div>
                    <div className="space-y-1">
                      <div className="form-label">{t("stockTx.amountTotal")}</div>
                      <div title={action === "buy" ? t("stockTx.finalCashDebitTitle") : t("stockTx.finalCashCreditTitle")}>
                        <CalcInput
                          value={finalCashAmountDisplay}
                          onChange={applyAmountTotalInput}
                          label={t("stockTx.amountTotal")}
                          ariaLabel={t("stockTx.amountTotal")}
                          precision={2}
                          inputClassName="text-right font-semibold"
                        />
                      </div>
                    </div>
                  </div>
                  {feeEstimateError ? <div className="text-xs text-rose-600">{feeEstimateError}</div> : null}
                  {feeEstimateStatus ? <div className="text-xs text-emerald-700">{feeEstimateStatus}</div> : null}
                </div>
              ) : null}

              <div className="grid grid-cols-1 gap-3">
                <div className="space-y-1">
                  <div className="form-label">{t("detail.column.remark")}</div>
                  <div className="flex items-start gap-2">
                    <ClearableNoteField wrapperClassName="flex-1" value={note} onValueChange={setNote} className="form-input" placeholder={t("stockFee.optional")} />
                    <EntryAttachmentButton
                      entryId={attachmentEntryId}
                      pendingFiles={pendingAttachmentFiles}
                      onPendingFilesChange={setPendingAttachmentFiles}
                    />
                  </div>
                </div>
              </div>
          </>
        )}
      </EntryModalShell>
  );
}
