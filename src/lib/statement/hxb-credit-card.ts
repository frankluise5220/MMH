/**
 * 华夏银行信用卡电子对账单（HTML 邮件正文）解析器。
 *
 * 这种账单的专属排版：
 * - 正文就是 HTML 表格，没有附件（发件人 admin@creditcardmail.hxb.com.cn）；
 * - 交易表头为「交易日 / 记账日 / 交易摘要 / 卡尾号后四位 / 交易金额」，
 *   其中「交易摘要」列名与通用信用卡表头不同；
 * - 明细日期不带年份（10/12、11/05），年份只能从抬头
 *   `华夏信用卡对账单(2026/11)` + 账单日「每月11日」推出的账期推断；
 * - 交易金额带货币符号（￥35.80、-￥87.28），负数=还款/退款；
 * - 账单摘要（本期应还款 / 最低应还款 / 最后还款日 / 信用额度）全角货币符号 ＄/￥。
 *
 * 按用户 2026-12-19 裁定的两层规则：这些排版差异都留在本模块（第一层银行专属），
 * 不塞进通用表头/摘要词表（第二层）。纯函数、不依赖数据库/网络，供 parse route
 * 与本地验证脚本共用。
 */

import { extractStatementOwnerName } from "@/lib/statement/statement-owner-name";
import {
  isCreditCardInstallmentLikeText,
  isCreditCardRepaymentKeywordText,
} from "@/lib/statement/amount-direction";

/** 华夏账单按币种分开的账务摘要（人民币账务信息 / 美元账务信息两块）。 */
export type HxbStatementCurrencySummary = {
  currency: string;
  /** 本期应还款 */
  statementAmount: number;
  /** 上期账单金额 */
  previousBalance: number;
  /** 本期已还金额 */
  paidAmount: number;
  /** 本期账单金额 */
  newCharges: number;
  /** 本期调整金额 */
  adjustments: number;
  /** 循环利息 */
  interest: number;
};

export type HxbParsedItem = {
  rawText: string;
  type: "expense" | "income" | "transfer" | "investment";
  date?: string;
  amount: number;
  outflow?: number;
  inflow?: number;
  account?: string;
  fromAccount?: string;
  toAccount?: string;
  counterparty?: string;
  institution?: string;
  category?: string;
  remark?: string;
  postedDate?: string;
  currency?: string;
  _meta?: {
    institutionName?: string;
    ownerName?: string;
    cardNumberMasked?: string;
    statementCurrency?: string;
    minimumPayment?: number;
    creditLimit?: number;
    billingDay?: number;
    repaymentDay?: number;
    statementAmount?: number;
    statementSummaries?: HxbStatementCurrencySummary[];
    statementPeriodStart?: string;
    statementPeriodEnd?: string;
    statementDueDate?: string;
    cardRole?: "primary" | "supplementary";
    primaryCardMasked?: string;
  };
};

export type HxbAliasMatch = (text: string) => {
  counterparty?: string;
  category?: string;
  institution?: string;
};

const INSTITUTION_NAME = "华夏银行";

