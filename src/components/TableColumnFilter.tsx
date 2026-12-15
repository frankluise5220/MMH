"use client";

import { X } from "lucide-react";
import { createPortal } from "react-dom";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { useI18n } from "@/lib/i18n";
import { useOutsideClose } from "@/lib/client/useOutsideClose";
import { DateStepper } from "@/components/DateStepper";
import { TABLE_HINT_MAX_SHOWS, useHint, useHintTrigger } from "@/components/HintLayer";

/** 「一个都不选」在筛选值里要占一个哨兵位；空数组的含义是「清除筛选＝全选」。 */
const NO_MATCH_VALUE = "__NO_MATCH__";

type TableColumnFilterProps = {
  label: string;
  options: string[];
  optionCounts?: Record<string, number | undefined>;
  optionTitles?: Record<string, string | undefined>;
  optionSearchText?: Record<string, string | undefined>;
  selectedValues: string[];
  open: boolean;
  filtered?: boolean;
  showLabel?: boolean;
  showTrigger?: boolean;
  labelClassName?: string;
  onToggleOpen: () => void;
  onClose: () => void;
  onChange: (values: string[] | undefined) => void;
  optionsComplete?: boolean;
};

type DateRangeColumnFilterProps = {
  label: string;
  from: string;
  to: string;
  open: boolean;
  labelClassName?: string;
  showTrigger?: boolean;
  onToggleOpen: () => void;
  onClose: () => void;
  onChange: (next: { from: string; to: string }) => void;
};

