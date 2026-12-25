"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { Pencil, RotateCcw, Trash2, X } from "lucide-react";
import {
  AdvancedDataTable,
  ROW_ACTION_BUTTON_BOX_CLASS,
  TRANSACTION_DATE_DESC_SORT,
  type AdvancedDataTableColumn,
  type AdvancedDataTableDropPosition,
} from "@/components/AdvancedDataTable";
import {
  BatchReplacePopoverButton,
  type BatchReplaceFieldConfig,
  type BatchReplaceOption,
} from "@/components/BatchReplacePopoverButton";
import { CATEGORY_SMART_SELECT_BEHAVIOR, buildCategorySmartSelectOptions } from "@/components/categorySmartSelect";
import { DateStepper } from "@/components/DateStepper";
import { ModalLayer } from "@/components/ModalLayer";
import { formatAccountTableLabel, formatAccountTableTitle, type AccountTableDisplaySource } from "@/lib/account-display";
import { BATCH_ACCOUNT_SELECT_BEHAVIOR, BATCH_TAG_SELECT_BEHAVIOR } from "@/lib/batch-account-options";
import { useAccountDisplaySettings } from "@/lib/client/account-display-settings";
import { batchReplaceEntries, type BatchReplaceField } from "@/lib/client/batchReplaceEntries";
import { showConfirmDialog } from "@/lib/client/confirm-dialog";
import { dispatchFinanceDataChanged } from "@/lib/client/refresh";
import {
  fetchSettingsAccountData,
  fetchSettingsCategories,
  fetchSettingsTags,
  type SettingsCategory,
} from "@/lib/client/settingsCache";
import { todayDateLocalYmd } from "@/lib/date-utils";
import { formatMoney } from "@/lib/format";
import { useI18n } from "@/lib/i18n";

type DemoRowType = "income" | "expense" | "transfer" | "investment";

type DemoRow = {
  id: string;
  date: string;
  type: DemoRowType;
  category: string;
  counterparty: string;
  accountId: string;
  accountName: string;
  toAccountId: string;
  relatedAccount: string;
  inflow: number;
  outflow: number;
  remark: string;
};

/** 账户显示设置里的账户字段（settings/bootstrap 返回的账户已带 listLabel / tableHoverTitle）。 */
type DemoAccountOption = AccountTableDisplaySource & {
  id: string;
  isAggregate?: boolean | null;
  accountParentId?: string | null;
};

const DEMO_ENTRIES_ENDPOINT = "/api/v1/guide/demo-entries";
const BATCH_UPDATE_ENDPOINT = "/api/v1/entries/batch-update";
const DELETE_ENDPOINT = "/api/v1/entries/delete";

