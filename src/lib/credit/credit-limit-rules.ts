import { todayDateLocalYmd } from "@/lib/date-utils";

/** 存量额度的初始基线日期：与账单日规则一致，取一个足够早的固定日期。 */
export const CREDIT_CARD_CREDIT_LIMIT_INITIAL_DATE_YMD = "1900-01-01";

export type CreditLimitRuleView = {
  id?: string;
  accountId?: string;
  effectiveDate: string;
  /** null = 该时期无额度。 */
  creditLimit: number | null;
  isInitial: boolean;
};

export function creditLimitRuleKey(rule: CreditLimitRuleView) {
  return rule.id || rule.effectiveDate;
}

function sortedValidCreditLimitRules(rules: readonly CreditLimitRuleView[]) {
  return rules
    .filter((rule) => /^\d{4}-\d{2}-\d{2}$/.test(rule.effectiveDate))
    .sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate));
}

/** 按生效日期取「当前」生效的额度记录（未来生效的不参与）；规则为空时返回 null。 */
export function currentCreditLimitRuleFromRules(
  rules: readonly CreditLimitRuleView[],
): CreditLimitRuleView | null {
  const validRules = sortedValidCreditLimitRules(rules);
  if (validRules.length === 0) return null;

  const today = todayDateLocalYmd();
  let active: CreditLimitRuleView | null = null;
  for (const rule of validRules) {
    if (rule.effectiveDate > today) break;
    active = rule;
  }
  return active;
}

/** 截至某生效日（含）实际适用的额度记录。 */
export function creditLimitRuleAt(
  rules: readonly CreditLimitRuleView[],
  effectiveDate: string,
): CreditLimitRuleView | null {
  let result: CreditLimitRuleView | null = null;
  for (const rule of sortedValidCreditLimitRules(rules)) {
    if (rule.effectiveDate > effectiveDate) break;
    result = rule;
  }
  return result;
}
