import { getInsuranceAction, getInsuranceProductName } from "@/lib/insurance/transaction";

type InsuranceDetailLike = {
  readonly source?: string | null;
  readonly insuranceAction?: string | null;
  readonly insuranceProductName?: string | null;
  readonly fundName?: string | null;
  readonly fundSubtype?: string | null;
  readonly note?: string | null;
  readonly categoryName?: string | null;
};

const INSURANCE_ACTION_LABELS: Record<string, string> = {
  premium: "保险续期",
  renewal: "保险续保",
  additional_premium: "追加保费",
  refund: "保险回款",
  dividend: "保险分红",
  maturity: "保险满期",
};

const INSURANCE_CASH_IN_CATEGORY = "保险回款";

export function getInsuranceDetailCategoryName(entry: InsuranceDetailLike) {
  if (entry.source !== "insurance") {
    return (entry.categoryName ?? "").trim();
  }
  const action = getInsuranceAction(entry);
  if (action === "refund") return INSURANCE_CASH_IN_CATEGORY;
  if (action === "dividend") return "保险分红";
  if (action === "maturity") return "保险满期金";
  return "保险支出";
}

export function getInsuranceDetailNote(entry: InsuranceDetailLike) {
  const rawNote = (entry.note ?? "").trim();
  if (entry.source !== "insurance") {
    return rawNote;
  }
  const action = getInsuranceAction(entry);
  const actionLabel = INSURANCE_ACTION_LABELS[action] ?? "保险续期";
  const taskPrefix = rawNote.includes("计划任务") ? "计划任务：" : "";
  const productName = getInsuranceProductName(entry);
  return productName ? `${taskPrefix}${actionLabel}：${productName}` : `${taskPrefix}${actionLabel}`;
}