function FilterPopover({
  open,
  anchorRef,
  children,
  className,
  width = 256,
  maxHeight = 384,
  height,
}: {
  open: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  children: ReactNode;
  className: string;
  width?: number;
  maxHeight?: number;
  height?: number;
}) {
  const [style, setStyle] = useState<CSSProperties>({ visibility: "hidden" });

  useLayoutEffect(() => {
    if (!open) return;
    const updatePosition = () => {
      const anchor = anchorRef.current;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const viewportWidth = window.innerWidth;
      const viewportHeight = window.innerHeight;
      const horizontalPadding = 8;
      const popupWidth = Math.min(width, Math.max(160, viewportWidth - horizontalPadding * 2));
      const belowSpace = viewportHeight - rect.bottom - horizontalPadding;
      const aboveSpace = rect.top - horizontalPadding;
      const shouldOpenAbove = belowSpace < Math.min(maxHeight, 220) && aboveSpace > belowSpace;
      const availableHeight = Math.max(160, shouldOpenAbove ? aboveSpace : belowSpace);
      const popupHeight = Math.min(height ?? maxHeight, availableHeight);
      const left = Math.min(
        Math.max(horizontalPadding, rect.left),
        Math.max(horizontalPadding, viewportWidth - popupWidth - horizontalPadding),
      );
      const top = shouldOpenAbove
        ? Math.max(horizontalPadding, rect.top - popupHeight - 4)
        : Math.min(viewportHeight - popupHeight - horizontalPadding, rect.bottom + 4);
      setStyle({
        position: "fixed",
        top,
        left,
        width: popupWidth,
        maxWidth: `calc(100vw - ${horizontalPadding * 2}px)`,
        maxHeight: availableHeight,
        ...(height ? { height: popupHeight } : {}),
        zIndex: 30000,
        visibility: "visible",
      });
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    document.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      document.removeEventListener("scroll", updatePosition, true);
    };
  }, [anchorRef, height, maxHeight, open, width]);

  if (!open || typeof document === "undefined") return null;
  return createPortal(
    <div
      className={className}
      style={style}
      onMouseDown={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {children}
    </div>,
    document.body,
  );
}

export function TableColumnFilter({
  label,
  options,
  optionCounts = {},
  optionTitles = {},
  optionSearchText = {},
  selectedValues,
  open,
  filtered = selectedValues.length > 0,
  showLabel = true,
  showTrigger = true,
  labelClassName = "",
  onToggleOpen,
  onClose,
  onChange,
  /**
   * 候选值是否是「这一列在当前窗口内的完整集合」。
   *
   * 服务端分页且后台备料还没到齐时，漏斗里只有已到达的那部分值；此时「取消一条＝
   * 排除它」会连带排掉没列出来的值（几十个分类只剩可见的几个），所以勾选框先禁用
   * （点选项名单选仍然可用），等候选值到齐再打开反选。
   */
  optionsComplete = true,
}: TableColumnFilterProps) {
  const { t } = useI18n();
  const filterTitle = t("table.filterTitle").replaceAll("{label}", label);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [keyword, setKeyword] = useState("");

  useEffect(() => {
    if (!open) return;
    setKeyword("");
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus({ preventScroll: true });
      inputRef.current?.select();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open]);

  const filterOptionsByKeyword = useCallback((rawKeyword: string) => {
    const query = rawKeyword.trim().toLowerCase();
    if (!query) return options;
    return options.filter((value) => {
      const haystack = [
        value,
        optionTitles[value] ?? "",
        optionSearchText[value] ?? "",
      ].join(" ").toLowerCase();
      return haystack.includes(query);
    });
  }, [optionSearchText, optionTitles, options]);

  const visibleOptions = useMemo(() => {
    return filterOptionsByKeyword(keyword);
  }, [filterOptionsByKeyword, keyword]);

  /** 空数组＝全选、__NO_MATCH__＝全不选，勾选状态永远按集合实际内容显示。 */
  const committedSelectedValues = useMemo(() => (
    selectedValues.length > 0
      ? selectedValues.filter((value) => value !== NO_MATCH_VALUE)
      : options
  ), [options, selectedValues]);

  /**
   * 勾选框的**草稿**（`null` = 没有待确认的改动，直接显示已生效的勾选态）。
   *
   * 用户裁定 2026-11-29：勾选框的操作都要点「确定」或关闭窗口后才执行筛选——
   * 勾一下表格不再立刻变，先攒成草稿，点「确定」/ 关掉弹层（X、Esc、点外面、
   * 切到别的列）时一次性下发。点选项名 / 整行仍是即时单选（见 `selectOnly`）。
   */
  const [draftValues, setDraftState] = useState<string[] | null>(null);
  const draftRef = useRef<string[] | null>(null);
  const setDraft = useCallback((next: string[] | null) => {
    draftRef.current = next;
    setDraftState(next);
  }, []);
  const effectiveSelectedValues = draftValues ?? committedSelectedValues;

  /**
   * 勾一下就地提交。
   *
   * 空集＝全不选、全选＝清除筛选，与本地过滤模式、服务端下推模式共用同一套语义。
   * 只在「确定 / 关闭」时调用（草稿下发），不在勾选那一刻调用。
   */
  const commitValues = useCallback((values: string[]) => {
    if (values.length === 0) {
      onChange([NO_MATCH_VALUE]);
    } else if (values.length === options.length && values.every((value) => options.includes(value))) {
      onChange([]);
    } else {
      onChange(values);
    }
  }, [onChange, options]);

  /** 把草稿按「确定」下发一次，然后清掉草稿。 */
  const commitDraft = useCallback(() => {
    const pending = draftRef.current;
    if (pending === null) return;
    setDraft(null);
    commitValues(pending);
  }, [commitValues, setDraft]);

  const handleClose = useCallback(() => {
    commitDraft();
    onClose();
  }, [commitDraft, onClose]);

  // 打开时清空草稿；从任何一条路径关掉（X / Esc / 点外面 / 切到别的列把 open 置 false）
  // 都当作「确定」下发一次。只在 open 真正翻转时动手：候选值分块补齐会让
  // `commitDraft` 换引用，effect 重跑不能把用户勾到一半的草稿清掉。
  const prevOpenRef = useRef(open);
  useEffect(() => {
    if (open === prevOpenRef.current) return;
    prevOpenRef.current = open;
    if (open) setDraft(null);
    else commitDraft();
  }, [commitDraft, open, setDraft]);

  /**
   * 切换单个值（**只**给前面的勾选框用）：勾上＝纳入，取消勾选＝排除这一条。
   *
   * 只改草稿，不提交（2026-11-29 用户裁定）。候选值不完整时勾选框是禁用的：
   * 「排除它」要按完整候选集算，否则会把没列出来的值一起排掉。
   */
  const toggleValue = useCallback((value: string) => {
    if (!optionsComplete) return;
    // 未筛选时勾选框是全勾状态（"空数组＝全选"）。此时取消某一条必须是「排除它」
    // （其余全部保留），不能把选择收窄成只剩这一条。
    const next = effectiveSelectedValues.includes(value)
      ? effectiveSelectedValues.filter((item) => item !== value)
      : Array.from(new Set([...effectiveSelectedValues, value]));
    // 一个都不剩：用哨兵表达「全不选」（空数组的含义是全选，不能混）。
    setDraft(next.length === 0 ? [NO_MATCH_VALUE] : next);
  }, [effectiveSelectedValues, optionsComplete, setDraft]);

  /**
   * 反选（只进草稿）：把当前勾选集合相对**完整候选集**取反。
   *
   * 与「全选 / 全不选」走同一条路径——点「确认」或关窗才真正执行筛选；
   * 一个都不剩时用哨兵表达「全不选」（空数组的含义是全选，不能混）。
   */
  const invertSelection = useCallback(() => {
    const selected = new Set(effectiveSelectedValues);
    const next = options.filter((value) => !selected.has(value));
    setDraft(next.length === 0 ? [NO_MATCH_VALUE] : next);
  }, [effectiveSelectedValues, options, setDraft]);

  /**
   * 只保留这一个值（单击选项行 / 选项名），提交后关闭窗口。
   *
   * 用户裁定 2026-11-29：**行点击＝单选、立即生效并关闭窗口**，多选只走前面的勾选框。
   * 直接 `onChange([value])` 而不是走 `commitValues`：唯一候选值也不该被折成「清除」。
   */
  const selectOnly = useCallback((value: string) => {
    // 单选是「立即确认」，连同草稿一起作废，免得关窗时又被草稿覆盖。
    setDraft(null);
    onChange([value]);
    onClose();
  }, [onChange, onClose, setDraft]);

  useOutsideClose(rootRef, open, handleClose);

  // Esc 关闭：与 X、点外面走同一条路径（先下发草稿再关）。必须挂捕获阶段——
  // 搜索框的 onKeyDown 对所有按键都 stopPropagation，冒泡监听收不到 Escape。
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      handleClose();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [handleClose, open]);

  function applyConfirm() {
    // 关键字确定：把命中的候选值整批应用；一个都没命中时筛成空，而不是「什么都没发生」。
    const query = (inputRef.current?.value ?? keyword).trim();
    if (query) {
      const matchedOptions = filterOptionsByKeyword(query);
      setDraft(null);
      commitValues(matchedOptions.length > 0 ? matchedOptions : [NO_MATCH_VALUE]);
      onClose();
      return;
    }
    // 没有关键字：把勾选框草稿按确定下发。
    commitDraft();
    onClose();
  }

  const keywordActive = keyword.trim().length > 0;
  const keywordMatchedCount = visibleOptions.length;
  // 选项名被截断时用统一提示补全文（与表头提示同一套视觉和 300ms 触发）。
  const optionHint = useHintTrigger();
  const triggerHint = useHint(`table-filter-trigger:${label}`, [{ label: filterTitle }], { maxShows: TABLE_HINT_MAX_SHOWS, countKey: "table-filter-trigger" });

  return (
    <div ref={rootRef} className="relative inline-flex items-center gap-1">
      {showLabel ? <span className={labelClassName}>{label}</span> : null}
      {showTrigger ? (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onToggleOpen();
          }}
          className={`h-5 w-4 text-[10px] leading-none ${filtered ? "text-purple-600" : "text-slate-900"} hover:text-purple-600`}
          aria-label={filterTitle}
          {...triggerHint}
        >
          ▼
        </button>
      ) : null}
      <FilterPopover open={open} anchorRef={rootRef} className="h-96 min-h-52 min-w-56 max-w-[min(640px,90vw)] resize overflow-auto rounded-lg border border-slate-200 bg-white p-2 shadow-xl" height={384}>
          <div className="mb-2 flex items-center justify-between gap-2 border-b border-slate-100 pb-2">
            <span className="text-xs font-medium text-slate-700">{filterTitle}</span>
            <button aria-label={t("table.close")} type="button" onClick={handleClose} className="secondary-button inline-flex h-7 w-7 shrink-0 items-center justify-center px-0">
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="mb-2 flex items-center gap-2">
            <button type="button" onClick={() => setDraft(options.slice())} className="rounded border border-slate-200 px-2 py-1 text-xs text-slate-600 hover:bg-slate-50">
              {t("table.selectAllValues")}
            </button>
            <button type="button" onClick={() => setDraft([NO_MATCH_VALUE])} className="rounded border border-slate-200 px-2 py-1 text-xs text-slate-600 hover:bg-slate-50">
              {t("table.selectNoValues")}
            </button>
            <button type="button" onClick={invertSelection} className="rounded border border-slate-200 px-2 py-1 text-xs text-slate-600 hover:bg-slate-50">
              {t("table.invertValues")}
            </button>
            <button
              type="button"
              onClick={() => {
                setDraft(null);
                onChange(undefined);
              }}
              className="ml-auto text-xs text-blue-600 hover:text-blue-700"
            >
              {t("table.clear")}
            </button>
          </div>
          <div className="mb-2 flex items-center gap-2">
            <input
              ref={inputRef}
              value={keyword}
              onChange={(event) => setKeyword(event.target.value)}
              onKeyDown={(event) => {
                event.stopPropagation();
                if (event.key !== "Enter") return;
                event.preventDefault();
                applyConfirm();
              }}
              placeholder={t("table.filterSearchPlaceholder")}
              className="h-8 min-w-0 flex-1 rounded border border-slate-200 bg-white px-2 text-xs outline-none focus:border-blue-400"
            />
            <button
              type="button"
              onClick={applyConfirm}
              className="h-8 shrink-0 rounded border border-blue-200 bg-blue-50 px-3 text-xs text-blue-700 hover:bg-blue-100"
            >
              {keywordActive
                ? `${t("table.confirm")} (${keywordMatchedCount})`
                : draftValues
                  ? `${t("table.confirm")} (${draftValues.filter((value) => value !== NO_MATCH_VALUE).length})`
                  : t("table.confirm")}
            </button>
          </div>
          {keywordActive ? (
            <div className="mb-2 rounded-md bg-blue-50 px-2 py-1 text-[11px] text-blue-700">
              {t("tableFilter.applyHint", { count: keywordMatchedCount })}
            </div>
          ) : null}
          {!optionsComplete ? (
            <div className="mb-2 rounded-md bg-amber-50 px-2 py-1 text-[11px] text-amber-700">
              {t("tableFilter.optionsLoading")}
            </div>
          ) : null}
          <div className="max-h-[calc(100%-116px)] space-y-1 overflow-auto pr-1">
            {visibleOptions.map((value) => {
              const checked = effectiveSelectedValues.includes(value);
              const title = optionTitles[value] || value;
              const count = optionCounts[value];
              return (
                <div
                  key={value}
                  // 整行都可点，但语义是**单选**：只留这一个值并关闭弹窗（2026-11-29 用户裁定）。
                  // 行还是要整块可点——点在行空白处没反应会被当成「筛选坏了」；
                  // 多选只走前面的勾选框。
                  onClick={() => selectOnly(value)}
                  onPointerEnter={(event) => {
                    if (event.pointerType === "touch" || title === value) return;
                    optionHint.enter(event.currentTarget, {
                      key: `table-filter-option:${value}`,
                      items: [{ id: "option", label: title, wrap: true }],
                    });
                  }}
                  onPointerLeave={() => optionHint.leave(`table-filter-option:${value}`)}
                  className={`flex w-full cursor-pointer items-center gap-2 rounded px-1 py-1 text-left text-xs ${
                    checked ? "bg-blue-50 text-blue-700" : "text-slate-700 hover:bg-slate-50"
                  }`}
                >
                  <span
                    className={`inline-flex shrink-0 ${optionsComplete ? "" : "cursor-not-allowed"}`}
                    onClick={optionsComplete ? undefined : (event) => event.stopPropagation()}
                    onPointerEnter={optionsComplete ? undefined : (event) => {
                      if (event.pointerType === "touch") return;
                      event.stopPropagation();
                      optionHint.enter(event.currentTarget, {
                        key: `table-filter-option-lock:${value}`,
                        countKey: "table-filter-option-lock",
                        maxShows: TABLE_HINT_MAX_SHOWS,
                        items: [{ id: "option-lock", label: t("tableFilter.optionsLoading"), wrap: true }],
                      });
                    }}
                    onPointerLeave={optionsComplete ? undefined : (event) => {
                      event.stopPropagation();
                      optionHint.leave(`table-filter-option-lock:${value}`);
                    }}
                  >
                    <button
                      type="button"
                      // 勾选框是**唯一的多选入口**：勾上＝纳入这一条，取消＝排除这一条。
                      // 候选值还没备齐时禁用：这时「排除它」会连没列出来的值一起排掉。
                      disabled={!optionsComplete}
                      onClick={(event) => {
                        event.stopPropagation();
                        toggleValue(value);
                      }}
                      className={`flex h-3.5 w-3.5 items-center justify-center rounded border text-[10px] ${
                        checked ? "border-blue-600 bg-blue-600 text-white" : "border-slate-300 bg-white text-transparent"
                      } ${optionsComplete ? "" : "pointer-events-none opacity-50"}`}
                      aria-label={t("tableFilter.checkRow", { value })}
                    >
                      ✓
                    </button>
                  </span>
                  <button
                    type="button"
                    // 选项名与整行同一语义：单选这一条。多选请点前面的勾选框。
                    onClick={(event) => {
                      event.stopPropagation();
                      selectOnly(value);
                    }}
                    className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left"
                  >
                    <span className="min-w-0 truncate">{value}</span>
                    {count != null ? (
                      <span className="shrink-0 rounded-full bg-slate-100 px-1.5 py-0.5 text-[10px] tabular-nums text-slate-500">
                        {count}
                      </span>
                    ) : null}
                  </button>
                </div>
              );
            })}
            {visibleOptions.length === 0 ? (
              <div className="px-1 py-3 text-center text-xs text-slate-400">{t("table.noFilterOptions")}</div>
            ) : null}
          </div>
      </FilterPopover>
    </div>
  );
}

