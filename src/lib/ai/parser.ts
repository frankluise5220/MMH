// AI response parsing: extract items from LLM output, text detection, and fund trade parsing
import { parseDateTimeInputToUtc } from "@/lib/date-utils";

export interface ParsedItem {
  rawText: string;
  type: "expense" | "income" | "transfer" | "investment";
  date?: string;
  /** Confirmed actual posting date; defaults to date during import when absent. */
  postedAt?: string;
  amount: number;
  accountId?: string;
  account?: string;
  fromAccount?: string;
  toAccount?: string;
  categoryId?: string;
  category?: string;
  institutionId?: string;
  institution?: string;
  remark?: string;
  counterparty?: string;
}

function isExpenseRefundLike(text: string) {
  const normalized = String(text ?? "");
  if (!normalized.trim()) return false;
  if (/信用卡还款|还款入账|repayment|payment/i.test(normalized)) return false;
  return /退款|退货|退回|消费撤销|交易撤销|冲正|refund|return|reversal/i.test(normalized);
}

// ── Date utilities (used by normalizeDate / parseItems) ──

// 口径是 UTC：传入的基准日期一律是业务时区的 UTC 零点（见 businessTodayUtcStart）。
export function formatYmd(d: Date) {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

function startOfWeekMonday(d: Date) {
  const x = new Date(d);
  x.setUTCHours(0, 0, 0, 0);
  const day = (x.getUTCDay() + 6) % 7;
  x.setUTCDate(x.getUTCDate() - day);
  return x;
}

function addDaysLocal(d: Date, days: number) {
  const x = new Date(d);
  x.setUTCDate(x.getUTCDate() + days);
  return x;
}

function hasRelativeDateToken(text: string) {
  const t = text.trim();
  if (!t) return false;
  return /(今天|昨天|前天|上周|本周|这周|上星期|本星期|这星期|周[一二三四五六日天1-7]|星期\s*[一二三四五六日天1-7])/.test(t);
}

function normalizeMonthDayDate(month: number, day: number, now: Date) {
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const year = now.getUTCFullYear();
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function parseRelativeDateFromText(text: string, now: Date) {
  const t = text.trim();
  if (!t) return null;

  if (/(^|[^一-龥])(今天)([^一-龥]|$)/.test(t)) return formatYmd(now);
  if (/(昨天|昨日)/.test(t)) return formatYmd(addDaysLocal(now, -1));
  if (/前天/.test(t)) return formatYmd(addDaysLocal(now, -2));

  const w = t.match(/(上周|本周|这周|上星期|本星期|这星期)?\s*(周|星期)\s*([一二三四五六日天1-7])/);
  if (w) {
    const prefix = w[1] ?? "";
    const weekdayChar = w[3];
    const weekdayIndex =
      weekdayChar === "一" ? 0
      : weekdayChar === "二" ? 1
      : weekdayChar === "三" ? 2
      : weekdayChar === "四" ? 3
      : weekdayChar === "五" ? 4
      : weekdayChar === "六" ? 5
      : weekdayChar === "7" ? 6
      : weekdayChar === "1" ? 0
      : weekdayChar === "2" ? 1
      : weekdayChar === "3" ? 2
      : weekdayChar === "4" ? 3
      : weekdayChar === "5" ? 4
      : weekdayChar === "6" ? 5
      : 6;

    const base = startOfWeekMonday(now);
    if (prefix.startsWith("上")) return formatYmd(addDaysLocal(base, -7 + weekdayIndex));
    if (prefix.startsWith("本") || prefix.startsWith("这")) return formatYmd(addDaysLocal(base, weekdayIndex));

    const candidate = addDaysLocal(base, weekdayIndex);
    const todayStart = new Date(now);
    todayStart.setUTCHours(0, 0, 0, 0);
    if (candidate.getTime() > todayStart.getTime()) return formatYmd(addDaysLocal(candidate, -7));
    return formatYmd(candidate);
  }

  return null;
}

export function parseTransactionSuccessReminder(text: string, now: Date): { items: ParsedItem[]; directImport: boolean } | null {
  const raw = String(text ?? "").replace(/\r/g, "\n");
  if (!/交易成功提醒|交易时间|交易金额|交易商户/.test(raw)) return null;

  const reminderPattern = /交易(?:成功)?提醒/g;
  const blockStarts: number[] = [];
  for (let match = reminderPattern.exec(raw); match; match = reminderPattern.exec(raw)) {
    blockStarts.push(match.index);
    if (match.index === reminderPattern.lastIndex) reminderPattern.lastIndex += 1;
  }
  const reminderBlocks = blockStarts.length > 1
    ? blockStarts.map((start, index) => raw.slice(start, blockStarts[index + 1] ?? raw.length).trim()).filter(Boolean)
    : [raw.trim()].filter(Boolean);

  const items: ParsedItem[] = [];
  for (const block of reminderBlocks) {
    const item = (() => {
      const timeLine = block.match(/交易时间\s*[:：]\s*([^\n]+)/)?.[1]?.trim() ?? "";
      const tail = timeLine.match(/尾号\s*([0-9]{4})(?=.*信用卡)|信用卡.*?尾号\s*([0-9]{4})/)?.slice(1).find(Boolean) ?? "";
      const md = timeLine.match(/(\d{1,2})月(\d{1,2})日/);
      const amountText = block.match(/交易金额\s*[:：]\s*([+-]?\d+(?:,\d{3})*(?:\.\d{1,2})?)/)?.[1] ?? "";
      const amount = Number(amountText.replace(/,/g, ""));
      const merchant = block.match(/(?:交易商户|交易说明|商户名称|商户)\s*[:：]\s*([^\n]+)/)?.[1]?.trim() ?? "";
      const typeText = block.match(/交易类型\s*[:：]\s*([^\n]+)/)?.[1]?.trim() ?? "";
      if (!md || !Number.isFinite(amount) || amount === 0) return null;

      const combinedText = `${typeText} ${merchant}`;
      const isExpenseRefund = isExpenseRefundLike(combinedText);
      const isIncome = !isExpenseRefund && /返还|收入|入账/.test(typeText) && !/消费/.test(typeText);
      const account = tail ? `尾号${tail}信用卡` : undefined;
      const institution = (
        merchant.match(/^(支付宝|微信(?:支付)?|财付通|云闪付|银联)\s*(?:--?|：|:)/i)?.[1]
        ?? merchant
      ) || undefined;
      const date = normalizeMonthDayDate(Number(md[1]), Number(md[2]), now);
      if (!date) return null;

      return {
        rawText: block.slice(0, 200),
        type: isIncome ? "income" : "expense",
        date,
        amount: isExpenseRefund ? -Math.abs(amount) : Math.abs(amount),
        account,
        institution,
        remark: merchant || typeText || undefined,
        counterparty: institution,
      } satisfies ParsedItem;
    })();
    if (item) items.push(item);
  }

  if (!items.length) return null;
  return { items, directImport: true };
}

export function normalizeDate(dateInput: unknown, rawText: string, now: Date) {
  const rel = parseRelativeDateFromText(rawText, now);
  if (rel && hasRelativeDateToken(rawText)) return rel;
  const dateStr = typeof dateInput === "string" ? dateInput.trim() : "";
  if (dateStr) {
    const parsed = parseDateTimeInputToUtc(dateStr);
    if (parsed) {
      const ymd = formatYmd(parsed);
      const hour = parsed.getUTCHours();
      const minute = parsed.getUTCMinutes();
      const second = parsed.getUTCSeconds();
      if (hour || minute || second) {
        const hh = String(hour).padStart(2, "0");
        const mm = String(minute).padStart(2, "0");
        return second ? `${ymd} ${hh}:${mm}:${String(second).padStart(2, "0")}` : `${ymd} ${hh}:${mm}`;
      }
      return ymd;
    }
  }
  return rel ?? formatYmd(now);
}

// ── LLM response extraction ──

function extractItemsFromText(text: string): ParsedItem[] | null {
  const patterns = [
    /```json\s*([\s\S]*?)\s*```/i,
    /```\s*([\s\S]*?)\s*```/,
    /\{[\s\S]*"items"[\s\S]*\}/,
    /\[[\s\S]*\{[\s\S]*rawText[\s\S]*\]/,
  ];

  for (const pat of patterns) {
    const m = text.match(pat);
    if (m) {
      const str = m[1] ?? m[0];
      try {
        const parsed = JSON.parse(str);
        if (Array.isArray(parsed)) return parsed;
        if (parsed?.items && Array.isArray(parsed.items)) return parsed.items;
      } catch {
        continue;
      }
    }
  }

  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed;
    if (parsed?.items && Array.isArray(parsed.items)) return parsed.items;
  } catch {
    return null;
  }

  return null;
}

function parseAmountLoose(value: unknown, fallbackText: string) {
  if (typeof value === "number" && Number.isFinite(value)) return Math.abs(value);
  if (typeof value === "string") {
    const m = value.replace(/,/g, "").match(/-?\d+(?:\.\d+)?/);
    if (m) return Math.abs(Number(m[0]));
  }
  const matches = fallbackText.replace(/,/g, "").match(/-?\d+(?:\.\d+)?/g) ?? [];
  if (matches.length) return Math.abs(Number(matches[matches.length - 1]));
  return 0;
}

export function isReadyForImport(item: ParsedItem) {
  if (!(Math.abs(item.amount) > 0)) return false;
  if (item.type === "transfer") return !!(item.fromAccount?.trim() && item.toAccount?.trim());
  return true;
}

export function isBillStatement(text: string) {
  const t = text ?? "";
  if (/(基金交易记录|基金定期定额|申购|赎回|交易日期.*交易时间)/i.test(t)) return false;
  return /(账单日|最后还款日|本期应还|最低还款|信用额度|Statement\s*Date|Payment\s*Due\s*Date|New\s*Balance|Min\.Payment)/i.test(t);
}

export function extractBankKeywordFromBill(text: string) {
  if (/民生/.test(text)) return "民生银行";
  if (/平安/.test(text)) return "平安银行";
  if (/招商|招行/.test(text)) return "招商银行";
  if (/交通|交行/.test(text)) return "交通银行";
  if (/中信/.test(text)) return "中信银行";
  if (/光大/.test(text)) return "光大银行";
  if (/华夏/.test(text)) return "华夏银行";
  if (/浦发/.test(text)) return "浦发银行";
  if (/兴业/.test(text)) return "兴业银行";
  if (/广发/.test(text)) return "广发银行";
  if (/邮储/.test(text)) return "邮储银行";
  if (/工商|工行/.test(text)) return "工商银行";
  if (/农业|农行/.test(text)) return "农业银行";
  if (/建设|建行/.test(text)) return "建设银行";
  if (/中国银行|中行/.test(text)) return "中国银行";
  return "";
}

export function looksLikeBatchLedgerText(text: string) {
  const t = text.trim();
  if (!t) return false;
  if (/交易日期.*交易时间.*支出.*余额.*交易类型/i.test(t)) return false;
  const matches = t.match(/\d{4}-\d{2}-\d{2}/g) ?? [];
  if (matches.length < 3) return false;
  return true;
}

export function isCMBFundRecord(text: string) {
  const t = text ?? "";
  if (!/交易日期.*交易时间.*支出.*余额.*交易类型/i.test(t)) return false;
  if (/账单日|最后还款日|本期应还|信用额度/i.test(t)) return false;
  return true;
}

export function looksLikeFundTrade(text: string) {
  const t = text.trim();
  if (!t || t.length > 200) return false;
  return /(买入|卖出|赎回|申购|红利转投|红利再投|现金红利|转出|转入)/.test(t) &&
    /\d{6}/.test(t);
}

export function parseCMBFundRecord(text: string, now: Date): { items: ParsedItem[]; directImport: boolean } {
  const lines = text.split("\n").map(l => l.trim()).filter(l => l.length > 0);
  const rows: ParsedItem[] = [];
  for (const line of lines) {
    const parts = line.split(/\|/).map(p => p.trim().replace(/"/g, ""));
    if (parts.length < 6) continue;
    const dateStr = parts[0].replace(/\D/g, "");
    if (!/^\d{8}$/.test(dateStr)) continue;
    const date = `${dateStr.slice(0, 4)}-${dateStr.slice(4, 6)}-${dateStr.slice(6, 8)}`;
    const expense = parseFloat(parts[3]) || 0;
    if (expense <= 0) continue;
    const fundCode = (parts[parts.length - 1] || "").replace(/\D/g, "").slice(-6);
    const remark = parts[parts.length - 1]?.trim() || "";
    const isRedeem = /赎回/.test(remark);
    const rawText = `${isRedeem ? "赎回" : "买入"} ${fundCode} ${expense}元`;
    rows.push({
      rawText: rawText.slice(0, 200),
      type: "investment",
      date,
      amount: expense,
      remark: remark && /\d{6}/.test(remark) ? remark : `${fundCode} ${isRedeem ? "赎回" : "申购"}`,
      account: "招商银行",
      counterparty: /\d{6}/.test(fundCode) ? `基金${fundCode}` : undefined,
      ...(fundCode ? { category: `基金·${fundCode}` } : {}),
    });
  }
  return { items: rows, directImport: rows.length > 0 };
}

/** 完整日期：2026-11-01 / 2026/11/1 / 2026.11.1 / 2026年11月1日。 */
const LEDGER_LINE_DATE_FULL = /(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?/;
/** 无年份的中文日期：11月01日。银行流水里很常见，缺年份时按业务年补。 */
const LEDGER_LINE_DATE_MD = /(\d{1,2})月(\d{1,2})日/;
/** 行首无年份的 11-01 / 11/01，必须锚在开头，否则会误吃金额。 */
const LEDGER_LINE_DATE_HEAD = /^\s*(\d{1,2})[-/](\d{1,2})(?=\s|\||$)/;

/** 汇总行不是流水，切进来就会多记一笔。 */
const LEDGER_LINE_SUMMARY = /^(合计|小计|总计|共计|总金额|total|subtotal|sum)(?![a-z])\s*[:：]?/i;

/**
 * 行内金额候选。前置捕获 `(^|[^\d.,])` 用来保留分隔字符（replace 时要还回去），
 * 后置 `(?![\d])` 防止把 "1500" 的前半截当成 15。不用后行断言是为了兼容性。
 */
const LEDGER_LINE_AMOUNT = /(^|[^\d.,])([+-]?\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|[+-]?\d+(?:\.\d{1,2})?)(?![\d])/g;

/**
 * 切分锚点：必须带 4 位年，或者是「11月01日」这种中文日期。
 *
 * 绝不能用裸 `\d{1,2}[-/.月]\d{1,2}`——它会把金额 `45.50` 读成「45 月 50 日」，
 * 三笔流水被切成六段，日期全靠 normalizeDate 回退成「今天」；原文若是别的日子就记错。
 * 月份 / 日都限定在合法范围内，`45.50`、`37.10` 这类小数自然落选。
 */
const LEDGER_SPLIT_DATE =
  /(?:\d{4}[-/.年](?:1[0-2]|0?[1-9])[-/.月](?:3[01]|[12]\d|0?[1-9])日?)|(?:(?:1[0-2]|0?[1-9])月(?:3[01]|[12]\d|0?[1-9])日)/g;

/** 一段流水的形态，用来反向校验「切出来的这几段是不是同一格式的记录」。 */
type LedgerSegmentShape = {
  startsWithDate: boolean;
  amountCount: number;
  hasDescription: boolean;
};

function ledgerSegmentShape(segment: string): LedgerSegmentShape {
  const startsWithDate = /^\s*(?:\d{4}[-/.年]|(?:0?[1-9]|1[0-2])月|\d{1,2}[-/])/.test(segment);
  const withoutDate = segment.replace(LEDGER_SPLIT_DATE, " ");
  return {
    startsWithDate,
    amountCount: [...withoutDate.matchAll(LEDGER_LINE_AMOUNT)].length,
    hasDescription:
      withoutDate
        .replace(LEDGER_LINE_AMOUNT, " ")
        .replace(/[|,，;；：:/\\_\-—]+/g, " ")
        .replace(/\s+/g, "").length >= 1,
  };
}

/**
 * 反向校验：按日期切出来的段必须彼此同格式，才认可是「一批流水记录」。
 *
 * 否则一句话会被拆坏——区间描述 `2026-11-01 到 2026-11-30 共消费 1000 元`
 * 会被切成 `2026-11-01 到`（没有金额）和 `2026-11-30 共消费 1000 元`。
 *
 * 判据分两层：
 * - 硬：每段以日期起头、**恰好一个金额**。区间描述与纯日期在这里落选。
 * - 软：描述形态要齐（要么每段都有描述，要么都没有）。
 *
 * 「带不带账户词」刻意不参与判定：流水里省略卡名太常见（`2026-11-01 早餐 15 浦发信用卡`
 * 紧接 `2026-11-02 打车 32`），拿它当门槛会把正常两笔判成不同格式而不切。
 * 同理「日期 + 金额」两列粘贴没有描述，只要是齐齐地没有，仍算同格式。
 */
function looksLikeHomogeneousLedger(segments: string[]): boolean {
  if (segments.length < 2) return false;
  const shapes = segments.map(ledgerSegmentShape);
  if (!shapes.every((shape) => shape.startsWithDate && shape.amountCount === 1)) {
    return false;
  }
  return new Set(shapes.map((shape) => shape.hasDescription)).size === 1;
}

/**
 * 把整段文本切成「一笔一段」。
 *
 * 只按换行切是不够的：从聊天记录、短信里复制出来时经常是三笔挤成一行
 * （`2026-11-11 45.50 生活费 浦发信用卡 2026-11-11 37.10 邮储信用卡 …`），
 * 一行只剩一笔可切。日期是流水里最可靠的记录边界，按它再切一次。
 * 首个日期之前的内容直接丢弃——那里通常是「共 3 笔」这类表头，当成一笔会多记。
 * 切完还要过 {@link looksLikeHomogeneousLedger} 反验，不同构就退回整行不切。
 */
function splitLedgerSegments(text: string): string[] {
  const segments: string[] = [];
  for (const rawLine of String(text ?? "").split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;

    const hits = [...line.matchAll(LEDGER_SPLIT_DATE)];
    if (hits.length < 2) {
      segments.push(line);
      continue;
    }
    const parts: string[] = [];
    hits.forEach((hit, index) => {
      const start = hit.index ?? 0;
      const end = index + 1 < hits.length ? (hits[index + 1].index ?? line.length) : line.length;
      const segment = line.slice(start, end).trim();
      if (segment) parts.push(segment);
    });
    // 反验不过：整行原样留着，交给后续单笔/多行逻辑，不做牺牲性切分。
    if (!looksLikeHomogeneousLedger(parts)) {
      segments.push(line);
      continue;
    }
    segments.push(...parts);
  }
  return segments;
}

/**
 * 多行流水文本 → 逐行条目（不依赖模型）。
 *
 * 之所以需要它：`batch_table` 规则分支和长文本批量分支会把**用户原文**直接喂给
 * {@link parseItems}，而那段文本不是 JSON，`extractItemsFromText` 必然返回 null，
 * 兜底逻辑于是把「三行三笔」压成「一笔、金额取最后一个数字」。这里按行切分补上这条路径。
 *
 * 金额取该行最后一个数字：流水普遍把金额放在行尾。卡号/尾号先剔除，
 * 避免把「尾号3833」的 3833 认成金额。
 * 少于 2 行能切出条目时返回 null，交给调用方的单笔兜底，避免误伤自然语句。
 */
export function parseLedgerLines(text: string, now: Date): ParsedItem[] | null {
  const lines = splitLedgerSegments(text);
  if (lines.length < 2) return null;

  const items: ParsedItem[] = [];
  for (const line of lines) {
    if (LEDGER_LINE_SUMMARY.test(line)) continue;

    // 依次尝试：完整日期 → 11月01日 → 行首 11-01。第一个命中的就从行里摘掉，
    // 避免日期里的数字被当成金额。
    let dateToken: string | undefined;
    let withoutDate = line;
    const full = line.match(LEDGER_LINE_DATE_FULL);
    const md = full ? null : line.match(LEDGER_LINE_DATE_MD);
    const head = full || md ? null : line.match(LEDGER_LINE_DATE_HEAD);
    if (full) {
      dateToken = `${full[1]}-${full[2].padStart(2, "0")}-${full[3].padStart(2, "0")}`;
      withoutDate = line.replace(full[0], " ");
    } else if (md) {
      dateToken = normalizeMonthDayDate(Number(md[1]), Number(md[2]), now) ?? undefined;
      withoutDate = line.replace(md[0], " ");
    } else if (head) {
      dateToken = normalizeMonthDayDate(Number(head[1]), Number(head[2]), now) ?? undefined;
      withoutDate = line.replace(head[0], " ");
    }

    const amountSource = withoutDate.replace(/(尾号|卡号|账号|\*{2,})\s*\d+/g, " ");
    const candidates = [...amountSource.matchAll(LEDGER_LINE_AMOUNT)]
      .map((m) => Math.abs(Number(m[2].replace(/,/g, ""))))
      .filter((value) => Number.isFinite(value) && value > 0 && value < 1_000_000_000);
    if (!candidates.length) continue;

    const amount = candidates[candidates.length - 1];
    const remark = amountSource
      .replace(LEDGER_LINE_AMOUNT, "$1 ")
      .replace(/[|,，;；:：/]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 60);
    // 既没日期也没描述的行，大概率是页眉页脚或分隔线，不当成流水。
    if (!remark && !dateToken) continue;

    // 「入账」不算收入信号：「消费入账」也是入账，误判会把支出记成收入。
    const isIncome = /(工资|收入|收款|报销|利息|红包)/.test(line);
    items.push({
      rawText: line.slice(0, 200),
      type: isIncome ? "income" : "expense",
      date: normalizeDate(dateToken, line, now),
      amount,
      remark: remark.replace(/(元|块钱|块|RMB)$/i, "").trim() || undefined,
    });
  }

  if (items.length < 2) return null;
  // 多行文本一律要人工过一眼：行内切分是启发式的，不能静默落账。
  return items;
}

export function parseItems(raw: string, now: Date, userTextForContext: string): { items: ParsedItem[]; directImport: boolean } {
  const items = extractItemsFromText(raw);
  if (!items || items.length === 0) {
    const ledgerItems = parseLedgerLines(userTextForContext || raw, now);
    if (ledgerItems) return { items: ledgerItems, directImport: false };
    const ctx = (userTextForContext || raw).trim();
    const fallback: ParsedItem = {
      rawText: ctx.slice(0, 200),
      type: "expense",
      amount: parseAmountLoose(undefined, ctx),
      date: normalizeDate(undefined, ctx, now),
    };
    return { items: [fallback], directImport: isReadyForImport(fallback) };
  }
  const parsedItems = items.map((item) => {
    const rawText = (item.rawText ?? "").trim() || userTextForContext.slice(0, 200) || raw.slice(0, 200);
    const ctxText = `${userTextForContext}\n${rawText}`.trim();
    const typeFromModel = (item.type as ParsedItem["type"]) || "expense";
    const date = normalizeDate(item.date, ctxText, now);
    const itemDirectionText = `${rawText} ${item.remark ?? ""} ${item.category ?? ""} ${item.counterparty ?? ""}`;
    const isExpenseRefund = isExpenseRefundLike(itemDirectionText);
    const type = isExpenseRefund && typeFromModel !== "transfer" && typeFromModel !== "investment"
      ? "expense"
      : typeFromModel;
    const amount = isExpenseRefund && type === "expense"
      ? -parseAmountLoose(item.amount, ctxText)
      : parseAmountLoose(item.amount, ctxText);
    return {
      rawText,
      type,
      date,
      postedAt: typeof item.postedAt === "string" && item.postedAt.trim() ? item.postedAt.trim() : undefined,
      amount,
      accountId: typeof item.accountId === "string" && item.accountId.trim() ? item.accountId.trim() : undefined,
      account: item.account?.trim() ? item.account : undefined,
      fromAccount: item.fromAccount,
      toAccount: item.toAccount,
      categoryId: typeof item.categoryId === "string" && item.categoryId.trim() ? item.categoryId.trim() : undefined,
      category: item.category,
      institutionId: typeof item.institutionId === "string" && item.institutionId.trim() ? item.institutionId.trim() : undefined,
      institution: item.institution,
      remark: item.remark,
      counterparty: item.counterparty,
    };
  });
  const allValid = parsedItems.every(isReadyForImport);
  return { items: parsedItems, directImport: allValid };
}

/** Parse a fund trade expressed in natural language, returning items ready for import */
export function parseFundTradeFromText(
  text: string,
  now: Date,
  fundContext?: { fundCode: string; fundName?: string; accountId: string; cashAccountId?: string } | null,
): { items: ParsedItem[]; directImport: boolean } | null {
  if (!fundContext) {
    // Without fund context: extract fund code from text for basic fund trades
    const fundCodeFromText = text.match(/\b(\d{6})\b/)?.[1];
    if (fundCodeFromText && /\b(买入|卖出|赎回|申购)\b/.test(text)) {
      const isRedeem = /赎回|卖出/.test(text);
      const amtMatch = text.match(/(\d+(?:\.\d+)?)\s*(?:元|块|万)/);
      const amount = amtMatch ? parseFloat(amtMatch[1]) : 0;
      const date = normalizeDate(undefined, text, now);
      return {
        items: [{
          rawText: text.slice(0, 200),
          type: "investment",
          date,
          amount: amount || 0,
          remark: `${isRedeem ? "赎回" : "申购"} ${fundCodeFromText}`,
          category: `基金·${fundCodeFromText}`,
          counterparty: `基金${fundCodeFromText}`,
        }],
        directImport: amount > 0,
      };
    }
    return null;
  }

  const isRedeem = /赎回|卖出/.test(text);
  const isDividendReinvest = /红利转投|红利再投/.test(text);
  const isDividendCash = /现金红利/.test(text);
  const subtype = isRedeem ? "redeem" : isDividendReinvest ? "dividend_reinvest" : isDividendCash ? "dividend_cash" : "buy";

  const amountMatch = text.match(/(\d+(?:\.\d+)?)\s*(?:元|块|万)/);
  const sharesMatch = text.match(/(\d+(?:\.\d+)?)\s*(?:份)/);
  const amount = amountMatch ? parseFloat(amountMatch[1]) : sharesMatch ? parseFloat(sharesMatch[1]) : 0;

  const date = normalizeDate(undefined, text, now);
  const typeLabel = subtype === "redeem" ? "赎回" : subtype === "dividend_cash" ? "现金红利" : subtype === "dividend_reinvest" ? "红利转投" : "申购";

  return {
    items: [{
      rawText: text.slice(0, 200),
      type: "investment",
      date,
      amount: amount || 0,
      remark: `${typeLabel} ${fundContext.fundCode}`,
      category: `基金·${fundContext.fundCode}`,
      counterparty: `基金${fundContext.fundCode}`,
    }],
    directImport: amount > 0,
  };
}
