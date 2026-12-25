import type { AmountFieldReferenceValues } from "@/lib/amount-field-expression";

/**
 * 批量编辑的行引用派生（内置能力）。
 *
 * 表达式里 `{列名}` 引用的就是**当前表格的数字列**：列标题是引用名，数值走列自己的
 * `filterNumber`（数字漏斗列的取数口径，与筛选/排序同一来源）。没有 `filterNumber` 的列
 * 不注册——文本列（股票代码 `000858`、日期串）按 Number() 解析会得出错误数字，宁缺毋滥。
 *
 * 新表格只要把它的 ADT 列数组传给批量编辑组件，数字列就自动成为可引用字段，
 * 不需要为每张表再写一套引用名。
 */
export type BatchReferenceColumn<Row = any> = {
  /** 列标题（引用名）。非字符串标题（ReactNode）跳过。 */
  label: unknown;
  /** 数字取数口径：数字漏斗列必填。 */
  filterNumber?: (row: Row) => number | null | undefined;
  /**
   * 公式引用取数口径（可选，缺省用 filterNumber）。
   * 用于「空值按 0 参与计算」这类与筛选口径不同的列：明细表的「流入 / 流出」两列
   * 筛选时只有一侧有值，但 `{流入}+{流出}` 这类公式需要另一侧按 0 参与。
   */
  referenceNumber?: (row: Row) => number | null | undefined;
};

function referencePicker<Row>(column: BatchReferenceColumn<Row>) {
  if (typeof column.referenceNumber === "function") return column.referenceNumber;
  if (typeof column.filterNumber === "function") return column.filterNumber;
  return null;
}

/** 表格数字列能提供的引用名（列标题），供提示文案展示。 */
export function batchReferenceNames<Row>(columns: readonly BatchReferenceColumn<Row>[]): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const column of columns) {
    if (!referencePicker(column)) continue;
    const name = typeof column.label === "string" ? column.label.trim() : "";
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

/** 某一行各数字列的引用值：列标题 → 数值（该行该列为空时是 null，引用它会让表达式求值失败）。 */
export function buildBatchReferenceValues<Row>(
  columns: readonly BatchReferenceColumn<Row>[],
  row: Row,
): AmountFieldReferenceValues {
  const values: AmountFieldReferenceValues = {};
  const seen = new Set<string>();
  for (const column of columns) {
    const pick = referencePicker(column);
    if (!pick) continue;
    const name = typeof column.label === "string" ? column.label.trim() : "";
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const value = pick(row);
    values[name] = typeof value === "number" && Number.isFinite(value) ? value : null;
  }
  return values;
}