function decodeHtmlEntities(value: string) {
  return value
    .replace(/&nbsp;/gi, " ")
    .replace(/&yen;/gi, "¥")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function stripTags(html: string) {
  return decodeHtmlEntities(
    String(html ?? "")
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tableRows(html: string) {
  return String(html ?? "").match(/<tr\b[\s\S]*?<\/tr>/gi) ?? [];
}

function rowCells(rowHtml: string) {
  return [...rowHtml.matchAll(/<(?:td|th)\b[^>]*>([\s\S]*?)<\/(?:td|th)>/gi)]
    .map((match) => stripTags(match[1]));
}

function parseSignedMoney(value: string): number | null {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const negative = /^[-−－]/.test(raw) || /^[（(].*[)）]$/.test(raw);
  const normalized = raw
    .replace(/[（）()]/g, "")
    .replace(/[￥¥＄$]/g, "")
    .replace(/,/g, "")
    .replace(/\s+/g, "")
    .replace(/元$/, "")
    .replace(/^(?:RMB|CNY|USD)/i, "");
  const match = normalized.match(/^[+-]?\d+(?:\.\d{1,2})?$/);
  if (!match) return null;
  const amount = Number(normalized.replace(/^[+-]/, ""));
  if (!Number.isFinite(amount)) return null;
  const signed = negative || normalized.startsWith("-") ? -Math.abs(amount) : amount;
  return signed === 0 ? 0 : signed;
}

function parseMoneyAmount(value: string | undefined): number | undefined {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) return undefined;
  const digitMatch = trimmed.match(/[+-]?\d[\d,]*(?:\.\d+)?/);
  if (!digitMatch) return undefined;
  const amount = Number(digitMatch[0].replace(/,/g, ""));
  return Number.isFinite(amount) && amount > 0 ? amount : undefined;
}

function pad2(value: number) {
  return String(value).padStart(2, "0");
}

function daysInMonth(year: number, month: number) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function ymdFromParts(year: number, month: number, day: number) {
  if (!Number.isInteger(year) || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return undefined;
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

function shiftMonth(year: number, month: number, delta: number) {
  const total = year * 12 + (month - 1) + delta;
  return { year: Math.floor(total / 12), month: (total % 12) + 1 };
}

function addDays(ymd: string, days: number) {
  const [y, m, d] = ymd.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + days));
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

function parseFullDate(value: string) {
  const raw = String(value ?? "").trim();
  const compact = raw.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (compact) return ymdFromParts(Number(compact[1]), Number(compact[2]), Number(compact[3]));
  const match = raw.match(/^(\d{4})\s*[\/\-.]\s*(\d{1,2})\s*[\/\-.]\s*(\d{1,2})\s*日?$/);
  if (!match) return undefined;
  return ymdFromParts(Number(match[1]), Number(match[2]), Number(match[3]));
}

export function isHuaxiaCreditCardStatement(text: string) {
  const html = String(text ?? "");
  if (!/<tr[\s>]/i.test(html)) return false;
  const plain = stripTags(html).replace(/\s+/g, "");
  if (!/华夏银行|华夏信用卡|creditcardmail\.hxb\.com\.cn/i.test(plain)) return false;
  // 必须是华夏的信用卡对账单版式：抬头 + 交易表五列同时存在，避免误吃其它银行账单。
  // 新旧两版抬头：新版「华夏信用卡对账单(2026/11)」，旧版「华夏信用卡对账单（2012年02月份）」。
  const hasStatementTitle =/(?:华夏)?(?:银行)?信用卡对账单\s*[（(]\s*(?:\d{4}\s*[\/\-.]\s*\d{1,2}|\d{4}\s*年\s*\d{1,2}\s*月份?)\s*[)）]/.test(plain);
  const hasTransactionHeader = /交易日/.test(plain)
    && /(?:记账日|入账日)/.test(plain)
    && /交易摘要/.test(plain)
    && /(?:卡尾号后四位|卡号后四位|末四位)/.test(plain)
    && /交易金额/.test(plain);
  return hasStatementTitle && hasTransactionHeader;
}

type StatementPeriod = {
  start: string;
  end: string;
};

type HuaxiaMeta = NonNullable<HxbParsedItem["_meta"]> & {
  period?: StatementPeriod;
  primaryCardMasked?: string;
};

function extractStatementYearMonth(plain: string) {
  const match = plain.match(/对账单\s*[（(]\s*(\d{4})\s*[\/\-.]\s*(\d{1,2})\s*[)）]/)
    ?? plain.match(/对账单\s*[（(]\s*(\d{4})\s*年\s*(\d{1,2})\s*月份?\s*[)）]/)
    ?? plain.match(/(\d{4})\s*年\s*(\d{1,2})\s*月份?\s*的?对账单/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (year < 2000 || month < 1 || month > 12) return null;
  return { year, month };
}

function periodFromStatementMonth(year: number, month: number, billingDay?: number): StatementPeriod | undefined {
  if (billingDay) {
    const statementDate = ymdFromParts(year, month, Math.min(billingDay, daysInMonth(year, month)));
    if (!statementDate) return undefined;
    const previous = shiftMonth(year, month, -1);
    const previousDay = Math.min(billingDay, daysInMonth(previous.year, previous.month));
    const previousStatementDate = ymdFromParts(previous.year, previous.month, previousDay);
    if (!previousStatementDate) return undefined;
    return { start: addDays(previousStatementDate, 1), end: statementDate };
  }
  const previous = shiftMonth(year, month, -1);
  const start = ymdFromParts(previous.year, previous.month, 1);
  const end = ymdFromParts(year, month, daysInMonth(year, month));
  return start && end ? { start, end } : undefined;
}

/**
 * 新版华夏账单在交易表前分成「人民币账务信息」「美元账务信息」两块，每块公式行
 * 后面紧跟六个数：本期应还款 / 上期账单金额 / 本期已还金额 / 本期账单金额 /
 * 本期调整金额 / 循环利息。按币种各取一份，供导入时分别落人民币账单与外币账单。
 */
function parseAccountSummaryBlock(
  plain: string,
  marker: string,
  currency: string,
): HxbStatementCurrencySummary | null {
  const start = plain.indexOf(marker);
  if (start < 0) return null;
  const after = plain.slice(start + marker.length);
  const end = after.search(/交易日|人民币账务信息|美元账务信息|收费标准|还款须知/);
  const block = end >= 0 ? after.slice(0, end) : after.slice(0, 300);
  const numbers = [...block.matchAll(/([-−－]?)\s*[￥¥＄$]\s*([-−－]?)\s*([\d,]+(?:\.\d+)?)/g)]
    .map((match) => {
      const value = Number(match[3].replace(/,/g, ""));
      const negative = Boolean(match[1] || match[2]);
      return negative ? -Math.abs(value) : value;
    })
    .filter((value) => Number.isFinite(value));
  if (numbers.length < 6) return null;
  const [statementAmount, previousBalance, paidAmount, newCharges, adjustments, interest] = numbers;
  return {
    currency,
    statementAmount,
    previousBalance,
    paidAmount,
    newCharges,
    adjustments,
    interest,
  };
}

function extractMeta(plain: string, statementYearMonth: { year: number; month: number } | null): HuaxiaMeta {
  const meta: HuaxiaMeta = { institutionName: INSTITUTION_NAME };
  const ownerName = extractStatementOwnerName(plain);
  if (ownerName) meta.ownerName = ownerName;

  // 新版「账单日 每月11日」；旧版「账单日 Statement Date: 每月03日」
  const billingDayMatch = plain.match(/账单日[\s\S]{0,30}?每月\s*(\d{1,2})\s*日/)
    ?? plain.match(/账单日\s*[:：]?\s*(\d{1,2})\s*日/);
  const explicitBillingDate = parseFullDate(plain.match(/账单日\s*[:：]?\s*(\d{4}\s*[\/\-.]\s*\d{1,2}\s*[\/\-.]\s*\d{1,2})/)?.[1] ?? "");
  const billingDayValue = explicitBillingDate
    ? Number(explicitBillingDate.slice(8, 10))
    : billingDayMatch
      ? Number(billingDayMatch[1])
      : undefined;
  const billingDay = billingDayValue && billingDayValue >= 1 && billingDayValue <= 31 ? billingDayValue : undefined;
  if (billingDay) meta.billingDay = billingDay;

  let period: StatementPeriod | undefined;
  if (explicitBillingDate) {
    const [y, m] = explicitBillingDate.split("-").map(Number);
    const day = Number(explicitBillingDate.slice(8, 10));
    const previous = shiftMonth(y, m, -1);
    const previousDay = Math.min(day, daysInMonth(previous.year, previous.month));
    const previousDate = ymdFromParts(previous.year, previous.month, previousDay);
    period = previousDate ? { start: addDays(previousDate, 1), end: explicitBillingDate } : undefined;
  } else if (statementYearMonth) {
    period = periodFromStatementMonth(statementYearMonth.year, statementYearMonth.month, billingDay);
  }
  if (period) {
    meta.statementPeriodStart = period.start;
    meta.statementPeriodEnd = period.end;
    meta.period = period;
  }

  // 新版「最后还款日 2026/12/01」；旧版「本期到期还款日 Payment Due Date: 2012/02/28」
  const dueDateRaw = plain.match(/(?:最后还款日|本期到期还款日|到期还款日)[\s\S]{0,60}?(\d{4}\s*[\/\-.]\s*\d{1,2}\s*[\/\-.]\s*\d{1,2})/)?.[1] ?? "";
  const dueDate = parseFullDate(dueDateRaw);
  if (dueDate) {
    meta.statementDueDate = dueDate;
    meta.repaymentDay = Number(dueDate.slice(8, 10));
  }

  // 新版「本期应还款  ＄0.00  ￥103.70」「最低应还款  ＄0.00  ￥10.00」
  // 旧版「本期应还金额 Amount Payable RMB: 1,151.54 USD: 0.00」
  const statementAmountRaw = plain.match(/本期应还款[\s\S]{0,16}?[￥¥]\s*([\d,]+(?:\.\d+)?)/)?.[1]
    ?? plain.match(/本期应还金额[\s\S]{0,40}?RMB\s*[:：]?\s*([\d,]+(?:\.\d+)?)/)?.[1];
  const statementAmount = parseMoneyAmount(statementAmountRaw);
  if (statementAmount !== undefined) meta.statementAmount = statementAmount;

  const statementSummaries: HxbStatementCurrencySummary[] = [];
  const cnySummary = parseAccountSummaryBlock(plain, "人民币账务信息", "CNY");
  if (cnySummary) statementSummaries.push(cnySummary);
  const usdSummary = parseAccountSummaryBlock(plain, "美元账务信息", "USD");
  if (usdSummary) statementSummaries.push(usdSummary);
  if (statementSummaries.length === 0 && statementAmount !== undefined) {
    statementSummaries.push({
      currency: "CNY",
      statementAmount,
      previousBalance: 0,
      paidAmount: 0,
      newCharges: statementAmount,
      adjustments: 0,
      interest: 0,
    });
  }
  if (statementSummaries.length > 0) {
    meta.statementSummaries = statementSummaries;
    if (meta.statementAmount === undefined) {
      const cny = statementSummaries.find((item) => item.currency === "CNY");
      if (cny) meta.statementAmount = cny.statementAmount;
    }
  }

  const minimumPaymentRaw = plain.match(/最低应还款[\s\S]{0,16}?[￥¥]\s*([\d,]+(?:\.\d+)?)/)?.[1]
    ?? plain.match(/最低还款额[\s\S]{0,40}?RMB\s*[:：]?\s*([\d,]+(?:\.\d+)?)/)?.[1];
  const minimumPayment = parseMoneyAmount(minimumPaymentRaw);
  if (minimumPayment !== undefined) meta.minimumPayment = minimumPayment;

  // 新版「信用额度 ￥99,000」；旧版「信用额度 （元） Credit Limit: 20,000」
  const creditLimitRaw = plain.match(/信用额度\s*[￥¥]\s*([\d,]+(?:\.\d+)?)/)?.[1]
    ?? plain.match(/信用额度[\s\S]{0,40}?Credit\s*Limit\s*[:：]?\s*([\d,]+(?:\.\d+)?)/i)?.[1];
  const creditLimit = parseMoneyAmount(creditLimitRaw);
  if (creditLimit !== undefined) meta.creditLimit = creditLimit;

  return meta;
}

type TransactionHeaderIndexes = {
  date: number;
  posted: number;
  description: number;
  card: number;
  amount: number;
};

function detectTransactionHeader(cells: readonly string[]): TransactionHeaderIndexes | null {
  const normalized = cells.map((cell) => cell.replace(/\s+/g, ""));
  // 旧版表头是中英双语同一格（「交易日 Trans Date」），用包含匹配而不是精确相等。
  const findIndex = (pattern: RegExp) => normalized.findIndex((cell) => pattern.test(cell));
  const date = findIndex(/^(?:交易日|交易日期|消费日期|日期)/);
  const posted = findIndex(/^(?:记账日|入账日|记账日期|入账日期)/);
  const description = findIndex(/交易摘要|交易说明|摘要|交易描述/);
  const card = findIndex(/卡尾号后四位|卡号后四位|卡末四位|末四位|后四位/);
  const amount = findIndex(/交易金额|入账金额|金额/);
  if (date < 0 || description < 0 || amount < 0) return null;
  return { date, posted, description, card, amount };
}

function resolveYearlessMonthDay(
  value: string,
  period: StatementPeriod | undefined,
  statementYearMonth: { year: number; month: number } | null,
): string | undefined {
  const fullDate = parseFullDate(value);
  if (fullDate) return fullDate;

  const match = String(value ?? "").trim().match(/^(\d{1,2})\s*[\/\-.]\s*(\d{1,2})$/);
  if (!match) return undefined;
  const month = Number(match[1]);
  const day = Number(match[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;

  const candidates: string[] = [];
  const addCandidate = (year: number) => {
    const ymd = ymdFromParts(year, month, day);
    if (ymd && !candidates.includes(ymd)) candidates.push(ymd);
  };

  if (period) {
    const endYear = Number(period.end.slice(0, 4));
    const startYear = Number(period.start.slice(0, 4));
    [endYear, startYear, endYear - 1, endYear + 1].forEach(addCandidate);
    const inPeriod = candidates.find((ymd) => ymd >= period.start && ymd <= period.end);
    if (inPeriod) return inPeriod;
    // 落在账期外（对账日/入账日跨期等）：优先取账期结束前最近的一天。
    const beforeEnd = candidates.filter((ymd) => ymd <= period.end).sort().pop();
    if (beforeEnd) return beforeEnd;
    const afterStart = candidates.filter((ymd) => ymd >= period.start).sort()[0];
    return afterStart ?? candidates[0];
  }

  if (statementYearMonth) {
    const lastDay = ymdFromParts(
      statementYearMonth.year,
      statementYearMonth.month,
      daysInMonth(statementYearMonth.year, statementYearMonth.month),
    );
    if (lastDay) {
      [statementYearMonth.year, statementYearMonth.year - 1, statementYearMonth.year + 1].forEach(addCandidate);
      const beforeStatement = candidates.filter((ymd) => ymd <= lastDay).sort().pop();
      return beforeStatement ?? candidates[0];
    }
  }

  return undefined;
}

function extractPaymentTailAccount(text: string) {
  const tail = String(text ?? "").match(/尾号\s*[:：]?\s*(\d{2,8})/)?.[1];
  if (!tail) return "";
  return /银联入账|银联转账|银联代扣|银联支付|云闪付/i.test(text) ? `银联入账尾号${tail}` : `尾号${tail}`;
}

function statementAccountName(meta: HuaxiaMeta, cardLast4: string) {
  const card = cardLast4 || meta.primaryCardMasked || meta.cardNumberMasked || "";
  const core = card ? `${INSTITUTION_NAME}信用卡(${card})` : `${INSTITUTION_NAME}信用卡`;
  return meta.ownerName ? `${meta.ownerName}的${core}` : core;
}

function rowCurrency(amountRaw: string) {
  if (/[＄$]|USD/i.test(amountRaw)) return "USD";
  return undefined;
}

/**
 * 解析华夏信用卡 HTML 对账单。识别不出交易时返回空数组，让上层继续走别的模板。
 */
export function parseHuaxiaCreditCardStatement(
  text: string,
  matchAlias: HxbAliasMatch = () => ({}),
): HxbParsedItem[] {
  if (!isHuaxiaCreditCardStatement(text)) return [];

  const plain = stripTags(text);
  const statementYearMonth = extractStatementYearMonth(plain);
  const meta = extractMeta(plain, statementYearMonth);
  const rows = tableRows(text);

  type TransactionRow = {
    date: string;
    postedDate: string;
    description: string;
    cardLast4: string;
    amount: number;
    amountRaw: string;
  };
  const transactions: TransactionRow[] = [];
  let header: TransactionHeaderIndexes | null = null;

  for (const rowHtml of rows) {
    const cells = rowCells(rowHtml);
    const detected = detectTransactionHeader(cells);
    if (detected) {
      header = detected;
      continue;
    }
    if (!header) continue;

    const rowText = cells.join(" ").trim();
    if (!rowText) continue;
    if (/^(?:美元账务信息|人民币账务信息|收费标准|还款须知|征信小贴士|温馨提示)/.test(rowText)) {
      header = null;
      continue;
    }

    const maxIndex = Math.max(header.date, header.description, header.amount, header.posted, header.card);
    if (cells.length <= maxIndex) continue;

    const date = resolveYearlessMonthDay(cells[header.date] ?? "", meta.period, statementYearMonth);
    if (!date) continue;
    const postedDate = (header.posted >= 0
      ? resolveYearlessMonthDay(cells[header.posted] ?? "", meta.period, statementYearMonth)
      : undefined) || date;
    const description = cells[header.description] ?? "";
    if (!description) continue;
    const amountRaw = cells[header.amount] ?? "";
    const amount = parseSignedMoney(amountRaw);
    if (amount === null || amount === 0) continue;
    const cardLast4 = header.card >= 0 ? (cells[header.card] ?? "").match(/\d{4}/)?.[0] ?? "" : "";

    transactions.push({ date, postedDate, description, cardLast4, amount, amountRaw });
  }

  if (transactions.length === 0) return [];

  // 抬头/账单主卡号：取交易表里出现最多的卡尾号（同账单可能带附属卡）。
  const cardCounts = new Map<string, number>();
  for (const tx of transactions) {
    if (!tx.cardLast4) continue;
    cardCounts.set(tx.cardLast4, (cardCounts.get(tx.cardLast4) ?? 0) + 1);
  }
  const primaryCardMasked = [...cardCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? meta.cardNumberMasked ?? "";
  meta.cardNumberMasked = primaryCardMasked || meta.cardNumberMasked;
  meta.primaryCardMasked = primaryCardMasked || undefined;

  const items: HxbParsedItem[] = [];
  const seen = new Set<string>();

  for (const tx of transactions) {
    const { date, postedDate, description, amount, amountRaw, cardLast4 } = tx;
    const currency = rowCurrency(amountRaw);
    const isRepayment = !isCreditCardInstallmentLikeText(description) && isCreditCardRepaymentKeywordText(description);
    // 外币账单的「购汇美元还款」没有可对应的账本账户（人民币卡账户还的是人民币账单），
    // 按外币收入记到卡上，由外币账单摘要冲抵；不能当转账，否则导入会因付款方为空失败。
    const isForeignRepayment = isRepayment && currency === "USD";
    const isInflow = isRepayment || amount < 0;
    const absAmount = Math.abs(amount);
    const type: HxbParsedItem["type"] = isForeignRepayment ? "income" : isRepayment ? "transfer" : "expense";
    const alias = matchAlias(description);
    const account = statementAccountName(meta, cardLast4 || primaryCardMasked);
    const fromAccount = isRepayment && !isForeignRepayment ? extractPaymentTailAccount(description) : "";
    const cardRole: "primary" | "supplementary" =
      primaryCardMasked && cardLast4 && cardLast4 !== primaryCardMasked ? "supplementary" : "primary";
    const key = `${date}|${postedDate}|${cardLast4}|${description}|${amount}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const remark = `${description}${postedDate && postedDate !== date ? `（入账日 ${postedDate}）` : ""}`;
    items.push({
      rawText: `${date} ${description} ${amountRaw}`.trim(),
      type,
      date,
      amount: absAmount,
      inflow: isInflow ? absAmount : undefined,
      outflow: !isInflow ? absAmount : undefined,
      account,
      fromAccount: fromAccount || undefined,
      toAccount: isRepayment && !isForeignRepayment ? account : undefined,
      counterparty: alias.counterparty || undefined,
      institution: alias.institution || undefined,
      category: alias.category || undefined,
      remark,
      postedDate,
      currency,
      _meta: {
        institutionName: INSTITUTION_NAME,
        ownerName: meta.ownerName,
        cardNumberMasked: cardLast4 || primaryCardMasked || undefined,
        statementCurrency: meta.statementCurrency,
        minimumPayment: meta.minimumPayment,
        creditLimit: meta.creditLimit,
        billingDay: meta.billingDay,
        repaymentDay: meta.repaymentDay,
        statementAmount: meta.statementAmount,
        statementSummaries: meta.statementSummaries,
        statementPeriodStart: meta.statementPeriodStart,
        statementPeriodEnd: meta.statementPeriodEnd,
        statementDueDate: meta.statementDueDate,
        cardRole,
        primaryCardMasked: cardRole === "supplementary" ? primaryCardMasked : undefined,
      },
    });
  }

  return items;
}
