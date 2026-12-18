import { toNumber } from "@/lib/date-utils";

export type InsuranceAction =
  | "premium"
  | "renewal"
  | "additional_premium"
  | "refund"
  | "dividend"
  | "maturity";

/** 保险窗口的页签动作：buy = 投保（新建保单），其余对应一笔保险流水动作。 */
export type InsuranceFormAction = "buy" | InsuranceAction;

export const INSURANCE_FORM_ACTIONS: readonly InsuranceFormAction[] = [
  "buy",
  "premium",
  "renewal",
  "additional_premium",
  "refund",
  "dividend",
  "maturity",
];

/** 按「产品类型」给出的可用操作；未列出的类型（含 other / 空）不限制，避免分类不明时把操作藏掉。 */
const PRODUCT_TYPE_ACTIONS: Record<string, InsuranceFormAction[]> = {
  // 保障型：到期/身故赔的是保额，不是现金价值满期给付；只能续期/续保缴费或退保。
  critical_illness: ["buy", "premium", "renewal", "refund"],
  medical: ["buy", "premium", "renewal", "refund"],
  accident: ["buy", "premium", "renewal", "refund"],
  term_life: ["buy", "premium", "renewal", "refund"],
  savings: ["buy", "premium", "refund", "maturity"],
  // 年金险可能是分红型（如「年金保险（分红型）」），分红页签保留。
  annuity: ["buy", "premium", "additional_premium", "refund", "dividend", "maturity"],
  dividend: ["buy", "premium", "refund", "dividend", "maturity"],
  universal: ["buy", "premium", "additional_premium", "refund", "maturity"],
  investment_linked: ["buy", "premium", "additional_premium", "refund", "maturity"],
  // 终身寿险没有「满期」，但可能是分红型；分红页签保留，避免把分红型终身寿误挡掉。
  whole_life: ["buy", "premium", "refund", "dividend"],
};

export type InsuranceProductTraits = {
  productType?: string | null;
  /** 仅用于展示口径（余额/现金价值/保额），不参与操作权限判定。 */
  accountingType?: string | null;
  /** 仅用于展示口径，不参与操作权限判定。 */
  cashValueEnabled?: boolean | null;
};

/**
 * 操作权限的唯一真源是「产品类型」。
 * 「显示口径」和「是否有现金价值」是展示字段，若拿它们一起判定会出现
 * 同一张保单两处规则打架（例如产品类型是储蓄型、显示口径误选保障型），
 * 所以这里刻意不读取它们；分类缺失或为「其他」时放行全部操作。
 */
export function getInsuranceAllowedActions(
  traits: InsuranceProductTraits,
): InsuranceFormAction[] {
  const productType = String(traits.productType ?? "").trim();
  const actions = PRODUCT_TYPE_ACTIONS[productType];
  return actions ? [...actions] : [...INSURANCE_FORM_ACTIONS];
}

export function isInsuranceActionAllowedForProduct(
  action: InsuranceFormAction | string,
  traits: InsuranceProductTraits,
) {
  return (getInsuranceAllowedActions(traits) as string[]).includes(action);
}

/** 当前页签被保单类型禁止时，按页签顺序就近落到允许的页签（优先往前找）。 */
export function nearestAllowedInsuranceAction(
  current: InsuranceFormAction,
  allowed: readonly InsuranceFormAction[],
): InsuranceFormAction {
  if (allowed.includes(current)) return current;
  const index = INSURANCE_FORM_ACTIONS.indexOf(current);
  for (let distance = 1; distance < INSURANCE_FORM_ACTIONS.length; distance++) {
    const before = INSURANCE_FORM_ACTIONS[index - distance];
    if (before && allowed.includes(before)) return before;
    const after = INSURANCE_FORM_ACTIONS[index + distance];
    if (after && allowed.includes(after)) return after;
  }
  return allowed[0] ?? "buy";
}

type InsuranceEntryLike = {
  readonly source?: string | null;
  readonly action?: string | null;
  readonly insuranceAction?: string | null;
  readonly insuranceProductName?: string | null;
  readonly fundSubtype?: string | null;
  readonly fundName?: string | null;
};

type InsuranceAmountEntryLike = InsuranceEntryLike & {
  readonly amount?: unknown;
};

export function isInsuranceEntry(entry: InsuranceEntryLike) {
  return entry.source === "insurance";
}

/** 资金流入现金账户的保险动作：退保、分红、满期给付。 */
export function isInsuranceCashInAction(action: InsuranceAction | string | null | undefined) {
  return action === "refund" || action === "dividend" || action === "maturity";
}

export function getInsuranceAction(entry: InsuranceEntryLike): InsuranceAction {
  if (entry.action === "refund") return "refund";
  if (entry.action === "dividend") return "dividend";
  if (entry.action === "maturity") return "maturity";
  if (entry.action === "additional_premium") return "additional_premium";
  if (entry.action === "renewal") return "renewal";
  if (entry.action === "premium") return "premium";
  if (entry.insuranceAction === "refund") return "refund";
  if (entry.insuranceAction === "dividend") return "dividend";
  if (entry.insuranceAction === "maturity") return "maturity";
  if (entry.insuranceAction === "additional_premium") return "additional_premium";
  if (entry.insuranceAction === "renewal") return "renewal";
  if (entry.insuranceAction === "premium") return "premium";
  return entry.fundSubtype === "redeem" || entry.fundSubtype === "switch_out"
    ? "refund"
    : "premium";
}

export function normalizeInsuranceAction(value: unknown, fallback: InsuranceAction = "premium"): InsuranceAction {
  const raw = String(value ?? "").trim();
  if (raw === "refund") return "refund";
  if (raw === "dividend") return "dividend";
  if (raw === "maturity") return "maturity";
  if (raw === "additional_premium") return "additional_premium";
  if (raw === "renewal") return "renewal";
  if (raw === "premium") return "premium";
  return fallback;
}

export function isInsuranceRefund(entry: InsuranceEntryLike) {
  return getInsuranceAction(entry) === "refund";
}

export function isInsuranceCashInEntry(entry: InsuranceEntryLike) {
  return isInsuranceCashInAction(getInsuranceAction(entry));
}

/**
 * 现金价值变化：
 * - 缴费（续期/续保/追加保费）：+金额
 * - 退保：-金额
 * - 满期：-金额（保单结束，给付从现金价值里出）
 * - 分红：0（现金分红进入资金账户，不增加也不减少现金价值）
 */
export function insuranceCashValueDelta(entry: InsuranceAmountEntryLike) {
  const action = getInsuranceAction(entry);
  if (action === "dividend") return 0;
  const amount = Math.abs(toNumber(entry.amount));
  return action === "refund" || action === "maturity" ? -amount : amount;
}

export function getInsuranceProductName(entry: InsuranceEntryLike) {
  return (entry.insuranceProductName ?? entry.fundName ?? "").trim();
}
