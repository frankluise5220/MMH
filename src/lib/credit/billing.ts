import { addDaysUtc, clampDay, startOfDayUtc, toNumber } from "@/lib/date-utils";
import { TransactionType, type Prisma } from "@prisma/client";
import {
  CREDIT_CARD_MAX_REPAYMENT_OFFSET_DAYS,
  CREDIT_CARD_MONTH_END_BILLING_DAY,
} from "@/lib/credit/rules";

export {
  CREDIT_CARD_MAX_REPAYMENT_OFFSET_DAYS,
  CREDIT_CARD_MONTH_END_BILLING_DAY,
} from "@/lib/credit/rules";

export type CreditBillSummary = {
  month: string;
  start: Date;
  end: Date;
  due: Date | null;
  bill: number;
  paid: number;
  remain: number;
  overpaid: number;
  expenseAbs: number;
  income: number;
  isCurrentCycle: boolean;
};

type CreditBillCascadeRow = {
  month: string;
  bill: number;
  billDelta?: number;
  paid: number;
};

type CreditBillOverrideInput = {
  statementMonth?: string | null;
  amount: number;
};

type CreditBillCumulative = {
  cumulativeRemain: number;
  cumulativeOverpaid: number;
};

/** 计算账单带符号流水所需的最小字段（客户端明细行也能直接传）。 */
export type CreditBillFlowRow = {
  accountId?: string | null;
  toAccountId?: string | null;
  amount?: unknown;
  /** 交易类型：券包抵扣只随转账进入卡侧全额。 */
  type?: string | null;
  source?: string | null;
  /** 券 / 包抵扣金额：转账到卡时卡侧应按「实付 + 券包」入账。 */
  voucherAmount?: unknown;
};

/**
 * 带符号口径只认「哪一侧是卡 + 金额」，不读日期/类型，
 * 因此不要再给这里加 `date: Date` 之类的字段：明细行的日期是 `string`，
 * 加了会让 `DetailEntry` 失去可赋值性（TS2345）。
 */
type CreditBillFlowEntry = CreditBillFlowRow;

type CreditCardCyclePersistRow = {
  statementMonth: string;
  periodStart: Date;
  periodEnd: Date;
  dueDate: Date | null;
  expenseAbs: number;
  income: number;
  paid: number;
  rawBill: number;
  effectiveBill: number;
  cumulativeRemain: number;
  cumulativeOverpaid: number;
  isCurrentCycle: boolean;
  isLocked: boolean;
  lockSource: string | null;
};

export type CreditCardBillingDayRule = {
  effectiveDate: Date;
  billingDay: number;
  /**
   * 固定还款日（1-31）。银行改账单日时还款日通常一起改，所以还款日跟着
   * 同一条生效日期的记录走；为空表示这条记录不覆盖还款日，回退账户级设置。
   */
  repaymentDay?: number | null;
  /** 「账单日后 N 天」的 N；与 repaymentDay 互斥（同时存在时按 offset 生效）。 */
  repaymentOffsetDays?: number | null;
};

/**
 * Whether transactions dated exactly on the billing day belong to the current
 * statement ("current", the cycle ends on the billing day) or the next one
 * ("next", the cycle ends the day before the billing day). Per-credit-card
 * setting (Account.billingDayTxPeriod), institution-synced.
 */
export type BillingDayTxPeriod = "current" | "next";

export function normalizeBillingDayTxPeriod(value: unknown): BillingDayTxPeriod {
  return String(value ?? "").trim() === "next" ? "next" : "current";
}

type CreditBillCycleDefinition = {
  start: Date;
  end: Date;
  due: Date | null;
  today: Date;
  isCurrentCycle: boolean;
  billingDay: number;
};

export const CREDIT_CARD_BILLING_DAY_INITIAL_DATE = new Date(Date.UTC(1900, 0, 1));

export const CREDIT_CARD_MANUAL_CYCLE_LOCK_SOURCE = "manual_cycle";
export const CREDIT_CARD_STATEMENT_IMPORT_CYCLE_LOCK_SOURCE = "statement_import";

export function hasCreditCardCycleLockSource(
  lockSource: string | null | undefined,
  source: string,
) {
  return String(lockSource ?? "")
    .split(",")
    .map((item) => item.trim())
    .includes(source);
}

