"use client";

import { replaceCurrentRouteUrl } from "@/lib/client/route-url-sync";

import { useCallback, useState, useEffect, useLayoutEffect, useMemo, useRef, type ReactNode, type MouseEvent } from "react";
import { Paperclip } from "lucide-react";
import { SpriteIcon } from "./IconSprite";
import { formatDateDisplay, formatDateUtc as localDateKey, toNumber, todayDateBusinessYmd } from "@/lib/date-utils";
import { formatCurrencyMoney } from "@/lib/format";
import { getColorSchemeFromCookie, pnlColor } from "@/lib/client/colors";
import { getInsuranceDetailCategoryName, getInsuranceDetailNote } from "@/lib/insurance/detail-display";
import { dispatchEntryEdit, EntryRowActions, type EditPayload } from "./EntryRowActions";
import { AdvancedDataTable, AdvancedDataTableSelectionBadge, ROW_ACTION_BUTTON_BOX_CLASS, TRANSACTION_DATE_DESC_SORT, type AdvancedDataTableColumn, type AdvancedDataTableDropPosition, type AdvancedDataTableSortState } from "./AdvancedDataTable";
import { BusinessLinkActionButton } from "./BusinessLinkActionButton";
import { TABLE_HINT_MAX_SHOWS, useHint } from "./HintLayer";
import { EntryAttachmentWindow } from "./EntryAttachmentWindow";
import { BasicDetailBatchDeleteButton,
  BasicDetailBatchReconcileButton,
  BasicDetailBatchReplaceButton,
  BasicDetailConvertWatcher,
  BasicDetailReconcileLockButton,
  type BasicDetailBatchCategoryOption,
  useBasicDetailSelection,
  usePruneBasicDetailSelection,
} from "./BasicDetailSelection";
import { useIsMobileDevice } from "./DeviceKindProvider";
import type { BatchReplaceField, BatchViewAccountSide } from "@/lib/client/batchReplaceEntries";
import { useI18n } from "@/lib/i18n";
import { BALANCE_INITIALIZATION_SOURCE, BALANCE_RECONCILE_SOURCE, effectiveAmountForAccount, getBalanceReconcileTarget, isReconciledEntry } from "@/lib/balance-reconcile";
import { createDetailDateSorter, getDetailEntryDisplayDate, getDetailEntryTradeDate } from "@/lib/detail-entry-order";
import { removeEntriesAndUpdateRunningBalances } from "@/lib/detail-running-balance";
import { isReorderBalanceAnchor, normalizeSameDayOrders, rebaseRunningBalancesAfterSameDayReorder, startOfDayRunningBalanceSeed } from "@/lib/entry-reorder";
import { buildLiabilityActivityEditEvent, inferLiabilityMode, isLiabilityActivityEntry, type LiabilityMode } from "@/lib/liability-entry-edit";
import { resolveAccountProductType, resolveEntryProductType, toBusinessLinkType } from "@/lib/entry-product-type";
import { parseLoanPrepayStrategy } from "@/lib/loan-prepay-strategy";
import { accountTypeSearchText } from "@/lib/account-kinds";
import { applyReconcileRecords, dispatchFinanceDataChanged, FINANCE_DATA_CHANGED_EVENT, financeChangeTouchesEntries, type FinanceDataChangedDetail } from "@/lib/client/refresh";
import { withBasePath } from "@/lib/base-path";
import {
  ENTRY_ORIGIN_AI_IMPORT,
  ENTRY_ORIGIN_EMAIL_IMPORT,
  ENTRY_ORIGIN_EXCEL_IMPORT,
  ENTRY_ORIGIN_MANUAL,
  ENTRY_ORIGIN_SCHEDULED_TASK,
  isCreditCardRepaymentTransfer,
  isFundBuyRefundCashLeg,
  isLicensedInsuranceEntry,
  isRegularInvestRefundEntry,
  TRANSACTION_SOURCE_INSURANCE,
  TRANSACTION_SOURCE_MONEY_INCOME,
} from "@/lib/transaction-semantics";
import { normalizeSettlementTransferCategoryName } from "@/lib/settlement-category-name";
import { advanceDialogAmount } from "@/lib/advance-transfer";
import {
  normalizeDetailPage,
  normalizeDetailPageSize,
  readStoredDetailPreference,
} from "@/lib/detail-pagination-preference";
import { parseImportAccountId } from "@/lib/account-import-match";
import { accountNumberTail, formatAccountTableLabel, formatAccountTableTitle } from "@/lib/account-display";
import { systemCategoryLabel } from "@/lib/system-category-labels";
import { repoCategoryLabel } from "@/lib/bond-entry-display";
import { APP_PREFS_EVENT, getDateDisplayFormatPreference, getDetailDateBackgroundPreference, getDetailSelectOnRowClickPreference, getTimeZonePreference, type DateDisplayFormat } from "@/lib/client/appPreferences";
import { readAccountDisplaySettings } from "@/lib/client/account-display-settings";
import { cashLedgerFlowAccountId, isAllCashDetailScope } from "@/lib/all-cash-entries";
import { signedCreditBillAmountFromCardSide } from "@/lib/credit/billing";
import { DETAIL_FILTER_EMPTY_VALUE } from "@/lib/detail-search";
import { buildRepayGroupEditRows } from "@/lib/repay-group-edit";

const LEGACY_BASIC_DETAIL_STORAGE_KEY = "mmh_basic_detail_table_v1";

function basicDetailTableStorageKey(accountId: string) {
  return `${LEGACY_BASIC_DETAIL_STORAGE_KEY}:${accountId || "none"}`;
}

/** Copy shared column widths/hidden columns onto the per-account key once. Sort/filters stay per-account. */
function migrateLegacyBasicDetailLayout(storageKey: string) {
  if (typeof window === "undefined") return;
  if (!storageKey.startsWith(`${LEGACY_BASIC_DETAIL_STORAGE_KEY}:`)) return;
  const marker = `${storageKey}:layout-migrated`;
  try {
    if (window.localStorage.getItem(marker) === "1") return;
    for (const suffix of [":widths", ":hidden:v2", ":hidden"] as const) {
      const dest = `${storageKey}${suffix}`;
      if (window.localStorage.getItem(dest) != null) continue;
      const src = window.localStorage.getItem(`${LEGACY_BASIC_DETAIL_STORAGE_KEY}${suffix}`);
      if (src != null) window.localStorage.setItem(dest, src);
    }
    window.localStorage.setItem(marker, "1");
  } catch {
    // localStorage may be unavailable; table still works with defaults.
  }
}

/**
 * 「全部收支记录」的「已实现收益」列默认可见。
 *
 * 列定义里 `defaultHidden: false` 只对没有存档的浏览器生效；老存档（该列上线初期
 * 被隐藏过 / 用户手动隐藏过）会一直压着它。这里按 scope 一次性把指定列从隐藏存档
 * 里剔除，之后用户再隐藏照常生效（marker 保证只跑一次）。
 */
function promoteDefaultVisibleColumns(storageKey: string, keys: readonly string[]) {
  if (typeof window === "undefined") return;
  if (!storageKey.startsWith(`${LEGACY_BASIC_DETAIL_STORAGE_KEY}:`)) return;
  const hiddenKey = `${storageKey}:hidden:v2`;
  const marker = `${storageKey}:default-visible-promoted`;
  try {
    if (window.localStorage.getItem(marker) === "1") return;
    const raw = window.localStorage.getItem(hiddenKey);
    if (raw != null) {
      const hidden = JSON.parse(raw);
      if (Array.isArray(hidden)) {
        const next = hidden.filter((key) => !keys.includes(key));
        if (next.length !== hidden.length) {
          window.localStorage.setItem(hiddenKey, JSON.stringify(next));
        }
      }
    }
    window.localStorage.setItem(marker, "1");
  } catch {
    // localStorage may be unavailable; table still works with defaults.
  }
}

/** 审计列「创建来源」：TxRecord.entryOrigin 的取值 → i18n key。 */
const ENTRY_ORIGIN_LABEL_KEYS: Record<string, string> = {
  [ENTRY_ORIGIN_MANUAL]: "detail.entryOrigin.manual",
  [ENTRY_ORIGIN_AI_IMPORT]: "detail.entryOrigin.ai_import",
  [ENTRY_ORIGIN_EXCEL_IMPORT]: "detail.entryOrigin.excel_import",
  [ENTRY_ORIGIN_SCHEDULED_TASK]: "detail.entryOrigin.scheduled_task",
  [ENTRY_ORIGIN_EMAIL_IMPORT]: "detail.entryOrigin.email_import",
};

/** 空值按「手工录入」（DB 默认值）处理；未知取值直接显示原始标记，避免误标成手工。 */
function entryOriginDisplayLabel(
  origin: string | null | undefined,
  t: (key: string) => string,
): string {
  const raw = origin?.trim() || ENTRY_ORIGIN_MANUAL;
  const key = ENTRY_ORIGIN_LABEL_KEYS[raw];
  return key ? t(key) : raw;
}

/**
 * 审计时间（创建 / 最后修改）：日期部分跟随用户的日期显示格式，再补上本地时分秒，
 * 便于区分同一天内的多次修改。无值或无法解析时返回空串。
 */
function formatEntryAuditTimestamp(
  value: string | null | undefined,
  format: DateDisplayFormat,
): string {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  const date = new Date(raw);
  if (!Number.isFinite(date.getTime())) return formatDateDisplay(value, format);
  // 纯日期串（没有时间部分）沿用字符串口径，避免 UTC 解析造成日期偏移。
  if (!/[T\s]\d{1,2}:\d{2}/.test(raw)) return formatDateDisplay(value, format);
  const dateText = formatDateDisplay(date, format);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${dateText} ${hh}:${mm}:${ss}`;
}

/**
 * 审计列（创建时间 / 最后修改时间）的筛选与排序键：本地 `YYYY-MM-DD HH:mm:ss`。
 *
 * 刻意不跟随用户的日期显示格式：列筛选是按字符串比较的（`dateRange` 取前 10 位当日期比较），
 * 显示格式换成 `2026/10/21` 之后就比不出大小；排序同理，需要定长、可直接比较的键。
 */
function entryAuditSortKey(value: string | Date | null | undefined): string {
  if (value == null || value === "") return "";
  const date = value instanceof Date ? value : new Date(String(value).trim());
  if (!Number.isFinite(date.getTime())) return String(value);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${localDateKey(date)} ${hh}:${mm}:${ss}`;
}

/* Types */

export type DetailEntry = {
  id: string;
  /**
   * 报表合成的只读行：背后没有 TxRecord（例如真正货基账户的每日收益结转，
   * 它只存在 fund_transactions 里）。这类行必须能出现在报表下钻里让合计对得上，
   * 但不能编辑 / 删除 / 勾选 / 拖拽 —— 任何一条都会拿一个不存在的 id 去写库。
   */
  readOnly?: boolean;
  cashEntryId?: string | null;
  businessTransactionId?: string | null;
  /** 债券侧存单 id（单条详情才返回；逆回购编辑据此找存单）。 */
  bondTransactionId?: string | null;
  /**
   * 逆回购编辑真正要改的那条现金分录：借出腿 = 自己，回款腿 = 原存单的借出腿。
   * 回款行不能拿自己的 id 去回填/保存（条款取不到，存单也找不到）。
   */
  bondEditEntryId?: string | null;
  /** 逆回购两侧账户（存单上落的值）：回款行不能按行上的收/付账户推股票账户。 */
  bondStockAccountId?: string | null;
  bondCashAccountId?: string | null;
  /** 存单借出腿的用户备注（回款行的备注带「到期自动回款」，不能拿来回填存单）。 */
  bondUserNote?: string | null;
  /** 债券侧品种：`repo` 表示逆回购借出行。 */
  bondInstrumentKind?: string | null;
  /** 逆回购存单已回款（编辑时锁金额与日期）。 */
  bondRedeemed?: boolean;
  bondTermDays?: number | null;
  bondMaturityDate?: string | null;
  /** 债券/逆回购存单的买入口径本金（逆回购借出腿的现金金额含手续费，编辑要用本金）。 */
  bondPrincipalAmount?: number | null;
  /** 债券子行所属存单 id（买入行本身为 null）。 */
  sourceBondTransactionId?: string | null;
  stockTransactionId?: string | null;
  exchangeFundTransactionId?: string | null;
  exchangeFundTransaction?: {
    id: string;
    fundAccountId: string;
    cashAccountId?: string | null;
    cashEntryId?: string | null;
    securityId?: string | null;
    market?: string | null;
    fundCode: string;
    fundName?: string | null;
    variant?: string | null;
    action: string;
    tradeDate: string;
    settleDate?: string | null;
    grossAmount?: number | null;
    netAmount?: number | null;
    quantity?: number | null;
    price?: number | null;
    fee?: number | null;
    note?: string | null;
  } | null;
  stockTransaction?: {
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
  } | null;
  date: string;
  postedAt?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  /** 创建来源：manual / ai_import / excel_import / scheduled_task / email_import */
  entryOrigin?: string | null;
  /** 合并还款批次：同一批转账（同一次还款的不同资金账户）共用一个 id。 */
  transferGroupId?: string | null;
  /** 仅折叠出来的汇总行有值：这一行代表几笔转账。 */
  groupEntryCount?: number;
  /** 折叠汇总行携带的原始子行（同一笔合并还款的每一条腿），展开时按原顺序铺开。 */
  repayGroupLegs?: RepayGroupLegEntry[];
  /** 展开后铺开的子行：只用来加缩进 / 弱化样式，不是真实记录的字段。 */
  repayGroupLeg?: boolean;
  dayOrder?: number | null;
  amount: number;
  /**
   * 记账真值（TxRecord.amount）。报表下钻会把 `amount` 换成展示口径
   * （如赎回本金不计收支时置 0），编辑窗必须拿这个原值，否则取出本金 /
   * 到账金额会空（2026-10-17 存款取出编辑报障）。
   */
  bookAmount?: number | null;
  currency?: string | null;
  /**
   * 报表口径的展示值（本位币折算）：报表下钻的合计按本位币统计，
   * 明细也必须同口径显示，否则会出现「合计是人民币、明细行标着 $」的矛盾。
   * 只在报表下钻（`loadReportDetailEntries`）里填充；账户明细页保持原币。
   */
  displayAmount?: number | null;
  displayRealizedProfit?: number | null;
  displayCurrency?: string | null;
  runningBalance?: number | null;
  /** 对账锁定：非空 = 该记录已对账，不可删除 / 修改（编辑窗只读）。 */
  reconciledAt?: string | null;
  /** 历史字段，已不参与余额锚点判定（对账锁定只写 reconciledAt）。 */
  reconciledBalance?: number | null;
  type: string;
  categoryId: string | null;
  categoryName: string | null;
  accountId: string | null;
  accountName: string | null;
  accountKind?: string | null;
  accountLiabilityDirection?: string | null;
  accountIsSettlementAccount?: boolean | null;
  accountInstitutionName?: string | null;
  counterpartyInstitutionId?: string | null;
  counterpartyInstitutionName?: string | null;
  originalCurrency?: string | null;
  originalAmount?: number | null;
  voucherAmount?: string | number | null;
  locationId?: string | null;
  locationName?: string | null;
  toAccountId: string | null;
  toAccountName: string | null;
  toAccountKind?: string | null;
  toAccountCurrency?: string | null;
  toAccountLiabilityDirection?: string | null;
  toAccountIsSettlementAccount?: boolean | null;
  toAccountInstitutionName?: string | null;
  note: string | null;
  businessNote?: string | null;
  toNote?: string | null;
  fundSubtype: string | null;
  fundCode: string | null;
  fundName: string | null;
  wealthProductId?: string | null;
  depositProductId?: string | null;
  source: string | null;
  fundProductType: string | null;
  metalTypeId?: string | null;
  metalTypeName?: string | null;
  metalUnitId?: string | null;
  metalUnitName?: string | null;
  metalQuantity?: number | null;
  metalUnitPrice?: number | null;
  metalFee?: number | null;
  insuranceProductId?: string | null;
  insuranceAction?: string | null;
  insuranceProductName?: string | null;
  principalAmount?: number | null;
  interestAmount?: number | null;
  feeAmount?: number | null;
  realizedProfit?: number | null;
  cashAccountId?: string | null;
  coverageAmount?: number | null;
  paymentTermYears?: number | null;
  fundUnits: number | null;
  fundNav: number | null;
  depositAnnualRate?: number | null;
  depositInterest?: number | null;
  depositSourceEntryId?: string | null;
  /** 存单到期处理方式（redeem / renew_principal / renew_principal_interest）。 */
  depositMaturityAction?: string | null;
  /** 存单付息频率。 */
  depositInterestPayoutFrequency?: string | null;
  /** 存单计息方式（daily / monthly），编辑存单时回填「按日计息 / 按月付息」。 */
  depositInterestCalcBasis?: string | null;
  /** 关联固定资产：支出行在 property_transactions 里挂的资产与资产账户。 */
  propertyAssetId?: string | null;
  propertyAssetAccountId?: string | null;
  fundFee: number | null;
  fundConfirmDate: string | null;
  fundArrivalDate: string | null;
  fundSourceEntryId?: string | null;
  fundArrivalAmount: number | null;
  /** 原消费自带的消费分期方案（sourceEntryId 反向关联），编辑窗据此只读回填。 */
  installmentPlan?: {
    id: string;
    status: string;
    principal: number;
    totalRuns: number;
    rateType: string;
    rate: number;
    originalAmount: number;
  } | null;
  businessLinkCount?: number;
  businessLinkLabels?: string[];
  relatedAccountId?: string | null;
  relatedAccountName?: string | null;
  attachments?: Array<{
    id: string;
    name: string;
    mimeType?: string | null;
    url?: string | null;
  }>;
  entryTags: Array<{
    tagId: string;
    Tag: { name: string; color: string } | null;
  }>;
};

/**
 * 合并还款组内的一条腿。
 *
 * 被还款账户的汇总行展开时直接用明细行（DetailEntry 结构兼容）；资金账户里只有自己
 * 那一条腿，编辑时要按 `transferGroupId` 向服务端取回整组，返回的就是这个精简形状。
 */
export type RepayGroupLegEntry = {
  id: string;
  date: string;
  accountId: string | null;
  accountName?: string | null;
  toAccountId?: string | null;
  toAccountName?: string | null;
  amount: number;
  bookAmount?: number | null;
  principalAmount?: number | null;
  voucherAmount?: number | string | null;
  note?: string | null;
  entryTags?: DetailEntry["entryTags"];
  reconciledAt?: string | null;
  reconciledBalance?: number | null;
};

const detailEntryRowKey = (entry: DetailEntry) => entry.id;
const isSelectableDetailEntry = (entry: DetailEntry) => !entry.readOnly;
/**
 * 合并还款折叠行的行 key 前缀。
 *
 * 同一笔合并还款（`transferGroupId` 相同）在明细里只占一行，`id` 用 `repayGroup:<组 id>`：
 * 它没有对应的 TxRecord，`readOnly` 恒为 true —— 编辑 / 拖拽 / 勾选 / 对账锁定都不认它。
 * 展开后才把每一条真实的转账记录按原顺序插回来。
 */
const REPAY_GROUP_ROW_PREFIX = "repayGroup:";
const isRepayGroupSummaryEntry = (entry: DetailEntry) =>
  (entry.groupEntryCount ?? 0) > 1 && (entry.repayGroupLegs?.length ?? 0) > 1;

