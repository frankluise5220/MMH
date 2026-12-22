/**
 * 把 .mh8/账单/eml/<银行>/*.eml 转成「一个银行一个 Excel 库文件」。
 *
 * 每个工作簿三个表：
 *   1. 账单清单   —— 每月一张账单的汇总（应还/最低/到期日/额度/周期）
 *   2. 导入MMH    —— MMH 账单导入认得的表头（交易日期/入账日期/卡号末四位/收支大类/
 *                    金额/币种/备注），金额按信用卡口径带符号（支出为正、收入为负），
 *                    备注只用原交易摘要（不拼接时间/金额/字段:值 等结构化信息）
 *                    表头名字不能乱改：交易日/记账日/收支 都不在 MMH 别名表里，或者会被
 *                    微信识别器抢走（交易日期+收支+金额 正好命中微信表头打分）
 *   3. 原始明细   —— 该银行所有账单的原始列并集 + 原始整行，逐字保留原表信息
 *
 * 运行：npx tsx scripts/export-bills-to-excel.ts [--only 银行目录名] [--dry]
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { simpleParser } from "mailparser";
import { emlBodyHtml } from "../src/lib/statement/eml-sheet-reader";

const require = createRequire(import.meta.url);
const XLSX = require("xlsx");

/** 邮件 HTML 里的所有 <table>（含嵌套表）按文档顺序解析成行/单元格。 */
function parseAllTables(html: string): string[][][] {
  const stripCell = (cell: string) =>
    String(cell)
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<[^>]*>/g, "")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
      .replace(/\s+/g, " ")
      .trim();
  const tagRe = /<\/?table\b[^>]*>/gi;
  const stack: number[] = [];
  const found: Array<{ start: number; rows: string[][] }> = [];
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(html))) {
    if (m[0][1] === "/") {
      const start = stack.pop();
      if (start == null) continue;
      const tableHtml = html.slice(start, m.index + m[0].length);
      const rows: string[][] = [];
      for (const tr of tableHtml.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
        const cells: string[] = [];
        for (const td of tr[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)) cells.push(stripCell(td[1]));
        if (cells.some(Boolean)) rows.push(cells);
      }
      if (rows.length) found.push({ start, rows });
    } else {
      stack.push(m.index);
    }
  }
  found.sort((a, b) => a.start - b.start);
  return found.map((item) => item.rows);
}

const EML_ROOT = "e:/fs/wiseme/.mh8/账单/eml";
const OUT_DIR = "e:/fs/wiseme/.mh8/账单/_账单库";
const FULL_OUT_DIR = "e:/fs/wiseme/.mh8/邮箱账单_交易明细";

/** 账户列里的机构简称 → 分机构输出文件的名字（与 `.mh8/账单/eml/<机构>` 目录口径一致） */
const INSTITUTION_FILE_LABEL: Record<string, string> = {
  招行: "招商银行",
  交行: "交通银行",
  兴业: "兴业银行",
  农行: "农业银行",
  建行: "建设银行",
  华夏: "华夏银行",
  光大: "光大银行",
  中行: "中国银行",
  中信: "中信银行",
  平安: "平安银行",
  邮储: "邮储银行",
  工行: "工商银行",
  民生: "民生银行",
  浦发: "浦发银行",
  浙商: "浙商银行",
  中国石化: "中石化加油卡",
  农商行: "江苏农商银行",
};

/** eml 根目录里不是信用卡账单的子目录：话费账单、购物/支付平台通知、广告、邮件归档。 */
const NON_CARD_DIRS = new Set(["江苏移动", "中国移动和包", "京东", "唯品会", "微信支付", "酒店", "广告邮件", "139邮箱", "东方红资产管理", "中盾信安"]);

const args = process.argv.slice(2);
const only = args.includes("--only") ? args[args.indexOf("--only") + 1] : "";
const dry = args.includes("--dry");
const full = args.includes("--full");
const outArg = args.includes("--out") ? args[args.indexOf("--out") + 1] : "";

// ────────────────────────── 文本/金额/日期工具 ──────────────────────────

const isMojibake = (html: string) => {
  if (!html) return false;
  const bad = (html.match(/\uFFFD/g) || []).length;
  if (bad > 5) return true;
  const cjk = (html.match(/[\u4e00-\u9fa5]/g) || []).length;
  return cjk === 0 && /[\u0080-\u00ff]/.test(html);
};

const CURRENCY_RE = /^(?:CNY|RMB|USD|HKD|JPY|EUR|GBP|THB|AUD|CAD|SGD|CHF|TWD|MOP|KRW|NZD|SEK|人民币|美元|港币|日元|欧元|英镑|泰铢)$/i;

function isCurrencyToken(t: string) {
  return CURRENCY_RE.test(String(t || "").replace(/[.:：]/g, ""));
}

function isDateToken(t: string) {
  const s = String(t || "").trim();
  if (/^\d{4}[-/年.]\d{1,2}[-/月.]\d{1,2}(?:日)?(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?$/.test(s)) return true;
  if (/^\d{8}$/.test(s)) return true;
  const compact = s.match(/^(\d{2})(\d{2})$/);
  if (compact) {
    const m = Number(compact[1]);
    const d = Number(compact[2]);
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) return true;
  }
  const mmdd = s.match(/^(\d{1,2})[-/.](\d{1,2})$/);
  if (mmdd) {
    const m = Number(mmdd[1]);
    const d = Number(mmdd[2]);
    return m >= 1 && m <= 12 && d >= 1 && d <= 31;
  }
  return false;
}

function normDate(value: string) {
  const s = String(value || "").trim();
  const valid = (m: string, d: string) => {
    const mm = Number(m);
    const dd = Number(d);
    return mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31;
  };
  let m = s.match(/^(\d{4})[-/年.](\d{1,2})[-/月.](\d{1,2})/);
  if (m) return valid(m[2], m[3]) ? `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}` : "";
  m = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) return valid(m[2], m[3]) ? `${m[1]}-${m[2]}-${m[3]}` : "";
  m = s.match(/^(\d{2})(\d{2})$/);
  if (m && valid(m[1], m[2])) return `${m[1]}-${m[2]}`;
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})$/);
  if (m && valid(m[1], m[2])) return `${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  m = s.match(/^(\d{2})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (m && valid(m[2], m[3])) {
    const yy = Number(m[1]);
    return `${yy >= 70 ? 1900 + yy : 2000 + yy}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  }
  return "";
}

function normalizeCurrency(c: string) {
  const s = String(c || "").toUpperCase();
  const map: Record<string, string> = { RMB: "CNY", 人民币: "CNY", 美元: "USD", 港币: "HKD", 日元: "JPY", 欧元: "EUR", 英镑: "GBP", 泰铢: "THB" };
  return map[s] ?? s;
}

type AmountToken = { value: number; sign: 1 | -1; currency: string; direction: "" | "in" | "out" };