export function DateRangeColumnFilter({
  label,
  from,
  to,
  open,
  labelClassName = "",
  showTrigger = true,
  onToggleOpen,
  onClose,
  onChange,
}: DateRangeColumnFilterProps) {
  const { t } = useI18n();
  const filterTitle = t("table.filterTitle").replaceAll("{label}", label);
  const rootRef = useRef<HTMLDivElement>(null);
  const [draftFrom, setDraftFrom] = useState(from);
  const [draftTo, setDraftTo] = useState(to);

  useEffect(() => {
    setDraftFrom(from);
    setDraftTo(to);
  }, [from, to, open]);

  useOutsideClose(rootRef, open, onClose);

  const active = !!from || !!to;
  const triggerHint = useHint(`table-filter-trigger:${label}`, [{ label: filterTitle }], { maxShows: TABLE_HINT_MAX_SHOWS, countKey: "table-filter-trigger" });

  return (
    <div ref={rootRef} className="relative inline-flex items-center gap-1">
      <span className={labelClassName}>{label}</span>
      {showTrigger ? (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onToggleOpen();
          }}
          className={`h-5 w-4 text-[10px] leading-none ${active ? "text-purple-600" : "text-slate-900"} hover:text-purple-600`}
          aria-label={filterTitle}
          {...triggerHint}
        >
          ▼
        </button>
      ) : null}
      <FilterPopover open={open} anchorRef={rootRef} className="rounded-lg border border-slate-200 bg-white p-2 shadow-xl">
          <div className="mb-2 flex items-center justify-between gap-2 border-b border-slate-100 pb-2">
            <span className="text-xs font-medium text-slate-700">{filterTitle}</span>
            <button aria-label={t("table.close")} type="button" onClick={onClose} className="secondary-button inline-flex h-7 w-7 shrink-0 items-center justify-center px-0">
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="space-y-2">
            <label className="grid grid-cols-[52px_minmax(0,1fr)] items-center gap-2">
              <span className="text-right text-[11px] font-medium text-slate-500">{t("table.from")}</span>
              <DateStepper
                value={draftFrom}
                onChange={setDraftFrom}
                className="!h-8 !text-right !text-xs"
              />
            </label>
            <label className="grid grid-cols-[52px_minmax(0,1fr)] items-center gap-2">
              <span className="text-right text-[11px] font-medium text-slate-500">{t("table.to")}</span>
              <DateStepper
                value={draftTo}
                onChange={setDraftTo}
                className="!h-8 !text-right !text-xs"
              />
            </label>
          </div>
          <div className="mt-2 flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => {
                setDraftFrom("");
                setDraftTo("");
                onChange({ from: "", to: "" });
                onClose();
              }}
              className="text-xs text-blue-600 hover:text-blue-700"
            >
              {t("table.clear")}
            </button>
            <button
              type="button"
              onClick={() => {
                onChange({ from: draftFrom, to: draftTo });
                onClose();
              }}
              className="h-8 rounded border border-blue-200 bg-blue-50 px-3 text-xs text-blue-700 hover:bg-blue-100"
            >
              {t("table.confirm")}
            </button>
          </div>
      </FilterPopover>
    </div>
  );
}