function cssEscape(value: string) {
  const escape = typeof window !== "undefined" ? window.CSS?.escape : undefined;
  return escape ? escape(value) : value.replace(/["\\]/g, "\\$&");
}

function EntryTagRemoveButton({
  label,
  onClick,
}: {
  label: string;
  onClick: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const hint = useHint("detail-row:tag-remove", [{ id: "tag-remove", label }], { maxShows: TABLE_HINT_MAX_SHOWS });
  return (
    <button
      type="button"
      aria-label={label}
      {...hint}
      onPointerDown={(event) => {
        hint.onPointerDown();
        event.stopPropagation();
      }}
      onMouseDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onClick={onClick}
      className="inline-flex h-3 w-3 shrink-0 items-center justify-center rounded-full hover:bg-black/10"
    >
      <SpriteIcon name="x" className="h-2.5 w-2.5" />
    </button>
  );
}

function RepayGroupToggleButton({
  expanded,
  label,
  onClick,
}: {
  expanded: boolean;
  label: string;
  onClick: () => void;
}) {
  const hint = useHint("detail-row:repay-group-toggle", [{ id: "repay-group-toggle", label }], { maxShows: TABLE_HINT_MAX_SHOWS });
  return (
    <button
      type="button"
      aria-label={label}
      aria-expanded={expanded}
      {...hint}
      onPointerDown={(event) => {
        hint.onPointerDown();
        event.stopPropagation();
      }}
      onMouseDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClick();
      }}
      className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-[10px] text-slate-400 hover:bg-slate-100 hover:text-slate-600"
    >
      {expanded ? "▾" : "▸"}
    </button>
  );
}

function EntryAttachmentIndicator({
  entry,
  onClick,
  asButton = true,
}: {
  entry: DetailEntry;
  onClick: () => void;
  asButton?: boolean;
}) {
  const attachments = entry.attachments ?? [];
  const names = attachments.map((item) => item.name).join("、");
  // 附件文件名属于内容信息，不受「只提示前几次」的次数上限约束。
  const hint = useHint(
    "detail-row:attachments",
    names ? [{ id: "attachments", label: names, wrap: true }] : [],
  );
  if (attachments.length === 0) return null;
  const content = <Paperclip />;
  const handleClick = (event: MouseEvent) => {
    event.stopPropagation();
    onClick();
  };
  // Boxed style consistent with the adjacent row action icons (BusinessLinkActionButton,
  // EntryRowActions): visible border, white background, amber accent for attachments.
  const className =
    `${ROW_ACTION_BUTTON_BOX_CLASS} border-amber-200 bg-white text-amber-600 hover:border-amber-300 hover:bg-amber-50`;
  // The mobile entry row is itself a <button>, so the indicator must not render a nested
  // button there (invalid HTML and a React hydration error). Render a span instead.
  if (!asButton) {
    return (
      <span {...hint} onClick={handleClick} className={className}>
        {content}
      </span>
    );
  }
  return (
    <button type="button" {...hint} onClick={handleClick} className={className}>
      {content}
    </button>
  );
}

function buildBasicEntryEditPayload(entry: DetailEntry, currentAccountId?: string | null) {
  // Settlement side of an advance entry (legacy rows use kind=loan).
  const isAdvanceReturn = entry.source === "advance" && (entry.accountKind === "loan" || entry.accountKind === "settlement");
  const numericAmount = toNumber(entry.amount);
  const dialogAmount = entry.type === "transfer" && entry.source !== "advance"
    ? Math.abs(numericAmount)
    : advanceDialogAmount({ amount: numericAmount, accountKind: entry.accountKind, source: entry.source });
  return {
    id: entry.id,
    transactionId: entry.id,
    date: (entry.date ?? "").slice(0, 10),
    postedAt: entry.postedAt ?? null,
    type: (entry.source === "advance" ? "advance" : entry.source === "fx_conversion" ? "fx" : entry.type) as EditPayload["type"],
    amount: dialogAmount,
    note: displayDetailRemark(entry, currentAccountId),
    toNote: entry.toNote ?? "",
    // 当前就在转账的对方（转入）账户里：备注框显示的是第二备注，保存也只写第二备注。
    noteTarget: entry.type === "transfer" && currentAccountId && entry.toAccountId === currentAccountId
      ? "toNote" as const
      : "" as const,
    categoryId: entry.categoryId ?? undefined,
    categoryName: entry.categoryName ?? undefined,
    accountId: (isAdvanceReturn ? entry.toAccountId : entry.accountId) ?? undefined,
    accountName: (isAdvanceReturn ? entry.toAccountName : entry.accountName) ?? undefined,
    advanceAccountId: entry.source === "advance"
      ? ((isAdvanceReturn ? entry.accountId : entry.toAccountId) ?? undefined)
      : undefined,
    counterpartyInstitutionId: entry.counterpartyInstitutionId ?? undefined,
    counterpartyInstitutionName: entry.counterpartyInstitutionName ?? undefined,
    originalCurrency: entry.originalCurrency ?? null,
    originalAmount: entry.originalAmount != null ? toNumber(entry.originalAmount) : null,
    voucherAmount: entry.voucherAmount != null ? toNumber(entry.voucherAmount) : null,
    fundArrivalAmount: entry.fundArrivalAmount != null ? toNumber(entry.fundArrivalAmount) : null,
    installmentPlan: entry.installmentPlan ?? null,
    locationId: entry.locationId ?? undefined,
    locationName: entry.locationName ?? undefined,
    fromAccountId: entry.type === "transfer" ? entry.accountId ?? undefined : undefined,
    fromAccountName: entry.type === "transfer" ? entry.accountName ?? undefined : undefined,
    toAccountId: entry.toAccountId ?? undefined,
    toAccountName: entry.toAccountName ?? undefined,
    // 转入卡侧的入账币种：目标子户 meta 不在下拉里时，弹窗靠它判「跨币种」，
    // 避免入账金额被误判同币种而只读（2026-12-21 报障）。
    arrivalCurrency: entry.toAccountCurrency ?? null,
    tagIds: entry.entryTags?.map((item) => item.tagId) ?? [],
    currency: entry.currency ?? null,
    tags: entry.entryTags?.map((item) => ({
      id: item.tagId,
      name: item.Tag?.name ?? "",
      color: item.Tag?.color ?? null,
    })) ?? [],
    // 存款利息/取出腿的存单绑定：不带进编辑窗，保存时会把 depositSourceEntryId 置空
    // （2026-10-01 存款视图同款报障），资金明细入口必须与存款账户视图一致。
    depositSourceEntryId: entry.depositSourceEntryId ?? null,
    // 关联固定资产的支出：编辑窗据此回填「关联固定资产」开关、资产账户与资产。
    fixedAssetLinked: entry.type === "expense"
      && Boolean(entry.propertyAssetId)
      && Boolean(entry.propertyAssetAccountId),
    fixedAssetAccountId: entry.type === "expense" ? (entry.propertyAssetAccountId ?? "") : "",
    fixedAssetAssetId: entry.type === "expense" ? (entry.propertyAssetId ?? "") : "",
  };
}


type DetailAccountOption = {
  id: string;
  /** 账户原始名；表头筛选的展示值可能是它，反查服务端 related id 时要能命中。 */
  name?: string | null;
  label: string;
  /** 下拉行右侧的补充说明（账户种类/所有人），与表单下拉同源。 */
  subLabel?: string | null;
  listLabel?: string | null;
  selectorLabel?: string | null;
  fullLabel?: string | null;
  title?: string | null;
  hoverTitle?: string | null;
  tableHoverTitle?: string | null;
  kind?: string | null;
  liabilityDirection?: string | null;
  numberMasked?: string | null;
  isSettlementAccount?: boolean | null;
  /** 多币种信用卡父卡判定：子户显示要归并到父卡（与表单下拉同口径）。 */
  isAggregate?: boolean | null;
  accountParentId?: string | null;
};

/* Helpers */

function shouldShowBusinessLinkStatus(entry: DetailEntry) {
  const hasBusinessLink = (entry.businessLinkCount ?? 0) > 0;
  // Transfers are ordinary money movements (including deposit/bond interest payouts);
  // touching an investment account does not make them linkable business entries.
  return hasBusinessLink || entry.type === "investment";
}

function formatType(type: string, t: (key: string) => string) {
  if (type === "expense") return t("transaction.type.expense");
  if (type === "income") return t("transaction.type.income");
  if (type === "transfer") return t("transaction.type.transfer");
  if (type === "investment") return t("transaction.type.investment");
  return type;
}

function propertyIncomeExpenseType(entry: DetailEntry): "income" | "expense" | null {
  if (entry.type === "income" || entry.type === "expense") return entry.type;
  const amount = toNumber(entry.amount);
  if (amount > 0) return "income";
  if (amount < 0) return "expense";
  return null;
}

function entryCurrency(entry: { currency?: string | null; displayCurrency?: string | null }) {
  // 报表下钻会带 `displayCurrency`（本位币折算口径）；账户明细页没有该字段，仍用原币。
  return String(entry.displayCurrency ?? entry.currency ?? "CNY").trim().toUpperCase() || "CNY";
}

// Small provenance badge next to the amount: the original settlement amount in
// its own currency (e.g. "USD 100") when the bank posted a different local amount.
function entryOriginalAmountBadge(entry: DetailEntry) {
  const currency = String(entry.originalCurrency ?? "").trim().toUpperCase();
  const amount = entry.originalAmount == null ? null : toNumber(entry.originalAmount);
  if (!currency || currency === entryCurrency(entry) || amount == null || Math.abs(amount) < 0.005) return null;
  return (
    <span className="ml-1 text-[10px] font-normal text-slate-400">
      {currency} {formatCurrencyMoney(Math.abs(amount), currency).replace(/^\D+/, "")}
    </span>
  );
}

function formatEntryCurrencyMoney(amount: number, entry: { currency?: string | null; displayCurrency?: string | null }) {
  const currency = entryCurrency(entry);
  return formatCurrencyMoney(amount, currency);
}

/** 报表下钻的金额是折算后的本位币值；没有 displayAmount 时回退原币金额。 */
function entryDisplayAbsAmount(entry: DetailEntry, fallbackAbsAmount: number) {
  return entry.displayAmount == null ? fallbackAbsAmount : Math.abs(toNumber(entry.displayAmount));
}

function formatSelectedAmountsByCurrency(amounts: Map<string, number>) {
  return Array.from(amounts.entries())
    .sort(([currencyA], [currencyB]) => currencyA.localeCompare(currencyB))
    .map(([currency, amount]) => formatCurrencyMoney(amount, currency))
    .join(" + ");
}

function isCreditCardRepaymentDisplayEntry(entry: DetailEntry) {
  if (entry.accountIsSettlementAccount || entry.toAccountIsSettlementAccount) return false;
  if (entry.accountKind === "loan" || entry.toAccountKind === "loan") return false;
  return isCreditCardRepaymentTransfer(entry);
}

function bankLiabilityTransferLabel(entry: DetailEntry, mode: LiabilityMode | null, t: (key: string) => string) {
  const involvesBankLoan =
    (entry.accountKind === "loan" && !entry.accountIsSettlementAccount) ||
    (entry.toAccountKind === "loan" && !entry.toAccountIsSettlementAccount);
  if (!involvesBankLoan) return null;
  if (entry.source === "liability_financed_purchase") return t("txForm.installment");
  if (mode === "borrow_in") return t("detailView.loanDisbursement");
  if (mode === "repay_out") return t("detailView.loanRepayment");
  if (mode === "prepay_out") return t("detailView.loanPrepayment");
  if (mode === "lend_out") return t("detailView.bankLending");
  if (mode === "collect_in") return t("detailView.bankCollection");
  return systemCategoryLabel(entry.categoryName, t) || t("detailView.bankLoan");
}

function liabilityCategoryLabel(entry: DetailEntry, accountById: Map<string, DetailAccountOption> | undefined, t: (key: string) => string) {
  if (!isLiabilityActivityEntry(entry, accountById)) return null;
  if (entry.source === "opening") return t("openingSetup.button");
  const mode = inferLiabilityMode(entry, accountById);
  const bankLabel = bankLiabilityTransferLabel(entry, mode, t);
  if (bankLabel) return bankLabel;
  return systemCategoryLabel(normalizeSettlementTransferCategoryName(entry.categoryName), t);
}

function displaySecondRemark(entry: { toNote?: string | null }) {
  return parseLoanPrepayStrategy(entry.toNote) ? "" : (entry.toNote ?? "");
}

function displayDetailRemark(entry: DetailEntry, currentAccountId?: string | null) {
  if (isLicensedInsuranceEntry(entry)) return getInsuranceDetailNote(entry);
  if (entry.type === "transfer" && currentAccountId && entry.toAccountId === currentAccountId) {
    return (displaySecondRemark(entry).trim() || (entry.note ?? "").trim());
  }
  return (entry.note ?? "").trim();
}

function detailEntryDayKey(entry: DetailEntry, accountId: string) {
  return localDateKey(getDetailEntryDisplayDate(entry, accountId));
}

/**
 * 可拖判定必须与服务端 reorder 的 `isReorderBalanceAnchor` 同一口径。
 *
 * 对账锁定行（`reconciledAt` 非空）不可拖动：以前这里漏了它，前端照样给出拖拽
 * 手柄、本地也先挪了，但 POST /transactions/reorder 会回 400
 * BALANCE_ANCHOR_NOT_MOVABLE，于是乐观更新被回滚 —— 用户看到的就是
 * 「拖过去又弹回去，刷新还是原样」。
 */
function canManuallyReorderDetailEntry(entry: DetailEntry) {
  return !isReorderBalanceAnchor(entry);
}

function batchCategoryTypeForEntry(entry: DetailEntry) {
  if (entry.type === "expense" || entry.type === "income" || entry.type === "investment") return entry.type;
  if (entry.source === "advance") return "advance";
  return "";
}

function reorderEntriesToTarget(entries: DetailEntry[], sourceId: string, targetId: string, position: AdvancedDataTableDropPosition) {
  const sourceIndex = entries.findIndex((entry) => entry.id === sourceId);
  const targetIndex = entries.findIndex((entry) => entry.id === targetId);
  if (sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) return entries;
  const next = [...entries];
  const [moving] = next.splice(sourceIndex, 1);
  const targetIndexAfterRemoval = next.findIndex((entry) => entry.id === targetId);
  if (targetIndexAfterRemoval < 0) return entries;
  next.splice(position === "after" ? targetIndexAfterRemoval + 1 : targetIndexAfterRemoval, 0, moving);
  if (next.every((entry, index) => entry.id === entries[index]?.id)) return entries;
  return next;
}

/**
 * 本地改序时同步重编当天各行的 `dayOrder`，口径与服务端 `normalizeSameDayOrders`
 * 完全一致（新→旧编号，越靠前越大；余额锚点不参与）。
 *
 * 「按日期排序」时同一天内部的顺序读的是 `dayOrder`，数组顺序本身不参与排序，
 * 所以只把数组挪一下的话松手后行会立刻弹回原位——排序开着就等于拖不动。
 */
function applyLocalSameDayOrders(
  entries: DetailEntry[],
  dayKey: string,
  flowAccountIdOf: (entry: DetailEntry) => string,
) {
  const sameDay = entries.filter((entry) => (
    canManuallyReorderDetailEntry(entry)
    && detailEntryDayKey(entry, flowAccountIdOf(entry)) === dayKey
  ));
  if (sameDay.length < 2) return entries;
  const orders = normalizeSameDayOrders(sameDay);
  let changed = false;
  const next = entries.map((entry) => {
    const order = orders.get(entry.id);
    if (order == null || entry.dayOrder === order) return entry;
    changed = true;
    return { ...entry, dayOrder: order };
  });
  return changed ? next : entries;
}

function applyServerEntryOrder(entries: DetailEntry[], orderedEntryIds: string[]) {
  if (orderedEntryIds.length === 0) return entries;
  const orderedIdSet = new Set(orderedEntryIds);
  const entryById = new Map(entries.map((entry) => [entry.id, entry]));
  const orderedEntries = orderedEntryIds
    .map((id) => entryById.get(id))
    .filter((entry): entry is DetailEntry => !!entry);
  if (orderedEntries.length === 0) return entries;

  let orderedIndex = 0;
  let changed = false;
  const next = entries.map((entry) => {
    if (!orderedIdSet.has(entry.id)) return entry;
    const replacement = orderedEntries[orderedIndex++] ?? entry;
    if (replacement.id !== entry.id) changed = true;
    return replacement;
  });
  return changed ? next : entries;
}

function applyServerRunningBalances(entries: DetailEntry[], runningBalances?: Record<string, number>) {
  if (!runningBalances) return entries;
  let changed = false;
  const next = entries.map((entry) => {
    const runningBalance = runningBalances[entry.id];
    if (runningBalance == null) return entry;
    if (entry.runningBalance != null && Math.abs(toNumber(entry.runningBalance) - runningBalance) < 0.005) return entry;
    changed = true;
    return { ...entry, runningBalance };
  });
  return changed ? next : entries;
}

type ReorderResponse = {
  ok?: boolean;
  changed?: boolean;
  orderedEntryIds?: string[];
  runningBalances?: Record<string, number>;
  error?: string;
};

function activityLabel(type: string, fundSubtype: string | null, source: string | null, t: (key: string) => string, balanceTarget: number | null = null): string {
  if (source === "opening") return t("openingSetup.button");
  if (balanceTarget != null && source === BALANCE_INITIALIZATION_SOURCE) return t("detailView.initialBalance");
  if (source === BALANCE_RECONCILE_SOURCE) return t("detailView.balanceReconcile");
  if (source === TRANSACTION_SOURCE_INSURANCE) {
    return fundSubtype === "redeem" || fundSubtype === "switch_out" ? t("detailView.insuranceRefund") : t("detailView.insuranceExpense");
  }
  if ((source === "advance" || source === "reimbursement") && type !== "expense") return t("txForm.advance");
  if (type === "investment" && (source === "deposit" || source === "deposit_manual")) return t("detailView.deposit");
  // 钱包绑货基的每日收益结转就是收入（2026-11-20 起落库 type=income，老行迁移前仍是
  // investment）：类型列必须读「收入」，否则明细还在叫它「投资」。
  if (source === TRANSACTION_SOURCE_MONEY_INCOME) return formatType("income", t);
  return formatType(type, t);
}

/**
 * Deposit business entries read as money movements + interest income in
 * account detail lists — never as "投资" (deposits are transfers; the interest
 * is produced by the deposit account and paid out to the funding account).
 */
function depositActivityLabel(fundSubtype: string | null, t: (key: string) => string): string {
  const subtype = String(fundSubtype ?? "");
  if (subtype === "dividend_cash" || subtype === "dividend_reinvest") return t("deposit.subtype.dividend");
  if (subtype === "redeem" || subtype === "switch_out") return t("detailView.depositWithdraw");
  if (subtype === "buy") return t("txForm.depositIn");
  return t("detailView.deposit");
}

function investmentCategoryLabel(
  entry: DetailEntry,
  entryFundProductType: string | null | undefined,
  t: (key: string) => string,
): string {
  if (String(entry.source ?? "") === "opening") return t("openingSetup.button");
  // 逆回购行按逆回购自己的分类显示，不能沿用落库时的「城投债…」分类名。
  const repoLabel = repoCategoryLabel(
    {
      bondInstrumentKind: entry.bondInstrumentKind,
      fundProductType: entryFundProductType ?? entry.fundProductType,
      fundSubtype: entry.fundSubtype,
      note: entry.note,
    },
    t,
  );
  if (repoLabel) return repoLabel;
  if (isLicensedInsuranceEntry(entry)) return getInsuranceDetailCategoryName(entry);
  // 买入退款资金腿：`source` 才是权威标记。历史行可能把买入分类（基金买入 / 理财买入）
  // 存到了这条流水上，不能让它盖掉「买入退回」。
  if (isFundBuyRefundCashLeg(entry)) return t("detailView.buyRefund");
  // 货基每日收益结转（含电子钱包侧的收益镜像行）：`source` 才是权威标记。
  // 库里的 `categoryName` 不可信 —— 投资类流水的系统分类由数据库触发器按
  // `fundSubtype=buy` 改写成「基金买入」，直接把收益行标成买入（2026-11-19 实测）。
  if (String(entry.source ?? "") === TRANSACTION_SOURCE_MONEY_INCOME) return t("fund.subtype.moneyIncome");
  if (entry.categoryName) return systemCategoryLabel(entry.categoryName, t);
  const subtype = String(entry.fundSubtype ?? "");
  const source = String(entry.source ?? "");
  const productType = entryFundProductType ?? null;
  if (productType === "deposit") {
    if (subtype === "redeem") return t("detailView.depositWithdraw");
    if (subtype === "buy") return t("txForm.depositIn");
    if (subtype === "dividend_cash" || subtype === "dividend_reinvest") return t("deposit.subtype.dividend");
  }
  if (productType === "advisor") {
    // 投顾组合的兜底标签（新建行通常已带「投顾买入/投顾赎回」分类名，走上面 systemCategoryLabel）。
    if (subtype === "redeem") return t("systemCategory.advisorRedeem");
    if (isRegularInvestRefundEntry({ fundSubtype: subtype, source })) return t("detailView.buyRefund");
    if (subtype === "buy_failed") return t("detailView.buyFailed");
    if (subtype === "buy") return t("systemCategory.advisorBuy");
  }
  if (productType === "wealth") {
    if (subtype === "dividend_reinvest") return t("detailView.dividendReinvest");
    if (subtype === "redeem") return t("detailView.wealthRedeem");
    if (isRegularInvestRefundEntry({ fundSubtype: subtype, source })) return t("detailView.buyRefund");
    if (subtype === "buy_failed") return t("detailView.buyFailed");
    if (subtype === "buy") return t("detailView.wealthBuy");
  }
  if (productType === "bond") {
    if (subtype === "redeem") return t("bondForm.redeem");
    if (subtype === "dividend_cash") return t("bondForm.interestReceipt");
    if (subtype === "buy") return t("detailView.wealthBuy");
  }
  if (productType === "metal") {
    if (subtype === "redeem") return t("detailView.metalSell");
    if (subtype === "buy") return t("detailView.metalBuy");
  }
  if (productType === "fund" || productType === "money" || !productType) {
    if (subtype === "buy" && source === "regular_invest") return t("detailView.fundRegularInvest");
    if (subtype === "buy" && source === "dividend") return t("detailView.dividendInvest");
    if (subtype === "redeem") return t("detailView.fundRedeem");
    if (subtype === "dividend_cash") return t("detailView.dividendCash");
    if (subtype === "dividend_reinvest") return t("detailView.dividendReinvest");
    if (isRegularInvestRefundEntry({ fundSubtype: subtype, source })) return t("detailView.buyRefund");
    if (subtype === "buy_failed") return t("detailView.buyFailed");
    if (subtype === "buy") return t("detailView.fundBuy");
  }
  return "";
}

/* Component */

export function DetailViewClient({
  accountId,
  initialEntries,
  accountOptions,
  batchReplaceAccountOptions,
  categoryOptions = [],
  tagOptions = [],
  investmentProductTypeByAccountId,
  compactRows = false,
  storageKey: storageKeyProp,
  refreshOnGlobalEvent = true,
  parentOwnsRefresh = false,
  toolbarMode = "default",
  toolbarTitle,
  toolbarRightContent,
  batchReplaceFields,
  resetKey,
  emptyText,
  draggableRows = true,
  allowInvestmentEdit = true,
  showAccountColumn = false,
  accountColumnLabel,
  accountColumnMode = "account",
  accountColumnDefaultHidden = false,
  relatedAccountDefaultHidden = false,
  showRunningBalance = true,
  runningBalanceDefaultHidden = false,
  enableAccountNavigation = false,
  stickyRowActions = false,
  focusEntryId,
  scrollToRowKey,
  scrollToRowRequestId,
  reorderAccountIds,
  billFlowAccountIds,
  sortable = true,
  defaultSort = TRANSACTION_DATE_DESC_SORT,
  onDisplayRowsChange,
  onRowsFitChange,
  onPageStep,
  batchExtraActions,
  reconcileEnabled = false,
  reconcileContextAccountId,
  showDateRangeFilter = false,
  showMoneyIncomeToggle = false,
  showMoneyIncome = false,
  onMoneyIncomeChange,
  dateRange,
  onDateRangeChange,
  dateRangeBounds,
  onDateRangeBoundsRefresh,
  dateRangeBoundsLoading = false,
  detailQueryRange,
  initialFilters,
  initialTableFilters,
  onTableFiltersChange,
  remoteTableFilters = false,
  filterOptionRows,
  filterOptionRowsComplete = true,
  onFilterColumnOpen,
  filterCounts,
}: {
  accountId: string;
  isInvestAccount: boolean;
  initialEntries: DetailEntry[];
  accountOptions: DetailAccountOption[];
  /** 批量替换账户下拉的选项；缺省时沿用 `accountOptions`。 */
  batchReplaceAccountOptions?: DetailAccountOption[];
  categoryOptions?: BasicDetailBatchCategoryOption[];
  tagOptions?: BasicDetailBatchCategoryOption[];
  investmentProductTypeByAccountId: Record<string, string | undefined | null>;
  compactRows?: boolean;
  storageKey?: string;
  refreshOnGlobalEvent?: boolean;
  /** 父层（BasicDetailPanel）已统一接管明细刷新：本组件不再按页重取，避免同页请求两遍。 */
  parentOwnsRefresh?: boolean;
  toolbarMode?: "default" | "custom" | "none";
  toolbarTitle?: ReactNode;
  toolbarRightContent?: ReactNode;
  batchReplaceFields?: BatchReplaceField[];
  resetKey?: string;
  emptyText?: string;
  draggableRows?: boolean;
  allowInvestmentEdit?: boolean;
  showAccountColumn?: boolean;
  accountColumnLabel?: string;
  accountColumnMode?: "account" | "cardLast4";
  accountColumnDefaultHidden?: boolean;
  relatedAccountDefaultHidden?: boolean;
  showRunningBalance?: boolean;
  runningBalanceDefaultHidden?: boolean;
  enableAccountNavigation?: boolean;
  /** 行操作列钉在右侧，横向滚动时保持可见（报表下钻等列较宽的表格用）。 */
  stickyRowActions?: boolean;
  focusEntryId?: string;
  scrollToRowKey?: string | null;
  scrollToRowRequestId?: number;
  reorderAccountIds?: string[];
  /**
   * 信用卡账单明细的卡片范围（账单账户组）。传了它，流入 / 流出就改走
   * `signedCreditBillAmountFromCardSide`——与「账单统计」完全同一个函数，
   * 保证统计的流出 / 流入恒等于明细各行合计（2026-11-16 报障：差 19.01）。
   */
  billFlowAccountIds?: string[];
  sortable?: boolean;
  /** 数据默认口径（不显示排序标识）；信用卡交易明细默认按日期倒序。 */
  defaultSort?: AdvancedDataTableSortState | null;
  onDisplayRowsChange?: (rows: DetailEntry[]) => void;
  onRowsFitChange?: (rows: number) => void;
  /** 键盘 PageUp / PageDown 的翻页入口（页码由 BasicDetailPanel 的 pager 持有）。 */
  onPageStep?: (delta: 1 | -1) => boolean;
  /** 表头时间筛选器（双滑块）。它是数据范围，独立于 `filters.date`。 */
  showDateRangeFilter?: boolean;
  /** 绑定货基的钱包：表头显示「收益」开关。 */
  showMoneyIncomeToggle?: boolean;
  /** 收益开关状态；由 URL 的 showMoneyIncome 驱动。 */
  showMoneyIncome?: boolean;
  /** 切换收益开关：父层写回 URL 并按新口径重取表格。 */
  onMoneyIncomeChange?: (next: boolean) => void;
  /** 受控的时间范围（父层持有并负责按范围重取）。 */
  dateRange?: { from: string; to: string };
  onDateRangeChange?: (next: { from: string; to: string }) => void;
  /**
   * 当前生效的时间范围（`from~to`）。finance:changed 后的自动重取要带上它，
   * 否则一次入账事件就会把页面换回范围外的数据。
   */
  detailQueryRange?: string;
  /**
   * 时间轴两端；由 `bounds=1` 接口给出全量边界（与筛选、范围都无关）。
   * `futureMax` 是今天之后还有记账时的最晚一天，滑轨右端据此伸进未来。
   */
  dateRangeBounds?: { min: string; max: string; futureMax?: string | null } | null;
  /** 「显示范围」弹层打开时重新取一次时间轴两端（刚记的未来流水要能拖到）。 */
  onDateRangeBoundsRefresh?: () => void;
  /** 时间轴两端还在取数（chip 照常显示，弹层提示读取中）。 */
  dateRangeBoundsLoading?: boolean;
  /** 挂载时的初始筛选（默认只看最近 5 年），仅作初值，不进 effect。 */
  initialFilters?: Partial<Record<string, string[]>>;
  /**
   * 表头列筛选的初值（**展示值口径**，与漏斗里显示的选项同一套文本）。
   * 分页模式下由调用方从服务端保存的 `DetailFilterState` 传下来，再由
   * `onTableFiltersChange` 翻译成服务端口径。
   */
  initialTableFilters?: Partial<Record<string, string[]>>;
  /**
   * 表头列筛选变化，两份口径一起抛：
   *  - `display` 用来恢复漏斗的勾选态（用户看到的文本）；
   *  - `server` 给表格查询用（account → accountId、category → categoryId…）。
   *  两份都由调用方保存并落库（`DetailFilterState`），不写 URL。
   *  导出不继承这两份口径，它有自己的日期区间。
   */
  onTableFiltersChange?: (filters: {
    display: Partial<Record<string, string[]>>;
    server: Record<string, string[]>;
  }) => void;
  /**
   * 表头列筛选是否交给服务端：分页模式打开 —— 此时筛选作用于「时间轴范围内的
   * 全部记录」，不再只筛当前这一页；「全部」模式仍是整份在本地，无需下推。
   */
  remoteTableFilters?: boolean;
  /**
   * 漏斗候选值的行集（分页模式）：时间轴范围内的整份记录，由父层从后台备料里取。
   * 缺省时表格退回当前页汇总 —— 候选值只有这一页出现过的值。
   */
  filterOptionRows?: DetailEntry[];
  /**
   * `filterOptionRows` 是否已覆盖整个时间轴窗口。分块备料途中候选值只是其中一部分，
   * 表格据此禁用勾选框（「取消一项＝排除它」需要完整候选集才成立）。
   */
  filterOptionRowsComplete?: boolean;
  /** 某列漏斗被打开（`null` = 关闭）：父层据此同步 / 停止同步全量候选行集。 */
  onFilterColumnOpen?: (columnKey: string | null) => void;
  /**
   * 筛选徽标的数字口径（`筛选后/全部`）。分页模式下表格只有一页行，按页内行数算会显示
   * 成「23/23」；由父层给出服务端口径的总数。「全部」模式只给分母：命中数由表格本地
   * 按整份行算，分母仍是「当前窗口内未筛选总数」，不能用已加载行数冒充。
   */
  filterCounts?: { filtered?: number; total?: number };
  /** Extra batch actions rendered next to the built-in replace/delete buttons.
   * Receives the exact rows the table is rendering, so selection keys always
   * resolve against the same array the user sees. */
  batchExtraActions?: (renderedEntries: DetailEntry[]) => ReactNode;
  /** 是否显示批量「对账」按钮：只在单账户、逐笔余额可见的明细视图里开启。 */
  reconcileEnabled?: boolean;
  /** 「对账」锁定余额时用的明细视图账户；传 `null` 表示按每行自己的账户算（多账户 / 卡族视图）。 */
  reconcileContextAccountId?: string | null;
}) {
  const isMobileDevice = useIsMobileDevice();
  const { t } = useI18n();
  const storageKey = storageKeyProp ?? basicDetailTableStorageKey(accountId);
  // Run before the child table's useEffect reads localStorage: the parent
  // useLayoutEffect runs before the child useEffect.
  useLayoutEffect(() => {
    migrateLegacyBasicDetailLayout(storageKey);
    // 「已实现收益」在全部收支记录里默认显示（老存档可能压着它）。
    if (isAllCashDetailScope(accountId)) {
      promoteDefaultVisibleColumns(storageKey, ["profit"]);
    }
  }, [storageKey, accountId]);
  const [dateDisplayFormat, setDateDisplayFormat] = useState<DateDisplayFormat>("yyyy-mm-dd");
  const [detailDateBackground, setDetailDateBackground] = useState(false);
  const [detailSelectOnRowClick, setDetailSelectOnRowClick] = useState(true);

  useEffect(() => {
    const syncDisplayPreferences = () => {
      setDateDisplayFormat(getDateDisplayFormatPreference());
      setDetailDateBackground(getDetailDateBackgroundPreference());
      setDetailSelectOnRowClick(getDetailSelectOnRowClickPreference());
    };
    syncDisplayPreferences();
    window.addEventListener(APP_PREFS_EVENT, syncDisplayPreferences);
    return () => window.removeEventListener(APP_PREFS_EVENT, syncDisplayPreferences);
  }, []);
  const [attachmentViewEntryId, setAttachmentViewEntryId] = useState<string | null>(null);
  const resolvedEmptyText = emptyText ?? t("detail.empty");
  const resolvedAccountColumnLabel = accountColumnLabel ?? t("common.account");
  const accountOptionById = useMemo(
    () => new Map(accountOptions.map((option) => [option.id, option])),
    [accountOptions],
  );
  // 多币种信用卡的币种子户在明细里按父卡显示（2026-12-23 用户报障：20260304 那笔
  // 9840→2615 的对手账户显示「万事达金 · USD」）。记账表单的下拉早已只显示父卡
  // （normalizeCreditCardTargetId），明细必须同一套口径，否则同一张卡两个名字。
  const creditCardParentIds = useMemo(() => {
    const ids = new Set<string>();
    for (const option of accountOptions) {
      if (option.kind === "bank_credit" && option.isAggregate === true) ids.add(option.id);
    }
    return ids;
  }, [accountOptions]);
  const resolveCreditCardParentDisplay = useCallback(
    (id?: string | null): { id: string; option?: DetailAccountOption } | null => {
      const raw = String(id ?? "").trim();
      if (!raw) return null;
      const meta = accountOptionById.get(raw);
      if (!meta || meta.kind !== "bank_credit") return null;
      const parentId = String(meta.accountParentId ?? "").trim();
      if (!parentId || !creditCardParentIds.has(parentId)) return null;
      return { id: parentId, option: accountOptionById.get(parentId) };
    },
    [accountOptionById, creditCardParentIds],
  );
  // 账户 → 业务产品类型。必须同时看 `kind`：新式存款账户是
  // `kind="deposit"` + `investProductType=NULL`，只看 investProductType
  // 会让存款流水推不出 deposit，落到基金编辑窗（同一笔记录两种窗口的根因）。
  const accountProductTypeById = useMemo(() => {
    const map = new Map<string, ReturnType<typeof resolveAccountProductType>>();
    for (const option of accountOptions) {
      map.set(option.id, resolveAccountProductType({
        kind: option.kind,
        investProductType: investmentProductTypeByAccountId[option.id] ?? null,
      }));
    }
    for (const [id, investProductType] of Object.entries(investmentProductTypeByAccountId)) {
      if (map.has(id)) continue;
      map.set(id, resolveAccountProductType({ investProductType }));
    }
    return map;
  }, [accountOptions, investmentProductTypeByAccountId]);
  /**
   * 「账户 / 关联账户」列表头筛选的类型词，按账户 id 预先算好。
   * hover 标题会按账户显示格式去重，不能保证带类型，所以筛选词里显式补上
   * kind 与投资产品类别：输入「信用卡 / 贷款 / 股票」命中的是该类型的账户。
   */
  const accountTypeFilterTextById = useMemo(() => {
    const map = new Map<string, string>();
    for (const option of accountOptions) {
      const text = accountTypeSearchText({
        kind: option.kind,
        investProductType: investmentProductTypeByAccountId[option.id] ?? null,
      }, t);
      if (text) map.set(option.id, text);
    }
    for (const [id, investProductType] of Object.entries(investmentProductTypeByAccountId)) {
      if (map.has(id) || !investProductType) continue;
      const text = accountTypeSearchText({ kind: null, investProductType }, t);
      if (text) map.set(id, text);
    }
    return map;
  }, [accountOptions, investmentProductTypeByAccountId, t]);
  const accountTypeFilterTextOf = useCallback(
    (accountId?: string | null) => accountId ? accountTypeFilterTextById.get(accountId) ?? "" : "",
    [accountTypeFilterTextById],
  );
  /**
   * 明细行的业务产品类型（唯一推导入口）。
   * 分类列、类型列、编辑窗分流、关联业务按钮都必须走这里，否则同一行会
   * 「显示成存款取出、双击却打开基金窗」——即用户看到的两种窗口。
   */
  const entryProductTypeOf = useCallback((entry: DetailEntry) => resolveEntryProductType({
    fundProductType: entry.fundProductType,
    businessLinkLabels: entry.businessLinkLabels,
    toAccountProductType: entry.toAccountId ? accountProductTypeById.get(entry.toAccountId) ?? null : null,
    accountProductType: entry.accountId ? accountProductTypeById.get(entry.accountId) ?? null : null,
  }), [accountProductTypeById]);
  // 账户单元格的显示来源是 `accountOptions`（全量账户），批量替换可选的账户
  // 另有一套（通常只允许收支记账账户），两者不能混用。
  const resolvedBatchReplaceAccountOptions = batchReplaceAccountOptions ?? accountOptions;
  const accountDisplayFallback = useCallback((accountId?: string | null, fallback?: string | null) => {
    const byId = accountId ? accountOptionById.get(accountId) : undefined;
    if (byId) {
      // 信用卡币种子户按父卡显示（与记账表单下拉同口径）。
      const parentDisplay = resolveCreditCardParentDisplay(accountId);
      if (parentDisplay?.option) {
        const parentLabel = formatAccountTableLabel(parentDisplay.option, "", readAccountDisplaySettings());
        return { label: parentLabel, title: formatAccountTableTitle(parentDisplay.option, parentLabel, readAccountDisplaySettings()) };
      }
      const label = formatAccountTableLabel(byId, "", readAccountDisplaySettings());
      return { label, title: formatAccountTableTitle(byId, label, readAccountDisplaySettings()) };
    }
    const raw = String(fallback ?? "").trim();
    if (!raw) return { label: "", title: "" };
    const encodedId = parseImportAccountId(raw);
    const directId = encodedId || (/^cm[a-z0-9]{8,}$/i.test(raw) ? raw : "");
    const byFallbackId = directId ? accountOptionById.get(directId) : undefined;
    if (byFallbackId) {
      const parentDisplay = resolveCreditCardParentDisplay(directId);
      if (parentDisplay?.option) {
        const parentLabel = formatAccountTableLabel(parentDisplay.option, "", readAccountDisplaySettings());
        return { label: parentLabel, title: formatAccountTableTitle(parentDisplay.option, parentLabel, readAccountDisplaySettings()) };
      }
      const label = formatAccountTableLabel(byFallbackId, "", readAccountDisplaySettings());
      return { label, title: formatAccountTableTitle(byFallbackId, label, readAccountDisplaySettings()) };
    }
    return { label: raw, title: raw };
  }, [accountOptionById, resolveCreditCardParentDisplay]);
  const accountColumnScopeIds = useMemo(
    () => new Set((reorderAccountIds?.length ? reorderAccountIds : (isAllCashDetailScope(accountId) ? [] : [accountId])).filter(Boolean)),
    [accountId, reorderAccountIds],
  );
  /** 信用卡账单视图的卡片集合；只在账单明细传，其它视图为 null 走原账户口径。 */
  const billFlowAccountIdSet = useMemo(
    () => (billFlowAccountIds && billFlowAccountIds.length > 0 ? new Set(billFlowAccountIds.filter(Boolean)) : null),
    [billFlowAccountIds],
  );
  // 当前明细账户的类别：贷款 / 往来款要走本金口径（与服务端 SQL 一致）。
  const selectedAccountKind = useMemo(() => accountOptionById.get(accountId)?.kind ?? null, [accountOptionById, accountId]);
  const flowAccountIdOf = useCallback((entry: { accountId?: string | null; toAccountId?: string | null }) => {
    if (isAllCashDetailScope(accountId) && accountColumnScopeIds.size > 0) {
      return cashLedgerFlowAccountId(entry, accountColumnScopeIds);
    }
    return accountId;
  }, [accountId, accountColumnScopeIds]);
  const accountColumnScopeIdList = useMemo(
    () => Array.from(accountColumnScopeIds),
    [accountColumnScopeIds],
  );
  /**
   * 全部交易记录里这一行以哪一侧作为「本行账户」：账户列显示它，金额按它的视角算，
   * 另一侧进「关联账户」列。
   *
   * 规则（2026-10-26 用户口径）：**只要一方是资金账户，资金账户就在前**。
   * - 转出方是往来款 / 贷款、转入方是借记卡（收回借款、放款到账）：账户列是借记卡，
   *   往来款退到「关联账户」——不能因为"钱是从往来款出去的"就把往来款摆在账户列。
   * - 两侧都是资金账户（普通转账、换汇）：付款方（金额为负的一侧）为账户列；
   *   换汇的正向行由转入方承担。
   * - 两侧都不是资金账户（基金 → 存款利息）：沿用原规则，以 `accountId` 为本行账户。
   */
  const primaryAccountTarget = useCallback((entry: DetailEntry) => {
    const accountIsCash = !!entry.accountId && accountColumnScopeIds.has(entry.accountId);
    const toIsCash = !!entry.toAccountId && accountColumnScopeIds.has(entry.toAccountId);
    if (toIsCash && !accountIsCash) {
      return { id: entry.toAccountId, name: entry.toAccountName };
    }
    if (entry.toAccountId && accountIsCash && toIsCash && toNumber(entry.amount) >= 0) {
      return { id: entry.toAccountId, name: entry.toAccountName };
    }
    return { id: entry.accountId, name: entry.accountName };
  }, [accountColumnScopeIds]);
  /**
   * 金额口径：按「本行账户」（`outflowAccountTarget`）的视角算流入 / 流出。
   *
   * 以前全部交易记录一律「有对手方就取负」，于是资金账户在转入方时会出现
   * 「账户是借记卡、金额却是流出」的矛盾；账户列、关联账户列、金额三处必须同口径。
   * 其它视图沿用账户视角金额（不变）。
   */
  const detailFlowAmountOf = useCallback((entry: DetailEntry) => {
    /**
     * 信用卡账单明细：与「账单统计」共用 `signedCreditBillAmountFromCardSide`。
     * 这里若另走 `effectiveAmountForAccount`，退款（卡是收款方、amount 为正）
     * 会在统计里进流出、在明细里进流入，两处合计差一笔（2026-11-16 报障：差 19.01）。
     */
    if (billFlowAccountIdSet) {
      const signed = signedCreditBillAmountFromCardSide(entry, billFlowAccountIdSet);
      if (signed != null) return signed;
    }
    if (isAllCashDetailScope(accountId)) {
      return effectiveAmountForAccount(entry, primaryAccountTarget(entry).id);
    }
    return effectiveAmountForAccount(entry, flowAccountIdOf(entry));
  }, [accountId, billFlowAccountIdSet, flowAccountIdOf, primaryAccountTarget]);
  /**
   * 明细「账户」列属于哪一侧。
   * - 全部交易记录：资金账户那一侧（见 `primaryAccountTarget`）。
   * - 单账户明细（含信用卡账单）：当前账户就是本行账户（转入行也要认作当前账户）。
   */
  const entryViewAccountTarget = useCallback((entry: DetailEntry) => {
    if (isAllCashDetailScope(accountId) && accountColumnScopeIds.size > 0) {
      return primaryAccountTarget(entry);
    }
    if (accountId && accountColumnScopeIds.has(accountId)) {
      if (entry.accountId === accountId) return { id: entry.accountId, name: entry.accountName };
      // 合并信用卡账单：同账单组的另一张卡（如当前看 5542、还款进 9726）也是
      // 「本行」。否则 own 落到付款方，关联账户列会取对侧被还的卡，和卡号列
      // 显示成同一张卡（2026-11-21 报障：还到 9726 的行关联账户显示「浦发·9726」）。
      if (
        entry.toAccountId &&
        (entry.toAccountId === accountId || billFlowAccountIdSet?.has(entry.toAccountId))
      ) {
        return { id: entry.toAccountId, name: entry.toAccountName };
      }
    }
    return { id: entry.accountId, name: entry.accountName };
  }, [accountColumnScopeIds, accountId, billFlowAccountIdSet, primaryAccountTarget]);
  /**
   * 「关联账户」= 账户列的另一侧：全部交易记录里通常是收入方 `toAccount`，
   * 换汇等反向行则是 `accountId`。旧逻辑按 scope 推断方向，而首页把全部资金
   * 账户都传进 scopeAccountIds，转账两侧都在 scope 内，会让同一账户显示两遍
   * （2026-10-23 报障）。
   */
  const relatedAccountTarget = useCallback((entry: DetailEntry) => {
    if (!entry.toAccountId && (entry.relatedAccountId || entry.relatedAccountName)) {
      return { id: entry.relatedAccountId ?? null, name: entry.relatedAccountName ?? null };
    }
    const own = entryViewAccountTarget(entry);
    if (entry.toAccountId && own.id !== entry.toAccountId) {
      return { id: entry.toAccountId, name: entry.toAccountName };
    }
    if (entry.accountId && own.id !== entry.accountId) {
      return { id: entry.accountId, name: entry.accountName };
    }
    return { id: null, name: null };
  }, [entryViewAccountTarget]);
  const accountColumnTarget = useCallback((entry: DetailEntry) => {
    if (accountColumnMode === "cardLast4") {
      if (entry.accountId && accountColumnScopeIds.has(entry.accountId)) {
        return { id: entry.accountId, name: entry.accountName };
      }
      if (entry.toAccountId && accountColumnScopeIds.has(entry.toAccountId)) {
        return { id: entry.toAccountId, name: entry.toAccountName };
      }
    }
    return entryViewAccountTarget(entry);
  }, [accountColumnMode, accountColumnScopeIds, entryViewAccountTarget]);
  const accountColumnDisplayFallback = useCallback((entry: DetailEntry) => {
    const target = accountColumnTarget(entry);
    if (accountColumnMode === "cardLast4") {
      const option = target.id ? accountOptionById.get(target.id) : undefined;
      const last4 = accountNumberTail(option?.numberMasked);
      if (last4) {
        const title = option?.title ?? option?.fullLabel ?? option?.label ?? last4;
        return { id: target.id, label: last4, title };
      }
      return {
        id: target.id,
        label: "-",
        title: option?.title ?? option?.fullLabel ?? option?.label ?? target.name ?? "",
      };
    }
    return { id: target.id, ...accountDisplayFallback(target.id, target.name) };
  }, [accountColumnMode, accountColumnTarget, accountDisplayFallback, accountOptionById]);
  const detailCategoryLabel = useCallback((entry: DetailEntry) => {
    const liabilityLabel = liabilityCategoryLabel(entry, accountOptionById, t);
    if (liabilityLabel) return liabilityLabel;
    const entryFundProductType = entryProductTypeOf(entry);
    if (entryFundProductType === "property" && entry.type === "investment") return systemCategoryLabel(entry.categoryName, t);
    if (entry.type === "investment") return investmentCategoryLabel(entry, entryFundProductType, t);
    if (isCreditCardRepaymentDisplayEntry(entry)) return t("transaction.category.creditCardRepayment");
    if (isLicensedInsuranceEntry(entry)) return getInsuranceDetailCategoryName(entry);
    // 钱包货基收益（2026-11-20 起 type=income）的 categoryName 仍不可信：老行的
    // 「基金收益」被 investment 触发器改写过、新行迁移也不是同一条分类记录。
    // 统一按 source 显示，和基金账户侧的收益行同名。
    if (String(entry.source ?? "") === TRANSACTION_SOURCE_MONEY_INCOME) return t("fund.subtype.moneyIncome");
    const categoryLabel = systemCategoryLabel(entry.categoryName, t);
    if (categoryLabel) return categoryLabel;
    if (entry.type === "income" && entry.source === "advance") {
      return t("systemCategory.reimbursement");
    }
    return "";
  }, [accountOptionById, entryProductTypeOf, t]);
  const [refreshedEntries, setRefreshedEntries] = useState<{ accountId: string; entries: DetailEntry[] } | null>(null);
  const [linkingIds, setLinkingIds] = useState<Set<string>>(new Set());
  const entries = refreshedEntries?.accountId === accountId ? refreshedEntries.entries : initialEntries;
  const { selectedIds, setSelection, clear: clearSelection } = useBasicDetailSelection();
  const selectedCount = selectedIds.size;
  const entriesById = useMemo(() => {
    const selected = new Map<string, DetailEntry>();
    if (!selectedIds.size) return selected;
    for (const entry of entries) {
      if (selectedIds.has(entry.id)) selected.set(entry.id, entry);
    }
    return selected;
  }, [entries, selectedIds]);
  const sortByDetailDate = useMemo(
    () => createDetailDateSorter<DetailEntry>(isAllCashDetailScope(accountId) ? undefined : accountId),
    [accountId],
  );
  /**
   * 每行界面上「账户」列显示的是 accountId 还是 toAccountId。
   * 批量改对向账户时随请求带过去，服务端按用户看到的账户侧保留本方、改另一侧
   * （全部交易等视图两侧都在 contextAccountIds 里，只看上下文会认错本方）。
   */
  const batchViewAccountSides = useMemo(() => {
    const sides: Record<string, BatchViewAccountSide> = {};
    for (const entry of entriesById.values()) {
      if (!entry.toAccountId || entry.toAccountId === entry.accountId) {
        sides[entry.id] = "account";
        continue;
      }
      const target = accountColumnTarget(entry);
      sides[entry.id] = target.id === entry.toAccountId ? "toAccount" : "account";
    }
    return sides;
  }, [accountColumnTarget, entriesById]);
  /** 每行界面金额列显示的带符号金额（展示账户视角），批量改金额按它定方向。 */
  const batchViewAmounts = useMemo(() => {
    const amounts: Record<string, number> = {};
    for (const entry of entriesById.values()) {
      amounts[entry.id] = detailFlowAmountOf(entry);
    }
    return amounts;
  }, [detailFlowAmountOf, entriesById]);
  const hideBalanceReconcile = isAllCashDetailScope(accountId);
  const visibleEntries = useMemo(() => {
    let rows = entries;
    if (showMoneyIncomeToggle && !showMoneyIncome) {
      // 「收益」开关关闭：兜底挡掉货基结转行。「全部」模式的数据来自整份明细缓存，
      // 那条加载路径不带服务端 filters，必须在这里再挡一次才不会漏出来。
      rows = rows.filter((entry) => entry.source !== TRANSACTION_SOURCE_MONEY_INCOME);
    }
    // 「全部记录」默认不列余额校准行：首屏 / 分页 / 整份缓存任何一条路径漏出来，
    // 都在这里兜底挡住；单账户明细仍照常显示。
    if (hideBalanceReconcile) {
      rows = rows.filter((entry) => entry.source !== BALANCE_RECONCILE_SOURCE);
    }
    return rows;
  }, [entries, hideBalanceReconcile, showMoneyIncome, showMoneyIncomeToggle]);
  /**
   * 合并还款折叠（第 2 档：账务仍逐笔，只在明细里合成一行展示）。
   *
   * 同一个 `transferGroupId` 的多笔转账（同一次还款用了多个资金账户）只留一行汇总：
   * 金额取合计、`readOnly`（没有对应 TxRecord，不能编辑 / 拖拽 / 勾选 / 对账），
   * `groupEntryCount` 是笔数；展开后才把每一条真实的转账记录按原顺序插回来。
   *
   * 只在「被还款账户」的明细里（信用卡账单明细）折叠。「全部收支记录」里每一行都是
   * 某个资金账户自己的流出腿，同组几笔的账户各不相同，折成一行会把
   * 「A→B 200 + C→B 200」显示成「A→B 400」——两边账户都记的是 A 出到 B，
   * 这笔钱实际从哪出就显示在哪一行，不折叠。
   *
   * 本地筛选（「全部」模式）下不折叠：表头漏斗按单行匹配，汇总行只带第一条腿的
   * 账户 / 备注，勾一个只命中其他腿的值时整组会凭空消失。分页模式的行已经是服务端
   * 按同一份筛选条件挑出来的，折叠不会漏行。
   */
  const headerFiltersActive = useMemo(() => {
    const source = initialTableFilters && Object.keys(initialTableFilters).length > 0
      ? initialTableFilters
      : initialFilters ?? {};
    return Object.values(source).some((values) => (Array.isArray(values) ? values.length > 0 : Boolean(values)));
  }, [initialFilters, initialTableFilters]);
  const [expandedRepayGroups, setExpandedRepayGroups] = useState<Set<string>>(() => new Set());
  const toggleRepayGroup = useCallback((groupId: string) => {
    setExpandedRepayGroups((current) => {
      const next = new Set(current);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  }, []);
  const repayGrouping = useMemo(() => {
    const legsByGroupId = new Map<string, DetailEntry[]>();
    for (const entry of visibleEntries) {
      const groupId = String(entry.transferGroupId ?? "").trim();
      if (!groupId) continue;
      const legs = legsByGroupId.get(groupId);
      if (legs) legs.push(entry);
      else legsByGroupId.set(groupId, [entry]);
    }
    const groupIdByEntryId = new Map<string, string>();
    for (const [groupId, legs] of legsByGroupId) {
      if (legs.length < 2) continue;
      for (const leg of legs) groupIdByEntryId.set(leg.id, groupId);
    }
    return { legsByGroupId, groupIdByEntryId };
  }, [visibleEntries]);
  const foldRepayGroups = !isAllCashDetailScope(accountId)
    && (remoteTableFilters || !headerFiltersActive);
  const { displayEntries, repayGroupLegsById } = useMemo(() => {
    const legsById = new Map<string, DetailEntry[]>();
    if (!foldRepayGroups || repayGrouping.legsByGroupId.size === 0) {
      return { displayEntries: visibleEntries, repayGroupLegsById: legsById };
    }
    const emitted = new Set<string>();
    const rows: DetailEntry[] = [];
    for (const entry of visibleEntries) {
      const groupId = String(entry.transferGroupId ?? "").trim();
      const legs = groupId ? repayGrouping.legsByGroupId.get(groupId) : undefined;
      if (!groupId || !legs || legs.length < 2) {
        rows.push(entry);
        continue;
      }
      if (emitted.has(groupId)) continue;
      emitted.add(groupId);
      const summaryId = `${REPAY_GROUP_ROW_PREFIX}${groupId}`;
      legsById.set(summaryId, legs);
      const totals = legs.every((leg) => leg.bookAmount != null)
        ? legs.reduce((sum, leg) => sum + toNumber(leg.bookAmount), 0)
        : entry.bookAmount;
      const displayTotals = legs.every((leg) => leg.displayAmount != null)
        ? legs.reduce((sum, leg) => sum + toNumber(leg.displayAmount), 0)
        : entry.displayAmount;
      const mergedTags = new Map<string, DetailEntry["entryTags"][number]>();
      for (const leg of legs) {
        for (const tag of leg.entryTags ?? []) if (!mergedTags.has(tag.tagId)) mergedTags.set(tag.tagId, tag);
      }
      rows.push({
        ...entry,
        id: summaryId,
        amount: legs.reduce((sum, leg) => sum + toNumber(leg.amount), 0),
        // 券包 / 往来款本金都要按整组累加：汇总行展开前也得按「到达账户含券包」
        // 与「往来款按本金」两个口径显示，不能只沿用第一条腿的值。
        principalAmount: legs.some((leg) => leg.principalAmount != null)
          ? legs.reduce((sum, leg) => sum + toNumber(leg.principalAmount), 0)
          : entry.principalAmount,
        voucherAmount: legs.some((leg) => toNumber(leg.voucherAmount) !== 0)
          ? legs.reduce((sum, leg) => sum + toNumber(leg.voucherAmount), 0)
          : entry.voucherAmount,
        bookAmount: totals,
        displayAmount: displayTotals,
        groupEntryCount: legs.length,
        repayGroupLegs: legs,
        readOnly: true,
        // 汇总行不是某一笔具体记录：余额、对账、附件 / 业务关联都只属于子行。
        runningBalance: null,
        reconciledAt: null,
        reconciledBalance: null,
        attachments: [],
        businessLinkCount: 0,
        businessLinkLabels: [],
        entryTags: Array.from(mergedTags.values()),
      });
      if (expandedRepayGroups.has(groupId)) {
        for (const leg of legs) rows.push({ ...leg, repayGroupLeg: true });
      }
    }
    return { displayEntries: rows, repayGroupLegsById: legsById };
  }, [expandedRepayGroups, foldRepayGroups, repayGrouping, visibleEntries]);
  /**
   * 定位 / 聚焦到某一条转账时，它所在的合并还款组自动展开，否则那一行在折叠态下
   * 根本不存在（先展开，表格的 scrollToRowKey 下一帧就能找到它）。
   */
  useEffect(() => {
    const targets = [focusEntryId, scrollToRowKey]
      .map((id) => (id ? repayGrouping.groupIdByEntryId.get(id) : undefined))
      .filter((groupId): groupId is string => Boolean(groupId));
    if (targets.length === 0) return;
    setExpandedRepayGroups((current) => {
      if (targets.every((groupId) => current.has(groupId))) return current;
      const next = new Set(current);
      for (const groupId of targets) next.add(groupId);
      return next;
    });
  }, [focusEntryId, repayGrouping, scrollToRowKey]);
  const linkDetailCashFlow = useCallback(async (entry: DetailEntry) => {
    const id = String(entry.id ?? "").trim();
    if (!id || linkingIds.has(id)) return;
    const businessTransactionId = String(entry.businessTransactionId ?? "").trim();
    // 与编辑窗共用同一套产品类型推导：只看 `fundProductType` 时，历史记录
    // （该列几乎全为 NULL）会在这里报「缺少业务类型」，而编辑窗却已经能打开。
    const businessType = toBusinessLinkType(entryProductTypeOf(entry))
      ?? (entry.insuranceProductId || entry.insuranceAction || isLicensedInsuranceEntry(entry) ? "insurance" : null);
    if (!businessType) {
      window.alert(t("detailView.alert.missingBusinessType"));
      return;
    }
    if (!businessTransactionId) {
      window.alert(t("detailView.alert.missingBusinessId"));
      return;
    }
    setLinkingIds((prev) => new Set(prev).add(id));
    try {
      const res = await fetch("/api/v1/business-transactions/link-cash-flow", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ businessType, businessTransactionId }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) throw new Error(data?.error ?? t("detailView.alert.linkFailed"));
      dispatchFinanceDataChanged({ reason: "detail-link-cash-flow", accountIds: data.accountIds, entryIds: [data.data?.cashEntryId, id].filter(Boolean) });
    } catch (error) {
      window.alert(error instanceof Error ? error.message : t("detailView.alert.linkFailed"));
    } finally {
      setLinkingIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  }, [entryProductTypeOf, linkingIds, t]);
  const navigateToAccountEntry = useCallback((targetAccountId: string | null | undefined, entry: DetailEntry) => {
    const target = String(targetAccountId ?? "").trim();
    if (!enableAccountNavigation || !target) return;
    const params = new URLSearchParams({
      accountId: target,
      view: "detail",
      pageSize: "40",
      focusEntryId: entry.id,
    });
    // 手写 URL 不会走 Next 的 basePath 重写：fnOS 网关下裸 "/?..." 落在网关
    // 根路径（那里没有 MMH 路由，飞牛回「这里暂时没有装入页面」）。
    window.location.assign(withBasePath(`/?${params.toString()}`));
  }, [enableAccountNavigation]);

  const renderNavigableAccountLabel = useCallback((
    entry: DetailEntry,
    targetAccountId: string | null | undefined,
    label: string | null | undefined,
    className: string,
  ) => {
    const text = label || "";
    if (!enableAccountNavigation || !targetAccountId) {
      return <span className={className}>{text || <span className="text-slate-300">-</span>}</span>;
    }
    return (
      <span
        data-row-double-click-ignore
        className={`${className} cursor-zoom-in decoration-dotted underline-offset-4 hover:underline`}
        onClick={(event) => event.stopPropagation()}
        onDoubleClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          navigateToAccountEntry(targetAccountId, entry);
        }}
      >
        {text || <span className="text-slate-300">-</span>}
      </span>
    );
  }, [enableAccountNavigation, navigateToAccountEntry]);

  useEffect(() => {
    const target = String(focusEntryId ?? "").trim();
    if (!target) return;
    const frame = window.requestAnimationFrame(() => {
      const row = document.querySelector<HTMLElement>(`[data-advanced-row-key="${cssEscape(target)}"]`);
      row?.scrollIntoView({ block: "center", inline: "nearest" });
      const url = new URL(window.location.href);
      if (url.searchParams.get("focusEntryId") === target) {
        url.searchParams.delete("focusEntryId");
        replaceCurrentRouteUrl(`${url.pathname}${url.search}${url.hash}`);
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [entries, focusEntryId]);

  const linkedInvestmentCandidateEntries = useMemo(
    () => entries
      .filter((entry) => entry.type === "investment" && entry.fundCode && entry.fundSubtype)
      .map((entry) => ({
        id: entry.id,
        date: (entry.date ?? "").slice(0, 10),
        createdAt: entry.createdAt ?? null,
        fundConfirmDate: entry.fundConfirmDate?.slice(0, 10) ?? null,
        fundArrivalDate: entry.fundArrivalDate?.slice(0, 10) ?? null,
        fundSourceEntryId: entry.fundSourceEntryId ?? null,
        fundCode: entry.fundCode ?? "",
        fundSubtype: entry.fundSubtype ?? "",
        fundUnits: entry.fundUnits != null ? toNumber(entry.fundUnits) : null,
        source: entry.source ?? null,
        accountId: entry.accountId,
        toAccountId: entry.toAccountId,
        amount: toNumber(entry.amount),
      })),
    [entries],
  );
  const buildEntryEditRequest = useCallback((e: DetailEntry): {
    edit?: Omit<EditPayload, "entryId">;
    customEditEvent?: { name: string; detail: Record<string, unknown> };
  } => {
    // 报表合成行没有 TxRecord，任何编辑窗打开后都保存不了，直接不给入口。
    if (e.readOnly) return {};
    const dateStr = (e.date ?? "").slice(0, 10);
    const amount = toNumber(e.amount);
    // 报表下钻把赎回本金抹成 0（本金不计收支），编辑窗必须用记账原值，
    // 否则取出本金 / 到账金额都是空的。
    const editAmount = amount === 0 && e.bookAmount != null ? toNumber(e.bookAmount) : amount;
    const linkedStockTransaction = e.stockTransaction ?? null;
    if (linkedStockTransaction || e.stockTransactionId) {
      if (!linkedStockTransaction) return {};
      return {
        customEditEvent: {
          name: "mmh:stock:edit",
          detail: {
            requestId: `edit-${linkedStockTransaction.id}-${Date.now()}`,
            transaction: {
              id: linkedStockTransaction.id,
              stockAccountId: linkedStockTransaction.stockAccountId,
              cashAccountId: linkedStockTransaction.cashAccountId ?? e.cashAccountId ?? e.accountId ?? null,
              securityId: linkedStockTransaction.securityId ?? null,
              market: linkedStockTransaction.market || "CN",
              stockCode: linkedStockTransaction.stockCode || "",
              stockName: linkedStockTransaction.stockName ?? null,
              action: linkedStockTransaction.action || "buy",
              source: linkedStockTransaction.source ?? null,
              tradeDate: linkedStockTransaction.tradeDate || dateStr,
              settleDate: linkedStockTransaction.settleDate ?? null,
              grossAmount: linkedStockTransaction.grossAmount ?? null,
              netAmount: linkedStockTransaction.netAmount ?? null,
              quantity: linkedStockTransaction.quantity ?? null,
              price: linkedStockTransaction.price ?? null,
              brokerTradeId: linkedStockTransaction.brokerTradeId ?? null,
              note: linkedStockTransaction.note ?? e.businessNote ?? e.note ?? null,
            },
          },
        },
      };
    }
    // 场内基金：资金腿的「编辑」必须回到场内基金窗口。投资窗不认 ETF/LOF
    // 的竞价成交口径（数量 × 价格、无申购确认日），强行打开会把它当开放式基金赎回。
    const linkedExchangeFundTransaction = e.exchangeFundTransaction ?? null;
    if (linkedExchangeFundTransaction || e.exchangeFundTransactionId) {
      if (!linkedExchangeFundTransaction) return {};
      return {
        customEditEvent: {
          name: "mmh:exchange-fund:edit",
          detail: {
            id: linkedExchangeFundTransaction.id,
            fundAccountId: linkedExchangeFundTransaction.fundAccountId,
            action: linkedExchangeFundTransaction.action || "buy",
            tradeDate: linkedExchangeFundTransaction.tradeDate || dateStr,
            settleDate: linkedExchangeFundTransaction.settleDate ?? null,
            fundCode: linkedExchangeFundTransaction.fundCode || "",
            fundName: linkedExchangeFundTransaction.fundName ?? null,
            variant: linkedExchangeFundTransaction.variant ?? null,
            securityId: linkedExchangeFundTransaction.securityId ?? null,
            cashAccountId: linkedExchangeFundTransaction.cashAccountId ?? e.cashAccountId ?? e.accountId ?? null,
            quantity: linkedExchangeFundTransaction.quantity ?? null,
            price: linkedExchangeFundTransaction.price ?? null,
            grossAmount: linkedExchangeFundTransaction.grossAmount ?? null,
            netAmount: linkedExchangeFundTransaction.netAmount ?? null,
            fee: linkedExchangeFundTransaction.fee ?? null,
            note: linkedExchangeFundTransaction.note ?? e.businessNote ?? e.note ?? null,
          },
        },
      };
    }
    // 钱包绑货基的每日收益结转是「收入」，不是基金赎回：走普通收支编辑窗。
    // 否则基金窗会把它当成赎回、还要求选一个轻量模型里根本不存在的货币基金账户
    // （2026-11-20 用户报障）。迁移前的老行还是 investment，也一并按收入编辑。
    if (String(e.source ?? "") === TRANSACTION_SOURCE_MONEY_INCOME) {
      const incomeEdit = buildBasicEntryEditPayload({ ...e, type: "income" }, flowAccountIdOf(e));
      return { edit: { ...incomeEdit, type: "income", reconciledReadOnly: isReconciledEntry(e) } };
    }
    const entryFundProductType = entryProductTypeOf(e);
    const isRedeemEditEntry =
      e.fundSubtype === "redeem" ||
      e.fundSubtype === "switch_out" ||
      e.fundSubtype === "dividend_cash" ||
      isRegularInvestRefundEntry(e) ||
      (e.type === "investment" &&
        !e.fundSubtype &&
        Boolean(e.toAccountId) &&
        entryFundProductType != null &&
        (e.accountId ? accountProductTypeById.get(e.accountId) ?? null : null) === entryFundProductType);
    // 逆回购回款腿：编辑落到原存单的借出腿（bondEditEntryId），否则回填取不到条款、
    // 保存也找不到存单。
    const repoEditEntryId = e.bondInstrumentKind === "repo" ? e.bondEditEntryId ?? null : null;
    // 回款行回填存单备注要用借出腿的用户备注，不能把「到期自动回款」写进存单。
    const repoEditNote = e.bondInstrumentKind === "repo" ? e.bondUserNote ?? null : null;
    const targetInvestmentEditEntryId = repoEditEntryId ?? (
      isRegularInvestRefundEntry(e) && e.fundSourceEntryId
        ? e.fundSourceEntryId
        : e.id
    );
    const investmentEditPayload =
      e.type !== "investment" || !allowInvestmentEdit
        ? undefined
        : {
            targetEntryId: targetInvestmentEditEntryId,
            transactionId: e.id,
            cashEntryId: e.cashEntryId ?? e.id,
            businessTransactionId: e.businessTransactionId ?? null,
            date: dateStr,
            confirmDate: e.fundConfirmDate?.slice(0, 10),
            type: e.type,
            amount: editAmount,
            // 回填基金侧自己的备注（用户备注或「资金来源 X」）；资金侧备注是「基金买入 代码 名称」，不能拿来当基金备注。
            note: repoEditNote ?? (entryFundProductType === "wealth" ? e.businessNote ?? "" : e.businessNote ?? e.note ?? ""),
            fundCode: e.fundCode ?? undefined,
            fundName: e.fundName ?? undefined,
            wealthProductId: e.wealthProductId ?? null,
            depositProductId: e.depositProductId ?? null,
            insuranceProductId: e.insuranceProductId ?? null,
            insuranceAction:
              e.insuranceAction === "premium" ||
              e.insuranceAction === "renewal" ||
              e.insuranceAction === "additional_premium" ||
              e.insuranceAction === "refund" ||
              e.insuranceAction === "dividend" ||
              e.insuranceAction === "maturity"
                ? e.insuranceAction
                : undefined,
            insuranceProductName: e.insuranceProductName ?? undefined,
            fundUnits: e.fundUnits != null ? toNumber(e.fundUnits) : undefined,
            fundNav: e.fundNav != null ? toNumber(e.fundNav) : undefined,
            depositAnnualRate: e.depositAnnualRate != null ? toNumber(e.depositAnnualRate) : undefined,
            depositInterest: e.depositInterest != null ? toNumber(e.depositInterest) : undefined,
            depositSourceEntryId: e.depositSourceEntryId ?? null,
            depositMaturityAction: e.depositMaturityAction ?? null,
            depositInterestPayoutFrequency: e.depositInterestPayoutFrequency ?? null,
            depositInterestCalcBasis: e.depositInterestCalcBasis ?? null,
            fundFee: e.fundFee != null ? toNumber(e.fundFee) : undefined,
            fundProductType: entryFundProductType ?? undefined,
            // 逆回购借出行的存单标识：编辑时分流到逆回购窗口并回填条款。
            bondInstrumentKind: e.bondInstrumentKind ?? null,
            // 存单 id：逆回购窗按它去 `/repo/overview` 取条款（年化/期限/手续费），
            // 缺了就只能拿到明细行上的金额与日期，保存时会把年化写成空。
            bondTransactionId: e.bondTransactionId ?? null,
            bondEditEntryId: repoEditEntryId,
            bondStockAccountId: e.bondStockAccountId ?? null,
            bondCashAccountId: e.bondCashAccountId ?? null,
            bondRedeemed: Boolean(e.bondRedeemed),
            bondTermDays: e.bondTermDays != null ? toNumber(e.bondTermDays) : null,
            bondMaturityDate: e.bondMaturityDate ?? null,
            // 债券存单本金：逆回购借出腿金额是「本金 + 手续费」，overview 未命中时
            // 逆回购窗按它回填本金，不能拿含手续费的现金金额当本金。
            bondPrincipalAmount: e.bondPrincipalAmount != null ? toNumber(e.bondPrincipalAmount) : null,
            // 债券子行所属存单：BondFormModal 据此预选存单，缺了会退回按产品名匹配，
            // 同名多张存单时可能回填到别的批次。
            sourceBondTransactionId: e.sourceBondTransactionId ?? null,
            metalTypeId: e.metalTypeId ?? null,
            metalTypeName: e.metalTypeName ?? null,
            metalUnitId: e.metalUnitId ?? null,
            metalUnitName: e.metalUnitName ?? null,
            metalQuantity: e.metalQuantity ?? null,
            metalUnitPrice: e.metalUnitPrice ?? null,
            metalFee: e.metalFee ?? null,
            fundSubtype: e.fundSubtype ?? (isRedeemEditEntry ? "redeem" : undefined),
            source: e.source,
            accountId: e.source === "insurance" ? (e.toAccountId ?? undefined) : (e.accountId ?? undefined),
            toAccountId: e.toAccountId ?? undefined,
            // 保险 TxRecord 口径固定为 accountId = 资金账户、toAccountId = 保险账户，
            // 不能按基金赎回方向（redeem 时 toAccountId 才是资金账户）去推。
            cashAccountId: (e.source === "insurance"
              ? e.accountId
              : (isRedeemEditEntry ? e.toAccountId : e.accountId)) ?? undefined,
            toAccountName: e.toAccountName ?? undefined,
            fundArrivalDate: e.fundArrivalDate?.slice(0, 10),
            fundSourceEntryId: e.fundSourceEntryId ?? null,
            fundArrivalAmount: e.fundArrivalAmount != null ? toNumber(e.fundArrivalAmount) : null,
            linkedCandidateEntries: linkedInvestmentCandidateEntries,
            tagIds: e.entryTags?.map((item) => item.tagId) ?? [],
            tags: e.entryTags?.map((item) => ({
              id: item.tagId,
              name: item.Tag?.name ?? "",
              color: item.Tag?.color ?? null,
            })) ?? [],
          } satisfies Omit<EditPayload, "entryId">;

    const balanceReconcileTarget = getBalanceReconcileTarget(e);
    const balanceReconcileEditEvent = balanceReconcileTarget == null || (e.source !== BALANCE_RECONCILE_SOURCE && e.source !== BALANCE_INITIALIZATION_SOURCE) ? undefined : {
      name: "mmh:balance-reconcile:edit",
      detail: {
        entryId: e.id,
        accountId: e.accountId,
        accountName: e.accountName,
        date: dateStr,
        amount: balanceReconcileTarget,
        source: e.source,
      },
    };
    // 带券包的往来款转账（source=liability_*、type=transfer，voucherAmount>0）是在
    // 转账弹窗里记的：主交易记实付、券包另成收入腿。编辑时必须回到同一个转账弹窗
    // 才能改券包 / 金额；借入借出窗口没有券包字段，会把这 5 块券吞掉（2026-11-21 用户报障）。
    // 无券包的普通往来转账仍走借入借出窗口，保持原行为。
    const isVoucherLiabilityTransfer = e.type === "transfer"
      && e.source?.startsWith("liability_")
      && toNumber(e.voucherAmount) > 0;
    const liabilityEditEvent = balanceReconcileEditEvent || isVoucherLiabilityTransfer
      ? null
      : buildLiabilityActivityEditEvent({ ...e, date: dateStr }, accountOptionById);

    // 已「对账」锁定的记录：编辑窗只读（可查看，不可改）；服务端另有硬守卫。
    const reconciledReadOnly = isReconciledEntry(e);
    if (balanceReconcileEditEvent || liabilityEditEvent) {
      const customEvent = balanceReconcileEditEvent ?? liabilityEditEvent!;
      return { customEditEvent: { ...customEvent, detail: { ...customEvent.detail, reconciledReadOnly } } };
    }
    const baseEdit = e.type === "investment" ? investmentEditPayload : buildBasicEntryEditPayload(e, flowAccountIdOf(e));
    return { edit: baseEdit ? { ...baseEdit, reconciledReadOnly } : undefined };
  }, [accountId, accountOptionById, allowInvestmentEdit, entryProductTypeOf, flowAccountIdOf, linkedInvestmentCandidateEntries]);
  /**
   * 合并还款汇总行的编辑载荷：汇总行没有自己的 TxRecord，编辑的是同一
   * `transferGroupId` 的一整组转账。各行实付 / 券包由子行还原（券包优先按
   * 「本金 − 实付」反推），合计即还款金额，弹窗按合并还款页签回填。
   */
  const buildRepayGroupEditPayload = useCallback((entry: {
    transferGroupId?: string | null;
    entryTags?: DetailEntry["entryTags"];
    repayGroupLegs?: RepayGroupLegEntry[];
  }): Omit<EditPayload, "entryId"> | undefined => {
    const legs = entry.repayGroupLegs ?? [];
    if (legs.length < 2) return undefined;
    const { rows, total } = buildRepayGroupEditRows(legs.map((leg) => ({
      fundingAccountId: leg.accountId,
      paidAmount: Math.abs(toNumber(leg.bookAmount ?? leg.amount)),
      principalAmount: leg.principalAmount == null ? null : toNumber(leg.principalAmount),
      voucherAmount: leg.voucherAmount,
    })));
    if (rows.length === 0) return undefined;
    return {
      type: "combined_repay",
      date: (legs[0]?.date ?? "").slice(0, 10),
      amount: total,
      note: legs[0]?.note ?? "",
      toAccountId: legs[0]?.toAccountId ?? undefined,
      toAccountName: legs[0]?.toAccountName ?? undefined,
      voucherAmount: rows.reduce((sum, row) => sum + row.voucher, 0),
      repayGroupId: String(entry.transferGroupId ?? ""),
      repayGroupRows: rows,
      tagIds: entry.entryTags?.map((tag) => tag.tagId) ?? [],
      // 组内任意一条已对账锁定：整组只读（服务端另有硬守卫）。
      reconciledReadOnly: legs.some((leg) => isReconciledEntry(leg)),
    };
  }, []);
  /**
   * 打开编辑窗。
   *
   * 明细列表返回的是瘦身行：产品 id、分期、金属、存款来源等只在编辑回填时用的
   * 字段已经不在列表响应里，所以点编辑要先按 id 取一次完整记录（单条约 2KB），
   * 再交给 `buildEntryEditRequest` 构造 payload。取失败时退回用行数据，基础编辑
   * 窗至少能打开。
   */
  const openEntryEditor = useCallback(async (entry: DetailEntry, reconciledReadOnly = false, removeTagId?: string) => {
    let source = entry;
    try {
      const response = await fetch(`/api/v1/transactions/detail?id=${encodeURIComponent(entry.id)}`);
      const payload = await response.json().catch(() => null);
      if (response.ok && payload?.ok && payload.data) {
        source = { ...entry, ...(payload.data as DetailEntry) };
      }
    } catch (error) {
      if ((error as { name?: string } | null)?.name !== "AbortError") {
        console.error("Load entry detail before edit failed:", error);
      }
    }
    // 资金账户里只看到合并还款的一条腿：按 transferGroupId 取回整组，编辑仍拉起
    // 合并还款窗（否则会退化成普通转账 / 借入借出窗口，只能改到这一条腿）。
    let repayGroupEdit: Omit<EditPayload, "entryId"> | undefined;
    const repayGroupId = String(source.transferGroupId ?? "").trim();
    if (source.type === "transfer" && repayGroupId) {
      try {
        const groupResponse = await fetch(`/api/v1/transactions/detail?repayGroup=${encodeURIComponent(repayGroupId)}`);
        const groupPayload = await groupResponse.json().catch(() => null);
        const legs: RepayGroupLegEntry[] = Array.isArray(groupPayload?.data?.legs) ? groupPayload.data.legs : [];
        if (legs.length >= 2) {
          const mergedTags = new Map<string, DetailEntry["entryTags"][number]>();
          for (const leg of legs) {
            for (const tag of leg.entryTags ?? []) if (!mergedTags.has(tag.tagId)) mergedTags.set(tag.tagId, tag);
          }
          repayGroupEdit = buildRepayGroupEditPayload({
            transferGroupId: repayGroupId,
            entryTags: Array.from(mergedTags.values()),
            repayGroupLegs: legs,
          });
        }
      } catch (error) {
        if ((error as { name?: string } | null)?.name !== "AbortError") {
          console.error("Load repay group before edit failed:", error);
        }
      }
    }
    const { edit, customEditEvent } = repayGroupEdit
      ? { edit: repayGroupEdit, customEditEvent: undefined }
      : buildEntryEditRequest(source);
    // 组内任意一条腿已对账 → 整组只读；调用方传进来的锁定状态也要并上。
    const readOnly = reconciledReadOnly || Boolean(edit?.reconciledReadOnly);
    let nextEdit = edit ? { ...edit, reconciledReadOnly: readOnly } : edit;
    // 点明细标签上的 X：打开编辑窗时先把这个标签从回填值里去掉，
    // 用户点保存即由既有的 replaceEntryTags 全量替换链路落库。
    if (nextEdit && removeTagId) {
      nextEdit = {
        ...nextEdit,
        tagIds: (nextEdit.tagIds ?? []).filter((id) => id !== removeTagId),
        tags: (nextEdit.tags ?? []).filter((tag) => (tag.id ?? tag.tagId) !== removeTagId),
      };
    }
    const nextCustomEditEvent = customEditEvent
      ? { ...customEditEvent, detail: { ...customEditEvent.detail, reconciledReadOnly: readOnly } }
      : undefined;
    if (!nextEdit && !nextCustomEditEvent) return;
    dispatchEntryEdit({ entryId: source.id, edit: nextEdit, customEditEvent: nextCustomEditEvent });
  }, [buildEntryEditRequest, buildRepayGroupEditPayload]);
  const colorScheme =
    typeof document === "undefined"
      ? "red_up_green_down"
      : getColorSchemeFromCookie(document.cookie ?? null);
  const inflowCls = pnlColor(1, colorScheme);
  const outflowCls = pnlColor(-1, colorScheme);
  // 「对账」锁定余额时用的明细视图账户：单账户明细视图就是 accountId。
  const reconcileAccountId = reconcileContextAccountId === undefined ? accountId : reconcileContextAccountId;
  // 复选中的记录全部已对账锁定时，工具栏的对账标识切换为批量解锁。
  const allSelectedReconciled = useMemo(
    () => selectedIds.size > 0 && Array.from(selectedIds).every((id) => Boolean(entriesById.get(id)?.reconciledAt)),
    [entriesById, selectedIds],
  );
  const selectedFlowSummary = useMemo(() => {
    const inflowByCurrency = new Map<string, number>();
    const outflowByCurrency = new Map<string, number>();
    for (const id of selectedIds) {
      const entry = entriesById.get(id);
      if (!entry) continue;
      const amount = detailFlowAmountOf(entry);
      const currency = entryCurrency(entry);
      if (!inflowByCurrency.has(currency)) inflowByCurrency.set(currency, 0);
      if (!outflowByCurrency.has(currency)) outflowByCurrency.set(currency, 0);
      if (amount > 0) {
        inflowByCurrency.set(currency, (inflowByCurrency.get(currency) ?? 0) + amount);
      } else if (amount < 0) {
        outflowByCurrency.set(currency, (outflowByCurrency.get(currency) ?? 0) - amount);
      }
    }
    return {
      inflow: formatSelectedAmountsByCurrency(inflowByCurrency),
      outflow: formatSelectedAmountsByCurrency(outflowByCurrency),
    };
  }, [detailFlowAmountOf, entriesById, selectedIds]);
  const selectedCategoryTypes = useMemo(() => {
    const types = new Set<string>();
    for (const id of selectedIds) {
      const entry = entriesById.get(id);
      if (!entry) continue;
      const categoryType = batchCategoryTypeForEntry(entry);
      if (categoryType) types.add(categoryType);
    }
    return Array.from(types);
  }, [entriesById, selectedIds]);
  usePruneBasicDetailSelection(entriesById);
  const detailRefreshSeqRef = useRef(0);
  const lastResetKeyRef = useRef<string | undefined>(resetKey);
  const entriesRef = useRef(entries);
  const reorderPersistChainRef = useRef(Promise.resolve());
  const reorderGenRef = useRef(0);
  useEffect(() => {
    entriesRef.current = entries;
  }, [entries]);

  const persistEntryReorder = useCallback(async (payload: { entryId: string; targetEntryId: string; targetPosition: AdvancedDataTableDropPosition }) => {
    const res = await fetch("/api/v1/transactions/reorder", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId, accountIds: reorderAccountIds, ...payload }),
    });
    const data = (await res.json().catch(() => null)) as ReorderResponse | null;
    if (!data?.ok) {
      throw new Error(data?.error ?? t("detailView.alert.reorderFailed"));
    }
    return data;
  }, [accountId, reorderAccountIds, t]);

  const canDropDetailEntry = useCallback((source: DetailEntry, target: DetailEntry, position?: AdvancedDataTableDropPosition) => {
    void position;
    return (
    canManuallyReorderDetailEntry(source) &&
    canManuallyReorderDetailEntry(target) &&
    detailEntryDayKey(source, flowAccountIdOf(source)) === detailEntryDayKey(target, flowAccountIdOf(target))
    );
  }, [accountId, flowAccountIdOf]);

  const rowDropTargetAtEnd = useCallback((source: DetailEntry, sourceIndex: number, orderedRows: DetailEntry[]) => {
    const sourceDayKey = detailEntryDayKey(source, flowAccountIdOf(source));
    let targetIndex = -1;
    for (let index = 0; index < orderedRows.length; index += 1) {
      const candidate = orderedRows[index];
      if (detailEntryDayKey(candidate, flowAccountIdOf(candidate)) !== sourceDayKey) continue;
      if (!canDropDetailEntry(source, candidate, "after")) continue;
      targetIndex = index;
    }
    if (targetIndex < 0 || targetIndex === sourceIndex) return null;
    return { row: orderedRows[targetIndex], index: targetIndex };
  }, [accountId, canDropDetailEntry, flowAccountIdOf]);

  const reorderEntryByDrag = useCallback((source: DetailEntry, target: DetailEntry, position: AdvancedDataTableDropPosition) => {
    if (source.id === target.id) return;
    if (!canManuallyReorderDetailEntry(source) || !canManuallyReorderDetailEntry(target)) return;
    if (detailEntryDayKey(source, flowAccountIdOf(source)) !== detailEntryDayKey(target, flowAccountIdOf(target))) {
      window.alert(t("detailView.alert.reorderSameDayOnly"));
      return;
    }
    if (!canDropDetailEntry(source, target, position)) return;
    const previousEntries = entriesRef.current;
    const nextEntries = reorderEntriesToTarget(previousEntries, source.id, target.id, position);
    if (nextEntries === previousEntries) return;
    const dayKey = detailEntryDayKey(source, flowAccountIdOf(source));
    const seed = startOfDayRunningBalanceSeed(previousEntries, accountId, dayKey);
    const nextWithBalances = showRunningBalance
      ? rebaseRunningBalancesAfterSameDayReorder(nextEntries, accountId, dayKey, seed)
      : nextEntries;
    // 排序开着时同日顺序由 dayOrder 决定，必须把编号一起改掉（与数组顺序改动同一帧提交）。
    const nextWithOrders = applyLocalSameDayOrders(nextWithBalances, dayKey, flowAccountIdOf);
    const gen = ++reorderGenRef.current;
    detailRefreshSeqRef.current += 1;
    entriesRef.current = nextWithOrders;
    setRefreshedEntries({ accountId, entries: nextWithOrders });
    reorderPersistChainRef.current = reorderPersistChainRef.current
      .catch(() => undefined)
      .then(async () => {
        // 每个拖拽都要落库：服务端按「当天整组重排」计算，跳过中间的拖拽会让
        // 前一次的相对位置整个丢失（A 拖完立刻拖 B，只发 B 的话 A 就白拖了）。
        // 代次只用来决定「谁有资格把响应写回界面」。
        const data = await persistEntryReorder({ entryId: source.id, targetEntryId: target.id, targetPosition: position });
        if (gen !== reorderGenRef.current) return;
        if (!data.orderedEntryIds?.length && !data.runningBalances) return;
        const currentEntries = entriesRef.current;
        const orderedEntries = applyServerEntryOrder(currentEntries, data.orderedEntryIds ?? []);
        const confirmed = showRunningBalance
          ? (data.runningBalances
            ? applyServerRunningBalances(orderedEntries, data.runningBalances)
            : rebaseRunningBalancesAfterSameDayReorder(orderedEntries, accountId, dayKey, seed))
          : orderedEntries;
        if (gen !== reorderGenRef.current) return;
        // 服务端返回的落位可能与本地乐观结果不同，编号要跟着最终数组再对一次。
        const confirmedWithOrders = applyLocalSameDayOrders(confirmed, dayKey, flowAccountIdOf);
        entriesRef.current = confirmedWithOrders;
        setRefreshedEntries({ accountId, entries: confirmedWithOrders });
      })
      .catch((error) => {
        // 已被更晚的拖拽取代就别回滚：那会把更新的乐观结果一起抹掉。
        if (gen !== reorderGenRef.current) return;
        entriesRef.current = previousEntries;
        setRefreshedEntries({ accountId, entries: previousEntries });
        window.alert(error instanceof Error ? error.message : t("detailView.alert.reorderFailed"));
      });
  }, [accountId, canDropDetailEntry, flowAccountIdOf, persistEntryReorder, showRunningBalance, t]);

  useEffect(() => {
    setRefreshedEntries((current) => (current?.accountId === accountId ? current : null));
  }, [accountId]);
  // refreshedEntries is a local snapshot from an event-triggered refetch. Once set,
  // it masks initialEntries until the account or resetKey changes. When the parent
  // (BasicDetailPanel) changes page or locates a date, it passes new data through
  // initialEntries. A changed pageEntries reference means the parent data changed,
  // so the snapshot must yield; otherwise it permanently masks the new page.
  const lastInitialEntriesRef = useRef(initialEntries);
  useEffect(() => {
    if (lastInitialEntriesRef.current === initialEntries) return;
    lastInitialEntriesRef.current = initialEntries;
    // Invalidate an in-flight event refetch; otherwise a late first-page
    // finance:changed response can overwrite the parent's newly loaded page.
    detailRefreshSeqRef.current += 1;
    setRefreshedEntries(null);
  }, [initialEntries]);

  useEffect(() => {
    if (resetKey == null) return;
    if (lastResetKeyRef.current === resetKey) return;
    lastResetKeyRef.current = resetKey;
    setRefreshedEntries(null);
    setSelection(new Set());
  }, [resetKey, setSelection]);

  // Listen for financial data changes → re-fetch from detail API
  useEffect(() => {
    if (!refreshOnGlobalEvent) return;
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<FinanceDataChangedDetail>).detail ?? {};
      // 父层已接管：明细刷新统一由 BasicDetailPanel 做（按影响域作废缓存 +
      // 按当前页 / 整份重取一次），这里再发一次 no-store 请求只会取两遍同一页。
      // 唯一要自己补的是选中态：被删的行得从勾选集合里清掉。
      if (parentOwnsRefresh) {
        if ((detail.deletedEntryIds?.length ?? 0) > 0) setSelection(new Set());
        return;
      }
      // 独立使用时才自己兜底：行情 / 净值 / 开机巡检不改明细行，不必重取。
      if (!financeChangeTouchesEntries(detail)) return;
      const eventAccountIds = detail.accountIds ?? [];
      if (
        eventAccountIds.length > 0
        && !eventAccountIds.includes(accountId)
        && !eventAccountIds.some((id) => accountColumnScopeIds.has(id))
      ) return;
      // 对账锁：只改 reconciledAt（及清遗留 reconciledBalance），事件里带着落库值，
      // 就地补到本页行上即可，不必为一个锁标记重取整页（甚至整份）。
      const reconciledRecords = detail.reconciledRecords ?? [];
      if (detail.reason === "entry-reconcile" && reconciledRecords.length > 0) {
        setRefreshedEntries((current) => {
          const base = current?.accountId === accountId ? current.entries : entries;
          const patched = applyReconcileRecords(base, reconciledRecords);
          if (patched === base && current) return current;
          return { accountId, entries: patched };
        });
        return;
      }
      const deletedEntryIds = detail.deletedEntryIds ?? [];
      if (deletedEntryIds.length > 0) {
        const deletedSet = new Set(deletedEntryIds);
        detailRefreshSeqRef.current += 1;
        setRefreshedEntries((current) => {
          const currentEntries = current?.accountId === accountId ? current.entries : entries;
          const result = removeEntriesAndUpdateRunningBalances(
            currentEntries,
            deletedSet,
            accountId,
            selectedAccountKind,
            todayDateBusinessYmd(getTimeZonePreference()),
          );
          return { accountId, entries: result.entries };
        });
        setSelection(new Set());
        return;
      }
      const url = new URL(window.location.href);
      const storedPagination = readStoredDetailPreference(accountId);
      const detailPage = normalizeDetailPage(
        url.searchParams.get("detailPage") ?? storedPagination?.detailPage ?? 1,
      );
      const pageSize = normalizeDetailPageSize(
        url.searchParams.get("pageSize") ?? storedPagination?.pageSize ?? 20,
      );
      const seq = ++detailRefreshSeqRef.current;
      // 「全部」由父层（BasicDetailPanel + detail-all-store）持有整份数据，
      // 这里只负责分页视图的整页重取（父层在 detailAll 时不会打开本开关）。
      const params = new URLSearchParams({
        accountId,
        page: String(detailPage),
        pageSize: String(pageSize),
      });
      // 自动重取也要落在同一个时间范围里，否则一次入账事件就把范围外的行换回来。
      if (detailQueryRange) params.set("range", detailQueryRange);
      fetch(`/api/v1/transactions/detail?${params.toString()}`, { cache: "no-store" })
        .then((r) => r.json())
        .then((data) => {
          if (seq !== detailRefreshSeqRef.current) return;
          if (data?.ok && Array.isArray(data?.data?.entries)) {
            setRefreshedEntries({ accountId, entries: data.data.entries });
            setSelection(new Set());
          }
        })
        .catch(() => {});
    };
    window.addEventListener(FINANCE_DATA_CHANGED_EVENT, handler);
    return () => window.removeEventListener(FINANCE_DATA_CHANGED_EVENT, handler);
  }, [accountColumnScopeIds, accountId, detailQueryRange, entries, parentOwnsRefresh, refreshOnGlobalEvent, selectedAccountKind, setSelection, t]);

  const columns = useMemo<AdvancedDataTableColumn<DetailEntry>[]>(() => [
    {
      key: "date",
      label: t("detail.column.date"),
      // 与「入账日期」列同宽：两列显示的都是同格式日期（YYYY-MM-DD），
      // 原来 96/78 在列多时会被压缩到 minWidth 触发换行，132/110 与 postedAt 对齐。
      width: 132,
      minWidth: 110,
      filterKind: "dateRange",
      filterText: (e) => localDateKey(getDetailEntryDisplayDate(e, flowAccountIdOf(e))),
      sortValue: (e) => getDetailEntryDisplayDate(e, flowAccountIdOf(e)).getTime(),
      // 双重排序时日期只取「YYYY-MM-DD」：让同一天内的先后交给次级列决定
      // （例如「日期 + 金额」就是每天内按金额排），刻意打乱单列排序时的日内规范顺序。
      sortValueCoarse: (e) => localDateKey(getDetailEntryDisplayDate(e, flowAccountIdOf(e))),
      // The date column shows this side's transaction date. For expense /
      // income rows that is the raw `date` (the posting date has its own
      // column — do not display it here). An investment redemption's cash leg
      // is different: on the cash side the money only moves on the arrival
      // date, so the arrival date *is* the transaction date there, while the
      // investment side keeps the trade date. See getDetailEntryTradeDate.
      render: (e) => <span className="tabular-nums text-slate-600">{formatDateDisplay(getDetailEntryTradeDate(e, flowAccountIdOf(e)), dateDisplayFormat)}</span>,
    },
    ...(showAccountColumn ? [{
      key: "account",
      label: resolvedAccountColumnLabel,
      width: accountColumnMode === "cardLast4" ? 82 : 190,
      minWidth: accountColumnMode === "cardLast4" ? 64 : 110,
      hideable: true,
      defaultHidden: accountColumnDefaultHidden,
      filterText: (e: DetailEntry) => accountColumnDisplayFallback(e).label,
      filterTitle: (e: DetailEntry) => accountColumnDisplayFallback(e).title,
      truncate: true,
      cellTitle: (e: DetailEntry) => {
        const option = accountColumnDisplayFallback(e);
        return enableAccountNavigation && option.id
          ? t("detailView.navigateAccountTitle", { name: option.title || option.label })
          : option.title || undefined;
      },
      filterSearchText: (e: DetailEntry) => {
        const option = accountColumnDisplayFallback(e);
        return [
          option.label,
          option.title,
          e.accountName,
          e.toAccountName,
          accountTypeFilterTextOf(option.id),
        ].filter(Boolean).join(" ");
      },
      render: (e: DetailEntry) => {
        const option = accountColumnDisplayFallback(e);
        const text = option.label;
        return renderNavigableAccountLabel(e, option.id, text, "block truncate text-slate-600");
      },
    } satisfies AdvancedDataTableColumn<DetailEntry>] : []),
    {
      key: "postedAt",
      label: t("detail.column.postedAt"),
      width: 132,
      minWidth: 110,
      hideable: true,
      filterKind: "dateRange",
      filterText: (e) => (e.postedAt ?? "").slice(0, 10),
      sortValue: (e) => (e.postedAt ?? "").slice(0, 10),
      render: (e) => (
        <span className="tabular-nums text-slate-500">
          {e.postedAt ? formatDateDisplay(e.postedAt, dateDisplayFormat) : ""}
        </span>
      ),
    },
    {
      key: "inflow",
      label: t("detail.column.inflow"),
      width: 96,
      minWidth: 76,
      align: "right",
      filterKind: "numberRange",
      filterText: (e) => {
        const amount = detailFlowAmountOf(e);
        return amount > 0 ? String(amount) : "";
      },
      filterNumber: (e) => {
        const amount = detailFlowAmountOf(e);
        return amount > 0 ? amount : null;
      },
      // 公式引用口径：另一侧按 0 参与计算，`{流入}+{流出}` 才能在混合方向的批次里逐行求值。
      referenceNumber: (e) => {
        const amount = detailFlowAmountOf(e);
        return amount > 0 ? amount : 0;
      },
      sortValue: (e) => {
        const amount = detailFlowAmountOf(e);
        return amount > 0 ? amount : null;
      },
      render: (e) => {
        const effectiveAmount = detailFlowAmountOf(e);
        const inflow = effectiveAmount > 0 ? effectiveAmount : null;
        return (
          <span className={`whitespace-nowrap tabular-nums ${inflow !== null ? inflowCls : "text-slate-700"}`}>
            {inflow !== null ? (
              <>
                {formatEntryCurrencyMoney(entryDisplayAbsAmount(e, inflow), e)}
                {entryOriginalAmountBadge(e)}
              </>
            ) : ""}
          </span>
        );
      },
    },
    {
      key: "outflow",
      label: t("detail.column.outflow"),
      width: 96,
      minWidth: 76,
      align: "right",
      filterKind: "numberRange",
      filterText: (e) => {
        const amount = detailFlowAmountOf(e);
        return amount < 0 ? String(-amount) : "";
      },
      filterNumber: (e) => {
        const amount = detailFlowAmountOf(e);
        return amount < 0 ? -amount : null;
      },
      // 公式引用口径：另一侧按 0 参与计算，`{流入}+{流出}` 才能在混合方向的批次里逐行求值。
      referenceNumber: (e) => {
        const amount = detailFlowAmountOf(e);
        return amount < 0 ? -amount : 0;
      },
      sortValue: (e) => {
        const amount = detailFlowAmountOf(e);
        return amount < 0 ? -amount : null;
      },
      render: (e) => {
        const effectiveAmount = detailFlowAmountOf(e);
        const outflow = effectiveAmount < 0 ? -effectiveAmount : null;
        return (
          <span className={`whitespace-nowrap tabular-nums ${outflow !== null ? outflowCls : "text-slate-700"}`}>
            {outflow !== null ? (
              <>
                {formatEntryCurrencyMoney(entryDisplayAbsAmount(e, outflow), e)}
                {entryOriginalAmountBadge(e)}
              </>
            ) : ""}
          </span>
        );
      },
    },
    {
      key: "currency",
      label: t("detail.column.currency"),
      width: 68,
      minWidth: 54,
      hideable: true,
      filterText: (e) => entryCurrency(e),
      render: (e) => <span className="block truncate text-center font-medium tabular-nums text-slate-500">{entryCurrency(e)}</span>,
    },
    {
      key: "type",
      label: t("detailView.column.type"),
      width: 96,
      minWidth: 74,
      filterText: (e) => {
        const entryFundProductType = entryProductTypeOf(e);
        const displaySource = entryFundProductType === "deposit" ? "deposit" : e.source;
        if (isLiabilityActivityEntry(e, accountOptionById)) return t("transaction.type.transfer");
        if (entryFundProductType === "property" && e.type === "investment") {
          const ordinaryType = propertyIncomeExpenseType(e);
          if (ordinaryType) return formatType(ordinaryType, t);
        }
        if (e.type === "investment") {
          if (entryFundProductType === "deposit") return depositActivityLabel(e.fundSubtype, t);
          return t("transaction.type.investment");
        }
        const balanceTarget = getBalanceReconcileTarget(e);
        return activityLabel(e.type, e.fundSubtype, displaySource, t, balanceTarget);
      },
      render: (e) => {
        const isLiabilityActivity = isLiabilityActivityEntry(e, accountOptionById);
        const entryFundProductType = entryProductTypeOf(e);
        const displaySource = entryFundProductType === "deposit" ? "deposit" : e.source;
        const balanceTarget = getBalanceReconcileTarget(e);
        const ordinaryPropertyType = entryFundProductType === "property" && e.type === "investment" ? propertyIncomeExpenseType(e) : null;
        const actLabel = isLiabilityActivity
          ? t("transaction.type.transfer")
          : ordinaryPropertyType
            ? formatType(ordinaryPropertyType, t)
            : e.type === "investment"
              ? entryFundProductType === "deposit"
                ? depositActivityLabel(e.fundSubtype, t)
                : t("transaction.type.investment")
              : activityLabel(e.type, e.fundSubtype, displaySource, t, balanceTarget);
        return (
          <>
            {balanceTarget != null && e.source === BALANCE_INITIALIZATION_SOURCE ? (
              <span className="rounded bg-slate-100 px-1 py-0.5 text-[10px] font-medium text-slate-600">
                {t("detailView.initialBalance")}
              </span>
            ) : e.source === BALANCE_RECONCILE_SOURCE ? (
              <span className="rounded bg-amber-50 px-1 py-0.5 text-[10px] font-medium text-amber-700">
                {t("detailView.balanceReconcile")}
              </span>
            ) : (
              <span className="text-slate-700">{actLabel}</span>
            )}
          </>
        );
      },
    },
    {
      key: "category",
      label: t("detail.column.category"),
      width: 140,
      minWidth: 90,
      filterText: (e) => detailCategoryLabel(e),
      truncate: true,
      cellTitle: (e) => detailCategoryLabel(e),
      render: (e) => {
        const text = detailCategoryLabel(e);
        // 合并还款汇总行：折叠箭头 + 笔数徽标。点箭头只切展示，不打开编辑窗
        // （这一行没有对应的 TxRecord，编辑 / 拖拽 / 勾选都不认它）。
        if (isRepayGroupSummaryEntry(e)) {
          const groupId = String(e.transferGroupId ?? "");
          const expanded = expandedRepayGroups.has(groupId);
          return (
            <span className="flex min-w-0 items-center gap-1">
              <RepayGroupToggleButton
                expanded={expanded}
                label={expanded ? t("detailView.collapseRepayGroup") : t("detailView.expandRepayGroup")}
                onClick={() => toggleRepayGroup(groupId)}
              />
              <span className="truncate text-slate-500">{text || <span className="text-slate-300">-</span>}</span>
              <span className="shrink-0 rounded bg-slate-100 px-1 text-[10px] font-medium text-slate-500">
                {t("detailView.repayGroupLegs", { count: e.groupEntryCount ?? 0 })}
              </span>
            </span>
          );
        }
        return (
          <span className="block truncate text-slate-500">
            {e.repayGroupLeg ? <span className="mr-1 text-slate-300">↳</span> : null}
            {text || <span className="text-slate-300">-</span>}
          </span>
        );
      },
    },
    {
      key: "counterpartyInstitution",
      label: t("detail.column.counterparty"),
      width: 140,
      minWidth: 96,
      hideable: true,
      defaultHidden: true,
      filterText: (e) => e.counterpartyInstitutionName ?? "",
      truncate: true,
      cellTitle: (e) => e.counterpartyInstitutionName ?? "",
      render: (e) => <span className="block truncate text-slate-500">{e.counterpartyInstitutionName || <span className="text-slate-300">-</span>}</span>,
    },
    {
      key: "related",
      label: t("detail.column.relatedAccount"),
      width: 190,
      minWidth: 100,
      hideable: true,
      defaultHidden: relatedAccountDefaultHidden,
      filterText: (e) => {
        const related = relatedAccountTarget(e);
        return accountDisplayFallback(related.id, related.name).label;
      },
      filterTitle: (e) => {
        const related = relatedAccountTarget(e);
        return accountDisplayFallback(related.id, related.name).title;
      },
      truncate: true,
      cellTitle: (e) => {
        const related = relatedAccountTarget(e);
        const display = accountDisplayFallback(related.id, related.name);
        return enableAccountNavigation && related.id
          ? t("detailView.navigateAccountTitle", { name: display.title || display.label })
          : display.title || undefined;
      },
      filterSearchText: (e) => {
        const related = relatedAccountTarget(e);
        const selected = accountDisplayFallback(related.id, related.name);
        return [
          selected.label,
          selected.title,
          related.name,
          accountTypeFilterTextOf(related.id),
        ].filter(Boolean).join(" ");
      },
      /**
       * 本地筛选（「全部」模式）与服务端 `related` 谓词同口径：**只看关联账户那一侧**。
       *
       * 以前这里连「本行账户」一起算（对齐的是旧服务端 `accountId OR toAccountId`）：
       * 勾某个账户时，本行账户就是它的行也被算进来（2026-11-29 用户报障）。
       * 服务端已改成取「本行账户的另一侧」，这里必须同步，否则切「全部」行数会翻倍。
       */
      filterMatch: (e, values) => {
        const related = relatedAccountTarget(e);
        const label = accountDisplayFallback(related.id, related.name).label;
        // 漏斗把空值显示成 "-"（activeFilterMeta 的约定），这里同口径比较。
        return values.includes(label || "-");
      },
      render: (e) => {
        const related = relatedAccountTarget(e);
        const display = accountDisplayFallback(related.id, related.name);
        return renderNavigableAccountLabel(e, related.id, display.label, "block truncate text-slate-500");
      },
    },
    ...(showRunningBalance ? [{
      key: "balance",
      label: t("detail.column.balance"),
      width: 110,
      minWidth: 82,
      align: "right" as const,
      hideable: true,
      defaultHidden: runningBalanceDefaultHidden,
      render: (e: DetailEntry) => <span className="whitespace-nowrap tabular-nums text-slate-700">{e.runningBalance != null ? formatEntryCurrencyMoney(toNumber(e.runningBalance), e) : ""}</span>,
    } satisfies AdvancedDataTableColumn<DetailEntry>] : []),
    {
      key: "profit",
      label: t("reports.stock.realizedProfit"),
      width: 110,
      minWidth: 82,
      align: "right" as const,
      hideable: true,
      defaultHidden: false,
      filterNumber: (e) => e.realizedProfit ?? null,
      referenceNumber: (e) => e.realizedProfit ?? 0,
      sortValue: (e) => e.realizedProfit ?? null,
      render: (e: DetailEntry) => {
        // 报表下钻用折算后的本位币收益，与左侧合计同口径。
        const profit = e.displayRealizedProfit ?? e.realizedProfit;
        return <span className={`whitespace-nowrap tabular-nums ${profit == null ? "text-slate-300" : pnlColor(profit, colorScheme)}`}>{profit == null ? "" : formatEntryCurrencyMoney(profit, e)}</span>;
      },
    } satisfies AdvancedDataTableColumn<DetailEntry>,
    {
      key: "tags",
      label: t("detail.column.tags"),
      width: 150,
      minWidth: 90,
      hideable: true,
      filterText: (e) => e.entryTags?.map((et) => et.Tag?.name ?? "").join(" ") ?? "",
      filterValues: (e) => {
        const names = (e.entryTags ?? []).map((et) => et.Tag?.name ?? "").filter(Boolean);
        return names.length > 0 ? names : ["-"];
      },
      render: (e) => e.entryTags && e.entryTags.length > 0 ? (
        <span className="inline-flex flex-wrap gap-0.5">
          {(() => {
            const editable = buildEntryEditRequest(e).edit;
            const canRemoveTag = Boolean(editable && !editable.reconciledReadOnly);
            return e.entryTags.map((et) => {
              const c = et.Tag?.color || "#3B82F6";
              return (
                <span
                  key={et.tagId}
                  className="inline-flex max-w-full items-center gap-0.5 rounded-full border px-1 py-0.5 text-[10px] leading-none"
                  style={{ backgroundColor: c + "18", color: c, borderColor: c + "60" }}
                >
                  <span className="truncate">{et.Tag?.name}</span>
                  {canRemoveTag ? (
                    <EntryTagRemoveButton
                      label={t("settings.tags.delete")}
                      onClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        void openEntryEditor(e, isReconciledEntry(e), et.tagId);
                      }}
                    />
                  ) : null}
                </span>
              );
            });
          })()}
        </span>
      ) : null,
    },
    {
      key: "remark",
      label: t("detail.column.remark"),
      width: 220,
      minWidth: 120,
      hideable: true,
      // 备注是自由文本，几乎每行都不同：走多选下拉就是「对整份已加载行做 distinct 汇总」，
      // 「全部」模式下 4 万行等于建 4 万个选项 —— 打开一次卡一次，而且这几万个选项也没法选。
      // 改走文本框包含匹配（`filterKind: "text"`）：零汇总、输入即筛。
      filterKind: "text",
      filterText: (e) => displayDetailRemark(e, flowAccountIdOf(e)),
      truncate: true,
      cellTitle: (e) => displayDetailRemark(e, flowAccountIdOf(e)),
      render: (e) => {
        const text = displayDetailRemark(e, flowAccountIdOf(e));
        return <span className="block truncate text-slate-500">{text}</span>;
      },
    },
    // 审计列三项（创建时间 / 最后修改时间 / 创建来源）集中放在「表头设置」列表最下方，
    // 用紫色底色把这三项和普通数据列区分开（menuClassName 只影响设置列表项，不染表格）。
    // 都是 transient：默认隐藏，勾选只在当前表格一次性生效，不写进持久化配置。
    // 创建时间 / 最后修改时间可按日期范围筛选（点表头漏斗），筛选值用不随显示格式变化的
    // `YYYY-MM-DD HH:mm:ss` 键，顺带让这两列可以按时间排序（没有 sortValue 时表格用 filterText 排序）。
    {
      key: "createdAt",
      label: t("detail.column.createdAt"),
      width: 170,
      minWidth: 132,
      hideable: true,
      defaultHidden: true,
      transient: true,
      menuClassName: "bg-violet-50 hover:bg-violet-100",
      filterKind: "dateRange",
      filterText: (e) => entryAuditSortKey(e.createdAt),
      render: (e) => (
        <span className="whitespace-nowrap tabular-nums text-slate-500">
          {formatEntryAuditTimestamp(e.createdAt, dateDisplayFormat)}
        </span>
      ),
    },
    {
      key: "updatedAt",
      label: t("detail.column.updatedAt"),
      width: 170,
      minWidth: 132,
      hideable: true,
      defaultHidden: true,
      transient: true,
      menuClassName: "bg-violet-50 hover:bg-violet-100",
      filterKind: "dateRange",
      filterText: (e) => entryAuditSortKey(e.updatedAt),
      render: (e) => (
        <span className="whitespace-nowrap tabular-nums text-slate-500">
          {formatEntryAuditTimestamp(e.updatedAt, dateDisplayFormat)}
        </span>
      ),
    },
    {
      key: "entryOrigin",
      label: t("detail.column.entryOrigin"),
      width: 120,
      minWidth: 96,
      hideable: true,
      defaultHidden: true,
      transient: true,
      menuClassName: "bg-violet-50 hover:bg-violet-100",
      render: (e) => (
        <span className="whitespace-nowrap text-slate-500">
          {entryOriginDisplayLabel(e.entryOrigin, t)}
        </span>
      ),
    },
  ], [accountColumnDefaultHidden, accountColumnDisplayFallback, accountColumnTarget, resolvedAccountColumnLabel, accountColumnMode, accountDisplayFallback, accountId, accountOptionById, accountTypeFilterTextOf, buildEntryEditRequest, dateDisplayFormat, detailCategoryLabel, detailFlowAmountOf, enableAccountNavigation, entryProductTypeOf, expandedRepayGroups, flowAccountIdOf, inflowCls, outflowCls, openEntryEditor, relatedAccountDefaultHidden, relatedAccountTarget, renderNavigableAccountLabel, runningBalanceDefaultHidden, showAccountColumn, showRunningBalance, t, toggleRepayGroup]);

  const customToolbarLeft = toolbarMode === "custom" ? (
    <div className="flex min-w-0 items-center gap-2">
      {selectedCount > 0 ? <BasicDetailBatchReplaceButton fields={batchReplaceFields} accountOptions={resolvedBatchReplaceAccountOptions} categoryOptions={categoryOptions} tagOptions={tagOptions} categoryTypes={selectedCategoryTypes} contextAccountId={accountId} contextAccountIds={accountColumnScopeIdList} viewAccountSides={batchViewAccountSides} viewAmounts={batchViewAmounts} referenceColumns={columns} referenceRows={entries} getRowId={(entry) => entry.id} /> : null}
      {selectedCount > 0 ? <BasicDetailBatchDeleteButton /> : null}
      {selectedCount > 0 && reconcileEnabled ? <BasicDetailBatchReconcileButton contextAccountId={reconcileAccountId} allSelectedReconciled={allSelectedReconciled} /> : null}
      {/* The reimbursement entry works both ways: with rows picked it pre-seeds the
          create form; without, it opens the account's reimbursement status hub. */}
      {batchExtraActions?.(entries)}
      {/* 已选徽标钉在批量按钮组右侧：ADT 的 custom 工具栏把状态胶囊排在整个左侧内容之后，
          会把徽标挤到「流入/流出」汇总后面，所以这里自己渲染同一枚组件（传
          showSelectionBadgeInCustomToolbar={false} 关掉 ADT 那份，避免出现两个）。 */}
      {selectedCount > 0 ? (
        <AdvancedDataTableSelectionBadge count={selectedCount} onClear={clearSelection} />
      ) : null}
      {selectedCount > 0 ? <span className={`text-xs font-medium ${inflowCls}`}>{t("detail.column.inflow")} {selectedFlowSummary.inflow}</span> : null}
      {selectedCount > 0 ? <span className={`text-xs font-medium ${outflowCls}`}>{t("detail.column.outflow")} {selectedFlowSummary.outflow}</span> : null}
      {selectedCount === 0 && toolbarTitle ? <div className="text-sm font-semibold text-slate-800">{toolbarTitle}</div> : null}
    </div>
  ) : undefined;
  const tableResetKey = resetKey ?? `${accountId}:detail-table`;
  /**
   * 表头列筛选（展示值）→ 服务端筛选（原始值口径）。
   *
   * 漏斗的候选值就是「用户看到的文本」（账户展示名、分类展示名、类型标签），而服务端
   * 谓词认的是 accountId / categoryId / type 这些原始值：这里拿**已加载的行**把展示值
   * 反查回原始值。反查不到（该值不在当前这批行里）就退回原文本 —— 服务端的 account
   * 谓词同时认 id 与 name，其它列最多筛成空，不会筛出一批无关的行。
   */
  /**
   * 「关联账户」列的展示 label → 账户 id。
   *
   * 只靠行反查不够：从服务端保存的筛选恢复时表格只有首屏那一页（几十行），用户勾的账户
   * 往往不在这页里，漏斗候选快照也只有「打开漏斗」时才备好。账户清单是全量的，
   * 用它兜底才能把恢复出来的勾选真的下推成服务端条件（否则条件被丢掉，界面看起来
   * 就是「勾了筛选还是全部记录」）。
   */
  const accountIdByFilterLabel = useMemo(() => {
    const map = new Map<string, string>();
    for (const option of accountOptions) {
      const label = accountDisplayFallback(option.id, null).label;
      if (label) map.set(label, option.id);
      // `name` 是账户原始名，历史保存的筛选展示值可能是它（旧链接深链也一样），
      // 不能因为漏斗候选快照还没加载就反查落空、把 filters 整列删掉。
      for (const alias of [option.name, option.label, option.fullLabel, option.listLabel, option.selectorLabel]) {
        if (alias && !map.has(alias)) map.set(alias, option.id);
      }
    }
    return map;
  }, [accountDisplayFallback, accountOptions]);
  const translateTableFilters = useCallback((raw: Partial<Record<string, string[]>>): Record<string, string[]> => {
    const server: Record<string, string[]> = {};
    /**
     * 反查口径必须是「时间轴范围内的整份记录」，不能用 `visibleEntries`（分页模式下只有
     * 当前一页）。漏斗候选值已经是全量了，用户勾一个只存在于其它页的分类时，拿当前页
     * 反查必然落空 —— 条件被整列丢弃，表现就是「单击筛选没反应」。
     */
    const lookupRows = filterOptionRows && filterOptionRows.length > 0 ? filterOptionRows : visibleEntries;
    /**
     * 反查索引：只给这一次真正要翻译的列建一次。
     *
     * 以前是「每个取值都 Array.find 扫一遍行集」—— 一列勾了几百个取值、行集又有几万行时
     * 就是几百万次 `filterText`（每次都要拼账户展示名），点一下卡好几秒。按列建一次
     * `展示值 → 行` 的 Map 后，总量降到「行数 × 出现过的列数」。
     */
    const rowByValue = new Map<string, Map<string, DetailEntry>>();
    const findRow = (key: string, value: string) => {
      let map = rowByValue.get(key);
      if (!map) {
        map = new Map<string, DetailEntry>();
        const column = columns.find((item) => item.key === key);
        if (column?.filterText) {
          for (const row of lookupRows) {
            const text = String(column.filterText(row) ?? "");
            if (!map.has(text)) map.set(text, row);
          }
        }
        rowByValue.set(key, map);
      }
      return map.get(value);
    };
    for (const [key, values] of Object.entries(raw)) {
      const list = (values ?? []).filter((value) => value && value !== "__NO_MATCH__");
      if (list.length === 0) {
        // 「全不选」：本地模式筛成空行；服务端没有可下推的列值，用一个恒假条件表达，
        // 否则条件被直接丢掉，表格会照旧显示全部。
        if ((values ?? []).includes("__NO_MATCH__")) server.emptyResult = ["1"];
        continue;
      }
      switch (key) {
        case "date":
        case "postedAt":
        case "createdAt":
        case "updatedAt":
        case "inflow":
        case "outflow":
        case "currency":
          // 范围型 / 枚举型：展示值就是服务端值，原样下推。
          server[key] = list;
          break;
        case "account": {
          // 能全部反查回 accountId 就用 id（精确）；只要有一个落空就整列退回展示文本
          // —— 服务端 account 谓词同时认 id 与 name，至少不会把条件丢掉。
          const ids = list.map((value) => {
            const row = findRow("account", value);
            return row ? (accountColumnDisplayFallback(row).id ?? "") : "";
          });
          server.account = ids.every(Boolean) ? Array.from(new Set(ids)) : list;
          break;
        }
        case "category": {
          // 同上：名称就是服务端的 category 谓词口径（`categoryName IN (...)`），
          // 反查不到 id 时按名称下发，绝不能静默丢弃（否则勾了没有任何反应）。
          //
          // 例外是「空值」桶：分类为空的行在漏斗里归到 `-`（AdvancedDataTable 的候选值
          // 约定），但 `-` 不是分类名。直接下发 `categoryName IN ('-')` 恒为 0 行——
          // 用户报的「选最后一项 -，结果 0/xxxxx」就是这个。改发哨兵，SQL 侧翻译成
          // `categoryName = ''`（见 detail-query-filters.ts 的 case "category"）。
          const isEmptyBucket = (value: string) => value === "-";
          const ids = list.map((value) => (isEmptyBucket(value) ? "" : findRow("category", value)?.categoryId ?? ""));
          if (ids.every(Boolean)) server.categoryId = Array.from(new Set(ids));
          else server.category = list.map((value) => (isEmptyBucket(value) ? DETAIL_FILTER_EMPTY_VALUE : value));
          break;
        }
        case "type": {
          // 类型列展示的是 activityLabel（含子类型），服务端只有 4 个 type：
          // 把「基金买入」写成 type=investment 会筛出一整批其它投资行，比勾选宽。
          // 所以只在这批值全部能反查时才下推；反查不到就整列不下推（宁可无变化，
          // 也不要筛出无关行）。
          const types = list.map((value) => findRow("type", value)?.type ?? "");
          if (types.every(Boolean)) server.type = Array.from(new Set(types));
          break;
        }
        case "remark": {
          // 备注列是文本框（包含匹配），服务端 remark 谓词按 LIKE 处理；只取第一个词。
          const text = list[0]?.trim();
          if (text) server.remark = [text];
          break;
        }
        case "tags":
          server.tags = list.map((value) => value === "-" ? DETAIL_FILTER_EMPTY_VALUE : value);
          break;
        case "counterpartyInstitution":
          server.counterpartyInstitution = list.map((value) => value === "-" ? DETAIL_FILTER_EMPTY_VALUE : value);
          break;
        case "related": {
          // 关联账户列的漏斗值是「账户展示 label」（可能带机构前缀），服务端只认账户 id。
          // 逐个反查，落空的**只丢这一个值**：以前写的是「有一个落空就整列不下推」，
          // 于是账户改名 / 混进一个 "-" 占位时，表头勾了 200 多个、列表却仍是全部记录。
          // 「没有对向账户」单独成桶（漏斗显示 `-`）：不是落空，必须按空桶下推，
          // 否则只勾这一项时条件被整列丢掉，看起来像「勾了没反应」。
          const ids: string[] = [];
          let wantsEmptyBucket = false;
          for (const value of list) {
            if (value === "-") {
              wantsEmptyBucket = true;
              continue;
            }
            const row = findRow("related", value);
            const rowId = row ? relatedAccountTarget(row).id ?? "" : "";
            const id = rowId || accountIdByFilterLabel.get(value) || "";
            if (id) ids.push(id);
          }
          if (wantsEmptyBucket) ids.push(DETAIL_FILTER_EMPTY_VALUE);
          if (ids.length > 0) server.related = Array.from(new Set(ids));
          break;
        }
        default:
          // balance / profit：服务端没有对应谓词，也没有表头漏斗。
          // 宁可不下推，也不要拿错列筛出一批看似无关的行。
          break;
      }
    }
    return server;
  }, [accountColumnDisplayFallback, accountIdByFilterLabel, columns, filterOptionRows, relatedAccountTarget, visibleEntries]);
  // 2026-11-29：表头筛选不再由 URL 恢复，调用方（BasicDetailPanel）把服务端保存的
  // 勾选态当 prop 传下来，下推 SQL 用的那份也在它手上。这里不再需要「读地址栏再抛一次」。
  const mobileGroups = useMemo(() => {
    if (!isMobileDevice) return [];
    const groups: Array<{ date: string; entries: DetailEntry[] }> = [];
    for (const entry of displayEntries) {
      const date = detailEntryDayKey(entry, flowAccountIdOf(entry)) || t("detailView.noDate");
      const current = groups[groups.length - 1];
      if (current?.date === date) current.entries.push(entry);
      else groups.push({ date, entries: [entry] });
    }
    return groups;
  }, [accountId, displayEntries, flowAccountIdOf, isMobileDevice, t]);

  /** 表头筛选控件：绑定货基的钱包显示「收益」开关。 */
  const tableToolbarFilters = showMoneyIncomeToggle ? (
    <label className="inline-flex cursor-pointer select-none items-center gap-1.5 whitespace-nowrap rounded-md border border-slate-200 bg-white px-2 py-1 text-xs text-slate-600">
      <input
        type="checkbox"
        data-testid="money-income-toggle"
        checked={showMoneyIncome}
        onChange={(event) => onMoneyIncomeChange?.(event.target.checked)}
        className="h-3.5 w-3.5 accent-blue-600"
      />
      <span>{t("detailView.showMoneyIncome")}</span>
    </label>
  ) : null;

  return (
    <>
    {isMobileDevice && <div className="h-full overflow-y-auto bg-slate-100">
      {tableToolbarFilters ? (
        <div className="sticky top-0 z-20 flex items-center justify-end gap-2 border-b border-slate-200 bg-slate-100/96 px-3 py-2 backdrop-blur">
          {tableToolbarFilters}
        </div>
      ) : null}
      {mobileGroups.length > 0 ? (
        <div className="pb-4">
          {/* 日期分组不是按日期连续切出来的（表头按金额等列排序时同一天会分成多段），
              所以 key 只能用「日期 + 位置」：拿首行 id 拼 key 一旦列表里有重复行就会撞 key。 */}
          {mobileGroups.map((group, groupIndex) => (
            <section key={`${group.date}:${groupIndex}`} className={detailDateBackground ? (groupIndex % 2 === 0 ? "bg-sky-50/30" : "bg-emerald-50/30") : undefined}>
              <div className="sticky top-0 z-10 border-y border-slate-200 bg-slate-100/96 px-3 py-1.5 text-xs font-semibold text-slate-500 backdrop-blur">
                {formatDateDisplay(group.date, dateDisplayFormat)}
              </div>
              <div className="divide-y divide-slate-100 bg-white">
                {group.entries.map((entry, entryIndex) => {
                  const effectiveAmount = detailFlowAmountOf(entry);
                  const category = detailCategoryLabel(entry) || t("txForm.uncategorized");
                  const note = displayDetailRemark(entry, flowAccountIdOf(entry));
                  const related = relatedAccountTarget(entry);
                  const relatedDisplay = accountDisplayFallback(related.id, related.name);
                  const counterpart = entry.type === "transfer"
                    ? relatedDisplay.label
                    : entry.fundName || note;
                  const { edit, customEditEvent } = buildEntryEditRequest(entry);
                  const groupSummary = isRepayGroupSummaryEntry(entry);
                  const groupId = groupSummary ? String(entry.transferGroupId ?? "") : "";
                  const groupExpanded = groupSummary && expandedRepayGroups.has(groupId);
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      onClick={() => {
                        if (groupSummary) {
                          toggleRepayGroup(groupId);
                          return;
                        }
                        if ((!edit && !customEditEvent) || (entry.businessLinkCount ?? 0) > 0) {
                          // 业务关联行（股票 / 场内基金 / 保险等）的列表行不带业务对象，
                          // 直接按行构造 payload 会退化成通用编辑窗（ETF 会被当成开放式
                          // 基金赎回）。这类行一律先按 id 取完整记录再决定开哪个窗。
                          if (!entry.readOnly) void openEntryEditor(entry);
                          return;
                        }
                        dispatchEntryEdit({ entryId: entry.id, edit, customEditEvent });
                      }}
                      className={`flex min-h-[68px] w-full items-center gap-3 px-3 py-2.5 text-left ${entry.repayGroupLeg ? "bg-slate-50/60 pl-8" : ""} ${detailDateBackground && !entry.repayGroupLeg ? (entryIndex % 2 === 0 ? "bg-white/70" : "bg-white/40") : ""}`}
                    >
                      <span className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-[10px] font-semibold ${effectiveAmount >= 0 ? "bg-emerald-50 text-emerald-700" : "bg-rose-50 text-rose-700"}`}>
                        {(entry.source === "advance" || entry.source === "reimbursement") && entry.type !== "expense"
                          ? t("txForm.advance")
                          : entry.type === "transfer"
                          ? t("detailView.badgeTransfer")
                          : entry.type === "investment"
                            ? t("detailView.badgeInvestment")
                            : effectiveAmount >= 0
                              ? t("detailView.badgeIncome")
                              : t("detailView.badgeExpense")}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span className="truncate text-sm font-semibold text-slate-900">{category}</span>
                          {groupSummary ? (
                            <span className="shrink-0 rounded bg-slate-100 px-1 text-[10px] font-medium text-slate-500">
                              {t("detailView.repayGroupLegs", { count: entry.groupEntryCount ?? 0 })}
                            </span>
                          ) : null}
                        </span>
                        <span className="mt-0.5 block truncate text-xs text-slate-500">{counterpart || note || t("detailView.noNote")}</span>
                      </span>
                      <span className="shrink-0 text-right">
                        <span className={`block text-sm font-semibold tabular-nums ${effectiveAmount >= 0 ? inflowCls : outflowCls}`}>
                          {effectiveAmount >= 0 ? "+" : "-"}{formatEntryCurrencyMoney(entryDisplayAbsAmount(entry, Math.abs(effectiveAmount)), entry)}
                        </span>
                        {showRunningBalance && entry.runningBalance != null ? (
                          <span className="mt-0.5 block text-[11px] tabular-nums text-slate-400">{t("detailView.runningBalance", { amount: formatEntryCurrencyMoney(toNumber(entry.runningBalance), entry) })}</span>
                        ) : null}
                      </span>
                      {groupSummary ? null : (
                        <>
                          <EntryAttachmentIndicator entry={entry} asButton={false} onClick={() => setAttachmentViewEntryId(entry.id)} />
                          <BasicDetailReconcileLockButton
                            entryId={entry.id}
                            reconciled={isReconciledEntry(entry)}
                            contextAccountId={reconcileAccountId}
                            asButton={false}
                          />
                        </>
                      )}
                      <span className="text-slate-300">{groupSummary ? (groupExpanded ? "▾" : "▸") : "›"}</span>
                    </button>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      ) : (
        <div className="flex h-40 items-center justify-center text-sm text-slate-400">{resolvedEmptyText}</div>
      )}
    </div>}
    {!isMobileDevice && <div className="h-full">
    <AdvancedDataTable
      storageKey={storageKey}
      resetKey={tableResetKey}
      columns={columns}
      rows={displayEntries}
      // 折叠态下汇总行与展开子行的排序值不同：整组跟着汇总行走，父子不会被打散。
      rowSortGroupKey={foldRepayGroups && repayGrouping.groupIdByEntryId.size > 0
        ? (entry) => String(entry.transferGroupId ?? "").trim() || null
        : undefined}
      showDateRangeFilter={showDateRangeFilter}
      dateRange={dateRange}
      onDateRangeChange={onDateRangeChange}
      dateRangeBounds={dateRangeBounds}
      onDateRangeBoundsRefresh={onDateRangeBoundsRefresh}
      dateRangeBoundsLoading={dateRangeBoundsLoading}
      // 表头筛选的勾选态只有一个真源：调用方的 `initialTableFilters`（分页模式下它由
      // 服务端保存的 `DetailFilterState` 恢复，改一次就 local state + 落库，不再写 URL）。
      // 「全部」模式整份在本地，表格自己筛；重挂载时同样用它恢复，勾选态不会丢。
      initialFilters={Object.keys(initialTableFilters ?? {}).length > 0 ? initialTableFilters : initialFilters}
      // 分页模式：筛选下推服务端（作用于时间轴范围内的全部记录），表格不再本地过滤；
      // 「全部」模式整份都在本地，保持原样。
      remoteFilters={remoteTableFilters}
      // 筛选值本身也只有一个真源（调用方的 state）：分页模式是下推服务端；「全部」模式由
      // 表格本地过滤，但也要把条件上抛 —— 否则从「全部」改成按页显示时，服务端拿不到
      // 用户刚筛的条件，结果会静默退回上一次的筛选。
      // 没有 `onTableFiltersChange` 的调用方（账单明细 / 报表下钻）不把筛选外化，
      // 它们的列筛选仍按 storageKey 存 localStorage；这里不能顺手把那个存档关掉。
      notifyLocalFiltersChange={!remoteTableFilters && !!onTableFiltersChange}
      onFiltersChange={(next) => onTableFiltersChange?.({ display: next, server: translateTableFilters(next) })}
      // 漏斗候选值：分页模式下按「时间轴范围内的整份记录」汇总，而不是当前页；
      // 「全部」模式下 rows 本来就是全量，不需要再送一份。
      filterOptionRows={remoteTableFilters ? filterOptionRows : undefined}
      filterOptionRowsComplete={filterOptionRowsComplete}
      onFilterColumnOpen={remoteTableFilters ? onFilterColumnOpen : undefined}
      filterCounts={remoteTableFilters || onTableFiltersChange ? filterCounts : undefined}
      rowKey={detailEntryRowKey}
      minTableWidth={1160}
      emptyText={resolvedEmptyText}
      selectable
      selectOnRowClick={detailSelectOnRowClick}
      selectAllScope="renderedRows"
      selectedKeys={selectedIds}
      onSelectionChange={setSelection}
      // 报表合成行没有 TxRecord：勾选后批量删除 / 批量替换会拿不存在的 id 去写库。
      rowSelectable={isSelectableDetailEntry}
      // 合并还款汇总行整行可点：展开 / 收起子行。该行 `readOnly`，点行不会顺带勾选。
      onRowClick={(entry) => {
        if (!isRepayGroupSummaryEntry(entry)) return;
        toggleRepayGroup(String(entry.transferGroupId ?? ""));
      }}
      onRowDoubleClick={(entry) => {
        // 合并还款汇总行双击 = 编辑整组（弹窗按合并还款页签回填各资金来源）。
        if (isRepayGroupSummaryEntry(entry)) {
          const repayEdit = buildRepayGroupEditPayload(entry);
          if (repayEdit) dispatchEntryEdit({ entryId: entry.id, edit: repayEdit });
          return;
        }
        if (entry.readOnly) return;
        void openEntryEditor(entry, isReconciledEntry(entry));
      }}
      draggableRows={draggableRows}
      rowDragDisabled={(entry) => Boolean(entry.readOnly) || !canManuallyReorderDetailEntry(entry)}
      // 对账锁定的行本来就拖不动（见 canManuallyReorderDetailEntry），
      // 锁图标直接顶替握把的位置，行首既能一眼看出「这行锁了」，也不用滑到行尾去解锁。
      // 必须在这里判空再返回：`rowDragHandleContent` 返回的是 React 元素就一定会顶掉默认握把，
      // 而 `BasicDetailReconcileLockButton` 在未锁定时内部 return null，元素本身仍算「有内容」，
      // 直接返回它会让所有未锁定的行丢掉拖拽标记。
      rowDragHandleContent={(entry) =>
        isReconciledEntry(entry) ? (
          <BasicDetailReconcileLockButton
            entryId={entry.id}
            reconciled
            contextAccountId={reconcileAccountId}
            variant="dragHandle"
          />
        ) : null
      }
      rowDropAllowed={(source, target, _sourceIndex, _targetIndex, position) => canDropDetailEntry(source, target, position)}
      rowDropTargetAtEnd={rowDropTargetAtEnd}
      onRowReorder={(source, target, _sourceIndex, _targetIndex, position) => reorderEntryByDrag(source, target, position)}
      rowActions={(entry) => {
        // 合并还款汇总行：删一行 = 删整组（各腿 id 一起提交，券包收入腿由服务端按
        // voucherSourceEntryId 带走）；编辑走合并还款弹窗、按 transferGroupId 整组回填。
        if (isRepayGroupSummaryEntry(entry)) {
          const repayLegs = entry.repayGroupLegs ?? [];
          const repayHasVoucher = repayLegs.some((leg) => Number(leg.voucherAmount ?? 0) !== 0);
          return (
            <EntryRowActions
              entryId={entry.id}
              edit={buildRepayGroupEditPayload(entry)}
              deleteEntryIds={repayLegs.map((leg) => leg.id)}
              deleteConfirmTitle={t("entryRowActions.deleteRepayGroupTitle")}
              deleteConfirmMessage={t(
                repayHasVoucher
                  ? "entryRowActions.deleteRepayGroupConfirmVoucher"
                  : "entryRowActions.deleteRepayGroupConfirm",
                { count: repayLegs.length },
              )}
            />
          );
        }
        // 合成行没有任何可执行操作（编辑 / 删除 / 对账锁定 / 业务关联都指向 TxRecord）。
        if (entry.readOnly) return null;
        const { edit, customEditEvent } = buildEntryEditRequest(entry);
        const linkLabels = entry.businessLinkLabels ?? [];
        const hasBusinessLink = (entry.businessLinkCount ?? 0) > 0;
        const linkTitle = hasBusinessLink
          ? t("detailView.linkedLabel", { labels: linkLabels.join("、") || t("detailView.businessRecord") })
          : t("detailView.notLinked");
        return (
          <>
            <EntryAttachmentIndicator entry={entry} onClick={() => setAttachmentViewEntryId(entry.id)} />
            {shouldShowBusinessLinkStatus(entry) ? (
              <BusinessLinkActionButton
                active={hasBusinessLink}
                title={linkTitle}
                busy={linkingIds.has(entry.id)}
                onClick={() => linkDetailCashFlow(entry)}
              />
            ) : null}
            <EntryRowActions
              entryId={entry.id}
              edit={edit}
              customEditEvent={customEditEvent}
              onEditRequest={({ reconciledReadOnly }) => openEntryEditor(entry, reconciledReadOnly)}
            />
          </>
        );
      }}
      rowActionsWidth={128}
      rowActionsMinWidth={104}
      stickyRowActions={stickyRowActions}
      batchActionSlot={toolbarMode === "default" ? (
        <>
          <BasicDetailBatchReplaceButton fields={batchReplaceFields} accountOptions={resolvedBatchReplaceAccountOptions} categoryOptions={categoryOptions} tagOptions={tagOptions} categoryTypes={selectedCategoryTypes} contextAccountId={accountId} contextAccountIds={accountColumnScopeIdList} viewAccountSides={batchViewAccountSides} viewAmounts={batchViewAmounts} referenceColumns={columns} referenceRows={entries} getRowId={(entry) => entry.id} />
          <BasicDetailBatchDeleteButton />
          {reconcileEnabled ? <BasicDetailBatchReconcileButton contextAccountId={reconcileAccountId} allSelectedReconciled={allSelectedReconciled} /> : null}
          {batchExtraActions?.(entries)}
        </>
      ) : undefined}
      rowClassName={(entry) => entry.id === focusEntryId
        ? "bg-amber-50 ring-1 ring-inset ring-amber-300 hover:bg-amber-50"
        : "hover:bg-blue-50/40"}
      rowBackgroundEnabled={detailDateBackground}
      rowBackgroundGroupKey={(entry) => detailEntryDayKey(entry, flowAccountIdOf(entry))}
      fillHeight
      compactRows={compactRows}
      toolbarMode={toolbarMode}
      toolbarLeftContent={customToolbarLeft}
      toolbarRightContent={tableToolbarFilters ? (
        /* AdvancedDataTable 给 toolbarRightContent 的外层是普通 div，块级子元素会各自
           换行：这里必须自己包一层 flex 行，开关才会和「共 N 条 / 导入导出」同排。 */
        <div className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2">
          {tableToolbarFilters}
          {toolbarRightContent}
        </div>
      ) : toolbarRightContent}
      showTableStateInCustomToolbar={toolbarMode === "custom"}
      /* 徽标由 customToolbarLeft 钉在批量按钮右侧，ADT 只补筛选胶囊。 */
      showSelectionBadgeInCustomToolbar={false}
      sortable={sortable}
      defaultSort={defaultSort}
      sortRows={sortByDetailDate}
      onDisplayRowsChange={(rows) => {
        if (!onDisplayRowsChange) return;
        // 汇总行没有真实 TxRecord id：还给父层时展开成原记录，导出 / 定位 / 中间行
        // 这些按 id 反查的逻辑仍与真实行一一对应。
        if (!repayGroupLegsById.size) {
          onDisplayRowsChange(rows);
          return;
        }
        const expanded: DetailEntry[] = [];
        for (const row of rows) {
          const legs = repayGroupLegsById.get(row.id);
          if (legs && legs.length > 0) expanded.push(...legs);
          else expanded.push(row);
        }
        onDisplayRowsChange(expanded);
      }}
      onRowsFitChange={onRowsFitChange}
      onPageStep={onPageStep}
      scrollToRowKey={scrollToRowKey}
      scrollToRowRequestId={scrollToRowRequestId}
    />
    </div>}
    <EntryAttachmentWindow
      open={attachmentViewEntryId != null}
      entryId={attachmentViewEntryId}
      onClose={() => setAttachmentViewEntryId(null)}
    />
    <BasicDetailConvertWatcher />
    </>
  );
}
