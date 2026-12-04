"use client";

import type { ReactNode } from "react";

import type { AdvancedDataTableColumn } from "../AdvancedDataTable";
import { useI18n } from "@/lib/i18n";

/**
 * 手机端把表格行渲染成卡片。
 *
 * 只借列定义里的 `label` 与 `render`，不再走 `AdvancedDataTable` 的表格骨架：
 * 手机宽度下横向滚动 + 固定列既看不清也不好点，卡片一屏一张、信息按「标题 + 字段」竖排。
 * 桌面端仍用 `AdvancedDataTable`，两套渲染共用同一份列定义，字段口径不会分叉。
 */
export function MobileRecordCards<T>({
  columns,
  rows,
  rowKey,
  titleKey,
  headlineKey,
  hideKeys,
  emptyText,
  toolbar,
  footer,
  summary,
  onRowClick,
  onRowDoubleClick,
  isRowSelected,
  isRowHighlighted,
  rowActions,
  selectable,
  rowSelectable,
  selectedKeys,
  onToggleRow,
  className,
  layout = "fill",
}: {
  columns: AdvancedDataTableColumn<T>[];
  rows: T[];
  rowKey: (row: T, index: number) => string;
  /** 卡片标题用哪一列（默认第一个非操作列）。 */
  titleKey?: string;
  /** 卡片右上角的主数值（金额等），不再重复出现在字段网格里。 */
  headlineKey?: string;
  /** 卡片上不展示的列（操作列已自动排除）。 */
  hideKeys?: string[];
  emptyText?: ReactNode;
  toolbar?: ReactNode;
  footer?: ReactNode;
  summary?: ReactNode;
  onRowClick?: (row: T, index: number) => void;
  onRowDoubleClick?: (row: T, index: number) => void;
  /** 选中态（勾选框之外的高亮，如当前账户）。 */
  isRowSelected?: (row: T, index: number) => boolean;
  /** 选中行的底色，默认蓝色。 */
  isRowHighlighted?: (row: T, index: number) => boolean;
  rowActions?: (row: T, index: number) => ReactNode;
  selectable?: boolean;
  rowSelectable?: (row: T, index: number) => boolean;
  selectedKeys?: Set<string>;
  onToggleRow?: (key: string, next: boolean) => void;
  /**
   * `fill`：自己占满父容器并内部滚动（整页只有一个列表时用）；
   * `flow`：按内容高度铺开、跟随外层页面滚动（和别的卡片上下堆叠时用）。
   */
  layout?: "fill" | "flow";
  className?: string;
}) {
  const { t } = useI18n();
  const hidden = new Set(["actions", ...(hideKeys ?? [])]);
  // 桌面默认隐藏的列（如各项费用细目）在手机卡片里同样不铺开，否则一张卡会拖得很长。
  for (const column of columns) {
    if (column.defaultHidden) hidden.add(column.key);
  }
  const titleColumn = columns.find((column) => column.key === titleKey)
    ?? columns.find((column) => !hidden.has(column.key));
  const headlineColumn = columns.find((column) => column.key === headlineKey);
  const fieldColumns = columns.filter(
    (column) => column.key !== titleColumn?.key && column.key !== headlineColumn?.key && !hidden.has(column.key),
  );

  const renderCell = (column: AdvancedDataTableColumn<T>, row: T, index: number) => {
    if (column.render) return column.render(row, index);
    const text = column.filterText?.(row);
    return text == null || text === "" ? null : String(text);
  };

  return (
    <div className={`flex flex-col bg-slate-100 ${layout === "fill" ? "h-full min-h-0" : ""} ${className ?? ""}`}>
      {toolbar ? <div className="shrink-0 border-b border-slate-200 bg-white px-3 py-2">{toolbar}</div> : null}
      <div className={layout === "fill"
        ? "min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain px-3 py-3"
        : "space-y-2 px-3 py-3"}>
        {rows.length === 0 ? (
          <div className="rounded-lg border border-dashed border-slate-300 bg-white px-4 py-10 text-center text-sm text-slate-500">
            {emptyText ?? t("table.empty")}
          </div>
        ) : null}
        {rows.map((row, index) => {
          const key = rowKey(row, index);
          const selectableRow = !!selectable && (rowSelectable?.(row, index) ?? true);
          const checked = !!selectedKeys?.has(key);
          const highlighted = isRowHighlighted?.(row, index) ?? false;
          const selected = isRowSelected?.(row, index) ?? false;
          return (
            <article
              key={key}
              data-mobile-record-key={key}
              onClick={(event) => {
                if (isInteractiveTarget(event.target)) return;
                onRowClick?.(row, index);
              }}
              onDoubleClick={onRowDoubleClick ? (event) => {
                if (isInteractiveTarget(event.target)) return;
                onRowDoubleClick(row, index);
              } : undefined}
              className={`rounded-lg border px-3 py-2.5 shadow-sm transition ${
                selected
                  ? "border-blue-300 bg-blue-50/70"
                  : highlighted || checked
                    ? "border-blue-200 bg-blue-50/40"
                    : "border-slate-200 bg-white"
              }`}
            >
              <div className="flex items-start gap-2">
                {selectableRow ? (
                  <input
                    type="checkbox"
                    checked={checked}
                    aria-label={t("table.selectAll")}
                    onChange={(event) => onToggleRow?.(key, event.target.checked)}
                    className="mt-0.5 h-4 w-4 shrink-0 accent-blue-600"
                  />
                ) : null}
                <div className="min-w-0 flex-1 text-sm font-semibold text-slate-800">
                  {titleColumn ? (renderCell(titleColumn, row, index) ?? "-") : key}
                </div>
                {headlineColumn ? (
                  <div className="shrink-0 text-right text-sm font-semibold tabular-nums text-slate-800">
                    {renderCell(headlineColumn, row, index)}
                  </div>
                ) : null}
                {rowActions ? <div className="shrink-0">{rowActions(row, index)}</div> : null}
              </div>
              {fieldColumns.length > 0 ? (
                <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1.5">
                  {fieldColumns.map((column) => {
                    const value = renderCell(column, row, index);
                    if (value == null || value === "") return null;
                    return (
                      <div key={column.key} className="min-w-0">
                        <div className="text-[10px] text-slate-400">{column.label}</div>
                        <div className={`mt-0.5 truncate text-xs text-slate-700 ${column.align === "right" ? "tabular-nums" : ""}`}>
                          {value}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </article>
          );
        })}
        {summary ? <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2">{summary}</div> : null}
      </div>
      {footer ? <div className="shrink-0 border-t border-slate-200 bg-white px-3 py-2">{footer}</div> : null}
    </div>
  );
}

/**
 * 汇总行在手机卡片里的写法：把 `AdvancedDataTable` 的 `summaryRow.cells`
 * 按列 `label` 拆成「标签 + 数值」网格，避免表格底部那条横向汇总条在窄屏被挤断。
 */
export function MobileSummaryGrid<T>({
  summary,
  columns,
}: {
  summary: { cells: Readonly<Record<string, ReactNode | undefined>> };
  columns: AdvancedDataTableColumn<T>[];
}) {
  const items = columns
    .map((column) => ({ key: column.key, label: column.label, value: summary.cells[column.key] }))
    .filter((item) => item.value != null && item.value !== "");
  if (items.length === 0) return null;
  return (
    <div className="grid grid-cols-2 gap-x-3 gap-y-1.5">
      {items.map((item) => (
        <div key={item.key} className="min-w-0">
          <div className="text-[10px] text-slate-400">{item.label}</div>
          <div className="mt-0.5 truncate text-xs font-semibold tabular-nums text-slate-800">{item.value}</div>
        </div>
      ))}
    </div>
  );
}

/** 卡片上的按钮/输入框不触发整卡点击。 */
function isInteractiveTarget(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  return !!target.closest("button, a, input, select, textarea, [role='button']");
}