/** 金额格 → {绝对值, 符号, 币种, 明确方向}；不像金额的返回 null */
function parseAmountCell(cell: string, allowBareInteger = false): AmountToken | null {
  const raw = String(cell || "").trim();
  if (!raw || raw.length > 40) return null;
  // 有的账单把负号放在币种符号前（`-￥87.28`、`- ¥34.40`）：先把各种减号统一成 `-`，
  // 再把币种符号/代码从数字里剥掉，否则 `(-?)(\d...)` 取不到负号，退款/还款会被当成正数支出。
  const normalized = raw.replace(/[−－﹣]/g, "-");
  const compact = normalized.replace(/\s+/g, "");
  const numeric = compact.replace(
    /[￥¥＄$]|(?:CNY|RMB|USD|HKD|JPY|EUR|GBP|THB|AUD|CAD|SGD|CHF|TWD|MOP|KRW)(?![A-Z])|(?:人民币|美元|港币|日元|欧元|英镑|泰铢)/gi,
    "",
  );
  const hasCurrency =
    /[￥¥＄$]/.test(compact) ||
    /(?:CNY|RMB|USD|HKD|JPY|EUR|GBP|THB|AUD|CAD|SGD|CHF|TWD|MOP|KRW)(?![A-Z])/i.test(compact) ||
    /(人民币|美元|港币|日元|欧元|英镑|泰铢)/.test(compact);
  const decimal = /-?\d{1,3}(?:,\d{3})*\.\d{2}/.test(numeric) || /-?\d+\.\d{2}(?!\d)/.test(numeric);
  if (!hasCurrency && !decimal && !allowBareInteger) return null;
  const m = numeric.match(/(-?)((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)/);
  if (!m) return null;
  if (!hasCurrency && !decimal && !/^-?\d{1,6}$/.test(numeric)) return null;
  const value = Number(m[2].replace(/,/g, ""));
  if (!Number.isFinite(value)) return null;
  const currency = normalizeCurrency(
    raw.match(/\b(CNY|RMB|USD|HKD|JPY|EUR|GBP|THB|AUD|CAD|SGD|CHF|TWD|MOP|KRW)\b/i)?.[1] ||
      raw.match(/(人民币|美元|港币|日元|欧元|英镑|泰铢)/)?.[1] ||
      "",
  );
  const direction = /[（(](?:存入|收入|贷)[)）]|存入/.test(raw) ? "in" : /[（(](?:支出|借)[)）]|支出/.test(raw) ? "out" : "";
  const sign: 1 | -1 = m[1] === "-" ? -1 : 1;
  return { value: Math.abs(value), sign, currency, direction };
}

// ────────────────────────── 表头角色 ──────────────────────────

type Role = "date" | "post" | "card" | "desc" | "type" | "deposit" | "expend" | "settle" | "trade" | "amount" | "foreign" | "currency" | "skip";

function normalizeHeaderCell(cell: string) {
  return String(cell || "").replace(/\s+/g, "").replace(/[：:]/g, "").toLowerCase();
}

function headerRole(cell: string): Role {
  const t = normalizeHeaderCell(cell);
  if (!t) return "skip";
  if (/卡号|卡末|卡尾号|last4|cardno|cardnumber|信用卡号/.test(t)) return "card";
  if (/交易日|交易日期|交易时间|transdate|transactiondate|消费日期|sold/.test(t)) return "date";
  if (/记账日|入账日期|入账日|入账时间|postdate|posteddate|postingdate/.test(t)) return "post";
  if (/存入|deposit|贷方金额/.test(t)) return "deposit";
  if (/支出|expenditure|借方金额/.test(t)) return "expend";
  if (/入账金额|记账金额|结算币|清算币|settle|paymentcurr/.test(t)) return "settle";
  if (/交易地金额|原始交易金额|transamount|tranamt/.test(t)) return "foreign";
  if (/交易金额|交易币|交易货币|trans\//.test(t)) return "trade";
  if (/人民币金额|金额|amount|发生额/.test(t)) return "amount";
  if (/币种|币别|货币|currency|curr/.test(t)) return "currency";
  if (/交易摘要|交易描述|交易说明|摘要|说明|description|商户|交易地点|交易国家|交易国别|地点/.test(t)) return "desc";
  if (/交易类型|交易种类|业务类型|类型/.test(t)) return "type";
  return "skip";
}

function roleIndexes(header: string[]) {
  const idx: Partial<Record<Role, number[]>> = {};
  header.forEach((cell, i) => {
    const role = headerRole(cell);
    if (role === "skip") return;
    (idx[role] ??= []).push(i);
  });
  return idx;
}

function shortLabel(header: string) {
  const s = String(header || "").trim();
  const cn = s.match(/^[\u4e00-\u9fa5（）()/、·\s]+/);
  const label = (cn ? cn[0] : s).replace(/\s+/g, "").replace(/[（(].*$/, "");
  return label || s.slice(0, 12);
}

// ────────────────────────── 行解析 ──────────────────────────

/** 单格整行（浙商等版式）：把整行文本拆成 token，币种符号与数字合并。 */
function splitBlob(text: string): string[] {
  const parts = String(text).replace(/\u00a0/g, " ").split(/\s+/).filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if ((/^[￥¥$][-+]?$/.test(p) || /^(?:CNY|RMB|USD|HKD|JPY|EUR|GBP|THB)[-+]?$/i.test(p) || /^[￥¥$]$/.test(p) || isCurrencyToken(p)) && i + 1 < parts.length && /^-?\d/.test(parts[i + 1])) {
      out.push(`${p}${parts[i + 1]}`);
      i++;
      continue;
    }
    out.push(p);
  }
  return out;
}

export function rowTokens(cells: string[]): { tokens: string[]; blob: boolean } {
  const nonEmpty = cells.filter(Boolean);
  if (nonEmpty.length === 1 && nonEmpty[0].length > 18 && /\s/.test(nonEmpty[0])) return { tokens: splitBlob(nonEmpty[0]), blob: true };
  return { tokens: cells, blob: false };
}

export function headerScore(tokens: string[]) {
  let score = 0;
  for (const t of tokens) {
    const role = headerRole(t);
    if (role === "date" || role === "post") score += 3;
    else if (role === "card" || role === "desc" || role === "type") score += 2;
    else if (role === "amount" || role === "trade" || role === "settle" || role === "deposit" || role === "expend" || role === "foreign") score += 2;
    else if (role === "currency") score += 1;
  }
  return score;
}

type DetailRow = {
  tradeDate: string;
  postDate: string;
  card4: string;
  desc: string;
  typeText: string;
  amount: number;
  sign: 1 | -1;
  explicit: "" | "in" | "out";
  currency: string;
  extras: Array<[string, string]>;
  cells: string[];
};

const EXPENSE_HINT = /消费|支付|取现|预借|商户|超市|餐饮|加油|网购|网上|POS|缴费|代扣|分期|年费|利息|手续费/;
const INCOME_HINT = /还款|退款|退货|冲正|返现|返还|存入|转入|入账|奖励|红包/;

function isSinopecHeader(header: string[]) {
  const joined = header.join(" ");
  return /油品/.test(joined) && /数量\s*[（(]升/.test(joined) && /金额\s*[（(]元/.test(joined);
}

function sinopecRows(rows: string[][], headerAt: number): DetailRow[] {
  const out: DetailRow[] = [];
  for (let r = headerAt + 1; r < rows.length; r++) {
    const cells = rows[r].map((c) => String(c ?? "").trim());
    if (cells.join("").length < 20) continue;
    if (/^(小计|总计)/.test(cells[0] || "")) continue;
    const date = normDate(cells[2] || "");
    const amount = Number(String(cells[7] || "").replace(/,/g, ""));
    if (!date || !Number.isFinite(amount) || amount === 0) continue;
    const act = cells[3] || "";
    const income = /圈存|充值|转入|退款/.test(act);
    const extras: Array<[string, string]> = [
      ["油品", cells[4]],
      ["数量(升)", cells[5]],
      ["单价(元)", cells[6]],
      ["奖励分值", cells[8]],
      ["余额(元)", cells[9]],
      ["地点", cells[10]],
    ].filter(([, v]) => v && v !== "0" && v !== "0.0" && v !== "*") as Array<[string, string]>;
    out.push({
      tradeDate: date,
      postDate: "",
      card4: "",
      desc: [act, cells[4], cells[10]].filter((v) => v && v !== "*").join(" "),
      typeText: act,
      amount: Math.abs(amount),
      sign: 1,
      explicit: income ? "in" : "out",
      currency: "CNY",
      extras,
      cells,
    });
  }
  return out;
}

type ParsedRow = DetailRow | null;

/**
 * 账单尾部的说明文字（农行「约定还款」那一行后面会粘上整段温馨提示）：
 * 一旦 token 命中这些开头就截断，否则整段说明会跑进备注。
 */
const FOOTER_TOKEN_RE = /^(【温馨提示】|温馨提示|亲爱的用户|如果您对账单|如有任何问题|欢迎您登录|具体积分细则|持.{0,8}信用卡刷卡|.{0,4}小时客服热线|.{0,4}客服热线|以上(?:信息|内容)|本(?:账单|邮件)仅供)/;

/** 摘要格内粘上的说明文字（整格一个字符串，token 截断吃不掉） */
const DESC_FOOTER_RE = /【温馨提示】|温馨提示|消费者权益保护|按照《征信业管理条例》|平安银行信用卡中心|平安银行在此温馨提醒|尊敬的客户|如有任何问题|欢迎您登录|账单分期申请办理成功后|\*{3,}|★|客服热线|退订/;

/** 账单摘要区词汇：出现即不是明细行 */
const SUMMARY_AREA_RE = /本期应还款额|账户账单金额|信用额度为您|积分余额|Transaction\s*Details|Statement\s*Balance|Minimum\s*Payment/i;

function trimFooterTokens(visible: string[]) {
  const cut = visible.findIndex((t) => FOOTER_TOKEN_RE.test(t));
  return cut > 2 ? visible.slice(0, cut) : visible;
}

/** 行 token / 单元格 → DetailRow（aligned = 行宽与表头一致，可按列取值） */
function makeRow(rawVisible: string[], header: string[], cells: string[], aligned: boolean, sectionCard: string): ParsedRow {
  const visible = trimFooterTokens(rawVisible);
  const joined = visible.join(" ");
  if (visible.length <= 2 && !visible.some(isDateToken)) return null;
  if (/^(小计|总计|合计|Total|Subtotal)/i.test(joined)) return null;
  if (/账单说明|金额符号说明|温馨提示/.test(joined) && visible.length < 10) return null;
  if (/分期总额\s*[（(]\s*不计入账单\s*[)）]/.test(joined)) return null;
  // 账单摘要区（本期余额/应还款额/积分）里的数字会被当成金额、日期被当成交易日，
  // 出来就是一条「本期应还款 3729.89」的假流水；摘要区词汇一律不当明细行。
  if (SUMMARY_AREA_RE.test(joined)) return null;

  const roles = roleIndexes(header);
  const rawDates = visible.filter(isDateToken);
  // 日期必须能规整成 yyyy-mm-dd（源数据里有「20150200」这种坏日期，不能原样带进库）
  const dates = rawDates.map((t) => normDate(t)).filter(Boolean);
  const amountEntries = visible
    .map((t) => ({ cell: t, amt: parseAmountCell(t) }))
    .filter((x): x is { cell: string; amt: AmountToken } => Boolean(x.amt));
  if (!dates.length || !amountEntries.length) return null;
  if (headerScore(visible) >= 8) return null;

  let card4 = "";
  let desc = "";
  let typeText = "";
  if (aligned) {
    for (const i of roles.card ?? []) if (/^\d{4}$/.test(cells[i]) && !isDateToken(cells[i])) card4 = cells[i];
    desc = (roles.desc ?? []).map((i) => cells[i]).filter(Boolean).join(" ");
    typeText = (roles.type ?? []).map((i) => cells[i]).filter(Boolean).join(" ");
  } else {
    const cand = visible.find((t) => /^\d{4}$/.test(t) && !isDateToken(t));
    if (cand) card4 = cand;
  }
  if (!card4) card4 = sectionCard;

  const amountCols = (["deposit", "expend", "settle", "trade", "amount", "foreign"] as Role[])
    .flatMap((role) => (roles[role] ?? []).map((i) => ({ i, role })))
    .sort((a, b) => a.i - b.i);
  const colAmounts = aligned
    ? amountCols
        .map(({ i, role }) => ({ role, amt: parseAmountCell(cells[i]) }))
        .filter((x): x is { role: Role; amt: AmountToken } => Boolean(x.amt))
    : [];
  const pool = colAmounts.length
    ? colAmounts
    : amountEntries.map((x, i) => ({ role: (amountCols[i]?.role ?? "amount") as Role, amt: x.amt }));
  let picked: { role: Role; amt: AmountToken } | null = null;
  if (pool.length === 1) picked = pool[0];
  else if (pool.length > 1) {
    picked =
      pool.find((x) => x.role === "amount") ??
      pool.find((x) => x.role === "settle") ??
      pool.find((x) => x.role === "deposit") ??
      pool.find((x) => x.role === "expend") ??
      pool[pool.length - 1];
    // 未对齐的多币种行（原币金额 + 入账金额）：入账金额在最后一列；
    // 取最后一列金额，避免误拿「2520.00 THB」这类原币金额，也避免把 0 元优惠行算成交易。
    if (!colAmounts.length) picked = pool[pool.length - 1];
  }
  if (!picked) return null;

  if (!desc) {
    const skip = new Set<string>();
    visible.forEach((t) => {
      if (isDateToken(t) || isCurrencyToken(t) || parseAmountCell(t)) skip.add(t);
      if (/^\d{4}$/.test(t) && t === card4) skip.add(t);
      if (/^(存入|支出|收入|余额|积分|合计|小计|总计|[-+＝=])$/.test(t)) skip.add(t);
      if (/^null/i.test(t)) skip.add(t);
      if (/^(CN|US|HK|JP|TH|SG|AU|GB|FR|DE|IT|ES|KR|TW|MO)$/.test(t)) skip.add(t);
    });
    desc = visible.filter((t) => !skip.has(t)).join(" ");
  }
  // 摘要格本身就是「商户 + 整段银行说明」时，在说明文字处截断
  const descCut = desc.search(DESC_FOOTER_RE);
  if (descCut > 3) desc = desc.slice(0, descCut).trim();
  // 说明性文字/只剩数字的「摘要」不是交易（招行分期说明行即如此）
  if (/^★|^\d+\s+\d+$/.test(desc)) return null;
  if (!desc || desc.length < 1) return null;

  let explicit: "" | "in" | "out" = picked.amt.direction || (amountEntries[0]?.amt.direction ?? "");
  if (!explicit && (roles.deposit?.length || roles.expend?.length) && aligned) {
    const dep = (roles.deposit ?? []).some((i) => (parseAmountCell(cells[i])?.value ?? 0) > 0);
    const exp = (roles.expend ?? []).some((i) => (parseAmountCell(cells[i])?.value ?? 0) > 0);
    if (dep && !exp) explicit = "in";
    if (exp && !dep) explicit = "out";
  }

  const extras: Array<[string, string]> = [];
  if (aligned) {
    header.forEach((h, i) => {
      const role = headerRole(h);
      if (role !== "skip" && role !== "foreign") return;
      const v = cells[i];
      if (!v) return;
      extras.push([shortLabel(h), v]);
    });
  }

  return {
    tradeDate: dates[0] ?? "",
    postDate: dates[1] ?? "",
    card4,
    desc,
    typeText,
    amount: picked.amt.value,
    sign: picked.amt.sign,
    explicit,
    currency: picked.amt.currency,
    extras,
    cells,
  };
}

export function extractRows(rows: string[][], headerAt: number): { rows: DetailRow[]; header: string[] } {
  const header = rowTokens(rows[headerAt].map((c) => String(c ?? "").trim())).tokens;
  if (isSinopecHeader(header)) return { rows: sinopecRows(rows, headerAt), header };
  // 招行账单末尾的「分期计划」表（分期日期/卡号后4位/分期总金额/每期本金）不是流水：
  // 分期总金额与消费本身重复，逐行读进来会把同一笔钱算两遍。
  const headerText = header.join("");
  if (/分期日期/.test(headerText) && /每期本金|分期总金额/.test(headerText)) return { rows: [], header };
  const out: DetailRow[] = [];
  let sectionCard = "";

  for (let r = headerAt + 1; r < rows.length; r++) {
    let cells = rows[r].map((c) => String(c ?? "").trim());
    while (cells.length > header.length && !cells[0]) cells.shift();
    const { tokens, blob } = rowTokens(cells);
    const visible = tokens.filter(Boolean);
    if (!visible.length) continue;
    const sectionMatch =
      visible.join(" ").match(/（(\d{4})）\s*(?:主卡|附属卡|副卡)/) ||
      visible.join(" ").match(/(?:卡号末四位|卡号后四位|卡尾号|末四位|后四位)\s*[:：]?\s*(\d{4})|[*＊]{2,}\s*(\d{4,})(?!\d)/);
    if (sectionMatch) {
      const raw = sectionMatch[1] || sectionMatch[2] || "";
      sectionCard = raw.length > 4 ? raw.slice(-4) : raw;
    }
    const row = makeRow(visible, header, cells, !blob && cells.length === header.length, sectionCard);
    if (row) out.push(row);
  }
  return { rows: out, header };
}

/**
 * 整段文字是一格（招行/中信老版式）：表头与全部明细都在同一格文本里，
 * 按「日期开始、已出现金额即收尾」把 token 流切成逐笔。
 */
export function extractBlobFlow(rows: string[][], headerAt: number): { rows: DetailRow[]; header: string[] } {
  const tokens = rows.slice(headerAt).flatMap((r) => rowTokens(r.map((c) => String(c ?? "").trim())).tokens.filter(Boolean));
  let dataStart = -1;
  for (let i = 1; i < tokens.length - 1; i++) {
    if (!isDateToken(tokens[i])) continue;
    // 上一格还是表头字段（招行第一笔只有交易日），或后面紧跟第二个日期 → 明细起点
    if (isDateToken(tokens[i + 1]) || headerRole(tokens[i - 1]) !== "skip") {
      dataStart = i;
      break;
    }
  }
  if (dataStart < 0) dataStart = tokens.findIndex((t, i) => i > 0 && isDateToken(t));
  if (dataStart < 0) return { rows: [], header: [] };

  const header = tokens.slice(0, dataStart).filter((t) => headerRole(t) !== "skip");
  const segments: string[][] = [];
  let cur: string[] = [];
  for (const t of tokens.slice(dataStart)) {
    const startsNew = isDateToken(t) && cur.some((x) => parseAmountCell(x));
    if (startsNew) {
      segments.push(cur);
      cur = [t];
      continue;
    }
    cur.push(t);
  }
  if (cur.length) segments.push(cur);

  const out: DetailRow[] = [];
  let sectionCard = "";
  for (const seg of segments) {
    const sectionMatch = seg.join(" ").match(/(?:卡号末四位|卡号后四位|卡尾号|末四位|后四位)\s*[:：]?\s*(\d{4})|[*＊]{2,}\s*(\d{4,})(?!\d)/);
    if (sectionMatch) {
      const raw = sectionMatch[1] || sectionMatch[2] || "";
      sectionCard = raw.length > 4 ? raw.slice(-4) : raw;
    }
    const row = makeRow(seg, header, seg, false, sectionCard);
    if (row) out.push(row);
  }
  return { rows: out, header };
}

// ────────────────────────── 每封邮件 ──────────────────────────

export async function loadHtml(file: string) {
  const buf = fs.readFileSync(file);
  const parsed: any = await simpleParser(buf);
  let html = String(parsed.html || "");
  if (!html || isMojibake(html)) {
    const fixed = emlBodyHtml(buf.toString("latin1"));
    if (fixed && (!html || isMojibake(html) || fixed.length > html.length * 0.5)) html = fixed;
  }
  return { html, subject: String(parsed.subject || ""), date: parsed.date ? new Date(parsed.date) : null };
}

type Statement = {
  file: string;
  subject: string;
  month: string;
  card4: string;
  cycle: string;
  dueDate: string;
  amount: number | null;
  minPayment: number | null;
  creditLimit: number | null;
  header: string[];
  rows: DetailRow[];
  cardTotals: CardTotal[];
  directionHint: "" | "positive" | "negative";
};

function monthFromSubject(subject: string, date: Date | null, file = "") {
  let m = subject.match(/(20\d{2})\s*年\s*(\d{1,2})\s*月/);
  if (m) return `${m[1]}-${m[2].padStart(2, "0")}`;
  m = subject.match(/(20\d{2})[-\/](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, "0")}`;
  if (date) return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
  // 主题里没写账期、邮件头也没有 Date（中信个别邮件）→ 用归档文件名里的日期
  m = file.match(/(20\d{2})-(\d{2})-\d{2}/);
  return m ? `${m[1]}-${m[2]}` : "";
}

type CardTotal = {
  card4: string;
  prevBalance: number | null;
  prevPaid: number | null;
  newAmount: number | null;
  newBalance: number | null;
  minPayment: number | null;
};

type CardTotalKey = keyof Omit<CardTotal, "card4">;
type CardTotalLabel = CardTotalKey | "card";

const CARD_TOTAL_LABELS: Array<{ key: CardTotalLabel; re: RegExp }> = [
  { key: "card", re: /^卡号$|卡号末四位|卡号后四位/ },
  { key: "prevBalance", re: /上期应还款额|上期对账单金额|上期账单金额/ },
  { key: "prevPaid", re: /上期已还款额|上期已还款金额/ },
  { key: "newAmount", re: /本期新增金额|本期新增账款/ },
  { key: "newBalance", re: /本期应还款额|本期账单余额/ },
  { key: "minPayment", re: /最低还款额/ },
];

/**
 * 账单汇总按卡/整户取数，两种常见版式：
 *   - 中信：表头「卡号 上期应还款额 - 上期已还款额 + 本期新增金额 = 本期应还款额 最低还款额」，
 *     每张卡的数值行各是一张小表；
 *   - 邮储：「本期账单余额 = 上期对账单金额 - 上期已还款金额 + 本期新增账款 + …」，
 *     表头下一行就是数值。
 */
function extractCardTotals(tables: string[][][]): CardTotal[] {
  const out: CardTotal[] = [];
  let activeLabels: CardTotalKey[] | null = null;
  let consumed = 0;
  const pushTotal = (labels: CardTotalKey[], card4: string, values: number[]) => {
    const total: CardTotal = {
      card4,
      prevBalance: null,
      prevPaid: null,
      newAmount: null,
      newBalance: null,
      minPayment: null,
    };
    labels.forEach((key, index) => {
      if (index < values.length) total[key] = values[index];
    });
    out.push(total);
  };
  for (const table of tables) {
    for (let r = 0; r < table.length; r++) {
      const cells = table[r].map((c) => String(c ?? "").trim()).filter(Boolean);
      if (!cells.length) continue;
      const labels = cells
        .map((cell) => CARD_TOTAL_LABELS.find((item) => item.re.test(cell))?.key)
        .filter((key): key is CardTotalLabel => Boolean(key));
      const dataLabels = labels.filter((key): key is CardTotalKey => key !== "card");
      const hasNew = dataLabels.includes("newAmount") || dataLabels.includes("newBalance");
      const hasPrev = dataLabels.includes("prevBalance") || dataLabels.includes("prevPaid");
      if (hasNew && hasPrev && dataLabels.length >= 2) {
        const nextRow = table[r + 1]?.map((c) => String(c ?? "").trim()).filter(Boolean) ?? [];
        const nextValues = nextRow
          .map((c) => parseAmountCell(c))
          .filter((amt): amt is AmountToken => Boolean(amt))
          .map((amt) => amt.sign * amt.value);
        if (nextRow.length && nextValues.length >= dataLabels.length && !nextRow.some(isDateToken)) {
          const cardCell = nextRow.find((c) => /(\d{4})$/.test(c) && (/\*/.test(c) || /^\d{4}$/.test(c)));
          pushTotal(dataLabels, cardCell ? cardCell.slice(-4) : "", nextValues);
          activeLabels = null;
          r += 1;
          continue;
        }
        activeLabels = dataLabels;
        consumed = 0;
        continue;
      }
      if (!activeLabels) continue;
      if (cells.some(isDateToken)) {
        activeLabels = null;
        continue;
      }
      const cardCell = cells.find((c) => /(\d{4})$/.test(c) && (/\*/.test(c) || /^\d{4}$/.test(c)));
      if (!cardCell) {
        if (consumed > 0) activeLabels = null;
        continue;
      }
      const values = cells
        .filter((c) => c !== cardCell)
        .map((c) => parseAmountCell(c))
        .filter((amt): amt is AmountToken => Boolean(amt))
        .map((amt) => amt.sign * amt.value);
      if (values.length < activeLabels.length) {
        activeLabels = null;
        continue;
      }
      pushTotal(activeLabels, cardCell.slice(-4), values);
      consumed += 1;
    }
  }
  return out;
}

/** 账单正文里的「金额符号说明」：+ 号表示支出 / - 号表示还款 / 支出为负 等。 */
function detectSignLegend(text: string) {
  const compact = text.replace(/\s+/g, "");
  if (/支出为[-−—]|支出为负|支出以负|支出用负|支出记负|负数表示支出|[-−—]号(?:表示|代表|为)?支出/.test(compact)) {
    return "negative" as const;
  }
  if (/支出为\+|支出为正|支出以正|支出用正|正数表示支出|\+号(?:表示|代表|为)?支出/.test(compact)) {
    return "positive" as const;
  }
  return "";
}

function summaryOf(tables: string[][][]) {
  const flat = tables.map((t) => t.map((r) => r.join(" ")).join(" ")).join(" ").replace(/\s+/g, " ");
  const out: Record<string, string | number> = {};
  const num = (s: string) => Number(s.replace(/[,\s￥¥]/g, ""));
  // 金额前面常紧贴「￥/¥」，所以标签后的填充不能排除货币符号，只能排除数字
  const AMT = "([￥¥]?\\s*-?\\s*[\\d,]+(?:\\.\\d{1,2})?)";
  // 应还/最低还款一定带两位小数，不加限制会把「卡号」「年份」当成金额
  const AMT_DEC = "([￥¥]?\\s*-?\\s*[\\d,]+\\.\\d{2})";
  let m = flat.match(/(20\d{2}[-\/年.]\d{1,2}[-\/月.]\d{1,2})\s*(?:至|到|~|—|－|-)\s*(20\d{2}[-\/年.]\d{1,2}[-\/月.]\d{1,2})/);
  if (m) out.cycle = `${normDate(m[1])} ~ ${normDate(m[2])}`;
  m = flat.match(/(?:到期还款日|最后还款日|本期还款日|Payment\s*Due\s*Date)[^\d]{0,24}(20\d{2}[-\/年.]\d{1,2}[-\/月.]\d{1,2}|20\d{6})/i);
  if (m) out.dueDate = normDate(m[1]);
  m = flat.match(new RegExp(`(?:本期应还(?:款)?(?:金额|总额|额)?|本期账单余额|账户账单金额|New\\s*Balance)[^\\d]{0,16}${AMT_DEC}`, "i"));
  if (m) out.amount = num(m[1]);
  m = flat.match(new RegExp(`(?:最低还款额|最低应还(?:款)?|Min\\.?\\s*Payment)[^\\d]{0,16}${AMT_DEC}`, "i"));
  if (m) out.minPayment = num(m[1]);
  m = flat.match(new RegExp(`(?:信用额度|Credit\\s*Limit|卡片?消费额度|户口消费额度)[^\\d]{0,16}${AMT}`, "i"));
  if (m) {
    const limit = num(m[1]);
    // 「信用额度 2011 年调整」之类的年份、卡号都不是额度
    const looksLikeYear = limit >= 1900 && limit <= 2100 && !/[.,]/.test(m[1]);
    if (!looksLikeYear && limit < 1e7) out.creditLimit = limit;
  }
  return out;
}

/** 叶子表格（内部不再嵌套 table）按文档顺序取出；农行等把表头与每条明细拆成了不同的表。 */
export function collectLeafTables(html: string): string[][][] {
  const tagRe = /<\/?table\b[^>]*>/gi;
  const stack: Array<{ start: number; hasChild: boolean }> = [];
  const leaves: Array<{ start: number; end: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(html))) {
    if (m[0][1] === "/") {
      const open = stack.pop();
      if (!open) continue;
      if (!open.hasChild) leaves.push({ start: open.start, end: m.index + m[0].length });
    } else {
      if (stack.length) stack[stack.length - 1].hasChild = true;
      stack.push({ start: m.index, hasChild: false });
    }
  }
  leaves.sort((a, b) => a.start - b.start);
  const out: string[][][] = [];
  for (const leaf of leaves) out.push(parseAllTables(html.slice(leaf.start, leaf.end))[0] ?? []);
  return out;
}

/** 同一份账单里「电脑版 + 手机版」会把整表重复一遍：只有整条明细流恰好是同一段的整数次重复时才折叠成一份。
 *  不能按「每行出现次数 ÷ 重复倍数」折叠：账单里真实存在同日期、同摘要、同金额的多笔交易（如两笔 10 元电费），
 *  那样会被误删一笔。 */
function dedupeRows(rows: DetailRow[]): DetailRow[] {
  if (rows.length < 2) return rows;
  const keyOf = (r: DetailRow) => `${r.tradeDate}|${r.desc}|${r.amount}|${r.sign}|${r.card4}`;
  const keys = rows.map(keyOf);
  for (let p = 1; p * 2 <= rows.length; p++) {
    if (rows.length % p !== 0) continue;
    let repeated = true;
    for (let i = p; i < rows.length; i++) {
      if (keys[i] !== keys[i - p]) {
        repeated = false;
        break;
      }
    }
    if (repeated) return rows.slice(0, p);
  }
  return rows;
}

export async function parseStatement(file: string): Promise<Statement | null> {
  const { html, subject, date } = await loadHtml(file);
  if (!html) return null;
  const tables = parseAllTables(html) as string[][][];
  const leafTables = collectLeafTables(html);
  if (!tables.length && !leafTables.length) return null;

  let best: { header: string[]; rows: DetailRow[]; score: number; quality: number } | null = null;
  const hasDateRole = (header: string[]) => header.some((h) => headerRole(h) === "date" || headerRole(h) === "post");
  const consider = (rows: string[][]) => {
    for (let i = 0; i < rows.length; i++) {
      const rowTokenInfo = rowTokens(rows[i] ?? []);
      const headerTokens = rowTokenInfo.tokens;
      if (headerScore(headerTokens) < 6) continue;
      // 表头与明细挤在同一格文本里（招行/中信老版式），或每行都是整格文本（平安 sohu 新模板）→ 按 token 流切行
      const sameRowData = headerTokens.some(isDateToken);
      const parsed = sameRowData || rowTokenInfo.blob ? extractBlobFlow(rows, i) : extractRows(rows, i);
      if (!parsed.rows.length || !hasDateRole(parsed.header)) continue;
      const score = parsed.rows.length * 10 + headerScore(headerTokens);
      // 嵌套布局表会把整封邮件塞进一个格子里；同样的内容一旦有正常多列候选就优先用后者
      const quality = rowTokenInfo.blob ? 0 : 1;
      if (
        !best ||
        quality > best.quality ||
        (quality === best.quality && (score > best.score || (score === best.score && parsed.rows.length > best.rows.length)))
      )
        best = { header: parsed.header, rows: parsed.rows, score, quality };
      return;
    }
  };

  // 1) 叶子表按文档顺序连成一条流（表头与明细分表的版式必需）
  const stream = leafTables.flatMap((t) => t.map((r) => r.map((c) => String(c ?? "").trim())));
  consider(stream);
  // 2) 整表模式（明细本来就在一张表里）
  for (const table of tables) consider(table.map((r) => r.map((c) => String(c ?? "").trim())));
  // 3) 表头与每条明细各是一张独立的窄表（民生/平安 sohu 版式）：把独立表头补给明细表。
  //    整格 blob 候选（整封邮件被塞进一个格子）常常只凑出一两条假行，不能拦住这条分支。
  if (!best || best.quality === 0) {
    const headerCandidates: Array<{ header: string[]; row: string[]; nonBlob: boolean; score: number; tableIndex: number }> = [];
    for (let ti = 0; ti < tables.length; ti++) {
      const table = tables[ti];
      for (const raw of table) {
        const row = raw.map((c) => String(c ?? "").trim());
        if (Math.max(0, ...row.map((c) => c.length)) > 400) continue;
        const rt = rowTokens(row);
        if (headerScore(rt.tokens) < 6) continue;
        if (rt.tokens.some(isDateToken)) continue;
        const roles = rt.tokens.map(headerRole);
        if (!roles.includes("date") && !roles.includes("post")) continue;
        if (!roles.includes("desc") && !roles.includes("type") && !roles.includes("amount")) continue;
        headerCandidates.push({ header: rt.tokens, row, nonBlob: !rt.blob, score: headerScore(rt.tokens), tableIndex: ti });
      }
    }
    headerCandidates.sort((a, b) => Number(b.nonBlob) - Number(a.nonBlob) || b.score - a.score || b.row.length - a.row.length);
    const headerPick = headerCandidates[0];
    if (headerPick) {
      let splitBest: { header: string[]; rows: DetailRow[]; score: number; quality: number } | null = null;
      for (let ti = headerPick.tableIndex + 1; ti < tables.length; ti++) {
        const table = tables[ti];
        const rows = table.map((r) => r.map((c) => String(c ?? "").trim()));
        if (Math.max(0, ...rows.flat().map((c) => c.length)) > 5000) continue;
        const dataRows = rows.filter((row) => {
          const rt = rowTokens(row);
          return rt.tokens.some(isDateToken) && rt.tokens.some((t) => parseAmountCell(t));
        });
        if (!dataRows.length) continue;
        // 缺的“行”只能是无日期/金额的标题、分组卡头、空行或页脚，否则说明这不是明细表
        const benign = rows
          .filter((row) => {
            const rt = rowTokens(row);
            return !(rt.tokens.some(isDateToken) && rt.tokens.some((t) => parseAmountCell(t)));
          })
          .every((row) => {
            const joined = row.join(" ").trim();
            if (!joined) return true;
            const tokens = rowTokens(row).tokens.filter(Boolean);
            if (tokens.length <= 1) return true;
            return /（\d{4}）|主卡|附属卡|副卡|其他\s*Other|合计|小计|总计|Total/i.test(joined);
          });
        if (!benign && dataRows.length / rows.length < 0.8) continue;
        // 保留分组/卡号标题行，extractRows 靠它们切换每笔归属的卡号末四位
        const combined = [headerPick.row, ...rows];
        const parsed = extractRows(combined, 0);
        if (!parsed.rows.length || !hasDateRole(parsed.header)) continue;
        if (!splitBest || parsed.rows.length > splitBest.rows.length) {
          splitBest = { header: headerPick.header, rows: parsed.rows, score: parsed.rows.length * 10, quality: 0 };
        }
      }
      if (splitBest) {
        const sbest = splitBest as { header: string[]; rows: DetailRow[]; score: number; quality: number };
        if (!best || sbest.rows.length >= (best as { rows: DetailRow[] }).rows.length) best = sbest;
      }
    }
  }
  if (!best) return null;

  const month = monthFromSubject(subject, date, path.basename(file));
  const completeYear = (d: string) => {
    const m = d.match(/^(\d{1,2})[-/.](\d{1,2})$/);
    if (!m || !/^\d{4}-\d{2}$/.test(month)) return d;
    const billYear = Number(month.slice(0, 4));
    const billMonth = Number(month.slice(5, 7));
    const mm = Number(m[1]);
    return `${mm > billMonth + 1 ? billYear - 1 : billYear}-${String(mm).padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  };
  // best 只在闭包里赋值，TS 的控制流分析看不到，这里显式断言成已筛掉的非空类型。
  const picked = best as { header: string[]; rows: DetailRow[]; score: number; quality: number };
  const plainText = html.replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ");
  const fallbackCard =
    plainText.match(/(?:卡号末四位|卡号后四位|卡尾号|末四位|后四位)\s*[:：]?\s*(\d{4})/)?.[1] ||
    plainText.match(/[*＊]{2,}\s*(\d{4})(?!\d)/)?.[1] ||
    plainText.match(/卡号[^0-9]{0,12}\d{4,}\s*[*＊]+\s*(\d{4})(?!\d)/)?.[1] ||
    "";
  if (fallbackCard) {
    for (const r of picked.rows) if (!r.card4) r.card4 = fallbackCard;
  }
  const rows = dedupeRows(picked.rows).map((r) => ({ ...r, tradeDate: completeYear(r.tradeDate), postDate: completeYear(r.postDate) }));
  const summary = summaryOf(tables);
  const cardCount = new Map<string, number>();
  rows.forEach((r) => r.card4 && cardCount.set(r.card4, (cardCount.get(r.card4) || 0) + 1));
  const card4 = [...cardCount.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
  const cardTotals = extractCardTotals(leafTables).map((t) => (t.card4 ? t : { ...t, card4 }));
  const mainTotal = cardTotals.find((t) => t.card4 === card4) ?? (cardTotals.length === 1 ? cardTotals[0] : undefined);
  if (summary.amount == null && mainTotal?.newBalance != null) summary.amount = mainTotal.newBalance;
  if (summary.minPayment == null && mainTotal?.minPayment != null) summary.minPayment = mainTotal.minPayment;
  const directionHint = detectSignLegend(
    `${html.replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ")} ${tables
      .map((t) => t.map((r) => r.join(" ")).join(" "))
      .join(" ")}`,
  );

  return {
    file: path.basename(file),
    subject,
    month,
    card4,
    cycle: String(summary.cycle ?? ""),
    dueDate: String(summary.dueDate ?? ""),
    amount: summary.amount != null ? Number(summary.amount) : null,
    minPayment: summary.minPayment != null ? Number(summary.minPayment) : null,
    creditLimit: summary.creditLimit != null ? Number(summary.creditLimit) : null,
    header: picked.header,
    rows,
    cardTotals,
    directionHint,
  };
}

// ────────────────────────── 方向与备注 ──────────────────────────

/**
 * 用账单汇总金额校验「金额正负号 = 支出还是收入」：每张卡「本期新增金额 − 上期已还款额」
 * 应等于该卡全部流水按方向折算后的净额（支出为正、收入为负）。
 * 中信 4609 实测：单条「银联商户 -1,606.00」把关键词投票带成负数=支出，
 * 按汇总算 3,473.00 − 1,606.00 = 1,867.00 与「本期新增金额」完全一致，可纠正方向。
 */
function inferDirectionFromCardTotals(rows: DetailRow[], cardTotals: CardTotal[]) {
  if (!cardTotals.length) return null;
  const totalsByCard = new Map(cardTotals.map((t) => [t.card4, t]));
  const matchCount = (direction: "positive" | "negative") => {
    const netByCard = new Map<string, number>();
    for (const row of rows) {
      if (!row.amount || !row.card4 || !totalsByCard.has(row.card4)) continue;
      const isExpense = row.explicit
        ? row.explicit === "out"
        : direction === "positive" ? row.sign === 1 : row.sign === -1;
      netByCard.set(row.card4, (netByCard.get(row.card4) ?? 0) + (isExpense ? row.amount : -row.amount));
    }
    let matched = 0;
    for (const [card4, net] of netByCard) {
      const total = totalsByCard.get(card4)!;
      if (total.newAmount == null) continue;
      const target = total.newAmount - (total.prevPaid ?? 0);
      if (Math.abs(net - target) <= 0.05) matched += 1;
    }
    return matched;
  };
  const positive = matchCount("positive");
  const negative = matchCount("negative");
  if (positive > negative) return "positive" as const;
  if (negative > positive) return "negative" as const;
  return null;
}

/**
 * 每张账单的「金额正负号 = 支出还是收入」。
 *
 * 0) 银行口径固定的直接取银行口径：华夏银行信用卡账单正数=支出、负数=还款/退款
 *    （与 src/lib/statement/hxb-credit-card.ts 一致；不能靠摘要投票，像「积分换年费 -680」
 *    这种负数退款行会被投成支出方向，把整张账单的正负号翻过来）；
 * 1) 表头自己写了的以表头为准（农行 ETC 账单列名就是「入账金额/币种(支出为-)」，
 *    这类账单里消费全是负数，靠关键词推断会因为摘要里没有「消费/支付」而整体反向）；
 * 2) 账单汇总有「本期新增金额」的按金额对比校验（优先于关键词投票）；
 * 3) 否则用消费类摘要的行投票；
 * 4) 都没有就按信用卡惯例：正数=支出。
 */
const BANK_DIRECTION: Record<string, "positive" | "negative"> = {
  华夏银行: "positive",
};

function resolveDirection(
  rows: DetailRow[],
  header: string[] = [],
  cardTotals: CardTotal[] = [],
  directionHint: "" | "positive" | "negative" = "",
  bank = "",
) {
  if (directionHint) return directionHint;
  const known = BANK_DIRECTION[bank];
  if (known) return known;
  const headerText = header.join(" ");
  if (/支出为\s*[-−—]|支出为负|支出以负|支出用负|负数表示支出|支出记负/.test(headerText)) return "negative";
  if (/收入为\s*[-−—]|收入为负/.test(headerText)) return "positive";
  const fromTotals = inferDirectionFromCardTotals(rows, cardTotals);
  if (fromTotals) return fromTotals;
  const hint = rows.filter((r) => r.explicit === "" && EXPENSE_HINT.test(r.desc) && !INCOME_HINT.test(r.desc));
  const negative = hint.filter((r) => r.sign === -1).length;
  const positive = hint.length - negative;
  return negative > positive ? "negative" : "positive";
}

/**
 * 单行是支出还是收入。
 *
 * 交行账单是个反例：整张表只有一列「交易币种/金额」，还款、退货也是正数，
 * 正负号不含任何方向信息，只有摘要能判断（「转帐还款」「消费退货」）；
 * 而这类摘要同时含「消费」与「退货」两个词，所以收入词要先于支出词。
 *
 * 收入词没命中的行按符号 + 账单方向判断：符号与支出方向相反的是退款/冲减
 * （中信「银联商户 -1,606.00」带「商户」二字，但负数在正数=支出的账单里是流入，
 * 不能再被消费关键词判成支出）。
 */
function classifyExpense(row: DetailRow, direction: "positive" | "negative") {
  if (row.explicit) return row.explicit === "out";
  if (INCOME_HINT.test(row.desc)) return false;
  return direction === "positive" ? row.sign === 1 : row.sign === -1;
}

// ────────────────────────── 主流程 ──────────────────────────
type BankResult = { bank: string; statements: Statement[]; duplicates: number; skippedNoRows: number };

/** 跨银行目录的同一封邮件（如「其他」目录里的中国银行副本）只处理一次 */
const GLOBAL_FILE_HASHES = new Set<string>();

async function runBank(dirName: string): Promise<BankResult> {
  const dir = path.join(EML_ROOT, dirName);
  const files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".eml")).sort();
  const statements: Statement[] = [];
  const seen = new Set<string>();
  let duplicates = 0;
  let skippedNoRows = 0;

  for (let i = 0; i < files.length; i++) {
    if ((i + 1) % 50 === 0) process.stderr.write(`  ${dirName}: ${i + 1}/${files.length}\n`);
    const filePath = path.join(dir, files[i]);
    let st: Statement | null = null;
    try {
      const fh = crypto.createHash("md5").update(fs.readFileSync(filePath)).digest("hex");
      if (GLOBAL_FILE_HASHES.has(fh)) {
        duplicates++;
        continue;
      }
      GLOBAL_FILE_HASHES.add(fh);
      st = await parseStatement(filePath);
    } catch {
      st = null;
    }
    if (!st || !st.rows.length) {
      skippedNoRows++;
      continue;
    }
    const sig = crypto
      .createHash("sha1")
      .update(
        `${st.card4}|${st.rows
          .map((r) => `${r.tradeDate}|${r.postDate}|${r.card4}|${r.desc}|${r.amount}|${r.sign}|${r.explicit}|${r.currency}`)
          .sort()
          .join(";")}`,
      )
      .digest("hex");
    if (seen.has(sig)) {
      duplicates++;
      continue;
    }
    seen.add(sig);
    statements.push(st);
  }
  // 同一银行相邻账单有重叠交易（或同一笔被拆分/重发）时按整行去重，保留各账单中出现过的最大重复次数
  const rowKey = (r: DetailRow) =>
    `${r.tradeDate}|${r.postDate}|${r.card4}|${r.desc}|${r.amount}|${r.sign}|${r.explicit}|${r.currency}`;
  const maxCount = new Map<string, number>();
  for (const st of statements) {
    const c = new Map<string, number>();
    for (const r of st.rows) c.set(rowKey(r), (c.get(rowKey(r)) || 0) + 1);
    for (const [k, n] of c) maxCount.set(k, Math.max(maxCount.get(k) ?? 0, n));
  }
  const used = new Map<string, number>();
  for (const st of statements) {
    st.rows = st.rows.filter((r) => {
      const k = rowKey(r);
      const n = used.get(k) ?? 0;
      if (n >= (maxCount.get(k) ?? 1)) return false;
      used.set(k, n + 1);
      return true;
    });
  }
  return { bank: dirName, statements, duplicates, skippedNoRows };
}

export function statementImportRows(st: Statement, bank: string, accountNameFor: (card4: string, bank: string) => string) {
  const direction = resolveDirection(st.rows, st.header, st.cardTotals, st.directionHint, bank);
  const out: any[][] = [];
  for (const row of st.rows) {
    // 0 元行（「已享受优惠」之类）没有金额可导入，MMH 也会丢；只在「原始明细」里保留。
    if (!row.amount) continue;
    const isExpense = classifyExpense(row, direction);
    const remark = cleanRemark(row.desc);
    if (!row.tradeDate || !/^\d{4}-\d{2}-\d{2}$/.test(row.tradeDate)) continue;
    const account = accountNameFor(row.card4, bank);
    out.push([
      row.tradeDate,
      isExpense ? "支出" : "收入",
      isExpense ? row.amount : "",
      isExpense ? "" : row.amount,
      account,
      "",
      "",
      "",
      "eml导入",
      remark,
      `${st.month} | ${st.file} | 账单库`,
    ]);
  }
  return out;
}

/** 备注里残留的银行页脚/活动说明一律截掉；HTML 实体转义也顺手还原。 */
function cleanRemark(text: string) {
  let s = String(text || "")
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const cutAt = [
    /本(?:期|月)欠款\s*Closing/i,
    /交易摘要仅供/,
    /账单说明/,
    /-{5,}END/,
    /精彩活动/,
    /欢迎登录.*信用卡/,
    /更多活动\s*>>?/,
    /【温馨提示】/,
    /温馨提示/,
    /客服热线/,
    /如有任何问题/,
    /欢迎您登录/,
    /账单分期申请办理成功后/,
    /★/,
  ]
    .map((re) => s.search(re))
    .filter((i) => i > 0)
    .sort((a, b) => a - b)[0];
  if (cutAt != null) s = s.slice(0, cutAt).trim();
  return s;
}

function buildWorkbook(result: BankResult) {
  const statements = result.statements.slice().sort((a, b) => (a.month + a.card4).localeCompare(b.month + b.card4));

  const summaryRows: any[][] = [];
  const importRows: any[][] = [];
  const rawHeaderOrder: string[] = [];
  const rawHeaderSeen = new Set<string>();
  const rawBodyRows: Array<[string, string, string[], string[]]> = [];

  for (const st of statements) {
    const direction = resolveDirection(st.rows, st.header, st.cardTotals, st.directionHint, result.bank);

    summaryRows.push([
      st.month,
      st.cycle,
      st.card4,
      st.amount ?? null,
      st.minPayment ?? null,
      st.dueDate,
      st.creditLimit ?? null,
      st.rows.length,
      st.subject.slice(0, 80),
      st.file,
    ]);

    for (const row of st.rows) {
      // 0 元行（「已享受优惠」之类）没有金额可导入，MMH 也会丢；只在「原始明细」里保留。
      if (!row.amount) continue;
      const isExpense = classifyExpense(row, direction);
      // 备注只保留原交易摘要；其他原始列在「原始明细」表里逐字保留，不再拼成「字段:值」。
      const remark = cleanRemark(row.desc);
      // 金额带符号：支出为正、收入为负 —— 信用卡账单的口径，也是 MMH 标准通道
      // （单列金额 + 无流入/流出列）默认的「正数=支出」约定，方向不会被关键词推断翻掉。
      importRows.push([
        st.month,
        row.tradeDate,
        row.postDate,
        row.card4,
        isExpense ? "支出" : "收入",
        isExpense ? row.amount : -row.amount,
        row.currency || "CNY",
        remark,
        st.file,
      ]);
    }

    st.header.forEach((h) => {
      const label = String(h || "").trim();
      if (!label) return;
      if (!rawHeaderSeen.has(label)) {
        rawHeaderSeen.add(label);
        rawHeaderOrder.push(label);
      }
    });
    for (const row of st.rows) rawBodyRows.push([st.month, st.file, st.header, row.cells]);
  }

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([
      ["账单月份", "账单周期", "卡号末四位", "本期应还", "最低还款", "到期还款日", "信用额度", "交易笔数", "邮件主题", "来源邮件"],
      ...summaryRows,
    ]),
    "账单清单",
  );
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([
      ["说明：金额按信用卡口径带符号（支出为正、收入为负）；备注只保留原交易摘要，其余原始列见「原始明细」表"],
      ["账单月份", "交易日期", "入账日期", "卡号末四位", "收支大类", "金额", "币种", "备注", "来源邮件"],
      ...importRows,
    ]),
    "导入MMH",
  );

  const rawAoA: any[][] = [["账单月份", "来源邮件", ...rawHeaderOrder, "原始整行"]];
  const colIndex = new Map(rawHeaderOrder.map((label, i) => [label, i]));
  for (const [month, file, header, cells] of rawBodyRows) {
    const line: any[] = new Array(rawHeaderOrder.length + 3).fill("");
    line[0] = month;
    line[1] = file;
    header.forEach((h, i) => {
      const label = String(h || "").trim();
      const target = label ? colIndex.get(label) : undefined;
      if (target == null) return;
      line[2 + target] = cells[i] ?? "";
    });
    line[line.length - 1] = cells.join(" | ");
    rawAoA.push(line);
  }
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rawAoA), "原始明细");

  return { wb, importCount: importRows.length, summaryCount: summaryRows.length, rawCount: rawBodyRows.length };
}

