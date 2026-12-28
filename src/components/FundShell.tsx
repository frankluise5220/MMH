"use client";
import { ModalLayer } from "@/components/ModalLayer";



import { useState, useMemo, useRef, useEffect, useCallback } from "react";

import { startTransition } from "react";

import { CartesianGrid, Line, LineChart as RechartsLineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

import { formatMoney, formatPercent } from "@/lib/format";
import { formatDateUtc, todayDateLocalYmd } from "@/lib/date-utils";
import { pnlClassFromRedUp } from "@/lib/client/colors";
import { useOutsideClose } from "@/lib/client/useOutsideClose";
import { toNumber } from "@/lib/date-utils";
import { deleteEntriesWithLinkedPrompt, getDeleteRefreshAccountIds, getDeleteRefreshEntryIds } from "@/lib/api/entries-delete";
import {
  dispatchFinanceDataChanged,
  financeChangeAffectsAccount,
  financeChangeNeedsRowRefresh,
  FINANCE_DATA_CHANGED_EVENT,
  type FinanceDataChangedDetail,
} from "@/lib/client/refresh";
import { recordRecentAccounts } from "@/lib/client/recentAccounts";
import { useEntryReconcileState } from "@/lib/client/use-entry-reconcile-state";
import { setEntryModalReconciledReadOnly } from "@/lib/client/entryModalLock";
import { BasicDetailReconcileLockButton } from "@/components/BasicDetailSelection";
import { useIsMobileDevice } from "@/components/DeviceKindProvider";

import { ChartLine, Library, List, Package, Pencil, Settings2, SlidersHorizontal, Trash2, X } from "lucide-react";


import { FundProfileSettingsModal } from "@/components/FundProfileSettingsModal";
import { openMetalExtract } from "@/lib/client/metal-extract-event";
import type { FundProfileNavigationItem } from "@/components/FundProfileSettingsClient";
import { InvestmentFormModal } from "@/components/InvestmentFormModal";
import { OpeningSetupButton } from "@/components/OpeningSetupButton";
import { allocateBuyFailedRefunds, findLinkedEntries, getConfirmedBuyAmount, getEffectiveBuyUnitsByRefunds, type RefundLinkableEntry } from "@/lib/fund/refund-link";

import { WealthFormModal } from "@/components/WealthFormModal";

import { DepositFormModal } from "@/components/DepositFormModal";

import { FillNavButton } from "@/components/FillNavButton";
import { FundUnitsReconcileButton } from "@/components/FundUnitsReconcileButton";

import { BatchReplacePopoverButton, type BatchReplaceFieldConfig, type BatchReplaceOption } from "@/components/BatchReplacePopoverButton";
import { BATCH_ACCOUNT_SELECT_BEHAVIOR, BATCH_TAG_SELECT_BEHAVIOR, toBatchAccountOptions } from "@/lib/batch-account-options";

import { ProductLibraryModal } from "@/components/ProductLibraryModal";

import { ResizableVerticalSplit } from "@/components/ResizableVerticalSplit";

/**
 * 文件卡片式页签（FT 卡片）：持仓 / 清仓共用一个卡片内容板，页签组靠左等宽。
 * 几何不变量见 `src/app/login/FolderTabs.tsx` 文件头（改样式前必读）。
 */
import { FOLDER_TAB_STRIP, FolderTabRuler, folderTabClass, folderTabNeighbors } from "@/app/login/FolderTabs";

import { RefreshNavButton } from "@/components/RefreshNavButton";
import { RefreshMetalPriceButton } from "@/components/RefreshMetalPriceButton";
import { RebuildMoneyIncomeButton } from "@/components/RebuildMoneyIncomeButton";

import { AddNavButton } from "@/components/AddNavButton";

import { AdvancedDataTable, AdvancedDataTableSelectionBadge, ROW_ACTION_BUTTON_BOX_CLASS, TRANSACTION_DATE_DESC_SORT, type AdvancedDataTableColumn, type AdvancedDataTableSummaryRow } from "@/components/AdvancedDataTable";
import { HANDSET_HIDDEN_CLASS, ViewExcelImportMenuButton, exportRowsToXlsx } from "@/components/ViewExcelImportMenuButton";
import { DetailTablePaginationControls } from "@/components/DetailTablePaginationControls";



import { subtypeDisplay } from "@/lib/investment-config";
import { exportAccountLabel } from "@/lib/account-display";
import { isFundLikeInvestmentAccount } from "@/lib/account-kind-utils";
import { institutionFullName } from "@/lib/institution-display";
import { resolveQuantityDecimals } from "@/lib/fund/unit-precision-core";
import { TRANSACTION_SOURCE_FUND_UNITS_RECONCILE, TRANSACTION_SOURCE_METAL_EXTRACT, TRANSACTION_SOURCE_MONEY_INCOME, isFundUnitsReconcileEntry } from "@/lib/transaction-semantics";
import { useI18n } from "@/lib/i18n";
import { useDetailPagination } from "@/lib/client/use-detail-pagination";
import { replaceCurrentRouteUrl } from "@/lib/client/route-url-sync";
 

/**
 * 理财持仓的「约定年化」口径（2026-11-08 用户最终裁定）：
 * 持仓期不再做任何年化折算——浮盈÷持有天数×365 在未维护净值时恒为 0.00%（纯噪声），
 * 而理财产品购买时填的年化本身就是年化，重复外推只会放大短期波动。
 * 所以这一列只回显「购买时填写的年化」（invest-balance 已按
 * 买入交易的 annualRate → 产品主数据 annualRate 取值），没填就显示「-」。
 * 已清仓/已赎回的行另算「实际年化」（起止日期明确、收益已实现）。
 * 基金视图这一列仍是累计浮盈率，不受影响。
 */

/**
 * 已清仓理财的实际年化：累计收益率（清仓收益 ÷ 累计买入）× 365 ÷ 持有天数。
 * 持有天数 = 首笔买入日 → 清仓日，不足 1 天按 1 天；日期不全时不显示。
 */
function wealthClearedAnnualizedRate(firstBuyDate: unknown, clearedDate: unknown, returnRate: number): number | null {
  const start = typeof firstBuyDate === "string" ? firstBuyDate : "";
  const end = typeof clearedDate === "string" ? clearedDate : "";
  if (!start || !end) return null;
  const startMs = Date.parse(`${start}T00:00:00Z`);
  const endMs = Date.parse(`${end}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return null;
  const days = Math.max(1, Math.floor((endMs - startMs) / 86400000));
  return (returnRate * 100 * 365) / days;
}

/**
 * 清仓行的实际年化（2026-11-09 用户裁定）：**折算优先**。
 * 「实际年化」的定义就是实际发生的收益除以实际占用资金的天数，
 * 所以只要首笔买入日/清仓日/收益齐全，一律按 收益 ÷ 累计买入 × 365 ÷ 持有天数 计算；
 * 赎回时手填的年化只作兜底（日期缺失、折算不出来才用），不再覆盖实际结果——
 * 手填值可能有误，拿它盖掉实算值会让这一列失去可比性。
 */
function clearedDisplayAnnualizedRate(row: {
  annualRate?: unknown;
  firstBuyDate?: unknown;
  clearedDate?: unknown;
  returnRate?: unknown;
}): number | null {
  const computed = wealthClearedAnnualizedRate(row.firstBuyDate, row.clearedDate, toNumber(row.returnRate));
  if (computed != null) return computed;
  if (row.annualRate != null) {
    const filled = Number(row.annualRate);
    if (Number.isFinite(filled)) return filled;
  }
  return null;
}

function fundSubtypeLabel(t: (key: string) => string, subtype: string | null | undefined, source: string | null | undefined, productType?: string | null) {
  if (source === TRANSACTION_SOURCE_FUND_UNITS_RECONCILE) return t("fundShell.subtype.unitsReconcile");
  // 货基收益结转：底层是 buy（只增份额），但它是收益分配，不是用户申购。
  if (source === TRANSACTION_SOURCE_MONEY_INCOME) return t("fund.subtype.moneyIncome");
  // 提取实物：底层仍是「赎回」子类型（只减克数与成本，已实现盈亏为 0），但语义是转实物收藏品。
  if (source === TRANSACTION_SOURCE_METAL_EXTRACT) return t("fundShell.subtype.metalExtract");
  if (subtype === "buy" && source === "regular_invest") return t("fundShell.subtype.buyRegularInvest");
  if (subtype === "buy" && source === "dividend") return t("fund.subtype.dividend");
  if (subtype === "buy_failed" && source === "regular_invest_refund") return t("fundShell.subtype.buyRefund");
  if (subtype === "buy_failed") return t("fundShell.subtype.buyFailed");
  if (subtype === "buy") return t("fund.subtype.buy");
  if (subtype === "redeem") return productType === "bond" ? t("bondForm.redeem") : t("fund.subtype.redeem");
  if (subtype === "dividend_reinvest") return t("fundShell.subtype.dividendReinvest");
  if (subtype === "dividend_cash") return productType === "bond" ? t("bondForm.interestReceipt") : t("fundShell.subtype.dividendCash");
  return t("fundShell.subtype.unknown");
}

function fl(t: (key: string) => string, subtype: string | null | undefined, source: string | null | undefined, productType?: string | null) {

  const info = subtypeDisplay(subtype, source);
  return { label: fundSubtypeLabel(t, subtype, source, productType), cls: info.cls, textCls: info.textCls };

}

function fmtDate(v: any) { if (!v) return ""; const s = typeof v === "string" ? v : v?.toISOString?.(); return s ? s.slice(0, 10) : ""; }

function compactNavDate(value: string | null | undefined) {
  const date = String(value ?? "").slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? `${date.slice(5, 7)}.${date.slice(8, 10)}` : String(value ?? "");
}

/**
 * 只改行情 / 净值、不动任何明细行的事件。
 *
 * 它们被 `ENTRY_NEUTRAL_REASONS` 判为「不用刷明细」，但持仓表显示的净值、
 * 市值、浮盈全部由这些值算出来：手动录入净值后若跟着明细行一起跳过重取，
 * 用户保存成功却看到表格毫无变化。所以本表对这几个 reason 仍要重取。
 */
const NAV_ONLY_REASONS = new Set([
  "nav-add",
  "wealth-nav-add",
  "nav-refresh",
  // 贵金属行情刷新只改持仓的 latestPrice / marketValue，不改任何明细行。
  "metal-price-refresh",
]);

function isGenericFundName(name: string, code: string) {
  const value = name.trim();
  if (!value || value === code) return true;
  return ["红利转投", "红利再投", "红利再投资", "现金红利", "分红", "买入", "申购", "赎回", "定投"].includes(value);
}

function LinkStatusIcon({ active, title }: { active: boolean; title?: string }) {
  return (
    <span
      title={title}
      className={[
        // 圆环与图标都从按钮尺寸派生（0.7 / 0.42），不另写一套尺寸。
        "inline-flex h-[calc(var(--mmh-row-action-btn,20px)*0.7)] w-[calc(var(--mmh-row-action-btn,20px)*0.7)] items-center justify-center rounded-full border",
        active
          ? "border-sky-300 bg-sky-100 text-sky-700 shadow-[0_0_0_2px_rgba(14,165,233,0.08)]"
          : "border-slate-200 bg-transparent text-slate-300",
      ].join(" ")}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true" className="h-[calc(var(--mmh-row-action-btn,20px)*0.42)] w-[calc(var(--mmh-row-action-btn,20px)*0.42)]">
        <path
          d="M9.5 7.5h-2a4.5 4.5 0 0 0 0 9h2m5-9h2a4.5 4.5 0 0 1 0 9h-2M8 12h8"
          fill="none"
          stroke="currentColor"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="2"
        />
      </svg>
    </span>
  );
}

function FundMobileDetailItem({
  label,
  value,
  alignRight = false,
  wide = false,
  valueClassName = "text-slate-700",
}: {
  label: string;
  value: string;
  alignRight?: boolean;
  wide?: boolean;
  valueClassName?: string;
}) {
  return (
    <div className={wide ? "col-span-2 min-w-0" : "min-w-0"}>
      <div className="text-[11px] text-slate-400">{label}</div>
      <div className={`mt-0.5 min-w-0 ${alignRight ? "text-right" : ""} break-words text-xs tabular-nums ${valueClassName}`}>
        {value}
      </div>
    </div>
  );
}



type Props = any;

type FundTableKey = "positions" | "cleared" | "details";
type FundColumnSpec = readonly [string, number];

const FUND_TABLE_WIDTHS_KEY = "mmh_fund_shell_column_widths_v1";
const FUND_POSITION_HIDDEN_COLUMNS_KEY = "mmh_fund_shell_position_hidden_columns_v1";
const FUND_DETAIL_HIDDEN_COLUMNS_KEY = "mmh_fund_shell_detail_hidden_columns_v1";
/** 持仓 / 明细表也是 ADT，但工具栏关闭、列设置由自绘菜单管理，列宽重置同样靠事件回到表格内部。 */
const FUND_POSITION_RESET_WIDTHS_EVENT = "mmh:fund-position-reset-widths";
const FUND_DETAIL_RESET_WIDTHS_EVENT = "mmh:fund-detail-reset-widths";

const POSITION_COLS: readonly FundColumnSpec[] = [
  ["fund", 260],
  ["units", 92],
  ["avgCost", 84],
  ["nav", 136],
  ["cost", 112],
  ["marketValue", 112],
  ["pending", 78],
  ["floatingPnL", 104],
  ["floatingRate", 84],
  ["historical", 108],
  ["actions", 112],
] as const;

const WEALTH_POSITION_COLS: readonly FundColumnSpec[] = [
  ["fund", 260],
  ["holdingDate", 96],
  ["units", 92],
  ["avgCost", 84],
  ["nav", 136],
  ["cost", 112],
  ["marketValue", 112],
  ["pending", 78],
  ["floatingPnL", 104],
  ["floatingRate", 84],
  ["historical", 108],
  ["actions", 112],
] as const;

type PositionColumnKey = typeof WEALTH_POSITION_COLS[number][0];

const FIXED_POSITION_COLUMNS = new Set<PositionColumnKey>(["fund", "actions"]);

const CLEARED_COLS = [
  ["fund", 220],
  ["firstBuy", 108],
  ["clearedDate", 108],
  ["buyAmount", 112],
  ["redeemAmount", 112],
  ["historical", 112],
  ["returnRate", 80],
  ["annualized", 84],
] as const;

const DETAIL_COLS = [
  ["select", 44],
  ["date", 92],
  ["confirmDate", 92],
  ["arrivalDate", 92],
  ["cashAccount", 132],
  ["fund", 156],
  ["nav", 86],
  ["units", 84],
  ["remainingUnits", 92],
  ["subtype", 88],
  ["amount", 76],
  ["profit", 76],
  ["status", 72],
  ["tags", 110],
  ["note", 160],
  ["actions", 112],
] as const;

type DetailColumnKey = typeof DETAIL_COLS[number][0];

const FIXED_DETAIL_COLUMNS = new Set<DetailColumnKey>(["select", "actions"]);
const DEFAULT_HIDDEN_DETAIL_COLUMNS = new Set<DetailColumnKey>(["confirmDate", "note", "tags"]);
const FUND_DETAIL_HIDDEN_COLUMNS_DEFAULTS_KEY = `${FUND_DETAIL_HIDDEN_COLUMNS_KEY}:defaults_v3`;
const DETAIL_COLUMN_LABEL_KEYS: Record<DetailColumnKey, string> = {
  select: "",
  date: "fundShell.col.applyDate",
  confirmDate: "fundShell.col.confirmDate",
  arrivalDate: "fundShell.col.arrivalDate",
  cashAccount: "txForm.cashAccount",
  fund: "txForm.fund",
  nav: "viewImport.nav",
  units: "viewImport.units",
  remainingUnits: "fundShell.col.remainingUnits",
  subtype: "fundShell.col.subtype",
  amount: "txForm.amount",
  profit: "overview.profit",
  status: "fundShell.col.status",
  tags: "detail.column.tags",
  note: "detail.column.remark",
  actions: "",
};

const FUND_COL_MIN_WIDTHS: Record<FundTableKey, Record<string, number>> = {
  positions: {
    fund: 160,
    holdingDate: 78,
    units: 64,
    avgCost: 76,
    nav: 118,
    cost: 78,
    marketValue: 78,
    pending: 58,
    floatingPnL: 76,
    floatingRate: 64,
    historical: 78,
    actions: 88,
  },
  cleared: {
    fund: 150,
    firstBuy: 78,
    clearedDate: 78,
    buyAmount: 82,
    redeemAmount: 82,
    historical: 82,
    returnRate: 62,
    annualized: 68,
  },
  details: {
    nav: 76,
  },
};

function minFundColWidth(table: FundTableKey, key: string) {
  return FUND_COL_MIN_WIDTHS[table]?.[key] ?? 44;
}

function minFundTableWidth(table: FundTableKey, cols: readonly (readonly [string, number])[]) {
  return cols.reduce((sum, [key]) => sum + minFundColWidth(table, key), 0);
}

type FundChartMode = "profit" | "nav" | "cumNav";
type FundChartRange = "month" | "quarter" | "halfYear" | "oneYear" | "sinceBuy";

type FundNavHistoryPoint = {
  date: string;
  nav: number;
  cumNav: number | null;
};

type FundChartEntry = {
  id: string;
  date: string;
  fundConfirmDate: string;
  fundSubtype: string;
  source: string;
  amount: number;
  units: number | null;
  fee: number;
};

type FundChartPoint = {
  date: string;
  value: number;
  nav: number;
  cumNav: number | null;
  units: number;
  cost: number;
  marketValue: number;
  hasPosition: boolean;
};

const FUND_CHART_RANGE_LABEL_KEYS: Record<FundChartRange, string> = {
  month: "fundShell.chartRange.month",
  quarter: "fundShell.chartRange.quarter",
  halfYear: "fundShell.chartRange.halfYear",
  oneYear: "fundShell.chartRange.oneYear",
  sinceBuy: "fundShell.chartRange.sinceBuy",
};

const localYmd = (date?: Date) => (date ? formatDateUtc(date) : todayDateLocalYmd());

function parseYmdDay(value: string | null | undefined) {
  const raw = String(value ?? "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const [year, month, day] = raw.split("-").map(Number);
  return Math.floor(Date.UTC(year, month - 1, day) / 86400000);
}

function ymdFromDay(day: number) {
  return new Date(day * 86400000).toISOString().slice(0, 10);
}

function addDaysYmd(value: string, days: number) {
  const base = parseYmdDay(value);
  if (base == null) return "";
  return ymdFromDay(base + days);
}

function monthStartYmd(value: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value.slice(0, 8)}01` : value;
}

function formatChartMonthDay(value: string) {
  const date = String(value ?? "").slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? `${date.slice(5, 7)}-${date.slice(8, 10)}` : date;
}

function chartValueText(value: number, mode: FundChartMode) {
  if (mode === "profit") return formatMoney(value);
  return Math.abs(value) >= 100 ? value.toFixed(2) : value.toFixed(4);
}

function isFundBuyLikeEntry(entry: FundChartEntry) {
  return !entry.fundSubtype || entry.fundSubtype === "buy" || entry.fundSubtype === "regular_invest" || entry.fundSubtype === "dividend_reinvest" || entry.fundSubtype === "switch_in";
}

function firstFundBuyDate(entries: FundChartEntry[]) {
  return entries
    .filter(isFundBuyLikeEntry)
    .map((entry) => String(entry.date ?? "").slice(0, 10))
    .filter(Boolean)
    .sort()[0] ?? "";
}

function effectiveFundEntryDate(entry: FundChartEntry, confirmDays: number) {
  if (entry.fundConfirmDate) return entry.fundConfirmDate;
  const baseDate = String(entry.date ?? "").slice(0, 10);
  if (!baseDate) return "";
  return isFundBuyLikeEntry(entry) ? addDaysYmd(baseDate, Math.max(0, confirmDays)) : baseDate;
}

function availableFundChartRanges(history: FundNavHistoryPoint[], firstBuyDate: string): FundChartRange[] {
  const latest = history.at(-1)?.date ?? localYmd();
  const earliest = history[0]?.date ?? "";
  const canShow = (start: string) => !earliest || earliest <= start;
  const ranges: FundChartRange[] = ["month"];
  if (canShow(addDaysYmd(latest, -90))) ranges.push("quarter");
  if (canShow(addDaysYmd(latest, -180))) ranges.push("halfYear");
  if (canShow(addDaysYmd(latest, -365))) ranges.push("oneYear");
  if (firstBuyDate) ranges.push("sinceBuy");
  return Array.from(new Set(ranges));
}

function filterFundHistoryByRange(history: FundNavHistoryPoint[], range: FundChartRange, firstBuyDate: string) {
  if (history.length === 0) return history;
  const latest = history.at(-1)?.date ?? localYmd();
  const start = range === "month"
    ? monthStartYmd(latest)
    : range === "quarter"
      ? addDaysYmd(latest, -90)
      : range === "halfYear"
        ? addDaysYmd(latest, -180)
        : range === "oneYear"
          ? addDaysYmd(latest, -365)
          : firstBuyDate || history[0]!.date;
  return history.filter((point) => point.date >= start);
}

function buildFundProfitChartPoints(history: FundNavHistoryPoint[], entries: FundChartEntry[], confirmDays: number): FundChartPoint[] {
  const effectiveEntries = entries
    .map((entry) => ({ entry, day: parseYmdDay(effectiveFundEntryDate(entry, confirmDays)) }))
    .filter((item): item is { entry: FundChartEntry; day: number } => item.day != null)
    .sort((a, b) => a.day - b.day || String(a.entry.id).localeCompare(String(b.entry.id)));

  let entryIndex = 0;
  let units = 0;
  let cost = 0;

  return history.map((item) => {
    const navDay = parseYmdDay(item.date);
    if (navDay != null) {
      while (entryIndex < effectiveEntries.length && effectiveEntries[entryIndex]!.day <= navDay) {
        const entry = effectiveEntries[entryIndex]!.entry;
        const entryUnits = entry.units ?? 0;
        const entryAmount = Math.abs(entry.amount);
        if (entry.fundSubtype === "redeem" || entry.fundSubtype === "switch_out") {
          const reducingUnits = entryUnits > 0 ? entryUnits : 0;
          const avgCost = units > 0 ? cost / units : 0;
          units = Math.max(0, units - reducingUnits);
          cost = Math.max(0, cost - avgCost * reducingUnits);
        } else if (entry.fundSubtype === "dividend_cash" || entry.fundSubtype === "buy_failed") {
          // No share position is created by cash dividends or failed buys.
        } else if (entryUnits > 0) {
          units += entryUnits;
          cost += entryAmount + entry.fee;
        }
        entryIndex += 1;
      }
    }
    const hasPosition = units > 0;
    const marketValue = hasPosition ? item.nav * units : 0;
    return {
      date: item.date,
      value: hasPosition ? marketValue - cost : 0,
      nav: item.nav,
      cumNav: item.cumNav,
      units: hasPosition ? units : 0,
      cost: hasPosition ? cost : 0,
      marketValue,
      hasPosition,
    };
  });
}

function compactFundSubtypeLabel(t: (key: string) => string, entry: any, fallback: string) {
  const subtype = String(entry?.fundSubtype ?? "");
  const source = String(entry?.source ?? "");
  const isBond = subtype === "dividend_cash" || subtype === "redeem"
    ? String(entry?.fundProductType ?? "") === "bond"
    : false;
  if (source === TRANSACTION_SOURCE_FUND_UNITS_RECONCILE) return t("fundShell.subtypeCompact.unitsReconcile");
  if (source === TRANSACTION_SOURCE_MONEY_INCOME) return t("fund.subtype.moneyIncome");
  if (subtype === "buy_failed" && source === "regular_invest_refund") return t("fundShell.subtypeCompact.refund");
  if (subtype === "buy_failed") return t("fundShell.subtypeCompact.failed");
  if (subtype === "buy" && source === "regular_invest") return t("fund.subtype.regular_invest");
  if (subtype === "buy" && source === "dividend") return t("fund.subtype.dividend_reinvest");
  if (subtype === "buy") return t("fundShell.subtypeCompact.buy");
  if (subtype === "redeem") return isBond ? t("bondForm.redeem") : t("fund.subtype.redeem");
  if (subtype === "dividend_cash") return isBond ? t("bondForm.interestReceipt") : t("fundShell.subtype.dividendCash");
  if (subtype === "dividend_reinvest" || source === "dividend") return t("fund.subtype.dividend_reinvest");
  if (subtype === "switch_in") return t("fund.subtype.switch");
  if (subtype === "switch_out") return t("fund.subtype.switch_out");
  return fallback;
}

function FundTrendChart({
  fundName,
  fundCode,
  history,
  entries,
  confirmDays,
  loading,
  error,
  mode,
  range,
  upClassName,
  downClassName,
  onModeChange,
  onRangeChange,
  embedded = false,
}: {
  fundName: string;
  fundCode: string;
  history: FundNavHistoryPoint[];
  entries: FundChartEntry[];
  confirmDays: number;
  loading: boolean;
  error: string;
  mode: FundChartMode;
  range: FundChartRange;
  upClassName: string;
  downClassName: string;
  onModeChange: (mode: FundChartMode) => void;
  onRangeChange: (range: FundChartRange) => void;
  embedded?: boolean;
}) {
  const { t } = useI18n();
  const firstBuyDate = firstFundBuyDate(entries);
  const ranges = availableFundChartRanges(history, firstBuyDate);
  const activeRange = ranges.includes(range) ? range : ranges[0] ?? "month";
  const filteredHistory = filterFundHistoryByRange(history, activeRange, firstBuyDate);
  const profitPoints = buildFundProfitChartPoints(filteredHistory, entries, confirmDays);
  const hasCumNav = filteredHistory.some((point) => point.cumNav != null);
  const activeMode = mode === "cumNav" && !hasCumNav ? "nav" : mode;
  const points = activeMode === "profit"
    ? profitPoints
    : filteredHistory.map((item) => ({
        date: item.date,
        value: activeMode === "cumNav" ? item.cumNav ?? item.nav : item.nav,
        nav: item.nav,
        cumNav: item.cumNav,
        units: 0,
        cost: 0,
        marketValue: 0,
        hasPosition: false,
      }));
  const lineClass = activeMode === "profit" && (points.at(-1)?.value ?? 0) < 0 ? downClassName : activeMode === "profit" ? upClassName : "text-blue-600";
  const stroke = lineClass.includes("red") ? "#dc2626" : lineClass.includes("emerald") ? "#047857" : "#2563eb";
  const latestPoint = points.at(-1);

  useEffect(() => {
    if (activeRange !== range) onRangeChange(activeRange);
  }, [activeRange, onRangeChange, range]);

  useEffect(() => {
    if (activeMode !== mode) onModeChange(activeMode);
  }, [activeMode, mode, onModeChange]);

  return (
    <section
      className={embedded ? "mt-3 overflow-hidden border-t border-slate-100 pt-3" : "panel-surface shrink-0 overflow-hidden"}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <div className={embedded ? "flex flex-wrap items-start justify-between gap-2" : "flex flex-wrap items-start justify-between gap-2 border-b border-slate-100 bg-white px-4 py-3"}>
        <div className={embedded ? "hidden" : "min-w-0"}>
          <div className="truncate text-sm font-semibold text-slate-800">{fundName || fundCode}</div>
          <div className="text-xs tabular-nums text-slate-400">{fundCode}</div>
        </div>
        <div className="flex shrink-0 items-center gap-1 rounded-md bg-slate-100 p-0.5 text-xs">
          {([
            ["profit", "fundShell.chart.profit"],
            ["nav", "fundShell.chart.nav"],
            ...(hasCumNav ? [["cumNav", "fundShell.chart.cumNav"] as const] : []),
          ] as const).map(([key, labelKey]) => (
            <button
              key={key}
              type="button"
              onClick={() => onModeChange(key)}
              className={`h-7 rounded px-2 ${activeMode === key ? "bg-white font-medium text-blue-700 shadow-sm" : "text-slate-500 hover:text-slate-700"}`}
            >
              {t(labelKey)}
            </button>
          ))}
        </div>
      </div>

      <div className={embedded ? "space-y-2 pt-2" : "space-y-2 px-4 py-3"}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1">
            {ranges.map((item) => (
              <button
                key={item}
                type="button"
                onClick={() => onRangeChange(item)}
                className={`h-6 rounded border px-2 text-xs ${activeRange === item ? "border-blue-300 bg-blue-50 text-blue-700" : "border-slate-200 bg-white text-slate-500 hover:bg-slate-50"}`}
              >
                {t(FUND_CHART_RANGE_LABEL_KEYS[item])}
              </button>
            ))}
          </div>
          {latestPoint ? (
            <div className={`text-xs tabular-nums ${activeMode === "profit" ? lineClass : "text-slate-600"}`}>
              {chartValueText(latestPoint.value, activeMode)}
            </div>
          ) : null}
        </div>

        <div className={`${embedded ? "h-[180px]" : "h-[210px]"} w-full`}>
          {loading ? (
            <div className="flex h-full items-center justify-center text-xs text-slate-400">{t("fundShell.chart.loading")}</div>
          ) : error ? (
            <div className="flex h-full items-center justify-center px-4 text-center text-xs text-rose-500">{error}</div>
          ) : points.length < 2 ? (
            <div className="flex h-full items-center justify-center px-4 text-center text-xs text-slate-400">{t("fundShell.chart.notEnoughPoints")}</div>
          ) : (
            <ResponsiveContainer width="100%" height="100%">
              <RechartsLineChart data={points} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
                <CartesianGrid stroke="#e2e8f0" strokeDasharray="3 3" vertical={false} />
                <XAxis
                  dataKey="date"
                  tick={{ fontSize: 11, fill: "#64748b" }}
                  tickLine={false}
                  axisLine={{ stroke: "#e2e8f0" }}
                  minTickGap={28}
                  tickFormatter={formatChartMonthDay}
                />
                <YAxis
                  width={58}
                  tick={{ fontSize: 11, fill: "#64748b" }}
                  tickLine={false}
                  axisLine={false}
                  domain={["auto", "auto"]}
                  tickFormatter={(value) => chartValueText(Number(value), activeMode)}
                />
                <Tooltip
                  cursor={{ stroke: "#94a3b8", strokeWidth: 1 }}
                  content={({ active, payload }: any) => {
                    const point = payload?.[0]?.payload as FundChartPoint | undefined;
                    if (!active || !point) return null;
                    return (
                      <div className="rounded-md border border-slate-200 bg-white px-3 py-2 text-xs shadow-lg">
                        <div className="mb-1 font-medium text-slate-700">{point.date}</div>
                        <div className="tabular-nums text-slate-600">
                          {activeMode === "profit" ? t("overview.profit") : activeMode === "cumNav" ? t("fundShell.chart.cumNav") : t("viewImport.nav")} {chartValueText(point.value, activeMode)}
                        </div>
                        <div className="tabular-nums text-slate-400">{t("fundShell.chart.unitNav", { nav: point.nav.toFixed(4) })}</div>
                        {activeMode === "profit" ? (
                          point.hasPosition ? (
                            <>
                              <div className="tabular-nums text-slate-400">{t("fundShell.chart.units", { units: point.units.toFixed(2) })}</div>
                              <div className="tabular-nums text-slate-400">{t("fundShell.chart.costMarketValue", { cost: formatMoney(point.cost), value: formatMoney(point.marketValue) })}</div>
                            </>
                          ) : (
                            <div className="text-slate-400">{t("fundShell.chart.unconfirmedPosition")}</div>
                          )
                        ) : null}
                      </div>
                    );
                  }}
                />
                <Line type="monotone" dataKey="value" stroke={stroke} strokeWidth={2} dot={false} activeDot={{ r: 3 }} isAnimationActive={false} />
              </RechartsLineChart>
            </ResponsiveContainer>
          )}
        </div>
      </div>
    </section>
  );
}



export function FundShell(props: Props) {

  const {

    view, initialFundCode, positions, clearedPositions, allEntries,

    totalMarketValue, totalCost, totalHistoricalProfit,

    confirmDaysMap, feeRateMap, initialShowCleared, baseQuery,

    accountId, selectedAccount, accountOptions,

    cashAccounts, investmentAccounts, cashAccountSSOptions, investmentAccountSSOptions, metalTypes, metalUnits, nestedFieldData, createAction, editAction,
    propertyAccounts, extractAction, tagOptions,

    fillNavAction, isRedUp,
    fundUnitsDecimals: fundUnitsDecimalsProp,

  } = props;
  const isMobileDevice = useIsMobileDevice();

  // 贵金属数量不能跟着基金份额的 2 位走：录入、明细、持仓、导出共用这份精度。
  const fundUnitsDecimals = resolveQuantityDecimals(
    selectedAccount?.investProductType,
    fundUnitsDecimalsProp,
  );

  const { t } = useI18n();

  const formatFundUnits = useCallback((value: number) => value.toFixed(fundUnitsDecimals), [fundUnitsDecimals]);
  const accountProductType = selectedAccount?.investProductType ?? null;
  const isMetalAccount = accountProductType === "metal";
  /**
   * 货基：净值恒为 1，收益靠「每万份收益 → 份额结转」。所以「取净值 / 手填净值 / 净值曲线」
   * 这三类入口对它都没有意义（东财的 DWJZ 是万份收益，写进净值会放大份额，见 issue #26），
   * 它的收益维护入口是持仓行的「资料」按钮 → 资料页的万份收益面板。
   */
  const isMoneyAccount = accountProductType === "money";
  // 投顾组合账户与理财账户共用理财壳层（持仓列、录入与编辑链路同构）。
  const isWealthAccount = accountProductType === "wealth" || accountProductType === "advisor";
  /**
   * 名称后面那串「代码」只对公募基金有意义（6 位基金代码）。
   * 贵金属的 fundCode 是内部品种 id（pmt-system-xau），理财是内部产品 id：
   * 「黄金 · 克」品种名 + 单位已经说明清楚，再挂一串 id 只是噪声。
   * 持仓 / 清仓 / 明细表 / 移动端卡片共用这一个开关。
   */
  const hideAssetCode = isWealthAccount || isMetalAccount;
  const positionCols = isWealthAccount ? WEALTH_POSITION_COLS : POSITION_COLS;
  const assetNameLabel = isMetalAccount ? t("fundShell.col.species") : isWealthAccount ? t("fundShell.wealthProduct") : t("txForm.fund");
  const holdingTabLabel = isMetalAccount ? t("fundShell.tab.holdings.metal") : isWealthAccount ? t("fundShell.tab.holdings.wealth") : t("fundShell.tab.holdings.fund");
  const clearedTabLabel = isMetalAccount
    ? t("fundShell.tab.cleared.metal")
    : isWealthAccount ? t("fundShell.tab.cleared.wealth") : t("fundShell.tab.cleared.fund");
  const noClearedText = isMetalAccount
    ? t("fundShell.empty.cleared.metal")
    : isWealthAccount ? t("fundShell.empty.cleared.wealth") : t("fundShell.empty.cleared.fund");
  /** 上窗格 FT 卡片页签：持仓 / 已清仓，贵金属与基金、理财同构。 */
  const positionTabItems = useMemo(() => {
    const items: { id: string; label: string }[] = [{ id: "held", label: holdingTabLabel }];
    items.push({ id: "cleared", label: clearedTabLabel });
    return items;
  }, [clearedTabLabel, holdingTabLabel]);
  // 贵金属不是基金：账户名、品种列、空态提示都不能再借用基金的说法。
  const chooseHoldingText = isMetalAccount
    ? t("fundShell.selectHoldingFirst.metal")
    : isWealthAccount
      ? t("fundShell.selectHoldingFirst.wealth")
      : t("fundShell.selectHoldingFirst.fund");
  const investmentAccountLabel = isMetalAccount
    ? t("fundShell.account.metal")
    : isWealthAccount
      ? t("fundShell.account.wealth")
      : t("viewImport.fundAccount");
  // 导出/导入模板里的账户写法：带所有人、机构、尾号/名称与类型，避免同名账户匹配不上。
  const fundAccountExportLabel = exportAccountLabel(selectedAccount) || selectedAccount?.name || "";
  // 账户候选必须与当前视图同类：货基看每万份收益、开放式基金看净值，两套口径不能互串。
  // `investProductType` 为空的历史账户仍放行，否则老数据会从下拉里消失。
  const fundAccountOptions = useMemo(() => {
    const wanted = isMoneyAccount ? "money" : null;
    return investmentAccounts.filter(
      (account: any) =>
        isFundLikeInvestmentAccount(account) &&
        (!wanted || !account.investProductType || account.investProductType === wanted),
    );
  }, [investmentAccounts, isMoneyAccount]);
  const cashBatchAccountOptions = useMemo<BatchReplaceOption[]>(() => {
    const allowedIds = new Set<string>((cashAccounts as any[]).map((account: any) => String(account.id)));
    return toBatchAccountOptions(cashAccountSSOptions as any[], cashAccounts as any[], allowedIds);
  }, [cashAccountSSOptions, cashAccounts]);
  const fundBatchAccountOptions = useMemo<BatchReplaceOption[]>(() => {
    const allowedIds = new Set<string>(fundAccountOptions.map((account: any) => String(account.id)));
    return toBatchAccountOptions(investmentAccountSSOptions as any[], fundAccountOptions, allowedIds);
  }, [investmentAccountSSOptions, fundAccountOptions]);
  const detailNameLabel = isMetalAccount
    ? t("fundShell.col.species")
    : isWealthAccount
      ? t("fundShell.wealthProduct")
      : t("txForm.fund");
  /** 贵金属明细的数量叫「数量」而不是基金「份额」；列头与列设置菜单共用同一份映射。 */
  const detailColumnLabelKeys = useMemo<Record<DetailColumnKey, string>>(
    () => isMetalAccount
      ? { ...DETAIL_COLUMN_LABEL_KEYS, units: "fundShell.col.quantity" }
      : DETAIL_COLUMN_LABEL_KEYS,
    [isMetalAccount],
  );
  const navColumnLabel = isMetalAccount ? t("fundShell.nav.unitPrice") : isWealthAccount ? t("fundShell.nav.wealth") : t("viewImport.nav");
  const detailAmountColumnLabel = isWealthAccount ? t("fundShell.amount.wealth") : t("txForm.amount");
  const allRecordsLabel = isWealthAccount ? t("fundShell.allRecords.wealth") : t("fundShell.allRecords.fund");
  const entryAssetKey = useCallback((entry: any) => String(
    isWealthAccount
      ? entry?.wealthProductId ?? ""
      : isMetalAccount
        ? entry?.metalTypeId ?? ""
        : entry?.fundCode ?? "",
  ).trim(), [isMetalAccount, isWealthAccount]);
  const positionAssetKey = useCallback((position: any) => String(
    isWealthAccount
      ? position?.wealthProductId ?? ""
      : position?.fundCode ?? "",
  ).trim(), [isWealthAccount]);
  /**
   * 贵金属按「品种 + 单位」清仓：同品种不同单位不能让表格与卡片复用同一个 key。
   * 同一只基金也可能清仓过多次（一次清仓一条记录），所以行 key 还要带上周期。
   */
  const clearedRowKey = useCallback((position: any) => {
    const key = positionAssetKey(position);
    const withUnit = position?.metalUnitId ? `${key}::${position.metalUnitId}` : key;
    const base = withUnit || String(position?.fundCode ?? "");
    const cycle = [position?.firstBuyDate, position?.clearedDate].filter(Boolean).join("~");
    return cycle ? `${base}#${cycle}` : base;
  }, [positionAssetKey]);



  const [fundCode, setFundCode] = useState(initialFundCode);
  const [fundChartOpen, setFundChartOpen] = useState(false);
  /** 理财产品库入口（仅理财账户 view=investwealth 显示） */
  const [productLibraryOpen, setProductLibraryOpen] = useState(false);
  // 明细列表范围：默认「本账户全部交易记录」，只有选中某只持仓（点行/带 fundCode 打开）才收窄为单只基金。
  const [showAllRecords, setShowAllRecords] = useState(!initialFundCode);
  const [fundSettingsCode, setFundSettingsCode] = useState<string | null>(null);
  const [fundSettingsName, setFundSettingsName] = useState<string | null>(null);
  const [positionDisplayRows, setPositionDisplayRows] = useState<any[]>([]);
  const handlePositionDisplayRowsChange = useCallback((rows: any[]) => setPositionDisplayRows(rows), []);
  const openFundSettings = useCallback((code: string | null | undefined, name?: string | null) => {
    const normalizedCode = String(code ?? "").trim();
    if (!/^\d{6}$/.test(normalizedCode)) return;
    setFundSettingsCode(normalizedCode);
    setFundSettingsName(name?.trim() || null);
  }, []);
  const handleFundSettingsChange = useCallback((item: FundProfileNavigationItem) => {
    setFundSettingsCode(item.fundCode);
    setFundSettingsName(item.fundName?.trim() || null);
  }, []);

  const [showCleared, setShowCleared] = useState(initialShowCleared);

  /**
   * 清仓列表「合并相同产品」：默认按周期一次清仓一条；开启后同一产品（理财按
   * wealthProductId、其余按 fundCode，贵金属含单位）的多条清仓记录并成一行，
   * 金额/收益累加，日期取最早首买日与最晚清仓日。明细仍按产品整体展示。
   */
  const [mergeClearedByProduct, setMergeClearedByProduct] = useState(false);

  /** FT 卡片当前页签 id：持仓 / 已清仓，所有投资产品同构。 */
  const activePositionTabId = showCleared ? "cleared" : "held";

  const [detailTableRowCount, setDetailTableRowCount] = useState(0);
  /**
   * 分页状态点的 `goPage` 转发。
   *
   * 页签切换、筛选变化这些「回到第一页」的调用点散在组件上半部分，而状态点要等
   * 数据依赖都就绪才能声明（在下面）。ref 转发让上半部分拿到稳定的同一份函数，
   * 也不会把这些 effect 的依赖写成「每次渲染都变的 pager 对象」。
   */
  const goFundPageRef = useRef<(page: number) => void>(() => {});

  const [adjustedNavByCode, setAdjustedNavByCode] = useState<Record<string, { nav: number; date: string }>>({});

  const [localData, setLocalData] = useState({
    positions,
    clearedPositions,
    allEntries,
    totalMarketValue,
    totalCost,
    positionHistoricalProfit: positions.reduce((sum: number, row: any) => sum + toNumber(row.historicalProfit ?? 0), 0),
    clearedHistoricalProfit: clearedPositions.reduce((sum: number, row: any) => sum + toNumber(row.historicalProfit ?? 0), 0),
    totalHistoricalProfit,
    confirmDaysMap,
    feeRateMap,
  });
  const [fetchedFundNames, setFetchedFundNames] = useState<Record<string, string>>({});
  const [positionEntryDefaults, setPositionEntryDefaults] = useState<any | null>(null);
  const positionEntryDefaultsRef = useRef<any | null>(null);
  const [positionEntryOpenSignal, setPositionEntryOpenSignal] = useState(0);
  const [detailEditSignal, setDetailEditSignal] = useState<{ id: string; value: number } | null>(null);
  // 对账锁状态由 `useEntryReconcileState` 异步取回；编辑入口需要同步读到最新值，走 ref。
  const isReconciledRef = useRef<(entryId: string) => boolean>(() => false);
  const openDetailEdit = useCallback((entryId: string) => {
    setEntryModalReconciledReadOnly(isReconciledRef.current(entryId));
    setDetailEditSignal({ id: entryId, value: Date.now() });
  }, []);
  const [columnWidths, setColumnWidths] = useState<Record<string, Record<string, number>>>({});
  const positionColumnMenuRef = useRef<HTMLDivElement>(null);
  const detailColumnMenuRef = useRef<HTMLDivElement>(null);
  const [positionColumnMenuOpen, setPositionColumnMenuOpen] = useState(false);
  const [hiddenPositionColumns, setHiddenPositionColumns] = useState<Set<PositionColumnKey>>(new Set());
  const [detailColumnMenuOpen, setDetailColumnMenuOpen] = useState(false);
  const [hiddenDetailColumns, setHiddenDetailColumns] = useState<Set<DetailColumnKey>>(() => new Set(DEFAULT_HIDDEN_DETAIL_COLUMNS));
  const [fundChartMode, setFundChartMode] = useState<FundChartMode>("profit");
  const [fundChartRange, setFundChartRange] = useState<FundChartRange>("month");
  const closePositionColumnMenu = useCallback(() => setPositionColumnMenuOpen(false), []);
  const closeDetailColumnMenu = useCallback(() => setDetailColumnMenuOpen(false), []);
  useOutsideClose(positionColumnMenuRef, positionColumnMenuOpen, closePositionColumnMenu);
  useOutsideClose(detailColumnMenuRef, detailColumnMenuOpen, closeDetailColumnMenu);
  const [fundNavHistoryState, setFundNavHistoryState] = useState<{
    code: string;
    loading: boolean;
    error: string;
    data: FundNavHistoryPoint[];
  }>({ code: "", loading: false, error: "", data: [] });

  // Shadow props with reactive local state
  const d = localData;

  // 资金明细行就是背后的现金流水：现金明细页锁定的记录，基金/理财/贵金属侧同样显示锁并能就地解锁。
  const detailReconcileIds = useMemo(
    () => (d.allEntries || []).map((entry: any) => String(entry?.id ?? "")),
    [d.allEntries],
  );
  const { isReconciled } = useEntryReconcileState(detailReconcileIds);

  useEffect(() => {
    isReconciledRef.current = isReconciled;
  }, [isReconciled]);

  useEffect(() => {
    if (!detailEditSignal) return;
    const timer = window.setTimeout(() => {
      setDetailEditSignal((current) => (current?.value === detailEditSignal.value ? null : current));
    }, 0);
    return () => window.clearTimeout(timer);
  }, [detailEditSignal]);
  const refundLinkAllocation = useMemo(() => {
    return allocateBuyFailedRefunds((d.allEntries || []).map((entry: any) => ({
      id: String(entry.id ?? ""),
      date: entry.date,
      createdAt: entry.createdAt,
      fundConfirmDate: entry.fundConfirmDate,
      fundArrivalDate: entry.fundArrivalDate,
      accountId: entry.accountId ?? null,
      toAccountId: entry.toAccountId ?? null,
      fundCode: entryAssetKey(entry),
      fundName: entry.fundName ?? entry.productName ?? null,
      fundSubtype: entry.fundSubtype ?? null,
      source: entry.source ?? null,
      fundSourceEntryId: entry.fundSourceEntryId ?? null,
      amount: toNumber(entry.amount),
    })));
  }, [d.allEntries, entryAssetKey]);
  const refundAmountByBuyId = refundLinkAllocation.refundAmountByBuyId;
  const displayUnitsOfPlain = useCallback((entry: any) => {
    if (isMetalAccount) return entry.metalQuantity != null ? toNumber(entry.metalQuantity) : null;
    const storedUnits = entry.fundUnits != null ? toNumber(entry.fundUnits) : null;
    if (entry.fundSubtype === "buy" && storedUnits != null) {
      return getEffectiveBuyUnitsByRefunds(
        { id: String(entry.id ?? ""), amount: toNumber(entry.amount), fundUnits: storedUnits },
        refundAmountByBuyId,
      );
    }
    return storedUnits;
  }, [isMetalAccount, refundAmountByBuyId]);
  const displayUnitsOf = displayUnitsOfPlain;
  const detailAmountOf = useCallback((entry: any) => {
    // 收益结转没有现金流，amount 必须记 0（记成收益额会被算进持仓成本）；
    // 金额列改用份额——货基净值恒 1，份额数值就是当天结转的收益。
    if (entry?.source === TRANSACTION_SOURCE_MONEY_INCOME) {
      return Math.abs(toNumber(entry?.fundUnits ?? 0));
    }
    const rawAmount = toNumber(entry?.amount);
    if (!isWealthAccount) {
      if (entry?.fundSubtype === "buy_failed") {
        return entry?.source === "regular_invest_refund" ? -Math.abs(rawAmount) : Math.abs(rawAmount);
      }
      if (entry?.fundSubtype !== "buy") return rawAmount;
      return Math.abs(rawAmount);
    }
    const isCashIn =
      entry?.fundSubtype === "redeem" ||
      entry?.fundSubtype === "switch_out" ||
      entry?.fundSubtype === "dividend_cash";
    if (!isCashIn) return rawAmount;
    const arrivalAmount = entry?.fundArrivalAmount != null ? toNumber(entry.fundArrivalAmount) : null;
    return arrivalAmount != null ? Math.abs(arrivalAmount) : Math.abs(rawAmount);
  }, [isWealthAccount]);
  const refundAmountOf = useCallback((entry: any) => {
    const linkedRefundAmount = refundAmountByBuyId.get(String(entry?.id ?? "")) ?? 0;
    const rowRefundAmount = Math.max(0, Math.abs(toNumber(entry?.refundAmount ?? 0)));
    return Math.max(linkedRefundAmount, rowRefundAmount);
  }, [refundAmountByBuyId]);
  const linkedCandidateEntries = useMemo(() => {
    return (d.allEntries || []).map((entry: any) => ({
      id: String(entry.id ?? ""),
      date: fmtDate(entry.date),
      createdAt: entry.createdAt,
      fundConfirmDate: fmtDate(entry.fundConfirmDate),
      fundArrivalDate: fmtDate(entry.fundArrivalDate),
      accountId: entry.accountId ?? null,
      toAccountId: entry.toAccountId ?? null,
      fundCode: entryAssetKey(entry),
      fundSubtype: entry.fundSubtype ?? null,
      fundUnits: displayUnitsOfPlain(entry),
      source: entry.source ?? null,
      fundSourceEntryId: entry.fundSourceEntryId ?? null,
      amount: toNumber(entry.amount),
    }));
  }, [d.allEntries, entryAssetKey, displayUnitsOfPlain]);





  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [singleDeletingIds, setSingleDeletingIds] = useState<Set<string>>(new Set());
  const [linkingIds, setLinkingIds] = useState<Set<string>>(new Set());

  const [batchDeleteMessage, setBatchDeleteMessage] = useState("");

  const [batchDeleting, setBatchDeleting] = useState(false);

  useEffect(() => {
    setLocalData({
      positions,
      clearedPositions,
      allEntries,
      totalMarketValue,
      totalCost,
      positionHistoricalProfit: positions.reduce((sum: number, row: any) => sum + toNumber(row.historicalProfit ?? 0), 0),
      clearedHistoricalProfit: clearedPositions.reduce((sum: number, row: any) => sum + toNumber(row.historicalProfit ?? 0), 0),
      totalHistoricalProfit,
      confirmDaysMap,
      feeRateMap,
    });
    setFundCode(initialFundCode || "");
    setShowCleared(initialShowCleared);
    setShowAllRecords(!initialFundCode);
    goFundPageRef.current(1);
    setFundChartOpen(false);
    setSelectedIds(new Set());
    setDetailTableRowCount(0);
  }, [accountId, allEntries, clearedPositions, confirmDaysMap, feeRateMap, initialFundCode, initialShowCleared, positions, totalCost, totalHistoricalProfit, totalMarketValue, view]);



  type FundBatchField = "cashAccountId" | "fundAccountId" | "amount" | "fundFee" | "feeRate" | "fundConfirmDate" | "fundArrivalDate" | "tagId" | "appendTagId" | "remark";



  const upCls = pnlClassFromRedUp(1, isRedUp);

  const downCls = pnlClassFromRedUp(-1, isRedUp);

  const pnl = useCallback((n: number) => pnlClassFromRedUp(n, isRedUp), [isRedUp]);

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(FUND_TABLE_WIDTHS_KEY);
      if (raw) setColumnWidths(JSON.parse(raw));
    } catch {}
  }, []);

  useEffect(() => {
    try {
      const allowed = new Set(WEALTH_POSITION_COLS.map(([key]) => key).filter((key) => !FIXED_POSITION_COLUMNS.has(key)));
      const raw = window.localStorage.getItem(FUND_POSITION_HIDDEN_COLUMNS_KEY);
      const next = new Set<PositionColumnKey>();
      if (raw) {
        const saved = JSON.parse(raw);
        if (Array.isArray(saved)) {
          for (const key of saved) {
            if (typeof key === "string" && allowed.has(key as PositionColumnKey)) next.add(key as PositionColumnKey);
          }
        }
      }
      setHiddenPositionColumns(next);
    } catch {}
  }, []);

  useEffect(() => {
    try {
      const allowed = new Set(DETAIL_COLS.map(([key]) => key).filter((key) => !FIXED_DETAIL_COLUMNS.has(key)));
      const raw = window.localStorage.getItem(FUND_DETAIL_HIDDEN_COLUMNS_KEY);
      const defaultsApplied = window.localStorage.getItem(FUND_DETAIL_HIDDEN_COLUMNS_DEFAULTS_KEY) === "1";
      const next = new Set<DetailColumnKey>();
      if (raw) {
        const saved = JSON.parse(raw);
        if (Array.isArray(saved)) {
          for (const key of saved) {
            if (typeof key === "string" && allowed.has(key as DetailColumnKey)) next.add(key as DetailColumnKey);
          }
        }
      }
      if (!defaultsApplied) {
        for (const key of DEFAULT_HIDDEN_DETAIL_COLUMNS) {
          if (allowed.has(key)) next.add(key);
        }
        window.localStorage.setItem(FUND_DETAIL_HIDDEN_COLUMNS_DEFAULTS_KEY, "1");
        window.localStorage.setItem(FUND_DETAIL_HIDDEN_COLUMNS_KEY, JSON.stringify(Array.from(next)));
      }
      setHiddenDetailColumns(next);
    } catch {}
  }, []);



  const colWidth = useCallback((table: FundTableKey, key: string, fallback: number) => {
    const width = columnWidths[table]?.[key];
    const minWidth = minFundColWidth(table, key);
    return Math.max(minWidth, Number.isFinite(width) ? Number(width) : fallback);
  }, [columnWidths]);

  const isSingleNormalFundScope = Boolean(fundCode && !showAllRecords && !isMetalAccount && !isWealthAccount);
  const isAllWealthDetailScope = Boolean(isWealthAccount && !fundCode);
  /**
   * 「剩余份额」列：理财按产品回放、货基按份额回放。
   *
   * 货基的余额就是「份额 × 1 元面值」，每天的万份收益结转都会加份额，赎回再减份额，
   * 明细里没有这列就看不出「这一天的收益进了多少份额、赎回后还剩多少」（用户 2026-11-19 要求）。
   * 理财的「全部记录」跨产品，份额不能相加，仍不显示。
   */
  const showRemainingUnitsDetailColumn = isMoneyAccount || (isWealthAccount && !isAllWealthDetailScope);
  const hideRemainingUnitsDetailColumn = !showRemainingUnitsDetailColumn;
  // 勾选后工具栏要多放「清除选择 / 流入流出合计」，这一行塞不下时先让重复的「基金名称」列退场
  // （单基金范围本来就已隐藏），取消勾选立刻恢复。
  const hideFundColumnOnSelection = !isSingleNormalFundScope && selectedIds.size > 0;
  const visiblePositionCols = useMemo(
    () => positionCols.filter(([key]) => !hiddenPositionColumns.has(key as PositionColumnKey)),
    [hiddenPositionColumns, positionCols],
  );

  const visibleDetailCols = useMemo(
    () => DETAIL_COLS.filter(([key]) =>
      !(isWealthAccount && key === "status") &&
      !(hideRemainingUnitsDetailColumn && key === "remainingUnits") &&
      !((isSingleNormalFundScope || hideFundColumnOnSelection) && key === "fund") &&
      !hiddenDetailColumns.has(key)
    ),
    [hiddenDetailColumns, hideFundColumnOnSelection, hideRemainingUnitsDetailColumn, isSingleNormalFundScope, isWealthAccount],
  );
  const visibleDetailDataCols = useMemo(
    () => visibleDetailCols.filter(([key]) => !FIXED_DETAIL_COLUMNS.has(key)),
    [visibleDetailCols],
  );
  const visibleOptionalDetailColumnCount = visibleDetailCols.filter(([key]) => !FIXED_DETAIL_COLUMNS.has(key)).length;
  const detailMinTableWidth = useMemo(
    () => Math.min(1100, visibleDetailDataCols.reduce((sum, [, fallback]) => sum + fallback, 0)),
    [visibleDetailDataCols],
  );
  const isDetailColumnVisible = useCallback(
    (key: DetailColumnKey) =>
      !(isWealthAccount && key === "status") &&
      !(hideRemainingUnitsDetailColumn && key === "remainingUnits") &&
      !((isSingleNormalFundScope || hideFundColumnOnSelection) && key === "fund") &&
      !hiddenDetailColumns.has(key),
    [hiddenDetailColumns, hideFundColumnOnSelection, hideRemainingUnitsDetailColumn, isSingleNormalFundScope, isWealthAccount],
  );

  const toggleDetailColumnVisibility = useCallback((key: DetailColumnKey) => {
    if (isWealthAccount && key === "status") return;
    if (hideRemainingUnitsDetailColumn && key === "remainingUnits") return;
    if (FIXED_DETAIL_COLUMNS.has(key)) return;
    setHiddenDetailColumns((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else {
        const visibleOptionalCount = DETAIL_COLS.filter(([colKey]) =>
          !(isWealthAccount && colKey === "status") &&
          !(hideRemainingUnitsDetailColumn && colKey === "remainingUnits") &&
          !FIXED_DETAIL_COLUMNS.has(colKey) &&
          !next.has(colKey)
        ).length;
        if (visibleOptionalCount <= 1) return prev;
        next.add(key);
      }
      try {
        window.localStorage.setItem(FUND_DETAIL_HIDDEN_COLUMNS_KEY, JSON.stringify(Array.from(next)));
      } catch {}
      return next;
    });
  }, [hideRemainingUnitsDetailColumn, isWealthAccount]);

  const fundNameByCode = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of [...(d.positions || []), ...(d.clearedPositions || [])] as any[]) {
      const code = String(p?.fundCode ?? "").trim();
      const name = String(p?.name ?? "").trim();
      if (code && name && name !== code) map.set(code, name);
    }
    return map;
  }, [d.positions, d.clearedPositions]);

  const displayFundName = useCallback((entry: any) => {
    if (isMetalAccount) {
      const typeName = String(entry?.metalTypeName ?? "").trim();
      const unitName = String(entry?.metalUnitName ?? "").trim();
      return [typeName, unitName].filter(Boolean).join(" · ") || String(entry?.metalTypeId ?? "").trim() || "-";
    }
    if (isWealthAccount) {
      return String(entry?.fundName ?? entry?.productName ?? "").trim() || "-";
    }
    const code = String(entry?.fundCode ?? "").trim();
    const fetched = code ? fetchedFundNames[code] : "";
    if (fetched && !isGenericFundName(fetched, code)) return fetched;
    const mapped = code ? fundNameByCode.get(code) : "";
    if (mapped && !isGenericFundName(mapped, code)) return mapped;
    const stored = String(entry?.fundName ?? "").trim();
    if (stored && !isGenericFundName(stored, code)) return stored;
    return code || "-";
  }, [fetchedFundNames, fundNameByCode, isMetalAccount, isWealthAccount]);

  const entryBusinessLinkInfo = useCallback((entry: any) => {
    const countFromSummary = Number(entry?.businessLinkCount ?? 0);
    const cashLinks = Array.isArray(entry?.EntryBusinessLinkCash) ? entry.EntryBusinessLinkCash : [];
    const businessLinks = Array.isArray(entry?.EntryBusinessLinkBusiness) ? entry.EntryBusinessLinkBusiness : [];
    const fundLinks = Array.isArray(entry?.EntryBusinessLink) ? entry.EntryBusinessLink : [];
    const count = countFromSummary || cashLinks.length + businessLinks.length + fundLinks.length;
    const labels = Array.isArray(entry?.businessLinkLabels) ? entry.businessLinkLabels.filter(Boolean) : [];
    return { active: count > 0, labels };
  }, []);



  function buildFundExportRows(scope: "current" | "all" | "selectedFunds"): Array<Array<string | number>> {

    const rows = (scope === "current"
      ? filtered
      : scope === "selectedFunds"
        ? [...(allEntries || [])]
          .filter((e: any) => selectedFundCodes.has(entryAssetKey(e)))
          .sort((a: any, b: any) => {
            const byApplyDate = fundApplyDateOf(b).localeCompare(fundApplyDateOf(a));
            if (byApplyDate !== 0) return byApplyDate;
            const byCreatedAt = fmtDate(b.createdAt).localeCompare(fmtDate(a.createdAt));
            if (byCreatedAt !== 0) return byCreatedAt;
            return String(b.id ?? "").localeCompare(String(a.id ?? ""));
          })
        : (allEntries || [])) as any[];

    const header = [
      t("fundShell.col.applyDate"),
      t("fundShell.col.confirmDate"),
      t("fundShell.col.arrivalDate"),
      t("txForm.cashAccount"),
      // 导出明细要能直接当导入模板用：缺这一列，回导时只能靠页面上下文猜是哪个账户。
      investmentAccountLabel,
      // 理财/贵金属的产品/品种代码是内部 id，挂出来只是噪声；基金/货基的 6 位代码才是有意义的。
      ...(hideAssetCode ? [] : [t("viewImport.fundCode")]),
      isWealthAccount ? t("fundShell.export.wealthName") : t("viewImport.fundName"),
      navColumnLabel,
      isMetalAccount ? t("fundShell.col.quantity") : t("viewImport.units"),
      ...(showRemainingUnitsDetailColumn ? [t("fundShell.col.remainingUnits")] : []),
      t("fundShell.col.subtype"),
      detailAmountColumnLabel,
      t("overview.profit"),
      ...(isWealthAccount ? [] : [t("fundShell.col.status")]),
      t("detail.column.remark"),
    ];

    const accountLabelByIdLocal = new Map<string, string>();

    for (const a of accountOptions as any[]) {

      // 明细导出的账户列与模板示例行同一写法（所有人·机构·尾号/名称·类型），复制出来就能回导。
      if (a?.id) accountLabelByIdLocal.set(String(a.id), String(a.exportLabel ?? a.label ?? ""));

    }

    const exportRows: Array<Array<string | number>> = [header];

    for (const e of rows) {

      const nav = e.fundNav != null ? e.fundNav : "";

      const units = displayUnitsOf(e) != null ? displayUnitsOf(e) : "";

      // 理财走 wealthRemainingUnits（按产品回放），基金/货基走 fundRemainingUnits（按份额回放）。
      const remainingUnitsRaw = e.wealthRemainingUnits ?? e.fundRemainingUnits;

      const amt = e.amount != null ? detailAmountOf(e) : "";

      const profit = e.realizedProfit != null ? e.realizedProfit : "";

      const subtype = fl(t, e.fundSubtype, e.source, e.fundProductType).label;

      // redeem/dividend_cash/regular-invest refund: the cash receiver is toAccountId

      const isR = e.fundSubtype === "redeem" || e.fundSubtype === "dividend_cash" || (e.fundSubtype === "buy_failed" && e.source === "regular_invest_refund");

      const cashAccId = isR ? e.toAccountId : e.accountId;

      // skip when the resolved id is the fund account itself (legacy rows without a cash leg)
      const cashAccLabel = cashAccId && String(cashAccId) !== String(isR ? e.accountId : e.toAccountId)
        ? (accountLabelByIdLocal.get(String(cashAccId)) ?? "")
        : "";

      const cashAccName = cashAccLabel || "-";

      // buy_failed has no actual confirmDate/units — show "-"

      const isBuyFailed = e.fundSubtype === "buy_failed";

      const confirmDate = isBuyFailed ? "-"

        : e.fundSubtype === "dividend_cash" ? fmtDate(e.fundArrivalDate)

        : (displayUnitsOf(e) != null && Number(displayUnitsOf(e)) > 0) ? fmtDate(e.fundConfirmDate) : t("fundShell.status.pending");

      const status = isBuyFailed
        ? (e.source === "regular_invest_refund" ? t("fundShell.status.buyRefund") : t("fundShell.status.buyFailed"))
        : e.fundSubtype === "dividend_cash" ? t("fundShell.status.confirmed")
        : (e.fundSubtype === "buy" && (refundAmountByBuyId.get(String(e.id ?? "")) ?? 0) > 0) ? t("fundShell.status.partial") : (e.fundUnits == null || Number(e.fundUnits) === 0) ? t("fundShell.status.pending") : t("fundShell.status.confirmed");



      exportRows.push([

        fundApplyDateOf(e),

        confirmDate || "",

        e.fundArrivalDate ? fmtDate(e.fundArrivalDate) : "",

        cashAccName,

        fundAccountExportLabel,

        ...(hideAssetCode ? [] : [e.fundCode || ""]),

        displayFundName(e),

        nav === "" ? "" : Number(nav),

        units === "" ? "" : Number(units),

        ...(showRemainingUnitsDetailColumn ? [remainingUnitsRaw != null ? Number(remainingUnitsRaw) : ""] : []),

        subtype,

        amt === "" ? "" : Number(amt),

        profit === "" ? "" : Number(profit),

        ...(isWealthAccount ? [] : [status]),

        String(e.note ?? "").trim(),

      ]);

    }

    return exportRows;

  }

  function fundExportDateBounds(scope: "current" | "all" | "selectedFunds") {
    const rows = buildFundExportRows(scope);
    const dates = rows.slice(1).map((row) => String(row[0] ?? "")).filter(Boolean).sort();
    return { start: dates[0] ?? "", end: dates[dates.length - 1] ?? "" };
  }

  async function exportHoldingsXlsx() {
    const cleared = showCleared;
    const rows = (cleared ? sortedClearedPositions : sortedPositions) as any[];
    if (rows.length === 0) return;
    const header: string[] = cleared
      ? [
          ...(hideAssetCode ? [] : [t("viewImport.fundCode")]),
          assetNameLabel,
          t("fundShell.col.firstBuy"),
          t("fundShell.col.clearedDate"),
          t("fundShell.col.buyAmount"),
          t("fundShell.col.redeemAmount"),
          t("fundShell.col.clearedProfit"),
          t("stats.rate"),
          ...(isWealthAccount ? [t("fundShell.col.actualAnnualized")] : []),
        ]
      : [
          ...(hideAssetCode ? [] : [t("viewImport.fundCode")]),
          assetNameLabel,
          ...(isWealthAccount ? [t("fundShell.col.holdingDate")] : []),
          isMetalAccount ? t("fundShell.col.quantity") : t("viewImport.units"),
          t("fundShell.col.avgCost"),
          navColumnLabel,
          t("overview.holdingCost"),
          t("propertyShell.column.marketValue"),
          ...(isMetalAccount ? [] : [t("fundShell.col.pending")]),
          ...(isMoneyAccount ? [] : [
            t("fundShell.col.floatingPnL"),
            isWealthAccount ? t("fundShell.col.agreedAnnualRate") : t("overview.floatingRate"),
          ]),
          t("stockPanel.colHistoricalProfit"),
        ];
    const body: Array<Array<string | number>> = cleared
      ? rows.map((c: any) => {
          const rate = toNumber(c.returnRate);
          const annualized = isWealthAccount ? clearedDisplayAnnualizedRate(c) : null;
          return [
            ...(hideAssetCode ? [] : [c.fundCode ?? ""]),
            c.name ?? "",
            c.firstBuyDate ?? "",
            c.clearedDate ?? "",
            toNumber(c.totalBuyAmount),
            toNumber(c.totalRedeemAmount),
            toNumber(c.historicalProfit),
            Number.isFinite(rate) ? Number((rate * 100).toFixed(2)) : "",
            ...(isWealthAccount ? [annualized != null ? Number(annualized.toFixed(2)) : ""] : []),
          ];
        })
      : rows.map((p: any) => {
          const metrics = positionDisplayMetrics(p);
          const hideUnits = isWealthAccount && !p.hasUnits;
          return [
            ...(hideAssetCode ? [] : [p.fundCode ?? ""]),
            p.name ?? "",
            ...(isWealthAccount ? [p.holdingDate ?? ""] : []),
            hideUnits ? "" : toNumber(p.units),
            hideUnits ? "" : toNumber(p.avgCost),
            metrics.displayNav != null ? toNumber(metrics.displayNav) : "",
            toNumber(p.cost),
            metrics.displayMV != null ? toNumber(metrics.displayMV) : "",
            ...(isMetalAccount ? [] : [toNumber(p.pendingCost)]),
            ...(isMoneyAccount ? [] : [
              metrics.displayPnL != null ? toNumber(metrics.displayPnL) : "",
              metrics.displayAnnualizedRate != null ? Number(toNumber(metrics.displayAnnualizedRate).toFixed(2)) : "",
            ]),
            toNumber(p.historicalProfit),
          ];
        });
    const label = cleared ? clearedTabLabel : holdingTabLabel;
    const accountLabel = (selectedAccount?.name ?? t("viewImport.fundAccount")).replace(/[\\/:*?"<>|]/g, "_");
    await exportRowsToXlsx([header, ...body], `${label}_${accountLabel}_${todayDateLocalYmd()}.xlsx`, label);
  }



  const sortedPositions = useMemo(() => {

    return [...d.positions].sort((a: any, b: any) => {

      const marketValueDiff = toNumber(b.marketValue) - toNumber(a.marketValue);
      if (marketValueDiff !== 0) return marketValueDiff;
      return String(a.fundCode ?? a.name ?? "").localeCompare(String(b.fundCode ?? b.name ?? ""));

    });

  }, [d.positions]);



  /**
   * 合并相同产品：按 positionAssetKey（贵金属再加单位）聚合清仓记录。
   * 只做展示层合并，不改变底层周期推导；合并行 key 去掉周期段即可稳定复用。
   */
  const mergedClearedPositions = useMemo(() => {
    if (!mergeClearedByProduct) return d.clearedPositions ?? [];
    const groups = new Map<string, any>();
    for (const c of d.clearedPositions ?? []) {
      const key = [positionAssetKey(c), c?.metalUnitId ?? ""].filter(Boolean).join("::") || String(c?.fundCode ?? "");
      if (!key) continue;
      const prev = groups.get(key);
      if (!prev) { groups.set(key, { ...c }); continue; }
      const num = (v: any) => toNumber(v);
      prev.historicalProfit = num(prev.historicalProfit) + num(c.historicalProfit);
      prev.totalInvested = num(prev.totalInvested) + num(c.totalInvested);
      prev.totalBuyAmount = num(prev.totalBuyAmount) + num(c.totalBuyAmount);
      prev.totalRedeemAmount = num(prev.totalRedeemAmount) + num(c.totalRedeemAmount);
      const buy = [prev.firstBuyDate, c.firstBuyDate].filter(Boolean).sort();
      const clear = [prev.clearedDate, c.clearedDate].filter(Boolean).sort();
      prev.firstBuyDate = buy[0] ?? "";
      prev.clearedDate = clear[clear.length - 1] ?? "";
      if (prev.returnRate != null && num(prev.totalInvested) > 0) {
        prev.returnRate = num(prev.historicalProfit) / num(prev.totalInvested);
      }
    }
    return Array.from(groups.values());
  }, [d.clearedPositions, mergeClearedByProduct, positionAssetKey]);

  const sortedClearedPositions = useMemo(() => {

    return [...mergedClearedPositions].sort((a: any, b: any) => {

      const clearedDateDiff = String(b.clearedDate ?? "").localeCompare(String(a.clearedDate ?? ""));
      if (clearedDateDiff !== 0) return clearedDateDiff;
      return String(a.fundCode ?? a.name ?? "").localeCompare(String(b.fundCode ?? b.name ?? ""));

    });

  }, [mergedClearedPositions]);

  const fundSettingsFunds = useMemo<FundProfileNavigationItem[]>(() => {
    const activeFundCodes = new Set(
      (d.positions || [])
        .map((position: any) => String(position?.fundCode ?? "").trim())
        .filter((code: string) => /^\d{6}$/.test(code)),
    );
    const displayedRows = (positionDisplayRows.length > 0 ? positionDisplayRows : sortedPositions)
      .filter((position: any) => activeFundCodes.has(String(position?.fundCode ?? "").trim()));
    const sourceRows = displayedRows.length > 0 ? displayedRows : sortedPositions;
    const map = new Map<string, FundProfileNavigationItem>();
    for (const position of sourceRows as any[]) {
      const code = String(position?.fundCode ?? "").trim();
      if (!/^\d{6}$/.test(code) || map.has(code)) continue;
      const name = String(position?.name ?? position?.fundName ?? "").trim();
      map.set(code, { fundCode: code, fundName: name && name !== code ? name : null });
    }
    if (fundSettingsCode && !map.has(fundSettingsCode)) {
      map.set(fundSettingsCode, { fundCode: fundSettingsCode, fundName: fundSettingsName });
    }
    return Array.from(map.values());
  }, [d.positions, fundSettingsCode, fundSettingsName, positionDisplayRows, sortedPositions]);



  const switchFund = useCallback((code: string) => {
    if (!code) return;

    setFundCode(code);
    // 选中某只持仓 → 明细回到「只看该持仓」，退出全部记录模式
    setShowAllRecords(false);
    goFundPageRef.current(1);

    const q = new URLSearchParams(baseQuery);

    q.set("view", view);
    if (isWealthAccount) {
      q.set("wealthProductId", code);
      q.delete("fundCode");
    } else {
      q.set("fundCode", code);
      q.delete("wealthProductId");
    }

    if (showCleared) q.set("showCleared", "1");

    replaceCurrentRouteUrl(`/?${q.toString()}`);

  }, [baseQuery, isWealthAccount, showCleared, view]);

  // 明细表头「所有记录」按钮：取消选中持仓，回到「本账户全部交易记录」（幂等）。
  const toggleAllRecords = useCallback(() => {
    setShowAllRecords(true);
    setFundCode("");
    setFundChartOpen(false);
    goFundPageRef.current(1);
    setSelectedIds(new Set());

    const q = new URLSearchParams(baseQuery);
    q.set("view", view);
    if (showCleared) q.set("showCleared", "1");
    else q.delete("showCleared");
    q.delete("fundCode");
    q.delete("wealthProductId");
    replaceCurrentRouteUrl(`/?${q.toString()}`);
  }, [baseQuery, showCleared, view]);

  function toggleCleared(on: boolean) {

    setShowCleared(on);
    setFundChartOpen(false);
    // 切 tab（持仓 / 清仓）都回到「全部明细」默认范围
    setShowAllRecords(true);

    const q = new URLSearchParams(baseQuery); q.set("view", view); q.delete("showCashflow");

    if (on) { q.set("showCleared", "1"); q.delete("fundCode"); q.delete("wealthProductId"); }

    else { q.delete("showCleared"); q.delete("fundCode"); q.delete("wealthProductId"); }

    replaceCurrentRouteUrl(`/?${q.toString()}`);

    setFundCode("");

    goFundPageRef.current(1);

  }

  /** 上窗格页签统一入口：持仓 / 清仓。 */
  function switchPositionTab(tabId: string) {
    toggleCleared(tabId === "cleared");
  }

  // Listen for fund data refresh event from modals (stable handler with debounce)
  const refreshBusy = useRef(false);
  const refreshPending = useRef(false);
  const refreshTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const shellDataRequestSeq = useRef(0);
  const fundCodeRef = useRef(fundCode);
  const showClearedRef = useRef(showCleared);
  const accountIdRef = useRef(accountId);
  const isWealthAccountRef = useRef(isWealthAccount);

  useEffect(() => {
    fundCodeRef.current = fundCode;
    showClearedRef.current = showCleared;
    accountIdRef.current = accountId;
    isWealthAccountRef.current = isWealthAccount;
  }, [fundCode, showCleared, accountId, isWealthAccount]);

  const loadFundShellData = useCallback(async (code: string, cleared: boolean) => {
    const seq = ++shellDataRequestSeq.current;
    try {
      const sc = cleared ? "1" : "0";
      const selectedParam = code
        ? isWealthAccount
          ? `&wealthProductId=${encodeURIComponent(code)}`
          : `&fundCode=${encodeURIComponent(code)}`
        : "";
      const entryScope = code && !showAllRecords ? "fund" : "account";
      const res = await fetch(`/api/v1/fund/shell-data?accountId=${encodeURIComponent(accountId)}${selectedParam}&showCleared=${sc}&entryScope=${entryScope}`);
      const json = await res.json();
      if (json.ok && seq === shellDataRequestSeq.current) {
        startTransition(() => {
          setLocalData((prev) => {
            const refreshedEntries = Array.isArray(json.allEntries) ? json.allEntries : [];
            const refreshedIds = new Set(refreshedEntries.map((entry: any) => entry.id));
            const nextAllEntries = json.entryScope === "account"
              ? refreshedEntries
              : code
              ? [
                  ...prev.allEntries.filter((entry: any) => entryAssetKey(entry) !== code && !refreshedIds.has(entry.id)),
                  ...refreshedEntries,
                ]
              : refreshedEntries;

            return {
              positions: json.positions,
              clearedPositions: json.clearedPositions,
              allEntries: nextAllEntries,
              totalMarketValue: json.totalMarketValue,
              totalCost: json.totalCost,
              positionHistoricalProfit: json.positionHistoricalProfit ?? 0,
              clearedHistoricalProfit: json.clearedHistoricalProfit ?? 0,
              totalHistoricalProfit: json.totalHistoricalProfit,
              confirmDaysMap: json.confirmDaysMap,
              feeRateMap: json.feeRateMap,
            };
          });
        });
      }
    } catch (error) {
      console.error("Load fund shell data failed:", error);
    }
  }, [accountId, entryAssetKey, isWealthAccount, showAllRecords]);

  /**
   * 明细行编辑的乐观补丁：保存时先把这一行的新值落到本地，写库在后台完成。
   * 返回回滚函数 —— 服务端拒绝 / 抛错时把整行恢复成打补丁前的快照。
   * 成功后的派生数据（持仓成本、市值、逐笔余额）仍由 finance-changed 重新取。
   */
  const applyOptimisticEntryPatch = useCallback((entryId: string, patch: Record<string, unknown>) => {
    let previous: any = null;
    setLocalData((prev) => {
      let changed = false;
      const allEntries = prev.allEntries.map((entry: any) => {
        if (String(entry?.id ?? "") !== entryId) return entry;
        changed = true;
        previous = entry;
        return { ...entry, ...patch };
      });
      return changed ? { ...prev, allEntries } : prev;
    });
    return () => {
      if (!previous) return;
      const snapshot = previous;
      setLocalData((prev) => ({
        ...prev,
        allEntries: prev.allEntries.map((entry: any) => (String(entry?.id ?? "") === entryId ? snapshot : entry)),
      }));
    };
  }, []);

  const handleEntryNavFilled = useCallback((entry: any, data: { nav: number; confirmDate: string; units: number; arrivalDate?: string }) => {
    const code = entry.fundCode || fundCodeRef.current;

    if (code) {
      setAdjustedNavByCode((prev) => {
        if (!(code in prev)) return prev;
        const next = { ...prev };
        delete next[code];
        return next;
      });
    }

    setLocalData(prev => ({
      ...prev,
      allEntries: prev.allEntries.map((en: any) => en.id === entry.id ? {
        ...en,
        fundNav: data.nav,
        fundConfirmDate: data.confirmDate ? new Date(data.confirmDate) : en.fundConfirmDate,
        fundUnits: data.units,
        fundArrivalDate: data.arrivalDate ? new Date(data.arrivalDate) : en.fundArrivalDate,
      } : en),
    }));

    if (code) void loadFundShellData(code, showClearedRef.current);

    // 净值 / 份额变了，市值必然变：广播一次，让左侧栏账户市值与顶部汇总跟着刷新。
    dispatchFinanceDataChanged({ reason: "fund-nav-refilled" });
  }, [loadFundShellData]);

  /**
   * 打开本页的「手工新增份额」窗口（买入页签，已经带好这只基金的代码 / 份额 / 费率）。
   * 货基历史太久、用户不想逐年重算时，重算提示关掉后就落到这里。useCallback 是为了能安全地
   * 传进行内操作的依赖里，不因为每次渲染换新函数而重算整张表。
   */
  const openPositionEntryModal = useCallback((position: any) => {
    const code = String(position?.fundCode ?? "").trim();
    if (!code) return;
    const nextDefaults = {
      fundCode: code,
      fundName: String(position?.name ?? code),
      fundUnits: position?.units != null ? toNumber(position.units) : null,
      confirmDays: d.confirmDaysMap[code] ?? undefined,
      feeRate: d.feeRateMap[`${code}:buy`] ?? null,
    };
    positionEntryDefaultsRef.current = nextDefaults;
    setPositionEntryDefaults(nextDefaults);
    setPositionEntryOpenSignal((value) => value + 1);
  }, [d.confirmDaysMap, d.feeRateMap]);

  const shellRefreshHandler = useCallback(async () => {
    if (refreshTimer.current) clearTimeout(refreshTimer.current);
    refreshTimer.current = setTimeout(async () => {
      // 刷新还在飞时不能把新事件丢掉：连续删掉几笔时，飞行中的那次快照只反映了
      // 前几笔，丢掉后一笔会让界面停在「删了一半」的状态。记一个 pending，
      // 等本次结束再跑一次。
      if (refreshBusy.current) {
        refreshPending.current = true;
        return;
      }
      refreshBusy.current = true;
      try {
        const fc = fundCodeRef.current;
        const aid = accountIdRef.current;
        if (!aid) return;
        // All-records mode (no fund selected) must also refetch: the shell
        // payload with entryScope=account covers the whole account, so the
        // client refresh works without an RSC re-render.
        const sc = showClearedRef.current ? "1" : "0";
        const seq = ++shellDataRequestSeq.current;
        const selectedParam = fc
          ? isWealthAccountRef.current
            ? `&wealthProductId=${encodeURIComponent(fc)}`
            : `&fundCode=${encodeURIComponent(fc)}`
          : "";
        const res = await fetch(`/api/v1/fund/shell-data?accountId=${encodeURIComponent(aid)}${selectedParam}&showCleared=${sc}&entryScope=account`);
        const json = await res.json();
        if (json.ok && seq === shellDataRequestSeq.current) {
          startTransition(() => {
            setLocalData((prev) => {
              const refreshedEntries = Array.isArray(json.allEntries) ? json.allEntries : [];
              const refreshedIds = new Set(refreshedEntries.map((entry: any) => entry.id));
              const nextAllEntries = json.entryScope === "account"
                ? refreshedEntries
                : fc
                ? [
                    ...prev.allEntries.filter((entry: any) => entryAssetKey(entry) !== fc && !refreshedIds.has(entry.id)),
                    ...refreshedEntries,
                  ]
                : refreshedEntries;

              return {
                positions: json.positions,
                clearedPositions: json.clearedPositions,
                allEntries: nextAllEntries,
                totalMarketValue: json.totalMarketValue,
                totalCost: json.totalCost,
                positionHistoricalProfit: json.positionHistoricalProfit ?? 0,
                clearedHistoricalProfit: json.clearedHistoricalProfit ?? 0,
                totalHistoricalProfit: json.totalHistoricalProfit,
                confirmDaysMap: json.confirmDaysMap,
                feeRateMap: json.feeRateMap,
              };
            });
          });
        }
      } catch (error) {
        console.error("Refresh fund shell data failed:", error);
      } finally {
        refreshBusy.current = false;
        if (refreshPending.current) {
          refreshPending.current = false;
          void shellRefreshHandler();
        }
      }
    }, 80);
  }, [entryAssetKey]);

  useEffect(() => {
    const onFundChanged = (event: Event) => {
      const detail = (event as CustomEvent<FinanceDataChangedDetail>).detail ?? {};
      // 行情 / 净值类事件不改明细行，`financeChangeNeedsRowRefresh` 会判 false；
      // 但它们改的是持仓的净值、市值、浮盈 —— 这些正是本表要显示的列。
      // 手动录入净值后如果跟着明细行一起跳过重取，表格里就还是旧净值，
      // 用户看到的是「保存成功但界面毫无变化」。所以这类事件必须重取。
      const positionValueOnly = NAV_ONLY_REASONS.has(String(detail.reason ?? ""));
      // 对账锁只改 reconciledAt / reconciledBalance，行内锁标记由
      // `useEntryReconcileState` 就地更新。
      // balanceChanged === false 只说明余额字段没变，备注 / 分类仍可能改了，不能整表跳过。
      if (!positionValueOnly && !financeChangeNeedsRowRefresh(detail)) return;
      // 事件点名了账户而本基金账户不在其中时，1.7MB 的 shell-data 重取不会带来变化。
      const currentAccountId = accountIdRef.current;
      if (currentAccountId && !financeChangeAffectsAccount(detail, currentAccountId)) return;
      shellRefreshHandler();
    };
    window.addEventListener(FINANCE_DATA_CHANGED_EVENT, onFundChanged);
    return () => {
      window.removeEventListener(FINANCE_DATA_CHANGED_EVENT, onFundChanged);
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
    };
  }, [shellRefreshHandler]);







  const fundApplyDateOf = useCallback((entry: any) => {
    if (entry?.fundSubtype === "buy_failed" && entry?.source === "regular_invest_refund") {
      const linkedBuyId = String(entry.fundSourceEntryId ?? "").trim()
        || Array.from(refundLinkAllocation.buyIdsByRefundId.get(String(entry?.id ?? "")) ?? [])[0]
        || "";
      if (linkedBuyId) {
        const linkedBuy = (d.allEntries || []).find((item: any) => String(item?.id ?? "") === linkedBuyId);
        const linkedDate = fmtDate(linkedBuy?.date);
        if (linkedDate) return linkedDate;
      }
    }
    return fmtDate(entry?.date);
  }, [d.allEntries, refundLinkAllocation]);

  /**
   * 清仓视图的明细只到清仓日为止：同一只基金清仓后重新建仓的新一轮流水
   * 属于持仓周期，不能混进清仓记录里。多次清仓取最近一次作为上界。
   */
  const clearedCycleEndByAsset = useMemo(() => {
    const map = new Map<string, string>();
    for (const position of d.clearedPositions ?? []) {
      const key = positionAssetKey(position);
      const end = fmtDate(position?.clearedDate);
      if (!key || !end) continue;
      const prev = map.get(key);
      if (!prev || end > prev) map.set(key, end);
    }
    return map;
  }, [d.clearedPositions, positionAssetKey]);

  const filtered = useMemo(() => {
    const source = showAllRecords
      ? d.allEntries ?? []
      : fundCode
        ? d.allEntries.filter((e: any) => entryAssetKey(e) === fundCode)
        : isWealthAccount ? d.allEntries ?? [] : [];
    const inCycle = showCleared
      ? source.filter((e: any) => {
          const end = fundCode
            ? clearedCycleEndByAsset.get(fundCode)
            : clearedCycleEndByAsset.get(entryAssetKey(e));
          return Boolean(end) && fundApplyDateOf(e) <= end!;
        })
      : source;
    return [...inCycle]
      .sort((a: any, b: any) => {
        const byApplyDate = fundApplyDateOf(b).localeCompare(fundApplyDateOf(a));
        if (byApplyDate !== 0) return byApplyDate;
        const byCreatedAt = fmtDate(b.createdAt).localeCompare(fmtDate(a.createdAt));
        if (byCreatedAt !== 0) return byCreatedAt;
        return String(b.id ?? "").localeCompare(String(a.id ?? ""));
      });
  }, [clearedCycleEndByAsset, d.allEntries, entryAssetKey, fundApplyDateOf, fundCode, isWealthAccount, showAllRecords, showCleared]);
  const filteredAssetKeysById = useMemo(() => {
    const keysById = new Map<string, string | string[]>();
    for (const entry of filtered as any[]) {
      const id = String(entry?.id ?? "");
      if (!id) continue;
      const key = entryAssetKey(entry);
      if (!keysById.has(id)) {
        keysById.set(id, key);
        continue;
      }
      const existing = keysById.get(id);
      if (typeof existing === "string" && existing !== key) {
        keysById.set(id, [existing, key]);
      } else if (Array.isArray(existing) && !existing.includes(key)) {
        existing.push(key);
      }
    }
    return keysById;
  }, [entryAssetKey, filtered]);
  // 明细表勾选的行 → 去重后的基金（理财/贵金属按产品），供「导出选中基金」使用。
  const selectedFundCodes = useMemo(() => {
    const codes = new Set<string>();
    for (const id of selectedIds) {
      const keyOrKeys = filteredAssetKeysById.get(id);
      if (typeof keyOrKeys === "string") {
        if (keyOrKeys) codes.add(keyOrKeys);
      } else if (keyOrKeys) {
        for (const key of keyOrKeys) {
          if (key) codes.add(key);
        }
      }
    }
    return codes;
  }, [filteredAssetKeysById, selectedIds]);
  const selectedPosition = useMemo(
    () => (d.positions || []).find((p: any) => positionAssetKey(p) === fundCode) ?? null,
    [d.positions, fundCode, positionAssetKey],
  );
  const selectedAnyPosition = useMemo(
    () => ([...(d.positions || []), ...(d.clearedPositions || [])] as any[]).find((p: any) => positionAssetKey(p) === fundCode) ?? null,
    [d.positions, d.clearedPositions, fundCode, positionAssetKey],
  );
  const selectedFundDisplayName = useMemo(() => {
    if (!fundCode) return "";
    if (isWealthAccount) return String(selectedPosition?.name ?? "").trim();
    const candidates = [
      selectedAnyPosition?.name,
      selectedPosition?.name,
      fundNameByCode.get(fundCode),
      fetchedFundNames[fundCode],
    ];
    for (const candidate of candidates) {
      const name = String(candidate ?? "").trim();
      if (name && !isGenericFundName(name, fundCode)) return name;
    }
    return fundCode;
  }, [fetchedFundNames, fundCode, fundNameByCode, isWealthAccount, selectedAnyPosition?.name, selectedPosition?.name]);
  const selectedFundCodeCls = selectedPosition ? pnl(toNumber(selectedPosition.historicalProfit ?? selectedPosition.floatingPnL ?? 0)) : "text-slate-500";
  const selectedFundChartEntries = useMemo<FundChartEntry[]>(() => {
    if (!fundCode || isMetalAccount || isWealthAccount) return [];
    return filtered.map((entry: any) => ({
      id: String(entry?.id ?? ""),
      date: fundApplyDateOf(entry),
      fundConfirmDate: fmtDate(entry?.fundConfirmDate),
      fundSubtype: String(entry?.fundSubtype ?? ""),
      source: String(entry?.source ?? ""),
      amount: toNumber(entry?.amount),
      units: displayUnitsOfPlain(entry),
      fee: toNumber(entry?.fundFee ?? entry?.fee ?? 0),
    }));
  }, [displayUnitsOfPlain, filtered, fundApplyDateOf, fundCode, isMetalAccount, isWealthAccount]);
  const selectedFundFirstBuyDate = useMemo(() => firstFundBuyDate(selectedFundChartEntries), [selectedFundChartEntries]);
  const selectedFundChartStartDate = useMemo(() => {
    const oneYearAgo = addDaysYmd(localYmd(), -365);
    return selectedFundFirstBuyDate && selectedFundFirstBuyDate < oneYearAgo ? selectedFundFirstBuyDate : oneYearAgo;
  }, [selectedFundFirstBuyDate]);
  const showSelectedFundChart = Boolean(fundChartOpen && fundCode && !isMetalAccount && !isWealthAccount);
  const selectedFundNameForChart = selectedFundDisplayName || fundCode;
  const selectedFundConfirmDays = Number(d.confirmDaysMap?.[fundCode] ?? 0) || 0;

  useEffect(() => {
    if (!showSelectedFundChart) {
      setFundNavHistoryState({ code: "", loading: false, error: "", data: [] });
      return;
    }
    const controller = new AbortController();
    setFundNavHistoryState((prev) => ({
      code: fundCode,
      loading: true,
      error: "",
      data: prev.code === fundCode ? prev.data : [],
    }));
    const params = new URLSearchParams({
      code: fundCode,
      start: selectedFundChartStartDate,
      end: localYmd(),
    });
    fetch(`/api/v1/fund/nav/history?${params.toString()}`, { cache: "no-store", signal: controller.signal })
      .then((res) => res.json())
      .then((json) => {
        if (controller.signal.aborted) return;
        if (!json?.ok || !Array.isArray(json.data)) {
          setFundNavHistoryState({ code: fundCode, loading: false, error: String(json?.error ?? t("fundShell.chart.loadFailed")), data: [] });
          return;
        }
        const data = json.data
          .map((item: any) => ({
            date: String(item?.date ?? "").slice(0, 10),
            nav: toNumber(item?.nav),
            cumNav: item?.cumNav == null ? null : toNumber(item.cumNav),
          }))
          .filter((item: FundNavHistoryPoint) => item.date && Number.isFinite(item.nav) && item.nav > 0)
          .sort((a: FundNavHistoryPoint, b: FundNavHistoryPoint) => a.date.localeCompare(b.date));
        setFundNavHistoryState({ code: fundCode, loading: false, error: "", data });
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        setFundNavHistoryState({ code: fundCode, loading: false, error: error instanceof Error ? error.message : t("fundShell.chart.loadFailed"), data: [] });
      });
    return () => controller.abort();
  }, [fundCode, selectedFundChartStartDate, showSelectedFundChart, t]);

  useEffect(() => {
    const candidates = new Map<string, string>();
    for (const e of filtered as any[]) {
      const code = String(e?.fundCode ?? "").trim();
      if (!code || code.length !== 6 || fetchedFundNames[code]) continue;
      const mapped = fundNameByCode.get(code) ?? "";
      const stored = String(e?.fundName ?? "").trim();
      if (!isGenericFundName(mapped || stored, code)) continue;
      candidates.set(code, code);
    }
    for (const code of Array.from(candidates.keys()).slice(0, 5)) {
      fetch(`/api/v1/fund/name?code=${encodeURIComponent(code)}`)
        .then((res) => res.ok ? res.json() : null)
        .then((json) => {
          const name = String(json?.name ?? "").trim();
          if (!name || isGenericFundName(name, code)) return;
          setFetchedFundNames((prev) => prev[code] ? prev : { ...prev, [code]: name });
        })
        .catch(() => {});
    }
  }, [filtered, fetchedFundNames, fundNameByCode]);



  useEffect(() => {

    const list = showCleared ? sortedClearedPositions : sortedPositions;

    const available = (list || []).map((p: any) => positionAssetKey(p)).filter(Boolean);



    const q = new URLSearchParams(baseQuery);

    q.set("view", view);

    if (showCleared) q.set("showCleared", "1");

    else q.delete("showCleared");



    if (available.length === 0) {

      if (fundCode) setFundCode("");
      if (fundChartOpen) setFundChartOpen(false);

      q.delete("fundCode");
      q.delete("wealthProductId");

      replaceCurrentRouteUrl(`/?${q.toString()}`);

      return;

    }



    if (isWealthAccount) {
      if (fundCode && !available.includes(fundCode)) {
        setFundCode("");
        goFundPageRef.current(1);
        q.delete("wealthProductId");
      } else if (fundCode) {
        q.set("wealthProductId", fundCode);
      }
      q.delete("fundCode");
      replaceCurrentRouteUrl(`/?${q.toString()}`);
      return;
    }

    if (!fundCode) {
      if (fundChartOpen) setFundChartOpen(false);
      q.delete("fundCode");
      q.delete("wealthProductId");
      replaceCurrentRouteUrl(`/?${q.toString()}`);
      return;
    }

    if (!available.includes(fundCode)) {

      setFundCode("");
      setFundChartOpen(false);

      goFundPageRef.current(1);

      q.delete("fundCode");
      q.delete("wealthProductId");

      replaceCurrentRouteUrl(`/?${q.toString()}`);

      return;

    }

    q.set("fundCode", fundCode);
    q.delete("wealthProductId");
    replaceCurrentRouteUrl(`/?${q.toString()}`);

  }, [baseQuery, view, showCleared, fundCode, fundChartOpen, sortedPositions, sortedClearedPositions, isWealthAccount, positionAssetKey]);

  // 打开视图默认展示「全部明细」，不自动选中第一只持仓（选中即收窄为单只基金）。


  const positionDisplayMetrics = useCallback((p: any) => {
    const adj = adjustedNavByCode[p.fundCode];
    const displayNav = adj ? adj.nav : p.nav;
    const displayNavDate = adj ? adj.date : p.navDate;
    const displayMV = adj && p.units > 0 ? p.units * adj.nav : p.marketValue;
    const displayPnL = adj ? displayMV - p.cost : p.floatingPnL;
    const displayPnLRate = p.cost > 0 ? (displayPnL / p.cost) * 100 : 0;
    // 理财视图：只回显购买时填写的年化，不做浮盈外推；基金视图这一列仍是累计浮盈率。
    const agreedAnnualRate =
      isWealthAccount && p.annualRate != null && Number.isFinite(Number(p.annualRate))
        ? Number(p.annualRate)
        : null;
    const displayAnnualizedRate = isWealthAccount ? agreedAnnualRate : displayPnLRate;
    return {
      displayNav,
      displayNavDate,
      displayMV,
      displayPnL,
      displayPnLRate,
      agreedAnnualRate,
      displayAnnualizedRate,
    };
  }, [adjustedNavByCode, isWealthAccount]);

  const renderPositionActions = useCallback((p: any) => {
    const positionKey = positionAssetKey(p);
    const active = positionKey === fundCode;
    return (
      <div
        data-row-double-click-ignore
        className="flex items-center justify-end gap-0.5"
        onClick={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        {!isMetalAccount ? (
          <>
            {!isMoneyAccount ? <AddNavButton accountId={accountId} positions={[p]} defaultFundCode={p.fundCode} trigger="icon" wealthMode={isWealthAccount} /> : null}
            {/* 货基收益靠万份收益逐日结转，改过买入日期后前面那段补不上：行内给一个
                「从购买以来」强制重算入口，只作用于这一只基金。 */}
            {isMoneyAccount && p.fundCode ? (
              <RebuildMoneyIncomeButton
                accountId={accountId}
                fundCode={p.fundCode}
                fundName={p.name}
                onManualAdd={() => openPositionEntryModal(p)}
              />
            ) : null}
            {!isWealthAccount ? <button
              type="button"
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                openFundSettings(p.fundCode || positionKey, p.name);
              }}
              className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-slate-200 bg-white text-slate-500 hover:border-blue-200 hover:bg-blue-50 hover:text-blue-700`}
              title={t("fundSettings.title")}
              aria-label={t("fundSettings.title")}
              >
              <Settings2 />
            </button> : null}
            {!isWealthAccount && !isMoneyAccount ? (
              <button
                type="button"
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  switchFund(positionKey || p.fundCode);
                  setFundChartOpen(true);
                }}
                className={`${ROW_ACTION_BUTTON_BOX_CLASS} ${
                  active && fundChartOpen
                    ? "border-blue-300 bg-blue-50 text-blue-700"
                    : "border-slate-200 bg-white text-slate-500 hover:border-blue-200 hover:bg-blue-50 hover:text-blue-700"
                }`}
                title={t("fundShell.chart.viewTitle")}
                aria-label={t("fundShell.chart.viewTitle")}
              >
                <ChartLine className="h-3 w-3" />
              </button>
            ) : null}
          </>
        ) : (
          <button
            type="button"
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              openMetalExtract({ accountId, metalTypeId: p.fundCode ?? null, metalUnitId: null });
            }}
            className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-slate-200 bg-white text-slate-500 hover:border-amber-200 hover:bg-amber-50 hover:text-amber-700`}
            title={t("metalExtract.title")}
            aria-label={t("metalExtract.title")}
          >
            <Package className="h-3 w-3" />
          </button>
        )}
      </div>
    );
  }, [
    accountId,
    fundChartOpen,
    fundCode,
    isMetalAccount,
    isMoneyAccount,
    isWealthAccount,
    openFundSettings,
    openPositionEntryModal,
    positionAssetKey,
    switchFund,
    t,
  ]);

  const allPositionAdvancedColumns = useMemo<AdvancedDataTableColumn<any>[]>(() => {
    const columns: AdvancedDataTableColumn<any>[] = [
      {
        key: "fund",
        label: assetNameLabel,
        width: colWidth("positions", "fund", 260),
        minWidth: minFundColWidth("positions", "fund"),
        headerClassName: "text-left",
        className: "px-4",
        sortValue: (p) => String(hideAssetCode ? p.name ?? "" : p.fundCode ?? p.name ?? ""),
        render: (p) => {
          const positionKey = positionAssetKey(p);
          const active = positionKey === fundCode;
          const { displayPnL } = positionDisplayMetrics(p);
          return (
            <span
              className={`block truncate font-medium ${active ? "text-blue-700" : "text-slate-700"}`}
              title={hideAssetCode ? p.name : `${p.name} ${p.fundCode}`}
            >
              {p.name}
              {!hideAssetCode && p.fundCode !== p.name ? <span className={`ml-1 ${pnl(displayPnL)}`}>{p.fundCode}</span> : null}
            </span>
          );
        },
      },
      ...(isWealthAccount ? [{
        key: "holdingDate",
        label: t("fundShell.col.holdingDate"),
        width: colWidth("positions", "holdingDate", 96),
        minWidth: minFundColWidth("positions", "holdingDate"),
        headerClassName: "text-left",
        className: "text-left tabular-nums text-slate-600",
        sortValue: (p: any) => String(p.holdingDate ?? ""),
        render: (p: any) => p.holdingDate || "-",
      } satisfies AdvancedDataTableColumn<any>] : []),
      {
        key: "units",
        label: isMetalAccount ? t("fundShell.col.quantity") : t("viewImport.units"),
        width: colWidth("positions", "units", 92),
        minWidth: minFundColWidth("positions", "units"),
        align: "right",
        className: "tabular-nums",
        sortValue: (p) => isWealthAccount && !p.hasUnits ? null : toNumber(p.units),
        render: (p) => isWealthAccount && !p.hasUnits ? <span className="text-slate-300">-</span> : formatFundUnits(p.units),
      },
      {
        key: "avgCost",
        label: t("fundShell.col.avgCost"),
        width: colWidth("positions", "avgCost", 84),
        minWidth: minFundColWidth("positions", "avgCost"),
        align: "right",
        className: "tabular-nums",
        sortValue: (p) => isWealthAccount && !p.hasUnits ? null : toNumber(p.avgCost),
        render: (p) => isWealthAccount && !p.hasUnits ? <span className="text-slate-300">-</span> : toNumber(p.avgCost).toFixed(4),
      },
      {
        key: "nav",
        label: navColumnLabel,
        width: colWidth("positions", "nav", 136),
        minWidth: minFundColWidth("positions", "nav"),
        align: "right",
        className: "overflow-hidden tabular-nums",
        sortValue: (p) => positionDisplayMetrics(p).displayNav,
        render: (p) => {
          const { displayNav, displayNavDate } = positionDisplayMetrics(p);
          return (
            <div className="flex min-w-0 items-center justify-end gap-0.5">
              <span className="min-w-0 truncate">
                {displayNav != null ? toNumber(displayNav).toFixed(4) : "-"}
                {displayNavDate ? <span className="ml-0.5 text-slate-400">({compactNavDate(displayNavDate)})</span> : null}
              </span>
            </div>
          );
        },
      },
      {
        key: "cost",
        label: t("overview.holdingCost"),
        width: colWidth("positions", "cost", 112),
        minWidth: minFundColWidth("positions", "cost"),
        align: "right",
        className: "tabular-nums",
        sortValue: (p) => toNumber(p.cost),
        render: (p) => formatMoney(p.cost),
      },
      {
        key: "marketValue",
        label: t("propertyShell.column.marketValue"),
        width: colWidth("positions", "marketValue", 112),
        minWidth: minFundColWidth("positions", "marketValue"),
        align: "right",
        className: "tabular-nums",
        sortValue: (p) => positionDisplayMetrics(p).displayMV,
        render: (p) => {
          const { displayMV } = positionDisplayMetrics(p);
          return <span className={pnl(displayMV)}>{formatMoney(displayMV)}</span>;
        },
      },
      // 「未确认金额」是基金申购在途的概念；贵金属没有确认流程，这一列永远是空杠。
      ...(isMetalAccount ? [] : [{
        key: "pending",
        label: t("fundShell.col.pending"),
        width: colWidth("positions", "pending", 78),
        minWidth: minFundColWidth("positions", "pending"),
        align: "right",
        className: "text-[11px] tabular-nums",
        sortValue: (p: any) => toNumber(p.pendingCost),
        render: (p: any) => toNumber(p.pendingCost) > 0 ? <span className="font-medium text-amber-600">{formatMoney(p.pendingCost)}</span> : <span className="text-slate-300">-</span>,
      } satisfies AdvancedDataTableColumn<any>]),
      // 货币基金净值恒为 1，收益每天按万份收益结转为份额（已实现），不存在「净值涨跌」意义上的
      // 浮盈，也没有浮盈率可言。这里算出来的 `市值 − 成本` 其实就是累计结转收益，挂成「浮盈」
      // 会和已落账的收益重复表述，所以货基账户不提供这两列（含汇总行与移动端卡片）。
      ...(isMoneyAccount ? [] : [
        {
          key: "floatingPnL",
          label: t("fundShell.col.floatingPnL"),
          width: colWidth("positions", "floatingPnL", 104),
          minWidth: minFundColWidth("positions", "floatingPnL"),
          align: "right",
          className: "tabular-nums",
          sortValue: (p: any) => positionDisplayMetrics(p).displayPnL,
          render: (p: any) => {
            const { displayPnL } = positionDisplayMetrics(p);
            return <span className={pnl(displayPnL)}>{formatMoney(displayPnL)}</span>;
          },
        } satisfies AdvancedDataTableColumn<any>,
        {
          key: "floatingRate",
          label: isWealthAccount ? t("fundShell.col.agreedAnnualRate") : t("overview.floatingRate"),
          width: colWidth("positions", "floatingRate", 84),
          minWidth: minFundColWidth("positions", "floatingRate"),
          align: "right",
          className: "tabular-nums",
          sortValue: (p: any) => positionDisplayMetrics(p).displayAnnualizedRate ?? -Infinity,
          render: (p: any) => {
            const { displayAnnualizedRate } = positionDisplayMetrics(p);
            if (displayAnnualizedRate == null) return <span className="text-slate-300">-</span>;
            if (!isWealthAccount) {
              return <span className={pnl(displayAnnualizedRate)}>{displayAnnualizedRate.toFixed(2)}%</span>;
            }
            // 约定年化不是盈亏，保持中性色，只回显购买时填的值。
            return (
              <span className="text-slate-700" title={t("fundShell.annualRate.agreedHint")}>
                {displayAnnualizedRate.toFixed(2)}%
              </span>
            );
          },
        } satisfies AdvancedDataTableColumn<any>,
      ]),
      {
        key: "historical",
        label: t("stockPanel.colHistoricalProfit"),
        width: colWidth("positions", "historical", 108),
        minWidth: minFundColWidth("positions", "historical"),
        align: "right",
        className: "tabular-nums",
        sortValue: (p) => toNumber(p.historicalProfit),
        render: (p) => <span className={pnl(toNumber(p.historicalProfit))}>{formatMoney(p.historicalProfit)}</span>,
      },
      {
        key: "actions",
        label: "",
        width: colWidth("positions", "actions", 112),
        minWidth: minFundColWidth("positions", "actions"),
        align: "right",
        render: renderPositionActions,
      },
    ];
    return columns;
  }, [
    assetNameLabel,
    colWidth,
    formatFundUnits,
    fundCode,
    hideAssetCode,
    isMetalAccount,
    isMoneyAccount,
    isWealthAccount,
    navColumnLabel,
    pnl,
    positionAssetKey,
    positionDisplayMetrics,
    renderPositionActions,
    t,
  ]);

  const positionColumnOptions = useMemo(
    () => allPositionAdvancedColumns.filter((column) => !FIXED_POSITION_COLUMNS.has(column.key as PositionColumnKey)),
    [allPositionAdvancedColumns],
  );

  const positionAdvancedColumns = useMemo(
    () => allPositionAdvancedColumns.filter((column) => !hiddenPositionColumns.has(column.key as PositionColumnKey)),
    [allPositionAdvancedColumns, hiddenPositionColumns],
  );

  function togglePositionColumnVisibility(key: string) {
    if (FIXED_POSITION_COLUMNS.has(key as PositionColumnKey)) return;
    setHiddenPositionColumns((prev) => {
      const next = new Set(prev);
      if (next.has(key as PositionColumnKey)) next.delete(key as PositionColumnKey);
      else next.add(key as PositionColumnKey);
      try {
        window.localStorage.setItem(FUND_POSITION_HIDDEN_COLUMNS_KEY, JSON.stringify(Array.from(next)));
      } catch {}
      return next;
    });
  }

  const positionSummaryRow = useMemo(() => {
    if (d.positions.length === 0) return undefined;
    const floatingProfit = d.totalMarketValue - d.totalCost;
    // 理财视图汇总行：只对填了约定年化的持仓按成本加权，没填就显示「-」，不折算、不染色。
    let wealthAnnualizedRate: number | null = null;
    if (isWealthAccount) {
      let weighted = 0;
      let costSum = 0;
      for (const p of d.positions) {
        const cost = toNumber(p.cost);
        const rate = positionDisplayMetrics(p).displayAnnualizedRate;
        if (!(cost > 0) || rate == null) continue;
        weighted += rate * cost;
        costSum += cost;
      }
      if (costSum > 0) wealthAnnualizedRate = weighted / costSum;
    }
    return {
      cells: {
        fund: t("liabilityShell.summaryRow"),
        cost: <span className="tabular-nums text-slate-800">{formatMoney(d.totalCost)}</span>,
        marketValue: <span className={`tabular-nums ${pnl(d.totalMarketValue)}`}>{formatMoney(d.totalMarketValue)}</span>,
        // 货币基金没有浮盈/浮盈率这两列（见 allPositionAdvancedColumns 里的说明），汇总行跟着一起省掉。
        ...(isMoneyAccount ? {} : {
          floatingPnL: <span className={`tabular-nums ${pnl(floatingProfit)}`}>{formatMoney(floatingProfit)}</span>,
          // 理财这一列是「约定年化」，没填就是「-」，绝不拿浮盈率冒充；基金列本来就是浮盈率。
          floatingRate: isWealthAccount ? (
            <span className="tabular-nums text-slate-700">
              {wealthAnnualizedRate != null ? formatPercent(wealthAnnualizedRate / 100) : "-"}
            </span>
          ) : (
            <span className={`tabular-nums ${pnl(floatingProfit)}`}>
              {d.totalCost !== 0 ? formatPercent(floatingProfit / d.totalCost) : "-"}
            </span>
          ),
        }),
        historical: <span className={`tabular-nums ${pnl(d.positionHistoricalProfit)}`}>{formatMoney(d.positionHistoricalProfit)}</span>,
      },
    };
  }, [d.positions, d.totalCost, d.totalMarketValue, d.positionHistoricalProfit, isMoneyAccount, isWealthAccount, positionDisplayMetrics, pnl, t]);

  const clearedAdvancedColumns = useMemo<AdvancedDataTableColumn<any>[]>(() => [
    {
      key: "fund",
      label: t("fundShell.clearedNameHeader", { label: assetNameLabel }),
      width: colWidth("cleared", "fund", 220),
      minWidth: minFundColWidth("cleared", "fund"),
      headerClassName: "text-left",
      className: "px-4",
      filterText: (c) => [c.name, c.fundCode].filter(Boolean).join(" "),
      sortValue: (c) => String(hideAssetCode ? c.name ?? "" : c.fundCode ?? c.name ?? ""),
      render: (c) => {
        const clearedKey = positionAssetKey(c);
        const active = clearedKey === fundCode;
        return (
          <span
            className={`block truncate font-medium ${active ? "text-blue-700" : "text-slate-700"}`}
            title={hideAssetCode ? c.name : `${c.name} ${c.fundCode}`}
          >
            {c.name}
            {!hideAssetCode && c.fundCode ? <span className="ml-1 text-slate-400">{c.fundCode}</span> : null}
          </span>
        );
      },
    },
    {
      key: "firstBuy",
      label: t("fundShell.col.firstBuy"),
      width: colWidth("cleared", "firstBuy", 108),
      minWidth: minFundColWidth("cleared", "firstBuy"),
      headerClassName: "text-left",
      className: "tabular-nums text-slate-600",
      filterText: (c) => String(c.firstBuyDate ?? ""),
      sortValue: (c) => String(c.firstBuyDate ?? ""),
      render: (c) => c.firstBuyDate || "-",
    },
    {
      key: "clearedDate",
      label: t("fundShell.col.clearedDate"),
      width: colWidth("cleared", "clearedDate", 108),
      minWidth: minFundColWidth("cleared", "clearedDate"),
      headerClassName: "text-left",
      className: "tabular-nums text-slate-600",
      filterText: (c) => String(c.clearedDate ?? ""),
      sortValue: (c) => String(c.clearedDate ?? ""),
      render: (c) => c.clearedDate || "-",
    },
    {
      key: "buyAmount",
      label: t("fundShell.col.buyAmount"),
      width: colWidth("cleared", "buyAmount", 112),
      minWidth: minFundColWidth("cleared", "buyAmount"),
      align: "right",
      className: "tabular-nums",
      filterText: (c) => String(c.totalBuyAmount ?? 0),
      sortValue: (c) => toNumber(c.totalBuyAmount),
      render: (c) => formatMoney(c.totalBuyAmount),
    },
    {
      key: "redeemAmount",
      label: t("fundShell.col.redeemAmount"),
      width: colWidth("cleared", "redeemAmount", 112),
      minWidth: minFundColWidth("cleared", "redeemAmount"),
      align: "right",
      className: "tabular-nums",
      filterText: (c) => String(c.totalRedeemAmount ?? 0),
      sortValue: (c) => toNumber(c.totalRedeemAmount),
      render: (c) => formatMoney(c.totalRedeemAmount),
    },
    {
      key: "historical",
      label: t("fundShell.col.clearedProfit"),
      width: colWidth("cleared", "historical", 112),
      minWidth: minFundColWidth("cleared", "historical"),
      align: "right",
      className: "tabular-nums",
      filterText: (c) => String(c.historicalProfit ?? 0),
      sortValue: (c) => toNumber(c.historicalProfit),
      render: (c) => <span className={pnl(toNumber(c.historicalProfit))}>{formatMoney(c.historicalProfit)}</span>,
    },
    {
      key: "returnRate",
      label: t("stats.rate"),
      width: colWidth("cleared", "returnRate", 80),
      minWidth: minFundColWidth("cleared", "returnRate"),
      align: "right",
      className: "tabular-nums",
      filterText: (c) => String(c.returnRate ?? 0),
      sortValue: (c) => toNumber(c.returnRate),
      render: (c) => {
        const value = toNumber(c.returnRate);
        return <span className={pnl(value)}>{Number.isFinite(value) ? `${(value * 100).toFixed(2)}%` : "-"}</span>;
      },
    },
    // 已清仓/已赎回才用实际收益折算年化：起止日期明确、收益已实现，这段「实际年化」才有比较意义。
    ...(isWealthAccount
      ? [{
          key: "annualized",
          label: t("fundShell.col.actualAnnualized"),
          width: colWidth("cleared", "annualized", 84),
          minWidth: minFundColWidth("cleared", "annualized"),
          align: "right" as const,
          className: "tabular-nums",
          filterText: (c: any) => {
            const rate = clearedDisplayAnnualizedRate(c);
            return rate == null ? "" : rate.toFixed(2);
          },
          sortValue: (c: any) => clearedDisplayAnnualizedRate(c) ?? -Infinity,
          render: (c: any) => {
            const rate = clearedDisplayAnnualizedRate(c);
            if (rate == null) return <span className="text-slate-300">-</span>;
            const computed = wealthClearedAnnualizedRate(c.firstBuyDate, c.clearedDate, toNumber(c.returnRate));
            const filled = c.annualRate != null && Number.isFinite(Number(c.annualRate)) ? Number(c.annualRate) : null;
            // 悬停给出口径；手填值与实算不一致时把两个数都摆出来，避免"填过就当准"的误解。
            const title = computed == null
              ? t("fundShell.actualAnnualized.filledFallback", { rate: (filled ?? rate).toFixed(2) })
              : filled != null && Math.abs(filled - computed) >= 0.005
                ? `${t("fundShell.actualAnnualized.hint")} · ${t("fundShell.actualAnnualized.filledDiff", { filled: filled.toFixed(2), actual: computed.toFixed(2) })}`
                : t("fundShell.actualAnnualized.hint");
            return <span className={pnl(rate)} title={title}>{rate.toFixed(2)}%</span>;
          },
        } satisfies AdvancedDataTableColumn<any>]
      : []),
  ], [assetNameLabel, colWidth, fundCode, hideAssetCode, isWealthAccount, pnl, positionAssetKey, t]);

  const clearedSummaryRow = useMemo<AdvancedDataTableSummaryRow | undefined>(() => {
    if (d.clearedPositions.length === 0) return undefined;
    const totalBuyAmt = d.clearedPositions.reduce((sum: number, c: any) => sum + toNumber(c.totalBuyAmount), 0);
    const totalRedeemAmt = d.clearedPositions.reduce((sum: number, c: any) => sum + toNumber(c.totalRedeemAmount), 0);
    const totalReturnRate = totalBuyAmt > 0 ? d.clearedHistoricalProfit / totalBuyAmt : 0;
    let weightedAnnualized: number | null = null;
    if (isWealthAccount) {
      let weighted = 0;
      let buySum = 0;
      for (const c of d.clearedPositions) {
        const buy = toNumber(c.totalBuyAmount);
        const rate = clearedDisplayAnnualizedRate(c);
        if (!(buy > 0) || rate == null) continue;
        weighted += rate * buy;
        buySum += buy;
      }
      if (buySum > 0) weightedAnnualized = weighted / buySum;
    }
    return {
      cells: {
        fund: <span className="text-xs font-semibold text-slate-700">{t("liabilityShell.summaryRow")}</span>,
        buyAmount: <span className="tabular-nums text-xs text-slate-800">{formatMoney(totalBuyAmt)}</span>,
        redeemAmount: <span className="tabular-nums text-xs text-slate-800">{formatMoney(totalRedeemAmt)}</span>,
        historical: <span className={`tabular-nums text-xs ${pnl(d.clearedHistoricalProfit)}`}>{formatMoney(d.clearedHistoricalProfit)}</span>,
        returnRate: <span className={`tabular-nums text-xs ${pnl(totalReturnRate)}`}>{totalBuyAmt > 0 ? formatPercent(totalReturnRate) : "-"}</span>,
        ...(isWealthAccount
          ? {
              annualized: weightedAnnualized != null
                ? <span className={`tabular-nums text-xs ${pnl(weightedAnnualized)}`}>{weightedAnnualized.toFixed(2)}%</span>
                : <span className="text-xs text-slate-300">-</span>,
            }
          : {}),
      },
      rowClassName: "bg-slate-50/95",
      cellClassName: "text-xs",
    };
  }, [d.clearedHistoricalProfit, d.clearedPositions, isWealthAccount, pnl, t]);


  const cashAccountInfoOf = useCallback((e: any) => {

    const isR = e.fundSubtype === "redeem" || e.fundSubtype === "dividend_cash" || (e.fundSubtype === "buy_failed" && e.source === "regular_invest_refund");

    const ca = isR ? e.toAccountId : e.accountId;

    if (!ca || ca === (isR ? e.accountId : e.toAccountId)) return null;

    const o = accountOptions.find((a: any) => a.id === ca);

    const label = String(o?.label ?? "").trim();

    return {
      label,
      groupName: String(o?.groupName ?? "").trim(),
    };

  }, [accountOptions]);

  const statusOf = useCallback((e: any): "confirmed" | "pending" | "buy_failed" | "buy_refund" | "partial" | "money_income" => {
    // 货基收益结转是「当天计提、当天归份额」，没有申购确认这一步；沿用普通买入的
    // 待确认/确认会让人以为收益要等确认（甚至赎回）才作数，负收益日还会被钳成待确认。
    if (e.source === TRANSACTION_SOURCE_MONEY_INCOME) return "money_income";
    if (isFundUnitsReconcileEntry(e)) return "confirmed";
    if (e.fundSubtype === "buy_failed") {
      const amount = Math.abs(detailAmountOf(e));
      if (e.source === "regular_invest_refund") {
        return "buy_refund";
      }
      const refundAmount = Math.min(amount, refundAmountOf(e));
      const confirmedAmount = Math.max(0, amount - refundAmount);
      return refundAmount > 0 && confirmedAmount > 0 ? "partial" : "buy_failed";
    }
    if (e.fundSubtype === "buy") {
      const refundAmount = refundAmountOf(e);
      if (refundAmount > 0) {
        const confirmedAmount = getConfirmedBuyAmount(Math.abs(toNumber(e.amount)), refundAmount);
        const units = displayUnitsOf(e);
        if (confirmedAmount <= 0) return "buy_failed";
        return units != null && units > 0 ? "partial" : "pending";
      }
    }
    if (e.fundSubtype === "dividend_cash") return "confirmed";
    const units = displayUnitsOf(e);
    return units != null && units > 0 ? "confirmed" : "pending";
  }, [detailAmountOf, displayUnitsOf, refundAmountOf]);

  const entryTagsOf = useCallback((e: any): Array<{ tagId?: string; Tag?: { name?: string | null; color?: string | null } | null; name?: string; color?: string | null }> => {
    if (Array.isArray(e?.entryTags)) return e.entryTags;
    if (Array.isArray(e?.tags)) return e.tags;
    return [];
  }, []);

  const filteredByColumns = filtered;



  const filteredByColumnsIdSet = filteredAssetKeysById;

  const batchTargetIds = useMemo(() => Array.from(selectedIds).filter((id) => filteredByColumnsIdSet.has(id)), [selectedIds, filteredByColumnsIdSet]);

  /** 批量公式的取数行：勾选中的明细行（引用名来自明细表的数字列）。 */
  const batchSelectedRows = useMemo(() => {
    const idSet = new Set(batchTargetIds);
    return filteredByColumns.filter((entry: any) => idSet.has(String(entry?.id ?? "")));
  }, [batchTargetIds, filteredByColumns]);

  /**
   * 基金明细行的现金方向（与明细「金额」列的符号无关：申购金额是正数但钱是出去的）：
   * 正 = 进本账户（赎回 / 分红 / 申购退款 / 货基收益），负 = 出（申购 / 定投 / 转换入）。
   */
  const detailCashFlowOf = useCallback((entry: any): number => {
    if (isFundUnitsReconcileEntry(entry)) return 0;
    const amount = Math.abs(toNumber(detailAmountOf(entry)));
    const subtype = String(entry?.fundSubtype ?? "");
    if (subtype === "buy" || subtype === "regular_invest" || subtype === "switch_in") return -amount;
    if (
      subtype === "redeem" ||
      subtype === "switch_out" ||
      subtype === "dividend_cash" ||
      subtype === "dividend" ||
      subtype === "buy_failed" ||
      subtype === "write_off"
    ) {
      return amount;
    }
    // 红利再投、基金转换不过现金账户，不能进合计。
    if (subtype === "dividend_reinvest" || subtype === "switch") return 0;
    if (entry?.source === TRANSACTION_SOURCE_MONEY_INCOME) return amount;
    if (entry?.source === "dividend" || entry?.source === "regular_invest_refund") return amount;
    // 贵金属等按金额符号兜底（正 = 流入）。
    return toNumber(detailAmountOf(entry));
  }, [detailAmountOf]);

  /** 勾选行的流入 / 流出合计（普通交易明细同款读数，按基金口径判方向）。 */
  const selectedDetailFlow = useMemo(() => {
    let inflow = 0;
    let outflow = 0;
    if (selectedIds.size === 0) return { inflow, outflow };
    for (const entry of filteredByColumns) {
      if (!selectedIds.has(String(entry?.id ?? ""))) continue;
      const signed = detailCashFlowOf(entry);
      if (signed > 0) inflow += signed;
      else if (signed < 0) outflow += -signed;
    }
    return { inflow: Math.round(inflow * 100) / 100, outflow: Math.round(outflow * 100) / 100 };
  }, [detailCashFlowOf, filteredByColumns, selectedIds]);


  useEffect(() => {
    setDetailTableRowCount(filteredByColumns.length);
  }, [filteredByColumns.length]);

  /** 总行数：表格回报的数字优先（内部可能过滤了隐藏的已清仓行）。 */
  const effectiveFundRowCount = detailTableRowCount || filteredByColumns.length;

  // 页码 / 每页行数 / 全部只有这一个状态点（与存款、债券、房产、持仓视图同一实现）。
  // 「自适应」是页大小的来源而不是独立开关：手选固定行数后，表格再回报容量也不会
  // 把手选值改掉。
  const fundPager = useDetailPagination({
    scopeKey: `${accountId}|${fundCode}|${showAllRecords}|${showCleared}`,
    rowCount: effectiveFundRowCount,
    // 这张表自己记住行数（按账户 + 视图），刷新 / 编辑保存后不被默认值覆盖。
    persistScope: `${accountId}:${String(view ?? "fund")}:fund-entries`,
  });

  goFundPageRef.current = fundPager.goPage;
  // 移动端不提供翻页：整份列表交给卡片流滚动，否则只能看到第一页。
  const paged = isMobileDevice ? filteredByColumns : fundPager.slice(filteredByColumns);



  useEffect(() => {

    setSelectedIds((prev) => {

      if (prev.size === 0) return prev;

      const next = new Set(prev);

      for (const id of next) {

        if (!filteredByColumnsIdSet.has(id)) next.delete(id);

      }

      return next;

    });

  }, [filteredByColumnsIdSet]);



  const batchFields = useMemo<BatchReplaceFieldConfig<FundBatchField>[]>(() => [

    {
      value: "cashAccountId",
      label: t("txForm.cashAccount"),
      kind: "smartSelect",
      options: cashBatchAccountOptions,
      placeholder: t("fundShell.selectAccount"),
      smartSelectBehavior: BATCH_ACCOUNT_SELECT_BEHAVIOR,
    },

    {
      value: "fundAccountId",
      label: investmentAccountLabel,
      kind: "smartSelect",
      options: fundBatchAccountOptions,
      placeholder: t("fundShell.selectAccount"),
      smartSelectBehavior: BATCH_ACCOUNT_SELECT_BEHAVIOR,
    },

    { value: "amount", label: t("txForm.amount"), kind: "number", placeholder: t("fundShell.batch.amountPlaceholder") },

    { value: "fundFee", label: t("investForm.feeAmount"), kind: "number", placeholder: "0.00", allowEmpty: true },

    { value: "feeRate", label: t("investForm.feeRatePercent"), kind: "number", placeholder: "0" },

    {
      value: "fundConfirmDate",
      label: t("batchImport.fundPreview.confirmDateOffset"),
      kind: "number",
      placeholder: t("batchImport.fundPreview.dateOffsetPlaceholder"),
      allowEmpty: true,
      precision: 0,
    },

    {
      value: "fundArrivalDate",
      label: t("batchImport.fundPreview.arrivalDateOffset"),
      kind: "number",
      placeholder: t("batchImport.fundPreview.dateOffsetPlaceholder"),
      allowEmpty: true,
      precision: 0,
    },

    {
      value: "tagId",
      label: t("detail.column.tags"),
      kind: "smartSelect",
      options: [{ value: "", label: t("basicDetailSelection.clearTag") }, ...(tagOptions ?? [])],
      allowEmpty: true,
      smartSelectBehavior: BATCH_TAG_SELECT_BEHAVIOR,
    },

    {
      value: "appendTagId",
      label: t("basicDetailSelection.appendTag"),
      kind: "smartSelect",
      options: [{ value: "", label: t("txForm.selectPlaceholder") }, ...(tagOptions ?? [])],
      smartSelectBehavior: BATCH_TAG_SELECT_BEHAVIOR,
    },

    {
      value: "remark",
      label: t("detail.column.remark"),
      kind: "text",
      placeholder: t("batchReplace.remarkPlaceholder"),
      hint: t("batchReplace.remarkHint"),
      allowEmpty: true,
    },

  ], [cashBatchAccountOptions, fundBatchAccountOptions, investmentAccountLabel, tagOptions, t]);



  async function applyBatch(field: FundBatchField, value: string) {

    const ids = batchTargetIds;

    if (ids.length === 0) throw new Error(t("stockPanel.error.selectRowsFirst"));



    const updates = ids.map((id) => {

      if (field === "tagId") return { id, tagId: value };

      if (field === "appendTagId") return { id, appendTagId: value };

      if (field === "remark") return { id, remark: value };

      if (field === "fundConfirmDate") return { id, fundConfirmDate: value };

      if (field === "fundArrivalDate") return { id, fundArrivalDate: value };

      if (field === "fundFee") return { id, fundFee: value };

      if (field === "feeRate") return { id, feeRate: value };

      if (field === "cashAccountId") return { id, cashAccountId: value };

      if (field === "fundAccountId") return { id, fundAccountId: value };

      return { id, amount: value };

    });



    const res = await fetch("/api/v1/entries/batch-update", {

      method: "POST",

      headers: { "Content-Type": "application/json" },

      body: JSON.stringify({ updates }),

    });

    const data = await res.json().catch(() => ({ ok: false, error: t("stockPanel.error.batchUpdateFailed") }));

    if (!res.ok || !data.ok) throw new Error(data.error ?? t("stockPanel.error.batchUpdateFailed"));



    setSelectedIds((prev) => {

      const next = new Set(prev);

      ids.forEach((id) => next.delete(id));

      return next;

    });

    dispatchFinanceDataChanged({ reason: "fund-batch-update" });

    const message = [
      t("stockPanel.updatedCount", { count: data.updatedCount ?? 0 }),
      data.skippedFeeUnsupported ? t("fundShell.batch.skippedFeeUnsupported", { count: data.skippedFeeUnsupported }) : "",
    ].filter(Boolean).join(" ");

    // 净值日期换了，净值 / 份额还是旧口径：这里问一次是否按新日期重新取净值并重算份额。
    if (field !== "fundConfirmDate" || !fillNavAction) return message;

    const navEntries = ids
      .map((id) => (d.allEntries ?? []).find((entry: any) => String(entry?.id ?? "") === id))
      .filter((entry: any) => Boolean(entry
        && entry.fundCode
        && !isWealthAccount
        && !isFundUnitsReconcileEntry(entry)
        && (entry.fundProductType ?? "fund") === "fund"
        && (entry.fundSubtype === "buy" || entry.fundSubtype === "redeem" || entry.fundSubtype === "switch_out")));

    if (navEntries.length === 0) return message;

    if (!window.confirm(t("fundShell.batch.refetchNavConfirm", { count: navEntries.length }))) return message;

    let okCount = 0;
    let failedCount = 0;

    for (const entry of navEntries) {
      try {
        const formData = new FormData();
        formData.set("entryId", String(entry.id));
        const result = await fillNavAction(formData);

        if (result?.ok && typeof result.nav === "number" && result.confirmDate) {
          okCount += 1;
          handleEntryNavFilled(entry, { nav: result.nav, confirmDate: result.confirmDate, units: Number(result.units ?? 0), arrivalDate: result.arrivalDate });
        } else {
          failedCount += 1;
        }
      } catch {
        failedCount += 1;
      }
    }

    return [message, failedCount > 0
      ? t("fundShell.batch.refetchNavPartial", { ok: okCount, failed: failedCount })
      : t("fundShell.batch.refetchNavDone", { count: okCount })].join(" ");

  }



  /**
   * 逐行落值（{列名} 公式各行算出的数不同时走它）：与 applyBatch 同一个端点，
   * 服务端的联动重算（feeRate→手续费、份额/持仓重算、余额重折）原样触发。
   */
  async function applyBatchRows(field: FundBatchField, values: Array<{ id: string; value: string }>) {

    if (values.length === 0) throw new Error(t("stockPanel.error.selectRowsFirst"));

    const updates = values.map((item) => {

      if (field === "fundFee") return { id: item.id, fundFee: item.value };

      if (field === "feeRate") return { id: item.id, feeRate: item.value };

      if (field === "amount") return { id: item.id, amount: item.value };

      // 其余字段（账户 / 日期偏移 / 标签 / 备注）不会出现逐行差异，不需要到这里。

      throw new Error(t("stockPanel.error.batchUpdateFailed"));

    });

    const res = await fetch("/api/v1/entries/batch-update", {

      method: "POST",

      headers: { "Content-Type": "application/json" },

      body: JSON.stringify({ updates }),

    });

    const data = await res.json().catch(() => ({ ok: false, error: t("stockPanel.error.batchUpdateFailed") }));

    if (!res.ok || !data.ok) throw new Error(data.error ?? t("stockPanel.error.batchUpdateFailed"));

    setSelectedIds((prev) => {

      const next = new Set(prev);

      values.forEach((item) => next.delete(item.id));

      return next;

    });

    dispatchFinanceDataChanged({ reason: "fund-batch-update" });

    return t("stockPanel.updatedCount", { count: data.updatedCount ?? 0 });

  }

  async function applyBatchDelete() {
    const ids = batchTargetIds;

    if (ids.length === 0 || batchDeleting) return;

    setBatchDeleting(true);

    setBatchDeleteMessage("");

    try {

      const data = await deleteEntriesWithLinkedPrompt({
        entryIds: ids,
        confirmMessage: t("fundShell.deleteConfirm.batch", { count: ids.length, kind: isWealthAccount ? t("fundShell.kind.wealth") : t("txForm.fund") }),
        selectedRecordLabel: isWealthAccount ? t("fundShell.record.wealth") : t("fundShell.record.fund"),
        counterpartRecordLabel: t("fundShell.counterpartRecord"),
        t,
      });

      if (!data.ok) {

        if (data.code === "DELETE_CANCELLED" || data.error === "已取消删除") return;
        setBatchDeleteMessage(data.error ?? t("stockPanel.error.batchDeleteFailed"));

        return;

      }

      setBatchDeleteMessage(data.message ?? t("fundShell.deletedCount", { count: ids.length }));

      setSelectedIds((prev) => {

        const next = new Set(prev);

        ids.forEach((id) => next.delete(id));

        return next;

      });

      const refreshEntryIds = getDeleteRefreshEntryIds(data, ids);
      const batchDeleteAccountIds = getDeleteRefreshAccountIds(data);
      recordRecentAccounts(batchDeleteAccountIds);
      dispatchFinanceDataChanged({ reason: "entry-batch-delete", accountIds: batchDeleteAccountIds, deletedEntryIds: refreshEntryIds, entryIds: refreshEntryIds });

    } catch {

      setBatchDeleteMessage(t("stockPanel.error.batchDeleteFailed"));

    } finally {

      setBatchDeleting(false);

    }

  }

  const deleteDetailEntry = useCallback(async (entry: any) => {
    const id = String(entry?.id ?? "");
    if (!id || singleDeletingIds.has(id)) return;
    setSingleDeletingIds((prev) => new Set(prev).add(id));
    setBatchDeleteMessage("");
    try {
      const data = await deleteEntriesWithLinkedPrompt({
        entryIds: [id],
        confirmMessage: t("fundShell.deleteConfirm.single", { kind: isWealthAccount ? t("fundShell.kind.wealth") : t("txForm.fund") }),
        selectedRecordLabel: isWealthAccount ? t("fundShell.record.wealth") : t("fundShell.record.fund"),
        counterpartRecordLabel: t("fundShell.counterpartRecord"),
        t,
      });
      if (!data.ok) {
        if (data.code === "DELETE_CANCELLED" || data.error === "已取消删除") return;
        setBatchDeleteMessage(data.error ?? t("fundShell.deleteFailed"));
        return;
      }
      const refreshEntryIds = getDeleteRefreshEntryIds(data, [id]);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      const deleteAccountIds = getDeleteRefreshAccountIds(data);
      recordRecentAccounts(deleteAccountIds);
      dispatchFinanceDataChanged({ reason: "entry-delete", accountIds: deleteAccountIds, deletedEntryIds: refreshEntryIds, entryIds: refreshEntryIds });
    } catch {
      setBatchDeleteMessage(t("fundShell.deleteFailed"));
    } finally {
      setSingleDeletingIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  }, [isWealthAccount, singleDeletingIds, t]);

  const linkDetailCashFlow = useCallback(async (entry: any) => {
    const id = String(entry?.id ?? "");
    const businessType =
      entry?.fundProductType === "wealth" || isWealthAccount
        ? "wealth"
        : entry?.fundProductType === "deposit"
          ? "deposit"
          : entry?.fundProductType === "metal"
            ? "metal"
            : "fund";
    const businessTransactionId = String(
      businessType === "fund" ? entry?.fundTransactionId ?? entry?.businessTransactionId ?? "" : entry?.businessTransactionId ?? "",
    ).trim();
    if (!id || linkingIds.has(id)) return;
    if (!businessTransactionId) {
      window.alert(t("fundShell.alert.missingBusinessId", { kind: businessType === "wealth" ? t("fundShell.kind.wealth") : t("txForm.fund") }));
      return;
    }

    setLinkingIds((prev) => new Set(prev).add(id));
    setBatchDeleteMessage("");
    try {
      const res = await fetch("/api/v1/business-transactions/link-cash-flow", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ businessType, businessTransactionId }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error ?? t("fundShell.error.linkFailed"));
      }
      setBatchDeleteMessage(t("fundShell.linkEstablished"));
      dispatchFinanceDataChanged({
        reason: "business-link-cash-flow",
        accountIds: [entry.accountId, entry.toAccountId].filter(Boolean),
        entryIds: [data.data?.cashEntryId, id].filter(Boolean),
      });
    } catch (error) {
      window.alert(error instanceof Error ? error.message : t("fundShell.error.linkFailed"));
    } finally {
      setLinkingIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  }, [isWealthAccount, linkingIds, t]);



  const detailAdvancedColumns = useMemo<AdvancedDataTableColumn<any>[]>(() => {
    const numberFilterText = (value: number | null | undefined) =>
      value == null || !Number.isFinite(value) ? null : String(value);
    const navValueOf = (entry: any) => entry.fundNav != null ? toNumber(entry.fundNav) : null;
    const remainingUnitsValueOf = (entry: any) => {
      const raw = entry.wealthRemainingUnits ?? entry.fundRemainingUnits;
      return raw != null ? toNumber(raw) : null;
    };
    const detailSubtypeLabelOf = (entry: any) => {
      const info = fl(t, entry.fundSubtype, entry.source, entry.fundProductType);
      return isSingleNormalFundScope ? compactFundSubtypeLabel(t, entry, info.label) : info.label;
    };
    const fundLabelOf = (entry: any) => displayFundName(entry);
    const fundSearchTextOf = (entry: any) =>
      [displayFundName(entry), entry.fundCode, entry.wealthProductId].filter(Boolean).join(" ");

    return visibleDetailDataCols.map(([key, fallback]) => {
      const baseWidth = colWidth("details", key, fallback);
      const minWidth = minFundColWidth("details", key);
      const common = { width: baseWidth, minWidth };

      if (key === "date") {
        return {
          key,
          label: t(detailColumnLabelKeys[key]),
          ...common,
          filterKind: "dateRange",
          filterText: (e: any) => fundApplyDateOf(e) || "",
          sortValue: (e: any) => fundApplyDateOf(e) || null,
          render: (e: any) => <span className="tabular-nums text-slate-600">{fundApplyDateOf(e)}</span>,
        } satisfies AdvancedDataTableColumn<any>;
      }

      if (key === "confirmDate") {
        return {
          key,
          label: t(detailColumnLabelKeys[key]),
          ...common,
          filterKind: "dateRange",
          filterText: (e: any) => fmtDate(e.fundConfirmDate) || "",
          sortValue: (e: any) => fmtDate(e.fundConfirmDate) || null,
          render: (e: any) => (
            <span className="tabular-nums text-slate-500">
              {e.fundConfirmDate ? fmtDate(e.fundConfirmDate) : <span className="text-slate-300">-</span>}
            </span>
          ),
        } satisfies AdvancedDataTableColumn<any>;
      }

      if (key === "arrivalDate") {
        return {
          key,
          label: t(detailColumnLabelKeys[key]),
          ...common,
          filterKind: "dateRange",
          filterText: (e: any) => fmtDate(e.fundArrivalDate) || "",
          sortValue: (e: any) => fmtDate(e.fundArrivalDate) || null,
          render: (e: any) => (
            <span className="tabular-nums text-slate-500">
              {e.fundArrivalDate ? fmtDate(e.fundArrivalDate) : <span className="text-slate-300">-</span>}
            </span>
          ),
        } satisfies AdvancedDataTableColumn<any>;
      }

      if (key === "cashAccount") {
        return {
          key,
          label: t(detailColumnLabelKeys[key]),
          ...common,
          filterText: (e: any) => cashAccountInfoOf(e)?.label ?? "",
          filterSearchText: (e: any) => {
            const info = cashAccountInfoOf(e);
            return [info?.label, info?.groupName].filter(Boolean).join(" ");
          },
          sortValue: (e: any) => cashAccountInfoOf(e)?.label ?? null,
          render: (e: any) => {
            const info = cashAccountInfoOf(e);
            if (!info || !info.label) return <span className="text-slate-300">-</span>;
            return (
              <div className="min-w-0">
                <div className="truncate text-slate-600" title={info.label}>{info.label}</div>
              </div>
            );
          },
        } satisfies AdvancedDataTableColumn<any>;
      }

      if (key === "fund") {
        return {
          key,
          label: detailNameLabel,
          ...common,
          filterText: fundLabelOf,
          filterSearchText: fundSearchTextOf,
          filterTitle: fundSearchTextOf,
          sortValue: fundLabelOf,
          render: (e: any) => (
            <div className="truncate text-slate-700" title={hideAssetCode ? displayFundName(e) : `${displayFundName(e)} ${e.fundCode || ""}`}>
              {displayFundName(e)}
              {!hideAssetCode && e.fundCode && displayFundName(e) !== e.fundCode && <span className="ml-1 text-slate-400">{e.fundCode}</span>}
            </div>
          ),
        } satisfies AdvancedDataTableColumn<any>;
      }

      if (key === "nav") {
        return {
          key,
          label: navColumnLabel,
          ...common,
          align: "right",
          filterKind: "numberRange",
          filterText: (e: any) => numberFilterText(navValueOf(e)),
          filterNumber: navValueOf,
          sortValue: navValueOf,
          render: (e: any) => {
            const nav = navValueOf(e);
            return <span className="whitespace-nowrap tabular-nums text-slate-700">{nav != null ? nav.toFixed(4) : <span className="text-slate-300">-</span>}</span>;
          },
        } satisfies AdvancedDataTableColumn<any>;
      }

      if (key === "units") {
        return {
          key,
          label: t(detailColumnLabelKeys[key]),
          ...common,
          align: "right",
          filterKind: "numberRange",
          filterText: (e: any) => numberFilterText(displayUnitsOf(e)),
          filterNumber: displayUnitsOf,
          sortValue: displayUnitsOf,
          render: (e: any) => {
            const units = displayUnitsOf(e);
            return <span className="whitespace-nowrap tabular-nums text-slate-700">{units != null ? formatFundUnits(units) : <span className="text-slate-300">-</span>}</span>;
          },
        } satisfies AdvancedDataTableColumn<any>;
      }

      if (key === "remainingUnits") {
        return {
          key,
          label: t(detailColumnLabelKeys[key]),
          ...common,
          align: "right",
          filterKind: "numberRange",
          filterText: (e: any) => numberFilterText(remainingUnitsValueOf(e)),
          filterNumber: remainingUnitsValueOf,
          sortValue: remainingUnitsValueOf,
          render: (e: any) => (
            <span className="whitespace-nowrap tabular-nums text-slate-600">
              {remainingUnitsValueOf(e) != null ? formatFundUnits(remainingUnitsValueOf(e) ?? 0) : <span className="text-slate-300">-</span>}
            </span>
          ),
        } satisfies AdvancedDataTableColumn<any>;
      }

      if (key === "subtype") {
        return {
          key,
          label: t(detailColumnLabelKeys[key]),
          ...common,
          filterText: detailSubtypeLabelOf,
          sortValue: detailSubtypeLabelOf,
          render: (e: any) => {
            const info = fl(t, e.fundSubtype, e.source, e.fundProductType);
            const detailSubtypeLabel = detailSubtypeLabelOf(e);
            return (
              <span className={`rounded px-1 py-0.5 text-[10px] font-medium ${e.source === "dividend" || e.fundSubtype === "dividend_cash" ? `bg-emerald-50 ${upCls}` : info.cls}`}>
                {detailSubtypeLabel}
              </span>
            );
          },
        } satisfies AdvancedDataTableColumn<any>;
      }

      if (key === "amount") {
        return {
          key,
          label: detailAmountColumnLabel,
          ...common,
          align: "right",
          filterKind: "numberRange",
          filterText: (e: any) => isFundUnitsReconcileEntry(e) ? null : numberFilterText(Math.abs(detailAmountOf(e))),
          filterNumber: (e: any) => isFundUnitsReconcileEntry(e) ? null : Math.abs(detailAmountOf(e)),
          sortValue: (e: any) => isFundUnitsReconcileEntry(e) ? null : Math.abs(detailAmountOf(e)),
          render: (e: any) => {
            if (isFundUnitsReconcileEntry(e)) return <span className="text-slate-300">-</span>;
            const amount = detailAmountOf(e);
            const displayAmount = e.fundSubtype === "buy_failed" && e.source !== "regular_invest_refund"
              ? Math.abs(amount)
              : e.fundSubtype === "buy_failed" && e.source === "regular_invest_refund"
                ? -Math.abs(amount)
                : Math.abs(amount);
            const displayText = formatMoney(displayAmount);
            if (e.source === "dividend" || e.fundSubtype === "dividend_cash") return <span className={`font-medium ${upCls}`}>+{formatMoney(Math.abs(displayAmount))}</span>;
            const entryStatus = statusOf(e);
            const amountClass = entryStatus === "buy_failed"
              ? "text-rose-600"
              : entryStatus === "buy_refund"
                ? "text-emerald-700"
              : displayAmount < 0 ? downCls : "text-slate-700";
            return <span className={`tabular-nums ${amountClass}`}>{displayText}</span>;
          },
        } satisfies AdvancedDataTableColumn<any>;
      }

      if (key === "profit") {
        return {
          key,
          label: t(detailColumnLabelKeys[key]),
          ...common,
          align: "right",
          filterKind: "numberRange",
          filterText: (e: any) => {
            const profit = e.realizedProfit != null ? toNumber(e.realizedProfit) : null;
            return e.fundSubtype === "redeem" || e.fundSubtype === "dividend_cash" ? numberFilterText(profit) : null;
          },
          filterNumber: (e: any) => {
            const profit = e.realizedProfit != null ? toNumber(e.realizedProfit) : null;
            return e.fundSubtype === "redeem" || e.fundSubtype === "dividend_cash" ? profit : null;
          },
          sortValue: (e: any) => {
            const profit = e.realizedProfit != null ? toNumber(e.realizedProfit) : null;
            return e.fundSubtype === "redeem" || e.fundSubtype === "dividend_cash" ? profit : null;
          },
          render: (e: any) => {
            const profit = e.realizedProfit != null ? toNumber(e.realizedProfit) : null;
            return (
              <span className={`tabular-nums ${pnl(profit ?? 0)}`}>
                {profit != null && (e.fundSubtype === "redeem" || e.fundSubtype === "dividend_cash") ? formatMoney(profit) : <span className="text-slate-300">-</span>}
              </span>
            );
          },
        } satisfies AdvancedDataTableColumn<any>;
      }

      if (key === "status") {
        return {
          key,
          label: t(detailColumnLabelKeys[key]),
          ...common,
          filterText: statusOf,
          sortValue: statusOf,
          render: (e: any) => {
            const s = statusOf(e);
            if (s === "pending") return <span className="text-amber-600">{t("fundShell.status.pending")}</span>;
            if (s === "buy_failed") return <span className="text-rose-600">{t("fundShell.status.buyFailed")}</span>;
            if (s === "buy_refund") return <span className="text-emerald-700">{t("fundShell.status.buyRefund")}</span>;
            if (s === "partial") return <span className="text-amber-600">{t("fundShell.status.partial")}</span>;
            if (s === "money_income") return <span className="text-slate-600">{t("fundShell.status.moneyIncome")}</span>;
            return <span className="text-emerald-700">{t("fundShell.status.confirmed")}</span>;
          },
        } satisfies AdvancedDataTableColumn<any>;
      }

      if (key === "tags") {
        return {
          key,
          label: t(detailColumnLabelKeys[key]),
          ...common,
          filterText: (e: any) => entryTagsOf(e).map((et: any) => et.Tag?.name ?? et.name ?? "").join(" "),
          render: (e: any) => {
            const tags = entryTagsOf(e);
            if (tags.length === 0) return <span className="text-slate-300">-</span>;
            return (
              <span className="inline-flex flex-wrap gap-0.5">
                {tags.map((et: any, idx: number) => {
                  const c = et.Tag?.color || et.color || "#3B82F6";
                  const name = et.Tag?.name || et.name || "";
                  return (
                    <span
                      key={et.tagId ?? `${idx}-${name}`}
                      className="rounded-full border px-1 py-0.5 text-[10px] leading-none"
                      style={{ backgroundColor: c + "18", color: c, borderColor: c + "60" }}
                    >
                      {name}
                    </span>
                  );
                })}
              </span>
            );
          },
        } satisfies AdvancedDataTableColumn<any>;
      }

      if (key === "note") {
        return {
          key,
          label: t(detailColumnLabelKeys[key]),
          ...common,
          filterText: (e: any) => String(e.note ?? "").trim(),
          sortValue: (e: any) => String(e.note ?? "").trim() || null,
          truncate: true,
          cellTitle: (e: any) => String(e.note ?? "").trim(),
          render: (e: any) => {
            const note = String(e.note ?? "").trim();
            return note ? <span className="text-slate-600">{note}</span> : <span className="text-slate-300">-</span>;
          },
        } satisfies AdvancedDataTableColumn<any>;
      }

      return {
        key,
        label: detailColumnLabelKeys[key] ? t(detailColumnLabelKeys[key]) : key,
        ...common,
        render: () => null,
      } satisfies AdvancedDataTableColumn<any>;
    });
  }, [
    colWidth,
    cashAccountInfoOf,
    detailAmountColumnLabel,
    detailColumnLabelKeys,
    detailAmountOf,
    detailNameLabel,
    displayFundName,
    displayUnitsOf,
    entryTagsOf,
    formatFundUnits,
    fundApplyDateOf,
    hideAssetCode,
    isSingleNormalFundScope,
    isWealthAccount,
    navColumnLabel,
    pnl,
    statusOf,
    upCls,
    downCls,
    visibleDetailDataCols,
    t,
  ]);

  const detailRowActions = useCallback((e: any) => {
    const businessLinkInfo = entryBusinessLinkInfo(e);
    const isLinked = businessLinkInfo.active;
    const linkTitle = isLinked
      ? (businessLinkInfo.labels.length > 0
          ? t("detailView.linkedLabel", { labels: businessLinkInfo.labels.join("、") })
          : t("fundShell.linkedCashFlow"))
      : linkingIds.has(String(e.id ?? ""))
        ? t("fundShell.linking")
        : t("detailView.notLinked");
    const isRegularInvestRefund = e.fundSubtype === "buy_failed" && e.source === "regular_invest_refund";
    const linkedBuyForRefund = isRegularInvestRefund
      ? (() => {
          const target: RefundLinkableEntry = {
            id: String(e.id ?? ""),
            date: fmtDate(e.date),
            createdAt: e.createdAt,
            fundConfirmDate: fmtDate(e.fundConfirmDate),
            fundArrivalDate: fmtDate(e.fundArrivalDate),
            accountId: e.accountId ?? null,
            toAccountId: e.toAccountId ?? null,
            fundCode: entryAssetKey(e),
            fundSubtype: e.fundSubtype ?? null,
            fundUnits: displayUnitsOfPlain(e),
            source: e.source ?? null,
            fundSourceEntryId: e.fundSourceEntryId ?? null,
            amount: toNumber(e.amount),
          };
          const linked = findLinkedEntries(target, linkedCandidateEntries);
          const linkedBuyId = linked.linkedBuys[0]?.id;
          return linkedBuyId ? d.allEntries.find((item: any) => String(item.id ?? "") === linkedBuyId) ?? null : null;
        })()
      : null;
    const editableInvestmentEntry = linkedBuyForRefund ?? e;
    const isUnitsReconcile = isFundUnitsReconcileEntry(e);
    // 货基收益结转只增份额、没有资金账户与现金流水，链图标点了必然失败，直接不显示。
    const isMoneyIncomeEntry = e.source === TRANSACTION_SOURCE_MONEY_INCOME;
    // 该行背后的现金流水已「对账」锁定：行内显示锁标记，点它就地解锁（与资金明细页同一入口）。
    const locked = isReconciled(String(e.id ?? ""));

    return (
      <div className="flex shrink-0 items-center justify-end gap-1">
        <BasicDetailReconcileLockButton entryId={String(e.id ?? "")} reconciled={locked} />
        {!isUnitsReconcile && !isWealthAccount && !isMetalAccount && e.fundCode && e.fundSubtype === "buy" && statusOf(e) !== "buy_failed" && (e.fundUnits == null || Number(e.fundUnits) === 0) ? <FillNavButton entryId={e.id} fundCode={e.fundCode} action={fillNavAction} onFilled={(data) => handleEntryNavFilled(e, data)} /> : null}
        {!isUnitsReconcile ? (
          e.fundProductType === "wealth" || e.fundProductType === "bond" ? (
            <WealthFormModal
            mode="edit"
            family={accountProductType === "advisor" ? "advisor" : "wealth"}
            accountId={selectedAccount?.id ?? ""}
            entry={{
              id: e.id,
              transactionId: e.id,
              cashEntryId: e.cashEntryId ?? null,
              businessTransactionId: e.businessTransactionId ?? null,
              date: fmtDate(e.date),
              amount: toNumber(e.amount),
              note: e.note ?? null,
              fundName: displayFundName(e) === "-" ? null : displayFundName(e),
              fundProductType: e.fundProductType ?? null,
              fundSubtype: e.fundSubtype ?? null,
              wealthProductId: e.wealthProductId ?? null,
              fundUnits: displayUnitsOf(e) ?? (e.fundUnits != null ? toNumber(e.fundUnits) : null),
              fundNav: e.fundNav != null ? toNumber(e.fundNav) : null,
              fundArrivalDate: fmtDate(e.fundArrivalDate) || null,
              fundArrivalAmount: e.fundArrivalAmount != null ? toNumber(e.fundArrivalAmount) : null,
              depositInterest: e.depositInterest != null ? toNumber(e.depositInterest) : null,
              accountId: e.accountId ?? null,
              toAccountId: e.toAccountId ?? null,
              toAccountName: e.toAccountName ?? null,
            }}
            openSignal={detailEditSignal && detailEditSignal.id === e.id ? detailEditSignal.value : undefined}
            cashAccounts={cashAccounts}
            investmentAccounts={investmentAccounts}
            cashAccountSSOptions={cashAccountSSOptions}
            investmentAccountSSOptions={investmentAccountSSOptions}
            wealthHoldingOptions={props.wealthHoldingOptions ?? []}
            nestedFieldData={nestedFieldData}
            createAction={createAction}
            editAction={editAction}
          />
          ) : e.fundProductType === "deposit" ? (
            <DepositFormModal
            mode="edit"
            accountId={selectedAccount?.id ?? ""}
            entry={{
              id: e.id,
              transactionId: e.id,
              date: fmtDate(e.date),
              amount: toNumber(e.amount),
              note: e.note ?? null,
              fundName: displayFundName(e) === "-" ? null : displayFundName(e),
              depositProductId: e.depositProductId ?? null,
              fundProductType: e.fundProductType ?? null,
              fundSubtype: e.fundSubtype ?? null,
              accountId: e.accountId ?? null,
              toAccountId: e.toAccountId ?? null,
              toAccountName: e.toAccountName ?? null,
            }}
            openSignal={detailEditSignal && detailEditSignal.id === e.id ? detailEditSignal.value : undefined}
            cashAccounts={cashAccounts}
            investmentAccounts={investmentAccounts}
            cashAccountSSOptions={cashAccountSSOptions}
            investmentAccountSSOptions={investmentAccountSSOptions}
            createAction={createAction}
            editAction={editAction}
          />
          ) : (
            <InvestmentFormModal
            mode="edit"
            entry={{
              id: editableInvestmentEntry.id,
              transactionId: editableInvestmentEntry.id,
              date: fmtDate(editableInvestmentEntry.date),
              confirmDate: fmtDate(editableInvestmentEntry.fundConfirmDate) || undefined,
              amount: toNumber(editableInvestmentEntry.amount),
              note: editableInvestmentEntry.note ?? null,
              memo: editableInvestmentEntry.note ?? null,
              fundCode: editableInvestmentEntry.fundCode ?? null,
              fundName: displayFundName(editableInvestmentEntry) === "-" ? (editableInvestmentEntry.fundCode ?? null) : displayFundName(editableInvestmentEntry),
              fundUnits: editableInvestmentEntry.fundUnits != null ? toNumber(editableInvestmentEntry.fundUnits) : null,
              displayFundUnits: displayUnitsOf(editableInvestmentEntry),
              fundNav: editableInvestmentEntry.fundNav != null ? toNumber(editableInvestmentEntry.fundNav) : null,
              fundFee: editableInvestmentEntry.fundFee != null ? toNumber(editableInvestmentEntry.fundFee) : null,
              fundProductType: editableInvestmentEntry.fundProductType ?? null,
              fundSubtype: editableInvestmentEntry.fundSubtype ?? null,
              metalTypeId: editableInvestmentEntry.metalTypeId ?? null,
              metalTypeName: editableInvestmentEntry.metalTypeName ?? null,
              metalUnitId: editableInvestmentEntry.metalUnitId ?? null,
              metalUnitName: editableInvestmentEntry.metalUnitName ?? null,
              metalQuantity: editableInvestmentEntry.metalQuantity != null ? toNumber(editableInvestmentEntry.metalQuantity) : null,
              metalUnitPrice: editableInvestmentEntry.metalUnitPrice != null ? toNumber(editableInvestmentEntry.metalUnitPrice) : null,
              metalFee: editableInvestmentEntry.metalFee != null ? toNumber(editableInvestmentEntry.metalFee) : null,
              source: editableInvestmentEntry.source ?? null,
              accountId: editableInvestmentEntry.accountId ?? null,
              toAccountId: editableInvestmentEntry.toAccountId ?? null,
              toAccountName: editableInvestmentEntry.toAccountName ?? null,
              fundArrivalDate: fmtDate(editableInvestmentEntry.fundArrivalDate) || null,
              fundArrivalAmount: editableInvestmentEntry.fundArrivalAmount != null ? toNumber(editableInvestmentEntry.fundArrivalAmount) : null,
              refundAmount: editableInvestmentEntry.refundAmount != null ? toNumber(editableInvestmentEntry.refundAmount) : null,
              realizedProfit: editableInvestmentEntry.realizedProfit != null ? toNumber(editableInvestmentEntry.realizedProfit) : null,
              tagIds: entryTagsOf(editableInvestmentEntry)
                .map((et: any) => et.tagId ?? et.id ?? "")
                .filter(Boolean),
              tags: entryTagsOf(editableInvestmentEntry)
                .map((et: any) => ({
                  id: et.tagId ?? et.id ?? "",
                  name: et.Tag?.name ?? et.name ?? "",
                  color: et.Tag?.color ?? et.color ?? null,
                }))
                .filter((tag) => !!tag.id),
            }}
            openSignal={detailEditSignal && detailEditSignal.id === e.id ? detailEditSignal.value : undefined}
            accountId={selectedAccount?.id ?? ""}
            accountProductType={selectedAccount?.investProductType ?? null}
            defaults={{
              confirmDays: d.confirmDaysMap[editableInvestmentEntry.fundCode ?? ""] ?? undefined,
              feeRate: d.feeRateMap[`${editableInvestmentEntry.fundCode ?? ""}:${editableInvestmentEntry.fundSubtype === "redeem" ? "redeem" : "buy"}`] ?? null,
            }}
            cashAccounts={cashAccounts}
            investmentAccounts={investmentAccounts}
            cashAccountSSOptions={cashAccountSSOptions}
            investmentAccountSSOptions={investmentAccountSSOptions}
            metalTypes={metalTypes}
            metalUnits={metalUnits}
            nestedFieldData={nestedFieldData}
            holdings={d.positions.map((p: any) => ({ fundCode: p.fundCode, name: p.name, units: p.units }))}
            allEntries={linkedCandidateEntries}
            createAction={createAction}
            editAction={editAction}
            onOptimisticEntryPatch={applyOptimisticEntryPatch}
            fundUnitsDecimals={fundUnitsDecimals}
            hideTrigger
          />
          )
        ) : null}
        {!isUnitsReconcile ? (
          <>
            {!isMoneyIncomeEntry ? (
            <button
              type="button"
              onClick={(ev) => {
                ev.stopPropagation();
                if (!isLinked) void linkDetailCashFlow(e);
              }}
              disabled={isLinked || linkingIds.has(String(e.id ?? ""))}
              className={[
                ROW_ACTION_BUTTON_BOX_CLASS,
                "bg-white disabled:cursor-default",
                isLinked
                  ? "border-slate-200 text-slate-500"
                  : "border-amber-200 text-amber-700 hover:bg-amber-50 disabled:opacity-60",
              ].join(" ")}
              title={linkTitle}
              aria-label={isLinked ? t("fundShell.linkedCashFlow") : t("detailView.notLinked")}
            >
              <LinkStatusIcon active={isLinked} title={linkTitle} />
            </button>
            ) : null}
            <button
              type="button"
              onClick={(ev) => {
                ev.stopPropagation();
                openDetailEdit(e.id);
              }}
              className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-slate-200 bg-white text-slate-600 hover:bg-slate-50`}
              title={t("common.edit")}
              aria-label={t("common.edit")}
            >
              <Pencil />
            </button>
          </>
        ) : null}
        <button
          type="button"
          onClick={() => { void deleteDetailEntry(e); }}
          disabled={singleDeletingIds.has(String(e.id ?? "")) || locked}
          className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-red-200 bg-white text-red-600 hover:bg-red-50 disabled:opacity-50`}
          title={locked ? t("reconcile.lockedError") : singleDeletingIds.has(String(e.id ?? "")) ? t("stockPanel.deleting") : t("common.delete")}
          aria-label={locked ? t("reconcile.lockedError") : singleDeletingIds.has(String(e.id ?? "")) ? t("stockPanel.deleting") : t("common.delete")}
        >
          <Trash2 />
        </button>
      </div>
    );
  }, [
    applyOptimisticEntryPatch,
    cashAccountSSOptions,
    cashAccounts,
    createAction,
    d.allEntries,
    d.confirmDaysMap,
    d.feeRateMap,
    d.positions,
    deleteDetailEntry,
    detailEditSignal,
    displayFundName,
    displayUnitsOf,
    displayUnitsOfPlain,
    editAction,
    entryAssetKey,
    entryBusinessLinkInfo,
    fillNavAction,
    fundUnitsDecimals,
    handleEntryNavFilled,
    isReconciled,
    isWealthAccount,
    investmentAccountSSOptions,
    investmentAccounts,
    linkedCandidateEntries,
    linkingIds,
    metalTypes,
    metalUnits,
    nestedFieldData,
    openDetailEdit,
    props.wealthHoldingOptions,
    selectedAccount?.id,
    selectedAccount?.investProductType,
    singleDeletingIds,
    linkDetailCashFlow,
    statusOf,
    t,
  ]);
  const showDetailPane = Boolean(fundCode || isWealthAccount || (showAllRecords && (d.allEntries?.length ?? 0) > 0));

  return (

    <div className="flex-1 min-h-0 flex flex-col bg-transparent p-4 md:p-5">

      <ResizableVerticalSplit
        storageKey={`mmh:fund-shell:${accountId}:split-height`}
        hasLowerPane={showDetailPane}
        defaultUpperHeight={360}
        separatorLabel={t("fundShell.resizeLabel", { kind: isWealthAccount ? t("fundShell.kind.wealth") : t("txForm.fund") })}
        separatorTitle={t("fundShell.resizeTitle", { kind: isWealthAccount ? t("fundShell.kind.wealth") : t("txForm.fund") })}
        stackOnMobile
        stackLowerFirstOnMobile={false}
      >

      {/* FT 卡片：页签条是**流内**元素（`FOLDER_TAB_STRIP`，高 = 页签内容，底边 = 卡片上缘、
          不随窗格伸缩），页签组靠左、等宽，内容板 z-20 压在页签之上。
          容器**不给 `pt-10`**：流内页签条自己顶出卡片位置，任何字号 / 缩放下都对得上
          （见 FolderTabs 文件头第 1、2 条）。 */}
      <div className="relative flex h-full min-h-0 flex-col">

        <div className={FOLDER_TAB_STRIP}>

          {/* 页签等宽靠左：宽度不写死，由每个页签内的「隐形量尺」（见下方注释）决定——
              所有页签的 max-content 宽都等于**最长标签**在活动页签字号下的宽度，因此等宽；
              页签组不设 `w-full`（自带 max-content 宽度），靠左且右侧留出工具栏的位置。 */}
          <div className="flex h-full max-w-[calc(100%-9rem)] items-start gap-1.5">

            {positionTabItems.map((tab, index) => {
              const active = tab.id === activePositionTabId;
              return (
              <button
                key={tab.id}
                type="button"
                onClick={() => switchPositionTab(tab.id)}
                className={folderTabClass(
                  active,
                  index === positionTabItems.length - 1,
                  "stretch",
                  index === 0,
                  folderTabNeighbors(positionTabItems.map((item) => item.id), tab.id, activePositionTabId),
                )}
              >
                {/* 活动页签不能 overflow-hidden（下缘凹角画在按钮盒外），裁切交给内层 span。 */}
                <span className="relative block overflow-hidden whitespace-nowrap">
                  {/* 隐形量尺：各页签都按「最长标签」定宽 → 等宽且只占最长标签的宽度（组件见 FolderTabs）。 */}
                  <FolderTabRuler labels={positionTabItems.map((item) => item.label)} />
                  {tab.label}
                </span>
              </button>
              );
            })}

          </div>

        </div>

        {/* 工具栏（刷新净值 / 导入导出 / 产品库 / 列设置）移出卡片，`absolute` 贴在容器顶部、
            与活动页签同顶同高 —— 直接引用 `--ft-tab-top` / `--ft-tab-height` 令牌，
            **不写 7 / 34**：改页签几何时这里自动跟上（见 FolderTabs 文件头第 2、13 条）。 */}
        <div className="absolute right-0 top-[var(--ft-tab-top)] z-30 flex h-[var(--ft-tab-height)] items-center gap-2 pr-1">

          <div className="flex items-center gap-2">
            <InvestmentFormModal
              mode="create"
              accountId={accountId}
              accountProductType={selectedAccount?.investProductType ?? null}
              defaults={positionEntryDefaults ?? undefined}
              cashAccounts={cashAccounts}
              investmentAccounts={investmentAccounts}
              cashAccountSSOptions={cashAccountSSOptions}
              investmentAccountSSOptions={investmentAccountSSOptions}
              metalTypes={metalTypes}
              metalUnits={metalUnits}
              nestedFieldData={nestedFieldData}
              holdings={d.positions.map((p: any) => ({ fundCode: p.fundCode, name: p.name, units: p.units }))}
              allEntries={d.allEntries.map((e: any) => ({ id: e.id, date: fmtDate(e.date), createdAt: e.createdAt, fundConfirmDate: fmtDate(e.fundConfirmDate), fundArrivalDate: fmtDate(e.fundArrivalDate), fundSourceEntryId: e.fundSourceEntryId ?? null, fundCode: entryAssetKey(e), fundName: e.fundName ?? e.productName ?? null, fundSubtype: e.fundSubtype, fundUnits: displayUnitsOf(e), source: e.source ?? null, accountId: e.accountId ?? null, toAccountId: e.toAccountId ?? null, amount: toNumber(e.amount) }))}
              createAction={createAction}
              propertyAccounts={propertyAccounts}
              extractAction={extractAction}
              openSignal={positionEntryOpenSignal}
              hideTrigger
              listenCreateEvents={false}
              fundUnitsDecimals={fundUnitsDecimals}
            />

          </div>

          <div className="flex items-center gap-2 text-xs text-slate-500 min-h-[24px]">

            {/* 货基没有「取净值」这回事：接口给的是每万份收益，重算入口在每只持仓行上。 */}
            {!showCleared && !isWealthAccount && !isMoneyAccount && d.positions.length > 0 ? (
              isMetalAccount
                ? <RefreshMetalPriceButton accountId={accountId} />
                : <RefreshNavButton accountId={accountId} symbols={d.positions.map((p: any) => p.fundCode).filter(Boolean)} />
            ) : null}

            {!showCleared && isMetalAccount && d.positions.length > 0 ? (
              <button
                type="button"
                onClick={() => openMetalExtract({ accountId })}
                className="inline-flex h-6 items-center gap-1 rounded-md border border-slate-200 bg-white px-2 text-xs text-slate-700 hover:bg-slate-50"
                title={t("metalExtract.title")}
              >
                <Package className="h-3.5 w-3.5" />
                {t("metalExtract.entryButton")}
              </button>
            ) : null}

            {!isMetalAccount ? (
              <ViewExcelImportMenuButton
                className={HANDSET_HIDDEN_CLASS}
                kind="fund"
                accountId={accountId}
                fundAccountName={selectedAccount?.name ?? t("viewImport.fundAccount")}
                fundAccountExportLabel={fundAccountExportLabel}
                fundProductType={accountProductType}
                exportItems={[
                  {
                    label: showCleared ? t("fundShell.export.cleared") : t("fundShell.export.holdings"),
                    disabled: (showCleared ? sortedClearedPositions : sortedPositions).length === 0,
                    onClick: () => void exportHoldingsXlsx(),
                  },
                ]}
                excelExport={{
                  label: t("fundShell.export.detail"),
                  rows: [],
                  filename: `${t("fundShell.entriesTitle")}_${(selectedAccount?.name ?? t("viewImport.fundAccount")).replace(/[\\/:*?"<>|]/g, "_")}.xlsx`,
                  sheetName: t("fundShell.entriesTitle"),
                  title: t("fundShell.export.detailTitle", { kind: isWealthAccount ? t("txForm.wealth") : t("txForm.fund") }),
                  description: t("viewImport.exportDescription"),
                  defaultScope: fundCode ? "current" : "all",
                  scopeOptions: [
                    ...(fundCode ? [{
                      key: "current",
                      label: isWealthAccount
                        ? t("fundShell.export.scopeCurrentWealth", {
                          name: String((d.positions as any[]).find((p: any) => String(p.wealthProductId ?? "") === fundCode)?.name ?? fundCode),
                        })
                        : t("fundShell.export.scopeCurrent", { code: fundCode }),
                      loadDefaultDateRange: async () => fundExportDateBounds("current"),
                      loadRows: async () => buildFundExportRows("current"),
                    }] : []),
                    ...(selectedFundCodes.size > 0 ? [{
                      key: "selected",
                      label: isWealthAccount
                        ? t("fundShell.export.scopeSelectedWealth", { count: selectedFundCodes.size })
                        : t("fundShell.export.scopeSelected", { count: selectedFundCodes.size }),
                      loadDefaultDateRange: async () => fundExportDateBounds("selectedFunds"),
                      loadRows: async () => buildFundExportRows("selectedFunds"),
                    }] : []),
                    {
                      key: "all",
                      label: isWealthAccount ? t("fundShell.export.scopeAllWealth") : t("fundShell.export.scopeAll"),
                      loadDefaultDateRange: async () => fundExportDateBounds("all"),
                      loadRows: async () => buildFundExportRows("all"),
                    },
                  ],
                }}
              />
            ) : null}

            {isWealthAccount ? (
              <button
                type="button"
                onClick={() => setProductLibraryOpen(true)}
                className="secondary-button h-6 gap-1 px-2 text-xs"
                title={t("productLibrary.title.wealth")}
              >
                <Library className="h-3.5 w-3.5" />
                {t("productLibrary.entryButton")}
              </button>
            ) : null}

            {showCleared && sortedClearedPositions.length > 1 ? (
              <label className="hidden desktop:flex h-6 cursor-pointer items-center gap-1.5 rounded px-2 text-xs text-slate-600 hover:bg-slate-50" title={t("fundShell.mergeCleared")}>
                <input
                  type="checkbox"
                  checked={mergeClearedByProduct}
                  onChange={(event) => {
                    setMergeClearedByProduct(event.target.checked);
                    setFundCode("");
                    goFundPageRef.current(1);
                  }}
                  className="h-3.5 w-3.5 rounded border-slate-300"
                />
                {t("fundShell.mergeCleared")}
              </label>
            ) : null}

            {!showCleared ? (
              <div className="relative hidden desktop:block order-last" ref={positionColumnMenuRef}>
                <button
                  type="button"
                  onClick={() => setPositionColumnMenuOpen((open) => !open)}
                  className="secondary-button h-7 px-2 text-xs"
                  title={t("table.columnSettings")}
                  aria-label={t("table.columnSettings")}
                >
                  <SlidersHorizontal className="h-3.5 w-3.5" />
                </button>

                {positionColumnMenuOpen ? (
                  <div className="absolute right-0 top-8 z-50 w-44 rounded-lg border border-slate-200 bg-white p-2 shadow-soft">
                    <div className="mb-1 px-1 text-[11px] font-semibold text-slate-500">{t("table.visibleColumns")}</div>
                    <div className="max-h-56 space-y-1 overflow-y-auto">
                      {positionColumnOptions.map((column) => {
                        const checked = !hiddenPositionColumns.has(column.key as PositionColumnKey);
                        return (
                          <label
                            key={column.key}
                            className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-xs text-slate-700 hover:bg-slate-50"
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => togglePositionColumnVisibility(column.key)}
                              className="h-3.5 w-3.5 rounded border-slate-300"
                            />
                            <span className="truncate">{column.label}</span>
                          </label>
                        );
                      })}
                    </div>
                    {/* 列宽由 ADT 内部管理（拖拽落盘在 `${storageKey}:widths`），
                        这里只派发事件让表格自己恢复默认列宽。 */}
                    <div className="mt-2 border-t border-slate-100 pt-1.5">
                      <button
                        type="button"
                        onClick={() => window.dispatchEvent(new CustomEvent(FUND_POSITION_RESET_WIDTHS_EVENT))}
                        title={t("table.resetColumnWidths")}
                        className="w-full rounded px-1.5 py-1 text-left text-xs text-slate-600 hover:bg-slate-50"
                      >
                        {t("table.resetColumnWidths")}
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

          </div>

        </div>

        {/* 内容板（FT 卡片）：外观规则统一在 globals.css 的 `.ft-card-surface`
            （z-20 压在页签之下、圆角/边框/阴影、米色底；卡片顶边 = 流内页签条的底边，
            不靠容器 padding 定位）。
            **卡片 / 页签同色**：活动页签不刷白（不挂 `ft-tab-fillet-white`），保持 `#fbfaf7`，
            与卡片接缝无色差；表头不再跟着卡片走 —— 卡片里有表格时表头是**浅灰带**、与底部汇总行
            同色（2026-10-31 用户：「如果卡片里有表格，表头就应该与汇总行同色」，色值由卡片上的
            `--ft-table-band-bg` 提供，别在这里刷），于是「灰带 + 白表体 + 灰带」把表格框成一条。
            表格内部（表体）用 `ADVANCED_TABLE_BODY_SURFACE_CLASS`（白），靠明度差区分数据区。
            汇总行不再吸在表内，而是卡片底边一条浅灰独立条（`summaryRowPlacement="footer"`）。
            挂 `ft-card-surface-fill`（flex 撑满）：本窗格高度由用户拖拽决定（固定值），卡片必须
            铺满窗格、表格在卡片内滚动；「高度跟内容走」那套（默认 `flex: 0 1 auto`）是给记账
            弹窗用的。不填满时窗格底部会留一片空白，页签也曾顺着空白伸出卡片（见 FolderTabs 文件头第 9 条）。 */}
        <div className="ft-card-surface ft-card-surface-fill">

        <div className="flex shrink-0 items-center justify-end gap-2 px-3 pt-2 empty:hidden">
          <OpeningSetupButton view={view} accountId={accountId} investProductType={selectedAccount?.investProductType ?? null} />
        </div>

        <div className="flex-1 min-h-0 overflow-hidden">
          {isMobileDevice && <div className="block h-full overflow-y-auto overscroll-contain px-3 pb-4 pt-2">
            {!showCleared ? (
              sortedPositions.length === 0 ? (
                <div className="rounded-lg border border-dashed border-slate-300 bg-white px-4 py-10 text-center text-sm text-slate-500">{t("fundShell.empty.positions")}</div>
              ) : (
                <div className="space-y-2.5">
                  {sortedPositions.map((p: any) => {
                    const positionKey = positionAssetKey(p);
                    const active = positionKey === fundCode;
                    const { displayMV, displayPnL, displayAnnualizedRate } = positionDisplayMetrics(p);
                    return (
                      <article
                        key={positionKey || p.fundCode}
                        className={`rounded-lg border bg-white px-3 py-3 shadow-sm ${
                          active ? "border-blue-200 bg-blue-50/70" : "border-slate-200"
                        }`}
                        onClick={() => switchFund(positionKey)}
                        onDoubleClick={() => {
                          if (!isWealthAccount) openPositionEntryModal(p);
                        }}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0 flex-1">
                            <div className={`truncate text-sm font-semibold ${active ? "text-blue-700" : "text-slate-900"}`} title={isWealthAccount ? p.name : `${p.name} ${p.fundCode}`}>
                              {p.name}
                            </div>
                            {!isWealthAccount && p.fundCode !== p.name ? (
                              <div className={`mt-1 text-[11px] tabular-nums ${pnl(displayPnL)}`}>{p.fundCode}</div>
                            ) : null}
                            {isWealthAccount ? <div className="mt-1 text-[11px] text-slate-400">{p.holdingDate || `${t("fundShell.col.holdingDate")} -`}</div> : null}
                          </div>
                          <div className="shrink-0 text-right">
                            <div className={`text-base font-semibold tabular-nums ${pnl(displayMV)}`}>{formatMoney(displayMV)}</div>
                            {/* 货基没有浮盈率（收益是每日结转，不是净值波动），这里连百分比都不显示。 */}
                            {isMoneyAccount ? null : (
                              <div className={`mt-0.5 text-[11px] tabular-nums ${isWealthAccount ? (displayAnnualizedRate != null ? "text-slate-500" : "text-slate-300") : displayAnnualizedRate != null ? pnl(displayAnnualizedRate) : "text-slate-300"}`}>
                                {displayAnnualizedRate == null
                                  ? "-"
                                  : isWealthAccount
                                    ? `${t("fundShell.col.agreedAnnualRate")} ${displayAnnualizedRate.toFixed(2)}%`
                                    : `${displayAnnualizedRate.toFixed(2)}%`}
                              </div>
                            )}
                          </div>
                        </div>

                        <div className={`mt-2 grid gap-x-2 ${isMoneyAccount ? "grid-cols-3" : "grid-cols-4"}`}>
                          <FundMobileDetailItem label={isMetalAccount ? t("fundShell.col.quantity") : t("viewImport.units")} value={isWealthAccount && !p.hasUnits ? "-" : formatFundUnits(p.units)} alignRight />
                          <FundMobileDetailItem label={t("fundShell.col.avgCost")} value={isWealthAccount && !p.hasUnits ? "-" : p.avgCost.toFixed(4)} alignRight />
                          <FundMobileDetailItem label={t("fundShell.col.cost")} value={formatMoney(p.cost)} alignRight />
                          {isMoneyAccount ? null : (
                            <FundMobileDetailItem label={t("overview.profit")} value={formatMoney(displayPnL)} valueClassName={pnl(displayPnL)} alignRight />
                          )}
                        </div>

                      </article>
                    );
                  })}
                </div>
              )
            ) : (
              sortedClearedPositions.length === 0 ? (
                <div className="rounded-lg border border-dashed border-slate-300 bg-white px-4 py-10 text-center text-sm text-slate-500">{noClearedText}</div>
              ) : (
                <>
                  {sortedClearedPositions.length > 1 ? (
                    <label className="mb-2 flex h-9 cursor-pointer items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 text-xs text-slate-600">
                      <input
                        type="checkbox"
                        checked={mergeClearedByProduct}
                        onChange={(event) => {
                          setMergeClearedByProduct(event.target.checked);
                          setFundCode("");
                          goFundPageRef.current(1);
                        }}
                        className="h-4 w-4 rounded border-slate-300"
                      />
                      {t("fundShell.mergeCleared")}
                    </label>
                  ) : null}
                  <div className="space-y-2.5">
                  {sortedClearedPositions.map((c: any) => {
                    const clearedKey = positionAssetKey(c);
                    const active = clearedKey === fundCode;
                    return (
                      <article
                        key={clearedRowKey(c)}
                        className={`rounded-lg border bg-white px-3 py-3 shadow-sm ${
                          active ? "border-blue-200 bg-blue-50/70" : "border-slate-200"
                        }`}
                        onClick={() => switchFund(clearedKey)}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0 flex-1">
                            <div className={`truncate text-sm font-semibold ${active ? "text-blue-700" : "text-slate-900"}`} title={hideAssetCode ? c.name : `${c.name} ${c.fundCode}`}>
                              {c.name}
                            </div>
                            {!hideAssetCode && c.fundCode ? <div className="mt-1 text-[11px] tabular-nums text-slate-400">{c.fundCode}</div> : null}
                          </div>
                          <div className="shrink-0 text-right">
                            <div className={`text-base font-semibold tabular-nums ${pnl(c.historicalProfit)}`}>{formatMoney(c.historicalProfit)}</div>
                            <div className={`mt-0.5 text-[11px] tabular-nums ${pnl(c.returnRate)}`}>{(c.returnRate * 100).toFixed(2)}%</div>
                          </div>
                        </div>
                        <div className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2">
                          <FundMobileDetailItem label={t("fundShell.col.firstBuy")} value={c.firstBuyDate || "-"} />
                          <FundMobileDetailItem label={t("fundShell.col.clearedDate")} value={c.clearedDate || "-"} />
                          <FundMobileDetailItem label={t("fundShell.col.buyAmount")} value={formatMoney(c.totalBuyAmount)} alignRight />
                          <FundMobileDetailItem label={t("fundShell.col.redeemAmount")} value={formatMoney(c.totalRedeemAmount)} alignRight />
                        </div>
                      </article>
                    );
                  })}
                  </div>
                </>
              )
            )}
          </div>}

          {!isMobileDevice && <div className="h-full">

          {!showCleared ? (

            <AdvancedDataTable
              storageKey={`mmh_fund_shell_positions_advanced_v1:${isWealthAccount ? "wealth" : isMetalAccount ? "metal" : "fund"}`}
              columns={positionAdvancedColumns}
              rows={d.positions}
              rowKey={(p, index) => positionAssetKey(p) || p.fundCode || String(index)}
              emptyText={t("fundShell.empty.positions")}
              minTableWidth={minFundTableWidth("positions", visiblePositionCols)}
              rowClassName={(p) => {
                const positionKey = positionAssetKey(p);
                const active = positionKey === fundCode;
                return `cursor-pointer ${active ? "bg-blue-50 hover:bg-blue-50" : "hover:bg-blue-50/40"}`;
              }}
              onRowClick={(p) => switchFund(positionAssetKey(p))}
              onRowDoubleClick={(p) => {
                if (!isWealthAccount) openPositionEntryModal(p);
              }}
              showFilters={false}
              fillHeight
              toolbarMode="none"
              draggableRows={false}
              onDisplayRowsChange={handlePositionDisplayRowsChange}
              summaryRow={positionSummaryRow}
              summaryRowPlacement="footer"
              resetWidthsTriggerId={FUND_POSITION_RESET_WIDTHS_EVENT}
            />


          ) : (

            <AdvancedDataTable
              storageKey={`mmh_fund_shell_cleared_advanced_v1:${isWealthAccount ? "wealth" : isMetalAccount ? "metal" : "fund"}`}
              columns={clearedAdvancedColumns}
              rows={sortedClearedPositions}
              rowKey={(c, index) => clearedRowKey(c) || String(index)}
              emptyText={noClearedText}
              minTableWidth={Math.max(820, minFundTableWidth("cleared", CLEARED_COLS))}
              rowClassName={(c) => {
                const clearedKey = positionAssetKey(c);
                const active = clearedKey === fundCode;
                return `cursor-pointer ${active ? "bg-blue-50 hover:bg-blue-50" : "hover:bg-blue-50/40"}`;
              }}
              onRowClick={(c) => switchFund(positionAssetKey(c))}
              showFilters={false}
              fillHeight
              toolbarMode="none"
              draggableRows={false}
              summaryRow={clearedSummaryRow}
              summaryRowPlacement="footer"
            />

          )}

          </div>}
        </div>

        </div>

      </div>

      {showSelectedFundChart ? (
        <ModalLayer className="fixed inset-0 flex items-center justify-center bg-slate-900/10 p-4" onClick={() => setFundChartOpen(false)}>
          <div
            className="w-[min(720px,calc(100vw-2rem))] overflow-hidden rounded-lg border border-slate-200 bg-white shadow-xl"
            onClick={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3 border-b border-slate-100 bg-white px-3 py-2">
              <div className="min-w-0">
                <div className="truncate text-sm font-semibold text-slate-800">{selectedFundNameForChart || fundCode}</div>
                <div className="text-xs tabular-nums text-slate-400">{fundCode}</div>
              </div>
              <button
                type="button"
                onClick={() => setFundChartOpen(false)}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded border border-slate-200 bg-white text-slate-400 hover:bg-slate-50 hover:text-slate-700"
                title={t("fundShell.chart.collapse")}
                aria-label={t("fundShell.chart.collapse")}
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <FundTrendChart
              fundName={selectedFundNameForChart}
              fundCode={fundCode}
              history={fundNavHistoryState.code === fundCode ? fundNavHistoryState.data : []}
              entries={selectedFundChartEntries}
              confirmDays={selectedFundConfirmDays}
              loading={fundNavHistoryState.code === fundCode && fundNavHistoryState.loading}
              error={fundNavHistoryState.code === fundCode ? fundNavHistoryState.error : ""}
              mode={fundChartMode}
              range={fundChartRange}
              upClassName={upCls}
              downClassName={downCls}
              onModeChange={setFundChartMode}
              onRangeChange={setFundChartRange}
              embedded
            />
          </div>
        </ModalLayer>
      ) : null}

      <FundProfileSettingsModal
        open={fundSettingsCode !== null}
        account={{
          id: accountId,
          name: selectedAccount?.name ?? t("viewImport.fundAccount"),
          institutionName: institutionFullName(selectedAccount?.Institution) || null,
          investProductType: selectedAccount?.investProductType ?? null,
        }}
        fundCode={fundSettingsCode ?? ""}
        fallbackFundName={fundSettingsName}
        funds={fundSettingsFunds}
        onFundChange={handleFundSettingsChange}
        investmentAccounts={fundAccountOptions}
        cashAccounts={cashAccounts}
        investmentAccountSSOptions={investmentAccountSSOptions}
        cashAccountSSOptions={cashAccountSSOptions}
        onClose={() => {
          setFundSettingsCode(null);
          setFundSettingsName(null);
        }}
      />

      <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden">

      {/* Transaction details */}

      <div className="panel-surface flex min-h-0 flex-1 flex-col overflow-hidden">

        <div className="panel-header shrink-0">

          <div className="flex min-w-0 items-center gap-1 text-left text-sm font-semibold text-slate-800">
            {batchTargetIds.length > 0 ? (
              <div className="flex shrink-0 items-center gap-1">
                <BatchReplacePopoverButton
                  fields={batchFields}
                  targetCount={batchTargetIds.length}
                  targetLabel={t("stockPanel.selected")}
                  buttonTitle={t("common.edit")}
                  buttonClassName="h-6 w-6 rounded border border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100 disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center [&_svg]:h-3.5 [&_svg]:w-3.5"
                  referenceColumns={detailAdvancedColumns}
                  referenceRows={batchSelectedRows}
                  getRowId={(entry: any) => String(entry?.id ?? "")}
                  onApply={applyBatch}
                  onApplyRows={applyBatchRows}
                />

                <button
                  type="button"
                  onClick={applyBatchDelete}
                  disabled={batchTargetIds.length === 0 || batchDeleting}
                  className="flex h-6 w-6 items-center justify-center rounded border border-red-200 bg-red-50 text-red-700 hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-40"
                  title={t("common.delete")}
                  aria-label={t("common.delete")}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>

                {/* 已选徽标与「取消选择」X 由 ADT 统一提供，各表格不再各拼一套。 */}
                <AdvancedDataTableSelectionBadge
                  count={batchTargetIds.length}
                  onClear={() => setSelectedIds(new Set())}
                  title={t("fundShell.selectedTitle", { count: batchTargetIds.length })}
                />
                {selectedDetailFlow.inflow > 0 ? (
                  <span className={`text-xs font-medium tabular-nums ${upCls}`} title={t("detail.column.inflow")}>
                    {t("detail.column.inflow")} {formatMoney(selectedDetailFlow.inflow)}
                  </span>
                ) : null}
                {selectedDetailFlow.outflow > 0 ? (
                  <span className={`text-xs font-medium tabular-nums ${downCls}`} title={t("detail.column.outflow")}>
                    {t("detail.column.outflow")} {formatMoney(selectedDetailFlow.outflow)}
                  </span>
                ) : null}
                <span className="mx-1 h-4 w-px bg-slate-200" />
              </div>
            ) : null}

            <span className="flex h-6 shrink-0 items-center">{t("fundShell.entriesTitle")}</span>

            {fundCode && !showAllRecords && (
              <span className={`ml-2 text-xs font-normal ${selectedFundCodeCls}`}>
                {isWealthAccount ? selectedPosition?.name ?? "" : selectedFundDisplayName}
              </span>
            )}

            <span className="ml-2 text-xs text-slate-400 font-normal">{fundCode || showAllRecords || isWealthAccount ? `${detailTableRowCount}/${filtered.length}` : chooseHoldingText}</span>

            <button
              type="button"
              onClick={toggleAllRecords}
              aria-pressed={showAllRecords}
              title={allRecordsLabel}
              aria-label={allRecordsLabel}
              className={[
                "ml-2 flex h-6 shrink-0 items-center gap-1 rounded border px-1.5 text-xs transition-colors",
                showAllRecords
                  ? "border-blue-200 bg-blue-50 font-medium text-blue-700 hover:bg-blue-100"
                  : "border-slate-200 bg-white text-slate-500 hover:bg-blue-50 hover:text-blue-600",
              ].join(" ")}
            >
              <List className="h-3.5 w-3.5" />
              <span>{allRecordsLabel}</span>
            </button>

          </div>

          <div className="flex min-w-0 max-w-[62vw] items-center gap-1 overflow-x-auto whitespace-nowrap pb-0.5 text-xs md:max-w-none md:overflow-visible [&>*]:shrink-0">

            {!isMetalAccount && !isWealthAccount && fundCode ? (
              <FundUnitsReconcileButton
                accountId={accountId}
                fundCode={fundCode}
                fundName={selectedFundDisplayName || null}
                currentUnits={toNumber(selectedPosition?.units ?? 0)}
                fundUnitsDecimals={fundUnitsDecimals}
              />
            ) : null}

            {batchDeleteMessage ? <span className="px-1 text-[10px] text-rose-500">{batchDeleteMessage}</span> : null}

            <div className="relative order-last" ref={detailColumnMenuRef}>

              <button
                type="button"
                onClick={() => setDetailColumnMenuOpen((open) => !open)}
                className="secondary-button h-7 px-2 text-xs"
                title={t("table.columnSettings")}
                aria-label={t("table.columnSettings")}
              >

                <SlidersHorizontal className="h-3.5 w-3.5" />

              </button>

              {detailColumnMenuOpen ? (

                <div className="absolute right-0 top-8 z-50 w-44 rounded-lg border border-slate-200 bg-white p-2 shadow-soft">

                  <div className="mb-1 px-1 text-[11px] font-semibold text-slate-500">{t("table.visibleColumns")}</div>

                  <div className="max-h-56 space-y-1 overflow-y-auto">

                    {DETAIL_COLS.filter(([key]) =>
                      !(isWealthAccount && key === "status") &&
                      !(hideRemainingUnitsDetailColumn && key === "remainingUnits") &&
                      !((isSingleNormalFundScope || hideFundColumnOnSelection) && key === "fund") &&
                      !FIXED_DETAIL_COLUMNS.has(key)
                    ).map(([key]) => {
                      const checked = isDetailColumnVisible(key);
                      const disabled = checked && visibleOptionalDetailColumnCount <= 1;
                      return (
                        <label
                          key={key}
                          className={`flex items-center gap-2 rounded px-1.5 py-1 text-xs ${
                            disabled ? "text-slate-400" : "cursor-pointer text-slate-700 hover:bg-slate-50"
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={disabled}
                            onChange={() => toggleDetailColumnVisibility(key)}
                            className="h-3.5 w-3.5 rounded border-slate-300"
                          />
                          <span className="truncate">
                            {key === "fund"
                              ? detailNameLabel
                              : key === "nav"
                                ? navColumnLabel
                                : key === "amount"
                                  ? detailAmountColumnLabel
                                  : t(detailColumnLabelKeys[key])}
                          </span>
                        </label>
                      );
                    })}

                  </div>

                  <div className="mt-2 border-t border-slate-100 pt-1.5">
                    <button
                      type="button"
                      onClick={() => window.dispatchEvent(new CustomEvent(FUND_DETAIL_RESET_WIDTHS_EVENT))}
                      title={t("table.resetColumnWidths")}
                      className="w-full rounded px-1.5 py-1 text-left text-xs text-slate-600 hover:bg-slate-50"
                    >
                      {t("table.resetColumnWidths")}
                    </button>
                  </div>

                </div>

              ) : null}

            </div>

            {isMobileDevice ? null : (
              <div className="flex items-center gap-1">

                <span className="text-slate-300">|</span>

                <DetailTablePaginationControls pager={fundPager} />

              </div>
            )}
          </div>

        </div>

        {isMobileDevice && <div className="block flex-1 min-h-0 overflow-y-auto overscroll-contain px-3 pb-28 pt-2">
          {paged.length > 0 ? (
            <div className="space-y-2.5">
              {paged.map((e: any) => {
                const units = displayUnitsOf(e);
                const nav = e.fundNav != null ? toNumber(e.fundNav) : null;
                const amount = detailAmountOf(e);
                const info = fl(t, e.fundSubtype, e.source, e.fundProductType);
                const detailSubtypeLabel = isSingleNormalFundScope ? (info as { shortLabel?: string }).shortLabel ?? info.label : info.label;
                const cashInfo = cashAccountInfoOf(e);
                const status = statusOf(e);
                const profit = e.realizedProfit != null && (e.fundSubtype === "redeem" || e.fundSubtype === "dividend_cash")
                  ? toNumber(e.realizedProfit)
                  : null;
                const businessLinkInfo = entryBusinessLinkInfo(e);
                const businessLinkTitle = businessLinkInfo.active
                  ? (businessLinkInfo.labels.length > 0 ? businessLinkInfo.labels.join("；") : t("fundShell.linkedCashFlow"))
                  : t("fundShell.notLinked");
                const isUnitsReconcile = isFundUnitsReconcileEntry(e);
                const isMoneyIncomeEntry = e.source === TRANSACTION_SOURCE_MONEY_INCOME;
                const locked = isReconciled(String(e.id ?? ""));
                const unitsReconcileDeltaText = units != null
                  ? `${e.fundSubtype === "redeem" ? "-" : "+"}${formatFundUnits(Math.abs(toNumber(units)))}`
                  : "-";
                const unitsReconcileDeltaClass = e.fundSubtype === "redeem" ? downCls : upCls;

                return (
                  <article
                    key={e.id}
                    className="rounded-lg border border-slate-200 bg-white shadow-sm transition-colors"
                    onDoubleClick={() => {
                      if (!isUnitsReconcile) openDetailEdit(e.id);
                    }}
                  >
                    <div className="flex items-start justify-between gap-3 px-3 pt-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium ${
                            e.source === "dividend" || e.fundSubtype === "dividend_cash" ? `bg-emerald-50 ${upCls}` : info.cls
                          }`}>
                            {detailSubtypeLabel}
                          </span>
                          <span className="truncate text-sm font-semibold text-slate-900" title={displayFundName(e)}>
                            {displayFundName(e)}
                          </span>
                        </div>
                        {!hideAssetCode && e.fundCode && !isSingleNormalFundScope ? (
                          <div className="mt-1 truncate text-[11px] tabular-nums text-slate-400">{e.fundCode}</div>
                        ) : null}
                      </div>
                      <div className="shrink-0 text-right">
                        <div className={`text-base font-semibold tabular-nums ${
                          status === "buy_failed" ? "text-rose-600" : status === "buy_refund" ? "text-emerald-700" : "text-slate-900"
                        }`}>
                          {isUnitsReconcile ? (
                            <span className={unitsReconcileDeltaClass}>{unitsReconcileDeltaText}</span>
                          ) : e.source === "dividend" || e.fundSubtype === "dividend_cash" ? (
                            <span className={upCls}>+{formatMoney(Math.abs(amount))}</span>
                          ) : formatMoney(amount < 0 ? amount : Math.abs(amount))}
                        </div>
                        <div className={`mt-0.5 text-[11px] ${status === "money_income" ? "text-slate-600" : status === "confirmed" || status === "buy_refund" ? "text-emerald-700" : status === "buy_failed" ? "text-rose-600" : "text-amber-600"}`}>
                          {status === "money_income" ? t("fundShell.status.moneyIncome") : status === "confirmed" ? t("fundShell.status.confirmed") : status === "pending" ? t("fundShell.status.pending") : status === "buy_failed" ? t("fundShell.status.buyFailed") : status === "buy_refund" ? t("fundShell.status.buyRefund") : t("fundShell.status.partial")}
                        </div>
                      </div>
                    </div>

                    <div className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2 px-3 text-xs">
                      <FundMobileDetailItem label={t("fundShell.col.applyDate")} value={fundApplyDateOf(e) || "-"} />
                      <FundMobileDetailItem label={t("fundShell.col.arrivalDate")} value={e.fundArrivalDate ? fmtDate(e.fundArrivalDate) : "-"} />
                      <FundMobileDetailItem label={navColumnLabel} value={nav != null ? nav.toFixed(4) : "-"} alignRight />
                      <FundMobileDetailItem label={isMetalAccount ? t("fundShell.col.quantity") : t("viewImport.units")} value={units != null ? formatFundUnits(units) : "-"} alignRight />
                      {!hideRemainingUnitsDetailColumn ? (
                        <FundMobileDetailItem
                          label={t("fundShell.col.remainingUnits")}
                          value={(e.wealthRemainingUnits ?? e.fundRemainingUnits) != null
                            ? formatFundUnits(toNumber(e.wealthRemainingUnits ?? e.fundRemainingUnits))
                            : "-"}
                          alignRight
                        />
                      ) : null}
                      {profit != null ? (
                        <FundMobileDetailItem label={t("overview.profit")} value={formatMoney(profit)} valueClassName={pnl(profit)} alignRight />
                      ) : null}
                      <FundMobileDetailItem label={t("txForm.cashAccount")} value={cashInfo?.label ? cashInfo.label : "-"} wide />
                    </div>

                    <div
                      className="mt-3 flex items-center justify-end border-t border-slate-100 px-3 py-2"
                      onClick={(ev) => ev.stopPropagation()}
                      onDoubleClick={(ev) => ev.stopPropagation()}
                    >
                      {/* 手机卡片不提供多选：批量编辑/删除按钮挂在面板顶部工具条，滚到卡片时看不到任何反馈。 */}
                      {/* 手机卡片的操作栏整体放大到 32px：只重写同一组比例变量，按钮本身不写尺寸。 */}
                      <div className="flex items-center gap-1.5 [--mmh-row-action-btn:32px] [--mmh-row-action-icon:19px]">
                        <BasicDetailReconcileLockButton entryId={String(e.id ?? "")} reconciled={locked} asButton={false} />
                        {!isUnitsReconcile && !isWealthAccount && !isMetalAccount && e.fundCode && e.fundSubtype === "buy" && (e.fundUnits == null || Number(e.fundUnits) === 0) ? (
                          <FillNavButton entryId={e.id} fundCode={e.fundCode} action={fillNavAction} onFilled={(data) => handleEntryNavFilled(e, data)} />
                        ) : null}
                        {!isUnitsReconcile ? (
                          <>
                            {!isMoneyIncomeEntry ? (
                            <button
                              type="button"
                              onClick={() => {
                                if (!businessLinkInfo.active) void linkDetailCashFlow(e);
                              }}
                              disabled={businessLinkInfo.active || linkingIds.has(String(e.id ?? ""))}
                              className={[
                                ROW_ACTION_BUTTON_BOX_CLASS,
                                "bg-white disabled:cursor-default",
                                businessLinkInfo.active
                                  ? "border-slate-200 text-slate-500"
                                  : "border-amber-200 text-amber-700 hover:bg-amber-50 disabled:opacity-60",
                              ].join(" ")}
                              title={businessLinkInfo.active ? businessLinkTitle : linkingIds.has(String(e.id ?? "")) ? t("fundShell.linking") : t("detailView.notLinked")}
                              aria-label={businessLinkInfo.active ? businessLinkTitle : t("detailView.notLinked")}
                            >
                              <LinkStatusIcon active={businessLinkInfo.active} title={businessLinkTitle} />
                            </button>
                            ) : null}
                            <button
                              type="button"
                              onClick={() => openDetailEdit(e.id)}
                              className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-slate-200 bg-white text-slate-600 hover:bg-slate-50`}
                              title={t("insuranceShell.editButton")}
                              aria-label={t("insuranceShell.editButton")}
                            >
                              <Pencil />
                            </button>
                          </>
                        ) : null}
                        <button
                          type="button"
                          onClick={() => { void deleteDetailEntry(e); }}
                          disabled={singleDeletingIds.has(String(e.id ?? "")) || locked}
                          className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-red-200 bg-white text-red-600 hover:bg-red-50 disabled:opacity-50`}
                          title={locked ? t("reconcile.lockedError") : singleDeletingIds.has(String(e.id ?? "")) ? t("stockPanel.deleting") : t("depositShell.deleteButton")}
                          aria-label={locked ? t("reconcile.lockedError") : singleDeletingIds.has(String(e.id ?? "")) ? t("stockPanel.deleting") : t("depositShell.deleteButton")}
                        >
                          <Trash2 />
                        </button>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          ) : (
            <div className="rounded-lg border border-dashed border-slate-300 bg-white px-4 py-10 text-center text-sm text-slate-500">
              {fundCode || showAllRecords || isWealthAccount ? t("fundShell.empty.entries") : chooseHoldingText}
            </div>
          )}
         </div>}
        {!isMobileDevice && <div className="flex-1 min-h-0">

          <AdvancedDataTable
            storageKey="mmh_fund_shell_detail_advanced_table_v1"
            defaultSort={TRANSACTION_DATE_DESC_SORT}
            resetKey={`${accountId}:${showAllRecords ? "all" : fundCode || "none"}:${showCleared ? "cleared" : "detail"}`}
            columns={detailAdvancedColumns}
            rows={filteredByColumns}
            rowKey={(entry) => String(entry.id)}
            minTableWidth={detailMinTableWidth}
            emptyText={fundCode || showAllRecords || isWealthAccount ? t("fundShell.empty.entries") : chooseHoldingText}
            selectable
            selectOnRowClick
            selectAllScope="renderedRows"
            selectedKeys={selectedIds}
            onSelectionChange={setSelectedIds}
            onRowDoubleClick={(entry) => {
              if (!isFundUnitsReconcileEntry(entry)) openDetailEdit(entry.id);
            }}
            rowActions={detailRowActions}
            rowActionsWidth={140}
            rowActionsMinWidth={116}
            rowClassName={(entry) => (selectedIds.has(entry.id) ? "bg-blue-50/70 hover:bg-blue-50/70" : "hover:bg-blue-50/40")}
            fillHeight
            toolbarMode="none"
            showFilters
            showColumnVisibilityButton={false}
            resetWidthsTriggerId={FUND_DETAIL_RESET_WIDTHS_EVENT}
            sortable
            pagination={{
              page: fundPager.safePage,
              pageSize: fundPager.rows,
              all: fundPager.all,
              onPageChange: fundPager.goPage,
              onRowCountChange: setDetailTableRowCount,
            }}
            onRowsFitChange={fundPager.autoFit ? fundPager.fit : undefined}
          />

        </div>}

      </div>

      </div>

      </ResizableVerticalSplit>

      {isWealthAccount ? (
        <ProductLibraryModal
          open={productLibraryOpen}
          // 投顾账户打开的是投顾产品库（advisor 家族），不与理财混排；投顾产品必须归属机构。
          family={accountProductType === "advisor" ? "advisor" : "wealth"}
          defaultInstitutionId={selectedAccount?.institutionId ?? null}
          onClose={() => setProductLibraryOpen(false)}
          onChanged={() => dispatchFinanceDataChanged({ reason: "product-library-save", accountIds: [accountId] })}
        />
      ) : null}

    </div>

  );

}
