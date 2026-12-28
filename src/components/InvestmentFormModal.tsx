"use client";

import { DatabaseZap, Pencil, Plus, Repeat, Search, Trash2, X } from "lucide-react";
import { CalcInput } from "./CalcInput";
import { ClearableNoteField } from "./ClearableNoteField";
import { DateStepper } from "./DateStepper";
import { NestedAddModal } from "./EntityCreateForm";
import { HoldingPicker } from "./HoldingPicker";
import { EntryTagsField } from "./EntryTagsField";
import { SmartSelect, type SmartSelectOption } from "./SmartSelect";
import { useAccountSSFilter } from "./accountSSFilter";
/** 整窗外壳（遮罩 / 标题栏 / 宽度档位 / 表单 / FT 页签与卡片 / 窗口底按钮行）：规则集中在它。 */
import { EntryModalShell } from "@/components/EntryModalShell";
import { EntryConvertHeaderAction } from "@/components/EntryConvertHeaderAction";
/** 贵金属「提取实物」页签：同一个投资记账窗里完成提取实物，不再另开弹窗。 */
import { MetalExtractFields, type MetalExtractSubmitRef } from "./MetalExtractFields";
import { ModalLayer } from "@/components/ModalLayer";
import { translate, useI18n } from "@/lib/i18n";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { deleteEntriesWithLinkedPrompt, getDeleteRefreshAccountIds, getDeleteRefreshEntryIds } from "@/lib/api/entries-delete";
import { recordRecentAccounts, sortByAccountUsage, useAccountUsage } from "@/lib/client/recentAccounts";
/** 必填字段红框（统一实现：申请日期 / 基金代码 / 买入金额 / 份额）。 */
import { REQUIRED_FIELD_CLASS } from "@/lib/client/required-field";
import { getColorSchemeFromCookie, pnlClassFromRedUp } from "@/lib/client/colors";
import { showConfirmDialog } from "@/lib/client/confirm-dialog";
import { compactFinanceAccountIds, dispatchFinanceDataChanged } from "@/lib/client/refresh";
import { runBackgroundCommit } from "@/lib/client/background-commit";
import { showToast } from "@/lib/client/confirm-dialog";
import { isEntryConversionRequest } from "@/lib/client/entry-conversion";
import { useResetEntryModalReconciledReadOnlyOnClose } from "@/lib/client/entryModalLock";
import { useCloseOnNavigation } from "@/lib/client/useCloseOnNavigation";
import { addTradingDaysUtc, countTradingDaysUtc, todayDateLocalYmd } from "@/lib/date-utils";
import { findLinkedEntries, type RefundLinkableEntry } from "@/lib/fund/refund-link";
import { formatFundUnitsValue, resolveQuantityDecimals, roundFundUnits } from "@/lib/fund/unit-precision-core";
import { MONEY_FUND_NAV } from "@/lib/fund/moneyFund";
import { fundFeeFromRatePercent, fundNetArrivalAmount } from "@/lib/fund/fee-calculation";
import { isDepositAccount } from "@/lib/account-kind-utils";
import { formatAmountDraft } from "@/lib/format";
import { parseSignedNumber } from "@/lib/holding-entry/primitives";
import {
  type FundSubtype,
  type ProductType,
  PRODUCT_SUBTYPES,
  parseNumber,
  isRedeemLike,
  isBuyLike,
  isDividend,
  showConfirmFor,
  showAccountSelectorsFor,
  showUnitsFor,
  showFeeFor,
} from "@/lib/investment-config";

const KNOWN_SUBTYPES = new Set<FundSubtype>(["buy", "redeem", "dividend_cash", "dividend_reinvest", "buy_failed"]);

/** 贵金属窗口的第三个 FT 页签：不是 FundSubtype，不参与普通投资记录的提交。 */
const METAL_EXTRACT_TAB_ID = "metal_extract";

/** 同一页面可能挂载多个贵金属表单实例（首页 + FundShell），新建字典后互相补齐下拉。 */
const METAL_DICTIONARY_CREATED_EVENT = "mmh:precious-metal-dictionary:created";

type MetalDictionaryItem = {
  id: string;
  code: string;
  name: string;
  shortName?: string | null;
  symbol?: string | null;
  decimals?: number | null;
};
type MetalDictionaryCreatedDetail = { kind: "type" | "unit"; item: MetalDictionaryItem };

function pnlCls(n: number | null | undefined): string {
  if (n == null) return "text-slate-600";
  const scheme = getColorSchemeFromCookie(typeof document === "undefined" ? null : document.cookie);
  return pnlClassFromRedUp(n, scheme === "red_up_green_down");
}

const p = parseNumber;

/**
 * 手续费输入框的一次改动是否算「用户手填」。
 *
 * 唯一不算编辑的情况：CalcInput 失焦时无条件回抛的「补零格式化」（5 → 5.00、0.5 → 0.50）。
 * 不算编辑才能保住「改金额/净值时手续费按费率自动重算」（2026-10-16 的回归），
 * 而「空 → 0」「0 → 0.」虽然不是新数值、文字却变了，必须算编辑：
 * 否则自动回填的 effect 会把刚敲的 0 抹掉，手续费 < 1 就输不进去（2026-11-18 反馈）。
 */
function isFeeInputEdit(next: string, prev: string) {
  return next.trim() !== prev.trim() && next.trim() !== p(prev).toFixed(2);
}

function addFundTradingDays(date: string, days: number) {
  return days > 0 ? addTradingDaysUtc(date, days, "cn_fund") : date;
}

/**
 * 净值「实际日期」提示只显示月-日（YYYY-MM-DD → MM-DD）。
 * 净值日期与申请日基本同年，年份对判断「取到的是哪天的净值」没有帮助，且净值列已收窄。
 */
function formatNavHintDate(date: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? date.slice(5) : date;
}

/**
 * 基金属性页锁定后的提示：用户手动改净值/到账日期时出现，由调用方计时关闭。
 *
 * 定位约束（用户要求）：**不许进入窗口内部、不许撑大窗口**。所以：
 *  - portal 到 `document.body`：不参与弹窗布局（不撑高窗口），也不受弹窗内部滚动容器裁剪；
 *  - `position: fixed` 始终浮在窗口（anchor = 弹窗面板）**上方**；
 *  - 窗口太高、上方放不下时贴视口顶部（仍不进入窗口内容区），绝不改为塞进窗口里。
 *
 * 消失方式（用户要求）：**不自动消失**，只能点它自己的关闭按钮；
 * 弹窗本身关闭时整个 portal 随 `open` 卸载，天然一起消失。
 */
function ConfirmRuleLockNotice({
  visible,
  text,
  anchorRef,
  onClose,
}: {
  visible: boolean;
  text: string;
  anchorRef: { current: HTMLElement | null };
  onClose: () => void;
}) {
  const { t } = useI18n();
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    if (!visible) {
      setPos(null);
      return;
    }
    const place = () => {
      const anchor = anchorRef.current;
      const box = boxRef.current;
      if (!anchor || !box) return;
      const rect = anchor.getBoundingClientRect();
      const width = box.offsetWidth;
      const height = box.offsetHeight;
      const gap = 10;
      const margin = 8;
      let left = rect.left + rect.width / 2 - width / 2;
      left = Math.max(margin, Math.min(left, window.innerWidth - margin - width));
      // 永远在窗口上方；上方空间不够就贴视口顶部，不落进窗口里。
      const top = Math.max(margin, rect.top - height - gap);
      setPos({ left, top });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [visible, anchorRef, text]);

  if (!visible || typeof document === "undefined") return null;
  return createPortal(
    <div
      ref={boxRef}
      role="status"
      style={{
        position: "fixed",
        left: pos ? pos.left : -9999,
        top: pos ? pos.top : -9999,
        zIndex: 30000,
      }}
      className="pointer-events-auto flex w-[19rem] max-w-[calc(100vw-1rem)] items-start gap-1.5 rounded-md border border-amber-200 bg-amber-50 px-2 py-1.5 text-[11px] leading-4 text-amber-700 shadow-lg"
    >
      <span className="flex-1">{text}</span>
      <button
        type="button"
        onClick={onClose}
        aria-label={t("investForm.close")}
        title={t("investForm.close")}
        className="-mr-0.5 shrink-0 rounded p-0.5 text-amber-600 transition-colors hover:bg-amber-100 hover:text-amber-800"
      >
        <X className="h-4 w-4" />
      </button>
    </div>,
    document.body,
  );
}

function buildFundNavUrl(code: string, date: string, accountId?: string, applyDate?: string, subtype?: FundSubtype) {
  const params = new URLSearchParams({
    code,
    date,
  });
  if (accountId) params.set("accountId", accountId);
  if (subtype === "buy" && applyDate) {
    params.set("purpose", "buy");
    params.set("applyDate", applyDate);
  }
  return `/api/v1/fund/nav?${params.toString()}`;
}

function normalizeYmd(value: string | Date | null | undefined): string {
  if (!value) return "";
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).trim().slice(0, 10);
}

// Entry data for edit mode.
type InvestmentEntry = {
  id: string;
  transactionId: string;
  date: string;
  confirmDate?: string;
  amount: number;
  note: string | null;
  memo: string | null;
  fundCode: string | null;
  fundName: string | null;
  fundUnits: number | null;
  displayFundUnits?: number | null;
  fundNav: number | null;
  fundFee: number | null;
  fundProductType: string | null;
  fundSubtype: string | null;
  metalTypeId?: string | null;
  metalTypeName?: string | null;
  metalUnitId?: string | null;
  metalUnitName?: string | null;
  metalQuantity?: number | null;
  metalUnitPrice?: number | null;
  metalFee?: number | null;
  source?: string | null;
  accountId?: string | null;
  toAccountId?: string | null;
  fundSourceEntryId?: string | null;
  cashAccountId?: string | null;
  toAccountName?: string | null;
  fundArrivalDate?: string | null;
  fundArrivalAmount?: number | null;
  refundAmount?: number | null;
  realizedProfit?: number | null;
  feeRate?: string | number | null;
  tags?: Array<{ id?: string; tagId?: string; name?: string | null; color?: string | null }> | null;
  tagIds?: string[] | null;
};

// Default values for create mode.
type InvestmentDefaults = {
  fundCode?: string;
  fundName?: string;
  fundUnits?: number | null;
  confirmDays?: number | null;
  feeRate?: string | null;
  /** 打开窗口时直接落在指定页签（如货基「重算」提示里转手工分红）。 */
  subtype?: FundSubtype;
};

type OpenInvestmentCreateDetail = {
  requestId: string;
  defaultAccountId?: string;
  defaultCashAccountId?: string;
  defaultDate?: string;
  defaultAmount?: number;
  defaultProductType?: ProductType;
  defaultFundCode?: string;
  defaultFundName?: string;
  /** 「转换交易」带入的原记录备注。 */
  defaultMemo?: string;
  /**
   * 胶囊菜单 / 持仓行「提取实物」入口：直接把贵金属窗口落在提取实物页签上；
   * 转换「流入交易」时用 buy / redeem 指定落在买入还是赎回页签。
   */
  defaultSubtype?: "metal_extract" | "buy" | "redeem";
  defaultMetalTypeId?: string | null;
  defaultMetalUnitId?: string | null;
  /** 期初建账：无资金来源、不生成现金分录，source 记 opening。 */
  opening?: boolean;
};

type NestedFieldData = Record<string, Array<{ id: string; name: string; type?: string }>>;
type AccountOption = {
  id: string;
  label: string;
  kind?: string;
  investProductType?: string | null;
  institutionId?: string | null;
};
type FundHoldingOption = { fundCode: string; name: string; units: number };
type LoadedFundAccountData = {
  accountId: string;
  holdings: FundHoldingOption[];
  allEntries: LinkedCandidateEntry[];
};
type PreciousMetalTypeOption = { id: string; code: string; name: string; shortName?: string | null };
type PreciousMetalUnitOption = { id: string; code: string; name: string; symbol?: string | null; decimals?: number | null };
/** 赎回页签的可用持仓：按（账户, 品种, 单位）唯一，数量即账面可卖克数。 */
type MetalHoldingOption = {
  accountId: string;
  metalTypeId: string;
  metalTypeName: string;
  metalUnitId: string;
  metalUnitName: string;
  quantity: number;
};
type BuyResultStatus = "normal" | "refund";
type LinkedCandidateEntry = {
  id: string;
  date: string;
  createdAt?: string | Date | null;
  fundConfirmDate?: string | null;
  fundArrivalDate?: string | null;
  fundCode: string;
  fundName?: string | null;
  fundSubtype: string;
  fundUnits: number | null;
  source: string | null;
  accountId?: string | null;
  toAccountId?: string | null;
  amount?: number;
  fundSourceEntryId?: string | null;
};

type InvestmentEditDetail = {
  requestId: string;
  entryId: string;
  type: string;
  date: string;
  confirmDate?: string | null;
  amount: number;
  note: string;
  accountId?: string;
  toAccountId?: string;
  fundCode?: string;
  fundName?: string;
  fundSubtype?: string;
  source?: string;
  fundSourceEntryId?: string | null;
  fundUnits?: number;
  displayFundUnits?: number;
  fundNav?: number;
  fundFee?: number;
  fundProductType?: string;
  metalTypeId?: string | null;
  metalTypeName?: string | null;
  metalUnitId?: string | null;
  metalUnitName?: string | null;
  cashAccountId?: string;
  fundArrivalDate?: string | null;
  fundArrivalAmount?: number | null;
  refundAmount?: number | null;
  linkedCandidateEntries?: LinkedCandidateEntry[];
  feeRate?: string | number | null;
  tags?: Array<{ id?: string; tagId?: string; name?: string | null; color?: string | null }> | null;
  tagIds?: string[] | null;
};

function inferNonNegativeDays(startDate?: string | null, endDate?: string | null) {
  const start = String(startDate ?? "").trim();
  const end = String(endDate ?? "").trim();
  if (!start || !end) return null;
  const startTime = new Date(`${start.slice(0, 10)}T00:00:00Z`).getTime();
  const endTime = new Date(`${end.slice(0, 10)}T00:00:00Z`).getTime();
  if (!Number.isFinite(startTime) || !Number.isFinite(endTime)) return null;
  const diff = Math.round((endTime - startTime) / 86400000);
  return diff >= 0 ? diff : null;
}

/**
 * 编辑保存的本地补丁：只取表单真正提交、且明细行直接展示的字段。
 *
 * 份额 / 净值 / 手续费在提交前已经算好，与写库值同源；派生列（持仓成本、市值、
 * 逐笔余额等）不在这里猜，等后台写完后 finance-changed 事件重新取一遍。
 */
function buildOptimisticEditPatch(data: FormData): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  const text = (key: string) => String(data.get(key) ?? "").trim();
  if (data.has("date")) patch.date = text("date");
  if (data.has("amount")) patch.amount = Number(text("amount")) || 0;
  if (data.has("fundUnits")) {
    const unitsValue = Number(text("fundUnits"));
    patch.fundUnits = Number.isFinite(unitsValue) && unitsValue > 0 ? unitsValue : null;
  }
  if (data.has("fundNav")) {
    const navValue = Number(text("fundNav"));
    patch.fundNav = Number.isFinite(navValue) && navValue > 0 ? navValue : null;
  }
  if (data.has("fundFee")) {
    const feeValue = Number(text("fundFee"));
    patch.fundFee = Number.isFinite(feeValue) && feeValue >= 0 ? feeValue : null;
  }
  if (data.has("fundConfirmDate")) patch.fundConfirmDate = text("fundConfirmDate") || null;
  if (data.has("fundArrivalDate")) patch.fundArrivalDate = text("fundArrivalDate") || null;
  if (data.has("fundArrivalAmount")) {
    const arrivalValue = Number(text("fundArrivalAmount"));
    patch.fundArrivalAmount = Number.isFinite(arrivalValue) && arrivalValue > 0 ? arrivalValue : null;
  }
  if (data.has("memo")) patch.note = text("memo");
  return patch;
}

/**
 * 后台写库遇到传输错误时的重试间隔（毫秒）：首次失败等 0.8s，再失败等 2s，
 * 合计最多 3 次。只重试「请求没送到 / 响应丢了」这类抛错 —— 业务拒绝会以
 * `{ok:false,error}` 正常返回，不在这里重试。
 */
const EDIT_SAVE_RETRY_DELAYS_MS = [800, 2000];

/** 「保存并再记一笔」立即切到下一笔时留下的上一笔草稿，后台写库失败时用来把这一笔填回表单。 */
type InvestmentRepeatDraftSnapshot = {
  applyDate: string;
  confirmDate: string;
  confirmDays: number;
  confirmDaysEdited: boolean;
  confirmDaysEditedRef: boolean;
  nav: string;
  navActualDate: string | null;
  navLoading: boolean;
  fee: string;
  feeEdited: boolean;
  memo: string;
  units: string;
  arrivalDate: string;
  arrivalDays: number;
  prevSavedDate: string | null;
  amountEdited: boolean;
  navEdited: boolean;
  arrivalDateEdited: boolean;
  arrivalDaysEdited: boolean;
};

// 同一页面可能同时挂载两个 edit 实例（全局宿主 + FundShell 内嵌）。
// 绑定记录的那个负责，未绑定记录的全局实例在有多实例时让位，避免弹两次。
const investmentEditInstances = new Set<object>();