export function NumberRangeColumnFilter({
  label,
  from,
  to,
  open,
  labelClassName = "",
  showTrigger = true,
  onToggleOpen,
  onClose,
  onChange,
}: DateRangeColumnFilterProps) {
  const { t } = useI18n();
  const filterTitle = t("table.filterTitle").replaceAll("{label}", label);
  const rootRef = useRef<HTMLDivElement>(null);
  const [draftFrom, setDraftFrom] = useState(from);
  const [draftTo, setDraftTo] = useState(to);

  useEffect(() => {
    setDraftFrom(from);
    setDraftTo(to);
  }, [from, to, open]);

  useOutsideClose(rootRef, open, onClose);

  const active = !!from || !!to;
  const triggerHint = useHint(`table-filter-trigger:${label}`, [{ label: filterTitle }], { maxShows: TABLE_HINT_MAX_SHOWS, countKey: "table-filter-trigger" });

  return (
    <div ref={rootRef} className="relative inline-flex items-center gap-1">
      <span className={labelClassName}>{label}</span>
      {showTrigger ? (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onToggleOpen();
          }}
          className={`h-5 w-4 text-[10px] leading-none ${active ? "text-purple-600" : "text-slate-900"} hover:text-purple-600`}
          aria-label={filterTitle}
          {...triggerHint}
        >
          ▼
        </button>
      ) : null}
      <FilterPopover open={open} anchorRef={rootRef} className="rounded-lg border border-slate-200 bg-white p-2 shadow-xl">
          <div className="mb-2 flex items-center justify-between gap-2 border-b border-slate-100 pb-2">
            <span className="text-xs font-medium text-slate-700">{filterTitle}</span>
            <button aria-label={t("table.close")} type="button" onClick={onClose} className="secondary-button inline-flex h-7 w-7 shrink-0 items-center justify-center px-0">
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2">
            <input
              inputMode="decimal"
              value={draftFrom}
              onChange={(event) => setDraftFrom(event.target.value)}
              className="h-8 w-full rounded border border-slate-200 bg-white px-2 text-xs outline-none focus:border-blue-400"
            />
            <span className="text-[11px] font-medium text-slate-400">to</span>
            <input
              inputMode="decimal"
              value={draftTo}
              onChange={(event) => setDraftTo(event.target.value)}
              className="h-8 w-full rounded border border-slate-200 bg-white px-2 text-xs outline-none focus:border-blue-400"
            />
          </div>
          <div className="mt-2 flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => {
                setDraftFrom("");
                setDraftTo("");
                onChange({ from: "", to: "" });
                onClose();
              }}
              className="text-xs text-blue-600 hover:text-blue-700"
            >
              {t("table.clear")}
            </button>
            <button
              type="button"
              onClick={() => {
                onChange({ from: draftFrom.trim(), to: draftTo.trim() });
                onClose();
              }}
              className="h-8 rounded border border-blue-200 bg-blue-50 px-3 text-xs text-blue-700 hover:bg-blue-100"
            >
              {t("table.confirm")}
            </button>
          </div>
      </FilterPopover>
    </div>
  );
}

