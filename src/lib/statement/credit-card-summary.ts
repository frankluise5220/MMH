/**
 * 信用卡账单摘要的共用词表与提取器。
 *
 * 「本期应还金额」是锁定该账期账单金额的唯一依据（BillOverride）。词表统一供各通道
 * 提取摘要（预览展示、补账户档案等），新增一家银行只补词表，不要另写提取器。
 * 但真正落 BillOverride / 锁账期只允许完整的邮件账单导入（/statement/import 的 mailSource
 * 且行上带本期应还金额）；Excel / 手工文件导入无法确定账单金额，不锁定。
 *
 * 注意：通用词表里故意不放裸「应还金额」——「本期最低应还金额 ￥133.13」里就含这四个字，
 * 通用正则只允许标签与数字之间出现空白/字母/括号，会一路吃到最低还款额上。
 * 只有自己先排除「最低还款」行的模板（招行/民生）才用带 「应还金额」的宽词表。
 */

import { CREDIT_CARD_MONTH_END_BILLING_DAY } from "@/lib/credit/rules";

export const CREDIT_CARD_STATEMENT_AMOUNT_LABELS: readonly string[] = [
  // 精确词优先：标签与金额之间常夹着「金额」「（元）」这类整体，必须整词列进来。
  "本期应还金额（元）",
  "本期应还金额(元)",
  "本期应还金额",
  "本期账单应还金额",
  "本期应还款金额",
  "本期应还款总额",
  "本期应还款额",
  "本期应还款",
  "本期应还总额",
  "本期应缴金额",
  "本期应缴余额",
  "本期应还",
  "本期账单金额",
  "本期余额",
  "New Balance",
  "Total Due",
  "Amount Due",
];

/** 供已排除「最低还款」行的模板使用（招行/民生）。 */
export const CREDIT_CARD_STATEMENT_AMOUNT_TEMPLATE_LABELS: readonly string[] = [
  ...CREDIT_CARD_STATEMENT_AMOUNT_LABELS,
  "应还金额",
];

export const CREDIT_CARD_MINIMUM_PAYMENT_LABELS: readonly string[] = [
  "本期最低应还金额",
  "本期最低还款额",
  "最低应还金额",
  "最低还款额",
  "Minimum Payment",
  "Min. Payment",
];

export const CREDIT_CARD_CREDIT_LIMIT_LABELS: readonly string[] = [
  "总授信额度",
  "总信用额度",
  "信用额度",
  "固定额度",
  "卡片额度",
  "Credit Limit",
];

export const CREDIT_CARD_BILLING_DATE_LABELS: readonly string[] = [
  "本期账单日",
  "账单日",
  "Statement Date",
  "Billing Date",
];

export const CREDIT_CARD_DUE_DATE_LABELS: readonly string[] = [
  "本期最后还款日",
  "最后还款日",
  "到期还款日",
  "本期还款日",
  "还款日",
  "Payment Due Date",
  "Due Date",
];

export const CREDIT_CARD_PERIOD_LABELS: readonly string[] = [
  "本期账单周期",
  "账单周期",
  "账单期间",
  "Statement Period",
  "Statement Cycle",
];

export type CreditCardStatementSummary = {
  statementAmount?: number;
  /** 账单给出的本期新增消费/费用合计（与识别出的流出合计核对）。 */
  statementOutflowTotal?: number;
  /** 账单给出的本期还款/退货/费用返还合计（与识别出的流入合计核对）。 */
  statementInflowTotal?: number;
  minimumPayment?: number;
  creditLimit?: number;
  billingDay?: number;
  repaymentDay?: number;
  statementPeriodStart?: string;
  statementPeriodEnd?: string;
  statementDueDate?: string;
};

type ParsedDay = { ymd: string; day: number };