async function loadCreditAccountMap() {
  await import("dotenv/config");
  const { prisma } = await import("../src/lib/db/prisma");
  const accounts = await prisma.account.findMany({
    where: { kind: { in: ["bank_credit", "ewallet"] } },
    select: { kind: true, name: true, numberMasked: true, Institution: { select: { name: true, shortName: true } } },
    orderBy: { createdAt: "asc" },
  });
  const institutions = await prisma.institution.findMany({ select: { name: true, shortName: true } });
  await prisma.$disconnect();
  // 银行目录名（如「农业银行」）→ 机构简称（如「农行」）：库里的机构全称可能带「中国」前缀
  const bankShort = new Map<string, string>();
  for (const ins of institutions) {
    if (!ins.shortName) continue;
    bankShort.set(ins.name, ins.shortName);
    const stripped = ins.name.replace(/^中国/, "");
    if (!bankShort.has(stripped)) bankShort.set(stripped, ins.shortName);
  }
  const byLast4 = new Map<string, string>();
  const ewalletLabelByName = new Map<string, string>();
  for (const a of accounts) {
    const inst = a.Institution?.shortName || a.Institution?.name || "";
    if (a.kind === "ewallet") {
      if (!ewalletLabelByName.has(a.name)) ewalletLabelByName.set(a.name, [inst, a.name].filter(Boolean).join("·"));
      continue;
    }
    const masked = String(a.numberMasked || "").replace(/\s+/g, "");
    const last4 = masked.match(/(\d{4})$/)?.[1];
    if (last4 && !byLast4.has(last4)) byLast4.set(last4, [inst, a.name, last4].filter(Boolean).join("·"));
  }
  return { byLast4, ewalletLabelByName, bankShort };
}