export function TextColumnFilter({
  label,
  value,
  open,
  labelClassName = "",
  showTrigger = true,
  onToggleOpen,
  onClose,
  onChange,
}: {
  label: string;
  value: string;
  open: boolean;
  labelClassName?: string;
  showTrigger?: boolean;
  onToggleOpen: () => void;
  onClose: () => void;
  onChange: (value: string) => void;
}) {
  const { t } = useI18n();
  const filterTitle = t("table.filterTitle").replaceAll("{label}", label);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(value);

  useEffect(() => {
    setDraft(value);
  }, [value, open]);

  useEffect(() => {
    if (!open) return;
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus({ preventScroll: true });
      inputRef.current?.select();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open]);

  useOutsideClose(rootRef, open, onClose);

  const active = value.trim().length > 0;
  const triggerHint = useHint(`table-filter-trigger:${label}`, [{ label: filterTitle }], { maxShows: TABLE_HINT_MAX_SHOWS, countKey: "table-filter-trigger" });

  function apply() {
    onChange(draft.trim());
    onClose();
  }

  return (
    <div ref={rootRef} className="relative inline-flex items-center gap-1">
      <span className={labelClassName}>{label}</span>
      {showTrigger ? (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onToggleOpen();
          }}
          className={`h-5 w-4 text-[10px] leading-none ${active ? "text-purple-600" : "text-slate-900"} hover:text-purple-600`}
          aria-label={filterTitle}
          {...triggerHint}
        >
          ▼
        </button>
      ) : null}
      <FilterPopover open={open} anchorRef={rootRef} className="rounded-lg border border-slate-200 bg-white p-2 shadow-xl">
          <div className="mb-2 flex items-center justify-between gap-2 border-b border-slate-100 pb-2">
            <span className="text-xs font-medium text-slate-700">{filterTitle}</span>
            <button aria-label={t("table.close")} type="button" onClick={onClose} className="secondary-button inline-flex h-7 w-7 shrink-0 items-center justify-center px-0">
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="flex items-center gap-2">
            <input
              ref={inputRef}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                event.stopPropagation();
                if (event.key !== "Enter") return;
                event.preventDefault();
                apply();
              }}
              placeholder={t("table.filterSearchPlaceholder")}
              className="h-8 min-w-0 flex-1 rounded border border-slate-200 bg-white px-2 text-xs outline-none focus:border-blue-400"
            />
            <button
              type="button"
              onClick={apply}
              className="h-8 shrink-0 rounded border border-blue-200 bg-blue-50 px-3 text-xs text-blue-700 hover:bg-blue-100"
            >
              {t("table.confirm")}
            </button>
          </div>
          <button
            type="button"
            onClick={() => {
              setDraft("");
              onChange("");
              onClose();
            }}
            className="mt-2 text-xs text-blue-600 hover:text-blue-700"
          >
            {t("table.clear")}
          </button>
      </FilterPopover>
    </div>
  );
}