const STATEMENT_AMOUNT_NOISE_RE = /(积分|Bonus\s*Points?|Reward\s*Points?|Points?\b|Rewards?\b)/i;

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripMarkup(value: string) {
  return String(value ?? "")
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<\/(?:td|th|tr|p|div|li)>/gi, " ")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&yen;/gi, "¥")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"');
}

function parseAmount(value?: string) {
  const raw = String(value ?? "").replace(/,/g, "").trim();
  const match = raw.match(/-?\d+(?:\.\d+)?/);
  if (!match) return undefined;
  const amount = Number(match[0]);
  return Number.isFinite(amount) ? amount : undefined;
}

function amountAfterLabels(
  text: string,
  labels: readonly string[],
  reject?: (context: string) => boolean,
) {
  for (const label of labels) {
    const pattern = new RegExp(
      `${escapeRegExp(label)}((?:\\s|[A-Za-z/()（）&-]){0,80})(?:人民币|RMB|CNY|￥|¥)?\\s*(-?[\\d,]+(?:\\.\\d+)?)`,
      "gi",
    );
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const suffix = text
        .slice(pattern.lastIndex, pattern.lastIndex + 12)
        .match(/^[ \t\u00a0]*(?:积分|Bonus\s*Points?|Reward\s*Points?|Points?\b|Rewards?\b)/i)?.[0] ?? "";
      const context = `${label}${match[1] ?? ""}${match[2] ?? ""}${suffix}`;
      if (STATEMENT_AMOUNT_NOISE_RE.test(context)) continue;
      if (reject?.(context)) continue;
      const amount = parseAmount(match[2]);
      if (amount !== undefined) return amount;
    }
  }
  return undefined;
}