async function runFull(dirs: string[]) {
  const { byLast4, ewalletLabelByName, bankShort } = await loadCreditAccountMap();
  // 账户列统一写成「机构简称·名称·尾号」；库里没有的卡号按来源银行补机构，尾号即卡号
  const accountNameFor = (card4: string, bank: string) => {
    if (card4) {
      const hit = byLast4.get(card4);
      if (hit) return hit;
      return `${bankShort.get(bank) ?? bank}·${card4}·${card4}`;
    }
    const wallet = ewalletLabelByName.get(bank);
    if (wallet) return wallet;
    return `${bankShort.get(bank) ?? bank}·信用卡`;
  };
  const fullRows: any[][] = [];
  const rowsByInstitution = new Map<string, any[][]>();
  const overview: any[][] = [];
  for (const dirName of dirs) {
    const result = await runBank(dirName);
    if (!result.statements.length) {
      console.log(`- ${dirName}: 无可解析明细（跳过 ${result.skippedNoRows} 封）`);
      continue;
    }
    if (result.statements.filter((s) => s.month).length / result.statements.length < 0.5) {
      console.log(`- ${dirName}: 非信用卡账单（推不出账单月份，跳过 ${result.statements.length} 条）`);
      continue;
    }
    const statements = result.statements.slice().sort((a, b) => (a.month + a.card4).localeCompare(b.month + b.card4));
    let bankRows = 0;
    for (const st of statements) {
      const rows = statementImportRows(st, dirName, accountNameFor);
      bankRows += rows.length;
      fullRows.push(...rows);
      for (const row of rows) {
        // 按账户所属机构分组（来源目录里可能混有别的机构的邮件，不能按目录分文件）
        const prefix = String(row[4] ?? "").split("·")[0] || dirName;
        if (!rowsByInstitution.has(prefix)) rowsByInstitution.set(prefix, []);
        rowsByInstitution.get(prefix)!.push(row);
      }
    }
    overview.push([dirName, result.statements.length, bankRows, result.duplicates, result.skippedNoRows]);
    console.log(`${dirName}: 账单 ${result.statements.length} / 明细 ${bankRows} 行 / 去重 ${result.duplicates} / 无明细 ${result.skippedNoRows}`);
  }
  console.log(`\n全量合计: ${fullRows.length} 行 / ${rowsByInstitution.size} 个机构`);
  overview.forEach((r) => console.log(r.join("  ")));
  if (!dry) {
    const outDir = outArg || FULL_OUT_DIR;
    fs.mkdirSync(outDir, { recursive: true });
    const header = ["日期", "收支大类", "流出", "流入", "账户", "对向账户", "分类", "收支机构", "标签", "备注", "第二备注"];
    const entries = [...rowsByInstitution.entries()].sort((a, b) =>
      (INSTITUTION_FILE_LABEL[a[0]] ?? a[0]).localeCompare(INSTITUTION_FILE_LABEL[b[0]] ?? b[0], "zh-Hans-CN"),
    );
    // 只清理本次要重写的机构文件；--only 时不能顺手删掉其他银行已导出的文件。
    const targetNames = new Set(entries.map(([prefix]) => `${INSTITUTION_FILE_LABEL[prefix] ?? prefix}_交易明细.xlsx`));
    if (!only) {
      for (const f of fs.readdirSync(outDir)) {
        if (f.endsWith("_交易明细.xlsx") && !targetNames.has(f)) fs.rmSync(path.join(outDir, f));
      }
    }
    for (const [prefix, rows] of entries) {
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([header, ...rows]), "导入-交易明细");
      const outPath = path.join(outDir, `${INSTITUTION_FILE_LABEL[prefix] ?? prefix}_交易明细.xlsx`);
      try {
        XLSX.writeFile(wb, outPath, { compression: true });
        console.log(`已写出 ${outPath} (${rows.length} 行)`);
      } catch (e: any) {
        const altPath = outPath.replace(/\.xlsx$/, "_v2.xlsx");
        XLSX.writeFile(wb, altPath, { compression: true });
        console.log(`  ! ${outPath} 写入被占用（${e.code || e.message}），已写 ${altPath}`);
      }
    }
  }
}