export function InvestmentFormModal({
  mode,
  accountId: defaultAccountId,
  accountProductType,
  entry,
  defaults,
  cashAccounts,
  investmentAccounts,
  cashAccountSSOptions,
  investmentAccountSSOptions,
  metalTypes,
  metalUnits,
  nestedFieldData: nestedFieldDataProp,
  holdings,
  allEntries,
  createAction,
  editAction,
  propertyAccounts,
  extractAction,
  openSignal,
  hideTrigger,
  listenCreateEvents = true,
  fundUnitsDecimals: fundUnitsDecimalsProp,
  onOptimisticEntryPatch,
  embedded = false,
}: {
  mode: "create" | "edit";
  accountId: string;
  accountProductType?: string | null;
  entry?: InvestmentEntry;
  defaults?: InvestmentDefaults;
  cashAccounts?: AccountOption[];
  investmentAccounts?: AccountOption[];
  cashAccountSSOptions?: SmartSelectOption[];
  investmentAccountSSOptions?: SmartSelectOption[];
  metalTypes?: PreciousMetalTypeOption[];
  metalUnits?: PreciousMetalUnitOption[];
  nestedFieldData?: NestedFieldData;
  holdings?: FundHoldingOption[];
  allEntries?: LinkedCandidateEntry[];
  createAction: (formData: FormData) => Promise<{ ok: true } | { ok: false; error: string }>;
  editAction?: (formData: FormData) => Promise<{ ok: true } | { ok: false; error: string }>;
  /** 提取实物页签专用：固定资产账户下拉 + 服务端提取实物动作；不给就不显示该页签。 */
  propertyAccounts?: SmartSelectOption[];
  extractAction?: (formData: FormData) => Promise<{ ok: boolean; message?: string; assetName?: string }>;
  openSignal?: number;
  hideTrigger?: boolean;
  listenCreateEvents?: boolean;
  fundUnitsDecimals?: number | null;
  /**
   * 编辑保存的乐观补丁：调用方把新值立刻落到本地行，返回回滚函数。
   * 不给就只做「关窗 + 后台写库」，行内容等刷新回来再变。
   */
  onOptimisticEntryPatch?: (entryId: string, patch: Record<string, unknown>) => (() => void) | void;
  /** 嵌入统一「期初建账」窗口：不画自己的整窗外壳，直接以「期初建账」口径打开表单。 */
  embedded?: boolean;
}) {
  const { t, language } = useI18n();
  const editInstanceKeyRef = useRef<object>({});
  const today = todayDateLocalYmd();

  const fixedProductType: ProductType =
    (["fund", "money", "wealth", "deposit", "metal"].includes(accountProductType ?? "")
      ? accountProductType as ProductType
      : (mode === "edit" && entry?.fundProductType && ["fund", "money", "wealth", "deposit", "metal"].includes(entry.fundProductType)
        ? entry.fundProductType as ProductType
        : "fund"));
  // 初始化回填发生在 productType state 建立之前，先用锁定类型定精度；
  // 录入 / 提交用的精度在 state 之后按弹窗当前产品类型动态解析（胶囊菜单可指定 metal）。
  const initialUnitsDecimals = resolveQuantityDecimals(fixedProductType, fundUnitsDecimalsProp);
  const formatInitialUnits = (value: number) => formatFundUnitsValue(value, initialUnitsDecimals);

  // When editing legacy records, map the stored form to the current display subtype.
  const initDisplaySubtype: FundSubtype = mode === "edit" && entry?.fundSubtype === "buy_failed" && entry?.source === "regular_invest_refund"
    ? "buy"
    : mode === "edit" && entry?.fundSubtype === "buy" && entry?.source === "dividend"
    ? "dividend_reinvest"
    : mode === "edit" && entry?.fundSubtype && KNOWN_SUBTYPES.has(entry.fundSubtype as FundSubtype)
    ? entry.fundSubtype as FundSubtype
    : (mode === "edit" && entry && entry.amount < 0 ? "buy" : "redeem");
  const initSubtype: FundSubtype = initDisplaySubtype;
  const initAmount = mode === "edit" && entry ? Math.abs(entry.amount) : "";
  // 货基净值恒为 1：历史上存成万份收益的旧记录（例如 0.2168）也不能回填成净值，
  // 否则一打开编辑窗份额就被放大几千倍。
  const initNav = mode === "edit" && fixedProductType === "metal" && entry?.metalUnitPrice != null
    ? String(entry.metalUnitPrice)
    : mode === "edit" && fixedProductType === "money" ? "1"
      : mode === "edit" && entry?.fundNav != null ? String(entry.fundNav) : "";
  const initUsesRedeemAsOfUnits =
    mode === "create" &&
    isRedeemLike(initSubtype) &&
    (fixedProductType === "fund" || fixedProductType === "money");
  const initUnits = mode === "edit" && fixedProductType === "metal" && entry?.metalQuantity != null
    ? formatInitialUnits(Number(entry.metalQuantity))
    : mode === "edit" && (entry?.displayFundUnits ?? entry?.fundUnits) != null ? formatInitialUnits(Number(entry?.displayFundUnits ?? entry?.fundUnits))
    : !initUsesRedeemAsOfUnits && defaults?.fundUnits && defaults.fundUnits > 0 ? formatInitialUnits(Number(defaults.fundUnits)) : "";
  const initFee = mode === "edit" && fixedProductType === "metal" && entry?.metalFee != null
    ? String(entry.metalFee)
    : mode === "edit" && entry?.fundFee != null ? String(entry.fundFee) : "";
  // Buy: cash account -> fund account; redeem / cash dividend: fund account -> cash account.
  const initCashReceivingEntry = isRedeemLike(initSubtype) || initSubtype === "dividend_cash";
  const initCashAccountId = mode === "edit"
    ? (initCashReceivingEntry ? (entry?.toAccountId ?? "") : (entry?.accountId ?? ""))
    : "";
  const initToAccountId = mode === "edit"
    ? (initCashReceivingEntry ? (entry?.accountId ?? defaultAccountId) : (entry?.toAccountId ?? defaultAccountId))
    : defaultAccountId;
  const initConfirmDays =
    (mode === "edit" && entry ? inferNonNegativeDays(entry.date, entry.confirmDate ?? null) : null)
    ?? (defaults?.confirmDays ?? 0);
  const initFeeRate = mode === "edit" ? String(entry?.feeRate ?? defaults?.feeRate ?? "0") : (defaults?.feeRate ?? "0");
  const initFundCode = mode === "edit" ? (entry?.fundCode ?? "") : (defaults?.fundCode ?? "");
  const initFundName = mode === "edit" ? (entry?.fundName ?? entry?.fundCode ?? "") : (defaults?.fundName ?? "");
  const initMetalTypeId = mode === "edit" ? (entry?.metalTypeId ?? (fixedProductType === "metal" ? initFundCode : "")) : "";
  const initMetalUnitId = mode === "edit" ? (entry?.metalUnitId ?? "") : "";
  const initArrivalDate = mode === "edit"
    ? (entry?.fundArrivalDate ?? (() => {
        const dt = mode === "edit" && entry ? entry.date : today;
        const days = typeof initConfirmDays === "number" ? initConfirmDays : Number(initConfirmDays) || 0;
        if ((initSubtype === "dividend_cash" || initSubtype === "dividend_reinvest") && dt && days >= 0) {
          const d = new Date(dt + "T00:00:00Z");
          d.setDate(d.getDate() + days);
          return d.toISOString().slice(0, 10);
        }
        return "";
      })())
    : (initSubtype === "dividend_cash" ? today : "");
  const initRefundAmount = mode === "edit" && entry?.fundSubtype === "buy"
    ? Math.max(0, Number(entry?.refundAmount) || 0)
    : 0;
  const initArrivalAmount = mode === "edit" && entry?.fundSubtype === "buy" && initRefundAmount > 0
    ? String(initRefundAmount)
    : mode === "edit" && entry?.fundArrivalAmount != null
      ? String(entry.fundArrivalAmount)
      : "";
  const initMemo = mode === "edit" ? (entry?.memo ?? entry?.note ?? "") : "";
  const initDate = mode === "edit" && entry ? entry.date : today;
  const initConfirmDate = mode === "edit" && entry ? (entry.confirmDate ?? "") : "";
  const initHasRefund =
    mode === "edit" &&
    ((entry?.fundSubtype === "buy_failed" && entry?.source === "regular_invest_refund") ||
      (entry?.fundSubtype === "buy" && initRefundAmount > 0));
  const initConfirmDaysValue = typeof initConfirmDays === "number" ? initConfirmDays : Number(initConfirmDays) || 0;

  const [open, setOpen] = useState(false);
  /** 本次新建来自「转换交易」：保存后要删原记录，因此不提供「保存并再记一笔」。 */
  const [conversionEntry, setConversionEntry] = useState(false);
  // 已「对账」的记录：编辑窗照常打开，但整张表单禁用（可查看、不可改）——由 `EntryModalShell` 统一处理。
  useResetEntryModalReconciledReadOnlyOnClose(open);
  const [productType, setProductType] = useState<ProductType>(fixedProductType);
  // 账户本身已经定死了产品类型（货基账户、贵金属账户…）时，界面必须从头到尾就是这个类型。
  // 以前类型会被「胶囊菜单的默认值」「输入基金代码后查到的类型」「编辑记录的 fundProductType」
  // 中途改掉，于是货基账户里能出现开放式基金的净值框。锁定的依据是账户，不是代码。
  // 但账户锁不是常量：胶囊菜单「基金 ▸ 开放式基金 / 货币基金」是用户显式点选的产品类型，
  // 与页面选中账户类别冲突时以菜单为准，解除锁定并清空账户（见 onOpenFromCreate）。
  const accountLockedProductType: ProductType | null =
    accountProductType && ["fund", "money", "wealth", "deposit", "metal"].includes(accountProductType)
      ? (accountProductType as ProductType)
      : null;
  const [lockedProductType, setLockedProductType] = useState<ProductType | null>(accountLockedProductType);
  useEffect(() => {
    setLockedProductType(accountLockedProductType);
  }, [accountLockedProductType]);
  function applyProductType(next: ProductType) {
    setProductType(lockedProductType ?? next);
  }
  // 贵金属数量（克 / 盎司）不沿用基金份额的 2 位，否则编辑回填与提交都会丢精度。
  const fundUnitsDecimals = resolveQuantityDecimals(productType, fundUnitsDecimalsProp);
  const formatUnits = (value: number) => formatFundUnitsValue(value, fundUnitsDecimals);
  const [subtype, setSubtype] = useState<FundSubtype>(initSubtype);
  // 贵金属窗口的「提取实物」页签（第三个 FT 页签，独立于 FundSubtype）。
  const [metalExtractTab, setMetalExtractTab] = useState(false);
  const [metalExtractPreference, setMetalExtractPreference] = useState<{ metalTypeId?: string; metalUnitId?: string }>({});
  const metalExtractSubmitRef = useRef<MetalExtractSubmitRef["current"]>(null);
  // 只有新建的贵金属窗口、且调用方给了提取实物动作时才有第三个页签；编辑态沿用「只改克数」的单一页签。
  const showMetalExtractTab = mode === "create" && productType === "metal" && Boolean(extractAction);
  const isMetalExtractTab = showMetalExtractTab && metalExtractTab;
  const [applyDate, setApplyDate] = useState(initDate);
  const [confirmDate, setConfirmDate] = useState(initConfirmDate);
  const [cashAccountId, setCashAccountId] = useState(initCashAccountId);
  const [openingMode, setOpeningMode] = useState(false);
  const [toAccountId, setToAccountId] = useState(initToAccountId);
  const cashAccountIdRef = useRef(initCashAccountId);
  const cashAccountTouchedRef = useRef(false);
  const cashAccountAutoRef = useRef(false);
  const investmentAccountTouchedRef = useRef(mode === "edit");
  const [fundCode, setFundCode] = useState(initFundCode);
  const [fundName, setFundName] = useState(initFundName);
  const [metalTypeId, setMetalTypeId] = useState(initMetalTypeId);
  const [metalUnitId, setMetalUnitId] = useState(initMetalUnitId);
  // 字典由服务端 props 下发；新建成功后本地立即补齐，不让下拉等 router.refresh()。
  const [localMetalTypes, setLocalMetalTypes] = useState<PreciousMetalTypeOption[]>(metalTypes ?? []);
  const [localMetalUnits, setLocalMetalUnits] = useState<PreciousMetalUnitOption[]>(metalUnits ?? []);
  const [metalCreateKind, setMetalCreateKind] = useState<"type" | "unit" | null>(null);
  // 赎回页签的可卖克数：口径是 recalc 写入的 PreciousMetalHolding，不和页面另外算一套。
  const [metalHoldings, setMetalHoldings] = useState<MetalHoldingOption[]>([]);
  const [metalHoldingsLoading, setMetalHoldingsLoading] = useState(false);
  const metalAutoFillKeyRef = useRef("");
  const [nameLoading, setNameLoading] = useState(false);
  const [nav, setNav] = useState(initNav);
  const [navLoading, setNavLoading] = useState(false);
  const [navActualDate, setNavActualDate] = useState<string | null>(null);
  const [units, setUnits] = useState(initUnits);
  const [amount, setAmount] = useState(String(initAmount));
  const [feeRate, setFeeRate] = useState(initFeeRate);
  const [arrivalDate, setArrivalDate] = useState(initArrivalDate);
  const [arrivalAmount, setArrivalAmount] = useState(initArrivalAmount);
  const [feeRateEdited, setFeeRateEdited] = useState(false);
  const [fee, setFee] = useState(initFee);
  const [feeEdited, setFeeEdited] = useState(false);
  const redeemTermsRef = useRef({
    mode,
    productType: fixedProductType,
    subtype: initSubtype,
    units: initUnits,
    nav: initNav,
    fee: initFee,
    feeRate: initFeeRate,
    feeRateEdited,
    feeEdited: false,
  });
  redeemTermsRef.current = { mode, productType, subtype, units, nav, fee, feeRate, feeRateEdited, feeEdited };
  /**
   * 是否按「费率 × 金额」重算手续费。
   * 创建模式一律按费率算；编辑模式过去一律不算（保留记录里已保存的手续费），
   * 但记录本身已配置费率（> 0）时费率才是手续费依据 —— 否则改动买入金额后手续费
   * 不跟着走、份额却按费率算，两者对不上（2026-10-16 用户反馈：编辑基金定投记录
   * 改买入金额，手续费与份额都不联动）。
   * 用户当次手填过手续费（feeEdited）时永远不覆盖。
   */
  function shouldRecalculateFeeFromRate(terms: {
    mode: "create" | "edit";
    subtype: FundSubtype;
    productType: ProductType;
    feeEdited: boolean;
    feeRateEdited: boolean;
    feeRate: string;
  }) {
    if (!showFeeFor(terms.subtype, terms.productType) || terms.feeEdited) return false;
    if (terms.mode === "create" || terms.feeRateEdited) return true;
    return p(terms.feeRate) > 0;
  }
  function shouldRecalculateFeeFromRateForCurrentInputs() {
    return shouldRecalculateFeeFromRate({ mode, subtype, productType, feeEdited, feeRateEdited, feeRate });
  }
  function shouldRecalculateFeeFromRateForTerms(terms: typeof redeemTermsRef.current) {
    return shouldRecalculateFeeFromRate(terms);
  }
  const [confirmDays, setConfirmDays] = useState(initConfirmDaysValue);
  const [confirmDaysEdited, setConfirmDaysEdited] = useState(false);
  // 与 confirmDaysEdited 同步的 ref：查询规则的回调里要用最新值判断，
  // 不能把「用户改过 T+N」当作跳过查询的条件（否则锁定状态永远刷不出来）。
  const confirmDaysEditedRef = useRef(false);
  const [arrivalDays, setArrivalDays] = useState(2);
  // 库里已有该 accountId + fundCode 的 T+N 行 → 这里的 T+N 只读，只能改日期
  // （服务端自动写入路径同样只在建行时赋值，之后不再覆盖）。
  const [confirmRuleLocked, setConfirmRuleLocked] = useState(false);
  // 只读态下用户手动改净值/到账日期时，提示「本次修改仅影响本页面」。
  // 不自动消失：只能点浮层上的关闭按钮，或关掉记账窗口时随 portal 一起卸载。
  const [confirmRuleHint, setConfirmRuleHint] = useState<"confirm" | "arrival" | null>(null);
  // 规则查询三态：null = 还没查到 / false = 库里没有该基金的行 / true = 已锁定只读。
  // 改日期时用它判定：只读框显示的必须是库里的 T+N，不能按日期反算。
  const confirmRuleLockedRef = useRef<boolean | null>(null);
  // 查询回来前就改过日期：先挂起，确认「库里没有行」后再补算 T+N。
  const pendingDeriveConfirmRef = useRef<{ val: string; applyDate: string } | null>(null);
  const pendingDeriveArrivalRef = useRef<{ val: string; base: string } | null>(null);
  // 提示浮层的锚点 = 弹窗面板：浮层贴在面板外上方，不参与弹窗布局。
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [editEntryId, setEditEntryId] = useState<string | null>(null);
  const [buyResultStatus, setBuyResultStatus] = useState<BuyResultStatus>(initHasRefund ? "refund" : "normal");
  const [eventEditEntry, setEventEditEntry] = useState<InvestmentEntry | null>(null);
  const [eventLinkedEntries, setEventLinkedEntries] = useState<LinkedCandidateEntry[] | null>(null);
  const [loadedFundAccountData, setLoadedFundAccountData] = useState<LoadedFundAccountData | null>(null);
  const [holdingFundLoading, setHoldingFundLoading] = useState(false);
  const [linkedRefundEntryId, setLinkedRefundEntryId] = useState<string | null>(null);
  const lastNavFetchKey = useRef<string>("");
  const navDebounce = useRef<ReturnType<typeof setTimeout> | null>(null);
  function setNavFromApi(navStr: string) {
    setNav(navStr);
    navEditedRef.current = true;
  }
  const [memo, setMemo] = useState(initMemo);
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>(() =>
    mode === "edit" && entry
      ? (entry.tags as Array<{ id: string }> | undefined)?.map((tag) => tag.id) ?? (entry.tagIds as string[] | undefined) ?? []
      : [],
  );
  const unitsEditedRef = useRef(false);
  const amountEditedRef = useRef(false);
  const navEditedRef = useRef(false);
  // 用户主动改过「退回金额」：此后一律不再按关联退款记录回填，
  // 否则把「买入 200 / 退回 200」改成「不退回」时，清成 0 会被立刻填回 200。
  const refundAmountEditedRef = useRef(false);
  // 「从 entry 重置表单」的幂等守卫：父组件每次渲染都会传新的 entry 对象字面量，
  // 若不做签名去重，用户在弹窗里清空的退回金额会被重置效应反复填回去。
  const lastResetSignatureRef = useRef("");
  // 当前弹窗里正在编辑的记录 id：切换记录时要把「用户改过退回金额」的标记清掉
  const lastResetEntryIdRef = useRef("");
  const [holdingSearch, setHoldingSearch] = useState(initFundCode && initFundName ? `${initFundCode} ${initFundName}` : "");
  const [submitting, setSubmitting] = useState(false);
  // 后台写库被服务端拒绝（对账锁定 / 份额超限 / 余额校验…）时，弹窗带着草稿重开，
  // 原因贴在窗口里，而不是弹一个 alert 让用户重新输一遍。
  const [saveError, setSaveError] = useState<string | null>(null);
  // 程序化重开（保存被拒）时跳过一次「按 entry 回填」，否则用户刚填的值会被旧记录覆盖。
  const reopenWithDraftRef = useRef(false);
  // 异步回调里要判断「窗口此刻是不是已经被用户重新打开了」，用 ref 读实时值（state 会拿到旧闭包）。
  const openStateRef = useRef(false);
  useEffect(() => {
    openStateRef.current = open;
  }, [open]);
  const [nestedEntityType, setNestedEntityType] = useState<"cash-account" | "invest-account" | null>(null);
  // Local copy of nested option data (institutions/groups) so newly created
  // nested entities persist across account-dialog instances within this modal.
  const [nestedFieldData, setNestedFieldData] = useState<NestedFieldData>(nestedFieldDataProp ?? {});
  const dividendAmountRef = useRef<HTMLInputElement>(null);
  const requestIdRef = useRef<string | null>(null);
  const handledInvestmentEditRequestRef = useRef<string | null>(null);
  const pendingFundCodeFetchRef = useRef<string | null>(null);
  const prevSavedDateRef = useRef<string | null>(null);
  // 后台写库期间用户可能已经填下一笔：失败回调靠这个 ref 判断表单是否还停在刚切好的下一笔。
  const applyDateValueRef = useRef(applyDate);
  applyDateValueRef.current = applyDate;
  const editAutoNavEnabledRef = useRef(mode !== "edit");
  const suppressFeeAutoCalcRef = useRef(mode === "edit");
  const [localCashAccountList, setLocalCashAccountList] = useState(cashAccounts ?? []);
  const [localInvestmentAccountList, setLocalInvestmentAccountList] = useState(investmentAccounts ?? []);
  const [localCashSSOptions, setLocalCashSSOptions] = useState(cashAccountSSOptions);
  const [localInvestmentSSOptions, setLocalInvestmentSSOptions] = useState(investmentAccountSSOptions);

  /** 在 advanceRepeatDraft 改动表单之前抓一份「这一笔」的草稿，后台保存失败时填回。 */
  function captureRepeatDraftSnapshot(): InvestmentRepeatDraftSnapshot {
    return {
      applyDate,
      confirmDate,
      confirmDays,
      confirmDaysEdited,
      confirmDaysEditedRef: confirmDaysEditedRef.current,
      nav,
      navActualDate,
      navLoading,
      fee,
      feeEdited,
      memo,
      units,
      arrivalDate,
      arrivalDays,
      prevSavedDate: prevSavedDateRef.current,
      amountEdited: amountEditedRef.current,
      navEdited: navEditedRef.current,
      arrivalDateEdited: arrivalDateEditedRef.current,
      arrivalDaysEdited: arrivalDaysEditedRef.current,
    };
  }

  /** 后台保存失败且用户还没开始改下一笔时，把上一笔草稿填回表单。 */
  function restoreRepeatDraftSnapshot(snapshot: InvestmentRepeatDraftSnapshot) {
    setApplyDate(snapshot.applyDate);
    setConfirmDate(snapshot.confirmDate);
    setConfirmDays(snapshot.confirmDays);
    setConfirmDaysEdited(snapshot.confirmDaysEdited);
    confirmDaysEditedRef.current = snapshot.confirmDaysEditedRef;
    setNav(snapshot.nav);
    setNavActualDate(snapshot.navActualDate);
    setNavLoading(snapshot.navLoading);
    setFee(snapshot.fee);
    setFeeEdited(snapshot.feeEdited);
    setMemo(snapshot.memo);
    setUnits(snapshot.units);
    setArrivalDate(snapshot.arrivalDate);
    setArrivalDays(snapshot.arrivalDays);
    prevSavedDateRef.current = snapshot.prevSavedDate;
    amountEditedRef.current = snapshot.amountEdited;
    navEditedRef.current = snapshot.navEdited;
    arrivalDateEditedRef.current = snapshot.arrivalDateEdited;
    arrivalDaysEditedRef.current = snapshot.arrivalDaysEdited;
  }

  // Keep the local nested option data in sync when the server-provided prop
  // changes (e.g. after a page refresh), without discarding locally created
  // institutions/groups.
  useEffect(() => {
    if (nestedFieldDataProp) setNestedFieldData(nestedFieldDataProp);
  }, [nestedFieldDataProp]);

  const currentEditEntry = mode === "edit" ? (eventEditEntry ?? entry ?? null) : null;

  useEffect(() => {
    if (mode !== "edit") return;
    const key = editInstanceKeyRef.current;
    investmentEditInstances.add(key);
    return () => {
      investmentEditInstances.delete(key);
    };
  }, [mode]);

  function shouldHandleInvestmentEdit(detail: InvestmentEditDetail) {
    if (mode !== "edit") return false;
    // 绑定到单条记录的实例（shell 内编辑）只响应自己那条。
    if (entry?.id) return entry.id === detail.entryId || entry.transactionId === detail.entryId;
    // 同一页面已有绑定记录的 edit 实例时交给它，避免两个弹窗同时弹出。
    if (investmentEditInstances.size > 1) return false;
    // 事件驱动实例（详情页 / 全部收支）不能按「当前选中账户」过滤：
    // 跨账户列表里选中账户与记录所属账户经常不一致，过滤会把编辑事件静默吞掉。
    return true;
  }

  // Linked buy/refund records for display in the edit modal.
  const linkedRecords = useMemo(() => {
    // The detail API supplies the complete cross-account link set. Keep page
    // entries too, but let those complete records win when IDs overlap.
    const candidateById = new Map<string, LinkedCandidateEntry>();
    for (const item of allEntries ?? []) candidateById.set(item.id, item);
    for (const item of eventLinkedEntries ?? []) candidateById.set(item.id, item);
    const candidateEntries = Array.from(candidateById.values());
    if (mode !== "edit" || !currentEditEntry || !candidateEntries || candidateEntries.length === 0) return null;
    const target: RefundLinkableEntry = {
      id: currentEditEntry.id,
      date: currentEditEntry.date,
      fundConfirmDate: currentEditEntry.confirmDate ?? null,
      fundArrivalDate: currentEditEntry.fundArrivalDate ?? null,
      accountId: currentEditEntry.accountId,
      toAccountId: currentEditEntry.toAccountId,
      fundCode: currentEditEntry.fundCode,
      fundSubtype: currentEditEntry.fundSubtype,
      source: currentEditEntry.source,
      amount: currentEditEntry.amount,
      fundSourceEntryId: currentEditEntry.fundSourceEntryId ?? null,
    };
    const allMapped: RefundLinkableEntry[] = candidateEntries.map(e => ({
      id: e.id,
      date: e.date,
      createdAt: e.createdAt,
      fundConfirmDate: e.fundConfirmDate ?? null,
      fundArrivalDate: e.fundArrivalDate ?? null,
      accountId: e.accountId ?? null,
      toAccountId: e.toAccountId ?? null,
      fundCode: e.fundCode,
      fundSubtype: e.fundSubtype,
      source: e.source,
      amount: e.amount ?? 0,
      fundSourceEntryId: e.fundSourceEntryId ?? null,
    }));
    return findLinkedEntries(target, allMapped);
  }, [mode, currentEditEntry, allEntries, eventLinkedEntries]);

  const linkedRefundTotal = useMemo(() => {
    if (mode !== "edit" || !linkedRecords || linkedRecords.linkedRefunds.length === 0) return 0;
    return linkedRecords.linkedRefunds.reduce((sum, r) => sum + Math.abs(r.amount), 0);
  }, [mode, linkedRecords]);

  const firstLinkedRefund = useMemo(() => {
    if (mode !== "edit" || !linkedRecords || linkedRecords.linkedRefunds.length === 0) return null;
    return linkedRecords.linkedRefunds[0] ?? null;
  }, [mode, linkedRecords]);

  useEffect(() => {
    if (mode !== "edit" || !open || subtype !== "buy" || linkedRefundTotal <= 0) return;
    // 用户自己改过退回金额（典型：把「买入 200 / 退回 200」改成不退回，清成 0）：
    // 这里不能再按关联退款记录回填，也不能把状态翻回「有退回」。
    if (refundAmountEditedRef.current) return;
    setBuyResultStatus("refund");
    if (firstLinkedRefund && !linkedRefundEntryId) setLinkedRefundEntryId(firstLinkedRefund.id);
    if (p(arrivalAmount) === 0) setArrivalAmount(linkedRefundTotal.toFixed(2));
    const firstRefundDate = firstLinkedRefund?.fundArrivalDate ?? firstLinkedRefund?.date;
    if (firstRefundDate && !arrivalDateEditedRef.current) setArrivalDate(normalizeYmd(firstRefundDate));
  }, [mode, open, subtype, linkedRefundTotal, firstLinkedRefund, linkedRefundEntryId, arrivalAmount]);

  useEffect(() => {
    if (mode !== "edit" || !open || !editEntryId) return;
    const controller = new AbortController();
    fetch(`/api/v1/transactions/detail?id=${encodeURIComponent(editEntryId)}`, { signal: controller.signal })
      .then((r) => r.json())
      .then((d) => {
        const candidates = d?.data?.linkedCandidateEntries;
        if (Array.isArray(candidates)) setEventLinkedEntries(candidates);
      })
      .catch((err) => {
        if (err?.name !== "AbortError") console.error("Load linked fund records failed:", err);
      });
    return () => controller.abort();
  }, [mode, open, editEntryId]);

  const flatCashAccountOptions = useMemo<SmartSelectOption[]>(
    () => localCashAccountList.map((account) => ({ id: account.id, label: account.label })),
    [localCashAccountList],
  );
  const investmentAccountMatchesProductType = (account: AccountOption) => {
    if (productType === "metal") return account.investProductType === "metal";
    if (productType === "wealth") return account.investProductType === "wealth" || account.investProductType === "advisor";
    if (productType === "bond") return account.investProductType === "bond";
    if (productType === "deposit") return account.investProductType === "deposit" || account.kind === "deposit";
    if (productType === "fund" || productType === "money") {
      // 存款账户（kind=deposit 或历史的 investProductType=deposit）不是基金账户。
      // 它的 investProductType 一般是空的，会被下面的「无类型放行」漏进来。
      if (isDepositAccount(account)) return false;
      // 开放式基金看净值、货基看每万份收益，是两套口径，账户不能互串；
      // 产品类型缺失的历史纯投资账户两类都放行，否则老数据会从下拉里消失。
      return !account.investProductType || account.investProductType === productType;
    }
    return true;
  };
  const productInvestmentAccountList = useMemo(
    () => localInvestmentAccountList.filter(investmentAccountMatchesProductType),
    [localInvestmentAccountList, productType],
  );
  const productInvestmentAccountIds = useMemo(
    () => new Set(productInvestmentAccountList.map((account) => account.id)),
    [productInvestmentAccountList],
  );
  const selectedCashInstitutionId = useMemo(
    () => localCashAccountList.find((account) => account.id === cashAccountId)?.institutionId ?? null,
    [localCashAccountList, cashAccountId],
  );
  const currentInvestmentAccountOption = useMemo(
    () => localInvestmentAccountList.find((account) => account.id === toAccountId) ?? null,
    [localInvestmentAccountList, toAccountId],
  );
  const productInvestmentSSOptions = useMemo(
    () => (localInvestmentSSOptions ?? []).filter((option) => option.isHeader || productInvestmentAccountIds.has(option.id)),
    [localInvestmentSSOptions, productInvestmentAccountIds],
  );
  const flatProductInvestmentAccountOptions = useMemo<SmartSelectOption[]>(
    () => productInvestmentAccountList.map((account) => ({ id: account.id, label: account.label })),
    [productInvestmentAccountList],
  );
  const metalTypeOptions = useMemo<SmartSelectOption[]>(
    () => localMetalTypes.map((item) => {
      // 系统内置行跟外汇内置币种一样走 i18n 名称，自建行显示用户填的名称。
      const key = `investForm.metal.systemType.${item.code.toLowerCase()}`;
      const label = translate(language, key);
      return {
        id: item.id,
        label: label === key ? item.name : label,
        subLabel: [item.shortName?.trim(), item.code].filter(Boolean).join(" · "),
      };
    }),
    [localMetalTypes, language],
  );
  const metalUnitOptions = useMemo<SmartSelectOption[]>(
    () => localMetalUnits.map((item) => {
      const key = `investForm.metal.systemUnit.${item.code.toLowerCase()}`;
      const label = translate(language, key);
      const name = label === key ? item.name : label;
      return {
        id: item.id,
        label: item.symbol ? `${name} (${item.symbol})` : name,
        subLabel: item.code,
      };
    }),
    [localMetalUnits, language],
  );
  const {
    ownerFilterLabel: cashOwnerFilterLabel,
    cycleOwnerFilter: cycleCashOwnerFilter,
    filteredOptions: cashAccountSSFiltered,
  } = useAccountSSFilter(localCashSSOptions);
  const {
    ownerFilterLabel: investmentOwnerFilterLabel,
    cycleOwnerFilter: cycleInvestmentOwnerFilter,
    filteredOptions: investmentAccountSSFiltered,
  } = useAccountSSFilter(productInvestmentSSOptions);
  const accountUsage = useAccountUsage();
  const visibleCashAccountOptions = sortByAccountUsage(localCashSSOptions ? (cashAccountSSFiltered ?? localCashSSOptions) : flatCashAccountOptions, accountUsage);
  const visibleInvestmentAccountOptions = sortByAccountUsage(productInvestmentSSOptions.length > 0 ? (investmentAccountSSFiltered ?? productInvestmentSSOptions) : flatProductInvestmentAccountOptions, accountUsage);
  const cashCycleAction = localCashSSOptions?.some((option) => option.isHeader)
    ? {
        onClick: cycleCashOwnerFilter,
        title: t("investForm.ownerFilter.title", { label: cashOwnerFilterLabel }),
        ariaLabel: t("investForm.ownerFilter.ariaLabel", { label: cashOwnerFilterLabel }),
        icon: <Repeat className="h-3.5 w-3.5" />,
      }
    : undefined;
  const investmentCycleAction = productInvestmentSSOptions.some((option) => option.isHeader)
    ? {
        onClick: cycleInvestmentOwnerFilter,
        title: t("investForm.ownerFilter.title", { label: investmentOwnerFilterLabel }),
        ariaLabel: t("investForm.ownerFilter.ariaLabel", { label: investmentOwnerFilterLabel }),
        icon: <Repeat className="h-3.5 w-3.5" />,
      }
    : undefined;

  useEffect(() => {
    setLocalCashAccountList(cashAccounts ?? []);
  }, [cashAccounts]);

  useEffect(() => {
    setLocalInvestmentAccountList(investmentAccounts ?? []);
  }, [investmentAccounts]);

  useEffect(() => {
    setLocalCashSSOptions(cashAccountSSOptions);
  }, [cashAccountSSOptions]);

  useEffect(() => {
    setLocalInvestmentSSOptions(investmentAccountSSOptions);
  }, [investmentAccountSSOptions]);

  useEffect(() => {
    setLocalMetalTypes(metalTypes ?? []);
  }, [metalTypes]);

  useEffect(() => {
    setLocalMetalUnits(metalUnits ?? []);
  }, [metalUnits]);

  // 其它弹窗实例（首页 / FundShell）新建字典时同步补齐本实例的下拉。
  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<MetalDictionaryCreatedDetail>).detail;
      if (!detail?.item?.id) return;
      if (detail.kind === "type") {
        const item = detail.item;
        setLocalMetalTypes((prev) => (prev.some((row) => row.id === item.id) ? prev : [...prev, item]));
      } else {
        const item = detail.item;
        setLocalMetalUnits((prev) => (prev.some((row) => row.id === item.id) ? prev : [...prev, item]));
      }
    };
    window.addEventListener(METAL_DICTIONARY_CREATED_EVENT, handler);
    return () => window.removeEventListener(METAL_DICTIONARY_CREATED_EVENT, handler);
  }, []);

  useEffect(() => {
    if (!open) return;
    if (toAccountId && productInvestmentAccountIds.has(toAccountId)) return;
    if (mode === "edit" && toAccountId) return;
    if (investmentAccountTouchedRef.current) return;
    const fallbackAccountId = productInvestmentAccountList[0]?.id ?? "";
    if (fallbackAccountId) setToAccountId(fallbackAccountId);
  }, [mode, open, productInvestmentAccountIds, productInvestmentAccountList, toAccountId]);

  useEffect(() => {
    if (mode !== "create" || !open) return;
    if (!isBuyLike(subtype) || isDividend(subtype)) return;
    if (!selectedCashInstitutionId) return;
    if (investmentAccountTouchedRef.current) return;
    if (currentInvestmentAccountOption?.institutionId === selectedCashInstitutionId) return;
    // 同机构账户只是便利默认值，不能把开放式基金账户塞进货币基金窗口（反之亦然）：
    // 基金/货基必须再核对 investProductType，别的一律保持原样。
    const sameInstitutionAccount = productInvestmentAccountList.find(
      (account) =>
        account.institutionId &&
        account.institutionId === selectedCashInstitutionId &&
        (productType === "fund" || productType === "money"
          ? account.investProductType === productType
          : true),
    );
    if (!sameInstitutionAccount) return;
    setToAccountId(sameInstitutionAccount.id);
  }, [
    currentInvestmentAccountOption?.institutionId,
    mode,
    open,
    productInvestmentAccountList,
    productType,
    selectedCashInstitutionId,
    subtype,
  ]);

  useEffect(() => {
    if (productType !== "metal") return;
    if (!metalTypeId && localMetalTypes[0]) applyMetalType(localMetalTypes[0].id);
    if (!metalUnitId && localMetalUnits[0]) setMetalUnitId(localMetalUnits[0].id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [productType, localMetalTypes, localMetalUnits]);

  // 赎回页签要显示「可用 X 克」并挡住超卖，所以按当前贵金属账户取一次账面持仓。
  // 贵金属保存不重渲染当前路由，弹窗自己取，别指望页面 props 会刷新。
  useEffect(() => {
    if (productType !== "metal" || mode === "edit" || !open || !isRedeemLike(subtype) || !toAccountId) {
      setMetalHoldings([]);
      return;
    }
    let cancelled = false;
    setMetalHoldingsLoading(true);
    fetch(`/api/v1/precious-metals/holdings?accountId=${encodeURIComponent(toAccountId)}`)
      .then((res) => res.json())
      .then((data) => {
        if (cancelled) return;
        setMetalHoldings(data?.ok && Array.isArray(data.holdings) ? (data.holdings as MetalHoldingOption[]) : []);
      })
      .catch(() => {
        if (!cancelled) setMetalHoldings([]);
      })
      .finally(() => {
        if (!cancelled) setMetalHoldingsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [productType, mode, open, subtype, toAccountId]);

  const metalAvailable = productType === "metal" && isRedeemLike(subtype) && metalTypeId && metalUnitId
    ? metalHoldings.find((row) => row.accountId === toAccountId && row.metalTypeId === metalTypeId && row.metalUnitId === metalUnitId) ?? null
    : null;

  // 选中品种/单位后带出全部可卖克数；用户改过克数就保留，与基金赎回同一套规则。
  useEffect(() => {
    if (!metalAvailable || mode === "edit" || unitsEditedRef.current) return;
    const key = `${metalAvailable.accountId}:${metalAvailable.metalTypeId}:${metalAvailable.metalUnitId}`;
    if (metalAutoFillKeyRef.current === key) return;
    metalAutoFillKeyRef.current = key;
    setUnits(formatUnits(metalAvailable.quantity));
  }, [metalAvailable?.accountId, metalAvailable?.metalTypeId, metalAvailable?.metalUnitId, metalAvailable?.quantity, mode]);

  function selectCashAccount(id: string) {
    cashAccountTouchedRef.current = true;
    cashAccountAutoRef.current = false;
    setCashAccountId(id);
  }

  function renderCashAccountSelect(placeholder = t("investForm.selectCashAccount")) {
    if (openingMode) return null;
    return (
      <SmartSelect
        mode="single"
        value={cashAccountId}
        onChange={selectCashAccount}
        options={visibleCashAccountOptions}
        placeholder={placeholder}
        onCreateClick={() => setNestedEntityType("cash-account")}
        createLabel={t("settings.accounts.add")}
        cycleAction={cashCycleAction}
        behavior={{
          hierarchy: "auto",
          search: "auto",
          clearable: true,
        }}
      />
    );
  }

  function renderInvestmentAccountSelect(placeholder = t("investForm.selectAccount")) {
    return (
      <SmartSelect
        mode="single"
        value={toAccountId}
        onChange={(id) => {
          investmentAccountTouchedRef.current = true;
          setToAccountId(id);
        }}
        options={visibleInvestmentAccountOptions}
        placeholder={placeholder}
        onCreateClick={() => setNestedEntityType("invest-account")}
        createLabel={t("settings.accounts.add")}
        cycleAction={investmentCycleAction}
        behavior={{
          hierarchy: "auto",
          search: "auto",
          clearable: true,
        }}
      />
    );
  }

  function handleMetalDictionaryCreated(kind: "type" | "unit", item: MetalDictionaryItem) {
    setMetalCreateKind(null);
    window.dispatchEvent(
      new CustomEvent<MetalDictionaryCreatedDetail>(METAL_DICTIONARY_CREATED_EVENT, { detail: { kind, item } }),
    );
    if (kind === "type") applyMetalType(item.id, item);
    else setMetalUnitId(item.id);
  }

  function renderMetalFields() {
    if (isMetalExtractEdit) {
      const typeLabel =
        entry?.metalTypeName || metalTypeOptions.find((option) => option.id === metalTypeId)?.label || "";
      const unitLabel =
        entry?.metalUnitName || metalUnitOptions.find((option) => option.id === metalUnitId)?.label || "";
      return (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <div className="text-xs font-medium text-slate-600">{t("investForm.metalType")}</div>
            <input value={typeLabel} readOnly className="form-input bg-slate-50 text-slate-700" />
          </div>
          <div className="space-y-1">
            <div className="text-xs font-medium text-slate-600">{t("investForm.unit")}</div>
            <input value={unitLabel} readOnly className="form-input bg-slate-50 text-slate-700" />
          </div>
          <div className="text-xs text-slate-500 sm:col-span-2">{t("metalExtract.editQuantityOnlyHint")}</div>
        </div>
      );
    }
    return (
      <>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <div className="text-xs font-medium text-slate-600">{t("investForm.metalType")}</div>
            <SmartSelect
              mode="single"
              value={metalTypeId}
              onChange={applyMetalType}
              options={metalTypeOptions}
              placeholder={t("investForm.selectMetalType")}
              onCreateClick={() => setMetalCreateKind("type")}
              createLabel={t("investForm.metal.addType")}
              searchable
            />
          </div>
          <div className="space-y-1">
            <div className="text-xs font-medium text-slate-600">{t("investForm.unit")}</div>
            <SmartSelect
              mode="single"
              value={metalUnitId}
              onChange={setMetalUnitId}
              options={metalUnitOptions}
              placeholder={t("investForm.selectUnit")}
              onCreateClick={() => setMetalCreateKind("unit")}
              createLabel={t("investForm.metal.addUnit")}
              searchable
            />
          </div>
        </div>
        {metalCreateKind ? (
          <MetalDictionaryCreateModal
            kind={metalCreateKind}
            onClose={() => setMetalCreateKind(null)}
            onCreated={(item) => handleMetalDictionaryCreated(metalCreateKind, item)}
          />
        ) : null}
      </>
    );
  }

  function handleNestedAccountCreated(id: string, name: string, extra?: { kind?: string }) {
    const kind = extra?.kind || (nestedEntityType === "cash-account" ? "bank_debit" : "investment");
    const nextOption: SmartSelectOption = {
      id,
      label: name,
      subLabel: t(`account.kind.${kind}`),
    };
    if (nestedEntityType === "cash-account") {
      setLocalCashAccountList((prev) => [...prev, { id, label: name }]);
      setLocalCashSSOptions((prev) => (prev ? [...prev, nextOption] : [nextOption]));
      selectCashAccount(id);
    } else if (nestedEntityType === "invest-account") {
      setLocalInvestmentAccountList((prev) => [...prev, { id, label: name, kind, investProductType: productType }]);
      setLocalInvestmentSSOptions((prev) => (prev ? [...prev, nextOption] : [nextOption]));
      investmentAccountTouchedRef.current = true;
      setToAccountId(id);
    }
    setNestedEntityType(null);
  }

  // Called when a nested institution/group is created inside an account dialog.
  // Keep the shared nested option data fresh so subsequent account dialogs
  // (e.g. the cash-account dialog) can select the newly created entity.
  function handleNestedOptionCreated(id: string, name: string, extra?: { kind?: string; type?: string }) {
    setNestedFieldData((prev) => {
      if (extra?.type !== undefined) {
        const existing = prev.institutionId ?? [];
        if (existing.some((item) => item.id === id)) return prev;
        return { ...prev, institutionId: [...existing, { id, name, type: extra.type }] };
      }
      const existing = prev.groupId ?? [];
      if (existing.some((item) => item.id === id)) return prev;
      return { ...prev, groupId: [...existing, { id, name }] };
    });
  }

  function applyMetalType(nextId: string, fallback?: MetalDictionaryItem) {
    setMetalTypeId(nextId);
    const selected = fallback ?? localMetalTypes.find((item) => item.id === nextId);
    setFundCode(selected?.id ?? "");
    setFundName(selected?.name ?? "");
    setHoldingSearch(selected ? `${selected.name} ${selected.code}` : "");
  }

  function selectedMetalType() {
    return localMetalTypes.find((item) => item.id === metalTypeId) ?? null;
  }

  function selectedMetalUnit() {
    return localMetalUnits.find((item) => item.id === metalUnitId) ?? null;
  }

  function enableEditAutoNav() {
    if (mode === "edit") editAutoNavEnabledRef.current = true;
  }

  function clearUnavailableNav() {
    lastNavFetchKey.current = "";
    setNav("");
    setNavActualDate(null);
    navEditedRef.current = false;
    if (isBuyLike(subtype)) {
      setUnits("");
      unitsEditedRef.current = false;
    }
  }

  function changeApplyDate(val: string) {
    enableEditAutoNav();
    clearUnavailableNav();
    setApplyDate(val);
  }

  // 锁定后用户手动改确认/到账日期只影响这笔记录：弹浮层提示，等用户点关闭按钮（不自动消失）。
  function showConfirmRuleHint(field: "confirm" | "arrival") {
    setConfirmRuleHint(field);
  }

  // 用户改日期时锁定状态可能还在路上（查询未返回）：先记下，规则回来确认已锁定再补提示，
  // 否则「刚打开弹窗就改日期」会静默无提示。
  const pendingConfirmHintRef = useRef<"confirm" | "arrival" | null>(null);
  function flashLockedConfirmRuleHint(field: "confirm" | "arrival") {
    // 结论已知且未锁定：库里没有该基金的 T+N，这次是在建规则，不提示。
    if (confirmRuleLockedRef.current === false) {
      pendingConfirmHintRef.current = null;
      return;
    }
    if (confirmRuleLockedRef.current === true) {
      pendingConfirmHintRef.current = null;
      showConfirmRuleHint(field);
      return;
    }
    // 还没拿到「库里是否有该基金」的答案：先挂起，等查询回来再决定是否提示。
    pendingConfirmHintRef.current = field;
  }

  // 「用户在本页改过 T+N / 日期」：state 用于写库判定，ref 供查询回调读最新值。
  function markConfirmDaysEdited() {
    confirmDaysEditedRef.current = true;
    setConfirmDaysEdited(true);
  }

  function clearConfirmDaysEdited() {
    confirmDaysEditedRef.current = false;
    setConfirmDaysEdited(false);
  }

  /** 锁定结论落地：ref 供事件回调在「查询竞态期」判定，state 供渲染（禁用输入框）。 */
  function applyConfirmRuleState(locked: boolean) {
    confirmRuleLockedRef.current = locked;
    setConfirmRuleLocked(locked);
  }

  /**
   * 库里还没有该基金行（首次赋值场景）：用「申请日 → 净值日」的交易日差推 T+N。
   * 休市日来回换算不一致时只保留日期，不改 T+N。
   */
  function deriveConfirmDaysFromConfirmDate(val: string, applyDateYmd: string = applyDate) {
    if (!val || !applyDateYmd) return;
    const diff = countTradingDaysUtc(applyDateYmd, val, "cn_fund");
    if (diff != null && addFundTradingDays(applyDateYmd, diff) === val) {
      setConfirmDays(diff);
      markConfirmDaysEdited();
    }
  }

  /** 同理：库里没有行时，用「净值日 → 到账日」的交易日差推 arrivalDays。 */
  function deriveArrivalDaysFromArrivalDate(val: string, baseDateYmd: string = confirmDate || applyDate) {
    if (!val || !baseDateYmd) return;
    const diff = countTradingDaysUtc(baseDateYmd, val, "cn_fund");
    if (diff != null) setArrivalDays(diff);
  }

  function changeConfirmDate(val: string) {
    enableEditAutoNav();
    clearUnavailableNav();
    setConfirmDate(val);
    flashLockedConfirmRuleHint("confirm");
    // 库里已写死 T+N → 只读框显示库里的值，改净值日期一律不动它（不再按日期反算）。
    // 还没查到结论时也不能赌：先挂起，等规则回来说「库里没有行」再补算。
    if (confirmRuleLockedRef.current !== false) {
      if (confirmRuleLockedRef.current === null) {
        pendingDeriveConfirmRef.current = { val, applyDate };
      }
      return;
    }
    deriveConfirmDaysFromConfirmDate(val);
  }

  function changeFundCode(val: string) {
    enableEditAutoNav();
    clearUnavailableNav();
    setFundCode(val);
  }

  // Reset edit form state from the resolved edit detail, not the stale row snapshot.
  useEffect(() => {
    if (!open || mode !== "edit" || !currentEditEntry) return;
    const editEntry = currentEditEntry;
    // 同一份 entry 内容只重置一次：父组件重渲染带来的新对象不应该抹掉用户正在输入的值
    // （典型表现：把「买入 200 / 退回 200」清成 0 后又被填回 200）。
    const resetSignature = [
      editEntry.id,
      editEntry.fundSubtype,
      editEntry.fundCode,
      editEntry.fundNav,
      editEntry.fundUnits,
      editEntry.amount,
      editEntry.date,
      editEntry.confirmDate,
      editEntry.fundArrivalDate,
      editEntry.fundArrivalAmount,
      editEntry.refundAmount,
      editEntry.source,
      editEntry.accountId,
      editEntry.toAccountId,
      editEntry.fundFee,
    ].join("|");
    if (lastResetSignatureRef.current === resetSignature) return;
    lastResetSignatureRef.current = resetSignature;
    setOpeningMode(editEntry.source === "opening");
    // 保存被服务端拒绝后带着草稿重开：只记下签名，不回填旧值。
    if (reopenWithDraftRef.current) {
      reopenWithDraftRef.current = false;
      return;
    }
    if (lastResetEntryIdRef.current !== String(editEntry.id ?? "")) {
      lastResetEntryIdRef.current = String(editEntry.id ?? "");
      refundAmountEditedRef.current = false;
    }
    const nextSubtype: FundSubtype =
      editEntry.fundSubtype === "buy_failed" && editEntry.source === "regular_invest_refund"
        ? "buy"
        : editEntry.fundSubtype === "buy" && editEntry.source === "dividend"
          ? "dividend_reinvest"
          : editEntry.fundSubtype && KNOWN_SUBTYPES.has(editEntry.fundSubtype as FundSubtype)
            ? editEntry.fundSubtype as FundSubtype
            : editEntry.amount < 0
              ? "buy"
              : "redeem";
    const nextCashReceivingEntry = isRedeemLike(nextSubtype) || nextSubtype === "dividend_cash";
    const nextConfirmDays =
      inferNonNegativeDays(editEntry.date, editEntry.confirmDate ?? null)
      ?? (typeof initConfirmDays === "number" ? initConfirmDays : Number(initConfirmDays) || 0);
    const nextArrivalDate = editEntry.fundArrivalDate ?? (() => {
      const dt = editEntry.date;
      if ((nextSubtype === "dividend_cash" || nextSubtype === "dividend_reinvest") && dt && nextConfirmDays >= 0) {
        return addFundTradingDays(dt, nextConfirmDays);
      }
      return "";
    })();
    const nextRefundAmount = editEntry.fundSubtype === "buy" ? Math.max(0, Number(editEntry.refundAmount) || 0) : 0;
    const nextArrivalAmount =
      editEntry.fundSubtype === "buy" && nextRefundAmount > 0
        ? formatAmountDraft(nextRefundAmount)
        : editEntry.fundArrivalAmount != null
          ? formatAmountDraft(editEntry.fundArrivalAmount)
          : "";
    const nextDisplayUnits = editEntry.displayFundUnits ?? editEntry.fundUnits;
    const nextCashAccountId = nextCashReceivingEntry ? (editEntry.toAccountId ?? "") : (editEntry.accountId ?? "");
    const nextToAccountId = nextCashReceivingEntry ? (editEntry.accountId ?? defaultAccountId) : (editEntry.toAccountId ?? defaultAccountId);

    setSubtype(nextSubtype);
    setApplyDate(editEntry.date);
    setConfirmDate(editEntry.confirmDate ?? "");
    setCashAccountId(nextCashAccountId ?? "");
    setToAccountId(nextToAccountId ?? defaultAccountId);
    setFundCode(editEntry.fundCode ?? "");
    setFundName(editEntry.fundName ?? editEntry.fundCode ?? "");
    setMetalTypeId(editEntry.metalTypeId ?? (editEntry.fundProductType === "metal" ? editEntry.fundCode ?? "" : ""));
    setMetalUnitId(editEntry.metalUnitId ?? "");
    // 提取实物明细没有净值字段，单价显示当天结转的平均单位成本（金额 = 克数 × 该单价）。
    setNav(
      editEntry.fundNav != null
        ? String(editEntry.fundNav)
        : editEntry.source === "metal_extract" && editEntry.metalUnitPrice != null
          ? String(editEntry.metalUnitPrice)
          : "",
    );
    setUnits(nextDisplayUnits != null ? formatFundUnitsValue(Number(nextDisplayUnits), fundUnitsDecimals) : "");
    setAmount(formatAmountDraft(Math.abs(Number(editEntry.amount) || 0)));
    setFeeRate(String(editEntry.feeRate ?? defaults?.feeRate ?? "0"));
    setFee(editEntry.fundFee != null ? formatAmountDraft(editEntry.fundFee) : "");
    setFeeEdited(false);
    setFeeRateEdited(false);
    setConfirmDays(nextConfirmDays);
    clearConfirmDaysEdited();
    // 重新载入一条记录：T+N 是否只读等这次规则查询的结论，别沿用上一条的。
    confirmRuleLockedRef.current = null;
    setConfirmRuleLocked(false);
    pendingDeriveConfirmRef.current = null;
    pendingDeriveArrivalRef.current = null;
    setMemo(editEntry.memo ?? editEntry.note ?? "");
    setSelectedTagIds(
      Array.isArray(editEntry.tags)
        ? editEntry.tags.map((tag: { id?: string; tagId?: string }) => tag.id ?? tag.tagId ?? "").filter(Boolean)
        : Array.isArray(editEntry.tagIds)
          ? editEntry.tagIds.filter((id: string) => !!id)
          : [],
    );
    // 用户已经在弹窗里改过退回金额（含清空为 0）时，重新载入的 entry 不能把它填回去
    const keepUserRefund = refundAmountEditedRef.current;
    setArrivalDate(nextArrivalDate);
    if (!keepUserRefund) setArrivalAmount(nextArrivalAmount);
    unitsEditedRef.current = false;
    amountEditedRef.current = false;
    navEditedRef.current = false;
    refundAmountEditedRef.current = keepUserRefund;
    arrivalDateEditedRef.current = false;
    arrivalDaysEditedRef.current = false;
    lastNavFetchKey.current = "";
    editAutoNavEnabledRef.current = false;
    suppressFeeAutoCalcRef.current = true;
    cashAccountTouchedRef.current = false;
    cashAccountAutoRef.current = false;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, mode, currentEditEntry, defaultAccountId, defaults?.feeRate, fundUnitsDecimals, initConfirmDays]);

  // 关闭后清掉重置签名与「用户改过退回金额」标记，下次打开同一笔记录时仍会按 entry 重新载入
  useEffect(() => {
    if (open) return;
    lastResetSignatureRef.current = "";
    refundAmountEditedRef.current = false;
    setSaveError(null);
    // 关闭后不留悬而未决的提示状态，避免下次打开被上一轮的编辑带出来。
    pendingConfirmHintRef.current = null;
    pendingDeriveConfirmRef.current = null;
    pendingDeriveArrivalRef.current = null;
    confirmRuleLockedRef.current = null;
    setConfirmRuleHint(null);
  }, [open]);

  // Fetch fund name/rate/confirmDays when AI sets a fund code
  useEffect(() => {
    if (!pendingFundCodeFetchRef.current || !open) return;
    const code = pendingFundCodeFetchRef.current;
    pendingFundCodeFetchRef.current = null;

    setNameLoading(true);
    fetch(`/api/v1/fund/name?code=${encodeURIComponent(code)}`)
      .then(r => r.json())
      .then(d => { if (d.ok && d.name) setFundName(d.name); })
      .catch(() => {})
      .finally(() => setNameLoading(false));

    fetch(`/api/v1/fund/confirm-days?accountId=${encodeURIComponent(toAccountId)}&fundCode=${encodeURIComponent(code)}`)
      .then(r => r.json())
      .then(d => {
        if (!d.ok) return;
        // 有行即只读：T+N 已记录就不能在交易表单里改，只能改日期。
        const locked = Boolean(d.exists ?? d.manualOverride);
        applyConfirmRuleState(locked);
        if (locked) {
          // 只读框显示库里的值：覆盖本页任何反算结果。
          if (d.days != null) setConfirmDays(d.days);
          if (d.arrivalDays != null) setArrivalDays(d.arrivalDays);
          clearConfirmDaysEdited();
          return;
        }
        if (confirmDaysEditedRef.current || d.days == null) return;
        setConfirmDays(d.days);
        if (d.arrivalDays != null) setArrivalDays(d.arrivalDays);
      })
      .catch(() => {});
    if (mode === "create") {
      fetch(`/api/v1/fund/fee-rate?accountId=${encodeURIComponent(toAccountId)}&fundCode=${encodeURIComponent(code)}&feeType=${isRedeemLike(subtype) ? "redeem" : "buy"}`)
        .then(r => r.json())
        .then(d => {
          if (!d.ok || d.rate == null) return;
          const nextRate = String(d.rate);
          setFeeRate(prev => prev === nextRate ? prev : nextRate);
        })
        .catch(() => {});
    }
  }, [open, toAccountId, subtype]);


  // When the AI panel triggers a new entry, auto-fill the recognized fund info.
  useEffect(() => {
    if (mode !== "create") return;

    function onOpenFromAi(ev: Event) {
      const detail = (ev as CustomEvent<{
        requestId: string;
        item?: {
          type?: string;
          date?: string;
          amount?: number;
          account?: string;
          fromAccount?: string;
          toAccount?: string;
          category?: string;
          counterparty?: string;
          remark?: string;
          rawText?: string;
        };
      }>).detail;
      if (!detail?.requestId || !detail.item) return;
      // Only handle investment types
      if (detail.item.type !== "investment") return;

      requestIdRef.current = detail.requestId;

      // Extract a 6-digit fund code from the category or counterparty.
      const catCode = (detail.item.category ?? "").match(/\b(\d{6})\b/)?.[1];
      const cptyCode = (detail.item.counterparty ?? "").match(/\b(\d{6})\b/)?.[1];
      const fundCodeFromAi = catCode || cptyCode || "";

      const amt = detail.item.amount ?? 0;
      const aiDate = detail.item.date ?? today;
      const note = (detail.item.remark ?? detail.item.rawText ?? "").trim();
      const isRedeem = /赎回|卖出/.test(note + detail.item.rawText);
      const isDivCash = /现金红利/.test(note + detail.item.rawText);

      // Reset form first, then populate
      resetForCreate();
      if (isDivCash) {
        setSubtype("dividend_cash");
        setArrivalDate(aiDate);
      } else if (isRedeem) {
        setSubtype("redeem");
        setApplyDate(aiDate);
        setArrivalDate(aiDate);
      } else {
        setSubtype("buy");
        setApplyDate(aiDate);
      }
      arrivalDateEditedRef.current = false;
      arrivalDaysEditedRef.current = false;

      if (fundCodeFromAi) {
        setFundCode(fundCodeFromAi);
        pendingFundCodeFetchRef.current = fundCodeFromAi;
      }
      if (amt > 0) setAmount(formatAmountDraft(amt));
      if (note) setMemo(note);

      setOpen(true);
    }

    window.addEventListener("mmh:create-transaction:open", onOpenFromAi as EventListener);
    return () => window.removeEventListener("mmh:create-transaction:open", onOpenFromAi as EventListener);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, defaultAccountId, today, defaults]);

  useEffect(() => {
    if (mode !== "create") return;
    if (!listenCreateEvents) return;

    function onOpenFromCreate(ev: Event) {
      const detail = (ev as CustomEvent<OpenInvestmentCreateDetail>).detail;
      if (!detail?.requestId) return;

      requestIdRef.current = detail.requestId;
      resetForCreate(false, { preferDefaults: true });
      setConversionEntry(isEntryConversionRequest(detail.requestId));
      setOpeningMode(Boolean(detail.opening));
      if (detail.opening) {
        setSubtype("buy");
        setCashAccountId("");
      }
      const explicitProductType: ProductType | null =
        detail.defaultProductType && ["fund", "money", "wealth", "deposit", "metal"].includes(detail.defaultProductType)
          ? (detail.defaultProductType as ProductType)
          : null;
      const requestedProductType: ProductType = explicitProductType ?? fixedProductType;
      // 菜单显式点选的产品类型与页面选中账户的锁定类型冲突时，以菜单为准：
      // 解除锁定、清空账户，让下面按新类型的账户列表重选，不把开放式基金记进货基窗口。
      const typeConflict = Boolean(
        explicitProductType && accountLockedProductType && explicitProductType !== accountLockedProductType,
      );
      setLockedProductType(typeConflict ? null : accountLockedProductType);
      setProductType(typeConflict ? (explicitProductType as ProductType) : (accountLockedProductType ?? requestedProductType));
      // 「提取实物」入口直接打开同一个贵金属窗口的提取实物页签，而不是另弹一个窗。
      const wantsMetalExtract = requestedProductType === "metal" && detail.defaultSubtype === "metal_extract";
      setMetalExtractTab(wantsMetalExtract);
      // 转换「流入交易」：同一笔钱进来对应的是赎回页签，不是买入。
      if (!wantsMetalExtract && detail.defaultSubtype === "redeem") setSubtype("redeem");
      setMetalExtractPreference({
        metalTypeId: detail.defaultMetalTypeId ?? undefined,
        metalUnitId: detail.defaultMetalUnitId ?? undefined,
      });
      if (requestedProductType === "metal") {
        const nextType = localMetalTypes[0] ?? null;
        const nextUnit = localMetalUnits[0] ?? null;
        if (nextType) {
          setMetalTypeId(nextType.id);
          setFundCode(nextType.id);
          setFundName(nextType.name);
          setHoldingSearch(`${nextType.name} ${nextType.code}`);
        }
        if (nextUnit) setMetalUnitId(nextUnit.id);
      }
      if (detail.defaultDate) setApplyDate(detail.defaultDate);
      if (typeof detail.defaultAmount === "number" && detail.defaultAmount > 0) {
        // 转换带进来的金额属于这笔交易：赎回页签不要再按份额×净值重算它。
        amountEditedRef.current = true;
        setAmount(formatAmountDraft(detail.defaultAmount));
      }
      if (typeof detail.defaultMemo === "string" && detail.defaultMemo.trim()) {
        setMemo(detail.defaultMemo.trim());
      }
      // 菜单显式点选了产品类型时，带过来的账户必须同类（开放式基金账户不能接进货币基金窗口）：
      // 换成本类型账户，一个都没有才清空，交给下面的自动选中兜底。
      const sameTypeAccount = explicitProductType
        ? localInvestmentAccountList.find((item) => item.investProductType === explicitProductType)
        : undefined;
      const defaultAccountId = "defaultAccountId" in detail ? detail.defaultAccountId ?? "" : null;
      const defaultAccountType = defaultAccountId
        ? localInvestmentAccountList.find((item) => item.id === defaultAccountId)?.investProductType ?? ""
        : "";
      const defaultAccountMismatch = Boolean(
        explicitProductType &&
          defaultAccountType &&
          defaultAccountType !== explicitProductType &&
          (defaultAccountType === "fund" || defaultAccountType === "money"),
      );
      if (defaultAccountId && !defaultAccountMismatch) {
        setToAccountId(defaultAccountId);
      } else if (explicitProductType === "fund" || explicitProductType === "money") {
        setToAccountId(sameTypeAccount?.id ?? "");
      } else if (defaultAccountId !== null) {
        setToAccountId(defaultAccountId);
      }
      if ("defaultCashAccountId" in detail) setCashAccountId(detail.defaultCashAccountId ?? "");
      const nextFundCode = String(detail.defaultFundCode ?? "").trim();
      if (nextFundCode && requestedProductType !== "metal") {
        const nextFundName = String(detail.defaultFundName ?? "").trim() || findFundNameFromHoldings(nextFundCode) || nextFundCode;
        setFundCode(nextFundCode);
        setFundName(nextFundName);
        setHoldingSearch(`${nextFundCode} ${nextFundName}`);
        pendingFundCodeFetchRef.current = nextFundCode;
      }
      investmentAccountTouchedRef.current = false;
      setOpen(true);
    }

    window.addEventListener("mmh:investment:create", onOpenFromCreate as EventListener);
    return () => window.removeEventListener("mmh:investment:create", onOpenFromCreate as EventListener);
  }, [mode, today, defaults, listenCreateEvents, fixedProductType, accountLockedProductType, localInvestmentAccountList, localMetalTypes, localMetalUnits]);

  // Listen for edit events (dispatched by EntryRowActions for fund/money investment records).
  useEffect(() => {
    if (mode !== "edit") return;

    const toLinkedCandidate = (value: Partial<LinkedCandidateEntry> & { entryId?: string }): RefundLinkableEntry => ({
      id: value.id ?? value.entryId ?? "",
      date: value.date ?? "",
      createdAt: value.createdAt ?? null,
      fundConfirmDate: value.fundConfirmDate ?? null,
      fundArrivalDate: value.fundArrivalDate ?? null,
      fundCode: value.fundCode ?? "",
      fundSubtype: value.fundSubtype ?? "",
      fundUnits: value.fundUnits ?? null,
      source: value.source ?? null,
      accountId: value.accountId ?? null,
      toAccountId: value.toAccountId ?? null,
      amount: Number(value.amount) || 0,
      fundSourceEntryId: value.fundSourceEntryId ?? null,
    });

    const detailToEntry = (detail: InvestmentEditDetail): InvestmentEntry => ({
      id: detail.entryId,
      transactionId: detail.entryId,
      date: detail.date || today,
      confirmDate: detail.confirmDate ?? undefined,
      amount: Number(detail.amount) || 0,
      note: detail.note ?? null,
      memo: detail.note ?? null,
      fundCode: detail.fundCode ?? null,
      fundName: detail.fundName ?? null,
      fundUnits: detail.fundUnits ?? null,
      displayFundUnits: detail.displayFundUnits ?? null,
      fundNav: detail.fundNav ?? null,
      fundFee: detail.fundFee ?? null,
      fundProductType: detail.fundProductType ?? null,
      fundSubtype: detail.fundSubtype ?? null,
      fundSourceEntryId: detail.fundSourceEntryId ?? null,
      metalTypeId: detail.metalTypeId ?? null,
      metalTypeName: detail.metalTypeName ?? null,
      metalUnitId: detail.metalUnitId ?? null,
      metalUnitName: detail.metalUnitName ?? null,
      source: detail.source ?? null,
      accountId: detail.accountId ?? null,
      toAccountId: detail.toAccountId ?? null,
      cashAccountId: detail.cashAccountId ?? null,
      fundArrivalDate: detail.fundArrivalDate ?? null,
      fundArrivalAmount: detail.fundArrivalAmount ?? null,
      refundAmount: detail.refundAmount ?? null,
      feeRate: detail.feeRate ?? null,
    });

    const loadInvestmentDetail = async (entryId: string, requestId: string): Promise<InvestmentEditDetail | null> => {
      const res = await fetch(`/api/v1/transactions/detail?id=${encodeURIComponent(entryId)}`);
      const json = await res.json();
      if (!json?.ok || !json.data) return null;
      const data = json.data;
      return {
        ...data,
        requestId,
        entryId: data.id ?? entryId,
        confirmDate: data.fundConfirmDate ?? data.confirmDate ?? null,
        note: data.note ?? "",
        amount: Number(data.amount) || 0,
        linkedCandidateEntries: Array.isArray(data.linkedCandidateEntries) ? data.linkedCandidateEntries : undefined,
      };
    };

    const applyInvestmentDetail = (detail: InvestmentEditDetail, linkedRefund?: RefundLinkableEntry | null) => {
      requestIdRef.current = detail.requestId;
      setEditEntryId(detail.entryId);
      setEventEditEntry(detailToEntry(detail));
      setEventLinkedEntries(detail.linkedCandidateEntries ?? null);
      const detailRefundAmount = Math.max(0, Number(detail.refundAmount) || 0);
      // 明细是异步回来的：用户已经先动过退回金额时，不能用它再覆盖一遍。
      const keepUserRefund = refundAmountEditedRef.current;
      if (!keepUserRefund) {
        setBuyResultStatus(linkedRefund || detailRefundAmount > 0 ? "refund" : "normal");
      }
      setLinkedRefundEntryId(linkedRefund?.id ?? null);
      if (detail.fundProductType && ["fund", "money", "wealth", "deposit", "metal"].includes(detail.fundProductType)) {
        applyProductType(detail.fundProductType as ProductType);
      }

      editAutoNavEnabledRef.current = false;
      setApplyDate(detail.date || today);
      setConfirmDate(detail.confirmDate ?? "");
      if (!keepUserRefund) {
        setArrivalDate(linkedRefund ? normalizeYmd(linkedRefund.fundArrivalDate ?? linkedRefund.date) : detail.fundArrivalDate ?? "");
        setArrivalAmount(
          linkedRefund?.amount != null
            ? formatAmountDraft(Math.abs(Number(linkedRefund.amount)))
            : detailRefundAmount > 0
              ? formatAmountDraft(detailRefundAmount)
              : "",
        );
        refundAmountEditedRef.current = false;
      }
      const numericAmount = Number(detail.amount);
      setAmount(Number.isFinite(numericAmount) && numericAmount !== 0 ? formatAmountDraft(Math.abs(numericAmount)) : "");
      setMemo(detail.note ?? "");
      setSelectedTagIds(
        Array.isArray(detail.tags)
          ? detail.tags.map((tag: { id?: string; tagId?: string }) => tag.id ?? tag.tagId ?? "").filter(Boolean)
          : Array.isArray(detail.tagIds)
            ? detail.tagIds.filter((id: string) => !!id)
            : [],
      );
      const isRedeemEntry =
        detail.fundSubtype === "redeem" ||
        detail.fundSubtype === "switch_out" ||
        detail.fundSubtype === "dividend_cash";
      const nextFundAccountId = isRedeemEntry ? detail.accountId : detail.toAccountId;
      const nextCashAccountId = detail.cashAccountId ?? (isRedeemEntry ? detail.toAccountId : detail.accountId);
      setCashAccountId(nextCashAccountId ?? "");
      investmentAccountTouchedRef.current = true;
      setToAccountId(nextFundAccountId ?? "");
      cashAccountTouchedRef.current = true;
      cashAccountAutoRef.current = false;
      setFundCode(detail.fundCode ?? "");
      setFundName(detail.fundName ?? "");
      setMetalTypeId(detail.metalTypeId ?? (detail.fundProductType === "metal" ? detail.fundCode ?? "" : ""));
      setMetalUnitId(detail.metalUnitId ?? "");
      setHoldingSearch(detail.fundCode ? `${detail.fundCode} ${detail.fundName ?? ""}` : "");
      if (detail.fundSubtype) {
        const st = detail.fundSubtype === "buy_failed" && detail.source === "regular_invest_refund"
          ? "buy"
          : detail.fundSubtype === "buy" && detail.source === "dividend"
            ? "dividend_reinvest"
            : detail.fundSubtype as FundSubtype;
        if (KNOWN_SUBTYPES.has(st as FundSubtype)) setSubtype(st as FundSubtype);
      }
      const linkedRefundAmount = linkedRefund ? Math.abs(Number(linkedRefund.amount) || 0) : 0;
      const detailAmount = Math.max(0, Math.abs(Number(detail.amount) || 0));
      const detailNav = Number(detail.fundNav) || 0;
      const detailFee = Math.max(0, Number(detail.fundFee) || 0);
      const calculatedRefundUnits =
        detail.fundSubtype === "buy" && linkedRefundAmount > 0 && detailNav > 0
          ? Math.max(0, detailAmount - linkedRefundAmount - detailFee) / detailNav
          : null;
      const displayUnits =
        calculatedRefundUnits != null
          ? calculatedRefundUnits
          : detail.displayFundUnits ?? detail.fundUnits;
      if (displayUnits != null) setUnits(formatUnits(Number(displayUnits)));
      if (detail.fundNav != null) setNav(String(detail.fundNav));
      if (detail.fundFee != null) setFee(formatAmountDraft(detail.fundFee));
      if (detail.fundName) setFundName(detail.fundName);
      setFeeRate(String(detail.feeRate ?? defaults?.feeRate ?? "0"));
      setFeeEdited(false);
      setFeeRateEdited(false);
      unitsEditedRef.current = false;
      amountEditedRef.current = false;
      navEditedRef.current = false;
      suppressFeeAutoCalcRef.current = true;
      setOpen(true);
    };

    async function onInvestmentEdit(ev: Event) {
      const detail = (ev as CustomEvent<InvestmentEditDetail>).detail;
      if (!detail?.requestId || !detail.entryId) return;
      if (detail.type !== "investment") return;
      if (!shouldHandleInvestmentEdit(detail)) return;
      if (handledInvestmentEditRequestRef.current === detail.requestId) return;
      handledInvestmentEditRequestRef.current = detail.requestId;

      let currentDetail = detail;
      try {
        const freshDetail = await loadInvestmentDetail(detail.entryId, detail.requestId);
        if (freshDetail) currentDetail = freshDetail;
      } catch (err) {
        console.error("Load investment detail failed:", err);
      }

      const candidates: RefundLinkableEntry[] = (currentDetail.linkedCandidateEntries ?? detail.linkedCandidateEntries ?? []).map(toLinkedCandidate);
      const target = toLinkedCandidate(currentDetail);
      const linked = findLinkedEntries(target, candidates);
      const isFailedRefund =
        currentDetail.fundSubtype === "buy_failed" &&
        currentDetail.source === "regular_invest_refund";

      if (isFailedRefund) {
        const linkedBuy = linked.linkedBuys[0];
        if (linkedBuy?.id) {
          try {
            const buyDetail = await loadInvestmentDetail(linkedBuy.id, detail.requestId);
            if (buyDetail) {
              applyInvestmentDetail(buyDetail, target);
              return;
            }
          } catch (err) {
            console.error("Load linked buy for refund failed:", err);
          }
        }
      }

      applyInvestmentDetail(currentDetail, currentDetail.fundSubtype === "buy" ? linked.linkedRefunds[0] ?? null : null);
    }

    window.addEventListener("mmh:investment:edit", onInvestmentEdit as EventListener);
    return () => window.removeEventListener("mmh:investment:edit", onInvestmentEdit as EventListener);
  }, [mode, today, defaultAccountId, entry?.id, entry?.transactionId, defaults?.feeRate]);

  // Dispatch success event when create form is saved from AI panel
  function notifyAiSuccess(requestId: string) {
    window.dispatchEvent(new CustomEvent("mmh:create-transaction:success", { detail: { requestId } }));
  }

  const isFundHoldingAsOfMode =
    (productType === "fund" || productType === "money") &&
    (isRedeemLike(subtype) || isDividend(subtype));
  const selectedHoldingAccountId = (toAccountId || defaultAccountId || "").trim();
  const propsProvideSelectedFundData =
    selectedHoldingAccountId === String(defaultAccountId ?? "").trim() &&
    Array.isArray(allEntries);
  const activeLoadedFundData = loadedFundAccountData?.accountId === selectedHoldingAccountId
    ? loadedFundAccountData
    : null;
  const activeHoldings = activeLoadedFundData?.holdings ?? (propsProvideSelectedFundData ? holdings : undefined);
  const activeAllEntries = activeLoadedFundData?.allEntries ?? (propsProvideSelectedFundData ? allEntries : undefined);

  // 赎回 / 分红的「可用份额」必须按服务端最新流水回放：props 里的 holdings /
  // allEntries 只是打开弹窗那一刻上游给的快照（RSC 页面数据、Shell 首屏数据），
  // 删除或改动基金买入后它既不会变，也不会自己补上，用户就会看到旧份额。
  // 因此进入 as-of 模式后一律重取一次覆盖 props；props 仍先渲染，避免空一帧。
  useEffect(() => {
    if (!open || !isFundHoldingAsOfMode || !selectedHoldingAccountId) {
      setHoldingFundLoading(false);
      return;
    }
    // 换了基金账户就先丢掉上一个账户的口径，避免用错账户的份额。
    setLoadedFundAccountData((current) =>
      current?.accountId === selectedHoldingAccountId ? current : null,
    );
    if (!propsProvideSelectedFundData) setHoldingFundLoading(true);

    const controller = new AbortController();
    const params = new URLSearchParams({
      accountId: selectedHoldingAccountId,
      entryScope: "account",
    });
    fetch(`/api/v1/fund/shell-data?${params.toString()}`, { signal: controller.signal })
      .then((response) => response.json())
      .then((data) => {
        if (!data?.ok) throw new Error(String(data?.error ?? "Failed to load held funds"));
        const nextData: LoadedFundAccountData = {
          accountId: selectedHoldingAccountId,
          holdings: Array.isArray(data.positions)
            ? data.positions.map((position: any) => ({
                fundCode: String(position.fundCode ?? ""),
                name: String(position.name ?? position.fundCode ?? ""),
                units: Number(position.units ?? 0),
              })).filter((position: FundHoldingOption) => position.fundCode)
            : [],
          allEntries: Array.isArray(data.allEntries)
            ? data.allEntries.map((entry: any) => ({
                id: String(entry.id ?? ""),
                date: normalizeYmd(entry.date),
                createdAt: entry.createdAt ? String(entry.createdAt) : null,
                fundConfirmDate: normalizeYmd(entry.fundConfirmDate) || null,
                fundArrivalDate: normalizeYmd(entry.fundArrivalDate) || null,
                fundCode: String(entry.fundCode ?? ""),
                fundName: entry.fundName == null ? null : String(entry.fundName),
                fundSubtype: String(entry.fundSubtype ?? ""),
                fundUnits: entry.fundUnits == null ? null : Number(entry.fundUnits),
                source: entry.source == null ? null : String(entry.source),
                accountId: entry.accountId == null ? null : String(entry.accountId),
                toAccountId: entry.toAccountId == null ? null : String(entry.toAccountId),
                amount: entry.amount == null ? 0 : Number(entry.amount),
                fundSourceEntryId: entry.fundSourceEntryId == null ? null : String(entry.fundSourceEntryId),
              })).filter((entry: LinkedCandidateEntry) => entry.id || entry.fundCode)
            : [],
        };
        setLoadedFundAccountData(nextData);
      })
      .catch((error) => {
        if (error?.name !== "AbortError") console.error("Load fund holding candidates failed:", error);
      })
      .finally(() => {
        if (!controller.signal.aborted) setHoldingFundLoading(false);
      });
    return () => controller.abort();
  }, [isFundHoldingAsOfMode, open, propsProvideSelectedFundData, selectedHoldingAccountId]);

  // Replay fund units available on the application date for redemption and dividend flows.
  const holdingsAsOfDate = useMemo(() => {
    if (!activeAllEntries || !isFundHoldingAsOfMode || !applyDate) return null;
    const investmentAccountId = selectedHoldingAccountId;
    const excludedEntryIds = new Set<string>();
    if (mode === "edit" && currentEditEntry) {
      for (const id of [currentEditEntry.id, currentEditEntry.transactionId]) {
        const normalized = String(id ?? "").trim();
        if (normalized) excludedEntryIds.add(normalized);
      }
    }
    const seenEntryIds = new Set<string>();
    const replayRows: Array<{
      code: string;
      availableDate: string;
      date: string;
      createdAt: string;
      delta: number;
    }> = [];
    for (const e of activeAllEntries) {
      if (!e.fundCode) continue;
      if (investmentAccountId && e.accountId !== investmentAccountId && e.toAccountId !== investmentAccountId) continue;
      const entryId = String(e.id ?? "").trim();
      if (entryId && excludedEntryIds.has(entryId)) continue;
      if (entryId) {
        if (seenEntryIds.has(entryId)) continue;
        seenEntryIds.add(entryId);
      }
      const sub = e.fundSubtype;
      const availableDate = sub === "buy" || sub === "dividend_reinvest"
        ? (e.fundArrivalDate ?? e.fundConfirmDate ?? e.date)
        : sub === "redeem" || sub === "switch_out" || (sub === "buy_failed" && e.source === "regular_invest_refund")
        ? (e.fundArrivalDate ?? e.date)
        : e.date;
      if (availableDate > applyDate) continue;
      const code = e.fundCode.trim();
      if (!code) continue;
      let delta = 0;
      if (sub === "buy" || sub === "dividend_reinvest") {
        delta = roundFundUnits(e.fundUnits ?? 0, fundUnitsDecimals);
      } else if (sub === "redeem") {
        delta = -roundFundUnits(e.fundUnits ?? 0, fundUnitsDecimals);
      }
      replayRows.push({
        code,
        availableDate,
        date: e.date,
        createdAt: e.createdAt ? String(e.createdAt) : "",
        delta,
      });
    }
    replayRows.sort((left, right) =>
      left.availableDate.localeCompare(right.availableDate) ||
      left.date.localeCompare(right.date) ||
      left.createdAt.localeCompare(right.createdAt)
    );
    const map = new Map<string, number>();
    for (const row of replayRows) {
      const nextUnits = roundFundUnits((map.get(row.code) ?? 0) + row.delta, fundUnitsDecimals);
      map.set(row.code, Math.max(0, nextUnits));
    }
    return map;
  }, [activeAllEntries, applyDate, currentEditEntry, fundUnitsDecimals, isFundHoldingAsOfMode, mode, selectedHoldingAccountId, subtype]);

  /**
   * 分红/分红再投：登记日之后清仓的基金仍会分红，申请日回放份额已是 0，
   * 但分红权益还在。这里按「申请日或之前曾有过正向买入」算出代码集合，
   * 供分红下拉放行已清仓基金；赎回仍只认当日正份额。
   */
  const dividendEverHeldCodes = useMemo(() => {
    if (!isFundHoldingAsOfMode || !activeAllEntries) return null;
    const codes = new Set<string>();
    for (const entry of activeAllEntries) {
      const sub = entry.fundSubtype;
      if (sub !== "buy" && sub !== "dividend_reinvest") continue;
      const code = entry.fundCode?.trim();
      if (!code) continue;
      if (selectedHoldingAccountId && entry.accountId !== selectedHoldingAccountId && entry.toAccountId !== selectedHoldingAccountId) continue;
      const availableDate = entry.fundArrivalDate ?? entry.fundConfirmDate ?? entry.date;
      if (!applyDate || (availableDate && availableDate > applyDate)) continue;
      if (roundFundUnits(entry.fundUnits ?? 0, fundUnitsDecimals) <= 0) continue;
      codes.add(code);
    }
    return codes;
  }, [activeAllEntries, applyDate, fundUnitsDecimals, isFundHoldingAsOfMode, selectedHoldingAccountId]);

  const isFundRedeemAsOfMode =
    isRedeemLike(subtype) &&
    (productType === "fund" || productType === "money");

  const holdingUnitsByFund = useMemo(() => {
    return new Map((activeHoldings ?? []).map((holding) => [
      holding.fundCode,
      roundFundUnits(holding.units ?? 0, fundUnitsDecimals),
    ]));
  }, [activeHoldings, fundUnitsDecimals]);

  const redeemAvailableUnitsByFund = useMemo(() => {
    if (!isFundHoldingAsOfMode) return null;
    const adjusted = holdingsAsOfDate ? new Map(holdingsAsOfDate) : new Map<string, number>();
    if (mode === "edit" && currentEditEntry) {
      const originalCode = String(currentEditEntry.fundCode ?? "").trim();
      const originalDate = normalizeYmd(currentEditEntry.date);
      const originalAccountMatches =
        selectedHoldingAccountId &&
        (currentEditEntry.accountId === selectedHoldingAccountId || currentEditEntry.toAccountId === selectedHoldingAccountId);
      if (!isRedeemLike(subtype) && originalCode && originalAccountMatches && (!holdingsAsOfDate || originalDate === applyDate)) {
        const savedUnits = roundFundUnits(
          Math.abs(Number(currentEditEntry.displayFundUnits ?? currentEditEntry.fundUnits ?? 0)),
          fundUnitsDecimals,
        );
        adjusted.set(originalCode, Math.max(adjusted.get(originalCode) ?? 0, savedUnits));
      }
    }
    return adjusted;
  }, [applyDate, currentEditEntry, fundUnitsDecimals, holdingsAsOfDate, isFundHoldingAsOfMode, mode, selectedHoldingAccountId, subtype]);

  const effectiveHoldings = useMemo(() => {
    if (!activeHoldings) return undefined;
    if (!redeemAvailableUnitsByFund) return activeHoldings;
    // Redeem mode uses the application-date confirmed-unit replay as the only source of availability.
    return activeHoldings.map(h => {
      const availableUnits = redeemAvailableUnitsByFund.get(h.fundCode) ?? 0;
      return {
        ...h,
        units: isFundRedeemAsOfMode
          ? Math.max(0, availableUnits)
          : availableUnits > 0.0001
            ? availableUnits
            : (holdingUnitsByFund.get(h.fundCode) ?? 0),
      };
    });
  }, [activeHoldings, holdingUnitsByFund, isFundRedeemAsOfMode, redeemAvailableUnitsByFund]);

  const holdingFundOptions = useMemo<SmartSelectOption[]>(() => {
    if (!isFundHoldingAsOfMode || !redeemAvailableUnitsByFund) return [];
    const names = new Map<string, string>();
    for (const holding of activeHoldings ?? []) {
      if (holding.name?.trim()) names.set(holding.fundCode, holding.name.trim());
    }
    for (const entry of activeAllEntries ?? []) {
      if (entry.fundCode?.trim() && entry.fundName?.trim() && !names.has(entry.fundCode.trim())) {
        names.set(entry.fundCode.trim(), entry.fundName.trim());
      }
    }
    if (fundCode.trim() && fundName.trim() && !names.has(fundCode.trim())) {
      names.set(fundCode.trim(), fundName.trim());
    }
    const optionCodes = new Set(
      Array.from(redeemAvailableUnitsByFund.entries())
        .filter(([code, units]) => units > 0.0001 || (dividendEverHeldCodes?.has(code) ?? false))
        .map(([code]) => code),
    );
    if (mode === "edit" && fundCode.trim()) optionCodes.add(fundCode.trim());
    return Array.from(optionCodes)
      .map((code) => {
        const availableUnits = redeemAvailableUnitsByFund.get(code) ?? 0;
        const currentUnits = holdingUnitsByFund.get(code) ?? 0;
        const clearedDividend = availableUnits <= 0.0001 && (dividendEverHeldCodes?.has(code) ?? false);
        return {
          code,
          availableUnits,
          currentUnits,
          clearedDividend,
          visible: availableUnits > 0.0001 || clearedDividend || code === fundCode.trim(),
        };
      })
      .filter((item) => item.visible)
      .map(({ code, availableUnits, currentUnits, clearedDividend }) => {
        const displayAvailable = Math.max(0, availableUnits);
        const currentText = currentUnits > displayAvailable + 0.0001
          ? t("investForm.redeemOption.currentUnits", { units: formatFundUnitsValue(currentUnits, fundUnitsDecimals) })
          : "";
        const subLabel = clearedDividend
          ? `${code} · ${t("investForm.redeemOption.cleared")}`
          : `${code} · ${t("investForm.redeemOption.dateRemaining", { units: formatFundUnitsValue(displayAvailable, fundUnitsDecimals) })}${isFundRedeemAsOfMode ? currentText : ""}`;
        return {
          id: code,
          label: names.get(code)?.trim() || code,
          subLabel,
        };
      })
      .sort((left, right) => left.label.localeCompare(right.label, language));
  }, [activeAllEntries, activeHoldings, dividendEverHeldCodes, fundCode, fundName, fundUnitsDecimals, holdingUnitsByFund, isFundHoldingAsOfMode, isFundRedeemAsOfMode, language, mode, redeemAvailableUnitsByFund, t]);

  function selectHoldingFund(code: string) {
    const nextCode = code.trim();
    changeFundCode(nextCode);
    setHoldingSearch("");
    if (mode === "create") unitsEditedRef.current = false;
    if (!nextCode) {
      setFundName("");
      if (mode === "create") setUnits("");
      return;
    }
    const holding = activeHoldings?.find((item) => item.fundCode === nextCode);
    const availableUnits = redeemAvailableUnitsByFund?.get(nextCode) ?? 0;
    const historicalName = (activeAllEntries ?? []).find((entry) => entry.fundCode === nextCode && entry.fundName?.trim())?.fundName?.trim();
    setFundName(holding?.name ?? historicalName ?? "");
    if (mode === "create" && isFundRedeemAsOfMode) {
      setUnits(availableUnits > 0.0001 ? formatUnits(availableUnits) : "");
    }
  }

  function findFundNameFromHoldings(code: string) {
    const target = code.trim();
    if (!target) return "";
    const match = (effectiveHoldings ?? activeHoldings ?? []).find((item) => item.fundCode === target);
    return match?.name?.trim() ?? "";
  }

  const subtypeGroups = PRODUCT_SUBTYPES[productType];
  const allSubtypes = subtypeGroups.flat();
  /** 交易类型文案：存款账户用「转入 / 转出」，其余按 subtype 取通用文案。 */
  const subtypeLabel = (s: FundSubtype) =>
    productType === "deposit"
      ? (s === "buy" ? t("investForm.subtype.depositIn") : t("investForm.subtype.depositOut"))
      : productType === "money" && s === "dividend_reinvest"
        ? t("fund.subtype.moneyDividend")
        : t(`fund.subtype.${s}`);
  function selectSubtype(nextSubtype: FundSubtype) {
    // 2026-11-18 用户裁定：页签之间切换**不能把已经填好的数字清掉**（切页签不是撤销重来）。
    // 费用/费率是按页签口径算的（申购费 ↔ 赎回费），仍回到自动；金额与份额保留。
    if (isRedeemLike(nextSubtype) && !isRedeemLike(subtype)) {
      setFee("");
      setFeeEdited(false);
      setFeeRate("0");
      setFeeRateEdited(false);
      if (mode === "create" && !arrivalDateEditedRef.current) {
        setArrivalDate(applyDate || today);
      }
      const nextIsFundRedeemAsOfMode =
        (productType === "fund" || productType === "money") && isRedeemLike(nextSubtype);
      const availableUnits = nextIsFundRedeemAsOfMode && fundCode.trim()
        ? (redeemAvailableUnitsByFund?.get(fundCode.trim()) ?? 0)
        : 0;
      // 用户自己填过份额就保留；没填过才按可交易份额 / 持仓份额带出默认值。
      if (mode === "create" && !unitsEditedRef.current) {
        if (nextIsFundRedeemAsOfMode) {
          setUnits(availableUnits > 0.0001 ? formatUnits(availableUnits) : "");
        } else {
          const h = effectiveHoldings?.find(p => p.fundCode === fundCode);
          if (h && h.units > 0) setUnits(formatUnits(Number(h.units)));
          else if (defaults?.fundUnits && defaults.fundUnits > 0) setUnits(formatUnits(Number(defaults.fundUnits)));
          else setUnits("");
        }
      }
    }
    if (isBuyLike(nextSubtype) && !isBuyLike(subtype)) {
      // 切回买入：金额与份额保留，只有赎回专用的自动状态需要复位。
      navEditedRef.current = false;
      setFee("");
      setFeeEdited(false);
      setFeeRate("0");
      setFeeRateEdited(false);
      setArrivalAmount("");
      refundAmountEditedRef.current = false;
    }
    if (isDividend(nextSubtype)) {
      if (!arrivalDateEditedRef.current) setArrivalDate(applyDate || today);
      if (nextSubtype === "dividend_reinvest") {
        setCashAccountId("");
        cashAccountAutoRef.current = false;
      } else if (!cashAccountId && cashAccounts && cashAccounts.length > 0) {
        setCashAccountId(cashAccounts[0].id);
      }
      if (defaults?.fundCode && !fundCode) {
        setFundCode(defaults.fundCode);
        setFundName(defaults.fundName ?? defaults.fundCode);
        setHoldingSearch(`${defaults.fundCode} ${defaults.fundName ?? defaults.fundCode}`);
      }
    }
    setSubtype(nextSubtype);
  }

  function selectSubtypeOption(nextSubtype: FundSubtype) {
    if (nextSubtype !== "buy") {
      setBuyResultStatus("normal");
      setLinkedRefundEntryId(null);
    }
    // 提示讲的是当前页签这笔记录：切页签后字段已换，浮层不再有意义（它不自动消失）。
    setConfirmRuleHint(null);
    selectSubtype(nextSubtype);
  }

  // 页签收窄后（例如货基去掉了分红），编辑一条历史分红记录不能被强行拽回第一个页签，
  // 否则一打开编辑窗 subtype 就变成「买入」，保存时把历史记录改名了。
  const subtypeOwnedByEntry = mode === "edit" && !!entry?.fundSubtype && entry.fundSubtype === subtype;
  useEffect(() => {
    if (subtypeOwnedByEntry) return;
    if (!allSubtypes.includes(subtype)) {
      setSubtype(allSubtypes[0]);
    }
  }, [productType]);

  // Focus the amount input when the cash-dividend mode opens.
  useEffect(() => {
    if (subtype === "dividend_cash" && open) {
      setTimeout(() => dividendAmountRef.current?.focus(), 100);
    }
  }, [subtype, open]);

  useEffect(() => {
    cashAccountIdRef.current = cashAccountId;
  }, [cashAccountId]);

  const fundCodeKey = useMemo(() => {
    const raw = fundCode.trim();
    return /^\d{6}$/.test(raw) ? raw : "";
  }, [fundCode]);

  // After create mode opens, fill cash account and fee rate from the fund account/code.
  useEffect(() => {
    if (mode !== "create" || !open || !toAccountId) return;
    if (subtype === "dividend_reinvest") {
      setCashAccountId("");
      cashAccountAutoRef.current = false;
      return;
    }
    const controller = new AbortController();
    fetch(`/api/v1/fund/last-cash-account?accountId=${encodeURIComponent(toAccountId)}${fundCodeKey ? `&fundCode=${encodeURIComponent(fundCodeKey)}` : ""}`, { signal: controller.signal })
      .then(r => r.json())
      .then(d => {
        if (cashAccountTouchedRef.current) return;
        const fallback = cashAccounts && cashAccounts.length > 0 ? cashAccounts[0].id : "";
        const desired = d?.ok && d.cashAccountId ? String(d.cashAccountId) : fallback;
        if (desired && (cashAccountAutoRef.current || !cashAccountIdRef.current)) {
          cashAccountAutoRef.current = true;
          setCashAccountId(desired);
        }
      })
      .catch(() => {
        if (cashAccountTouchedRef.current) return;
        const fallback = cashAccounts && cashAccounts.length > 0 ? cashAccounts[0].id : "";
        if (fallback && (cashAccountAutoRef.current || !cashAccountIdRef.current)) {
          cashAccountAutoRef.current = true;
          setCashAccountId(fallback);
        }
      });
    if (isDividend(subtype)) return;
    if (fundCodeKey) {
      const feeType = isRedeemLike(subtype) ? "redeem" : "buy";
      fetch(`/api/v1/fund/fee-rate?accountId=${encodeURIComponent(toAccountId)}&fundCode=${encodeURIComponent(fundCodeKey)}&feeType=${feeType}${confirmDate ? `&effectiveDate=${encodeURIComponent(confirmDate)}` : ""}`)
        .then(r => r.json())
        .then(d => {
          if (feeRateEdited) return;
          const nextRate = d.ok && d.rate != null ? String(d.rate) : "0";
          setFeeRate(prev => prev === nextRate ? prev : nextRate);
        })
        .catch(() => {
          if (feeRateEdited || feeRate) return;
          setFeeRate(prev => prev === "0" ? prev : "0");
        });
    }
    return () => controller.abort();
  }, [mode, open, toAccountId, fundCodeKey, cashAccounts, subtype, confirmDate]);

  useEffect(() => {
    if (!open) return;
    // 换账户/换基金：上一条结论作废，等这次结果（期间改日期不会反算 T+N）。
    // 账户还没选时也置空，避免拿上一条记录的锁定结论去禁用/提示。
    confirmRuleLockedRef.current = null;
    if (!toAccountId) return;
    const controller = new AbortController();
    const params = new URLSearchParams({ accountId: toAccountId });
    if (fundCodeKey) params.set("fundCode", fundCodeKey);
    fetch(`/api/v1/fund/confirm-days?${params.toString()}`, { signal: controller.signal })
      .then((r) => r.json())
      .then((d) => {
        if (!d.ok) return;
        // 只读标记与「用户是否改过 T+N」无关，必须每次都刷：
        // 否则改过一次日期后，这里再也拿不到 exists，只读态和提示都会失效。
        const locked = Boolean(d.exists ?? d.manualOverride);
        applyConfirmRuleState(locked);
        // 用户在规则返回前就改过日期：现在确认已锁定，把提示补上。
        const pendingHint = pendingConfirmHintRef.current;
        pendingConfirmHintRef.current = null;
        if (locked && pendingHint) showConfirmRuleHint(pendingHint);
        // 待补算的日期差在两种结论下都要取走，避免污染下一次查询。
        const pendingConfirm = pendingDeriveConfirmRef.current;
        const pendingArrival = pendingDeriveArrivalRef.current;
        pendingDeriveConfirmRef.current = null;
        pendingDeriveArrivalRef.current = null;
        if (locked) {
          // 库里有该基金 → T+N 是库里写死的值：无条件纠正（哪怕本页刚按日期反算过），
          // 并清掉「用户改过 T+N」标记，避免只读框继续显示反算值。
          if (d.days != null) setConfirmDays(d.days);
          if (d.arrivalDays != null) setArrivalDays(d.arrivalDays);
          clearConfirmDaysEdited();
          return;
        }
        // 天数只在用户没手动改过时才回填，避免覆盖本页正在编辑的值。
        if (!confirmDaysEditedRef.current && d.days != null) setConfirmDays(d.days);
        if (d.arrivalDays != null) setArrivalDays(d.arrivalDays);
        // 用户在结论回来前改过日期、且库里没有行：现在补算，行为与解锁时一致。
        if (pendingConfirm) deriveConfirmDaysFromConfirmDate(pendingConfirm.val, pendingConfirm.applyDate);
        if (pendingArrival) deriveArrivalDaysFromArrivalDate(pendingArrival.val, pendingArrival.base);
      })
      .catch(() => {});
    return () => controller.abort();
    // derive* 是本次渲染内定义的纯回填函数，进依赖会无限重查。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, open, toAccountId, fundCodeKey]);

  // 换基金/换账户后锁定状态可能变化：解锁了就把残留的浮层提示收掉。
  useEffect(() => {
    if (!confirmRuleLocked) setConfirmRuleHint(null);
  }, [confirmRuleLocked, fundCodeKey, toAccountId]);

  // In edit mode, refresh the displayed fee rate after source fields change, but
  // never recalculate the saved fee unless the user edits the rate input itself.
  useEffect(() => {
    if (mode !== "edit") return;
    if (!open || !toAccountId || !fundCodeKey) return;
    if (!showFeeFor(subtype, productType) || feeRateEdited) return;
    if (!editAutoNavEnabledRef.current) return;
    const feeType = isRedeemLike(subtype) ? "redeem" : "buy";
    const url = `/api/v1/fund/fee-rate?accountId=${encodeURIComponent(toAccountId)}&fundCode=${encodeURIComponent(fundCodeKey)}&feeType=${feeType}${confirmDate ? `&effectiveDate=${encodeURIComponent(confirmDate)}` : ""}`;
    const controller = new AbortController();
    fetch(url, { signal: controller.signal })
      .then(r => r.json())
      .then(d => {
        if (!d.ok || d.rate == null || feeRateEdited) return;
        const nextRate = String(d.rate);
        setFeeRate(prev => prev === nextRate ? prev : nextRate);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [open, mode, toAccountId, fundCodeKey, confirmDate, subtype, productType, feeRateEdited]);


  function buildInvestmentCalculation(options?: {
    amountRaw?: string;
    feeRaw?: string;
    feeRateRaw?: string;
    navRaw?: string;
    refundRaw?: string;
    refundEnabled?: boolean;
  }) {
    const hasFeeRawOption = Object.prototype.hasOwnProperty.call(options ?? {}, "feeRaw");
    const hasFeeRateRawOption = Object.prototype.hasOwnProperty.call(options ?? {}, "feeRateRaw");
    const amountN = Math.max(0, p(options?.amountRaw ?? amount));
    // 货基一元一份：净值恒为 1。行情接口给的 0.2168 是「每万份收益」，不是净值，
    // 拿它去除金额会把份额放大几千倍，所以这里直接短路，不看 nav 输入框的值。
    const navN = p(productType === "money" ? "1" : (options?.navRaw ?? nav));
    const feeInputN = Math.max(0, p(options?.feeRaw ?? fee));
    const feeRateN = Math.max(0, p(options?.feeRateRaw ?? feeRate));
    const refundEnabled = options?.refundEnabled ?? (subtype === "buy" && buyResultStatus === "refund");
    const refundN = subtype === "buy" && refundEnabled
      ? Math.min(amountN, Math.max(0, p(options?.refundRaw ?? arrivalAmount)))
      : 0;
    const confirmedAmountN = isBuyLike(subtype) ? Math.max(0, amountN - refundN) : amountN;
    const unitsN = Math.max(0, p(units));
    const grossRedeemN = isRedeemLike(subtype) && navN > 0 && unitsN > 0 ? navN * unitsN : 0;
    const feeBaseAmount = isRedeemLike(subtype) && grossRedeemN > 0
      ? grossRedeemN
      : confirmedAmountN;
    const calculatedFeeN = feeBaseAmount > 0 && feeRateN > 0 && showFeeFor(subtype, productType)
      ? fundFeeFromRatePercent(feeBaseAmount, feeRateN)
      : 0;
    const shouldDeriveFeeFromRate = hasFeeRateRawOption || (mode === "create" && !feeEdited);
    const effectiveFeeN = hasFeeRawOption && !hasFeeRateRawOption
      ? feeInputN
      : shouldDeriveFeeFromRate && feeRateN > 0
        ? calculatedFeeN
        : feeInputN;
    let unitsText = "";
    if (isBuyLike(subtype) && navN > 0 && amountN > 0) {
      const principal = confirmedAmountN - effectiveFeeN;
      unitsText = principal > 0 ? formatUnits(principal / navN) : "";
    } else if (isRedeemLike(subtype) && !isFundRedeemAsOfMode && defaults?.fundUnits && defaults.fundUnits > 0) {
      unitsText = formatUnits(Number(defaults.fundUnits));
    }
    return {
      confirmedBuyAmount: confirmedAmountN,
      redeemGrossAmount: grossRedeemN,
      computedFee: calculatedFeeN > 0 ? calculatedFeeN.toFixed(2) : "",
      effectiveFee: effectiveFeeN,
      computedUnits: unitsText,
    };
  }

  const investmentCalculation = useMemo(
    () => buildInvestmentCalculation(),
    [amount, arrivalAmount, buyResultStatus, defaults?.fundUnits, fee, feeEdited, feeRate, mode, nav, productType, subtype, units],
  );
  const redeemGrossAmount = investmentCalculation.redeemGrossAmount;
  const confirmedBuyAmount = investmentCalculation.confirmedBuyAmount;
  const computedFee = investmentCalculation.computedFee;
  const redeemPanelMode = isRedeemLike(subtype);

  useEffect(() => {
    if (buyResultStatus !== "refund" || subtype !== "buy") return;
    if (linkedRefundEntryId) return;
    // 编辑模式：到账日期已有值（业务行 arrivalDate 就是退款入账日，或用户自己填的），
    // 不能再用「申请日 + 到账天数」覆盖 —— 那会把 10-19 的退款入账日悄悄改成
    // 10-17，存回去之后资金侧就显示成 17 号。独立基金交易的退款腿不复用
    // buy_failed 旧行，linkedRefundEntryId 常常为空，这条守卫因此必须显式判断。
    if (mode === "edit" && arrivalDate) return;
    if (applyDate && !arrivalDateEditedRef.current) {
      const nextArrivalDate = arrivalDays > 0 ? addFundTradingDays(applyDate, arrivalDays) : applyDate;
      if (arrivalDate !== nextArrivalDate) setArrivalDate(nextArrivalDate);
    }
  }, [buyResultStatus, subtype, mode, applyDate, arrivalDate, arrivalDays, linkedRefundEntryId]);

  const computedUnits = investmentCalculation.computedUnits;

  function recalculateBuyUnitsFromInputs(options?: {
    amountRaw?: string;
    navRaw?: string;
    feeRaw?: string;
    feeRateRaw?: string;
    refundRaw?: string;
    refundEnabled?: boolean;
    recalculateFeeFromRate?: boolean;
  }) {
    // 金属买入与基金同构：金额 = 克数 × 单价 + 手续费，所以手续费/份额的联动规则一致。
    if (productType !== "fund" && productType !== "money" && productType !== "metal") return false;
    if (subtype !== "buy") return false;

    const nextAmountRaw = options?.amountRaw ?? amount;
    const nextNavRaw = options?.navRaw ?? nav;
    const nextRefundRaw = options?.refundRaw ?? arrivalAmount;
    // 退款是否参与计算必须由调用方显式给出：改退款金额的那一次 onChange 里，
    // buyResultStatus 还是上一次渲染的值，读 state 会把「刚填的全额退款」当成 0。
    const refundEnabled = options?.refundEnabled ?? (buyResultStatus === "refund");
    let nextFeeRaw = options?.feeRaw ?? fee;

    if (options?.recalculateFeeFromRate) {
      const rateCalc = buildInvestmentCalculation({
        amountRaw: nextAmountRaw,
        feeRaw: "",
        feeRateRaw: options?.feeRateRaw ?? feeRate,
        navRaw: nextNavRaw,
        refundRaw: nextRefundRaw,
        refundEnabled,
      });
      nextFeeRaw = rateCalc.computedFee || "0";
      setFee(nextFeeRaw);
      setFeeEdited(false);
    }

    // 买入允许「只填份额/克数、金额为 0」（贵金属一直如此，基金/货币现在同样放开）：
    // 金额为 0 时反推不出数量（会得到空串），此时必须保留用户手填的数量，
    // 否则清空金额就把数量一起抹掉了。
    const keepsTypedQuantity =
      unitsEditedRef.current && (productType === "metal" || p(nextAmountRaw) <= 0);
    unitsEditedRef.current = false;
    // 份额必须用「已经定下来的手续费」来算。以前这里把 feeRate 也塞进计算参数，
    // 于是 buildInvestmentCalculation 又按费率派生了一次手续费：份额按费率算、
    // 手续费字段却是另一个值，保存时两者对不上。现在只传手续费本身。
    const nextCalc = buildInvestmentCalculation({
      amountRaw: nextAmountRaw,
      feeRaw: nextFeeRaw,
      refundRaw: nextRefundRaw,
      navRaw: nextNavRaw,
      refundEnabled,
    });
    if (keepsTypedQuantity && !nextCalc.computedUnits) return true;
    setUnits(nextCalc.computedUnits);
    return true;
  }

  function recalculateRedeemAmountsFromTerms(options?: {
    unitsRaw?: string;
    navRaw?: string;
    feeRaw?: string;
    feeRateRaw?: string;
    recalculateFeeFromRate?: boolean;
  }) {
    const redeemTerms = redeemTermsRef.current;
    // 金属赎回与基金同构：赎回金额 = 克数 × 单价，手续费 = 赎回金额 × 费率。
    if (redeemTerms.productType !== "fund" && redeemTerms.productType !== "money" && redeemTerms.productType !== "metal") return false;
    if (!isRedeemLike(redeemTerms.subtype)) return false;

    const unitsN = Math.max(0, p(options?.unitsRaw ?? redeemTerms.units));
    // 货基面值恒为 1：净值框是只读展示，不能因为 state 为空就让联动失效。
    const navN = redeemTerms.productType === "money"
      ? MONEY_FUND_NAV
      : Math.max(0, p(options?.navRaw ?? redeemTerms.nav));
    if (unitsN <= 0 || navN <= 0) return false;

    const recalculateFeeFromRate = options?.recalculateFeeFromRate ?? (options?.feeRaw === undefined && shouldRecalculateFeeFromRateForTerms(redeemTerms));
    const grossAmountN = unitsN * navN;
    const feeN = recalculateFeeFromRate
      ? fundFeeFromRatePercent(grossAmountN, Math.max(0, p(options?.feeRateRaw ?? redeemTerms.feeRate)))
      : Math.max(0, p(options?.feeRaw ?? redeemTerms.fee));

    if (recalculateFeeFromRate) {
      const nextFeeText = feeN > 0 ? feeN.toFixed(2) : "0";
      setFee(prev => prev === nextFeeText ? prev : nextFeeText);
      setFeeEdited(prev => prev ? false : prev);
    }

    const nextAmountText = grossAmountN.toFixed(2);
    const nextArrivalAmountText = fundNetArrivalAmount(grossAmountN, feeN).toFixed(2);
    amountEditedRef.current = false;
    setAmount(prev => prev === nextAmountText ? prev : nextAmountText);
    setArrivalAmount(prev => prev === nextArrivalAmountText ? prev : nextArrivalAmountText);
    return true;
  }

  function recalculateRedeemAmountsFromNav(nextNavRaw: string, options?: { recalculateFeeFromRate?: boolean }) {
    const redeemTerms = redeemTermsRef.current;
    return recalculateRedeemAmountsFromTerms({
      navRaw: nextNavRaw,
      unitsRaw: redeemTerms.units,
      feeRaw: redeemTerms.fee,
      feeRateRaw: redeemTerms.feeRate,
      recalculateFeeFromRate: options?.recalculateFeeFromRate ?? shouldRecalculateFeeFromRateForTerms(redeemTerms),
    });
  }

  // Redeem has its own linkage: units + NAV -> gross amount -> arrival amount.
  // Do not let fee state changes retrigger this effect, or zero-fee redeems can
  // bounce between the buy-flow empty fee placeholder and the redeem-flow value.
  useEffect(() => {
    if (!open || !isRedeemLike(subtype)) return;
    if (mode === "edit" && !editAutoNavEnabledRef.current && !navEditedRef.current) return;
    // 货基没有净值输入（面值恒为 1），state 为空也要照常联动赎回金额。
    if (!nav.trim() && productType !== "money") return;
    recalculateRedeemAmountsFromTerms({ recalculateFeeFromRate: shouldRecalculateFeeFromRateForCurrentInputs() });
  }, [feeEdited, feeRate, feeRateEdited, mode, nav, open, productType, subtype, units]);

  useEffect(() => {
    if (openingMode) return;
    if (mode !== "create") return;
    if (isRedeemLike(subtype)) return;
    if (!showFeeFor(subtype, productType) || feeEdited) return;
    if (fee !== computedFee) {
      setFee(computedFee);
      if (!recalculateBuyUnitsFromInputs({ feeRaw: computedFee })) {
        calculateBuyUnits(amount, computedFee);
      }
    }
  }, [amount, computedFee, fee, feeEdited, mode, openingMode, productType, subtype]);

  useEffect(() => {
    if (openingMode) return;
    if (mode !== "create") return;
    if (!isBuyLike(subtype) || productType === "metal" || unitsEditedRef.current) return;
    if (units !== computedUnits) setUnits(computedUnits);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [computedUnits, mode, productType, subtype]);

  function calculateBuyUnits(
    nextAmountRaw: string,
    nextFeeRaw: string,
    nextRefundRaw = arrivalAmount,
    nextNavRaw = nav,
    refundEnabled = buyResultStatus === "refund",
    force = false,
    nextFeeRateRaw?: string,
  ) {
    suppressFeeAutoCalcRef.current = false;
    if (!isBuyLike(subtype) || (!force && unitsEditedRef.current)) return;
    const nextCalc = buildInvestmentCalculation({
      amountRaw: nextAmountRaw,
      feeRaw: nextFeeRaw,
      feeRateRaw: nextFeeRateRaw,
      refundRaw: nextRefundRaw,
      navRaw: nextNavRaw,
      refundEnabled,
    });
    setUnits(nextCalc.computedUnits);
  }

  function calculateUnitsAfterFeeChange(nextFeeRaw: string) {
    if (
      !recalculateBuyUnitsFromInputs({ feeRaw: nextFeeRaw }) &&
      !recalculateRedeemAmountsFromTerms({ feeRaw: nextFeeRaw })
    ) {
      calculateBuyUnits(amount, nextFeeRaw);
    }
  }

  function calculateUnitsAfterAmountChange(nextAmountRaw: string) {
    if (
      !recalculateBuyUnitsFromInputs({ amountRaw: nextAmountRaw, recalculateFeeFromRate: shouldRecalculateFeeFromRateForCurrentInputs() }) &&
      !recalculateRedeemAmountsFromTerms({ recalculateFeeFromRate: shouldRecalculateFeeFromRateForCurrentInputs() })
    ) {
      calculateBuyUnits(nextAmountRaw, fee);
    }
  }

  function calculateUnitsAfterRefundChange(nextRefundRaw: string) {
    unitsEditedRef.current = false;
    // 退款金额本身决定是否按退款计算：本次输入有值就必须立刻生效，
    // 不能等 buyResultStatus 下一次渲染，否则粘贴/一次填满时份额不会当场归零。
    const refundEnabled = p(nextRefundRaw) > 0 || buyResultStatus === "refund";
    if (!recalculateBuyUnitsFromInputs({ refundRaw: nextRefundRaw, refundEnabled, recalculateFeeFromRate: shouldRecalculateFeeFromRateForCurrentInputs() })) {
      calculateBuyUnits(amount, fee, nextRefundRaw, nav, refundEnabled, true);
    }
  }

  function handleFeeInputChange(nextFeeRaw: string) {
    suppressFeeAutoCalcRef.current = false;
    if (isFeeInputEdit(nextFeeRaw, fee)) setFeeEdited(true);
    setFee(nextFeeRaw);
    calculateUnitsAfterFeeChange(nextFeeRaw);
  }

  function calculateFeeFromRate(nextRateRaw: string) {
    suppressFeeAutoCalcRef.current = false;
    setFeeEdited(prev => prev ? false : prev);
    const recalculateOptions = {
      feeRateRaw: nextRateRaw,
      recalculateFeeFromRate: true,
    };
    if (recalculateBuyUnitsFromInputs(recalculateOptions)) return;
    if (recalculateRedeemAmountsFromTerms(recalculateOptions)) return;
    if (isRedeemLike(subtype)) return;

    unitsEditedRef.current = false;
    const rateCalc = buildInvestmentCalculation({ feeRaw: "", feeRateRaw: nextRateRaw });
    const nextFee = rateCalc.computedFee;
    const feeChanged = p(nextFee) !== p(fee);
    setFee(prev => prev === nextFee ? prev : nextFee);

    const nextCalc = buildInvestmentCalculation({
      feeRaw: nextFee,
      feeRateRaw: nextRateRaw,
      refundEnabled: buyResultStatus === "refund",
    });
    setUnits(prev => prev === nextCalc.computedUnits ? prev : nextCalc.computedUnits);

    if (feeChanged && isRedeemLike(subtype)) {
      const gross = redeemGrossAmount > 0 ? redeemGrossAmount : p(amount);
      if (gross > 0) setArrivalAmount(fundNetArrivalAmount(gross, p(nextFee)).toFixed(2));
    }
  }

  // When the apply date changes, update the confirm and arrival dates.
  // The arrival date is a terminal field; it only back-fills arrivalDays and must not drive confirmDate.
  useEffect(() => {
    if (mode === "edit" && !editAutoNavEnabledRef.current) return;
    // 贵金属是实时成交：没有 T+N 确认环节，资金当天划转，到账日就跟成交日一致，
    // 不再按「确认日 + 到账天数」推到未来（用户手改过到账日则保留）。
    if (productType === "metal") {
      if (applyDate && !arrivalDateEditedRef.current) setArrivalDate(applyDate);
      return;
    }
    if (isDividend(subtype) && applyDate && !arrivalDateEditedRef.current) {
      setArrivalDate(applyDate);
      return;
    }
    if ((isBuyLike(subtype) || isRedeemLike(subtype)) && applyDate && confirmDays >= 0) {
      const nextConfirmDate = addFundTradingDays(applyDate, confirmDays);
      setConfirmDate(nextConfirmDate);
      // Arrival date = confirm date + N trading days (same rule as the server).
      if (!arrivalDateEditedRef.current) {
        setArrivalDate(arrivalDays > 0 ? addFundTradingDays(nextConfirmDate, arrivalDays) : nextConfirmDate);
      }
    }
  }, [applyDate, confirmDays, subtype, open, mode, productType]);

  // When the user edits the arrival date, back-calculate arrivalDays.
  const arrivalDateEditedRef = useRef(false);
  const arrivalDaysEditedRef = useRef(false);
  function onArrivalDateChange(val: string) {
    setArrivalDate(val);
    arrivalDateEditedRef.current = true;
    arrivalDaysEditedRef.current = true;
    flashLockedConfirmRuleHint("arrival");
    // 库里已写死 T+N → 只读：改到账日期不反推改写 arrivalDays（显示库里的值）。
    // 查询还没回来时先挂起，等确认「库里没有行」再补算。
    if (confirmRuleLockedRef.current !== false) {
      if (confirmRuleLockedRef.current === null) {
        pendingDeriveArrivalRef.current = { val, base: confirmDate || applyDate };
      }
      return;
    }
    deriveArrivalDaysFromArrivalDate(val);
  }

  // Held-fund flows restrict fund choices by application date; only create mode auto-fills redeem units.
  useEffect(() => {
    if (isFundRedeemAsOfMode) {
      if (mode !== "create") return;
      if (!redeemAvailableUnitsByFund || !fundCode) return;
      const availableUnits = redeemAvailableUnitsByFund.get(fundCode) ?? 0;
      if (availableUnits <= 0.0001) {
        changeFundCode("");
        setFundName("");
        setHoldingSearch("");
        setUnits("");
        return;
      }
      // 用户自定义过交易份额后，一律不再自动覆盖：只改交易日期、甚至该日期的可交易份额
      // 变了，也保留用户输入（与理财/债券赎回一致）。超额由提交校验提示
      // （investForm.alert.redeemUnitsExceed）。重新选基金或切换交易类型会重置
      // unitsEditedRef，届时才重新按可交易份额回填。
      if (unitsEditedRef.current) return;
      setUnits(formatUnits(availableUnits));
      return;
    }
    if (isFundHoldingAsOfMode) {
      if (mode !== "create" || !holdingsAsOfDate || !fundCode) return;
      const availableUnits = redeemAvailableUnitsByFund?.get(fundCode) ?? 0;
      if (availableUnits <= 0.0001) {
        changeFundCode("");
        setFundName("");
        setHoldingSearch("");
      }
      return;
    }
    if (mode !== "create") return;
    if (!isRedeemLike(subtype) || unitsEditedRef.current || !fundCode || !effectiveHoldings) return;
    const h = effectiveHoldings.find(p => p.fundCode === fundCode);
    if (h && h.units > 0) setUnits(formatUnits(Number(h.units)));
  }, [applyDate, effectiveHoldings, fundCode, fundUnitsDecimals, holdingsAsOfDate, isFundHoldingAsOfMode, isFundRedeemAsOfMode, mode, redeemAvailableUnitsByFund, subtype]);

  useEffect(() => {
    const code = fundCode.trim();
    if (openingMode) return;
    if (!confirmDate || !code || !showUnitsFor(subtype, productType)) return;
    if (productType === "metal") return;
    // 货基不取净值：接口返回的是每万份收益，填进净值框就会把份额算错。
    if (productType === "money") return;
    if (mode === "edit" && !editAutoNavEnabledRef.current) {
      // 编辑模式默认尊重记录里已保存的净值（只有改动日期/代码时才重取）。
      // 例外：记录本身没有净值的普通买入（例如尚未回填净值的定投买入）——不补取
      // 净值就永远算不出份额，改动买入金额时份额也无法联动。
      if (nav.trim() || subtype !== "buy" || buyResultStatus === "refund") return;
    }
    // Source fields drive NAV lookup; buy-flow units are terminal output and must not retrigger it.
    // Debounce NAV fetching to avoid consecutive requests when date/code link.
    if (navDebounce.current) clearTimeout(navDebounce.current);
    navDebounce.current = setTimeout(() => {
      const fetchKey = `${toAccountId}:${code}:${applyDate}:${confirmDate}:${subtype}`;
      if (lastNavFetchKey.current === fetchKey) return;
      lastNavFetchKey.current = fetchKey;
      setNavLoading(true);
      fetch(buildFundNavUrl(code, confirmDate, toAccountId, applyDate, subtype))
        .then(r => r.json())
        .then(d => {
          if (d.ok && d.nav) {
            const nextNav = String(d.nav);
            setNavFromApi(nextNav);
            setNavActualDate(d.date && d.date !== confirmDate ? d.date : null);
            const recalculated = subtype === "buy"
              ? recalculateBuyUnitsFromInputs({
                  navRaw: nextNav,
                  // 自动补取净值只补「份额」，不顺手改手续费：编辑模式下记录里已保存的
                  // 手续费不能因为打开弹窗就被费率覆盖。
                  recalculateFeeFromRate: mode === "create" && shouldRecalculateFeeFromRateForCurrentInputs(),
                })
              : recalculateRedeemAmountsFromNav(nextNav);
            if (!recalculated && isBuyLike(subtype)) {
              calculateBuyUnits(amount, fee, arrivalAmount, nextNav);
            }
          }
        })
        .catch(() => {})
        .finally(() => setNavLoading(false));
    }, 500);
    return () => { if (navDebounce.current) clearTimeout(navDebounce.current); };
  }, [amount, applyDate, arrivalAmount, buyResultStatus, confirmDate, fee, feeEdited, feeRate, feeRateEdited, fundCode, mode, openingMode, productType, subtype, toAccountId]);

  function resetForCreate(keepSubtype = false, options?: { preferDefaults?: boolean }) {
    setConversionEntry(false);
    // Read current fund from URL at click time (defaults prop may be stale from SSR)
    let urlFundCode = "";
    if (!options?.preferDefaults) {
      try {
        const q = new URLSearchParams(window.location.search);
        const view = q.get("view") ?? "";
        if (view === "investfund" || view === "investmoney") urlFundCode = q.get("fundCode") ?? "";
      } catch { /* SSR guard */ }
    }

    if (!keepSubtype) {
      applyProductType(fixedProductType);
      const defaultSubtype = defaults?.subtype;
      setSubtype(
        defaultSubtype && PRODUCT_SUBTYPES[fixedProductType].flat().includes(defaultSubtype)
          ? defaultSubtype
          : "buy",
      );
      setCashAccountId("");
      investmentAccountTouchedRef.current = false;
      setToAccountId(defaultAccountId);
      setMetalTypeId("");
      setMetalUnitId("");
      const nextFundCode = urlFundCode ? urlFundCode : (defaults?.fundCode ?? "");
      const nextFundName = urlFundCode ? (defaults?.fundName ?? urlFundCode) : (defaults?.fundName ?? "");
      const nextConfirmDays = typeof defaults?.confirmDays === "number" ? defaults.confirmDays : Number(defaults?.confirmDays) || 0;
      setFundCode(nextFundCode);
      setFundName(nextFundName);
      setHoldingSearch(nextFundCode ? `${nextFundCode} ${nextFundName || nextFundCode}` : "");
      setFeeRate(defaults?.feeRate ?? "0");
      setConfirmDays(nextConfirmDays);
      setConfirmDate(addFundTradingDays(today, nextConfirmDays));
      setFeeRateEdited(false);
      // 新一轮填写从「没改过 T+N」开始：否则上一轮的编辑标记会让规则查询与锁定提示一直失效。
      clearConfirmDaysEdited();
    }
    // Reset date, amount, units, NAV, fee, and memo.
    setMetalExtractTab(false);
    setMetalExtractPreference({});
    metalExtractSubmitRef.current = null;
    setApplyDate(today);
    cashAccountTouchedRef.current = false;
    cashAccountAutoRef.current = false;
    prevSavedDateRef.current = null;
    setArrivalDate("");
    setArrivalAmount("");
    refundAmountEditedRef.current = false;
    setArrivalDays(2);
    arrivalDateEditedRef.current = false;
    arrivalDaysEditedRef.current = false;
    setNav("");
    setNavActualDate(null);
    lastNavFetchKey.current = "";
    setNavLoading(false);
    setUnits("");
    setAmount("");
    setFee("");
    setFeeEdited(false);
    setMemo("");
    unitsEditedRef.current = false;
    amountEditedRef.current = false;
    navEditedRef.current = false;
  }

  useEffect(() => {
    if (!openSignal) return;
    if (mode === "edit" && entry) {
      setOpen(true);
      return;
    }
    if (mode !== "create") return;
    resetForCreate(false, { preferDefaults: true });
    setOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entry, mode, openSignal, defaults?.fundCode, defaults?.fundName, defaults?.fundUnits, defaults?.confirmDays, defaults?.feeRate]);

  // 嵌入模式（统一期初建账窗口）：挂载即以「期初建账」口径打开（无资金账户、单边分录）。
  useEffect(() => {
    if (!embedded || mode !== "create") return;
    resetForCreate(false, { preferDefaults: true });
    setOpeningMode(true);
    setSubtype("buy");
    setCashAccountId("");
    requestIdRef.current = `opening-investment-${Date.now()}`;
    setOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [embedded, mode]);

  async function handleFundCodeBlur() {
    if (!open) return;
    const code = fundCode.trim();
    if (!code || code.length !== 6) return;

    const unchangedEditCode = mode === "edit" && code === initFundCode && !!initFundName;
    if (unchangedEditCode) return;

    const holdingName = findFundNameFromHoldings(code);
    if (holdingName) {
      setFundName(holdingName);
    } else {
      setNameLoading(true);
      try {
        const res = await fetch(`/api/v1/fund/name?code=${encodeURIComponent(code)}`);
        const data = await res.json();
        if (data.ok && data.name) setFundName(data.name);
      } catch {} finally {
        setNameLoading(false);
      }
    }

    if (!openingMode && !feeRateEdited) {
      fetch(`/api/v1/fund/fee-rate?accountId=${encodeURIComponent(toAccountId)}&fundCode=${encodeURIComponent(code)}&feeType=${isRedeemLike(subtype) ? "redeem" : "buy"}${confirmDate ? `&effectiveDate=${encodeURIComponent(confirmDate)}` : ""}`)
        .then(r => r.json())
        .then(d => {
          if (!d.ok || d.rate == null || feeRateEdited) return;
          const nextRate = String(d.rate);
          setFeeRate(prev => prev === nextRate ? prev : nextRate);
          if (mode === "create") calculateFeeFromRate(nextRate);
        })
        .catch(() => {});
    }
  }

  /**
   * 贵金属取价：按「品种 + 计量单位」查行情（不依赖账户已有持仓）。
   * 与基金净值的差别是只有一个当日价，没有按日期回放的历史序列，所以不看交易日期。
   */
  async function fetchMetalPrice() {
    const metalType = selectedMetalType();
    const metalUnit = selectedMetalUnit();
    if (!metalType || !metalUnit) {
      window.alert(t("investForm.alert.selectMetalTypeOrUnit"));
      return;
    }
    setNavLoading(true);
    try {
      const params = new URLSearchParams({ metalTypeId: metalType.id, metalUnitId: metalUnit.id });
      const res = await fetch(`/api/v1/precious-metals/prices/quote?${params.toString()}`);
      const data = await res.json().catch(() => null);
      if (!data?.ok || !(Number(data.data?.price) > 0)) {
        window.alert(data?.error ?? t("investForm.alert.metalPriceFetchFailed"));
        return;
      }
      const nextNav = String(data.data.price);
      setNavFromApi(nextNav);
      // 贵金属实时成交、没有确认日，比较基准就是成交日（申请日）。
      // 行情日期与之不同则标出来（周末/节假日取到的是最近一个交易日的收盘价）。
      const tradeDate = applyDate;
      const quoteDate = String(data.data.priceDate ?? "");
      setNavActualDate(quoteDate && quoteDate !== tradeDate ? quoteDate : null);
      const recalculated = subtype === "buy"
        ? recalculateBuyUnitsFromInputs({
            navRaw: nextNav,
            recalculateFeeFromRate: shouldRecalculateFeeFromRateForCurrentInputs(),
          })
        : recalculateRedeemAmountsFromNav(nextNav);
      if (!recalculated && isBuyLike(subtype)) {
        calculateBuyUnits(amount, fee, arrivalAmount, nextNav, buyResultStatus === "refund", true);
      }
    } catch (err) {
      window.alert(err instanceof Error ? err.message : t("investForm.alert.navFetchError"));
    } finally {
      setNavLoading(false);
    }
  }

  async function fetchNav() {
    if (productType === "metal") {
      await fetchMetalPrice();
      return;
    }
    // 货基净值恒为 1，没有可取的净值；万份收益属于收益数据，不进这张表单。
    if (productType === "money") return;
    if (!fundCode) return;
    const fetchDate = confirmDate || applyDate;
    setNavLoading(true);
    try {
      const res = await fetch(buildFundNavUrl(fundCode, fetchDate, toAccountId, applyDate, subtype));
      const data = await res.json();
      if (data.ok && data.nav) {
        const nextNav = String(data.nav);
        setNavFromApi(nextNav);
        setNavActualDate(data.date && data.date !== fetchDate ? data.date : null);
        lastNavFetchKey.current = `${toAccountId}:${fundCode.trim()}:${fetchDate}`;
        const recalculated = subtype === "buy"
          ? recalculateBuyUnitsFromInputs({
              navRaw: nextNav,
              recalculateFeeFromRate: shouldRecalculateFeeFromRateForCurrentInputs(),
            })
          : recalculateRedeemAmountsFromNav(nextNav);
        if (!recalculated && isBuyLike(subtype)) {
          calculateBuyUnits(amount, fee, arrivalAmount, nextNav, buyResultStatus === "refund", true);
        }
      } else {
        clearUnavailableNav();
        window.alert(data.error ?? t("investForm.alert.navFetchFailed", { code: fundCode, date: fetchDate }));
      }
    } catch (err) {
      clearUnavailableNav();
      window.alert(err instanceof Error ? err.message : t("investForm.alert.navFetchError"));
    } finally {
      setNavLoading(false);
    }
  }

  async function onSubmit(e: FormEvent<HTMLFormElement>, keepOpen = false) {
    e.preventDefault();
    if (submitting) return;
    // 「提取实物」页签走独立的提取实物动作：金额/成本由服务端按平均成本结转，
    // 不套用普通投资表单的金额、份额、净值校验与 FormData。
    if (isMetalExtractTab) {
      if (!extractAction) return;
      const built = metalExtractSubmitRef.current?.();
      if (!built) return;
      if (!built.ok) { window.alert(built.error); return; }
      setSubmitting(true);
      setOpen(false);
      setSubmitting(false);
      runBackgroundCommit({
        id: `metal-extract-save:${entry?.id ?? "new"}`,
        title,
        steps: [
          {
            label: t("liabilityShell.saving"),
            run: async () => {
              try {
                const res = await extractAction(built.formData);
                return res.ok ? { ok: true } : { ok: false, error: res.message || t("txForm.alert.saveFailed") };
              } catch (err) {
                return { ok: false, error: err instanceof Error ? err.message : t("txForm.alert.saveFailed") };
              }
            },
          },
        ],
        successLabel: t("backgroundTask.done"),
        onSuccess: () => {
          setSubmitting(false);
          if (mode === "create") resetForCreate();
          requestAnimationFrame(() => {
            const accountIds = compactFinanceAccountIds([toAccountId]);
            recordRecentAccounts(accountIds);
            dispatchFinanceDataChanged({ reason: "metal-extract", accountIds });
          });
        },
        onFailure: (errorCode) => {
          setSubmitting(false);
          setOpen(true);
          showToast({
            message: `${t("txForm.alert.saveFailed")}：${errorCode || t("txForm.alert.saveFailed")}`,
            tone: "error",
            duration: 9000,
          });
        },
      });
      return;
    }
    const openingCostPrice = productType === "money" ? MONEY_FUND_NAV : p(nav);
    const openingCostAmount = Math.round(openingCostPrice * p(units) * 100) / 100;
    const finalAmount = openingMode ? openingCostAmount : p(amount);
    // 基金 / 货币基金 / 贵金属只记份额（克数）也可以：赠送、实物交接、或导入后现金金额未知时，
    // 数量是唯一已知的事实，金额允许为 0（买入、赎回都适用）。提交前会再弹一次确认。
    const allowsZeroAmountEntry =
      !openingMode &&
      (productType === "fund" || productType === "money" || productType === "metal") &&
      (subtype === "buy" || subtype === "redeem") &&
      p(units) > 0 &&
      finalAmount === 0;
    // Dividend reinvest changes fund-side units only; it does not create a cash amount.
    if (openingMode) {
      // 期初建账：成本 = 成本价 × 份额，两项都要填；金额是派生值。
      if (!fundCode.trim()) {
        window.alert(t("investForm.alert.openingFundCodeRequired"));
        return;
      }
      if (productType !== "money" && p(nav) <= 0) {
        window.alert(t("investForm.alert.openingCostPriceRequired"));
        return;
      }
      if (p(units) <= 0) {
        window.alert(t("investForm.alert.openingUnitsRequired"));
        return;
      }
    } else if (isDividend(subtype) && subtype !== "dividend_cash") {
      // Only validate units; do not block an empty amount.
    } else if (allowsZeroAmountEntry) {
      // 有了份额/克数就不校验金额（0 / 留空都按 0 处理）。
    } else if (!amount.trim() || finalAmount < 0) {
      window.alert(t("investForm.alert.invalidAmount"));
      return;
    }
    if (!openingMode && !isDividend(subtype) && confirmDate && confirmDate < applyDate) { window.alert(t("investForm.alert.confirmDateBeforeApply")); return; }

    const userClearedUnits =
      mode === "edit" &&
      unitsEditedRef.current &&
      !units.trim();
    const shouldUseConfirmedBuyUnits =
      subtype === "buy" &&
      buyResultStatus === "refund" &&
      p(arrivalAmount) > 0 &&
      !userClearedUnits;
    const redeemAsOfUnits = isRedeemLike(subtype) && redeemAvailableUnitsByFund
      ? (redeemAvailableUnitsByFund.get(fundCode.trim()) ?? 0)
      : 0;
    const typedUnits = p(units);
    const shouldUseRedeemAsOfUnits = isFundRedeemAsOfMode &&
      redeemAsOfUnits > 0.0001 &&
      !unitsEditedRef.current &&
      (mode === "create" || typedUnits <= 0 || typedUnits > redeemAsOfUnits + 0.0001);
    const rawFinalUnits = shouldUseConfirmedBuyUnits
      ? (computedUnits ? p(computedUnits) : 0)
      : userClearedUnits
        ? 0
        : shouldUseRedeemAsOfUnits
          ? redeemAsOfUnits
          : (typedUnits > 0 ? typedUnits : (redeemAsOfUnits > 0 ? redeemAsOfUnits : (computedUnits ? p(computedUnits) : 0)));
    // 货基手工分红按 1 元/份、精确到分（与每日结转和手工收益接口同口径），
    // 且可填负数（负收益减少份额）；parseNumber 会把负数归零，这里必须用带符号解析。
    const isMoneyManualIncome = productType === "money" && subtype === "dividend_reinvest";
    const finalUnits = isMoneyManualIncome
      ? roundFundUnits(parseSignedNumber(units), 2)
      : rawFinalUnits > 0
        ? roundFundUnits(rawFinalUnits, fundUnitsDecimals)
        : 0;
    if (subtype === "dividend_reinvest" && (isMoneyManualIncome ? finalUnits === 0 : finalUnits <= 0)) {
      window.alert(isMoneyManualIncome
        ? t("moneyFundManualIncome.invalidAmount")
        : t("fundUnitsReconcile.enterValidUnits"));
      return;
    }
    // 退款额已覆盖全部本金（可购本金 ≤ 0）时，份额必须显式落成 0。编辑态若省掉
    // fundUnits 字段，服务端会当成「不修改」保留旧份额，只有展示层按退款派生才
    // 看着是 0，持仓汇总仍按旧份额计算。
    const unitsMustBeCleared =
      subtype === "buy" &&
      buyResultStatus === "refund" &&
      p(arrivalAmount) > 0 &&
      investmentCalculation.confirmedBuyAmount - investmentCalculation.effectiveFee <= 0;
    const finalFee = investmentCalculation.effectiveFee;
    const finalFeeRate = p(feeRate);
    const currentMetalType = productType === "metal" ? selectedMetalType() : null;
    const currentMetalUnit = productType === "metal" ? selectedMetalUnit() : null;
    if (productType === "metal" && !currentMetalType) {
      window.alert(t("investForm.alert.selectMetalType"));
      return;
    }
    if (productType === "metal" && !currentMetalUnit) {
      window.alert(t("investForm.alert.selectMetalUnit"));
      return;
    }
    const finalFundCode = productType === "metal" ? "" : fundCode.trim();
    const finalFundName = productType === "metal" ? "" : fundName.trim();

    if (isFundHoldingAsOfMode && (mode === "create" || redeemAvailableUnitsByFund)) {
      const availableUnits = redeemAvailableUnitsByFund?.get(finalFundCode) ?? 0;
      const currentUnits = holdingUnitsByFund.get(finalFundCode) ?? 0;
      const redeemLimitUnits = isFundRedeemAsOfMode
        ? availableUnits
        : availableUnits > 0.0001 ? availableUnits : currentUnits;
      if (!finalFundCode || redeemLimitUnits <= 0.0001) {
        window.alert(t("investForm.alert.selectRedeemFund"));
        return;
      }
      if (isFundRedeemAsOfMode && finalUnits <= 0) {
        window.alert(t("investForm.alert.redeemUnitsPositive"));
        return;
      }
      if (isFundRedeemAsOfMode && finalUnits > redeemLimitUnits + 0.0001) {
        window.alert(t("investForm.alert.redeemUnitsExceed", { units: formatUnits(redeemLimitUnits) }));
        return;
      }
    }

    // 贵金属赎回：账户里该品种/单位的账面克数就是上限。查不到持仓（如导入的历史记录、
    // 账户刚改过）时不拦，否则用户没法补记已经在账外的旧交易。
    if (productType === "metal" && isRedeemLike(subtype) && metalAvailable && finalUnits > metalAvailable.quantity + 0.0001) {
      window.alert(t("investForm.alert.metalRedeemUnitsExceed", {
        quantity: formatUnits(metalAvailable.quantity),
        unit: metalAvailable.metalUnitName,
      }));
      return;
    }

    if (allowsZeroAmountEntry) {
      // 金额 0 是「有数量、没金额」的记账（赠送/实物/导入未补现金），交给用户确认：
      // 回车或点「确认」即保存，取消（Esc / 点遮罩 / 取消按钮）返回窗口继续改金额。
      const confirmedZeroAmount = await showConfirmDialog({
        title: t("investForm.zeroAmountConfirm.title"),
        message: t("investForm.zeroAmountConfirm.message", { units: formatUnits(finalUnits) }),
        confirmLabel: t("investForm.zeroAmountConfirm.confirm"),
        cancelLabel: t("common.cancel"),
      });
      if (!confirmedZeroAmount) return;
    }

    const effectiveAmount = subtype === "dividend_reinvest" ? 0 : finalAmount;
    const shouldSubmitCashAccount = subtype !== "dividend_reinvest" && !openingMode;
    const shouldSubmitFundNavFields = !isDividend(subtype) || subtype === "dividend_reinvest";

    const isCreateMode = mode === "create";
    // 库里已有该基金的 T+N（只读）：本页的日期调整只写这笔记录，连 auto 写入也不发。
    // 只有「库里还没有行」时才可能首次赋值。
    const shouldWriteConfirmRule =
      !openingMode &&
      !confirmRuleLocked &&
      !isDividend(subtype) &&
      (isCreateMode || confirmDaysEdited || arrivalDaysEditedRef.current);
    const confirmRuleBody =
      productType !== "metal" && fundCode.trim() && confirmDays >= 0 && shouldWriteConfirmRule
        ? {
            accountId: toAccountId,
            // 自动写入：已有行不会被交易表单改写（服务端也会按行存在性再判一次）。
            auto: true,
            rows: [{
              fundCode: fundCode.trim(),
              ...(isCreateMode || confirmDaysEdited ? { days: isDividend(subtype) ? 0 : confirmDays } : {}),
              ...(isCreateMode || arrivalDaysEditedRef.current ? { arrivalDays } : {}),
            }],
          }
        : null;

    // Write the new rate for this confirm date only when the user edited the rate manually.
    if (!openingMode && mode === "create" && feeRateEdited && !isDividend(subtype) && (productType === "fund" || productType === "money") && fundCode.trim() && showFeeFor(subtype, productType)) {
      fetch("/api/v1/fund/fee-rate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId: toAccountId, fundCode: fundCode.trim(), rate: finalFeeRate, feeType: isRedeemLike(subtype) ? "redeem" : "buy", effectiveDate: confirmDate || applyDate }),
      }).catch(() => {});
    }

    const formData = new FormData();
    // The business date is the application date; arrivalDate remains the cash-side arrival date.
    const effectiveDate = applyDate;
    const submitSubtype: FundSubtype = subtype;
    const submitEntry = mode === "edit" ? (eventEditEntry ?? entry ?? null) : null;
    const submitSource = mode === "edit" ? (submitEntry?.source ?? "") : "";

    if (mode === "edit" && (submitEntry || editEntryId)) {
      formData.set("intent", "editInvestment");
      formData.set("entryId", editEntryId || submitEntry?.id || "");
      formData.set("transactionId", submitEntry?.transactionId || editEntryId || "");
      formData.set("subtype", submitSubtype);
      formData.set("fundSubtype", submitSubtype);
      if (submitSource && !(submitSubtype === "buy" && submitSource === "regular_invest_refund")) formData.set("source", submitSource);
      formData.set("buyResultStatus", submitSubtype === "buy" ? buyResultStatus : "normal");
      if (linkedRefundEntryId) formData.set("linkedRefundEntryId", linkedRefundEntryId);
      formData.set("date", effectiveDate);
      formData.set("amount", String(effectiveAmount));
      formData.set("memo", memo.trim());
      formData.set("fundCode", finalFundCode);
      formData.set("fundName", finalFundName);
      formData.set("fundProductType", productType);
      if (productType === "metal" && currentMetalType && currentMetalUnit) {
        formData.set("metalTypeId", currentMetalType.id);
        formData.set("metalTypeName", currentMetalType.name);
        formData.set("metalUnitId", currentMetalUnit.id);
        formData.set("metalUnitName", currentMetalUnit.symbol ? `${currentMetalUnit.name}(${currentMetalUnit.symbol})` : currentMetalUnit.name);
        formData.set("metalQuantity", finalUnits > 0 ? String(finalUnits) : "");
        formData.set("metalUnitPrice", nav.trim());
        formData.set("metalFee", fee.trim());
      }
      if (!isDividend(subtype) || subtype === "dividend_reinvest") {
        formData.set("fundUnits", finalUnits > 0 ? String(finalUnits) : "");
      }
      if (shouldSubmitFundNavFields) {
        // 货基落库净值恒为 1（万份收益不进这张表）。
        formData.set("fundNav", productType === "money" ? "1" : (nav.trim() ? String(p(nav)) : ""));
        if (!isDividend(subtype)) formData.set("fundFee", finalFee > 0 ? String(finalFee) : "");
        formData.set("fundConfirmDate", confirmDate || "");
      }
      formData.set("accountId", toAccountId);
      formData.set("toAccountId", toAccountId);
      if (shouldSubmitCashAccount) formData.set("cashAccountId", cashAccountId || "");
      if (isDividend(subtype)) {
        formData.set("fundArrivalDate", arrivalDate || effectiveDate);
      } else {
        formData.set("fundArrivalDate", arrivalDate || "");
        formData.set("fundArrivalAmount", isRedeemLike(subtype) && arrivalAmount.trim() ? String(p(arrivalAmount)) : "");
        if (subtype === "buy" && buyResultStatus === "refund") {
          formData.set("refundAmount", arrivalAmount.trim() ? String(p(arrivalAmount)) : "");
          formData.set("refundDate", arrivalDate || confirmDate || effectiveDate);
        }
      }
      if (!isDividend(subtype) && showFeeFor(subtype, productType)) {
        formData.set("feeRate", feeRate.trim() ? feeRate : "");
        if (feeRateEdited) formData.set("feeRateEdited", "1");
      }
      if (!isDividend(subtype)) {
        formData.set("confirmDays", String(confirmDays));
        formData.set("arrivalDays", String(arrivalDays));
      }
    } else {
      formData.set("type", "investment");
      formData.set("subtype", subtype);
      formData.set("fundSubtype", subtype);
      if (openingMode) formData.set("source", "opening");
      formData.set("buyResultStatus", subtype === "buy" ? buyResultStatus : "normal");
      formData.set("accountId", toAccountId);
      if (shouldSubmitCashAccount && cashAccountId) formData.set("cashAccountId", cashAccountId);
      formData.set("date", effectiveDate);
      formData.set("amount", String(effectiveAmount));
      // 基金/货币基金：备注留空就真的留空，让服务端生成「资金侧：基金买入 代码 名称」「基金侧：资金来源 账户」。
      // 以前这里用基金名称顶替备注，会把自动文案覆盖成「只有基金名称」，并且被当成用户自定义备注。
      // 其它产品（理财/存款/贵金属）保持原有「名称即备注」的行为。
      const isFundLikeProduct = productType === "fund" || productType === "money";
      formData.set(
        "note",
        memo.trim() || (isFundLikeProduct ? "" : (finalFundName || finalFundCode)),
      );
      formData.set("fundProductType", productType);
      if (finalFundCode) formData.set("fundCode", finalFundCode);
      if (finalFundName) formData.set("fundName", finalFundName);
      if (productType === "metal" && currentMetalType && currentMetalUnit) {
        formData.set("metalTypeId", currentMetalType.id);
        formData.set("metalTypeName", currentMetalType.name);
        formData.set("metalUnitId", currentMetalUnit.id);
        formData.set("metalUnitName", currentMetalUnit.symbol ? `${currentMetalUnit.name}(${currentMetalUnit.symbol})` : currentMetalUnit.name);
        formData.set("metalQuantity", finalUnits > 0 ? String(finalUnits) : "");
        formData.set("metalUnitPrice", nav.trim());
        formData.set("metalFee", fee.trim());
      }
      if (!isDividend(subtype) || subtype === "dividend_reinvest") {
        if (finalUnits > 0) formData.set("fundUnits", String(finalUnits));
        // 空串 = 显式清零（服务端把「有该字段但值为空」解析为 null），
        // 与创建态一致；字段缺失才是「不修改」。
        else if (unitsMustBeCleared || userClearedUnits) formData.set("fundUnits", "");
      }
      if (shouldSubmitFundNavFields) {
        if (productType === "money") formData.set("fundNav", "1");
        else if (p(nav) > 0) formData.set("fundNav", String(p(nav)));
        if (!openingMode && !isDividend(subtype)) formData.set("fundFee", finalFee > 0 ? String(finalFee) : "");
        if (!openingMode && confirmDate) formData.set("fundConfirmDate", confirmDate);
      }
      if (isDividend(subtype)) {
        if (arrivalDate) formData.set("fundArrivalDate", arrivalDate);
      } else if (isRedeemLike(subtype)) {
        if (arrivalDate) formData.set("fundArrivalDate", arrivalDate);
        if (isRedeemLike(subtype) && p(arrivalAmount) > 0) formData.set("fundArrivalAmount", String(p(arrivalAmount)));
      } else if (subtype === "buy" && buyResultStatus === "refund") {
        formData.set("fundArrivalDate", arrivalDate || confirmDate || effectiveDate);
        formData.set("refundAmount", p(arrivalAmount) > 0 ? String(p(arrivalAmount)) : "");
        formData.set("refundDate", arrivalDate || confirmDate || effectiveDate);
      }
      if (!openingMode) formData.set('arrivalDays', String(arrivalDays));
    }
    formData.set("tagIds", JSON.stringify(selectedTagIds));

    // 编辑保存不等写库（2026-12-04 用户裁定）：先把新值落到本地行、立即关窗，
    // 服务端动作在后台跑完再广播刷新；失败时回滚这一行并提示。
    // 创建态保持原样（要等新 id、要支持「保存并继续」）。
    if (mode === "edit" && editAction) {
      const entryIdForPatch = String(editEntryId || submitEntry?.id || "");
      const rollback = entryIdForPatch && onOptimisticEntryPatch
        ? onOptimisticEntryPatch(entryIdForPatch, buildOptimisticEditPatch(formData))
        : null;
      setSubmitting(true);
      setOpen(false);
      void (async () => {
        const refreshDetail = () => {
          const accountIds = compactFinanceAccountIds([toAccountId, cashAccountId]);
          recordRecentAccounts(accountIds);
          dispatchFinanceDataChanged({ reason: "investment-save", accountIds });
        };
        // 写库被拒（业务拒绝 / 连不上）：把这一行退回原值，弹窗带着草稿重开并把原因写在窗口里。
        const rejectWithDraft = (message: string) => {
          rollback?.();
          setSaveError(message);
          // 用户已经自己重新打开过（表单已重置），就只提示原因，别再动窗口状态。
          if (openStateRef.current) return;
          reopenWithDraftRef.current = true;
          setOpen(true);
        };
        try {
          let res: { ok: true } | { ok: false; error: string } | null = null;
          let lastError: unknown = null;
          for (let attempt = 0; attempt <= EDIT_SAVE_RETRY_DELAYS_MS.length; attempt += 1) {
            try {
              res = await editAction(formData);
              lastError = null;
              break;
            } catch (error) {
              lastError = error;
              if (attempt >= EDIT_SAVE_RETRY_DELAYS_MS.length) break;
              console.warn(`[investment-edit] 写库失败，${EDIT_SAVE_RETRY_DELAYS_MS[attempt]}ms 后重试`, error);
              await new Promise((resolve) => setTimeout(resolve, EDIT_SAVE_RETRY_DELAYS_MS[attempt]));
            }
          }
          if (lastError) {
            const reason = lastError instanceof Error && lastError.message ? `：${lastError.message}` : "";
            rejectWithDraft(`${t("investForm.alert.saveFailed")}${reason}`);
            requestAnimationFrame(refreshDetail);
            return;
          }
          if (res && !res.ok) {
            // 业务拒绝（对账锁定 / 份额超限 / 余额校验…）：重试结果不会变，直接把用户送回弹窗改。
            rejectWithDraft(res.error);
          }
          if (confirmRuleBody) {
            fetch("/api/v1/fund/confirm-days", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(confirmRuleBody),
            }).catch(() => {});
          }
          requestAnimationFrame(refreshDetail);
        } catch (err) {
          const reason = err instanceof Error && err.message ? `：${err.message}` : "";
          rejectWithDraft(`${t("investForm.alert.saveFailed")}${reason}`);
          requestAnimationFrame(refreshDetail);
        } finally {
          setSubmitting(false);
        }
      })();
      return;
    }

    setSubmitting(true);
    // 「保存并继续」要留着窗口填下一笔：表单立刻换到下一笔，写库交给后台；
    // 其余先在本地校验通过后关窗，写库交给后台，失败再原样打开（草稿不清）。
    const repeatSnapshot = keepOpen && mode === "create" ? captureRepeatDraftSnapshot() : null;
    let repeatNavFetchCancelled = false;
    let advancedRepeatDate: string | null = null;
    if (!keepOpen) {
      setOpen(false);
      setSubmitting(false);
    } else {
      setSubmitting(false);
      advancedRepeatDate = advanceRepeatDraft();
    }
    runBackgroundCommit({
      id: `investment-save:${mode === "edit" ? (entry?.id ?? "edit") : `new:${Date.now()}`}`,
      title,
      steps: [
        {
          label: t("liabilityShell.saving"),
          run: async () => {
            try {
              // 货基「手工分红」页签：份额即收益金额（净值恒 1），走收益结转接口，
              // 不产生现金流水、不扣现金账户；其余页签照常走通用投资写库。
              const res = mode === "create" && productType === "money" && subtype === "dividend_reinvest"
                ? await (async (): Promise<{ ok: true } | { ok: false; error: string }> => {
                    const manualRes = await fetch("/api/v1/fund/money-income/manual", {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({
                        accountId: toAccountId,
                        fundCode: finalFundCode,
                        date: applyDate,
                        amount: finalUnits,
                        note: memo.trim(),
                      }),
                    });
                    const payload = (await manualRes.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
                    return manualRes.ok && payload?.ok === true
                      ? { ok: true }
                      : { ok: false, error: payload?.error || t("moneyFundManualIncome.failed") };
                  })()
                : mode === "edit" && editAction
                  ? await editAction(formData)
                  : await createAction(formData);
              return res.ok ? { ok: true } : { ok: false, error: res.error };
            } catch (err) {
              return { ok: false, error: err instanceof Error ? err.message : (mode === "edit" ? t("investForm.alert.saveFailed") : t("txForm.alert.saveFailed")) };
            }
          },
        },
      ],
      successLabel: t("backgroundTask.done"),
      onSuccess: () => {
        if (confirmRuleBody) {
          fetch("/api/v1/fund/confirm-days", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(confirmRuleBody),
          }).catch(() => {});
        }
        if (mode === "create" && requestIdRef.current) {
          notifyAiSuccess(requestIdRef.current);
          requestIdRef.current = null;
        }
        if (!keepOpen && mode === "create") resetForCreate();
        requestAnimationFrame(() => {
          const accountIds = compactFinanceAccountIds([toAccountId, cashAccountId]);
          recordRecentAccounts(accountIds);
          dispatchFinanceDataChanged({
            reason: "investment-save",
            accountIds,
          });
        });
      },
      onFailure: (errorCode) => {
        const fallback = mode === "edit" ? t("investForm.alert.saveFailed") : t("txForm.alert.saveFailed");
        showToast({
          message: `${fallback}：${errorCode || fallback}`,
          tone: "error",
          duration: 9000,
        });
        if (keepOpen) {
          repeatNavFetchCancelled = true;
          if (repeatSnapshot && advancedRepeatDate && applyDateValueRef.current === advancedRepeatDate) {
            restoreRepeatDraftSnapshot(repeatSnapshot);
          }
          return;
        }
        setOpen(true);
      },
    });
    function advanceRepeatDraft(): string | null {
        let advancedDate: string | null = null;
        if (mode === "create") {
          // When saving and continuing, derive the next apply date from the previous save interval.
          const currentDate = applyDate;
          const prev = prevSavedDateRef.current;
          const intervalRaw = prev
            ? Math.round((new Date(currentDate + "T00:00:00Z").getTime() - new Date(prev + "T00:00:00Z").getTime()) / 86400000)
            : 1;
          const interval = intervalRaw >= 7 ? intervalRaw : 1;
          prevSavedDateRef.current = currentDate;
          const [y, m, d] = currentDate.split("-").map(Number);
          const next = new Date(Date.UTC(y, m - 1, d + interval));
          while (next.getUTCDay() === 0 || next.getUTCDay() === 6) next.setUTCDate(next.getUTCDate() + 1);
          const nextDate = next.toISOString().slice(0, 10);
          advancedDate = nextDate;
          setApplyDate(nextDate);
          setConfirmDate(addFundTradingDays(nextDate, confirmDays));
          setNav("");
          setNavLoading(false);
          setFee("");
          setFeeEdited(false);
          setMemo("");
          amountEditedRef.current = false;
          navEditedRef.current = false;
          markConfirmDaysEdited();
          arrivalDateEditedRef.current = false;
          arrivalDaysEditedRef.current = false;
          // Preserve amount and fund, clear nav/units (user re-fetches or enters nav for new date)
          if (amount.trim() && fundCode.trim()) {
            // Check if nav is available in cache for the new date via API
            fetch(buildFundNavUrl(fundCode.trim(), nextDate, toAccountId, nextDate, subtype))
              .then(r => r.json())
              .then(d => {
                if (repeatNavFetchCancelled) return;
                if (d.ok && d.nav) {
                  const nextNav = String(d.nav);
                  setNavFromApi(nextNav);
                  setNavActualDate(d.date && d.date !== nextDate ? d.date : null);
                  const navN = p(nextNav);
                  const amountN = p(amount);
                  const recalculated = subtype === "buy"
                    ? recalculateBuyUnitsFromInputs({
                        navRaw: nextNav,
                        recalculateFeeFromRate: shouldRecalculateFeeFromRateForCurrentInputs(),
                      })
                    : recalculateRedeemAmountsFromNav(nextNav);
                  if (!recalculated && isBuyLike(subtype) && navN > 0 && amountN > 0) {
                    const feeN = p(fee);
                    const effectiveFee = feeEdited ? feeN : (feeN > 0 ? feeN : (amountN * (p(feeRate) / 100)));
                    const refundAmountN = buyResultStatus === "refund" ? Math.max(0, p(arrivalAmount)) : 0;
                    const principal = Math.max(0, amountN - refundAmountN) - effectiveFee;
                    setUnits(principal > 0 ? formatUnits(principal / navN) : "");
                  }
                }
              })
              .catch(() => {});
          }
        }
        return advancedDate;
    }
  }

  async function onDelete() {
    if (deleting || mode !== "edit" || !entry) return;
    setDeleting(true);
    try {
      const data = await deleteEntriesWithLinkedPrompt({
        entryIds: [entry.id],
        confirmMessage: t("investForm.deleteConfirm"),
        t,
      });
      if (!data.ok) {
        if (data.code !== "DELETE_CANCELLED" && data.error !== "已取消删除") window.alert(data.error ?? t("investForm.alert.deleteFailed"));
        return;
      }
      requestAnimationFrame(() => {
        const refreshEntryIds = getDeleteRefreshEntryIds(data, [entry.id]);
        const accountIds = getDeleteRefreshAccountIds(data);
        recordRecentAccounts(accountIds);
        dispatchFinanceDataChanged({ reason: "investment-delete", accountIds, deletedEntryIds: refreshEntryIds, entryIds: refreshEntryIds });
      });
    } catch {
      window.alert(t("investForm.alert.deleteFailed"));
    } finally {
      setDeleting(false);
    }
  }

  const showCode = productType === "fund" || productType === "money" || productType === "metal";
  // 提取实物（贵金属 → 固定资产）只认「提取数量」（2026-11-13 用户裁定）：
  // 品种/单位/单价/手续费全部锁死，金额由服务端按平均成本重算并同步固定资产。
  const isMetalExtractEdit = mode === "edit" && entry?.source === "metal_extract";
  const showFee = showFeeFor(subtype, productType) && !isMetalExtractEdit;
  // 期初建账的成本金额 = 成本价 × 份额（货基面值恒为 1）。
  const openingCostAmount = Math.round((productType === "money" ? MONEY_FUND_NAV : p(nav)) * p(units) * 100) / 100;
  const productShortLabel = productType === "metal" ? t("investment.product.metal") : t("txForm.fund");
  const productAccountLabel = t("investForm.productAccount", { product: productShortLabel });
  const productCodeLabel = t("investForm.productCode", { product: productShortLabel });
  const productNameLabel = t("investForm.productName", { product: productShortLabel });
  const productCodePlaceholder = productType === "metal" ? t("investForm.codePlaceholderMetal") : t("investForm.codePlaceholderFund");
  const productNameReadOnly = productType !== "metal";

  const title = mode === "edit"
    ? t("investForm.editTitle", { product: productShortLabel })
    : t("investForm.createTitle");
  // 页签口径：
  // - 编辑提取实物明细：锁成单项「提取实物」（只改克数，服务端不认 subtype）；
  // - 新建贵金属窗口：买入 / 赎回 / 提取实物（第三个页签就在本窗口里）；
  // - 其余产品：PRODUCT_SUBTYPES 原样。
  const visibleTabIds: string[] = openingMode
    ? ["buy"]
    : isMetalExtractEdit
    ? ["redeem"]
    : [
        ...allSubtypes,
        // 历史记录兜底：产品页签收窄后（货基不再有分红），旧记录仍要有一个自己的页签可停靠。
        ...(allSubtypes.includes(subtype) ? [] : [subtype]),
        ...(showMetalExtractTab ? [METAL_EXTRACT_TAB_ID] : []),
      ];
  const tabLabel = (id: string) =>
    openingMode
      ? t("openingSetup.button")
      : id === METAL_EXTRACT_TAB_ID || isMetalExtractEdit
      ? t("metalExtract.entryButton")
      : subtypeLabel(id as FundSubtype);
  function changeTab(id: string) {
    if (openingMode) return;
    if (id === METAL_EXTRACT_TAB_ID) {
      setMetalExtractTab(true);
      setMetalExtractPreference({ metalTypeId: metalTypeId || undefined, metalUnitId: metalUnitId || undefined });
      return;
    }
    setMetalExtractTab(false);
    selectSubtypeOption(id as FundSubtype);
  }
  useCloseOnNavigation(open, () => {
    setOpen(false);
    if (mode === "create") resetForCreate();
  });

  // Edit mode shows icon buttons; create mode shows the record button.
  const triggerButton = mode === "edit" ? (
    entry ? (
      <div className="flex h-7 shrink-0 items-center gap-1">
        <button type="button" onClick={() => setOpen(true)}
          className="secondary-button h-7 w-7 shrink-0 px-0 text-slate-500 hover:text-blue-600">
          <Pencil className="h-3.5 w-3.5 shrink-0" />
        </button>
        <button type="button" onClick={onDelete} disabled={deleting}
          className="secondary-button h-7 w-7 shrink-0 px-0 text-slate-500 hover:text-red-600 disabled:opacity-50">
          <Trash2 className="h-3.5 w-3.5 shrink-0" />
        </button>
      </div>
    ) : null
  ) : (
    <button type="button" onClick={() => { resetForCreate(); setOpen(true); }}
      className="primary-button h-8 gap-1 px-3 shadow-sm">
      <Plus className="w-4 h-4" />{t("txForm.record")}
    </button>
  );

  return (
    <>
      {!hideTrigger ? triggerButton : null}

      {(open || embedded) && (embedded || typeof document !== "undefined") ? (
        /* 整窗外壳 = `EntryModalShell`：遮罩、层级、标题栏、宽度档位、表单、
           对账只读、FT 页签与卡片、窗口底按钮行全部由它统一（规则见 FolderTabsCard 头注释）。
           `heightMode="natural"`：窗口底边跟着卡片高度走（切页签只伸缩下沿，上沿由 EMS 锚定
           不动）——投资窗字段数随子类型差异大，锁高会在短页签下把按钮推离卡片。页签可见项由
           `PRODUCT_SUBTYPES[productType]` 决定（存款/贵金属等只有买入赎回，贵金属另加「提取实物」）。 */
        <EntryModalShell
          open={open}
          embedded={embedded}
          heightKey="investment-form"
          heightMode="natural"
          width="sm"
          title={title}
          subtitle={t(`investment.product.${productType}`)}
          onClose={() => { setOpen(false); if (mode === "create") resetForCreate(); }}
          headerExtra={(
            <EntryConvertHeaderAction
              source={mode === "edit" ? {
                entryId: editEntryId ?? entry?.id ?? null,
                type: productType,
                date: applyDate,
                amount,
                note: memo,
                accountId: toAccountId || cashAccountId,
                cashAccountId,
                fundName,
                // 赎回 / 现金分红是钱进来，买入是钱出去：转换菜单只列同向目标。
                inflow: subtype === "redeem" || subtype === "dividend_cash",
              } : null}
              onBeforeConvert={() => {
                setOpen(false);
                resetForCreate();
              }}
            />
          )}
          onSubmit={(event) => { void onSubmit(event); }}
          tabs={visibleTabIds.map((id) => ({ id, label: tabLabel(id) }))}
          activeTabId={isMetalExtractTab ? METAL_EXTRACT_TAB_ID : subtype}
          onTabChange={changeTab}
          rulerLabels={visibleTabIds.map(tabLabel)}
          panelRef={panelRef}
          footer={(
            <>
              {mode === "create" && !isMetalExtractTab && !conversionEntry && !openingMode && (
                <button
                  type="button"
                  disabled={submitting}
                  onClick={(e) => {
                    e.preventDefault();
                    onSubmit(e as any, true);
                  }}
                  className="secondary-button h-9 px-4 text-blue-700 disabled:opacity-50"
                >
                  {submitting ? t("txForm.saving") : t("txForm.saveAndRepeat")}
                </button>
              )}
              <button
                type="submit"
                disabled={submitting}
                className="primary-button h-9 disabled:opacity-50"
              >
                {submitting ? t("txForm.saving") : isMetalExtractTab ? t("metalExtract.submit") : t("common.save")}
              </button>
            </>
          )}
        >
              {saveError ? (
                <div className="mb-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs leading-relaxed text-red-700">
                  {saveError}
                </div>
              ) : null}
              {isMetalExtractTab ? (
                <MetalExtractFields
                  accountId={toAccountId}
                  metalTypeId={metalExtractPreference.metalTypeId}
                  metalUnitId={metalExtractPreference.metalUnitId}
                  propertyAccounts={propertyAccounts ?? []}
                  nestedFieldData={nestedFieldData}
                  submitRef={metalExtractSubmitRef}
                />
              ) : (
              <>
              {isDividend(subtype) ? (
                <>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                      <div className="text-xs font-medium text-slate-600">{t("investForm.applyDate")}</div>
                      <DateStepper value={applyDate} onChange={changeApplyDate} />
                    </div>
                    <div className="relative space-y-1">
                      <div className="text-xs font-medium text-slate-600">{t("investForm.arrivalDate")}</div>
                      <DateStepper value={arrivalDate} onChange={onArrivalDateChange} />
                      <ConfirmRuleLockNotice anchorRef={panelRef} visible={confirmRuleHint === "arrival"} text={t("fundConfirmDays.localEditHint")} onClose={() => setConfirmRuleHint(null)} />
                    </div>
                  </div>

                  {subtype === "dividend_reinvest" && investmentAccounts && investmentAccounts.length > 0 && (
                    <div className="space-y-1">
                      <div className="text-xs font-medium text-slate-600">{productAccountLabel}</div>
                      {renderInvestmentAccountSelect(t("investForm.selectProductAccount", { account: productAccountLabel }))}
                    </div>
                  )}

                  {subtype === "dividend_cash" && (
                    <>
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        {investmentAccounts && investmentAccounts.length > 0 && (
                          <div className="space-y-1">
                            <div className="text-xs font-medium text-slate-600">{productAccountLabel}</div>
                            {renderInvestmentAccountSelect(t("investForm.selectProductAccount", { account: productAccountLabel }))}
                          </div>
                        )}
                        {cashAccounts && cashAccounts.length > 0 && (
                          <div className="space-y-1">
                            <div className="text-xs font-medium text-slate-600">{t("investForm.arrivalCashAccount")}</div>
                            {renderCashAccountSelect(t("investForm.noLink"))}
                          </div>
                        )}
                      </div>
                    </>
                  )}

                  {productType === "metal" ? renderMetalFields() : isFundHoldingAsOfMode ? (
                    <div className="space-y-1">
                      <div className="text-xs font-medium text-slate-600">{t("txForm.fund")}</div>
                      <SmartSelect
                        mode="single"
                        value={fundCode}
                        onChange={selectHoldingFund}
                        options={holdingFundOptions}
                        placeholder={holdingFundLoading ? t("investForm.fetching") : holdingFundOptions.length > 0 ? t("investForm.selectHoldingFund") : t("investForm.noHoldingFundOnDate")}
                        behavior={{ search: true, clearable: false }}
                      />
                    </div>
                  ) : showCode && effectiveHoldings && effectiveHoldings.length > 0 ? (
                    <HoldingPicker
                      holdings={effectiveHoldings}
                      fundCode={fundCode}
                      fundName={fundName}
                      searchText={holdingSearch}
                      onSearchChange={setHoldingSearch}
                      onSelect={(h) => { changeFundCode(h.fundCode); setFundName(h.name); }}
                      onBlur={handleFundCodeBlur}
                    />
                  ) : showCode ? (
                    <div className="grid grid-cols-[1fr_2fr] gap-2 items-end">
                      <div className="space-y-1">
                        <div className="text-xs font-medium text-slate-600">{productCodeLabel}</div>
                        <input
                          value={fundCode}
                          onChange={(e) => changeFundCode(e.target.value)}
                          onBlur={handleFundCodeBlur}
                          placeholder={productCodePlaceholder}
                          className="form-input"
                        />
                      </div>
                      <div className="space-y-1">
                        <div className="text-xs font-medium text-slate-600">
                          {productNameLabel}
                          {nameLoading ? (
                            <span className="ml-1 font-normal text-slate-400">{t("investForm.fetching")}</span>
                          ) : null}
                        </div>
                        <input
                          value={fundName}
                          onChange={(e) => setFundName(e.target.value)}
                          readOnly={productNameReadOnly}
                          className="form-input"
                        />
                      </div>
                    </div>
                  ) : null}

                  {subtype === "dividend_cash" && (
                    <div className="grid grid-cols-1 items-end gap-2 sm:grid-cols-2">
                      <EntryTagsField value={selectedTagIds} onChange={setSelectedTagIds} extraTags={entry?.tags} excludeInactive={mode === "create"} />
                      <div className="space-y-1">
                        <div className="text-xs font-medium text-slate-600">{t("investForm.dividendCashAmount")}</div>
                        <CalcInput
                          ref={dividendAmountRef}
                          value={amount}
                          onChange={setAmount}
                          placeholder="0.00"
                          label={t("investForm.dividendCashAmount")}
                          precision={2}
                        />
                      </div>
                    </div>
                  )}

                  {subtype === "dividend_reinvest" && (
                    <div className="space-y-1">
                      <div className={`grid grid-cols-1 items-end gap-2 ${productType === "money" ? "" : "sm:grid-cols-2"}`}>
                        {productType === "money" ? null : (
                          <EntryTagsField value={selectedTagIds} onChange={setSelectedTagIds} extraTags={entry?.tags} excludeInactive={mode === "create"} />
                        )}
                        <div className="space-y-1">
                          <div className="text-xs font-medium text-slate-600">
                            {productType === "money" ? t("moneyFundManualIncome.amountLabel") : t("investForm.dividendReinvestUnits")}
                          </div>
                          <CalcInput
                            value={units}
                            onChange={(v) => {
                              unitsEditedRef.current = true;
                              setUnits(v);
                            }}
                            placeholder="0.00"
                            label={productType === "money" ? t("moneyFundManualIncome.amountLabel") : t("investForm.units")}
                            precision={productType === "money" ? 2 : fundUnitsDecimals}
                          />
                        </div>
                      </div>
                      {productType === "money" ? (
                        <div className="space-y-0.5 text-[11px] leading-snug">
                          <div className="text-slate-500">{t("moneyFundManualIncome.hint")}</div>
                          <div className="text-amber-600">{t("moneyFundManualIncome.rebuildWarning")}</div>
                        </div>
                      ) : null}
                    </div>
                  )}

                  <div className="space-y-1">
                    <div className="text-xs font-medium text-slate-600">{t("detail.column.remark")}</div>
                    <ClearableNoteField
                      value={memo}
                      onValueChange={setMemo}
                      placeholder={t("stockFee.optional")}
                      className="form-input"
                    />
                  </div>
                </>
              ) : openingMode ? (
                <>
                  {/* 期初建账：只保留日期、基金账户、代码/名称、成本价、份额、成本（自动 = 成本价 × 份额）。 */}
                  <div className={`grid grid-cols-1 gap-3 ${investmentAccounts && investmentAccounts.length > 0 ? "sm:grid-cols-2" : ""}`}>
                    <div className="space-y-1">
                      <div className="text-xs font-medium text-slate-600">{t("txForm.date")}</div>
                      <DateStepper value={applyDate} onChange={changeApplyDate} className={REQUIRED_FIELD_CLASS} />
                    </div>
                    {investmentAccounts && investmentAccounts.length > 0 ? (
                      <div className="space-y-1">
                        <div className="text-xs font-medium text-slate-600">{productAccountLabel}</div>
                        <div className={REQUIRED_FIELD_CLASS}>
                          {renderInvestmentAccountSelect(t("investForm.selectProductAccount", { account: productAccountLabel }))}
                        </div>
                      </div>
                    ) : null}
                  </div>

                  <div className="grid grid-cols-[1fr_2fr] items-end gap-2">
                    <div className="space-y-1">
                      <div className="text-xs font-medium text-slate-600">{productCodeLabel}</div>
                      <div className="flex gap-1">
                        <input
                          value={fundCode}
                          onChange={(e) => changeFundCode(e.target.value)}
                          onBlur={handleFundCodeBlur}
                          placeholder={productCodePlaceholder}
                          className={`form-input ${REQUIRED_FIELD_CLASS}`}
                        />
                        <button
                          type="button"
                          onClick={() => { void handleFundCodeBlur(); }}
                          disabled={nameLoading || fundCode.trim().length !== 6}
                          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-amber-200 bg-amber-50 text-amber-700 transition-colors hover:border-amber-300 hover:bg-amber-100 disabled:opacity-50"
                          title={t("investForm.fetchName")}
                          aria-label={t("investForm.fetchName")}
                        >
                          <Search className={`h-4 w-4 ${nameLoading ? "animate-pulse" : ""}`} />
                        </button>
                      </div>
                    </div>
                    <div className="space-y-1">
                      <div className="text-xs font-medium text-slate-600">
                        {productNameLabel}
                        {nameLoading ? (
                          <span className="ml-1 font-normal text-slate-400">{t("investForm.fetching")}</span>
                        ) : null}
                      </div>
                      <input
                        value={fundName}
                        onChange={(e) => setFundName(e.target.value)}
                        readOnly={productNameReadOnly}
                        className="form-input"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                      <div className="text-xs font-medium text-slate-600">{t("investForm.openingCostPrice")}</div>
                      <input
                        inputMode="decimal"
                        value={productType === "money" ? MONEY_FUND_NAV.toFixed(4) : nav}
                        readOnly={productType === "money"}
                        onChange={(e) => {
                          if (productType === "money") return;
                          setNav(e.target.value);
                          navEditedRef.current = true;
                        }}
                        placeholder="1.2345"
                        className={`form-input ${REQUIRED_FIELD_CLASS}`}
                      />
                    </div>
                    <div className="space-y-1">
                      <div className="text-xs font-medium text-slate-600">{t("investForm.units")}</div>
                      <CalcInput
                        value={units}
                        onChange={(v) => {
                          if (p(v) !== p(units)) unitsEditedRef.current = true;
                          setUnits(v);
                        }}
                        placeholder={formatUnits(0)}
                        label={t("investForm.units")}
                        precision={fundUnitsDecimals}
                        className={REQUIRED_FIELD_CLASS}
                      />
                    </div>
                  </div>

                  <div className="space-y-1">
                    <div className="text-xs font-medium text-slate-600">{t("investForm.openingCost")}</div>
                    <input
                      value={openingCostAmount > 0 ? openingCostAmount.toFixed(2) : ""}
                      readOnly
                      placeholder="0.00"
                      className="form-input bg-slate-50 text-slate-500"
                    />
                  </div>

                  <div className="space-y-1">
                    <div className="text-xs font-medium text-slate-600">{t("detail.column.remark")}</div>
                    <ClearableNoteField
                      value={memo}
                      onValueChange={setMemo}
                      placeholder={t("stockFee.optional")}
                      className="form-input"
                    />
                  </div>
                </>
              ) : (
              <>
              <div className={`grid items-end gap-2 ${showConfirmFor(subtype, productType) ? "grid-cols-[1fr_auto_1fr]" : "grid-cols-2"}`}>
                <div className="space-y-1">
                  <div className="text-xs font-medium text-slate-600">{t("investForm.applyDate")}</div>
                  {/* 申请日期为必填（红框）：仅买入窗口标记，赎回窗口用同一行但不加框 */}
                  <DateStepper value={applyDate} onChange={changeApplyDate}
                    className={redeemPanelMode ? undefined : REQUIRED_FIELD_CLASS}
                    onBlur={() => {
                      if (productType === "metal") return;
                      if (confirmDays >= 0 && applyDate) {
                        enableEditAutoNav();
                        setConfirmDate(addFundTradingDays(applyDate, confirmDays));
                      }
                    }} />
                </div>
                {showConfirmFor(subtype, productType) && (
                  <div className="flex items-center gap-1 text-xs text-slate-600 shrink-0 pb-1">
                    <span>T+</span>
                    <input inputMode="numeric" value={confirmDays}
                      disabled={confirmRuleLocked}
                      title={confirmRuleLocked ? t("fundConfirmDays.localEditHint") : undefined}
                      onChange={(e) => {
                        enableEditAutoNav();
                        const days = Number(e.target.value) || 0;
                        setConfirmDays(days);
                        markConfirmDaysEdited();
                        if (applyDate) setConfirmDate(addFundTradingDays(applyDate, days));
                      }}
                      placeholder="0"
                      className="h-7 w-8 rounded-[8px] border border-slate-300/70 bg-white text-center text-xs outline-none transition-colors focus:border-blue-400 focus:ring-2 focus:ring-blue-100 disabled:bg-slate-100 disabled:text-slate-500" />
                  </div>
                )}
                {showConfirmFor(subtype, productType) && (
                  <div className="relative space-y-1">
                    <div className="text-xs font-medium text-slate-600">{t("investForm.confirmDate")}</div>
                    <DateStepper value={confirmDate} onChange={changeConfirmDate} min={applyDate} />
                  </div>
                )}
              </div>
              {/* 提示是 portal + fixed 浮层，浮在窗口外上方，不占这一行的高度、不撑大窗口。 */}
              {showConfirmFor(subtype, productType) && (
                <ConfirmRuleLockNotice anchorRef={panelRef} visible={confirmRuleHint === "confirm"} text={t("fundConfirmDays.localEditHint")} onClose={() => setConfirmRuleHint(null)} />
              )}

              {redeemPanelMode ? (
                <>
                  {investmentAccounts && investmentAccounts.length > 0 && (
                    <div className={`grid grid-cols-1 gap-3 ${isMetalExtractEdit ? "" : "sm:grid-cols-2"}`}>
                      <div className="space-y-1">
                          <div className="text-xs font-medium text-slate-600">{productAccountLabel}</div>
                          {renderInvestmentAccountSelect(t("investForm.selectProductAccount", { account: productAccountLabel }))}
                      </div>
                      {/* 提取实物没有回款环节：赎回到账账户/到账日期/到账金额都不该出现在提取实物明细里。 */}
                      {isMetalExtractEdit ? null : (
                        <div className="space-y-1">
                          <div className="text-xs font-medium text-slate-600">{t("investForm.redeemArrivalAccount")}</div>
                          {renderCashAccountSelect(t("investForm.selectCashAccount"))}
                        </div>
                      )}
                    </div>
                  )}

                  {productType === "metal" ? renderMetalFields() : isFundRedeemAsOfMode ? (
                    <div className="space-y-1">
                      <div className="text-xs font-medium text-slate-600">{t("txForm.fund")}</div>
                      <SmartSelect
                        mode="single"
                        value={fundCode}
                        onChange={selectHoldingFund}
                        options={holdingFundOptions}
                        placeholder={holdingFundLoading ? t("investForm.fetching") : holdingFundOptions.length > 0 ? t("investForm.selectHoldingFund") : t("investForm.noRedeemableFund")}
                        behavior={{ search: true, clearable: false }}
                      />
                    </div>
                  ) : showCode && effectiveHoldings && effectiveHoldings.length > 0 ? (
                    <HoldingPicker
                      holdings={effectiveHoldings}
                      fundCode={fundCode}
                      fundName={fundName}
                      searchText={holdingSearch}
                      onSearchChange={setHoldingSearch}
                      onSelect={(h) => {
                        changeFundCode(h.fundCode);
                        setFundName(h.name);
                        if (mode === "create" && !unitsEditedRef.current && h.units != null) setUnits(formatUnits(Number(h.units)));
                      }}
                      onBlur={handleFundCodeBlur}
                    />
                  ) : showCode ? (
                    <div className="grid grid-cols-[1fr_2fr] gap-2 items-end">
                      <div className="space-y-1">
                        <div className="text-xs font-medium text-slate-600">{productCodeLabel}</div>
                        <input
                          value={fundCode}
                          onChange={(e) => changeFundCode(e.target.value)}
                          onBlur={handleFundCodeBlur}
                          placeholder={productCodePlaceholder}
                          className="form-input"
                        />
                      </div>
                      <div className="space-y-1">
                        <div className="text-xs font-medium text-slate-600">
                          {productNameLabel}
                          {nameLoading ? (
                            <span className="ml-1 font-normal text-slate-400">{t("investForm.fetching")}</span>
                          ) : null}
                        </div>
                        <input
                          value={fundName}
                          onChange={(e) => setFundName(e.target.value)}
                          readOnly={productNameReadOnly}
                          className="form-input"
                        />
                      </div>
                    </div>
                  ) : null}
                  {!showCode && (
                    <div className="space-y-1">
                        <div className="text-xs font-medium text-slate-600">{t("investForm.productNameLabel")}</div>
                      <input placeholder={t("investForm.productNamePlaceholder")} value={fundName} onChange={(e) => setFundName(e.target.value)}
                        className="form-input" />
                    </div>
                  )}

                  <div className="grid grid-cols-[1fr_auto_1fr] items-end gap-2">
                      <div className="space-y-1">
                        <div className="text-xs font-medium text-slate-600">
                          {productType === "metal" ? t("investForm.metalQuantity") : t("investForm.units")}
                          {metalAvailable ? (
                            <span className="ml-1 font-normal text-slate-400">
                              {t("investForm.metalAvailableUnits", {
                                quantity: formatUnits(metalAvailable.quantity),
                                unit: metalAvailable.metalUnitName,
                              })}
                            </span>
                          ) : null}
                        </div>
                        <CalcInput
                          value={units}
                          onChange={(v) => {
                            // CalcInput 失焦也会回调（纯数字被重新格式化，例如 10 -> 10.00）。
                            // 数值没变不算「用户改过份额」，否则点一下份额框再改交易日期，
                            // 份额就不会再按该日期的可交易份额变化了。
                            if (p(v) !== p(units)) unitsEditedRef.current = true;
                            amountEditedRef.current = false;
                            setUnits(v);
                            recalculateRedeemAmountsFromTerms({ unitsRaw: v });
                          }}
                          placeholder={formatUnits(0)}
                          label={productType === "metal" ? t("investForm.metalQuantity") : t("investForm.units")}
                          precision={fundUnitsDecimals}
                        />
                      </div>
                      {/* 货基没有可取的净值：取数接口返回的是每万份收益，填进净值框会把份额算错。 */}
                      {productType === "money" ? null : (
                        <button
                          type="button"
                          onClick={fetchNav}
                          disabled={isMetalExtractEdit || navLoading || (productType === "metal" ? !metalTypeId || !metalUnitId : !fundCode)}
                          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-amber-200 bg-amber-50 text-amber-700 transition-colors hover:border-amber-300 hover:bg-amber-100 disabled:opacity-50"
                          title={productType === "metal" ? t("investForm.fetchMetalPrice") : t("investForm.fetchNav")}
                        >
                          <DatabaseZap className={`h-4 w-4 ${navLoading ? "animate-pulse" : ""}`} />
                        </button>
                      )}
                      <div className="space-y-1">
                        <div className="text-xs font-medium text-slate-600">
                          {productType === "metal" ? t("investForm.metalPrice") : t("investForm.nav")}
                          {navLoading ? (
                            <span className="ml-1 font-normal text-slate-400">{t("investForm.fetching")}</span>
                          ) : null}
                          {navActualDate && !navLoading ? (
                            <span className="ml-1 whitespace-nowrap font-normal text-amber-600">{t("investForm.navActualDate", { date: formatNavHintDate(navActualDate), label: productType === "metal" ? t("investForm.metalPrice") : t("investForm.nav") })}</span>
                          ) : null}
                        </div>
                        <input
                          inputMode="decimal"
                          value={productType === "money" ? MONEY_FUND_NAV.toFixed(4) : nav}
                          readOnly={isMetalExtractEdit || productType === "money"}
                          onChange={(e) => {
                            if (productType === "money") return;
                            const nextNav = e.target.value;
                            setNav(nextNav);
                            navEditedRef.current = true;
                            recalculateRedeemAmountsFromNav(nextNav, {
                              recalculateFeeFromRate: shouldRecalculateFeeFromRateForCurrentInputs(),
                            });
                          }}
                          placeholder={navLoading
                            ? t("investForm.fetching")
                            : productType !== "metal" && fundCode.trim()
                              ? t("investForm.navUnavailable")
                              : "1.2345"}
                          style={{ caretColor: "var(--foreground)" }}
                          className={`form-input caret-slate-800 ${isMetalExtractEdit ? "bg-slate-50 text-slate-700" : ""}`}
                        />
                      </div>
                    </div>
                  {/* 赎回金额与「手续费率 / 手续费金额」同一行：赎回金额占 50%，费率 + 手续费金额
                      合计占 50%（各 25%）。无手续费（`showFee` 为假，如理财/存款赎回）时赎回金额独占整行；
                      窄屏（<sm）内层 50% 区自身换行，仍是「赎回金额一行、费率+手续费一行」。 */}
                  <div className={`grid grid-cols-1 items-end gap-2 ${showFee ? "sm:grid-cols-2" : ""}`}>
                    <div className="space-y-1">
                      <div className="text-xs font-medium text-slate-600">{t("investForm.redeemAmount")}</div>
                      <input
                        inputMode="decimal"
                        value={amount}
                        readOnly
                        style={{ caretColor: "var(--foreground)" }}
                        className="form-input bg-slate-50 text-slate-700 caret-slate-800"
                      />
                    </div>

                    {showFee && (
                    <div className="grid grid-cols-2 items-end gap-2">
                      <div className="space-y-1">
                        <div className="text-xs font-medium text-slate-600">{t("investForm.feeRatePercent")}</div>
                        <input
                          inputMode="decimal"
                          value={feeRate}
                          onChange={(e) => {
                            const nextRate = e.target.value;
                            setFeeRate(nextRate);
                            setFeeRateEdited(true);
                            calculateFeeFromRate(nextRate);
                          }}
                          placeholder="0"
                          style={{ caretColor: "var(--foreground)" }}
                          className="form-input caret-slate-800"
                        />
                      </div>
                      <div className="space-y-1">
                        <div className="text-xs font-medium text-slate-600">{t("investForm.feeAmount")}</div>
                        <CalcInput
                          value={fee}
                          onChange={handleFeeInputChange}
                          placeholder={computedFee || "0.00"}
                          label={t("investForm.feeAmount")}
                          precision={2}
                        />
                      </div>
                    </div>
                    )}
                  </div>

                  {isMetalExtractEdit ? null : (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="relative space-y-1">
                        <div className="text-xs font-medium text-slate-600">{t("investForm.arrivalDate")}</div>
                        <DateStepper value={arrivalDate} onChange={onArrivalDateChange} min={applyDate} />
                        <ConfirmRuleLockNotice anchorRef={panelRef} visible={confirmRuleHint === "arrival"} text={t("fundConfirmDays.localEditHint")} onClose={() => setConfirmRuleHint(null)} />
                      </div>
                      <div className="space-y-1">
                        <div className="text-xs font-medium text-slate-600">{t("investForm.arrivalAmount")}</div>
                        <CalcInput value={arrivalAmount} onChange={setArrivalAmount} placeholder={t("investForm.arrivalAmountPlaceholder")} label={t("investForm.arrivalAmount")} precision={2} />
                      </div>
                    </div>
                  )}

                  {mode === "edit" && entry && !isMetalExtractEdit && (
                    <div className="space-y-1 rounded-md border border-emerald-100 bg-emerald-50/40 p-3">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-medium text-slate-600">{t("investForm.redeemProfit")}</span>
                        <span className={`tabular-nums font-semibold ${pnlCls(entry.realizedProfit)}`}>
                          {entry.realizedProfit != null ? entry.realizedProfit.toFixed(2) : t("investForm.profitAfterSave")}
                        </span>
                      </div>
                      <div className="text-[10px] text-slate-400">{t(productType === "metal" ? "investForm.redeemProfitHint.metal" : "investForm.redeemProfitHint")}</div>
                    </div>
                  )}
                </>
              ) : (
                <>
              {showAccountSelectorsFor(subtype) && !openingMode && cashAccounts && cashAccounts.length > 0 && investmentAccounts && investmentAccounts.length > 0 ? (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <div className="text-xs font-medium text-slate-600">{t("investForm.cashSourceAccount")}</div>
                    {/* 资金来源账户、基金账户同为必填（统一红框） */}
                    <div className={REQUIRED_FIELD_CLASS}>
                      {renderCashAccountSelect(t("investForm.selectCashAccount"))}
                    </div>
                  </div>
                  <div className="space-y-1">
                    <div className="text-xs font-medium text-slate-600">{productAccountLabel}</div>
                    <div className={REQUIRED_FIELD_CLASS}>
                      {renderInvestmentAccountSelect(t("investForm.selectProductAccount", { account: productAccountLabel }))}
                    </div>
                  </div>
                </div>
              ) : showAccountSelectorsFor(subtype) && !openingMode && cashAccounts && cashAccounts.length > 0 ? (
                <div className="space-y-1">
                  <div className="text-xs font-medium text-slate-600">{t("investForm.cashSourceAccount")}</div>
                  <div className={REQUIRED_FIELD_CLASS}>
                    {renderCashAccountSelect(t("investForm.selectCashAccount"))}
                  </div>
                </div>
              ) : investmentAccounts && investmentAccounts.length > 0 ? (
                <div className="space-y-1">
                  <div className="text-xs font-medium text-slate-600">{productAccountLabel}</div>
                  <div className={REQUIRED_FIELD_CLASS}>
                    {renderInvestmentAccountSelect(t("investForm.selectProductAccount", { account: productAccountLabel }))}
                  </div>
                </div>
              ) : null}

              {productType === "metal" ? renderMetalFields() : showCode ? (
                <div className="grid grid-cols-[1fr_2fr] items-end gap-2">
                  <div className="space-y-1">
                    <div className="text-xs font-medium text-slate-600">{productCodeLabel}</div>
                    <input
                      value={fundCode}
                      onChange={(e) => {
                        const nextCode = e.target.value;
                        changeFundCode(nextCode);
                        if (!nextCode.trim()) setHoldingSearch("");
                      }}
                      onBlur={handleFundCodeBlur}
                      placeholder={productCodePlaceholder}
                      className={`form-input ${REQUIRED_FIELD_CLASS}`}
                    />
                  </div>
                  <div className="space-y-1">
                    <div className="text-xs font-medium text-slate-600">
                      {productNameLabel}
                      {nameLoading ? (
                        <span className="ml-1 font-normal text-slate-400">{t("investForm.fetching")}</span>
                      ) : null}
                    </div>
                    <input
                      value={fundName}
                      onChange={(e) => setFundName(e.target.value)}
                      readOnly={productNameReadOnly}
                      className="form-input"
                    />
                  </div>
                </div>
              ) : null}

              {!showCode && (
                <div className="space-y-1">
                  <div className="text-xs font-medium text-slate-600">{t("investForm.productNameLabel")}</div>
                  <input placeholder={t("investForm.productNamePlaceholder")} value={fundName} onChange={(e) => setFundName(e.target.value)}
                    className="form-input" />
                </div>
              )}

              {/* 净值列已收窄（原 `0.7fr`，当前面板宽下约 11rem）。取 6.25rem = 100px：
                  「净值 (10-07净值)」实测 93.4px，再窄（如严格一半 5.5rem = 88px）标签必然换行，
                  100px 是「单行不换行」的下限，其余宽度全给右侧「买入金额 / 退回金额 / 确认金额」
                  三格，三格再均分（内层 `1fr 1fr 1fr`）。 */}
              <div className={`grid grid-cols-1 items-end gap-2 ${productType === "money" ? "sm:grid-cols-[6.25rem_1fr]" : "sm:grid-cols-[6.25rem_auto_1fr]"}`}>
                <div className="space-y-1">
                  <div className="text-xs font-medium text-slate-600">
                    {productType === "metal" ? t("investForm.metalPrice") : t("investForm.nav")}
                    {navLoading && productType !== "money" ? (
                      <span className="ml-1 font-normal text-slate-400">{t("investForm.fetching")}</span>
                    ) : null}
                    {navActualDate && !navLoading && productType !== "money" ? (
                      <span className="ml-1 whitespace-nowrap font-normal text-amber-600">{t("investForm.navActualDate", { date: formatNavHintDate(navActualDate), label: productType === "metal" ? t("investForm.metalPrice") : t("investForm.nav") })}</span>
                    ) : null}
                  </div>
                  <input
                    inputMode="decimal"
                    value={productType === "money" ? MONEY_FUND_NAV.toFixed(4) : nav}
                    readOnly={productType === "money"}
                    onChange={(e) => {
                      // 货基净值是常量，输入框只显示不接收输入。
                      if (productType === "money") return;
                      const nextNav = e.target.value;
                      setNav(nextNav);
                      navEditedRef.current = true;
                      if (subtype === "buy") {
                        recalculateBuyUnitsFromInputs({
                          navRaw: nextNav,
                          recalculateFeeFromRate: shouldRecalculateFeeFromRateForCurrentInputs(),
                        });
                      } else {
                        calculateBuyUnits(amount, fee, arrivalAmount, nextNav);
                      }
                    }}
                    placeholder={navLoading
                      ? t("investForm.fetching")
                      : productType !== "metal" && fundCode.trim()
                        ? t("investForm.navUnavailable")
                        : "1.2345"}
                    className="form-input"
                  />
                </div>
                {/* 货基没有可取的净值，去掉取数按钮：它拉回来的 0.2168 是万份收益。 */}
                {productType === "money" ? null : (
                  <button
                    type="button"
                    onClick={fetchNav}
                    disabled={navLoading || (productType === "metal" ? !metalTypeId || !metalUnitId : !fundCode)}
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-amber-200 bg-amber-50 text-amber-700 transition-colors hover:border-amber-300 hover:bg-amber-100 disabled:opacity-50"
                    title={productType === "metal" ? t("investForm.fetchMetalPrice") : t("investForm.fetchNav")}
                  >
                    <DatabaseZap className={`h-4 w-4 ${navLoading ? "animate-pulse" : ""}`} />
                  </button>
                )}
                <div className={`grid grid-cols-1 gap-2 ${isBuyLike(subtype) && subtype === "buy" && !isDividend(subtype) && productType !== "metal" ? "sm:grid-cols-[1fr_1fr_1fr]" : ""}`}>
                  <div className="space-y-1">
                    <div className="text-xs font-medium text-slate-600">
                      {isBuyLike(subtype) ? t("investForm.buyAmount") : t("txForm.amount")}
                      {subtype === "dividend_reinvest" ? (
                        <span className="ml-1 font-normal text-slate-400">{t("investForm.amountAutoHint")}</span>
                      ) : null}
                    </div>
                    <CalcInput
                      value={amount}
                      onChange={(v) => {
                        amountEditedRef.current = true;
                        setAmount(v);
                        calculateUnitsAfterAmountChange(v);
                      }}
                      label={t("txForm.amount")}
                      placeholder={subtype === "dividend_reinvest" ? t("investForm.amountAutoPlaceholder") : undefined}
                      precision={2}
                      className={REQUIRED_FIELD_CLASS}
                    />
                  </div>
                  {isBuyLike(subtype) && subtype === "buy" && !isDividend(subtype) && productType !== "metal" ? (
                    <div className="space-y-1">
                      <div className="text-xs font-medium text-slate-600">{t("investForm.refundAmount")}</div>
                      <CalcInput
                        value={arrivalAmount}
                        onChange={(v) => {
                          // 只有数值真的变了才算用户编辑：CalcInput 失焦时无条件
                          // 回抛一次格式化结果（200 → 200.00），不能因此锁定回填。
                          if (p(v) !== p(arrivalAmount)) refundAmountEditedRef.current = true;
                          setArrivalAmount(v);
                          // 退回金额本身就是开关（不再有独立「开/关」按钮）：
                          // 有数字 = 有退回（记录为退回/失败单），清空 = 无退回（普通买入）。
                          setBuyResultStatus(p(v) > 0 ? "refund" : "normal");
                          if (p(v) > 0 && !arrivalDate) {
                            const baseDate = applyDate || confirmDate;
                            setArrivalDate(baseDate && arrivalDays > 0 ? addFundTradingDays(baseDate, arrivalDays) : baseDate);
                          }
                          calculateUnitsAfterRefundChange(v);
                        }}
                        placeholder="0.00"
                        label={t("investForm.refundAmount")}
                        precision={2}
                      />
                    </div>
                  ) : null}
                  {isBuyLike(subtype) && subtype === "buy" && !isDividend(subtype) && productType !== "metal" ? (
                    <div className="space-y-1">
                      <div className="text-xs font-medium text-slate-600">{t("investForm.confirmedAmount")}</div>
                      <input
                        value={confirmedBuyAmount > 0 ? confirmedBuyAmount.toFixed(2) : ""}
                        readOnly
                        placeholder="0.00"
                        className="form-input bg-slate-50 text-slate-500"
                      />
                    </div>
                  ) : null}
                </div>
              </div>

              {showFee && (
                <div className="grid grid-cols-1 gap-2 items-end sm:grid-cols-3">
                  <div className="space-y-1">
                    <div className="text-xs font-medium text-slate-600">{t("investForm.feeRatePercent")}</div>
                    <input inputMode="decimal" value={feeRate}
                      onChange={(e) => {
                        const nextRate = e.target.value;
                        setFeeRate(nextRate);
                        setFeeRateEdited(true);
                        calculateFeeFromRate(nextRate);
                      }}
                      placeholder="0"
                      className="form-input" />
                  </div>
                  <div className="space-y-1">
                    <div className="text-xs font-medium text-slate-600">{t("investForm.feeAmount")}</div>
                    <CalcInput value={fee}
                      onChange={handleFeeInputChange}
                      placeholder={computedFee || "0.00"}
                      label={t("investForm.feeAmount")}
                      precision={2} />
                  </div>
                  <EntryTagsField value={selectedTagIds} onChange={setSelectedTagIds} extraTags={entry?.tags} excludeInactive={mode === "create"} />
                </div>
              )}

              <div className="grid grid-cols-1 gap-2 items-end sm:grid-cols-2">
                <div className="relative space-y-1">
                  <div className="text-xs font-medium text-slate-600">
                    {/* 买入时这个日期是「哪天起份额可用（确认）」，赎回时才是资金到账日，标签不能共用 */}
                    {t(isBuyLike(subtype) && productType !== "metal" ? "investForm.shareConfirmDate" : "investForm.arrivalDate")}
                  </div>
                  <DateStepper value={arrivalDate} onChange={onArrivalDateChange} min={applyDate} />
                  <ConfirmRuleLockNotice anchorRef={panelRef} visible={confirmRuleHint === "arrival"} text={t("fundConfirmDays.localEditHint")} onClose={() => setConfirmRuleHint(null)} />
                </div>
                <div className="space-y-1">
                  <div className="text-xs font-medium text-slate-600">{productType === "metal" ? t("investForm.metalQuantity") : t("investForm.units")}</div>
                  <CalcInput value={units}
                    onChange={(v) => { unitsEditedRef.current = true; setUnits(v); }}
                    placeholder={computedUnits || formatUnits(0)}
                    label={productType === "metal" ? t("investForm.metalQuantity") : t("investForm.units")} precision={fundUnitsDecimals}
                    className={REQUIRED_FIELD_CLASS} />
                </div>
              </div>
                </>
              )}

              {!openingMode && (
                <div className="space-y-1">
                  <div className="text-xs font-medium text-slate-600">{t("detail.column.remark")}</div>
                  <ClearableNoteField value={memo} onValueChange={setMemo} placeholder={t("stockFee.optional")} className="form-input" />
                </div>
              )}
              </>
              )}
              </>
              )}
        </EntryModalShell>
      ) : null}
      {nestedEntityType && typeof document !== "undefined" ? createPortal(
        <NestedAddModal
          mode="compact"
          entityType="account"
          open={true}
          onClose={() => setNestedEntityType(null)}
          onCreated={handleNestedAccountCreated}
          extraFields={nestedEntityType === "cash-account"
            ? undefined
            : { kind: "investment", investProductType: productType === "deposit" ? "fund" : productType }}
          hiddenFields={nestedEntityType === "cash-account" ? [] : ["kind", "investProductType"]}
          allowedAccountKinds={nestedEntityType === "cash-account" ? ["bank_debit", "ewallet"] : undefined}
          nestedFieldData={nestedFieldData}
          onNestedCreated={handleNestedOptionCreated}
        />,
        document.body,
      ) : null}
    </>
  );
}

/* ---------- 内联新增贵金属品种 / 单位（与「新增货币」同一交互） ---------- */

type MetalDictionaryCreateResponse = {
  ok: boolean;
  item?: MetalDictionaryItem;
  error?: string;
};

const METAL_DICTIONARY_INPUT_CLASS =
  "h-8 w-full rounded-md border border-slate-200 bg-white px-2 text-sm outline-none focus:border-blue-400 focus:ring-1 focus:ring-blue-100";

function MetalDictionaryCreateModal({
  kind,
  onClose,
  onCreated,
}: {
  kind: "type" | "unit";
  onClose: () => void;
  onCreated: (item: MetalDictionaryItem) => void;
}) {
  const { t } = useI18n();
  const [name, setName] = useState("");
  const [code, setCode] = useState("");
  const [shortName, setShortName] = useState("");
  const [symbol, setSymbol] = useState("");
  const [decimals, setDecimals] = useState("3");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function submit() {
    if (submitting) return;
    if (!name.trim()) {
      setError(t("investForm.metal.nameRequired"));
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      const payload = kind === "type"
        ? { kind, name: name.trim(), code: code.trim(), shortName: shortName.trim() }
        : { kind, name: name.trim(), symbol: symbol.trim(), decimals: Number(decimals) };
      const res = await fetch("/api/v1/precious-metals/dictionaries", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data: MetalDictionaryCreateResponse = await res.json();
      if (!data.ok || !data.item) {
        setError(data.error || t("investForm.metal.createFailed"));
        return;
      }
      onCreated(data.item);
    } catch {
      setError(t("investForm.metal.createFailed"));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <ModalLayer className="fixed inset-0 flex items-center justify-center bg-black/30 p-4" onClick={(e) => {
      if (e.target === e.currentTarget) onClose();
    }}>
      <div className="w-full max-w-md rounded-lg border border-slate-200 bg-white p-4 shadow-xl">
        <div className="mb-3 flex items-start justify-between">
          <div className="text-sm font-medium text-slate-800">
            {t(kind === "type" ? "investForm.metal.createTypeTitle" : "investForm.metal.createUnitTitle")}
          </div>
          <button
            type="button"
            className="text-slate-400 hover:text-slate-600"
            onClick={onClose}
            aria-label={t("common.cancel")}
          >
            ×
          </button>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <MetalDictionaryField label={t("investForm.metal.name")}>
            <input
              autoFocus
              className={METAL_DICTIONARY_INPUT_CLASS}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </MetalDictionaryField>
          {kind === "type" ? (
            <>
              <MetalDictionaryField label={t("investForm.metal.code")} hint={t("investForm.metal.codeHint")}>
                <input
                  className={METAL_DICTIONARY_INPUT_CLASS}
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  maxLength={24}
                />
              </MetalDictionaryField>
              <MetalDictionaryField label={t("investForm.metal.shortName")}>
                <input
                  className={METAL_DICTIONARY_INPUT_CLASS}
                  value={shortName}
                  onChange={(e) => setShortName(e.target.value)}
                  maxLength={16}
                />
              </MetalDictionaryField>
            </>
          ) : (
            <>
              <MetalDictionaryField label={t("investForm.metal.symbol")}>
                <input
                  className={METAL_DICTIONARY_INPUT_CLASS}
                  value={symbol}
                  onChange={(e) => setSymbol(e.target.value)}
                  maxLength={8}
                />
              </MetalDictionaryField>
              <MetalDictionaryField label={t("investForm.metal.decimals")}>
                <input
                  type="number"
                  min={0}
                  max={6}
                  step={1}
                  className={METAL_DICTIONARY_INPUT_CLASS}
                  value={decimals}
                  onChange={(e) => setDecimals(e.target.value)}
                />
              </MetalDictionaryField>
            </>
          )}
        </div>

        {error ? <p className="mt-2 text-xs text-rose-600">{error}</p> : null}

        <div className="mt-3 flex justify-end gap-2">
          <button
            type="button"
            onClick={submit}
            disabled={submitting}
            className="h-8 rounded-md bg-blue-600 px-3 text-xs text-white disabled:opacity-50"
          >
            {submitting ? t("common.loading") : t("common.save")}
          </button>
        </div>
      </div>
    </ModalLayer>
  );
}

function MetalDictionaryField({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="text-xs text-slate-600">{label}</span>
      {hint ? <span className="ml-1 text-[11px] text-slate-400">({hint})</span> : null}
      <span className="mt-1 block">{children}</span>
    </label>
  );
}