function parseDay(value?: string): ParsedDay | null {
  const match = String(value ?? "").match(/(\d{4})[年\/\-.](\d{1,2})[月\/\-.](\d{1,2})/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!(year >= 1990 && year <= 2100 && month >= 1 && month <= 12 && day >= 1 && day <= 31)) return null;
  const ymd = `${match[1]}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return { ymd, day };
}

function dayAfterLabels(text: string, labels: readonly string[]): ParsedDay | null {
  for (const label of labels) {
    const match = text.match(
      new RegExp(`${escapeRegExp(label)}(?:\\s|[A-Za-z/()（）&-]){0,80}(\\d{4}[年\\/\\-.]\\d{1,2}[月\\/\\-.]\\d{1,2})`, "i"),
    );
    const parts = parseDay(match?.[1]);
    if (parts) return parts;
  }
  return null;
}

/** 「2026年01月10日 — 2026年02月09日」这种区间，标签与区间分开匹配。 */
const DATE_RANGE_SOURCE =
  "(\\d{4}[年\\/\\-.]\\d{1,2}[月\\/\\-.]\\d{1,2})日?\\s*[-~至—–]{1,2}\\s*(\\d{4}[年\\/\\-.]\\d{1,2}[月\\/\\-.]\\d{1,2})";

function rangeFromMatch(value?: string, value2?: string) {
  const start = parseDay(value);
  const end = parseDay(value2);
  if (!start || !end) return null;
  return { start, end };
}

function periodRange(text: string) {
  // 先认「账单周期/账单期间」标签后面的区间：账单里另有「本期 01-10 ~ 02-09」这类
  // 无关区间时，直接吃第一个区间会取错账期。
  for (const label of CREDIT_CARD_PERIOD_LABELS) {
    const match = text.match(new RegExp(`${escapeRegExp(label)}[\\s:：]{0,4}${DATE_RANGE_SOURCE}`, "i"));
    const range = rangeFromMatch(match?.[1], match?.[2]);
    if (range) return range;
  }
  const match = text.match(new RegExp(DATE_RANGE_SOURCE));
  return rangeFromMatch(match?.[1], match?.[2]);
}

export type CreditCardStatementTotals = {
  /** 本期新增消费/费用合计（账单口径）。 */
  outflowTotal?: number;
  /** 本期还款/退货/费用返还合计（账单口径）。 */
  inflowTotal?: number;
};

function parseMoneyToken(value?: string) {
  const raw = String(value ?? "").replace(/,/g, "").trim();
  if (!raw) return undefined;
  const amount = Number(raw);
  return Number.isFinite(amount) ? amount : undefined;
}

function moneyTokensAfter(text: string, count: number) {
  const pattern = /[-+]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?/g;
  const values: number[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null && values.length < count) {
    const amount = parseMoneyToken(match[0]);
    if (amount !== undefined) values.push(amount);
  }
  return values.length === count ? values : null;
}

/**
 * 从账单文本里抽取「本期新增消费合计 / 本期还款合计」。
 *
 * 只认账单里明确写出的汇总口径（各银行版式不同，按版式认标签再取同一行的数值），
 * 认不出来就返回空对象，调用方据此跳过核对，不能瞎猜造成误报。
 */
export function extractCreditCardStatementTotals(text: string): CreditCardStatementTotals {
  const plain = stripMarkup(text).replace(/\s+/g, " ").trim();
  if (!plain) return {};

  // 建行：上期全部应还款额 + 消费/取现/其它费用 - 还款/退货/费用返还 = 本期全部应还款额
  // 表头下一行按币种给出 4 个数值，取人民币行。
  const ccbHeader = /上期全部应还款额[\s\S]{0,240}?消费\s*\/\s*取现\s*\/\s*其它?费用[\s\S]{0,240}?还款\s*\/\s*退货\s*\/\s*费用返还[\s\S]{0,240}?本期全部应还款额/i.exec(plain);
  if (ccbHeader) {
    const afterHeader = plain.slice(ccbHeader.index + ccbHeader[0].length, ccbHeader.index + ccbHeader[0].length + 500);
    const cnyRow = /人民币\s*[（(]?\s*CNY\s*[）)]?\s+([-+]?[\d,]+(?:\.\d+)?)\s+([-+]?[\d,]+(?:\.\d+)?)\s+([-+]?[\d,]+(?:\.\d+)?)\s+([-+]?[\d,]+(?:\.\d+)?)/i.exec(afterHeader);
    if (cnyRow) {
      const outflowTotal = parseMoneyToken(cnyRow[2]);
      const inflowTotal = parseMoneyToken(cnyRow[3]);
      if (outflowTotal !== undefined || inflowTotal !== undefined) return { outflowTotal, inflowTotal };
    }
  }

  // 交行：本期应还款 = 上期应还款 - 还款、退货、费用返还 + 消费、取现 + 费用 + 利息
  // 表头后紧跟 6 个数值：本期应还 / 上期应还 / 还款退货费用返还 / 消费取现 / 费用 / 利息。
  const bocomHeader = /本期应还款[\s\S]{0,220}?还款[、,，]\s*退货[、,，]\s*费用返还[\s\S]{0,220}?利息/.exec(plain);
  if (bocomHeader) {
    const tokens = moneyTokensAfter(
      plain.slice(bocomHeader.index + bocomHeader[0].length, bocomHeader.index + bocomHeader[0].length + 400),
      6,
    );
    if (tokens) {
      const [, , payments, spending, fees, interest] = tokens;
      const outflowTotal = round2((spending ?? 0) + (fees ?? 0) + (interest ?? 0));
      return { outflowTotal, inflowTotal: payments };
    }
  }

  // 民生/招行：本期应还款 = 上期账单金额 - 还款 + 本期账单金额 ± 本期调整金额 + 循环利息
  // 表头后紧跟 6 个数值：本期应还 / 上期账单 / 还款 / 本期账单 / 调整 / 利息。
  const balanceFormula = /本期应还款?金额[\s\S]{0,180}?上期账单金额[\s\S]{0,180}?(?:本期已还金额|上期还款金额)[\s\S]{0,180}?本期账单金额[\s\S]{0,180}?利息/.exec(plain);
  if (balanceFormula) {
    const tokens = moneyTokensAfter(
      plain.slice(balanceFormula.index + balanceFormula[0].length, balanceFormula.index + balanceFormula[0].length + 400),
      6,
    );
    if (tokens) {
      const [, , payments, newCharges, adjustment, interest] = tokens;
      const adjustmentSubtracted = /[－\-]\s*本期调整金额/.test(balanceFormula[0]);
      const chargeAdjustment = adjustmentSubtracted ? Math.max(-adjustment, 0) : Math.max(adjustment, 0);
      const creditAdjustment = adjustmentSubtracted ? Math.max(adjustment, 0) : Math.max(-adjustment, 0);
      return {
        outflowTotal: round2(newCharges + interest + chargeAdjustment),
        inflowTotal: round2(payments + creditAdjustment),
      };
    }
  }

  // 农行：上期余额 - 本期新增应还款额 + 本期已还款额 = 本期账户全部余额
  const abcHeader = /上期余额[\s\S]{0,200}?本期新增应还款额[\s\S]{0,200}?本期已还款额[\s\S]{0,200}?本期账户全部余额/.exec(plain);
  if (abcHeader) {
    const afterHeader = plain.slice(abcHeader.index + abcHeader[0].length, abcHeader.index + abcHeader[0].length + 500);
    const cnyRow = /人民币\s*[（(]?\s*CNY\s*[）)]?\s+([-+]?[\d,]+(?:\.\d+)?)\s+([-+]?[\d,]+(?:\.\d+)?)\s+([-+]?[\d,]+(?:\.\d+)?)\s+([-+]?[\d,]+(?:\.\d+)?)/i.exec(afterHeader);
    if (cnyRow) {
      const outflowTotal = parseMoneyToken(cnyRow[2]);
      const inflowTotal = parseMoneyToken(cnyRow[3]);
      if (outflowTotal !== undefined || inflowTotal !== undefined) return { outflowTotal, inflowTotal };
    }
  }

  // 浦发：上期应还款余额 - 已还款金额/其他入账 + 新签金额/其他费用 = 本期应还款总额
  const pufaInflow = /已还款金额\s*\/\s*其他入账[\s\S]{0,100}?RMB\s*[:：]?\s*([-+]?[\d,]+(?:\.\d+)?)/i.exec(plain);
  const pufaOutflow = /新签金额\s*\/\s*其他费用[\s\S]{0,100}?RMB\s*[:：]?\s*([-+]?[\d,]+(?:\.\d+)?)/i.exec(plain);
  if (pufaInflow || pufaOutflow) {
    const inflowTotal = parseMoneyToken(pufaInflow?.[1]);
    const outflowTotal = parseMoneyToken(pufaOutflow?.[1]);
    if (outflowTotal !== undefined || inflowTotal !== undefined) return { outflowTotal, inflowTotal };
  }

  // 工行：本期交易汇总 卡号后四位 上期余额 本期收入 本期支出 本期余额，取「合计」行。
  const icbcHeader = /本\s*期\s*交\s*易\s*汇\s*总/.exec(plain);
  if (icbcHeader) {
    const summaryText = plain.slice(icbcHeader.index, icbcHeader.index + 600);
    const totalRow = /合\s*计\s+([-+]?[\d,]+(?:\.\d+)?)(?:\s*\/\s*[A-Z]{3})?\s+([-+]?[\d,]+(?:\.\d+)?)(?:\s*\/\s*[A-Z]{3})?\s+([-+]?[\d,]+(?:\.\d+)?)(?:\s*\/\s*[A-Z]{3})?\s+([-+]?[\d,]+(?:\.\d+)?)/.exec(summaryText);
    if (totalRow) {
      const inflowTotal = parseMoneyToken(totalRow[2]);
      const outflowTotal = parseMoneyToken(totalRow[3]);
      if (outflowTotal !== undefined || inflowTotal !== undefined) return { outflowTotal, inflowTotal };
    }
  }

  return {};
}

function round2(value: number) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/**
 * 从整份账单文本里抽取账单摘要。
 * Excel 通道把整表按行拼成文本后同样调用这里，和 PDF/文本通道吃同一份词表。
 */
export function extractCreditCardStatementSummary(text: string): CreditCardStatementSummary {
  const plain = stripMarkup(text);
  const period = periodRange(plain);
  const billingDate = dayAfterLabels(plain, CREDIT_CARD_BILLING_DATE_LABELS);
  const dueDate = dayAfterLabels(plain, CREDIT_CARD_DUE_DATE_LABELS);
  const statementAmount = amountAfterLabels(plain, CREDIT_CARD_STATEMENT_AMOUNT_LABELS, (context) =>
    // 「本期应还金额…= 上期账单金额」是口径说明，不是本期数值。
    /(上期账单金额|上月账单金额|Previous\s+Balance)/i.test(context),
  );
  const minimumPayment = amountAfterLabels(plain, CREDIT_CARD_MINIMUM_PAYMENT_LABELS, (context) =>
    /累计|Annual/i.test(context),
  );
  const creditLimit = amountAfterLabels(plain, CREDIT_CARD_CREDIT_LIMIT_LABELS);
  const totals = extractCreditCardStatementTotals(text);

  return {
    statementAmount,
    statementOutflowTotal: totals.outflowTotal,
    statementInflowTotal: totals.inflowTotal,
    minimumPayment,
    creditLimit,
    billingDay: billingDate?.day,
    repaymentDay: dueDate?.day,
    statementPeriodStart: period?.start.ymd,
    statementPeriodEnd: period?.end.ymd ?? billingDate?.ymd,
    statementDueDate: dueDate?.ymd,
  };
}

/** 只保留有值的摘要字段，避免往 _meta 里写一堆 undefined。 */
export function creditCardSummaryMeta(summary: CreditCardStatementSummary) {
  const meta: CreditCardStatementSummary = {};
  if (summary.statementAmount !== undefined) meta.statementAmount = summary.statementAmount;
  if (summary.statementOutflowTotal !== undefined) meta.statementOutflowTotal = summary.statementOutflowTotal;
  if (summary.statementInflowTotal !== undefined) meta.statementInflowTotal = summary.statementInflowTotal;
  if (summary.minimumPayment !== undefined) meta.minimumPayment = summary.minimumPayment;
  if (summary.creditLimit !== undefined) meta.creditLimit = summary.creditLimit;
  if (summary.billingDay !== undefined) meta.billingDay = summary.billingDay;
  if (summary.repaymentDay !== undefined) meta.repaymentDay = summary.repaymentDay;
  if (summary.statementPeriodStart !== undefined) meta.statementPeriodStart = summary.statementPeriodStart;
  if (summary.statementPeriodEnd !== undefined) meta.statementPeriodEnd = summary.statementPeriodEnd;
  if (summary.statementDueDate !== undefined) meta.statementDueDate = summary.statementDueDate;
  return meta;
}

export type CreditCardProfileSnapshot = {
  billingDay?: number | null;
  repaymentDay?: number | null;
  creditLimit?: number | null;
};

export type CreditCardProfileMismatch = {
  field: "billingDay" | "repaymentDay" | "creditLimit";
  statementValue: number;
  accountValue: number;
};

/**
 * 月末日期在档案里记 31（与 `credit/billing.ts` 的 `creditCardBillingDayFromCycleEndDate`
 * 同口径），而账单原文写的是当月实际末日（28/29/30）。用它判断两边是不是同一天。
 */
function monthEndDay(ymd?: string | null) {
  const match = String(ymd ?? "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!(month >= 1 && month <= 12) || !(day >= 1 && day <= 31)) return null;
  // 纯日历计算，必须走 UTC，避免容器/浏览器时区把月末判成前一天。
  return day === new Date(Date.UTC(year, month, 0)).getUTCDate()
    ? CREDIT_CARD_MONTH_END_BILLING_DAY
    : day;
}

/** 月末口径的「同一天」：档案 31 与账单实际末日等价，不算误差。 */
function sameDayOfMonth(statementValue: number, accountValue: number, dateYmd?: string | null) {
  if (statementValue === accountValue) return true;
  return monthEndDay(dateYmd) === CREDIT_CARD_MONTH_END_BILLING_DAY
    && (statementValue === CREDIT_CARD_MONTH_END_BILLING_DAY || accountValue === CREDIT_CARD_MONTH_END_BILLING_DAY);
}

/**
 * 账单摘要 vs 账户档案（账单日/还款日/额度）。
 *
 * 只比双方都有值的字段：账本里没配（0/null）说明还没填过，导入时会补上，不算误差。
 * 额度按 1 分钱容差，避免 76000 与 76000.00 这种浮点噪声报错。
 */
export function compareCreditCardProfile(
  summary: CreditCardStatementSummary | null | undefined,
  account: CreditCardProfileSnapshot | null | undefined,
): CreditCardProfileMismatch[] {
  if (!summary || !account) return [];
  const mismatches: CreditCardProfileMismatch[] = [];
  const check = (
    field: CreditCardProfileMismatch["field"],
    statementValue: number | undefined | null,
    accountValue: number | undefined | null,
    options?: { tolerance?: number; dateYmd?: string | null; sameDay?: boolean },
  ) => {
    if (!Number.isFinite(statementValue) || !Number.isFinite(accountValue)) return;
    if ((statementValue as number) <= 0 || (accountValue as number) <= 0) return;
    if (options?.sameDay && sameDayOfMonth(statementValue as number, accountValue as number, options.dateYmd)) return;
    if (Math.abs((statementValue as number) - (accountValue as number)) <= (options?.tolerance ?? 0)) return;
    mismatches.push({ field, statementValue: statementValue as number, accountValue: accountValue as number });
  };
  check("billingDay", summary.billingDay, account.billingDay, { dateYmd: summary.statementPeriodEnd, sameDay: true });
  check("repaymentDay", summary.repaymentDay, account.repaymentDay, { dateYmd: summary.statementDueDate, sameDay: true });
  check("creditLimit", summary.creditLimit, account.creditLimit, { tolerance: 0.01 });
  return mismatches;
}

export type CreditCardStatementTotalsMismatch = {
  outflow?: { statement: number; recognized: number };
  inflow?: { statement: number; recognized: number };
};

/**
 * 账单汇总金额 vs 预览里识别出的交易合计（只提示，不改数据）。
 * 只比账单里明确给出的那一侧；任一侧在 1 分钱容差内一致就不报。
 */
export function compareCreditCardStatementTotals(
  totals: CreditCardStatementTotals | null | undefined,
  recognized: { outflow: number; inflow: number },
  tolerance = 0.01,
): CreditCardStatementTotalsMismatch | null {
  if (!totals) return null;
  const mismatch: CreditCardStatementTotalsMismatch = {};
  const differs = (a: number, b: number) => Math.abs(a - b) > tolerance + 1e-9;
  if (
    typeof totals.outflowTotal === "number"
    && Number.isFinite(totals.outflowTotal)
    && differs(totals.outflowTotal, recognized.outflow)
  ) {
    mismatch.outflow = { statement: totals.outflowTotal, recognized: round2(recognized.outflow) };
  }
  if (
    typeof totals.inflowTotal === "number"
    && Number.isFinite(totals.inflowTotal)
    && differs(totals.inflowTotal, recognized.inflow)
  ) {
    mismatch.inflow = { statement: totals.inflowTotal, recognized: round2(recognized.inflow) };
  }
  return mismatch.outflow || mismatch.inflow ? mismatch : null;
}
