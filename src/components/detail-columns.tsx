import { importPreviewFlowValue } from "@/lib/client/colors";
import type { AdvancedDataTableColumn } from "./AdvancedDataTable";
import { AccountDisplay } from "./AccountDisplay";
import { formatMoney, formatOptionalNumber } from "@/lib/format";

type ColumnSpec<T> = Pick<AdvancedDataTableColumn<T>, "key" | "label" | "width" | "minWidth" | "hideable">;

// Keep date keys separate from the cell renderer (editor, localized label or plain text).
export function dateRangeFields<T>(
  value: (row: T) => string | null | undefined,
  options: { trimFilter?: boolean; emptyFilter?: string; emptySort?: null | "" } = {},
) {
  return {
    filterKind: "dateRange" as const,
    filterText: (row: T) => (options.trimFilter ? value(row)?.trim() : value(row)) || options.emptyFilter || "",
    sortValue: (row: T) => value(row) || (options.emptySort === null ? null : ""),
  };
}

export function createDateColumn<T>(spec: ColumnSpec<T>, value: (row: T) => string | null | undefined): AdvancedDataTableColumn<T> {
  const text = (row: T) => value(row) ?? "";
  return {
    ...spec, ...dateRangeFields(text),
    render: (row) => <span className="tabular-nums text-slate-600">{text(row) || "-"}</span>,
  };
}

export function createEntryDateColumn<T extends { date: string }>(label: string): AdvancedDataTableColumn<T> {
  return {
    ...createDateColumn<T>({ key: "date", label, width: 100, minWidth: 80 }, (entry) => entry.date),
    render: (entry) => <span className="tabular-nums text-slate-700">{entry.date}</span>,
  };
}

export function previewFlowFields<T extends { item: Parameters<typeof importPreviewFlowValue>[0] }>(side: "inflow" | "outflow") {
  return numberRangeFields((row: T) => importPreviewFlowValue(row.item, side), "signed", { digits: 2 });
}

export function numberRangeFields<T>(
  value: (row: T) => number | null | undefined,
  filter: "signed" | "absolute" = "signed",
  options: { digits?: number; emptySort?: 0 | null } = {},
) {
  return {
    filterKind: "numberRange" as const,
    filterText: (row: T) => {
      const amount = value(row);
      if (options.digits != null) return formatOptionalNumber(amount, options.digits);
      return amount == null ? null : String(amount);
    },
    filterNumber: (row: T) => {
      const amount = value(row);
      if (amount == null) return null;
      return filter === "absolute" ? Math.abs(amount) : amount;
    },
    sortValue: (row: T) => value(row) ?? (options.emptySort === null ? null : 0),
  };
}

export function createRateColumn<T>(spec: ColumnSpec<T>, value: (row: T) => number | null | undefined): AdvancedDataTableColumn<T> {
  return {
    ...spec, align: "right", ...numberRangeFields(value),
    render: (row) => {
      const rate = value(row);
      return <span className="tabular-nums text-slate-600">{rate == null ? "-" : `${rate}%`}</span>;
    },
  };
}

export function createAmountColumn<T>(
  spec: ColumnSpec<T>,
  value: (row: T) => number | null | undefined,
  options: {
    className?: string | ((amount: number) => string);
    visible?: (amount: number) => boolean;
    filterNumber?: (row: T) => number | null;
    filterText?: (row: T) => string | null;
  } = {},
): AdvancedDataTableColumn<T> {
  const { className = "font-semibold tabular-nums text-slate-700", visible, ...filters } = options;
  return {
    ...spec, align: "right", ...numberRangeFields(value), ...filters,
    render: (row) => {
      const amount = value(row);
      if (amount == null || (visible && !visible(amount))) return <span className="tabular-nums text-slate-400">-</span>;
      return <span className={typeof className === "function" ? className(amount) : className}>{formatMoney(amount)}</span>;
    },
  };
}

export function createTextColumn<T>(spec: ColumnSpec<T>, text: (row: T) => string, className: string): AdvancedDataTableColumn<T> {
  return {
    ...spec, filterText: text, filterSearchText: text, sortValue: text,
    render: (row) => {
      const label = text(row);
      return <span className={className} title={label}>{label || "-"}</span>;
    },
  };
}

export function createCashAccountColumn<T extends { cashAccountLabel: string; cashAccountTitle?: string | null }>(
  label: string,
): AdvancedDataTableColumn<T> {
  const text = (row: T) => row.cashAccountLabel;
  return {
    key: "cashAccount", label, width: 150, minWidth: 100, hideable: true,
    filterText: text, filterSearchText: text, sortValue: text,
    render: (row) => <AccountDisplay mode="table" className="text-slate-600" display={{ label: text(row) || "-", title: row.cashAccountTitle }} />,
  };
}