export async function main() {
  const dirs = fs
    .readdirSync(EML_ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .filter((n) => !only || n === only)
    .filter((n) => !NON_CARD_DIRS.has(n))
    .sort();

  if (full) {
    await runFull(dirs);
    return;
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const overview: any[][] = [];
  for (const dirName of dirs) {
    const result = await runBank(dirName);
    if (!result.statements.length) {
      console.log(`- ${dirName}: 无可解析明细（跳过 ${result.skippedNoRows} 封）`);
      continue;
    }
    // 话费账单/通知类邮件（如 江苏移动、中国移动和包）也能被硬拆出「行」，
    // 但推不出账单月份，整份输出只是账单正文塞在备注里，不入库。
    if (result.statements.filter((s) => s.month).length / result.statements.length < 0.5) {
      console.log(`- ${dirName}: 非信用卡账单（推不出账单月份，跳过 ${result.statements.length} 条）`);
      continue;
    }
    const built = buildWorkbook(result);
    const outPath = path.join(OUT_DIR, `${dirName}_账单库.xlsx`);
    if (!dry) {
      try {
        XLSX.writeFile(built.wb, outPath);
      } catch (e: any) {
        XLSX.writeFile(built.wb, outPath.replace(/\.xlsx$/, "_v2.xlsx"));
        console.log(`  ! ${dirName} 写入被占用（${e.code || e.message}），已写 _v2`);
      }
    }
    const months = [...new Set(result.statements.map((s) => s.month))].sort();
    overview.push([dirName, `${dirName}_账单库.xlsx`, built.summaryCount, months.length, built.importCount, months[0] ?? "", months.at(-1) ?? ""]);
    console.log(
      `${dirName}: 账单 ${built.summaryCount} / 明细 ${built.importCount} 行 / 去重 ${result.duplicates} / 无明细 ${result.skippedNoRows}`,
    );
  }
  console.log("\n=== 总览 ===");
  overview.forEach((r) => console.log(r.join("  ")));
}

if (process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("export-bills-to-excel.ts")) {
  main().catch((e) => {
    console.error("ERR", e);
    process.exit(1);
  });
}