function shiftYmd(baseYmd: string, days: number): string {
  const [year, month, day] = baseYmd.split("-").map(Number);
  const date = new Date(year ?? 2000, (month ?? 1) - 1, day ?? 1);
  date.setDate(date.getDate() + days);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function dayDistance(a: string, b: string): number {
  const left = new Date(`${a}T00:00:00`).getTime();
  const right = new Date(`${b}T00:00:00`).getTime();
  if (!Number.isFinite(left) || !Number.isFinite(right)) return Number.POSITIVE_INFINITY;
  return Math.abs(left - right);
}

function reorderRows(
  rows: DemoRow[],
  sourceId: string,
  targetId: string,
  position: AdvancedDataTableDropPosition,
): DemoRow[] {
  if (sourceId === targetId) return rows;
  const sourceIndex = rows.findIndex((row) => row.id === sourceId);
  if (sourceIndex < 0 || !rows.some((row) => row.id === targetId)) return rows;
  const next = [...rows];
  const [moved] = next.splice(sourceIndex, 1);
  if (!moved) return rows;
  const targetIndex = next.findIndex((row) => row.id === targetId);
  if (targetIndex < 0) return rows;
  next.splice(position === "before" ? targetIndex : targetIndex + 1, 0, moved);
  return next;
}

type GuideRect = { left: number; top: number; right: number; bottom: number; width: number; height: number };
type GuideBoxStyle = CSSProperties & { left: number; top: number; width: number; height: number };

const GUIDE_TOOLTIP_WIDTH = 268;
const GUIDE_TOOLTIP_GAP = 8;

function visibleGuideRect(element: Element | null, viewport: { width: number; height: number }): GuideRect | null {
  if (!(element instanceof HTMLElement)) return null;
  const rect = element.getBoundingClientRect();
  const left = Math.max(0, rect.left);
  const top = Math.max(0, rect.top);
  const right = Math.min(viewport.width, rect.right);
  const bottom = Math.min(viewport.height, rect.bottom);
  const width = right - left;
  const height = bottom - top;
  if (width < 3 || height < 3) return null;
  return { left, top, right, bottom, width, height };
}

function firstVisibleGuideRect(root: ParentNode, viewport: { width: number; height: number }, selector: string): GuideRect | null {
  for (const element of Array.from(root.querySelectorAll(selector))) {
    const rect = visibleGuideRect(element, viewport);
    if (rect) return rect;
  }
  return null;
}

function expandedGuideRectStyle(rect: GuideRect, padding = 4): GuideBoxStyle {
  const left = Math.max(0, rect.left - padding);
  const top = Math.max(0, rect.top - padding);
  return {
    left,
    top,
    width: rect.width + (rect.left - left) + padding,
    height: rect.height + (rect.top - top) + padding,
  };
}

function guideRectFromBoxStyle(style: GuideBoxStyle): GuideRect {
  return {
    left: style.left,
    top: style.top,
    right: style.left + style.width,
    bottom: style.top + style.height,
    width: style.width,
    height: style.height,
  };
}

function clampGuidePosition(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

function guideTooltipOffsetStyle(hotspotRect: GuideRect, guideWidth: number, guideHeight: number): CSSProperties {
  const width = Math.min(GUIDE_TOOLTIP_WIDTH, Math.max(180, guideWidth - 24));
  const absoluteLeft = clampGuidePosition(hotspotRect.left + hotspotRect.width / 2 - width / 2, 12, guideWidth - width - 12);
  const openAbove = hotspotRect.bottom + 120 > guideHeight && hotspotRect.top > 120;
  return openAbove
    ? { left: absoluteLeft - hotspotRect.left, bottom: hotspotRect.height + GUIDE_TOOLTIP_GAP, width }
    : { left: absoluteLeft - hotspotRect.left, top: hotspotRect.height + GUIDE_TOOLTIP_GAP, width };
}

const BATCH_CATEGORY_TYPES = ["expense", "income", "advance", "transfer", "investment"] as const;

type BatchCatalog = {
  accounts: BatchReplaceOption[];
  categories: BatchReplaceOption[];
  tags: BatchReplaceOption[];
};

function buildBatchAccountOptions(accounts: unknown[]): BatchReplaceOption[] {
  return (accounts as Array<{ id?: string; name?: string; label?: string; isPlaceholder?: boolean; isActive?: boolean }>)
    .filter((account) => typeof account?.id === "string" && account.id && !account.isPlaceholder && account.isActive !== false)
    .map((account) => ({
      value: account.id as string,
      label: account.label || account.name || "",
      title: account.name || undefined,
    }));
}

function buildBatchCategoryOptions(categories: SettingsCategory[], t: (key: string) => string): BatchReplaceOption[] {
  const typeLabels: Record<string, string> = {
    expense: t("stats.expenseCategories"),
    income: t("categoryType.income"),
    advance: t("categoryType.advance"),
    transfer: t("categoryType.transfer"),
    investment: t("categoryType.investment"),
  };
  return buildCategorySmartSelectOptions({
    categories,
    types: [...BATCH_CATEGORY_TYPES],
    typeLabels,
    typeHeaderPrefix: "category-type",
    includeTypeHeaders: true,
    t,
  }).map((option) => ({
    value: option.id,
    label: option.label,
    subLabel: option.subLabel,
    parentId: option.parentId,
    isHeader: option.isHeader,
    isGroup: option.isGroup,
    categoryType: option.categoryType,
  }));
}

type GuideHotspotRects = {
  width: number;
  height: number;
  entryButton: GuideRect | null;
  locate: GuideRect | null;
  dateRange: GuideRect | null;
  header: GuideRect | null;
  dragHandle: GuideRect | null;
  batchEdit: GuideRect | null;
  batchDelete: GuideRect | null;
  rowActions: GuideRect | null;
  resizeHandle: GuideRect | null;
  columnSettings: GuideRect | null;
};

/**
 * 操作部位上的彩色提示框 + 问号徽标：框本身不拦截点击（pointer-events-none），
 * 只有右上角问号可点/可悬浮，鼠标移上或点一下显示该处功能说明。
 */
function GuideHotspot({
  rect,
  guideWidth,
  guideHeight,
  tone = "blue",
  title,
  text,
}: {
  rect: GuideRect | null;
  guideWidth: number;
  guideHeight: number;
  tone?: "blue" | "emerald";
  title: string;
  text: string;
}) {
  const { t } = useI18n();
  const [pinned, setPinned] = useState(false);
  if (!rect) return null;
  const hotspotStyle = expandedGuideRectStyle(rect);
  const hotspotRect = guideRectFromBoxStyle(hotspotStyle);
  const tooltipStyle = guideTooltipOffsetStyle(hotspotRect, guideWidth, guideHeight);
  const toneClass = tone === "emerald"
    ? "border-emerald-500/55 bg-emerald-200/25 shadow-[0_0_0_1px_rgba(16,185,129,0.24)]"
    : "border-blue-500/55 bg-blue-200/25 shadow-[0_0_0_1px_rgba(59,130,246,0.24)]";
  const badgeClass = tone === "emerald"
    ? "border-emerald-300 bg-white text-emerald-700 hover:bg-emerald-50"
    : "border-blue-300 bg-white text-blue-700 hover:bg-blue-50";
  const tooltipToneClass = tone === "emerald" ? "border-emerald-500/45 text-emerald-950" : "border-blue-500/45 text-blue-950";

  return (
    <div
      data-guide-hotspot={title}
      className={`group pointer-events-none absolute z-20 rounded-md border transition-colors ${toneClass}`}
      style={hotspotStyle}
    >
      <button
        type="button"
        aria-label={`${title}：${text}`}
        title={t("basicDetail.guideHoverHint")}
        onClick={() => setPinned((value) => !value)}
        className={`pointer-events-auto absolute -right-2 -top-2 flex h-4 min-w-4 cursor-help items-center justify-center rounded border px-1 text-[10px] font-semibold leading-none shadow-sm ${badgeClass}`}
      >
        ?
      </button>
      <div
        className={`pointer-events-none absolute z-30 box-border rounded-lg border bg-white/95 px-3 py-2 text-xs shadow-lg shadow-slate-900/10 backdrop-blur-sm transition-opacity duration-150 ${tooltipToneClass} ${
          pinned
            ? "visible opacity-100"
            : "invisible opacity-0 group-hover:visible group-hover:opacity-100 group-focus-within:visible group-focus-within:opacity-100"
        }`}
        style={tooltipStyle}
      >
        <div className="font-semibold">{title}</div>
        <div className="mt-0.5 whitespace-normal break-words leading-5 text-slate-700">{text}</div>
      </div>
    </div>
  );
}

/**
 * 向导第四步「日常记账」的演示表：展示的是账簿里**真实写入**的示例流水
 * （source = guide_demo，含支出、基金买入、转账、往来款、收入，计入账户余额）。
 * 编辑、批量编辑、删除都直接改真实记录，点「完成，开始记账」时由向导页调用接口把这些示例记录整体删除。
 */
export function GuideDailyTableDemo({ active = true, onInteracted }: { active?: boolean; onInteracted?: () => void }) {
  const { t } = useI18n();
  const interactedRef = useRef(onInteracted);
  interactedRef.current = onInteracted;
  const notifyInteracted = useCallback(() => {
    interactedRef.current?.();
  }, []);

  const [rows, setRows] = useState<DemoRow[]>([]);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  const [loadingRows, setLoadingRows] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [busy, setBusy] = useState(false);

  const [locatedKey, setLocatedKey] = useState<string | null>(null);
  const [locateRequestId, setLocateRequestId] = useState(0);
  const [locateDate, setLocateDate] = useState("");
  const [locateHint, setLocateHint] = useState("");
  const locateTimerRef = useRef<number | null>(null);

  const [editingRow, setEditingRow] = useState<DemoRow | null>(null);
  const [editRemark, setEditRemark] = useState("");

  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const selectedRows = useMemo(() => rows.filter((row) => selectedKeys.has(row.id)), [rows, selectedKeys]);
  const [batchCatalog, setBatchCatalog] = useState<BatchCatalog>({ accounts: [], categories: [], tags: [] });
  const [accountOptions, setAccountOptions] = useState<DemoAccountOption[]>([]);

  const demoRootRef = useRef<HTMLDivElement>(null);
  const [overlayHost, setOverlayHost] = useState<HTMLElement | null>(null);
  const [hotspotRects, setHotspotRects] = useState<GuideHotspotRects | null>(null);
  const seededRef = useRef(false);

  useEffect(() => {
    setOverlayHost(document.body);
  }, []);

  const applyEntries = useCallback((entries: DemoRow[], selectDefault: boolean) => {
    setRows(entries);
    setSelectedKeys((prev) => {
      const ids = new Set(entries.map((entry) => entry.id));
      const kept = new Set<string>();
      for (const id of prev) if (ids.has(id)) kept.add(id);
      if (selectDefault && kept.size === 0) {
        return new Set(entries.slice(0, 2).map((entry) => entry.id));
      }
      return kept;
    });
  }, []);

  const reloadEntries = useCallback(async (selectDefault = false) => {
    const res = await fetch(DEMO_ENTRIES_ENDPOINT, { cache: "no-store" });
    const data = await res.json().catch(() => null) as { ok?: boolean; entries?: DemoRow[]; error?: string } | null;
    if (!res.ok || !data?.ok) throw new Error(data?.error || t("firstUseGuide.page.invalidResponse"));
    applyEntries(data.entries ?? [], selectDefault);
  }, [applyEntries, t]);

  const loadAccountCatalog = useCallback(async (force = false) => {
    const [accountData, categories, tags] = await Promise.all([
      fetchSettingsAccountData(force ? { force: true } : undefined).catch(() => null),
      fetchSettingsCategories().catch(() => [] as SettingsCategory[]),
      fetchSettingsTags().catch(() => []),
    ]);
    setAccountOptions((accountData?.accounts ?? []) as DemoAccountOption[]);
    setBatchCatalog({
      accounts: buildBatchAccountOptions(accountData?.accounts ?? []),
      categories: buildBatchCategoryOptions(categories ?? [], t),
      tags: (tags ?? [])
        .filter((tag) => tag.isActive !== false)
        .map((tag) => ({ value: tag.id, label: tag.name, color: tag.color })),
    });
  }, [t]);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    setLoadingRows(true);
    setErrorMessage("");
    (async () => {
      try {
        const shouldSeed = !seededRef.current;
        const res = await fetch(
          DEMO_ENTRIES_ENDPOINT,
          shouldSeed
            ? {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ reset: false }),
              }
            : { cache: "no-store" },
        );
        const data = await res.json().catch(() => null) as {
          ok?: boolean;
          entries?: DemoRow[];
          error?: string;
          created?: number;
          accountIds?: string[];
        } | null;
        if (cancelled) return;
        if (!res.ok || !data?.ok) throw new Error(data?.error || t("firstUseGuide.page.networkError"));
        seededRef.current = true;
        applyEntries(data.entries ?? [], true);
        if ((data.created ?? 0) > 0) {
          dispatchFinanceDataChanged({
            reason: "guide-demo-seed",
            accountIds: data.accountIds ?? [],
            entryIds: (data.entries ?? []).map((entry) => entry.id),
          });
          // 示例往来款账户是种入时新建的：刷新账户目录，账户列才能按账户显示口径渲染它。
          void loadAccountCatalog(true);
        }
      } catch (err) {
        if (!cancelled) setErrorMessage(err instanceof Error ? err.message : t("firstUseGuide.page.networkError"));
      } finally {
        if (!cancelled) setLoadingRows(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [active, applyEntries, loadAccountCatalog, t]);

  useEffect(() => {
    if (!active) return;
    void loadAccountCatalog();
  }, [active, loadAccountCatalog]);

  useEffect(() => {
    const root = demoRootRef.current;
    if (!root || !overlayHost) return;
    let frameId = 0;
    const measure = () => {
      const viewport = { width: window.innerWidth, height: window.innerHeight };
      const toolbar = root.querySelector("[data-advanced-table-toolbar]");
      setHotspotRects({
        width: viewport.width,
        height: viewport.height,
        entryButton: firstVisibleGuideRect(document.body, viewport, "[data-entry-launcher-primary]"),
        locate: firstVisibleGuideRect(root, viewport, "[data-guide-demo-locate]"),
        dateRange: visibleGuideRect(toolbar?.querySelector('button[aria-haspopup="dialog"]') ?? null, viewport),
        header:
          firstVisibleGuideRect(root, viewport, '[data-advanced-table-header-cell="category"]') ??
          firstVisibleGuideRect(root, viewport, "[data-advanced-table-header-cell]"),
        // 前两行默认被复选（蓝底高亮），「拖拽与复选」的提示框放到第三行的行首上，避免与复选高亮叠在一起。
        dragHandle: (() => {
          const controls = Array.from(root.querySelectorAll("[data-advanced-table-row-controls]"));
          const target = controls[2] ?? controls[controls.length - 1] ?? null;
          return visibleGuideRect(target, viewport);
        })(),
        batchEdit: firstVisibleGuideRect(root, viewport, "[data-guide-demo-batch-edit]"),
        batchDelete: firstVisibleGuideRect(root, viewport, "[data-guide-demo-batch-delete]"),
        rowActions: firstVisibleGuideRect(root, viewport, "[data-advanced-table-row-actions]"),
        resizeHandle: firstVisibleGuideRect(root, viewport, "[data-advanced-table-resize-handle]"),
        columnSettings: firstVisibleGuideRect(root, viewport, "[data-advanced-table-column-settings]"),
      });
    };
    const requestMeasure = () => {
      window.cancelAnimationFrame(frameId);
      frameId = window.requestAnimationFrame(measure);
    };
    requestMeasure();
    window.addEventListener("resize", requestMeasure);
    window.addEventListener("scroll", requestMeasure, true);
    const tableViewport = root.querySelector(".advanced-table-viewport");
    tableViewport?.addEventListener("scroll", requestMeasure, { passive: true });
    const resizeObserver = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(requestMeasure);
    resizeObserver?.observe(root);
    if (tableViewport instanceof HTMLElement) resizeObserver?.observe(tableViewport);
    return () => {
      window.cancelAnimationFrame(frameId);
      window.removeEventListener("resize", requestMeasure);
      window.removeEventListener("scroll", requestMeasure, true);
      tableViewport?.removeEventListener("scroll", requestMeasure);
      resizeObserver?.disconnect();
    };
  }, [overlayHost, rows, locatedKey, selectedKeys, active]);

  useEffect(
    () => () => {
      if (locateTimerRef.current != null) window.clearTimeout(locateTimerRef.current);
    },
    [],
  );

  const locateToDate = useCallback(
    (ymd: string) => {
      if (!ymd) return;
      const currentRows = rowsRef.current;
      if (currentRows.length === 0) return;
      const exact = currentRows.find((row) => row.date === ymd);
      const target = exact
        ?? [...currentRows].sort((a, b) => dayDistance(a.date, ymd) - dayDistance(b.date, ymd))[0];
      if (!target) return;
      setLocatedKey(target.id);
      setLocateRequestId((n) => n + 1);
      setLocateHint(exact ? "" : t("firstUseGuide.page.dailyLocateFallback"));
      notifyInteracted();
    },
    [notifyInteracted, t],
  );

  const handleLocateChange = (next: string) => {
    setLocateDate(next);
    if (locateTimerRef.current != null) {
      window.clearTimeout(locateTimerRef.current);
      locateTimerRef.current = null;
    }
    if (!next) {
      setLocateHint("");
      setLocatedKey(null);
      return;
    }
    locateTimerRef.current = window.setTimeout(() => {
      locateTimerRef.current = null;
      locateToDate(next);
    }, 300);
  };

  const commitLocate = (next: string) => {
    if (locateTimerRef.current != null) {
      window.clearTimeout(locateTimerRef.current);
      locateTimerRef.current = null;
    }
    if (!next) return;
    setLocateDate(next);
    locateToDate(next);
  };

  const dateRangeBounds = useMemo(() => {
    if (rows.length === 0) return { min: shiftYmd(todayDateLocalYmd(), -30), max: todayDateLocalYmd() };
    const dates = rows.map((row) => row.date).sort();
    const min = dates[0] ?? todayDateLocalYmd();
    const max = dates[dates.length - 1] ?? todayDateLocalYmd();
    return min === max ? { min, max: shiftYmd(max, 1) } : { min, max };
  }, [rows]);

  const typeLabel = (type: DemoRowType) =>
    type === "income"
      ? t("transaction.type.income")
      : type === "transfer"
        ? t("transaction.type.transfer")
        : type === "investment"
          ? t("transaction.type.investment")
          : t("transaction.type.expense");

  const accountDisplaySettings = useAccountDisplaySettings();
  const accountOptionById = useMemo(
    () => new Map(accountOptions.map((option) => [option.id, option])),
    [accountOptions],
  );
  const creditCardParentIds = useMemo(() => {
    const ids = new Set<string>();
    for (const option of accountOptions) {
      if (option.kind === "bank_credit" && option.isAggregate === true) ids.add(option.id);
    }
    return ids;
  }, [accountOptions]);
  // 账户单元格与明细页同一口径：按「账户显示格式」渲染 listLabel，悬浮只补行里看不到的
  // 所有人 / 机构 / 类型 / 币种（formatAccountTableTitle 在没有增益时返回空串）。
  const accountDisplayOf = useCallback((accountId?: string | null, fallback?: string | null) => {
    const raw = String(accountId ?? "").trim();
    let option = raw ? accountOptionById.get(raw) : undefined;
    if (option && option.kind === "bank_credit") {
      const parentId = String(option.accountParentId ?? "").trim();
      if (parentId && creditCardParentIds.has(parentId)) option = accountOptionById.get(parentId);
    }
    if (option) {
      const label = formatAccountTableLabel(option, "", accountDisplaySettings);
      return { label, title: formatAccountTableTitle(option, label, accountDisplaySettings) };
    }
    return { label: String(fallback ?? "").trim(), title: "" };
  }, [accountDisplaySettings, accountOptionById, creditCardParentIds]);
  /**
   * 示例表展示的是「示例主账户（现金）的明细」：转账行方向翻转后存储的 accountId / toAccountId
   * 会互换，但用户视角始终站在主账户一侧（账户列＝主账户、对手账户＝另一侧），与明细页
   * 单账户视图同一口径。主账户取示例行里出现最多的 accountId（支出 / 基金 / 收入几行恒挂在它上面）。
   */
  const guideViewAccountId = useMemo(() => {
    const counts = new Map<string, number>();
    for (const row of rows) {
      if (!row.accountId) continue;
      counts.set(row.accountId, (counts.get(row.accountId) ?? 0) + 1);
    }
    let best = "";
    let bestCount = 0;
    for (const [id, count] of counts) {
      if (count > bestCount) {
        best = id;
        bestCount = count;
      }
    }
    return best;
  }, [rows]);
  const rowViewSide = useCallback((row: DemoRow): "account" | "toAccount" => {
    if (!row.toAccountId || row.toAccountId === row.accountId) return "account";
    return guideViewAccountId && row.toAccountId === guideViewAccountId && row.accountId !== guideViewAccountId
      ? "toAccount"
      : "account";
  }, [guideViewAccountId]);
  const rowAccountOf = useCallback((row: DemoRow) => (
    rowViewSide(row) === "toAccount"
      ? { id: row.toAccountId, name: row.relatedAccount }
      : { id: row.accountId, name: row.accountName }
  ), [rowViewSide]);
  const rowRelatedOf = useCallback((row: DemoRow) => (
    rowViewSide(row) === "toAccount"
      ? { id: row.accountId, name: row.accountName }
      : { id: row.toAccountId, name: row.relatedAccount }
  ), [rowViewSide]);
  /** 展示账户视角的流入 / 流出（存储金额恒是 accountId 一侧的符号，站在 toAccount 侧要反过来）。 */
  const rowFlowOf = useCallback((row: DemoRow) => {
    const reversed = rowViewSide(row) === "toAccount";
    const inflow = reversed ? row.outflow : row.inflow;
    const outflow = reversed ? row.inflow : row.outflow;
    return { inflow, outflow, amount: inflow - outflow };
  }, [rowViewSide]);

  const columns: AdvancedDataTableColumn<DemoRow>[] = useMemo(
    () => [
      {
        key: "date",
        label: t("detail.column.date"),
        width: 96,
        minWidth: 96,
        hideable: true,
        sortValue: (row) => row.date,
        filterText: (row) => row.date,
        render: (row) => <span className="whitespace-nowrap tabular-nums text-slate-600">{row.date}</span>,
      },
      {
        key: "account",
        label: t("detail.column.account"),
        width: 118,
        minWidth: 96,
        hideable: true,
        sortValue: (row) => {
          const own = rowAccountOf(row);
          return accountDisplayOf(own.id, own.name).label;
        },
        filterText: (row) => {
          const own = rowAccountOf(row);
          return accountDisplayOf(own.id, own.name).label;
        },
        filterTitle: (row) => {
          const own = rowAccountOf(row);
          return accountDisplayOf(own.id, own.name).title;
        },
        render: (row) => {
          const own = rowAccountOf(row);
          const display = accountDisplayOf(own.id, own.name);
          return <span className="truncate" title={display.title || undefined}>{display.label || "—"}</span>;
        },
      },
      {
        key: "type",
        label: t("detail.column.activityType"),
        width: 76,
        minWidth: 72,
        hideable: true,
        sortValue: (row) => row.type,
        filterText: (row) => typeLabel(row.type),
        render: (row) => (
          <span className={row.type === "income" ? "text-emerald-600" : "text-slate-600"}>{typeLabel(row.type)}</span>
        ),
      },
      {
        key: "category",
        label: t("detail.column.category"),
        width: 68,
        minWidth: 64,
        hideable: true,
        sortValue: (row) => row.category,
        filterText: (row) => row.category,
        render: (row) => <span className="truncate">{row.category || "—"}</span>,
      },
      {
        key: "counterparty",
        label: t("detail.column.counterparty"),
        width: 92,
        minWidth: 78,
        hideable: true,
        // 示例表列多，默认收起收支机构避免表头挤不下；可在「表头设置」里重新勾出。
        defaultHidden: true,
        sortValue: (row) => row.counterparty,
        filterText: (row) => row.counterparty,
        render: (row) => (
          <span className="truncate" title={row.counterparty}>{row.counterparty || "—"}</span>
        ),
      },
      {
        key: "relatedAccount",
        label: t("detail.column.relatedAccount"),
        width: 118,
        minWidth: 96,
        hideable: true,
        sortValue: (row) => {
          const other = rowRelatedOf(row);
          return accountDisplayOf(other.id, other.name).label;
        },
        filterText: (row) => {
          const other = rowRelatedOf(row);
          return accountDisplayOf(other.id, other.name).label;
        },
        filterTitle: (row) => {
          const other = rowRelatedOf(row);
          return accountDisplayOf(other.id, other.name).title;
        },
        render: (row) => {
          const other = rowRelatedOf(row);
          const display = accountDisplayOf(other.id, other.name);
          return <span className="truncate" title={display.title || undefined}>{display.label || "—"}</span>;
        },
      },
      {
        key: "inflow",
        label: t("detail.column.inflow"),
        width: 76,
        minWidth: 68,
        align: "right",
        hideable: true,
        sortValue: (row) => rowFlowOf(row).inflow,
        // 公式引用口径：没有流入的行按 0 参与计算，`{流入}+{流出}` 才能逐行求值。
        referenceNumber: (row) => rowFlowOf(row).inflow,
        render: (row) => {
          const inflow = rowFlowOf(row).inflow;
          return inflow > 0 ? <span className="whitespace-nowrap tabular-nums text-emerald-600">{formatMoney(inflow)}</span> : null;
        },
      },
      {
        key: "outflow",
        label: t("detail.column.outflow"),
        width: 76,
        minWidth: 68,
        align: "right",
        hideable: true,
        sortValue: (row) => rowFlowOf(row).outflow,
        // 公式引用口径：没有流出的行按 0 参与计算。
        referenceNumber: (row) => rowFlowOf(row).outflow,
        render: (row) => {
          const outflow = rowFlowOf(row).outflow;
          return outflow > 0 ? <span className="whitespace-nowrap tabular-nums text-rose-600">{formatMoney(outflow)}</span> : null;
        },
      },
      {
        key: "remark",
        label: t("detail.column.remark"),
        width: 126,
        minWidth: 96,
        hideable: true,
        sortValue: (row) => row.remark,
        render: (row) => <span className="truncate text-slate-500" title={row.remark}>{row.remark}</span>,
      },
    ],
    // typeLabel depends on t only
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [t, accountDisplayOf, rowAccountOf, rowRelatedOf, rowFlowOf],
  );

  const batchFields = useMemo<BatchReplaceFieldConfig<BatchReplaceField>[]>(() => {
    const accountOptions: BatchReplaceOption[] = [
      { value: "", label: t("fundShell.selectAccount") },
      ...batchCatalog.accounts,
    ];
    const categoryOptions: BatchReplaceOption[] = [
      { value: "", label: t("basicDetailSelection.clearCategory") },
      ...batchCatalog.categories,
    ];
    const tagOptions: BatchReplaceOption[] = [
      { value: "", label: t("basicDetailSelection.clearTag") },
      ...batchCatalog.tags,
    ];
    return [
      { value: "date", label: t("detail.column.date"), kind: "date" },
      {
        value: "type",
        label: t("batchImport.field.type"),
        kind: "select",
        options: [
          { value: "", label: t("batchImport.selectType") },
          { value: "expense", label: t("transaction.type.expense") },
          { value: "income", label: t("transaction.type.income") },
          { value: "transfer", label: t("transaction.type.transfer") },
          { value: "investment", label: t("transaction.type.investment") },
        ],
      },
      {
        value: "inflow",
        label: t("detail.column.inflow"),
        kind: "number",
        placeholder: t("basicDetailSelection.inflowPlaceholder"),
        allowAmountFieldReferences: true,
        hint: t("basicDetailSelection.hint.inflow"),
      },
      {
        value: "outflow",
        label: t("detail.column.outflow"),
        kind: "number",
        placeholder: t("basicDetailSelection.outflowPlaceholder"),
        allowAmountFieldReferences: true,
        hint: t("basicDetailSelection.hint.outflow"),
      },
      {
        value: "viewAccount",
        label: t("basicDetailSelection.accountLabel"),
        kind: "smartSelect",
        options: accountOptions,
        smartSelectBehavior: BATCH_ACCOUNT_SELECT_BEHAVIOR,
      },
      {
        value: "toAccount",
        label: t("batchImport.field.counterAccount"),
        kind: "smartSelect",
        options: accountOptions,
        smartSelectBehavior: BATCH_ACCOUNT_SELECT_BEHAVIOR,
      },
      {
        value: "categoryId",
        label: t("detail.column.category"),
        kind: "smartSelect",
        options: categoryOptions,
        placeholder: t("basicDetailSelection.selectCategory"),
        allowEmpty: true,
        smartSelectBehavior: { ...CATEGORY_SMART_SELECT_BEHAVIOR, maxDropdownWidth: 560 },
      },
      {
        value: "institution",
        label: t("batchImport.field.institution"),
        kind: "text",
        placeholder: t("basicDetailSelection.institutionPlaceholder"),
        allowEmpty: true,
      },
      {
        value: "tagId",
        label: t("detail.column.tags"),
        kind: "smartSelect",
        options: tagOptions,
        allowEmpty: true,
        smartSelectBehavior: BATCH_TAG_SELECT_BEHAVIOR,
      },
      {
        value: "appendTagId",
        label: t("basicDetailSelection.appendTag"),
        kind: "smartSelect",
        options: [{ value: "", label: t("txForm.selectPlaceholder") }, ...batchCatalog.tags],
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
    ];
  }, [batchCatalog, t]);

  const handleRowReorder = useCallback(
    (source: DemoRow, target: DemoRow, _sourceIndex: number, _targetIndex: number, position: AdvancedDataTableDropPosition) => {
      setRows((prev) => reorderRows(prev, source.id, target.id, position));
      notifyInteracted();
    },
    [notifyInteracted],
  );

  async function updateRemarks(ids: string[], remark: string): Promise<boolean> {
    setBusy(true);
    setErrorMessage("");
    try {
      const res = await fetch(BATCH_UPDATE_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ updates: ids.map((id) => ({ id, remark })) }),
      });
      const data = await res.json().catch(() => null) as { ok?: boolean; error?: string } | null;
      if (!res.ok || !data?.ok) throw new Error(data?.error || t("firstUseGuide.page.saveFailed"));
      dispatchFinanceDataChanged({ reason: "guide-demo-edit", entryIds: ids, balanceChanged: false });
      await reloadEntries();
      return true;
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : t("firstUseGuide.page.saveFailed"));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function deleteEntries(ids: string[]): Promise<boolean> {
    setBusy(true);
    setErrorMessage("");
    try {
      const res = await fetch(DELETE_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // 基金买入这类行关联了业务明细：示例表里删行就整笔删除（资金流水 + 基金交易）。
        body: JSON.stringify({ entryIds: ids, linkedAction: "deleteBusiness" }),
      });
      const data = await res.json().catch(() => null) as {
        ok?: boolean;
        error?: string;
        accountIds?: string[];
        deletedEntryIds?: string[];
        removedEntryIds?: string[];
      } | null;
      if (!res.ok || !data?.ok) throw new Error(data?.error || t("firstUseGuide.page.saveFailed"));
      const deletedIds = new Set([...ids, ...(data.deletedEntryIds ?? []), ...(data.removedEntryIds ?? [])]);
      setLocatedKey((prev) => (prev && deletedIds.has(prev) ? null : prev));
      // 通用删除接口走增量余额，这批示例行上会留残余；让示例接口按账本把涉及账户重算一次。
      const syncRes = await fetch(DEMO_ENTRIES_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sync: true }),
      }).catch(() => null);
      const syncData = await syncRes?.json().catch(() => null) as { ok?: boolean; entries?: DemoRow[] } | null;
      dispatchFinanceDataChanged({
        reason: "guide-demo-delete",
        accountIds: data.accountIds ?? [],
        deletedEntryIds: Array.from(deletedIds),
      });
      if (syncData?.ok && Array.isArray(syncData.entries)) applyEntries(syncData.entries, false);
      else await reloadEntries();
      return true;
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : t("firstUseGuide.page.saveFailed"));
      return false;
    } finally {
      setBusy(false);
    }
  }

  const openEdit = (row: DemoRow) => {
    setEditingRow(row);
    setEditRemark(row.remark);
    notifyInteracted();
  };

  const saveEdit = async () => {
    if (!editingRow || busy) return;
    const ok = await updateRemarks([editingRow.id], editRemark.trim());
    if (ok) setEditingRow(null);
  };

  const handleDelete = async (row: DemoRow) => {
    const ok = await showConfirmDialog({
      title: t("firstUseGuide.page.dailyDeleteTitle"),
      message: t("firstUseGuide.page.dailyDeleteMessage"),
      confirmLabel: t("common.delete"),
      cancelLabel: t("common.cancel"),
      tone: "danger",
    });
    if (!ok) return;
    await deleteEntries([row.id]);
    notifyInteracted();
  };

  async function applyBatchReplace(field: BatchReplaceField, value: string, perRowValues?: Array<{ id: string; value: string }>): Promise<string> {
    const ids = perRowValues ? perRowValues.map((item) => item.id) : Array.from(selectedKeys);
    if (ids.length === 0) return "";
    setBusy(true);
    setErrorMessage("");
    try {
      const values = perRowValues
        ? Object.fromEntries(perRowValues.map((item) => [item.id, item.value] as const))
        : undefined;
      // 带上示例表的展示口径（站在主账户一侧）：转账行翻转方向时服务端据此交换两端账户，
      // 公式里的 {流入}/{流出} 也按展示方向取值，与明细页单账户视图一致。
      const idSet = new Set(ids);
      const viewAccountSides: Record<string, "account" | "toAccount"> = {};
      const viewAmounts: Record<string, number> = {};
      for (const row of rowsRef.current) {
        if (!idSet.has(row.id)) continue;
        viewAccountSides[row.id] = rowViewSide(row);
        viewAmounts[row.id] = rowFlowOf(row).amount;
      }
      const result = await batchReplaceEntries({
        ids,
        field,
        value,
        values,
        contextAccountId: guideViewAccountId || null,
        viewAccountSides,
        viewAmounts,
      });
      if (!result.ok) {
        const message = result.code === "INVALID_AMOUNT"
          ? t("basicDetailSelection.invalidAmountExpression")
          : result.error ?? t("basicDetailSelection.batchReplaceFailed");
        throw new Error(message);
      }
      const balanceChanged = result.balanceChanged !== false;
      dispatchFinanceDataChanged({
        reason: "guide-demo-batch-replace",
        entryIds: ids,
        accountIds: balanceChanged ? undefined : result.accountIds,
        balanceAccountIds: result.balanceAccountIds,
        balanceChanged,
        editFields: result.editFields,
      });
      if (balanceChanged) {
        // 通用批量接口已按账本重算余额/持仓；示例行另有特殊来源，再让示例接口同步一次确保口径一致。
        const syncRes = await fetch(DEMO_ENTRIES_ENDPOINT, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sync: true }),
        }).catch(() => null);
        const syncData = await syncRes?.json().catch(() => null) as { ok?: boolean; entries?: DemoRow[] } | null;
        if (syncData?.ok && Array.isArray(syncData.entries)) applyEntries(syncData.entries, false);
        else await reloadEntries();
      } else {
        await reloadEntries();
      }
      setSelectedKeys(new Set());
      notifyInteracted();
      const replaced = t("basicDetailSelection.replacedCount", { count: result.updatedCount ?? 0 });
      return result.skippedNoFlowSide
        ? `${replaced}・${t("basicDetailSelection.skippedNoFlowSide", { count: result.skippedNoFlowSide })}`
        : replaced;
    } catch (err) {
      const message = err instanceof Error ? err.message : t("firstUseGuide.page.saveFailed");
      setErrorMessage(message);
      throw err;
    } finally {
      setBusy(false);
    }
  }

  const handleBatchDelete = async () => {
    const ids = selectedRows.map((row) => row.id);
    if (ids.length === 0) return;
    const ok = await showConfirmDialog({
      title: t("firstUseGuide.page.dailyBatchDeleteTitle"),
      message: t("firstUseGuide.page.dailyBatchDeleteMessage", { count: ids.length }),
      confirmLabel: t("common.delete"),
      cancelLabel: t("common.cancel"),
      tone: "danger",
    });
    if (!ok) return;
    const deleted = await deleteEntries(ids);
    if (deleted) setSelectedKeys(new Set());
    notifyInteracted();
  };

  const restoreRows = async () => {
    setBusy(true);
    setErrorMessage("");
    try {
      const res = await fetch(DEMO_ENTRIES_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reset: true }),
      });
      const data = await res.json().catch(() => null) as {
        ok?: boolean;
        entries?: DemoRow[];
        error?: string;
        created?: number;
        accountIds?: string[];
        deletedEntryIds?: string[];
      } | null;
      if (!res.ok || !data?.ok) throw new Error(data?.error || t("firstUseGuide.page.saveFailed"));
      applyEntries(data.entries ?? [], true);
      setLocatedKey(null);
      setLocateHint("");
      if ((data.created ?? 0) > 0 || (data.deletedEntryIds?.length ?? 0) > 0) {
        dispatchFinanceDataChanged({
          reason: "guide-demo-restore",
          accountIds: data.accountIds ?? [],
          entryIds: (data.entries ?? []).map((entry) => entry.id),
          deletedEntryIds: data.deletedEntryIds ?? [],
        });
      }
      notifyInteracted();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : t("firstUseGuide.page.saveFailed"));
    } finally {
      setBusy(false);
    }
  };

  const editButtonClass = `${ROW_ACTION_BUTTON_BOX_CLASS} border-slate-200 bg-white text-slate-600 hover:bg-slate-50 hover:text-blue-600`;
  const deleteButtonClass = `${ROW_ACTION_BUTTON_BOX_CLASS} border-slate-200 bg-white text-rose-600 hover:bg-rose-50`;

  return (
    <div className="space-y-2" data-guide-daily-demo ref={demoRootRef}>
      <AdvancedDataTable<DemoRow>
        storageKey="mmh_guide_daily_demo_table_v1"
        resetDisplayStateOnMount
        toolbarTitle={t("firstUseGuide.page.dailyDemoTitle")}
        columns={columns}
        rows={rows}
        rowKey={(row) => row.id}
        minTableWidth={860}
        defaultSort={TRANSACTION_DATE_DESC_SORT}
        compactRows
        showFilters
        sortable
        draggableRows
        onRowReorder={handleRowReorder}
        selectable
        selectAllScope="renderedRows"
        selectedKeys={selectedKeys}
        onSelectionChange={setSelectedKeys}
        batchActionSlot={(
          <>
            <BatchReplacePopoverButton<BatchReplaceField, DemoRow>
              fields={batchFields}
              targetCount={selectedKeys.size}
              targetLabel={t("firstUseGuide.page.dailyDemoTitle")}
              buttonTitle={t("firstUseGuide.page.dailyBatchEdit")}
              disabledTitle={t("stockPanel.error.selectRowsFirst")}
              triggerProps={{ "data-guide-demo-batch-edit": "" }}
              buttonClassName="inline-flex h-7 w-7 items-center justify-center rounded-md border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 hover:text-blue-600 disabled:cursor-not-allowed disabled:opacity-50 [&_svg]:h-3.5 [&_svg]:w-3.5"
              messageClassName="text-xs text-slate-500"
              onApply={applyBatchReplace}
              referenceColumns={columns}
              referenceRows={selectedRows}
              getRowId={(row) => row.id}
              onApplyRows={(field, values) => applyBatchReplace(field, "", values)}
            />
            <button
              type="button"
              data-guide-demo-batch-delete
              title={t("firstUseGuide.page.dailyBatchDelete")}
              aria-label={t("firstUseGuide.page.dailyBatchDelete")}
              disabled={busy}
              onClick={() => void handleBatchDelete()}
              className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-slate-200 bg-white text-rose-600 hover:bg-rose-50 disabled:opacity-50"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </>
        )}
        rowActions={(row) => (
          <>
            <button
              type="button"
              title={t("common.edit")}
              aria-label={t("common.edit")}
              className={editButtonClass}
              onClick={() => openEdit(row)}
            >
              <Pencil className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              title={t("common.delete")}
              aria-label={t("common.delete")}
              className={deleteButtonClass}
              onClick={() => void handleDelete(row)}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </>
        )}
        rowActionsWidth={76}
        stickyRowActions
        showDateRangeFilter
        dateRangeBounds={dateRangeBounds}
        rowClassName={(row) =>
          row.id === locatedKey
            ? "bg-amber-50 ring-1 ring-inset ring-amber-300 hover:bg-amber-50"
            : "hover:bg-blue-50/40"
        }
        scrollToRowKey={locatedKey}
        scrollToRowRequestId={locateRequestId}
        toolbarRightContent={
          <div className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2 text-xs">
            <span className="text-slate-500">{t("pagination.locateDateTitle")}</span>
            <div className="w-fit" data-guide-demo-locate>
              <DateStepper
                compact
                value={locateDate}
                onChange={handleLocateChange}
                onKeyDown={(event) => {
                  if (event.key !== "Enter") return;
                  event.preventDefault();
                  const nextValue = event.currentTarget.value;
                  if (!/^\d{4}-\d{2}-\d{2}$/.test(nextValue)) return;
                  commitLocate(nextValue);
                }}
                onPickerDismiss={(nextValue) => commitLocate(nextValue)}
                className="!h-6 !min-h-0 !w-[7.5rem] !rounded !pl-1 !pr-6 !text-xs"
              />
            </div>
            {rows.length === 0 && !loadingRows ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void restoreRows()}
                className="inline-flex h-7 items-center gap-1 rounded-md border border-slate-200 bg-white px-2 text-xs text-slate-600 hover:bg-slate-50 disabled:opacity-50"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                {t("firstUseGuide.page.dailyReset")}
              </button>
            ) : null}
          </div>
        }
        emptyText={loadingRows ? t("firstUseGuide.page.loading") : t("firstUseGuide.page.dailyEmpty")}
      />

      {errorMessage ? (
        <div className="text-right text-xs text-red-600" data-guide-demo-error>{errorMessage}</div>
      ) : null}
      {locateHint ? <div className="text-right text-xs text-amber-600">{locateHint}</div> : null}

      {editingRow ? (
        <ModalLayer className="fixed inset-0 flex items-center justify-center bg-black/35 p-4">
          <div className="w-full max-w-sm rounded-xl border border-slate-200 bg-white shadow-lg" data-guide-demo-edit-dialog>
            <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-4 py-3">
              <div className="text-sm font-semibold text-slate-800">{t("firstUseGuide.page.dailyEditTitle")}</div>
              <button
                type="button"
                onClick={() => setEditingRow(null)}
                className="secondary-button inline-flex h-8 w-8 shrink-0 items-center justify-center px-0"
                title={t("table.close")}
                aria-label={t("table.close")}
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3 p-4">
              <div className="text-xs text-slate-500">
                {editingRow.date} · {typeLabel(editingRow.type)} · {editingRow.category || "—"}
              </div>
              <label className="block space-y-1">
                <span className="text-xs font-medium text-slate-600">{t("detail.column.remark")}</span>
                <input
                  value={editRemark}
                  onChange={(event) => setEditRemark(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void saveEdit();
                    if (event.key === "Escape") setEditingRow(null);
                  }}
                  autoFocus
                  className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none focus:border-blue-300"
                />
              </label>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setEditingRow(null)}
                  className="inline-flex h-8 items-center rounded-md border border-slate-200 bg-white px-3 text-xs text-slate-600 hover:bg-slate-50"
                >
                  {t("common.cancel")}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void saveEdit()}
                  className="inline-flex h-8 items-center rounded-md bg-blue-600 px-3 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                >
                  {t("common.save")}
                </button>
              </div>
            </div>
          </div>
        </ModalLayer>
      ) : null}

      {overlayHost && hotspotRects
        ? createPortal(
            <div className="pointer-events-none fixed inset-0 z-[80] hidden overflow-hidden desktop:block" aria-live="polite">
              <div className="absolute inset-0 bg-slate-900/[0.02]" />
              <GuideHotspot
                rect={hotspotRects.entryButton}
                guideWidth={hotspotRects.width}
                guideHeight={hotspotRects.height}
                title={t("firstUseGuide.page.dailyHotspot.entry.title")}
                text={t("firstUseGuide.page.dailyHotspot.entry.text")}
              />
              <GuideHotspot
                rect={hotspotRects.locate}
                guideWidth={hotspotRects.width}
                guideHeight={hotspotRects.height}
                title={t("firstUseGuide.page.dailyHotspot.locate.title")}
                text={t("firstUseGuide.page.dailyHotspot.locate.text")}
              />
              <GuideHotspot
                rect={hotspotRects.dateRange}
                guideWidth={hotspotRects.width}
                guideHeight={hotspotRects.height}
                title={t("firstUseGuide.page.dailyHotspot.dateRange.title")}
                text={t("firstUseGuide.page.dailyHotspot.dateRange.text")}
              />
              <GuideHotspot
                rect={hotspotRects.header}
                guideWidth={hotspotRects.width}
                guideHeight={hotspotRects.height}
                title={t("firstUseGuide.page.dailyHotspot.header.title")}
                text={t("firstUseGuide.page.dailyHotspot.header.text")}
              />
              <GuideHotspot
                rect={hotspotRects.dragHandle}
                guideWidth={hotspotRects.width}
                guideHeight={hotspotRects.height}
                title={t("firstUseGuide.page.dailyHotspot.drag.title")}
                text={t("firstUseGuide.page.dailyHotspot.drag.text")}
              />
              <GuideHotspot
                rect={hotspotRects.batchEdit}
                guideWidth={hotspotRects.width}
                guideHeight={hotspotRects.height}
                title={t("firstUseGuide.page.dailyHotspot.batchEdit.title")}
                text={t("firstUseGuide.page.dailyHotspot.batchEdit.text")}
              />
              <GuideHotspot
                rect={hotspotRects.batchDelete}
                guideWidth={hotspotRects.width}
                guideHeight={hotspotRects.height}
                title={t("firstUseGuide.page.dailyHotspot.batchDelete.title")}
                text={t("firstUseGuide.page.dailyHotspot.batchDelete.text")}
              />
              <GuideHotspot
                rect={hotspotRects.rowActions}
                guideWidth={hotspotRects.width}
                guideHeight={hotspotRects.height}
                title={t("firstUseGuide.page.dailyHotspot.rowActions.title")}
                text={t("firstUseGuide.page.dailyHotspot.rowActions.text")}
              />
              <GuideHotspot
                rect={hotspotRects.resizeHandle}
                guideWidth={hotspotRects.width}
                guideHeight={hotspotRects.height}
                tone="emerald"
                title={t("basicDetail.guide.resizeColumn.title")}
                text={t("basicDetail.guide.resizeColumn.text")}
              />
              <GuideHotspot
                rect={hotspotRects.columnSettings}
                guideWidth={hotspotRects.width}
                guideHeight={hotspotRects.height}
                tone="emerald"
                title={t("basicDetail.guide.columnSettings.title")}
                text={t("basicDetail.guide.columnSettings.text")}
              />
            </div>,
            overlayHost,
          )
        : null}
    </div>
  );
}
