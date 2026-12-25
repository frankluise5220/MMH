import { evaluateArithmeticExpression } from "@/lib/arithmetic-expression";

/**
 * 金额表达式的行引用（内置能力，2026-12-14 用户裁定）。
 *
 * 表达式里 `{列名}` 引用的是**当前表格的数字列**（列标题即引用名），服务端或客户端
 * 按每一行自己的值逐行求值——「手续费填 {本金}*{手续费率}/100」就是对选中存单各算
 * 各的，不是一套统一数字。内置别名 流入/inflow、流出/outflow 供全部收支明细沿用；
 * 其余引用名由调用方按表格列派生（见 batch-column-references.ts），新表格零成本接入。
 */
export type AmountFieldReferenceValues = Record<string, number | null | undefined>;

const HALF_WIDTH_MAP: Record<string, string> = {
  "０": "0", "１": "1", "２": "2", "３": "3", "４": "4",
  "５": "5", "６": "6", "７": "7", "８": "8", "９": "9",
  "．": ".", "。": ".",
  "＋": "+", "－": "-", "＊": "*", "／": "/",
  "（": "(", "）": ")", "｛": "{", "｝": "}", "　": " ",
  // 中文标点下「{」可能被打成方头/空心括号：算式没有方括号语义，一并归一。
  "【": "{", "】": "}", "〖": "{", "〗": "}", "﹛": "{", "﹜": "}",
};

function normalizeAmountExpression(raw: string) {
  return raw
    .replace(/[０-９．。＋－＊／（）｛｝【】〖〗﹛﹜　]/g, (ch) => HALF_WIDTH_MAP[ch] ?? ch)
    .replace(/[,，￥¥%％\s]/g, "");
}

/** 内置别名：全部收支明细的既有口径（{流入}/{流出}），其余引用名按列标题精确匹配。 */
const BUILTIN_REFERENCE_ALIASES: Record<string, string> = {
  流入: "inflow",
  inflow: "inflow",
  流出: "outflow",
  outflow: "outflow",
};

function normalizeReferenceName(name: string) {
  const trimmed = name.trim();
  return BUILTIN_REFERENCE_ALIASES[trimmed] ?? BUILTIN_REFERENCE_ALIASES[trimmed.toLowerCase()] ?? trimmed;
}

function readReferenceValue(name: string, values: AmountFieldReferenceValues) {
  const trimmed = name.trim();
  const normalized = normalizeReferenceName(trimmed);
  // 引用名来自表格列标题：中文列叫「流入 / 流出」，英文列叫「Inflow / Outflow」，
  // 而内置别名把它们都归一成 inflow / outflow，所以几种写法都要能命中。
  const candidates = [normalized, trimmed];
  if (normalized === "inflow") candidates.push("流入");
  if (normalized === "outflow") candidates.push("流出");
  for (const key of candidates) {
    if (!(key in values)) continue;
    const value = values[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return null;
}

/**
 * `raw` 是否含 `{引用}`（CalcInput 用它决定「不在本地算、原样交给服务端逐行求值」）。
 * 宽松判定：任何非空 `{...}` 都算——引用名是否有效由求值方（服务端/按行列派生）裁决。
 */
export function hasAmountFieldReference(raw: string) {
  return /\{[^{}]+\}/.test(normalizeAmountExpression(raw));
}

export function evaluateAmountFieldExpression(
  raw: string,
  baseAmount: number,
  referenceValues?: AmountFieldReferenceValues,
) {
  let expression = normalizeAmountExpression(raw);
  if (!expression) return null;

  if (/^[+\-*/]/.test(expression)) {
    expression = `${Math.abs(Number(baseAmount) || 0)}${expression}`;
  }

  if (!referenceValues && /[{}]/.test(expression)) return null;

  let invalidReference = false;
  const resolved = expression.replace(/\{([^{}]*)\}/g, (_match, name: string) => {
    const value = referenceValues ? readReferenceValue(name, referenceValues) : null;
    if (value == null) {
      invalidReference = true;
      return "0";
    }
    return `(${Math.abs(value)})`;
  });

  if (invalidReference || /[{}]/.test(resolved) || !/^[\d.+\-*/()]+$/.test(resolved)) return null;

  const computed = evaluateArithmeticExpression(resolved);
  return typeof computed === "number" && Number.isFinite(computed) ? computed : null;
}