export function mergeCreditCardCycleLockSources(
  ...sources: Array<string | null | undefined>
) {
  const merged = new Set<string>();
  for (const source of sources) {
    for (const item of String(source ?? "").split(",")) {
      const normalized = item.trim();
      if (normalized) merged.add(normalized);
    }
  }
  return merged.size > 0 ? Array.from(merged).join(",") : null;
}

function roundMoney(value: number) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function nextCreditBillStatementMonth(statementMonth: string) {
  const match = statementMonth.match(/^(\d{4})-(\d{2})$/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (!Number.isFinite(year) || !Number.isFinite(month) || month < 1 || month > 12) return null;
  const nextDate = new Date(Date.UTC(year, month, 1));
  return `${nextDate.getUTCFullYear()}-${String(nextDate.getUTCMonth() + 1).padStart(2, "0")}`;
}

function paidFromNextCycleIncome(
  statementMonth: string,
  incomeByMonth: ReadonlyMap<string, number>,
) {
  const nextMonth = nextCreditBillStatementMonth(statementMonth);
  return nextMonth ? incomeByMonth.get(nextMonth) ?? 0 : 0;
}

export function applyNextCyclePaidToCreditBillSummaries<T extends { month: string; income: number }>(
  summaries: readonly T[],
) {
  const incomeByMonth = new Map(summaries.map((summary) => [summary.month, summary.income]));
  return summaries.map((summary) => ({
    ...summary,
    paid: paidFromNextCycleIncome(summary.month, incomeByMonth),
  }));
}

export function creditBillUnpaidAmount(row: { effectiveBill?: unknown; paid?: unknown }) {
  return Math.max(0, roundMoney(toNumber(row.effectiveBill) - toNumber(row.paid)));
}

export function isCreditBillSettled(row: { isCurrentCycle?: boolean; effectiveBill?: unknown; paid?: unknown }) {
  const effectiveBill = toNumber(row.effectiveBill);
  if (row.isCurrentCycle || effectiveBill <= 0) return false;
  return roundMoney(toNumber(row.paid)) + 0.005 >= roundMoney(effectiveBill);
}

export function creditCardDisplayBalanceFromCurrentCycle(
  cycle: { effectiveBill?: unknown; cumulativeRemain?: unknown; cumulativeOverpaid?: unknown } | null | undefined,
  fallback = 0,
) {
  if (!cycle) return fallback;
  if (cycle.effectiveBill != null) return toNumber(cycle.effectiveBill);
  return toNumber(cycle.cumulativeRemain) - toNumber(cycle.cumulativeOverpaid);
}

export function signedCreditBillAmountFromCardSide(
  entry: CreditBillFlowEntry,
  billAccountIdSet: ReadonlySet<string>,
) {
  const fromBillAccount = billAccountIdSet.has(entry.accountId ?? "");
  const toBillAccount = billAccountIdSet.has(entry.toAccountId ?? "");
  if (fromBillAccount && toBillAccount) return 0;
  // 券 / 包抵扣的收入腿（source=voucher）是主转账的内部平衡分录：券包金额已经
  // 算在转入这张卡的那一笔转账上（见下面的 toBillAccount 分支），这里跳过，
  // 否则卡侧流入会多出一次（2026-12-03 用户口径）。
  if (String(entry.source ?? "") === "voucher") return null;
  const amount = toNumber(entry.amount);
  if (fromBillAccount) return amount;
  /**
   * 卡是收款方（还款、亲属卡退款、消费退款）时，钱一定是流进这张卡的**流入**，
   * 不能按 `-amount` 反推：还款行的 `amount` 是负数（钱从付款账户出去），
   * 退款行（`source=liability_collect_in` 等）却是正数，`-amount` 会把退款算成流出，
   * 于是「账单统计・流出」比明细的流出列多出一笔（2026-11-16 报障：差 19.01）。
   * 明细行金额本身就是按侧别取绝对值的，两边口径必须一致。
   */
  if (toBillAccount) {
    // 转账还卡用了券 / 包：卡实际收到「实付 + 券包」，账单与明细都按全额显示。
    const voucher = entry.type === TransactionType.transfer
      ? Math.abs(toNumber(entry.voucherAmount ?? 0))
      : 0;
    return Math.abs(amount) + voucher;
  }
  return null;
}

/**
 * Credit-card expense and income rows are grouped by their posting date when
 * available. Other bill flows, such as transfers and investments, keep using
 * their business date because they normally do not have a posting date.
 */
export function creditBillEffectiveDate(entry: {
  type?: string | null;
  date?: Date | null;
  postedAt?: Date | null;
}) {
  if (
    (entry.type === TransactionType.expense || entry.type === TransactionType.income) &&
    entry.postedAt
  ) {
    return entry.postedAt;
  }
  return entry.date ?? null;
}

/**
 * Build the Prisma date predicate used by credit-bill cycle queries. Prisma
 * cannot express a per-row COALESCE in a normal date filter, so expense and
 * income rows are split into posted-date and legacy date-fallback branches.
 */
export function creditBillDateRangeWhere(
  start: Date,
  endExclusive: Date,
): Prisma.TxRecordWhereInput {
  const postedDateTypes = [TransactionType.expense, TransactionType.income];
  const dateRange = { gte: start, lt: endExclusive };
  return {
    OR: [
      { type: { in: postedDateTypes }, postedAt: dateRange },
      { type: { in: postedDateTypes }, postedAt: null, date: dateRange },
      { type: { notIn: postedDateTypes }, date: dateRange },
    ],
  };
}

/**
 * Classify a credit-bill flow row into the display side (outflow vs inflow)
 * from the signed cash-flow amount on the credit-card side. Transaction type
 * describes business classification only; it must not override direction.
 *
 * Outflow = negative amount on the card side.
 * Inflow = positive amount on the card side, including repayments, refunds,
 * income, and transfers into the card.
 *
 * Returns "outflow" | "inflow" | null (null = skip, e.g. internal transfer).
 */
export function classifyCreditBillFlowSide(
  entry: CreditBillFlowEntry,
  billAccountIdSet: ReadonlySet<string>,
): "outflow" | "inflow" | null {
  const signedAmount = signedCreditBillAmountFromCardSide(entry, billAccountIdSet);
  if (signedAmount == null || signedAmount === 0) return null;
  return signedAmount < 0 ? "outflow" : "inflow";
}

export function summarizeCreditBillSignedFlows(
  entries: readonly CreditBillFlowEntry[],
  billAccountIdSet: ReadonlySet<string>,
) {
  let expenseAbs = 0;
  let income = 0;
  for (const entry of entries) {
    const side = classifyCreditBillFlowSide(entry, billAccountIdSet);
    if (!side) continue;
    const signedAmount = signedCreditBillAmountFromCardSide(entry, billAccountIdSet);
    if (signedAmount == null) continue;
    const abs = Math.abs(signedAmount);
    if (side === "outflow") expenseAbs += abs;
    else income += abs;
  }
  const roundedExpenseAbs = roundMoney(expenseAbs);
  const roundedIncome = roundMoney(income);
  return {
    expenseAbs: roundedExpenseAbs,
    income: roundedIncome,
    bill: roundMoney(roundedExpenseAbs - roundedIncome),
  };
}

function parseStatementMonth(statementMonth: string) {
  const match = statementMonth.match(/^(\d{4})-(\d{2})$/);
  if (!match) return null;
  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  if (!Number.isFinite(year) || !Number.isFinite(monthIndex) || monthIndex < 0 || monthIndex > 11) return null;
  return { year, monthIndex };
}

function monthKey(year: number, monthIndex: number) {
  const d = new Date(Date.UTC(year, monthIndex, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

function compareMonth(a: string, b: string) {
  return a.localeCompare(b);
}

function statementDateForMonth(year: number, monthIndex: number, billingDay: number) {
  return new Date(Date.UTC(year, monthIndex, clampDay(year, monthIndex, Math.trunc(billingDay))));
}

/**
 * Cycle end date for a statement month. With txPeriod="next" the cycle closes
 * one day before the actual statement date, so statement-day transactions fall
 * into the next cycle even when the statement day is clamped to month-end.
 */
function cycleEndForMonth(year: number, monthIndex: number, billingDay: number, txPeriod: BillingDayTxPeriod) {
  const statementDate = statementDateForMonth(year, monthIndex, billingDay);
  return txPeriod === "next" ? addDaysUtc(statementDate, -1) : statementDate;
}

function isCreditCardMonthEndDate(date: Date) {
  const normalized = startOfDayUtc(date);
  const nextDay = addDaysUtc(normalized, 1);
  return nextDay.getUTCDate() === 1;
}

export function creditCardBillingDayFromCycleEndDate(date: Date) {
  return isCreditCardMonthEndDate(date)
    ? CREDIT_CARD_MONTH_END_BILLING_DAY
    : startOfDayUtc(date).getUTCDate();
}

export function creditCardCycleEndDateForStatementMonth(
  year: number,
  monthIndex: number,
  billingDay: number,
  billingDayTxPeriod?: BillingDayTxPeriod | null,
) {
  return cycleEndForMonth(
    year,
    monthIndex,
    billingDay,
    normalizeBillingDayTxPeriod(billingDayTxPeriod),
  );
}

/**
 * 一条账单周期的结束日必须落在它自己的账单月里。
 *
 * 账单月 M 的周期按账单日在 M 月内结束（账单日为 31/月末时取该月最后一天）；
 * `billingDayTxPeriod = "next"` 只是提前一天，所以只有「账单日为 1 号」时结束日
 * 会落在上个月最后一天。结束日跑到别的月份，意味着这条周期的日期属于邻月账单：
 * 邻月被重复覆盖，本月却没有任何周期能覆盖自己的流水（用户看到的正是
 * 「2017-06 = 05.01 ~ 05.31、2017-07 = 06.01 ~ 07.31」这种两月一期）。
 */
export function isCreditCyclePeriodInStatementMonth(params: {
  statementMonth: string;
  periodEnd: Date | string | null | undefined;
  billingDayTxPeriod?: BillingDayTxPeriod | null;
}) {
  const parsed = parseStatementMonth(params.statementMonth);
  if (!parsed || params.periodEnd == null) return false;
  const raw = params.periodEnd instanceof Date ? params.periodEnd : new Date(params.periodEnd);
  if (Number.isNaN(raw.getTime())) return false;
  const end = startOfDayUtc(raw);
  const firstDay = new Date(Date.UTC(parsed.year, parsed.monthIndex, 1));
  const lastDay = new Date(Date.UTC(parsed.year, parsed.monthIndex + 1, 0));
  const previousMonthLastDay = new Date(Date.UTC(parsed.year, parsed.monthIndex, 0));
  if (end >= firstDay && end <= lastDay) return true;
  return (
    normalizeBillingDayTxPeriod(params.billingDayTxPeriod) === "next" &&
    end.getTime() === previousMonthLastDay.getTime()
  );
}

/**
 * 从持久化的账单周期里挑出「自洽」的那些，其余交给账单日规则重算。
 *
 * 判定分两步，按账单月升序逐条进行：
 * 1. 结束日必须落在自己的账单月（见 `isCreditCyclePeriodInStatementMonth`）；
 * 2. 与上一条**相邻月份**的周期必须首尾相接（本期开始 = 上期结束 + 1 天），并且
 *    上一条的结束日本身可信。否则说明上一条周期的结束日被写坏、本条是顺着那个
 *    坏日期推出来的，必须一起重算。
 *
 * 手工改期与对账单导入仍然有效：只要它们落在自己的账单月并且接得上上一期，
 * 就会被保留（这正是用户手工修正账单周期的用途）。
 */
export function selectConsistentPersistedCycles<T extends {
  statementMonth: string;
  periodStart: Date | string;
  periodEnd: Date | string;
}>(cycles: readonly T[], billingDayTxPeriod?: BillingDayTxPeriod | null) {
  const sorted = cycles
    .filter((cycle) => /^\d{4}-\d{2}$/.test(cycle.statementMonth))
    .slice()
    .sort((a, b) => a.statementMonth.localeCompare(b.statementMonth));
  const accepted: T[] = [];
  const rejected: T[] = [];
  const rejectedMonths = new Set<string>();
  let previousMonth: string | null = null;
  let previousEnd: Date | null = null;
  let previousEndTrusted = false;

  for (const cycle of sorted) {
    const start = startOfDayUtc(cycle.periodStart instanceof Date ? cycle.periodStart : new Date(cycle.periodStart));
    const end = startOfDayUtc(cycle.periodEnd instanceof Date ? cycle.periodEnd : new Date(cycle.periodEnd));
    const validDates = !Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime()) && start <= end;
    const endInStatementMonth = validDates && isCreditCyclePeriodInStatementMonth({
      statementMonth: cycle.statementMonth,
      periodEnd: end,
      billingDayTxPeriod,
    });
    const afterPreviousMonth = previousMonth != null
      && nextCreditBillStatementMonth(previousMonth) === cycle.statementMonth;
    // 相邻月份的周期必须首尾相接；上一期的结束日已经不可信时，本期的开始日就是
    // 从那个坏日期推出来的，同样不能采纳（否则会把邻月的区间重复覆盖一遍）。
    const contiguous = !afterPreviousMonth
      || (
        previousEnd != null
        && previousEndTrusted
        && start.getTime() === addDaysUtc(previousEnd, 1).getTime()
      );

    previousMonth = cycle.statementMonth;
    previousEnd = end;
    previousEndTrusted = endInStatementMonth;

    if (!endInStatementMonth || !contiguous) {
      rejectedMonths.add(cycle.statementMonth);
      rejected.push(cycle);
      continue;
    }
    accepted.push(cycle);
  }

  return { accepted, rejected, rejectedMonths };
}

function normalizeCreditCardRepaymentOffsetDays(value: unknown) {
  if (value == null || String(value).trim() === "") return null;
  const days = Number(value);
  return Number.isInteger(days) && days >= 0 && days <= CREDIT_CARD_MAX_REPAYMENT_OFFSET_DAYS ? days : null;
}

export function creditCardStatementDateForMonth(year: number, monthIndex: number, billingDay: number) {
  return statementDateForMonth(year, monthIndex, billingDay);
}

export function creditCardDueDateForStatementMonth(params: {
  year: number;
  monthIndex: number;
  billingDay: number;
  repaymentDay?: number | null;
  repaymentOffsetDays?: number | null;
}) {
  const offsetDays = normalizeCreditCardRepaymentOffsetDays(params.repaymentOffsetDays);
  if (offsetDays != null) {
    return addDaysUtc(creditCardStatementDateForMonth(params.year, params.monthIndex, params.billingDay), offsetDays);
  }
  const repaymentDay = params.repaymentDay;
  if (!repaymentDay || repaymentDay < 1) return null;
  const dueMonthOffset = repaymentDay <= params.billingDay ? 1 : 0;
  const dueMonth = params.monthIndex + dueMonthOffset;
  const dueYear = params.year + Math.floor(dueMonth / 12);
  const dueMonthNorm = ((dueMonth % 12) + 12) % 12;
  return new Date(Date.UTC(dueYear, dueMonthNorm, clampDay(dueYear, dueMonthNorm, repaymentDay)));
}

function dueForCycle(
  year: number,
  monthIndex: number,
  billingDay: number,
  repaymentDay: number | null | undefined,
  repaymentOffsetDays?: number | null,
) {
  return creditCardDueDateForStatementMonth({
    year,
    monthIndex,
    billingDay,
    repaymentDay,
    repaymentOffsetDays,
  });
}

function normalizeRuleRepaymentDay(value: unknown) {
  if (value == null || String(value).trim() === "") return null;
  const day = Number(value);
  return Number.isInteger(day) && day >= 1 && day <= 31 ? day : null;
}

/**
 * 一条账单日记录自带的还款日口径（固定日 / 账单日后 N 天）；没写返回 null，
 * 由调用方沿用之前最近一条写了还款日的记录。
 */
function writtenRuleRepayment(
  rule: { repaymentDay?: number | null; repaymentOffsetDays?: number | null },
) {
  const offsetDays = normalizeCreditCardRepaymentOffsetDays(rule.repaymentOffsetDays);
  if (offsetDays != null) return { repaymentDay: null, repaymentOffsetDays: offsetDays };
  const repaymentDay = normalizeRuleRepaymentDay(rule.repaymentDay);
  if (repaymentDay != null) return { repaymentDay, repaymentOffsetDays: null };
  return null;
}

function normalizeBillingDayRules(rules: readonly CreditCardBillingDayRule[], fallbackBillingDay?: number | null) {
  const validRules = rules
    .map((rule) => ({
      effectiveDate: startOfDayUtc(rule.effectiveDate),
      billingDay: Math.trunc(rule.billingDay),
      repaymentDay: normalizeRuleRepaymentDay(rule.repaymentDay),
      repaymentOffsetDays: normalizeCreditCardRepaymentOffsetDays(rule.repaymentOffsetDays),
    }))
    .filter((rule) => Number.isFinite(rule.billingDay) && rule.billingDay >= 1 && rule.billingDay <= 31)
    .sort((a, b) => a.effectiveDate.getTime() - b.effectiveDate.getTime());

  if (validRules.length === 0 && fallbackBillingDay) {
    return [{
      effectiveDate: new Date(Date.UTC(1900, 0, 1)),
      billingDay: fallbackBillingDay,
      repaymentDay: null,
      repaymentOffsetDays: null,
    }];
  }
  return validRules;
}

export function billingDayAtDate(
  rules: readonly CreditCardBillingDayRule[],
  date: Date,
  fallbackBillingDay?: number | null,
) {
  const normalized = normalizeBillingDayRules(rules, fallbackBillingDay);
  if (normalized.length === 0) return null;
  const target = startOfDayUtc(date).getTime();
  let active = normalized[0]!;
  for (const rule of normalized) {
    if (rule.effectiveDate.getTime() > target) break;
    active = rule;
  }
  return active.billingDay;
}

export function cycleForStatementMonth(
  statementMonth: string,
  billingDay: number,
  repaymentDay: number | null | undefined,
  now: Date,
  billingDayTxPeriod?: BillingDayTxPeriod | null,
  repaymentOffsetDays?: number | null,
): CreditBillCycleDefinition | null {
  const parsed = parseStatementMonth(statementMonth);
  if (!parsed) return null;
  const txPeriod = normalizeBillingDayTxPeriod(billingDayTxPeriod);
  const end = creditCardCycleEndDateForStatementMonth(parsed.year, parsed.monthIndex, billingDay, txPeriod);
  const previousEnd = creditCardCycleEndDateForStatementMonth(parsed.year, parsed.monthIndex - 1, billingDay, txPeriod);
  const start = addDaysUtc(previousEnd, 1);
  const today = startOfDayUtc(now);
  const isCurrentCycle = today.getTime() >= start.getTime() && today.getTime() < addDaysUtc(end, 1).getTime();
  const due = dueForCycle(parsed.year, parsed.monthIndex, billingDay, repaymentDay, repaymentOffsetDays);

  return { start, end, due, today, isCurrentCycle, billingDay };
}

export function buildCreditBillCycleDefinitionsFromBillingDayRules(params: {
  months: string[];
  billingDayRules: readonly CreditCardBillingDayRule[];
  repaymentDay?: number | null;
  repaymentOffsetDays?: number | null;
  now: Date;
  fallbackBillingDay?: number | null;
  billingDayTxPeriod?: BillingDayTxPeriod | null;
}) {
  const sortedMonths = Array.from(new Set(params.months)).sort(compareMonth);
  const rules = normalizeBillingDayRules(params.billingDayRules, params.fallbackBillingDay);
  const txPeriod = normalizeBillingDayTxPeriod(params.billingDayTxPeriod);
  const definitions = new Map<string, CreditBillCycleDefinition>();
  if (sortedMonths.length === 0 || rules.length === 0) return definitions;

  const first = parseStatementMonth(sortedMonths[0]!);
  const last = parseStatementMonth(sortedMonths[sortedMonths.length - 1]!);
  if (!first || !last) return definitions;

  const firstMonthIndex = first.year * 12 + first.monthIndex;
  const lastMonthIndex = last.year * 12 + last.monthIndex;
  // 每条规则实际生效的还款日：本行没写就沿用之前最近一条写了的记录；
  // 整段历史都没写过时，才回退 params（调用方读规则表后不再传账户列）。
  const fallbackRepayment = {
    repaymentDay: normalizeRuleRepaymentDay(params.repaymentDay),
    repaymentOffsetDays: normalizeCreditCardRepaymentOffsetDays(params.repaymentOffsetDays),
  };
  const effectiveRepayments: Array<{ repaymentDay: number | null; repaymentOffsetDays: number | null }> = [];
  let lastWrittenRepayment: { repaymentDay: number | null; repaymentOffsetDays: number | null } | null = null;
  for (const rule of rules) {
    const written = writtenRuleRepayment(rule);
    if (written) lastWrittenRepayment = written;
    effectiveRepayments.push(lastWrittenRepayment ?? fallbackRepayment);
  }
  let activeRuleIndex = 0;
  let previousEnd: Date | null = null;
  const today = startOfDayUtc(params.now);

  for (let monthIndexAbs = firstMonthIndex - 1; monthIndexAbs <= lastMonthIndex; monthIndexAbs++) {
    const year = Math.floor(monthIndexAbs / 12);
    const monthIndex = monthIndexAbs % 12;
    const statementMonth = monthKey(year, monthIndex);
    let activeRule = rules[activeRuleIndex]!;
    let end = cycleEndForMonth(year, monthIndex, activeRule.billingDay, txPeriod);

    while (activeRuleIndex + 1 < rules.length) {
      const nextRule = rules[activeRuleIndex + 1]!;
      if (nextRule.effectiveDate.getTime() > end.getTime()) break;
      const nextEnd = cycleEndForMonth(year, monthIndex, nextRule.billingDay, txPeriod);
      if (nextEnd.getTime() < nextRule.effectiveDate.getTime()) break;
      activeRuleIndex += 1;
      activeRule = nextRule;
      end = nextEnd;
    }

    const start = previousEnd ? addDaysUtc(previousEnd, 1) : addDaysUtc(
      cycleEndForMonth(year, monthIndex - 1, activeRule.billingDay, txPeriod),
      1,
    );
    previousEnd = end;
    if (monthIndexAbs < firstMonthIndex) continue;
    const isCurrentCycle = today.getTime() >= start.getTime() && today.getTime() < addDaysUtc(end, 1).getTime();
    // 还款日按「该账单月生效的那条记录」取：记录里没写就沿用之前最近一条写了的记录。
    const repayment = effectiveRepayments[activeRuleIndex]!;
    definitions.set(statementMonth, {
      start,
      end,
      due: dueForCycle(year, monthIndex, activeRule.billingDay, repayment.repaymentDay, repayment.repaymentOffsetDays),
      today,
      isCurrentCycle,
      billingDay: activeRule.billingDay,
    });
  }

  return definitions;
}

export function cycleForStatementMonthWithBillingDayRules(params: {
  statementMonth: string;
  billingDayRules: readonly CreditCardBillingDayRule[];
  repaymentDay?: number | null;
  repaymentOffsetDays?: number | null;
  now: Date;
  fallbackBillingDay?: number | null;
  billingDayTxPeriod?: BillingDayTxPeriod | null;
}) {
  return buildCreditBillCycleDefinitionsFromBillingDayRules({
    months: [params.statementMonth],
    billingDayRules: params.billingDayRules,
    repaymentDay: params.repaymentDay,
    repaymentOffsetDays: params.repaymentOffsetDays,
    now: params.now,
    fallbackBillingDay: params.fallbackBillingDay,
    billingDayTxPeriod: params.billingDayTxPeriod,
  }).get(params.statementMonth) ?? null;
}


export function fillMissingCreditBillSummaries(params: {
  months: string[];
  summaryByMonth: Map<string, CreditBillSummary>;
  billingDay: number;
  repaymentDay?: number | null;
  repaymentOffsetDays?: number | null;
  now: Date;
  cycleByMonth?: ReadonlyMap<string, CreditBillCycleDefinition>;
  billingDayTxPeriod?: BillingDayTxPeriod | null;
}) {
  const { months, summaryByMonth, billingDay, repaymentDay, now, cycleByMonth } = params;

  return months
    .map((month) => {
      const existing = summaryByMonth.get(month);
      if (existing) return existing;

      const base = cycleByMonth?.get(month) ?? cycleForStatementMonth(
        month,
        billingDay,
        repaymentDay ?? null,
        now,
        params.billingDayTxPeriod,
        params.repaymentOffsetDays,
      );
      if (!base) return null;

      return {
        month,
        start: base.start,
        end: base.end,
        due: base.due,
        bill: 0,
        paid: 0,
        remain: 0,
        overpaid: 0,
        expenseAbs: 0,
        income: 0,
        isCurrentCycle: base.isCurrentCycle,
      } satisfies CreditBillSummary;
    })
    .filter((item): item is CreditBillSummary => !!item);
}

export function computeCreditBillCascade(params: {
  monthsForCascade: string[];
  summaryByMonth: Map<string, Pick<CreditBillSummary, "bill" | "paid" | "expenseAbs" | "income">>;
  overrides: CreditBillOverrideInput[];
}) {
  const { monthsForCascade, summaryByMonth, overrides } = params;

  const overrideByMonth = new Map<string, number>(
    overrides
      .filter((item): item is { statementMonth: string; amount: number } => !!item.statementMonth)
      .map((item) => [item.statementMonth, Number(item.amount)]),
  );

  const allMonthsForCascade: CreditBillCascadeRow[] = Array.from(new Set(monthsForCascade))
    .sort((a, b) => a.localeCompare(b))
    .map((month) => {
      const summary = summaryByMonth.get(month);
      return {
        month,
        bill: summary?.bill ?? 0,
        billDelta: summary ? summary.expenseAbs - summary.income : 0,
        paid: summary?.paid ?? 0,
      };
    });

  const effectiveBillByMonth = new Map<string, number>();
  let previousBill = 0;
  for (const row of allMonthsForCascade) {
    const override = overrideByMonth.get(row.month);
    const effective = override !== undefined
      ? override
      : previousBill + (row.billDelta ?? row.bill);
    effectiveBillByMonth.set(row.month, effective);
    previousBill = effective;
  }

  const cumulativeByMonth = new Map<string, CreditBillCumulative>();
  for (const row of allMonthsForCascade) {
    const effectiveBill = effectiveBillByMonth.get(row.month) ?? row.bill;
    const afterPaid = effectiveBill - row.paid;
    cumulativeByMonth.set(row.month, {
      cumulativeRemain: Math.max(0, afterPaid),
      cumulativeOverpaid: Math.max(0, -afterPaid),
    });
  }

  return {
    overrideByMonth,
    allMonthsForCascade,
    effectiveBillByMonth,
    cumulativeByMonth,
  };
}

export function mergeCreditBillSummariesWithCascade(
  summaries: CreditBillSummary[],
  effectiveBillByMonth: Map<string, number>,
  cumulativeByMonth: Map<string, CreditBillCumulative>,
) {
  return summaries.map((summary) => {
    const cumulative = cumulativeByMonth.get(summary.month);
    const effectiveBill = effectiveBillByMonth.get(summary.month) ?? summary.bill;
    return {
      ...summary,
      effectiveBill,
      cumulativeRemain: cumulative?.cumulativeRemain ?? summary.remain,
      cumulativeOverpaid: cumulative?.cumulativeOverpaid ?? summary.overpaid,
    };
  });
}

export function buildCreditCardCyclePersistRows(params: {
  billingDay: number;
  repaymentDay?: number | null;
  repaymentOffsetDays?: number | null;
  months: CreditBillCascadeRow[];
  summaryByMonth: ReadonlyMap<string, CreditBillSummary>;
  effectiveBillByMonth: Map<string, number>;
  cumulativeByMonth: Map<string, CreditBillCumulative>;
  overrideByMonth: Map<string, number>;
  now: Date;
  cycleByMonth?: ReadonlyMap<string, CreditBillCycleDefinition>;
  billingDayTxPeriod?: BillingDayTxPeriod | null;
}) {
  const {
    billingDay,
    repaymentDay,
    repaymentOffsetDays,
    months,
    summaryByMonth,
    effectiveBillByMonth,
    cumulativeByMonth,
    overrideByMonth,
    now,
    cycleByMonth,
  } = params;

  const rows = months
    .map((row) => {
      const summary = summaryByMonth.get(row.month);
      const cycle = summary ?? cycleByMonth?.get(row.month) ?? cycleForStatementMonth(
        row.month,
        billingDay,
        repaymentDay ?? null,
        now,
        params.billingDayTxPeriod,
        repaymentOffsetDays,
      );
      if (!cycle) return null;

      const effectiveBill = effectiveBillByMonth.get(row.month) ?? row.bill;
      const cumulative = cumulativeByMonth.get(row.month);
      const hasOverride = overrideByMonth.has(row.month);

      return {
        statementMonth: row.month,
        periodStart: cycle.start,
        periodEnd: cycle.end,
        dueDate: cycle.due ?? null,
        expenseAbs: summary?.expenseAbs ?? 0,
        income: summary?.income ?? 0,
        paid: summary?.paid ?? row.paid,
        rawBill: summary?.bill ?? row.bill,
        effectiveBill,
        cumulativeRemain: cumulative?.cumulativeRemain ?? 0,
        cumulativeOverpaid: cumulative?.cumulativeOverpaid ?? 0,
        isCurrentCycle: cycle.isCurrentCycle,
        isLocked: hasOverride,
        lockSource: hasOverride ? "override" : null,
      } satisfies CreditCardCyclePersistRow;
    })
    .filter((row): row is CreditCardCyclePersistRow => !!row);
  return Array.from(new Map(rows.map((row) => [row.statementMonth, row])).values());
}
