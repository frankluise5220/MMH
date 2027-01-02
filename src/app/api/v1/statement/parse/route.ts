import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { normalizeCurrency } from "@/lib/currency";
import {
  SPDB_CREDIT_CARD_TRANSACTION_REPORT_PROFILE,
  matchStatementHeaderProfile,
  type SpdbCreditCardTransactionField,
  CREDIT_CARD_HTML_TRANSACTION_FIELD_HEADERS,
  findFirstStatementHeaderIndex,
  normalizeSpdbCurrencyCode,
  parseSpdbOriginalAmount,
  STATEMENT_IMPORT_FIELD_HEADERS,
} from "@/lib/statement/header-catalog";
import { detectStatementBankName as detectBankName } from "@/lib/statement/credit-card-institution";
import { extractStatementOwnerName } from "@/lib/statement/statement-owner-name";
import {
  hasImportableStatementRows,
  parseStatementTemplateRows,
} from "@/lib/statement/excel-preview";
import { parseHtmlSheets } from "@/lib/statement/eml-sheet-reader";
import { parseStatementSheetsStandard } from "@/lib/statement/recognizer-pipeline";
import { isAbchinaCreditCardStatement, parseAbchinaCreditCardStatement } from "@/lib/statement/abchina-credit-card";
import { isHuaxiaCreditCardStatement, parseHuaxiaCreditCardStatement } from "@/lib/statement/hxb-credit-card";
import {
  isIcbcHistoryDetailStatement,
  parseIcbcHistoryDetailStatement,
} from "@/lib/statement/icbc-history-detail";
import { TEMPLATE_GUIDE_TITLE_HINTS } from "@/lib/import-template-sample";
import {
  inferSignedAmountInflowSign,
  isCreditCardConsumptionLikeText,
  isCreditCardCreditAdjustmentLikeText,
  isCreditCardInstallmentCreditText,
  isCreditCardInstallmentLikeText,
  isCreditCardRepaymentKeywordText,
  isCreditCardRepaymentLikeText,
  isCreditCardVoucherLikeText,
  isExpenseRefundLikeText,
  signedAmountDirection,
  type SignedAmountInflowSign,
} from "@/lib/statement/amount-direction";
import {
  alignStatementIncomeRefunds,
  alignStatementRecognitionToLedger,
  enrichKnownStatementMerchantForImport,
} from "@/lib/statement/import-normalization";
import { loadStatementRecognitionRuleSamples } from "@/lib/statement/recognition-rules";
import {
  CREDIT_CARD_BILLING_DATE_LABELS,
  CREDIT_CARD_CREDIT_LIMIT_LABELS,
  CREDIT_CARD_DUE_DATE_LABELS,
  CREDIT_CARD_MINIMUM_PAYMENT_LABELS,
  CREDIT_CARD_STATEMENT_AMOUNT_LABELS,
  CREDIT_CARD_STATEMENT_AMOUNT_TEMPLATE_LABELS,
  extractCreditCardStatementTotals,
} from "@/lib/statement/credit-card-summary";
import { SYSTEM_BANK_INSTALLMENT_EXPENSE_CATEGORY } from "@/lib/default-categories";
import { creditCardBillingDayFromCycleEndDate } from "@/lib/credit/billing";

export const runtime = "nodejs";

type ParsedItemMeta = {
  institutionName?: string;
  ownerName?: string;
  cardNumberMasked?: string;
  statementCurrency?: string;
  minimumPayment?: number;
  creditLimit?: number;
  billingDay?: number;
  repaymentDay?: number;
  statementAmount?: number;
  /** 对账单按币种拆分的账务摘要（华夏新版：人民币账务信息 / 美元账务信息各一份）。 */
  statementSummaries?: Array<{
    currency: string;
    statementAmount: number;
    previousBalance: number;
    paidAmount: number;
    newCharges: number;
    adjustments: number;
    interest: number;
  }>;
  statementOutflowTotal?: number;
  statementInflowTotal?: number;
  statementPeriodStart?: string;
  statementPeriodEnd?: string;
  statementDueDate?: string;
  /**
   * True when the statement template (e.g. the CMB "分期" section) is
   * authoritative for this row's type (一级分类/收支大类) and category
   * (二级分类). Template rules take precedence over the generic learning
   * library, so downstream normalization must not override them.
   */
  templateLocked?: boolean;
};

type ParsedItem = {
  rawText: string;
  type: "expense" | "income" | "transfer" | "investment";
  date?: string;
  amount: number;
  outflow?: number;
  inflow?: number;
  account?: string;
  fromAccount?: string;
  toAccount?: string;
  transferDirection?: "in" | "out";
  category?: string;
  remark?: string;
  counterparty?: string;
  institution?: string;
  postedDate?: string;
  currency?: string;
  originalCurrency?: string;
  originalAmount?: number;
  _meta?: ParsedItemMeta;
};

const ALIAS_PATTERNS: Array<{ pattern: RegExp; counterparty: string; category?: string; institution?: string }> = [
  { pattern: /江苏云快充|云快充|新能源.*充电|充电桩/, counterparty: "江苏云快充新能源科技有限公司", category: "充电" },
  { pattern: /支付宝[^-]*-?(.*)/, counterparty: "支付宝", institution: "支付宝", category: "购物" },
  { pattern: /财付通[^-]*-?(.*)/, counterparty: "微信支付", institution: "微信", category: "购物" },
  { pattern: /微信支付/, counterparty: "微信支付", institution: "微信", category: "购物" },
  { pattern: /美团外卖/, counterparty: "美团外卖", institution: "美团", category: "餐饮" },
  { pattern: /(?:特约)?美团(?:平台)?商户?|美团/, counterparty: "美团", institution: "美团", category: "餐饮" },
  { pattern: /大众点评/, counterparty: "大众点评", institution: "大众点评", category: "餐饮" },
  { pattern: /饿了么/, counterparty: "饿了么", institution: "饿了么", category: "餐饮" },
  { pattern: /携程/, counterparty: "携程", institution: "携程", category: "旅游" },
  { pattern: /滴滴出行|打车/, counterparty: "滴滴出行", institution: "滴滴出行", category: "交通" },
  { pattern: /地铁|公交/, counterparty: "公共交通", category: "交通" },
  { pattern: /中国铁路|铁路网络|12306|火车票|高铁票|铁路/, counterparty: "中国铁路", institution: "中国铁路", category: "火车高铁" },
  { pattern: /\u4e2d\u56fd\u77f3\u5316|\u4e2d\u77f3\u5316/, counterparty: "\u4e2d\u56fd\u77f3\u5316", institution: "\u4e2d\u56fd\u77f3\u5316" },
  { pattern: /停车场|停车费|停车/, counterparty: "停车场", category: "停车费" },
  { pattern: /移动|联通|电信/, counterparty: "运营商", category: "通讯" },
  { pattern: /拼多多|付费通/, counterparty: "拼多多", institution: "拼多多", category: "购物" },
  { pattern: /(水费|电费|水电费|燃气费|天然气|暖气费|供水|供电|供气|自来水|燃气公司|电力公司)/, counterparty: "水电燃气", category: "生活缴费" },
  { pattern: /(物业|管理费)/, counterparty: "物业", category: "居住" },
  { pattern: /京东(到家)?|网银在线/, counterparty: "京东", institution: "京东", category: "购物" },
  { pattern: /天猫|淘宝/, counterparty: "淘宝/天猫", institution: "淘宝/天猫", category: "购物" },
  { pattern: /盒马/, counterparty: "盒马鲜生", institution: "盒马鲜生", category: "餐饮" },
  { pattern: /(永辉|沃尔玛|家乐福|大润发)/, counterparty: "超市", category: "购物" },
  { pattern: /(顺丰|圆通|中通|韵达|申通|邮政)/, counterparty: "快递", category: "购物" },
  { pattern: /(医保|社保|药店)/, counterparty: "医疗", category: "医疗" },
  { pattern: /(医院|诊所|挂号)/, counterparty: "医疗", category: "医疗" },
  { pattern: /(学费|培训|教育)/, counterparty: "教育", category: "教育" },
  { pattern: /(会员|订阅|自动续费)/, counterparty: "会员", category: "娱乐" },
  { pattern: /(爱奇艺|腾讯视频|优酷|哔哩)/, counterparty: "视频会员", category: "娱乐" },
  { pattern: /嘟嘟抓饭|抓饭/, counterparty: "嘟嘟抓饭", category: "餐饮" },
  { pattern: /食品|生鲜|粮油|零食/, counterparty: "食品", category: "食品" },
  { pattern: /(星巴克|瑞幸|喜茶|奈雪)/, counterparty: "咖啡茶饮", category: "餐饮" },
  { pattern: /(麦当劳|肯德基|汉堡王)/, counterparty: "快餐", category: "餐饮" },
  { pattern: /云闪付/, counterparty: "云闪付", institution: "云闪付" },
];

function cleanupMerchantName(value: string) {
  return value
    .replace(/^[-—\s]+/, "")
    .replace(/[（(]\s*入账日\s*\d{4}[-\/.年]\d{1,2}[-\/.月]\d{1,2}\s*[)）]/g, "")
    .replace(/[（(]\s*特约\s*[)）]/g, "")
    .replace(/^(快捷|平台商户|商户)+[-—\s]*/, "")
    .replace(/^支付[-—\s]+/, "")
    .trim();
}

function trimStatementRowNoise(value: string) {
  return value
    .replace(/\s+\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}(?:日)?.*$/u, "")
    .replace(/\s+[+-]?\d[\d,]*(?:\.\d{1,2})?\s*\/\s*[A-Z]{2,5}\b.*$/u, "")
    .replace(/(?:\s+|[（(]\s*)(?:支出|存入|收入|转出|转入)(?:\s*[）)]|\s.*)?$/u, "")
    .trim();
}

function extractMerchant(text: string) {
  const split = text.split(/--|－|—/).map((item) => item.trim()).filter(Boolean);
  if (split.length >= 2) return cleanupMerchantName(trimStatementRowNoise(split.slice(1).join("-")));
  const jd = text.match(/京东支付[-—]?(.+)/);
  if (jd?.[1]) return cleanupMerchantName(trimStatementRowNoise(jd[1]));
  return "";
}

function extractPaymentPrefix(text: string) {
  return cleanupMerchantName(text.split(/--|－|—/)[0] ?? "");
}

function inferInstitutionFromPrefix(text: string) {
  const prefix = extractPaymentPrefix(text);
  if (/拼多多|付费通/.test(prefix)) return "拼多多";
  if (/支付宝/.test(prefix)) return "支付宝";
  if (/财付通|微信支付|微信/.test(prefix)) return "微信";
  if (/京东|网银在线/.test(prefix)) return "京东";
  if (/美团/.test(prefix)) return "美团";
  if (/云闪付|银联/.test(prefix)) return "云闪付";
  if (/淘宝|天猫/.test(prefix)) return "淘宝/天猫";
  return "";
}

function inferCategoryFromRemark(text: string) {
  const remark = cleanupMerchantName(extractMerchant(text) || text);
  if (!remark) return "";
  if (/国网|国家电网|电力|电费|水费|水电费|燃气费|天然气|暖气费|供水|供电|供气|自来水|燃气公司|电力公司/.test(remark)) return "水电燃气";
  if (/年费|账户管理费|银行卡费|信用卡费|制卡费/.test(remark)) return "银行费用";
  if (/嘟嘟抓饭|抓饭|外卖|餐饮|饭店|餐厅|食堂|小吃|火锅|烧烤|咖啡|茶饮|奶茶|美食/.test(remark)) return "餐饮";
  if (/快递|顺丰|圆通|中通|韵达|申通|邮政|取件|寄件/.test(remark)) return "快递";
  if (/停车场|停车费|停车/.test(remark)) return "停车费";
  if (/中国铁路|铁路网络|12306|火车票|高铁票|铁路/.test(remark)) return "火车高铁";
  if (/江苏云快充|云快充|新能源.*充电|充电桩|充电站/.test(remark)) return "充电";
  if (/食品|生鲜|粮油|零食|食材|水果|蔬菜|肉类|熟食/.test(remark)) return "食品";
  if (/车品|汽车用品|汽配|轮胎|机油|洗车|加油|ETC/.test(remark)) return "车品";
  if (/数码|电子|电脑|手机|通讯器材|电器|配件|电工/.test(remark)) return "数码";
  return "";
}

function aliasMatch(text: string): { counterparty: string; category: string; institution: string } {
  const normalizedText = cleanupMerchantName(text).replace(/特约商户?/g, "").trim();
  const prefixInstitution = inferInstitutionFromPrefix(normalizedText);
  const remarkCategory = inferCategoryFromRemark(normalizedText);
  for (const { pattern, counterparty, category, institution } of ALIAS_PATTERNS) {
    const matchText = pattern.test(normalizedText) ? normalizedText : text;
    if (pattern.test(matchText)) {
      const m = matchText.match(pattern);
      const extra = cleanupMerchantName(extractMerchant(matchText) || (m && m[1] ? m[1].trim() : ""));
      return {
        counterparty: extra || counterparty,
        category: remarkCategory || category || "",
        institution: prefixInstitution || institution || counterparty,
      };
    }
  }
  return { counterparty: "", category: remarkCategory, institution: prefixInstitution };
}

function isNoiseLine(line: string): boolean {
  const l = line.trim();
  if (!l) return true;
  if (isStatementSummaryText(l)) return true;
  if (/^<\/?(?:td|tr|table|tbody|thead|img|a|span|div)\b/i.test(l)) return true;
  if (/^https?:\/\//i.test(l) || /\b(?:href|src)=["']?https?:\/\//i.test(l)) return true;
  if (/^(?:alt|target|style|class|width|height|border)=/i.test(l)) return true;
  if (/^(账户信息|账单信息|交易明细|消费明细|还款明细|积分明细|银行名称|卡号后四位)/i.test(l)) return true;
  if (/^(本期账单日|账单日|还款日|信用额度|取现额度|账单周期)/i.test(l)) return true;
  if (/^(主卡|副卡|Main Card)/i.test(l)) return true;
  if (/^(New Balance|Previous Balance|自动还款|扣款账号|Debit Account)/i.test(l)) return true;
  if (/^(本期应还|本期余额|最低还款|积分|利息|手续费)/i.test(l)) return true;
  if (/^(合计|Summary|Total|小计)/i.test(l)) return true;
  if (/^¥?\s*[\d,]+\.?\d*\s*(¥|元|$|美元)?$/i.test(l) && l.length < 25) return true;
  if (/^[—\-=:|]{3,}$/.test(l)) return true;
  if (/^(交易日期|记账日期|交易说明|金额|类型|备注)/i.test(l)) return true;
  if (/^\d{4}[-\/.年]\d{1,2}[-\/.月]\d{1,2}(?:日)?$/.test(l)) return true;
  if (/^(\d{4})[-\/.]?\s*(\d{1,2})[-\/.]?\s*(\d{1,2})[\s-]*\d{4}$/.test(l)) return true;
  if (/^USD|RMB|外币|美元|港币/i.test(l) && !/\d/.test(l.slice(4))) return true;
  return false;
}

function isStatementSummaryText(text: string): boolean {
  const normalized = stripHtml(text);
  return /(本期应缴余额|上期账单余额|已还金额|本期账单金额|本期调整金额|循环利息|本期应还款总额|本期最低还款额|最低还款额|固定额度|预借现金额度|账单周期|到期还款日|分期未还总金额|账单说明|不计入账单|New Balance|Previous Balance|Payment\s*&\s*Credit|New Activity|Adjustment|Finance Charge|Minimum Payment|Credit Limit|Cash Advance Limit|Statement Cycle|Payment Due Date|Bonus Point Balance|Previous Bonus Point|Statement description)/i.test(normalized);
}

function dateNumberSpans(text: string) {
  return [
    ...text.matchAll(/\b\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}(?:日)?(?=\D|$)/g),
    ...text.matchAll(/\b\d{8}\b/g),
  ].map((match) => ({
    start: match.index ?? 0,
    end: (match.index ?? 0) + match[0].length,
  }));
}

function isInSpan(index: number, spans: Array<{ start: number; end: number }>) {
  return spans.some((span) => index >= span.start && index < span.end);
}

function isLikelyAccountTailNumber(text: string, index: number, raw: string) {
  const compact = raw.replace(/,/g, "");
  if (!/^\d{4}$/.test(compact)) return false;
  const before = text.slice(Math.max(0, index - 16), index).replace(/[\s·.。:：_\-—–/\(（]+$/g, "");
  const after = text.slice(index + raw.length, index + raw.length + 8);
  return /(尾号|末四位|后四位|账号|帐号|卡号|信用卡|贷记卡|借记卡|银行卡|账户|帐户|银行|招行|招商|工行|农行|中行|建行|交行|广发|光大|平安|浦发|民生|兴业|邮储|支付宝|微信)$/i.test(before) ||
    /^(?:卡|账户|帐户|户|号|[)）])/i.test(after);
}

function extractAmount(text: string): number {
  const dateSpans = dateNumberSpans(text);
  const nums = [...text.matchAll(/[\d,]+\.?\d*/g)];
  let best = 0;
  for (const match of nums) {
    const s = match[0];
    const index = match.index ?? 0;
    if (isInSpan(index, dateSpans) || isLikelyAccountTailNumber(text, index, s)) continue;
    const v = parseFloat(s.replace(/,/g, ""));
    if (!Number.isFinite(v) || v <= 0) continue;
    best = v;
  }
  return best;
}

/**
 * 金额前是否带负号（如 `￥-874.00`、`-874.00`）。
 *
 * 日期里的 `2022-02-02` 也含 `-`，所以只认「货币符号 + 负号」或「空格 + 负号 + 小数」，
 * 避免把日期当成负数金额。
 */
function hasNegativeMoneySign(line: string) {
  return /[￥¥]\s*[-−]\s*\d/.test(line) || /(?<![\d:])\s[-−]\s*\d[\d,]*\.\d{2}\b/.test(line);
}

function extractDate(line: string): string | undefined {
  const m = line.match(/\b(\d{4})[-\/.年](\d{1,2})[-\/.月](\d{1,2})\b/);
  if (m) return `${m[1]}-${m[2].padStart(2,"0")}-${m[3].padStart(2,"0")}`;
  const compact = line.match(/\b(\d{4})(\d{2})(\d{2})\b/);
  if (!compact) return undefined;
  return `${compact[1]}-${compact[2]}-${compact[3]}`;
}

function normalizeDateTimeCell(value?: string): string | undefined {
  const raw = String(value ?? "").trim().replace(/\s+/g, " ");
  const compact = raw.match(/^(\d{4})(\d{2})(\d{2})(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  const match = compact ?? raw.match(/^(\d{4})[-\/.年](\d{1,2})[-\/.月](\d{1,2})(?:日)?(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (!match) return undefined;
  const ymd = `${match[1]}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}`;
  if (!match[4]) return ymd;
  const time = `${match[4].padStart(2, "0")}:${match[5]}${match[6] ? `:${match[6]}` : ""}`;
  return `${ymd} ${time}`;
}

function isLikelyTransfer(text: string): boolean {
  // 「还款券」里带「还款」，但不是还款转移。
  if (isCreditCardVoucherLikeText(text)) return false;
  return isCreditCardRepaymentKeywordText(text)
    || /转账|转入|转出|汇款|充值|提现|银联入账|付款尾号|扣款尾号|还款尾号|自动扣款/i.test(text);
}

function extractPaymentTail(text: string) {
  const source = String(text ?? "");
  const explicitTail = source.match(/(?:(付款|扣款|还款))?尾号[:：]?\s*(\d{2,8})/);
  if (explicitTail) {
    if (explicitTail[1]) return explicitTail[2];
    const matchIndex = explicitTail.index ?? 0;
    const prefix = source.slice(Math.max(0, matchIndex - 12), matchIndex);
    if (!/信用卡|贷记卡|卡号|末四位|后四位/.test(prefix)) return explicitTail[2];
  }

  const sourceTail = source.match(/(?:银联(?:入账|转账|代扣|支付)?|云闪付|自动(?:扣款|还款)|付款|扣款|还款|转账|代扣)[^\d]{0,18}(\d{4})(?![\d.])/);
  if (sourceTail) return sourceTail[1];

  const leadingTail = source.match(/(?:^|[^\d])(\d{4})(?![\d.])[^\d]{0,18}(?:银联(?:入账|转账|代扣|支付)?|云闪付|自动(?:扣款|还款)|付款|扣款|还款|转账|代扣)/);
  return leadingTail?.[1] ?? "";
}

function paymentTailAccountName(text: string) {
  const tail = extractPaymentTail(text);
  if (!tail) return "";
  return /银联入账|银联转账|银联代扣|银联支付|云闪付/i.test(text) ? `银联入账尾号${tail}` : `尾号${tail}`;
}

function isCreditCardRepaymentLike(text: string) {
  return isCreditCardRepaymentLikeText(text);
}

function isExpenseRefundLike(text: string) {
  return isExpenseRefundLikeText(text);
}

function decodeHtmlEntities(value: string) {
  return value
    .replace(/&nbsp;/gi, " ")
    .replace(/&yen;/gi, "¥")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;/gi, "'");
}

const HTML_VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr",
]);

function parseInlineStyle(attrs: string) {
  const match = attrs.match(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
  return (match?.[1] ?? match?.[2] ?? match?.[3] ?? "").toLowerCase();
}

/**
 * 判断这个开始标签是不是「隐藏元素」。
 *
 * 有些银行（中信 2015 年那批）会在真实日期单元格前塞一个隐藏诱饵单元格：
 * `<font style='font-size:0px'>20150203</font>`（外层 div 还配了 `color:#f0f8ff` 与背景同色），
 * 解析器以前把隐藏文本一起 strip 出来，于是 20150206 的交易日被识别成 02-03。
 * 这里只认明确的不可见信号：display:none / visibility:hidden / 同背景色 / 叶子 font-size:0。
 * 注意布局表（兴业、平安）常给外层 table/td 写 `font-size:0` 而子元素再单独设字号，
 * 那种带嵌套标签的容器不能整块吞掉，所以 font-size:0 只对不含嵌套标签的纯文本叶子生效。
 */
function isHiddenHtmlTag(name: string, attrs: string, html: string, contentStart: number) {
  const style = parseInlineStyle(attrs);
  if (!style) return false;
  if (/(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/.test(style)) return true;
  if (/(?:^|;)\s*color\s*:\s*#f0f8ff\b/.test(style)) return true;
  if (/(?:^|;)\s*font-size\s*:\s*0(?:\.0+)?(?:px|pt|em|rem|%)?\s*(?:;|$)/.test(style)) {
    if (name === "font") return true;
    const rest = html.slice(contentStart);
    const closeIndex = rest.search(new RegExp(`</${name}\\b`, "i"));
    const inner = closeIndex >= 0 ? rest.slice(0, closeIndex) : "";
    return !/<[a-z!/]/i.test(inner);
  }
  return false;
}

function removeHiddenHtmlElements(html: string) {
  if (!/\bstyle\s*=/i.test(html)) return html;
  const tokenRe = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  let output = "";
  let cursor = 0;
  let hiddenTag: string | null = null;
  let hiddenDepth = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(html))) {
    const [full, slash, rawName, attrs] = match;
    if (!hiddenTag) output += html.slice(cursor, match.index);
    cursor = match.index + full.length;
    if (full.startsWith("<!--")) continue;
    const name = rawName.toLowerCase();
    if (slash) {
      if (hiddenTag) {
        if (name === hiddenTag) {
          hiddenDepth -= 1;
          if (hiddenDepth === 0) hiddenTag = null;
        }
        continue;
      }
      output += full;
      continue;
    }
    const selfClosing = /\/\s*$/.test(attrs) || HTML_VOID_TAGS.has(name);
    if (hiddenTag) {
      if (name === hiddenTag && !selfClosing) hiddenDepth += 1;
      continue;
    }
    if (!selfClosing && isHiddenHtmlTag(name, attrs, html, cursor)) {
      // 没有对应闭合标签的残缺标记不隐藏，避免把后半篇都吞掉
      if (new RegExp(`</${name}\\b`, "i").test(html.slice(cursor))) {
        hiddenTag = name;
        hiddenDepth = 1;
        continue;
      }
    }
    output += full;
  }
  if (!hiddenTag) output += html.slice(cursor);
  return output;
}

function stripHtml(value: string) {
  return decodeHtmlEntities(removeHiddenHtmlElements(value).replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function htmlToLooseText(value: string) {
  return decodeHtmlEntities(removeHiddenHtmlElements(value))
    .replace(/<script\b[\s\S]*?<\/script>/gi, "\n")
    .replace(/<style\b[\s\S]*?<\/style>/gi, "\n")
    .replace(/<a\b[\s\S]*?<\/a>/gi, "\n")
    .replace(/<img\b[^>]*>/gi, "\n")
    .replace(/<\/(?:td|th|tr|p|div|li)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

function extractTableCells(rowHtml: string) {
  return [...rowHtml.matchAll(/<(?:td|th)\b[^>]*>([\s\S]*?)<\/(?:td|th)>/gi)]
    .map((match) => {
      const visible = stripHtml(match[1]);
      if (visible) return visible;
      // 整格都是隐藏文本（font-size:0 / 同色 / display:none）时直接丢掉，
      // 不能留成空字符串占一列，否则表头与数据行的列索引会错位。
      const rawText = decodeHtmlEntities(match[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
      return rawText ? null : "";
    })
    .filter((cell): cell is string => cell !== null);
}

function parseMoney(value: string) {
  const normalized = value
    .replace(/,/g, "")
    // 个别银行对账单 HTML 会输出「1,997..00」这类重复小数点笔误
    .replace(/\.{2,}/g, ".")
    .replace(/&yen;|[￥¥]/gi, "")
    .replace(/\/?\s*\b(?:RMB|CNY|USD|HKD)\b/gi, "")
    .replace(/[（(]\s*(?:支出|存入|收入|转入|转出)\s*[）)]/g, "")
    .replace(/人民币|美元|港币|元/g, "")
    .trim();
  if (normalizeDateTimeCell(normalized)) return null;
  const bracket = normalized.match(/^\((\d+(?:\.\d{1,2})?)\)$/);
  const signed = bracket ? `-${bracket[1]}` : normalized.match(/^[+-]?\d+(?:\.\d{1,2})?$/)?.[0];
  if (!signed) return null;
  const amount = Number(signed);
  return Number.isFinite(amount) ? amount : null;
}

function isDateLikeCell(value?: string) {
  return Boolean(normalizeDateTimeCell(value));
}

function findAmountCell(cells: string[]) {
  for (let i = cells.length - 1; i >= 0; i--) {
    const cell = cells[i]?.trim() ?? "";
    if (!cell || isDateLikeCell(cell)) continue;
    if (/^\d{4}$/.test(cell)) continue;
    const amount = parseMoney(cell);
    if (amount !== null && amount !== 0) return { index: i, amount, raw: cell };
  }
  return null;
}

function findDescriptionCell(cells: string[], usedIndexes: Set<number>) {
  const candidates = cells
    .map((cell, index) => ({ index, text: cleanupMerchantName(cell.trim()) }))
    .filter(({ index, text }) =>
      text &&
      !usedIndexes.has(index) &&
      !isDateLikeCell(text) &&
      parseMoney(text) === null &&
      !/^(交易日期|记账日期|入账日期|交易日|记账日|摘要|交易摘要|交易说明|金额|人民币金额|交易金额)$/i.test(text)
    );
  return candidates.sort((a, b) => b.text.length - a.text.length)[0]?.text ?? "";
}

function parseLooseNumber(value?: string) {
  const raw = String(value ?? "").replace(/,/g, "").trim();
  const match = raw.match(/-?\d+(?:\.\d+)?/);
  if (!match) return undefined;
  const valueNumber = Number(match[0]);
  return Number.isFinite(valueNumber) ? valueNumber : undefined;
}

function isStatementAmountNoiseContext(value: string) {
  return /(积分|Bonus\s*Points?|Reward\s*Points?|Points?\b|Rewards?\b)/i.test(value);
}

function extractMoneyAfterLabels(
  text: string,
  labels: string[],
  options?: { rejectContext?: (context: string) => boolean },
) {
  const normalized = stripHtml(text);
  for (const label of labels) {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(`${escaped}((?:\\s|[A-Za-z/()（）&-]){0,80})(?:人民币|RMB|CNY|￥|¥)?\\s*(-?[\\d,]+(?:\\.\\d+)?)`, "gi");
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(normalized)) !== null) {
      const suffix = normalized.slice(pattern.lastIndex, pattern.lastIndex + 12).match(/^[ \t\u00a0]*(?:积分|Bonus\s*Points?|Reward\s*Points?|Points?\b|Rewards?\b)/i)?.[0] ?? "";
      const context = `${label}${match[1] ?? ""}${match[2] ?? ""}${suffix}`;
      if (options?.rejectContext?.(context)) continue;
      const amount = parseLooseNumber(match[2]);
      if (amount !== undefined) return amount;
    }
  }
  return undefined;
}

function extractDateAfterLabels(text: string, labels: string[]) {
  const normalized = stripHtml(text);
  for (const label of labels) {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = normalized.match(new RegExp(`${escaped}(?:\\s|[A-Za-z/()（）&-]){0,80}(\\d{4}[年\\/\\-.]\\d{1,2}[月\\/\\-.]\\d{1,2})`, "i"));
    const parts = parseDateParts(match?.[1] ?? "");
    if (parts) return parts;
  }
  return null;
}

function extractStatementAmount(text: string) {
  // 词表在 credit-card-summary.ts 里统一维护：各银行模板的写法都汇总到那里，
  // 这里和 Excel/批量导入通道吃的是同一份，新增银行只补词表。
  return extractMoneyAfterLabels(text, [...CREDIT_CARD_STATEMENT_AMOUNT_LABELS], {
    rejectContext: isStatementAmountNoiseContext,
  });
}

function extractCreditLimit(text: string) {
  const normalized = stripHtml(text);
  const labels = CREDIT_CARD_CREDIT_LIMIT_LABELS;

  for (const label of labels) {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(escaped, "gi");
    while (pattern.exec(normalized) !== null) {
      const afterLabel = normalized
        .slice(pattern.lastIndex, pattern.lastIndex + 240)
        .split(/本\s*期\s*交\s*易\s*汇\s*总|本\s*期\s*交\s*易\s*明\s*细|交易明细|工银i豆/i)[0] ?? "";
      const candidates = [...afterLabel.matchAll(/-?[\d,]+(?:\.\d+)?(?:\s*\/\s*(?:RMB|CNY|USD|HKD))?/gi)]
        .map((item) => parseMoney(item[0]) ?? parseLooseNumber(item[0]))
        .filter((amount): amount is number => amount !== undefined && amount >= 1000);
      if (candidates.length > 0) return candidates[0];
    }
  }

  return undefined;
}

function parseDateParts(value?: string) {
  const match = String(value ?? "").match(/(\d{4})[年\/\-.](\d{1,2})[月\/\-.](\d{1,2})/);
  if (!match) return null;
  return {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    ymd: `${match[1]}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}`,
  };
}

type StatementDateParts = NonNullable<ReturnType<typeof parseDateParts>>;

function dateFromStatementParts(parts?: StatementDateParts | null) {
  if (!parts) return null;
  const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
  if (
    date.getUTCFullYear() !== parts.year ||
    date.getUTCMonth() !== parts.month - 1 ||
    date.getUTCDate() !== parts.day
  ) {
    return null;
  }
  return date;
}

function billingDayFromStatementParts(parts?: StatementDateParts | null) {
  const date = dateFromStatementParts(parts);
  return date ? creditCardBillingDayFromCycleEndDate(date) : undefined;
}

function normalizeParsedCreditCardBillingDay(input: {
  explicitDay?: number;
  explicitDate?: StatementDateParts | null;
  periodEnd?: StatementDateParts | null;
}) {
  const explicitDateDay = billingDayFromStatementParts(input.explicitDate);
  if (explicitDateDay) return explicitDateDay;
  if (input.explicitDay && input.explicitDay >= 1 && input.explicitDay <= 31) return input.explicitDay;
  return billingDayFromStatementParts(input.periodEnd);
}

function extractImmediateDateAfterLabels(text: string, labels: string[]) {
  const normalized = stripHtml(text);
  for (const label of labels) {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = normalized.match(new RegExp(`${escaped}\\s*[:：]?\\s*(\\d{4}[年\\/\\-.]\\d{1,2}[月\\/\\-.]\\d{1,2})`, "i"));
    const parts = parseDateParts(match?.[1] ?? "");
    if (parts) return parts;
  }
  return null;
}

function ymdFromParts(year: number, month: number, day: number) {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function addDaysToYmd(ymd: string | undefined, days: number) {
  if (!ymd) return undefined;
  const parts = parseDateParts(ymd);
  if (!parts) return undefined;
  const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
}

function dateSerial(parts: StatementDateParts) {
  return Date.UTC(parts.year, parts.month - 1, parts.day);
}

function extractStatementPeriod(text: string) {
  const plain = stripHtml(text);
  const match = plain.match(/(\d{4}[年\/\-.]\d{1,2}[月\/\-.]\d{1,2})日?\s*[-~至—]\s*(\d{4}[年\/\-.]\d{1,2}[月\/\-.]\d{1,2})日?/);
  const start = parseDateParts(match?.[1] ?? "");
  const end = parseDateParts(match?.[2] ?? "");
  return start && end ? { start, end } : null;
}

function normalizeStatementMonthDayCell(value?: string, period?: ReturnType<typeof extractStatementPeriod>) {
  const fullDate = normalizeDateTimeCell(value);
  if (fullDate) return fullDate;

  const match = String(value ?? "").trim().replace(/\s+/g, " ")
    .match(/^(\d{1,2})[\/.\-](\d{1,2})(?:[ T]+(\d{1,2}:\d{2}(?::\d{2})?))?$/);
  if (!match) return undefined;

  const month = Number(match[1]);
  const day = Number(match[2]);
  if (!period) return undefined;

  const startSerial = dateSerial(period.start);
  const endSerial = dateSerial(period.end);
  const candidateYears = Array.from(new Set([
    period.start.year,
    period.end.year,
    period.start.year - 1,
    period.end.year + 1,
  ]));

  for (const year of candidateYears) {
    const ymd = ymdFromParts(year, month, day);
    if (!ymd) continue;
    const serial = Date.UTC(year, month - 1, day);
    if (serial >= startSerial && serial <= endSerial) {
      const time = match[3]?.replace(/^(\d):/, "0$1");
      return time ? `${ymd} ${time}` : ymd;
    }
  }

  return ymdFromParts(period.end.year, month, day);
}

function extractStatementAccountHeader(rowText: string, fallbackInstitutionName?: string) {
  const normalized = rowText.replace(/\s+/g, " ").trim();
  if (!/(?:主卡|副卡|Main Card|Supplementary Card|合计)/i.test(normalized)) return null;

  // 「平安车主卡万事达金卡********9198」这类星号卡号也要认；此前只认「金卡（9198）」。
  const match = normalized.match(
    /([\u4e00-\u9fa5A-Za-z0-9·\s]{2,48}?卡)\s*(?:[（(](\d{4})[）)]|(?:\*{2,}|x{2,}|X{2,})\s*(\d{4}))/,
  );
  if (!match) return null;

  const cardTitle = match[1]
    .replace(/^(?:主卡|副卡|Main\s*Card|Supplementary\s*Card)\s*/i, "")
    .replace(/\s+/g, "")
    .trim();
  const cardNumberMasked = match[2] ?? match[3];
  const institutionName = detectBankName(cardTitle) || String(fallbackInstitutionName ?? "").trim();
  return {
    accountName: `${cardTitle}（${cardNumberMasked}）`,
    institutionName: institutionName || undefined,
    cardNumberMasked,
  };
}

function isDebitOrRepaymentAccountContext(value: string) {
  return /扣款账号|扣款账户|还款账号|还款账户|自动还款|代扣|借记卡|储蓄卡|Debit\s*Account|Debit\s*Card|Payment\s*Account/i.test(value);
}

function extractCreditCardLast4(text: string, fallbackInstitutionName?: string) {
  const sourceText = /<[^>]+>/.test(text) ? htmlToLooseText(text) : stripHtml(text);
  const lines = sourceText
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);

  for (const line of lines) {
    const header = extractStatementAccountHeader(line, fallbackInstitutionName);
    if (header?.cardNumberMasked) return header.cardNumberMasked;
  }

  for (const line of lines) {
    if (isDebitOrRepaymentAccountContext(line)) continue;
    if (!/信用卡|贷记卡|主卡|副卡|Credit\s*Card|Card\s*No/i.test(line)) continue;
    const match = line.match(/(?:\*{2,}|x{2,}|X{2,}|[（(])?\s*(\d{4})\s*[）)]?/);
    if (match) return match[1];
  }

  for (const line of lines) {
    if (isDebitOrRepaymentAccountContext(line)) continue;
    const match = line.match(/(?:卡号末四位|卡号后四位|末四位|卡号)[^\d]{0,12}(?:\*{2,}|x{2,}|X{2,})?(\d{4})/);
    if (match) return match[1];
  }

  return "";
}

function extractCreditCardMeta(text: string): ParsedItemMeta & { accountName?: string } {
  // 工行 HTML 账单走通用 HTML 交易表解析，但账单摘要（需还款明细 / 本期交易汇总）必须走
  // 工行专用提取：通用词表读不到跨行的「应还款额」与 2018 版式的「本期余额」。
  if (isIcbcCreditCardStatement(text)) return extractIcbcCreditCardMeta(text);
  const plain = stripHtml(text);
  const institutionName = detectBankName(plain);
  // 「尊敬的付斌先生您好」「尊敬的 付斌 先生：」和另起一行的「付斌 先生」都是持卡人写法
  // （平安账单是后者）。统一由 extractStatementOwnerName 处理。
  const ownerName = extractStatementOwnerName(plain);
  const cardNumberMasked = extractCreditCardLast4(text, institutionName);
  const creditLimit = extractCreditLimit(plain);
  const periodMatch = plain.match(/(\d{4}[年\/\-.]\d{1,2}[月\/\-.]\d{1,2})日?\s*[-~至—]\s*(\d{4}[年\/\-.]\d{1,2}[月\/\-.]\d{1,2})日?/);
  const periodStart = parseDateParts(periodMatch?.[1] ?? "");
  const periodEnd = parseDateParts(periodMatch?.[2] ?? "");
  const directBillingDate = extractImmediateDateAfterLabels(plain, [...CREDIT_CARD_BILLING_DATE_LABELS]);
  const directBillingDay = directBillingDate ? undefined : parseLooseNumber(plain.match(/账单日\s*[:：]?\s*(\d{1,2})\s*日?/)?.[1]);
  const dueDate = extractDateAfterLabels(plain, [...CREDIT_CARD_DUE_DATE_LABELS]);
  const billingDay = normalizeParsedCreditCardBillingDay({
    explicitDay: directBillingDay,
    explicitDate: directBillingDate,
    periodEnd,
  });
  const repaymentDay = dueDate?.day;
  const statementAmount = extractStatementAmount(plain);
  const statementTotals = extractCreditCardStatementTotals(text);
  const accountCore = institutionName ? `${institutionName}信用卡${cardNumberMasked ? `(${cardNumberMasked})` : ""}` : undefined;
  const accountName = ownerName && accountCore ? `${ownerName}的${accountCore}` : accountCore;

  return {
    institutionName: institutionName || undefined,
    ownerName: ownerName || undefined,
    cardNumberMasked: cardNumberMasked || undefined,
    creditLimit,
    billingDay,
    repaymentDay,
    statementAmount,
    statementOutflowTotal: statementTotals.outflowTotal,
    statementInflowTotal: statementTotals.inflowTotal,
    statementPeriodStart: periodStart?.ymd,
    // 没有「账单周期 a—b」区间时，本期账单日就是账期结束日：账单金额要锁到这个账期，
    // 少了它就只能按交易日期猜账期。
    statementPeriodEnd: (periodEnd ?? directBillingDate)?.ymd,
    statementDueDate: dueDate?.ymd,
    accountName,
  };
}

function compactStatementText(value: string) {
  return stripHtml(value).replace(/\s+/g, "");
}

function isBankOfCommunicationsCreditCardStatement(text: string) {
  const compact = compactStatementText(text);
  return /(交通银行|BankofCommunications|BOCOM|pccc)/i.test(compact);
}

type BocomTransactionHeaderIndexes = {
  transactionDate: number;
  postingDate: number;
  cardLast4: number;
  description: number;
  transactionAmount: number;
  postingAmount: number;
};

function normalizeTableHeaderCell(value: string) {
  return value.replace(/\s+/g, "").replace(/[：:]/g, "").trim();
}

/**
 * 交行账单里同一张 6 列交易表会出现两种分区标题：有消费时是「消费、取现、其他费用明细」；
 * 而当本期**只还款、没有新消费**时，消费段**整个不会被渲染**（页面上只剩一行
 * `<!--隐藏设置:消费取现及其他费用明细-->` 模板开关键名注释，且那行注释**有无数据都存在**，
 * 不能拿它判断该段有没有渲染），交行只渲染「还款、退货、费用返还明细」。
 * 两种标题都代表交易区，必须都能进入，否则纯还款账单会一条都解析不出来。
 */
const BOCOM_TRANSACTION_SECTION_TITLE_RE =
  /消费[、，,]?取现[、，,]?其他费用明细|还款[、，,]?退货[、，,]?费用返还明细/i;

/**
 * 交行把表头写成「交易<br>日期 Transaction<br>Date」这种跨标签形式，`stripHtml` 会把标签
 * 换成空格，所以整行文本是「交易 日期 Transaction Date」。旧写法
 * `/交易日期|TransactionDate/` 中间没有 `\s*`，永远匹配不上，必须容忍空白。
 */
const BOCOM_TRANSACTION_HEADER_TEXT_RE = /交易\s*日期|Transaction\s*Date/i;

function findBocomTransactionHeaderIndexes(cells: string[]): BocomTransactionHeaderIndexes | null {
  const headers = cells.map(normalizeTableHeaderCell);
  const find = (pattern: RegExp) => headers.findIndex((header) => pattern.test(header));
  const indexes = {
    transactionDate: find(/交易日期|TransactionDate/i),
    postingDate: find(/记账日期|PostingDate/i),
    cardLast4: find(/卡末四位|卡号末四位|CardNumber.*Last4digits|Last4digits/i),
    description: find(/交易说明|DescriptionofTransaction/i),
    transactionAmount: find(/交易金额|TransactionCurr\/?Amt/i),
    postingAmount: find(/入账金额|PaymentCurr\/?Amt/i),
  };

  return Object.values(indexes).every((index) => index >= 0) ? indexes : null;
}

function inferBocomSignedAmountInflowSign(text: string, period: ReturnType<typeof extractStatementPeriod>) {
  const samples: Array<{ amount: number | null; text: string }> = [];
  let inTransactionSection = false;
  let headerIndexes: BocomTransactionHeaderIndexes | null = null;

  for (const row of text.match(/<tr\b[\s\S]*?<\/tr>/gi) ?? []) {
    const rowText = stripHtml(row);
    const compactRowText = rowText.replace(/\s+/g, "");
    const cells = extractTableCells(row).map((cell) => cell.trim()).filter(Boolean);

    if (/消费[、，,]?取现[、，,]?其他费用明细/i.test(compactRowText)) {
      inTransactionSection = true;
      headerIndexes = null;
      continue;
    }

    const detectedHeader = findBocomTransactionHeaderIndexes(cells);
    if (detectedHeader && (inTransactionSection || /交易日期|TransactionDate/i.test(rowText))) {
      inTransactionSection = true;
      headerIndexes = detectedHeader;
      continue;
    }

    if (!inTransactionSection || !headerIndexes) continue;
    if (/(账单说明|温馨提示|风险提示|积分明细|还款明细|分期|版权所有|客户服务热线)/i.test(rowText)) break;

    const maxHeaderIndex = Math.max(...Object.values(headerIndexes));
    if (cells.length <= maxHeaderIndex) continue;

    const date = normalizeStatementMonthDayCell(cells[headerIndexes.transactionDate], period);
    const description = cleanupMerchantName(cells[headerIndexes.description] ?? "");
    const postingAmount = parseMoney(cells[headerIndexes.postingAmount] ?? "");
    const transactionAmount = parseMoney(cells[headerIndexes.transactionAmount] ?? "");
    const amount = postingAmount ?? transactionAmount;
    const amountRaw = cells[headerIndexes.postingAmount] || cells[headerIndexes.transactionAmount] || "";
    if (!date || !description || amount === null || amount === 0) continue;
    if (isStatementSummaryText(description)) continue;

    samples.push({ amount, text: `${description} ${amountRaw} ${rowText}` });
  }

  return inferSignedAmountInflowSign(samples);
}

function parseBankOfCommunicationsCreditCardStatement(text: string): ParsedItem[] {
  if (!/<tr[\s>]/i.test(text) || !isBankOfCommunicationsCreditCardStatement(text)) return [];

  const meta = extractCreditCardMeta(text);
  const period = extractStatementPeriod(text);
  const institutionName = meta.institutionName || "交通银行";
  const baseMeta: ParsedItemMeta = {
    institutionName,
    ownerName: meta.ownerName,
    cardNumberMasked: meta.cardNumberMasked,
    statementCurrency: meta.statementCurrency,
    minimumPayment: meta.minimumPayment,
    creditLimit: meta.creditLimit,
    billingDay: meta.billingDay,
    repaymentDay: meta.repaymentDay,
    statementAmount: meta.statementAmount,
    statementOutflowTotal: meta.statementOutflowTotal,
    statementInflowTotal: meta.statementInflowTotal,
    statementPeriodStart: meta.statementPeriodStart,
    statementPeriodEnd: meta.statementPeriodEnd,
    statementDueDate: meta.statementDueDate,
  };

  const items: ParsedItem[] = [];
  const seen = new Set<string>();
  let inTransactionSection = false;
  let headerIndexes: BocomTransactionHeaderIndexes | null = null;
  const signedAmountInflowSign = inferBocomSignedAmountInflowSign(text, period);

  for (const row of text.match(/<tr\b[\s\S]*?<\/tr>/gi) ?? []) {
    const rowText = stripHtml(row);
    const compactRowText = rowText.replace(/\s+/g, "");
    const cells = extractTableCells(row).map((cell) => cell.trim()).filter(Boolean);

    if (BOCOM_TRANSACTION_SECTION_TITLE_RE.test(compactRowText)) {
      inTransactionSection = true;
      headerIndexes = null;
      continue;
    }

    const detectedHeader = findBocomTransactionHeaderIndexes(cells);
    if (detectedHeader && (inTransactionSection || BOCOM_TRANSACTION_HEADER_TEXT_RE.test(rowText))) {
      inTransactionSection = true;
      headerIndexes = detectedHeader;
      continue;
    }

    if (!inTransactionSection || !headerIndexes) continue;
    if (/(账单说明|温馨提示|风险提示|积分明细|还款明细|分期|版权所有|客户服务热线)/i.test(rowText)) break;

    const maxHeaderIndex = Math.max(...Object.values(headerIndexes));
    if (cells.length <= maxHeaderIndex) continue;

    const date = normalizeStatementMonthDayCell(cells[headerIndexes.transactionDate], period);
    const postDate = normalizeStatementMonthDayCell(cells[headerIndexes.postingDate], period) || date;
    const description = cleanupMerchantName(cells[headerIndexes.description] ?? "");
    const rowCardNumberMasked = cells[headerIndexes.cardLast4]?.match(/\d{4}/)?.[0] ?? "";
    const postingAmount = parseMoney(cells[headerIndexes.postingAmount] ?? "");
    const transactionAmount = parseMoney(cells[headerIndexes.transactionAmount] ?? "");
    const amount = postingAmount ?? transactionAmount;
    const amountRaw = cells[headerIndexes.postingAmount] || cells[headerIndexes.transactionAmount] || "";

    if (!date || !description || amount === null || amount === 0) continue;
    // 交行还款行的说明常写「自动还款成功 ( 到期还款日还款 )」，含「到期还款日」字样，
    // 但它是交易表的真实交易行（有日期/卡号/金额），不是账单摘要行，不能按摘要文案过滤。
    if (isStatementSummaryText(description) && !isCreditCardRepaymentLike(description)) continue;

    const absAmount = Math.abs(amount);
    const { counterparty, category, institution } = aliasMatch(description);
    const transferText = `${description} ${amountRaw}`;
    const { type, isInflow } = classifyCreditCardSignedAmount({
      description,
      transferText,
      amount,
      signedAmountInflowSign,
    });
    const paymentFromAccount = type === "transfer" ? paymentTailAccountName(transferText) : "";
    const cardAccount = rowCardNumberMasked ? `${institutionName}信用卡(${rowCardNumberMasked})` : meta.accountName;
    const key = `${date}|${postDate ?? ""}|${rowCardNumberMasked}|${description}|${amount}`;
    if (seen.has(key)) continue;
    seen.add(key);

    items.push({
      rawText: `${date} ${description} ${amountRaw}`.trim(),
      type,
      date,
      amount: absAmount,
      inflow: isInflow ? absAmount : undefined,
      outflow: isInflow ? undefined : absAmount,
      account: cardAccount,
      fromAccount: paymentFromAccount || undefined,
      toAccount: type === "transfer" ? cardAccount : undefined,
      counterparty: counterparty || undefined,
      institution: institution || undefined,
      category: category || undefined,
      remark: postDate && postDate !== date ? `${description}（入账日 ${postDate}）` : description,
      postedDate: postDate,
      _meta: {
        ...baseMeta,
        cardNumberMasked: rowCardNumberMasked || baseMeta.cardNumberMasked,
      },
    });
  }

  return items;
}

type SpdbTransactionHeaderIndexes = Record<SpdbCreditCardTransactionField, number>;

function splitDelimitedStatementCells(line: string) {
  const raw = line.includes("\t")
    ? line.split("\t")
    : line.split(/\s{2,}/);
  return raw.map((cell) => cell.trim()).filter(Boolean);
}

function splitStatementImportTableCells(line: string) {
  const cleaned = stripStatementMarkup(line);
  if (cleaned.includes("\t")) {
    return cleaned.split("\t").map((cell) => stripStatementMarkup(cell));
  }
  const trimmed = cleaned.trim();
  if (!trimmed.includes("|")) return null;
  return trimmed
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => stripStatementMarkup(cell));
}

function isMarkdownSeparatorRow(cells: string[]) {
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell.replace(/\s+/g, "")));
}

function parsePlainStatementImportTable(text: string): ParsedItem[] {
  const rows = normalizeDelimitedStatementLines(text)
    .map(splitStatementImportTableCells)
    .filter((cells): cells is string[] => Boolean(cells && cells.some((cell) => cell.trim())))
    .filter((cells) => !isMarkdownSeparatorRow(cells));

  for (let index = 0; index < Math.min(rows.length, 25); index += 1) {
    // 服务端拿不到界面语言，用内置的多语言标题前缀截断模板底部的字段说明区。
    const items = parseStatementTemplateRows(rows.slice(index), "", STATEMENT_IMPORT_FIELD_HEADERS, TEMPLATE_GUIDE_TITLE_HINTS);
    if (hasImportableStatementRows(items)) return items;
  }

  return [];
}

/**
 * 邮箱链路（mail.html 已由 mailparser 解码）的 HTML 表格账单：
 * 走与本地文件同一套识别管线（sinopec/财智/京东/支付宝/微信/标准），命中专用识别器
 * 后把标准 11 列行转成 ParsedItem。信用卡 HTML 由现有 parseStructuredStatement 处理，
 * 这里只在专用识别器（如中石化加油卡）命中时才产出，避免抢走信用卡账单。
 */
function parseEmailHtmlTables(html: string): ParsedItem[] {
  if (!html || !/<table\b/i.test(html)) return [];
  const sheets = parseHtmlSheets(html);
  if (sheets.length === 0) return [];
  const recognized = parseStatementSheetsStandard(sheets, {
    sourceFileName: "mail-statement.html",
    fieldHeaders: STATEMENT_IMPORT_FIELD_HEADERS,
  });
  if (recognized.template === "standard") return [];
  const items = parseStatementTemplateRows(
    recognized.rows,
    "",
    STATEMENT_IMPORT_FIELD_HEADERS,
    TEMPLATE_GUIDE_TITLE_HINTS,
  );
  return hasImportableStatementRows(items) ? items : [];
}

function positiveMoneyCell(value: string) {
  const amount = parseMoney(value);
  return amount === null ? 0 : Math.abs(amount);
}

function extractDelimitedTransferAccounts(line: string) {
  const cells = splitStatementImportTableCells(line);
  if (!cells || cells.length < 7) return null;
  const typeText = cells[2]?.trim() ?? "";
  if (!/^(?:转账|transfer|振替)$/i.test(typeText)) return null;

  const outflow = positiveMoneyCell(cells[3] ?? "");
  const inflow = positiveMoneyCell(cells[4] ?? "");
  const account = cleanupMerchantName(cells[5] ?? "");
  const counterAccount = cleanupMerchantName(cells[6] ?? "");
  if (!account || !counterAccount) return null;

  if (outflow > 0 && inflow <= 0) {
    return {
      account,
      fromAccount: account,
      toAccount: counterAccount,
      transferDirection: "out" as const,
    };
  }
  if (inflow > 0 && outflow <= 0) {
    return {
      account,
      fromAccount: counterAccount,
      toAccount: account,
      transferDirection: "in" as const,
    };
  }

  return null;
}

type SpdbTransactionTableMatch = {
  lines: string[];
  headerLineIndex: number;
  headerIndexes: SpdbTransactionHeaderIndexes;
};

function findSpdbTransactionHeaderIndexes(cells: string[]): SpdbTransactionHeaderIndexes | null {
  return matchStatementHeaderProfile(cells, SPDB_CREDIT_CARD_TRANSACTION_REPORT_PROFILE);
}

function normalizeDelimitedStatementLines(text: string) {
  const sourceText = /<[^>]+>/.test(text) ? htmlToLooseText(text) : decodeHtmlEntities(text);
  return sourceText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function extractSpdbCardLast4(value: string) {
  const normalized = String(value ?? "").trim().replace(/\s+/g, "");
  return normalized.match(/^(?:[*xX]{0,12})?(\d{4})$/)?.[1] ?? "";
}

function isSpdbCurrencyCell(value: string) {
  const normalized = String(value ?? "").trim().replace(/\s+/g, "").toUpperCase();
  return /^(?:人民币|RMB|CNY|美元|USD|港币|HKD|日元|JPY|欧元|EUR|英镑|GBP)$/.test(normalized);
}

function isSpdbOriginalAmountCell(value: string) {
  const normalized = String(value ?? "").trim().replace(/\s+/g, "").toUpperCase();
  return /^[+-]?\d+(?:,\d{3})*(?:\.\d{1,2})?\((?:RMB|CNY|USD|HKD|JPY|EUR|GBP)\)$/.test(normalized);
}

// The settlement provenance only matters when the original foreign spend
// differs from the posted (CNY) amount in either currency or value.
function settlementDiffersFromAmount(
  originalAmount: number | null,
  postedAmount: number,
  originalCurrency: string,
) {
  if (originalAmount == null || !originalCurrency || originalCurrency === "CNY") return false;
  return Math.abs(originalAmount - Math.abs(postedAmount)) > 0.005;
}

function settlementCurrencyToPosting(currency: string) {
  return currency || "CNY";
}

function isValidSpdbTransactionSampleRow(cells: string[], headerIndexes: SpdbTransactionHeaderIndexes) {
  const maxHeaderIndex = Math.max(...Object.values(headerIndexes));
  if (cells.length <= maxHeaderIndex) return false;

  const date = normalizeDateTimeCell(cells[headerIndexes.transactionDate]);
  const postDate = normalizeDateTimeCell(cells[headerIndexes.postingDate]);
  const description = cleanupMerchantName(cells[headerIndexes.description] ?? "");
  const rowCardNumberMasked = extractSpdbCardLast4(cells[headerIndexes.cardLast4] ?? "");
  const cardType = normalizeTableHeaderCell(cells[headerIndexes.cardType] ?? "");
  const currency = cells[headerIndexes.currency] ?? "";
  const amount = parseMoney(cells[headerIndexes.amount] ?? "");
  const originalAmount = cells[headerIndexes.originalAmount] ?? "";

  if (!date || !postDate || !description || amount === null || amount === 0) return false;
  if (isStatementSummaryText(description) || isNoiseLine(description)) return false;
  if (!rowCardNumberMasked) return false;
  if (!/^(?:主卡|附属卡|附卡|副卡)$/.test(cardType)) return false;
  if (!isSpdbCurrencyCell(currency)) return false;
  if (!isSpdbOriginalAmountCell(originalAmount)) return false;
  return true;
}

function findSpdbCreditCardTransactionTable(text: string, requireSampleValidation = true): SpdbTransactionTableMatch | null {
  const lines = normalizeDelimitedStatementLines(text);
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const headerIndexes = findSpdbTransactionHeaderIndexes(splitDelimitedStatementCells(lines[lineIndex]));
    if (!headerIndexes) continue;

    if (!requireSampleValidation) {
      return { lines, headerLineIndex: lineIndex, headerIndexes };
    }

    let checkedRows = 0;
    let validRows = 0;
    for (const rowLine of lines.slice(lineIndex + 1)) {
      const cells = splitDelimitedStatementCells(rowLine);
      if (findSpdbTransactionHeaderIndexes(cells)) break;
      if (cells.length <= Math.max(...Object.values(headerIndexes))) continue;
      checkedRows += 1;
      if (isValidSpdbTransactionSampleRow(cells, headerIndexes)) validRows += 1;
      if (checkedRows >= 12 || validRows >= SPDB_CREDIT_CARD_TRANSACTION_REPORT_PROFILE.minValidSampleRows) break;
    }

    if (validRows >= SPDB_CREDIT_CARD_TRANSACTION_REPORT_PROFILE.minValidSampleRows) {
      return { lines, headerLineIndex: lineIndex, headerIndexes };
    }
  }
  return null;
}

function hasSpdbCreditCardTransactionHeader(text: string) {
  return Boolean(findSpdbCreditCardTransactionTable(text, false));
}

function isSpdbCreditCardTransactionReport(text: string) {
  return Boolean(findSpdbCreditCardTransactionTable(text));
}

function creditAdjustmentAccountName(text: string) {
  const maskedTail = text.match(/\*{2,}(\d{4})(?!\d)/);
  if (maskedTail?.[1]) return `尾号${maskedTail[1]}`;
  return paymentTailAccountName(text);
}

function isCreditCardCreditAdjustment(text: string) {
  return isCreditCardCreditAdjustmentLikeText(text);
}

function isCreditCardCreditInLike(text: string) {
  if (isCreditCardConsumptionLikeText(text)) return false;
  return /存入|收入|贷记|退款|退货|返现|刷卡金|抵扣|冲抵|减免|优惠(?!券)|Payment|Credit/i.test(text) ||
    isCreditCardCreditAdjustment(text);
}

function classifyCreditCardSignedAmount({
  description,
  transferText,
  amount,
  signedAmountInflowSign,
}: {
  description: string;
  transferText: string;
  amount: number;
  signedAmountInflowSign: SignedAmountInflowSign | null;
}) {
  const isRepaymentTransfer = isCreditCardRepaymentLike(transferText);
  const isExpenseRefund = isExpenseRefundLike(transferText);
  const signedDirection = signedAmountDirection(amount, signedAmountInflowSign);
  const isSignedInflow = signedDirection === "in";
  const isCreditIn = isCreditCardCreditInLike(transferText);
  // 信用卡账单里非还款/转账的行都是支出大类：正数是消费（流出），负数是费用返还/退款
  // （支出 + 流入冲减）。「券」等备注不改变方向，只看表头口径下的金额符号。
  const type: ParsedItem["type"] =
    isRepaymentTransfer || isLikelyTransfer(description)
      ? "transfer"
      : "expense";
  const isInflow = type === "transfer" || isExpenseRefund || isSignedInflow || isCreditIn;

  return {
    type,
    isRepaymentTransfer,
    isExpenseRefund,
    isInflow,
  };
}

function inferSpdbSignedAmountInflowSign(table: SpdbTransactionTableMatch) {
  const { lines, headerIndexes } = table;
  const samples: Array<{ amount: number | null; text: string }> = [];

  for (const line of lines.slice(table.headerLineIndex + 1)) {
    const cells = splitDelimitedStatementCells(line);
    if (cells.length === 0) continue;
    if (findSpdbTransactionHeaderIndexes(cells)) break;

    const maxHeaderIndex = Math.max(...Object.values(headerIndexes));
    if (cells.length <= maxHeaderIndex) continue;

    const date = normalizeDateTimeCell(cells[headerIndexes.transactionDate]);
    const description = cleanupMerchantName(cells[headerIndexes.description] ?? "");
    const amountRaw = cells[headerIndexes.amount] ?? "";
    const amount = parseMoney(amountRaw);
    if (!date || !description || amount === null || amount === 0) continue;
    if (isStatementSummaryText(description) || isNoiseLine(description)) continue;

    samples.push({ amount, text: `${description} ${amountRaw} ${line}` });
  }

  return inferSignedAmountInflowSign(samples);
}

function parseSpdbCreditCardTransactionReport(text: string): ParsedItem[] {
  const table = findSpdbCreditCardTransactionTable(text);
  if (!table) return [];

  const institutionName = SPDB_CREDIT_CARD_TRANSACTION_REPORT_PROFILE.institutionName;
  const { lines, headerIndexes } = table;
  const items: ParsedItem[] = [];
  const seen = new Set<string>();
  const signedAmountInflowSign = inferSpdbSignedAmountInflowSign(table);

  for (const line of lines.slice(table.headerLineIndex + 1)) {
    const cells = splitDelimitedStatementCells(line);
    if (cells.length === 0) continue;

    if (findSpdbTransactionHeaderIndexes(cells)) break;

    const maxHeaderIndex = Math.max(...Object.values(headerIndexes));
    if (cells.length <= maxHeaderIndex) continue;

    const date = normalizeDateTimeCell(cells[headerIndexes.transactionDate]);
    const postDate = normalizeDateTimeCell(cells[headerIndexes.postingDate]) || date;
    const description = cleanupMerchantName(cells[headerIndexes.description] ?? "");
    const rowCardNumberMasked = extractSpdbCardLast4(cells[headerIndexes.cardLast4] ?? "");
    const amountRaw = cells[headerIndexes.amount] ?? "";
    const amount = parseMoney(amountRaw);
    if (!date || !description || amount === null || amount === 0) continue;
    if (isStatementSummaryText(description) || isNoiseLine(description)) continue;

    // Settlement facts: "交易币种" + "原始交易金额&币种" (e.g. USD100.00) keep
    // the original foreign-currency spend when the bank posted CNY.
    const settlementCurrency = normalizeSpdbCurrencyCode(cells[headerIndexes.currency] ?? "");
    const originalSettlement = parseSpdbOriginalAmount(cells[headerIndexes.originalAmount] ?? "");
    const originalDiffersFromPosting = Boolean(
      settlementDiffersFromAmount(originalSettlement, amount, settlementCurrencyToPosting(settlementCurrency)),
    );

    const absAmount = Math.abs(amount);
    const transferText = `${description} ${amountRaw}`;
    const { type, isRepaymentTransfer, isInflow } = classifyCreditCardSignedAmount({
      description,
      transferText,
      amount,
      signedAmountInflowSign,
    });
    const { counterparty, category, institution } = aliasMatch(description);
    const cardAccount = rowCardNumberMasked ? `${institutionName}信用卡(${rowCardNumberMasked})` : `${institutionName}信用卡`;
    const key = `${date}|${postDate ?? ""}|${rowCardNumberMasked}|${description}|${amount}`;
    if (seen.has(key)) continue;
    seen.add(key);

    items.push({
      rawText: `${date} ${description} ${amountRaw}`.trim(),
      type,
      date,
      amount: absAmount,
      inflow: isInflow ? absAmount : undefined,
      outflow: !isInflow ? absAmount : undefined,
      account: cardAccount,
      fromAccount: isRepaymentTransfer ? creditAdjustmentAccountName(transferText) || undefined : undefined,
      toAccount: isRepaymentTransfer ? cardAccount : undefined,
      counterparty: counterparty || undefined,
      institution: institution || undefined,
      category: category || undefined,
      remark: postDate && postDate !== date ? `${description}（入账日 ${postDate}）` : description,
      postedDate: postDate,
      originalCurrency: originalSettlement && originalDiffersFromPosting ? settlementCurrency : undefined,
      originalAmount: originalSettlement && originalDiffersFromPosting ? originalSettlement : undefined,
      _meta: {
        institutionName,
        cardNumberMasked: rowCardNumberMasked || undefined,
      },
    });
  }

  return items;
}

type IcbcPaymentSummary = {
  cardNumberMasked?: string;
  currency?: string;
  statementAmount?: number;
  minimumPayment?: number;
  creditLimit?: number;
};

type StatementAmountWithCurrency = {
  amount: number;
  currency?: string;
  direction?: "in" | "out";
  raw: string;
};

type IcbcTransactionHeaderIndexes = {
  cardLast4: number;
  transactionDate: number;
  postingDate: number;
  transactionType: number;
  description: number;
  transactionAmount: number;
  postingAmount: number;
};

function stripStatementMarkup(value: string) {
  return String(value ?? "").replace(/\*\*/g, "").trim();
}

function normalizeStatementCurrency(value?: string | null) {
  const raw = String(value ?? "").trim().toUpperCase();
  if (!raw) return undefined;
  if (/^(人民币|RMB|CNY)$/.test(raw)) return "CNY";
  if (/^(美元|USD)$/.test(raw)) return "USD";
  if (/^(港币|港元|HKD)$/.test(raw)) return "HKD";
  if (/^(日元|JPY)$/.test(raw)) return "JPY";
  if (/^(欧元|EUR)$/.test(raw)) return "EUR";
  if (/^(英镑|GBP)$/.test(raw)) return "GBP";
  return normalizeCurrency(raw);
}

function extractStatementCurrency(value: string) {
  const raw = String(value ?? "");
  const slashCurrency = raw.match(/\/\s*(RMB|CNY|USD|HKD|JPY|EUR|GBP)\b/i)?.[1];
  if (slashCurrency) return normalizeStatementCurrency(slashCurrency);
  const textCurrency = raw.match(/人民币|美元|港币|港元|日元|欧元|英镑/i)?.[0];
  return normalizeStatementCurrency(textCurrency);
}

function parseStatementAmountWithCurrency(value: string): StatementAmountWithCurrency | null {
  const raw = String(value ?? "").trim();
  const amount = parseMoney(raw);
  if (amount === null) return null;
  return {
    amount,
    currency: extractStatementCurrency(raw),
    direction: icbcPostingDirection(raw) ?? undefined,
    raw,
  };
}

function isIcbcCreditCardStatement(text: string) {
  const compact = compactStatementText(text);
  return /(中国工商银行|工商银行|ICBC|工银|牡丹贷记卡)/i.test(compact) &&
    /(卡号后四位|交易金额\/币种|记账金额\/币种|需还款明细|本期交易汇总)/i.test(compact);
}

function icbcStatementCells(lines: string[]) {
  return lines.flatMap((line) => {
    const cells = splitDelimitedStatementCells(line).map(stripStatementMarkup).filter(Boolean);
    return cells.length > 0 ? cells : [stripStatementMarkup(line)].filter(Boolean);
  });
}

function extractIcbcPaymentSummary(text: string): IcbcPaymentSummary {
  const cells = icbcStatementCells(normalizeDelimitedStatementLines(text).map(stripStatementMarkup));
  const compactCells = cells.map((cell) => cell.replace(/\s+/g, ""));

  // 2019+ 版式的「需还款明细」是独立小节标题；正文提示语里也有「需还款明细」四个字，
  // 必须按整个单元格精确匹配标题（并限定后面紧跟账户行），否则会从提示语开始截取，
  // 把账单周期年份当卡号、把应还/最低还款额错位。
  const paymentHeaderIndex = compactCells.indexOf("需还款明细");
  if (paymentHeaderIndex >= 0) {
    for (let index = paymentHeaderIndex + 1; index < cells.length; index += 1) {
      const compact = compactCells[index];
      if (/^(本期交易汇总|本期交易明细|交易明细|工银i豆)/.test(compact)) break;
      const cardMatch = compact.match(/^(\d{4})(?:[（(]|$)/);
      if (!cardMatch) continue;
      const amounts: StatementAmountWithCurrency[] = [];
      for (let cursor = index + 1; cursor < cells.length; cursor += 1) {
        const cellCompact = compactCells[cursor];
        if (/^合计/.test(cellCompact) || /^(本期交易汇总|本期交易明细|交易明细|工银i豆)/.test(cellCompact)) break;
        const parsed = parseStatementAmountWithCurrency(cells[cursor]);
        if (parsed) amounts.push(parsed);
        if (amounts.length >= 3) break;
      }
      if (amounts.length >= 3) {
        return {
          cardNumberMasked: cardMatch[1],
          currency: amounts[0].currency ?? amounts[2].currency,
          statementAmount: Math.abs(amounts[0].amount),
          minimumPayment: Math.abs(amounts[1].amount),
          creditLimit: amounts[2].amount > 0 ? amounts[2].amount : undefined,
        };
      }
    }
  }

  // 2018 及更早版式没有「需还款明细」，只有「本期交易汇总」：
  // 卡号 上期余额 本期收入 本期支出 本期余额。工行对账单「本期余额」正数为存款余额（溢缴），
  // 负数为欠款余额（见工行对账单说明）；本期应还金额取欠款部分，溢缴/零余额时为 0。
  const summaryHeaderIndex = compactCells.indexOf("本期交易汇总");
  if (summaryHeaderIndex >= 0) {
    for (let index = summaryHeaderIndex + 1; index < cells.length; index += 1) {
      const compact = compactCells[index];
      if (/^(本期交易明细|交易明细)/.test(compact)) break;
      if (!/^\d{4}$/.test(compact)) continue;
      const amounts: StatementAmountWithCurrency[] = [];
      for (let cursor = index + 1; cursor < cells.length; cursor += 1) {
        const cellCompact = compactCells[cursor];
        if (/^合计/.test(cellCompact) || /^(本期交易明细|交易明细|---)/.test(cellCompact)) break;
        const parsed = parseStatementAmountWithCurrency(cells[cursor]);
        if (parsed) amounts.push(parsed);
        if (amounts.length >= 4) break;
      }
      if (amounts.length >= 4) {
        const balance = amounts[3].amount;
        return {
          currency: amounts[3].currency ?? amounts[0].currency,
          statementAmount: balance < 0 ? Math.abs(balance) : 0,
        };
      }
    }
  }

  return {};
}

function extractIcbcCreditCardMeta(text: string): ParsedItemMeta & { accountName?: string } {
  const plain = stripHtml(text);
  const period = extractStatementPeriod(plain);
  const paymentSummary = extractIcbcPaymentSummary(text);
  const statementTotals = extractCreditCardStatementTotals(text);
  const cardNumberMasked = paymentSummary.cardNumberMasked || extractCreditCardLast4(text, "工商银行");
  const directDueDate = extractDateAfterLabels(plain, [...CREDIT_CARD_DUE_DATE_LABELS]);
  const derivedDueDate = directDueDate?.ymd ?? addDaysToYmd(period?.end.ymd, 25);
  const dueParts = parseDateParts(derivedDueDate);
  const accountName = cardNumberMasked ? `工商银行信用卡(${cardNumberMasked})` : "工商银行信用卡";
  const genericCreditLimit = extractCreditLimit(plain);
  const creditLimit = paymentSummary.creditLimit ?? (
    genericCreditLimit && genericCreditLimit >= 1000 && String(Math.trunc(genericCreditLimit)) !== cardNumberMasked
      ? genericCreditLimit
      : undefined
  );

  return {
    institutionName: "工商银行",
    cardNumberMasked: cardNumberMasked || undefined,
    statementCurrency: paymentSummary.currency,
    minimumPayment: paymentSummary.minimumPayment,
    creditLimit,
    billingDay: billingDayFromStatementParts(period?.end),
    repaymentDay: directDueDate?.day ?? dueParts?.day,
    statementAmount: paymentSummary.statementAmount ?? extractStatementAmount(plain),
    statementOutflowTotal: statementTotals.outflowTotal,
    statementInflowTotal: statementTotals.inflowTotal,
    statementPeriodStart: period?.start?.ymd,
    statementPeriodEnd: period?.end?.ymd,
    statementDueDate: derivedDueDate,
    accountName,
  };
}

function findIcbcTransactionHeaderIndexes(cells: string[]): IcbcTransactionHeaderIndexes | null {
  const headers = cells.map(normalizeTableHeaderCell);
  const find = (pattern: RegExp) => headers.findIndex((header) => pattern.test(header));
  const indexes = {
    cardLast4: find(/卡号后四位|卡号末四位/),
    transactionDate: find(/交易日|交易日期/),
    postingDate: find(/记账日|记账日期|入账日|入账日期/),
    transactionType: find(/交易类型|类型/),
    description: find(/商户名称\/?城市|商户名称|交易说明|交易描述|摘要/),
    transactionAmount: find(/交易金额\/?币种|交易金额/),
    postingAmount: find(/记账金额\/?币种|入账金额\/?币种|人民币金额|记账金额/),
  };

  return Object.values(indexes).every((index) => index >= 0) ? indexes : null;
}

function icbcPostingDirection(text: string): "in" | "out" | null {
  if (/[（(]\s*(?:支出|转出)\s*[）)]/.test(text) || /(?:消费|取现|支出)/.test(text)) return "out";
  if (/[（(]\s*(?:存入|收入|转入)\s*[）)]/.test(text) || /(?:存入|退款|退货|还款|银联入账|收入)/.test(text)) return "in";
  return null;
}

function parseIcbcCreditCardStatement(text: string): ParsedItem[] {
  if (!isIcbcCreditCardStatement(text)) return [];

  const meta = extractIcbcCreditCardMeta(text);
  const period = extractStatementPeriod(text);
  const lines = normalizeDelimitedStatementLines(text).map(stripStatementMarkup);
  const items: ParsedItem[] = [];
  const seen = new Set<string>();
  let headerIndexes: IcbcTransactionHeaderIndexes | null = null;

  const baseMeta: ParsedItemMeta = {
    institutionName: meta.institutionName,
    ownerName: meta.ownerName,
    cardNumberMasked: meta.cardNumberMasked,
    statementCurrency: meta.statementCurrency,
    minimumPayment: meta.minimumPayment,
    creditLimit: meta.creditLimit,
    billingDay: meta.billingDay,
    repaymentDay: meta.repaymentDay,
    statementAmount: meta.statementAmount,
    statementOutflowTotal: meta.statementOutflowTotal,
    statementInflowTotal: meta.statementInflowTotal,
    statementPeriodStart: meta.statementPeriodStart,
    statementPeriodEnd: meta.statementPeriodEnd,
    statementDueDate: meta.statementDueDate,
  };

  for (const line of lines) {
    const compactLine = line.replace(/\s+/g, "");
    if (/(工银i豆|账单说明|温馨提示|备注[:：]|版权所有|客户服务热线)/i.test(compactLine)) break;

    const cells = splitDelimitedStatementCells(line).map(stripStatementMarkup).filter(Boolean);
    const detectedHeader = findIcbcTransactionHeaderIndexes(cells);
    if (detectedHeader) {
      headerIndexes = detectedHeader;
      continue;
    }

    if (!headerIndexes) continue;
    const maxHeaderIndex = Math.max(...Object.values(headerIndexes));
    if (cells.length <= maxHeaderIndex) continue;

    const rowCardNumberMasked = cells[headerIndexes.cardLast4]?.match(/\d{4}/)?.[0] ?? "";
    const date = normalizeStatementMonthDayCell(cells[headerIndexes.transactionDate], period);
    const postDate = normalizeStatementMonthDayCell(cells[headerIndexes.postingDate], period) || date;
    const transactionType = cleanupMerchantName(cells[headerIndexes.transactionType] ?? "");
    const description = cleanupMerchantName(cells[headerIndexes.description] ?? "");
    const postingAmountRaw = cells[headerIndexes.postingAmount] ?? "";
    const transactionAmountRaw = cells[headerIndexes.transactionAmount] ?? "";
    const postingAmount = parseStatementAmountWithCurrency(postingAmountRaw);
    const transactionAmount = parseStatementAmountWithCurrency(transactionAmountRaw);
    const amountInfo = postingAmount ?? transactionAmount;
    const amount = amountInfo?.amount ?? null;
    const currency = amountInfo?.currency ?? baseMeta.statementCurrency;
    if (!rowCardNumberMasked || !date || !description || amount === null || amount === 0) continue;
    if (isStatementSummaryText(description) || isNoiseLine(description)) continue;

    const absAmount = Math.abs(amount);
    const transferText = `${transactionType} ${description} ${postingAmountRaw || transactionAmountRaw}`;
    const explicitDirection = amountInfo?.direction ?? icbcPostingDirection(transferText);
    const isRepaymentTransfer = isCreditCardRepaymentLike(transferText);
    const isExpenseRefund = isExpenseRefundLike(transferText) || /退款|退货|撤销|冲正/.test(transactionType);
    const type: ParsedItem["type"] = isRepaymentTransfer
      ? "transfer"
      : isExpenseRefund
        ? "expense"
        : explicitDirection === "in"
          ? "income"
          : "expense";
    const isInflow = type === "income" || isExpenseRefund || isRepaymentTransfer;
    const { counterparty, category, institution } = aliasMatch(description);
    const cardAccount = `${meta.institutionName || "工商银行"}信用卡(${rowCardNumberMasked})`;
    const key = `${date}|${postDate ?? ""}|${rowCardNumberMasked}|${transactionType}|${description}|${amount}|${currency ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);

    items.push({
      rawText: `${date} ${transactionType} ${description} ${postingAmountRaw || transactionAmountRaw}`.trim(),
      type,
      date,
      amount: absAmount,
      inflow: isInflow ? absAmount : undefined,
      outflow: !isInflow ? absAmount : undefined,
      currency,
      account: cardAccount,
      fromAccount: isRepaymentTransfer ? paymentTailAccountName(transferText) || undefined : undefined,
      toAccount: isRepaymentTransfer ? cardAccount : undefined,
      counterparty: counterparty || undefined,
      institution: institution || undefined,
      category: category || undefined,
      remark: postDate && postDate !== date ? `${description}（入账日 ${postDate}）` : description,
      postedDate: postDate,
      _meta: {
        ...baseMeta,
        cardNumberMasked: rowCardNumberMasked || baseMeta.cardNumberMasked,
        statementCurrency: currency ?? baseMeta.statementCurrency,
      },
    });
  }

  return items;
}

const CMB_TRANSACTION_BREAK_RE = /(账单说明|温馨提示|风险提示|版权所有|客户服务热线|分期说明|分期计划|积分明细)/i;

// CMB groups transactions under section headers: 还款 / 分期 / 消费 / 其他.
// A row whose only non-empty cell is one of these labels is a section marker.
const CMB_SECTION_LABELS = ["还款", "分期", "消费", "其他"] as const;
type CmbSection = (typeof CMB_SECTION_LABELS)[number] | null;

function detectCmbSection(cells: string[]): CmbSection {
  const nonEmpty = cells.map((cell) => cell.trim()).filter(Boolean);
  if (nonEmpty.length !== 1) return null;
  const label = nonEmpty[0];
  return (CMB_SECTION_LABELS as readonly string[]).includes(label) ? (label as CmbSection) : null;
}

type CmbTransactionHeaderIndexes = {
  transactionDate: number;
  postingDate: number;
  description: number;
  rmbAmount: number;
  cardLast4: number;
  foreignAmount: number;
};

function findCmbTransactionHeaderIndexes(cells: string[]): CmbTransactionHeaderIndexes | null {
  const headers = cells.map(normalizeTableHeaderCell);
  const find = (pattern: RegExp) => headers.findIndex((header) => pattern.test(header));
  let rmbAmount = find(/人民币/);
  if (rmbAmount < 0) rmbAmount = find(/记账金额|入账金额/);
  if (rmbAmount < 0) rmbAmount = headers.findIndex((header) => /金额/.test(header) && !/交易地|原币/.test(header));
  const raw = {
    transactionDate: find(/交易日期|交易日/),
    postingDate: find(/记账日期|记账日|入账日期|入账日/),
    description: find(/交易摘要|交易说明|摘要|交易描述/),
    rmbAmount,
    cardLast4: find(/末四位|后四位/),
    foreignAmount: headers.findIndex((header) => /交易地|原币/.test(header)),
  };
  if (raw.transactionDate < 0 || raw.postingDate < 0 || raw.description < 0 || raw.rmbAmount < 0) {
    return null;
  }
  // CMB's two-row header carries leading spacer cells (e.g. 4 empty <td>s)
  // that the data rows do not have (data rows have exactly 1 leading spacer).
  // Normalize the header indexes to the data-row layout by subtracting the
  // leading-empty-cell offset so column positions line up with data rows.
  let leadingEmpty = 0;
  while (leadingEmpty < headers.length && !headers[leadingEmpty].trim()) leadingEmpty += 1;
  const offset = Math.max(0, leadingEmpty - 1);
  return {
    transactionDate: raw.transactionDate - offset,
    postingDate: raw.postingDate - offset,
    description: raw.description - offset,
    rmbAmount: raw.rmbAmount - offset,
    cardLast4: raw.cardLast4 - offset,
    foreignAmount: raw.foreignAmount - offset,
  };
}

/**
 * CMB uses label-style summary lines (one label + one amount). Scan line-ish
 * rows for the statement amount so that "上期应还金额" or "最低还款额" never
 * shadow "本期应还金额" / "应还金额". In HTML tables the label and the value
 * often land on separate lines, so fall through to the next line when the
 * same line carries no number.
 */
function extractCmbLabeledMoney(text: string, labels: string[]) {
  // 必须保留行结构：stripHtml 会把整封信压成一行，只要信里出现「最低还款」就会跳过所有标签。
  const lines = htmlToLooseText(text).split(/\r?\n/).map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean);
  for (const label of labels) {
    const hasPreferredVariant = lines.some((line) => line.includes(label) && /本期|本账单/.test(line));
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (!line.includes(label) || /积分/.test(line)) continue;
      // 「最低还款额」本身含「最低还款」，不能把它自己一起排除。
      if (!label.includes("最低还款") && /最低还款/.test(line)) continue;
      if (/上期|前期/.test(line)) continue;
      if (hasPreferredVariant && !/本期|本账单/.test(line)) continue;
      const after = line.slice(line.indexOf(label) + label.length);
      const amount = parseLooseNumber(after);
      if (amount !== undefined) return amount;
      const next = lines[index + 1] ?? "";
      if (!next || /信用额度|最低还款|最后还款|到期还款|还款日|账单日|额度|交易日|记账日/.test(next)) continue;
      const nextAmount = parseLooseNumber(next);
      if (nextAmount !== undefined) return nextAmount;
    }
  }
  return undefined;
}

/**
 * CMB statement emails do not carry an explicit "X日至X日" period range.
 * Instead they state "您YYYY年MM月信用卡账单已出，最后还款日MM月DD日".
 * CMB's repayment day = billing day + 20 days, so we derive the billing day
 * from the due date and reconstruct the period as [prev billing day, billing day].
 */
function extractCmbStatementPeriod(text: string) {
  const plain = stripHtml(text);
  const billMonth = plain.match(/(\d{4})年\s*(\d{1,2})月\s*信用卡账单已出/);
  const due = plain.match(/最后还款日[^\d]{0,40}(\d{1,2})月\s*(\d{1,2})日/);
  if (!billMonth || !due) return null;

  const year = Number(billMonth[1]);
  const billMonthNum = Number(billMonth[2]);
  const dueMonth = Number(due[1]);
  const dueDay = Number(due[2]);

  // billing day = due day - 20 (CMB fixed interest-free period).
  const billingDate = addDaysToYmd(`${year}-${String(dueMonth).padStart(2, "0")}-${String(dueDay).padStart(2, "0")}`, -20);
  const billingParts = parseDateParts(billingDate);
  if (!billingParts) return null;

  const periodStart = addDaysToYmd(billingDate, -31);
  const periodStartParts = parseDateParts(periodStart);

  return {
    start: periodStartParts,
    end: billingParts,
    billMonth: billMonthNum,
    year,
    dueDate: `${year}-${String(dueMonth).padStart(2, "0")}-${String(dueDay).padStart(2, "0")}`,
  };
}

/**
 * CMB transaction dates are "MMDD" (e.g. 0813). Resolve to a full YYYY-MM-DD
 * using the statement period: a date whose month/day falls after the period
 * start belongs to the period's year; otherwise it belongs to the prior year.
 */
function normalizeCmbDate(value: string | undefined, period: ReturnType<typeof extractCmbStatementPeriod>) {
  const raw = String(value ?? "").trim().replace(/\s+/g, "");
  const full = normalizeDateTimeCell(raw);
  if (full) return full;
  const match = raw.match(/^(\d{2})(\d{2})$/);
  if (!match || !period) return undefined;
  const month = Number(match[1]);
  const day = Number(match[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;

  const startSerial = period.start ? dateSerial(period.start) : 0;
  const endSerial = period.end ? dateSerial(period.end) : 0;
  const candidateYears = Array.from(new Set([period.year, period.year - 1, period.year + 1]));
  for (const year of candidateYears) {
    const ymd = ymdFromParts(year, month, day);
    if (!ymd) continue;
    const serial = Date.UTC(year, month - 1, day);
    if (startSerial && endSerial && serial >= startSerial && serial <= endSerial) return ymd;
  }
  // Fallback: prefer the period's year, but if the month is clearly later than
  // the bill month, it belongs to the previous year (cross-year statements).
  return ymdFromParts(period.year, month, day);
}

function extractCmbCreditCardMeta(text: string): ParsedItemMeta & { accountName?: string } {
  const plain = stripHtml(text);
  const period = extractCmbStatementPeriod(text);
  const statementAmount = extractCmbLabeledMoney(text, [...CREDIT_CARD_STATEMENT_AMOUNT_TEMPLATE_LABELS]);
  const statementTotals = extractCreditCardStatementTotals(text);
  const minimumPayment = extractCmbLabeledMoney(text, [...CREDIT_CARD_MINIMUM_PAYMENT_LABELS]);
  const creditLimit = extractCreditLimit(plain);
  // CMB summary carries no masked card number; the card last-4 only appears in
  // the transaction rows (multi-card statements). Do not use the generic
  // extractCreditCardLast4 here — it would grab the "2026" year from the
  // "您2026年08月信用卡账单已出" line. Per-row card numbers are resolved in
  // the main parse loop instead.
  const cardNumberMasked = undefined;
  const ownerName = extractStatementOwnerName(plain);
  const accountName = "招商银行信用卡";
  return {
    institutionName: "招商银行",
    ownerName: ownerName || undefined,
    cardNumberMasked: cardNumberMasked || undefined,
    statementCurrency: "CNY",
    minimumPayment,
    creditLimit,
    billingDay: billingDayFromStatementParts(period?.end),
    repaymentDay: period ? parseDateParts(period.dueDate)?.day : undefined,
    statementAmount,
    statementOutflowTotal: statementTotals.outflowTotal,
    statementInflowTotal: statementTotals.inflowTotal,
    statementPeriodStart: period?.start?.ymd,
    statementPeriodEnd: period?.end?.ymd,
    statementDueDate: period?.dueDate,
    accountName,
  };
}

function isChinaMerchantsBankCreditCardStatement(text: string) {
  const compact = compactStatementText(text);
  return /(招商银行|招商信用卡|掌上生活|ChinaMerchantsBank|CMB)/i.test(compact) &&
    /(信用卡|贷记卡)/i.test(compact) &&
    /(交易日|记账日|应还金额|最低还款额)/i.test(compact);
}

function parseChinaMerchantsBankCreditCardStatement(text: string): ParsedItem[] {
  if (!isChinaMerchantsBankCreditCardStatement(text)) return [];
  const hasHtmlTable = /<tr[\s>]/i.test(text);

  const meta = extractCmbCreditCardMeta(text);
  const period = extractCmbStatementPeriod(text);
  const baseMeta: ParsedItemMeta = {
    institutionName: meta.institutionName,
    ownerName: meta.ownerName,
    cardNumberMasked: meta.cardNumberMasked,
    statementCurrency: meta.statementCurrency,
    minimumPayment: meta.minimumPayment,
    creditLimit: meta.creditLimit,
    billingDay: meta.billingDay,
    repaymentDay: meta.repaymentDay,
    statementAmount: meta.statementAmount,
    statementOutflowTotal: meta.statementOutflowTotal,
    statementInflowTotal: meta.statementInflowTotal,
    statementPeriodStart: meta.statementPeriodStart,
    statementPeriodEnd: meta.statementPeriodEnd,
    statementDueDate: meta.statementDueDate,
  };

  type CmbRow = { rowText: string; cells: string[] };

  const htmlRows: CmbRow[] = (text.match(/<tr\b[\s\S]*?<\/tr>/gi) ?? [])
    .map((row) => ({ rowText: stripHtml(row), cells: extractTableCells(row).map((cell) => cell.trim()) }));

  const lineRows: CmbRow[] = hasHtmlTable
    ? []
    : normalizeDelimitedStatementLines(text)
      .map((line) => ({ rowText: line, cells: splitDelimitedStatementCells(line) }))
      .filter((row) => row.cells.length > 0);

  const sourceRows: CmbRow[] = hasHtmlTable ? htmlRows : lineRows;

  const items: ParsedItem[] = [];
  const seen = new Set<string>();
  let headerIndexes: CmbTransactionHeaderIndexes | null = null;
  let sawTransactionHeader = false;
  let currentSection: CmbSection = null;

  const signedAmountInflowSign = hasHtmlTable
    ? inferCreditCardHtmlSignedAmountInflowSign(text)
    : inferCmbDelimitedSignedAmountInflowSign(sourceRows, period);

  for (const row of sourceRows) {
    const rowText = row.rowText;
    const cells = row.cells.map((cell) => cell.trim());

    const detectedHeader = findCmbTransactionHeaderIndexes(cells);
    if (detectedHeader) {
      sawTransactionHeader = true;
      headerIndexes = detectedHeader;
      continue;
    }
    if (!sawTransactionHeader || !headerIndexes) continue;
    if (CMB_TRANSACTION_BREAK_RE.test(rowText.replace(/\s+/g, ""))) break;

    const section = detectCmbSection(cells);
    if (section) {
      currentSection = section;
      continue;
    }

    const maxHeaderIndex = Math.max(headerIndexes.transactionDate, headerIndexes.postingDate, headerIndexes.description, headerIndexes.rmbAmount);
    if (cells.length <= maxHeaderIndex) continue;

    // The repayment row has no posting date, so its transaction date lands one
    // cell to the right (the posting-date cell is empty). Only the transaction
    // date shifts; description/amount/card keep their normal positions.
    const transactionDateCell = cells[headerIndexes.transactionDate] ?? "";
    const isRepaymentRow = !normalizeCmbDate(transactionDateCell, period)
      && normalizeCmbDate(cells[headerIndexes.transactionDate + 1], period);

    let date = normalizeCmbDate(isRepaymentRow ? cells[headerIndexes.transactionDate + 1] : transactionDateCell, period);
    let postDate = isRepaymentRow
      ? undefined
      : normalizeCmbDate(cells[headerIndexes.postingDate], period) || date;
    const description = cleanupMerchantName(cells[headerIndexes.description] ?? "");
    const rmbRaw = cells[headerIndexes.rmbAmount] ?? "";
    const rmbAmount = parseMoney(rmbRaw);
    const rowCardNumberMasked = headerIndexes.cardLast4 >= 0
      ? cells[headerIndexes.cardLast4]?.match(/\d{4}/)?.[0] ?? ""
      : "";
    const foreignRaw = headerIndexes.foreignAmount >= 0 ? cells[headerIndexes.foreignAmount] ?? "" : "";
    const foreignCurrency = extractStatementCurrency(foreignRaw);
    const foreignAmount = foreignCurrency ? parseMoney(foreignRaw) : null;

    if (!date || !description) continue;
    if (isStatementSummaryText(description) || isNoiseLine(description)) continue;

    // Installment rows carry the ORIGINAL transaction date (a historical month,
    // e.g. 0926/1127/0429) as 交易日, which falls outside the current period.
    // The 记账日 (posting date) is when the installment actually hit this bill,
    // so use it as the primary date for installment rows.
    if (/分期/.test(description) && postDate && postDate !== date) {
      const dateParts = parseDateParts(date);
      const postParts = parseDateParts(postDate);
      const periodStartSerial = period?.start ? dateSerial(period.start) : 0;
      const periodEndSerial = period?.end ? dateSerial(period.end) : 0;
      const dateInPeriod = dateParts && periodStartSerial && periodEndSerial
        && dateSerial(dateParts) >= periodStartSerial && dateSerial(dateParts) <= periodEndSerial;
      const postInPeriod = postParts && periodStartSerial && periodEndSerial
        && dateSerial(postParts) >= periodStartSerial && dateSerial(postParts) <= periodEndSerial;
      if (!dateInPeriod && postInPeriod) {
        // The posting date is the meaningful date for this period. Use it as
        // the primary date and drop the historical transaction date (it is not
        // a posting date, so it must not be labelled "入账日").
        date = postDate;
        postDate = undefined;
      }
    }

    // Foreign-currency rows without an RMB settlement amount must not be
    // auto-converted; keep the row visible with amount 0 so the preview marks
    // it not-ready and the user decides.
    if ((rmbAmount === null || rmbAmount === 0) && !foreignCurrency) continue;
    if (rmbAmount === null || rmbAmount === 0) {
      if (foreignCurrency && foreignAmount !== null && foreignAmount !== 0) {
        const key = `${date}|${postDate ?? ""}|${rowCardNumberMasked}|${description}|foreign|${foreignAmount}`;
        if (seen.has(key)) continue;
        seen.add(key);
        items.push({
          rawText: `${date} ${description} ${foreignRaw}`.trim(),
          type: "expense",
          date,
          amount: 0,
          account: meta.accountName,
          remark: `${description}（原币 ${foreignCurrency} ${Math.abs(foreignAmount)}，缺人民币入账金额，请人工确认）`,
          postedDate: postDate,
          _meta: { ...baseMeta, cardNumberMasked: rowCardNumberMasked || baseMeta.cardNumberMasked },
        });
      }
      continue;
    }

    const absAmount = Math.abs(rmbAmount);
    const transferText = `${description} ${rmbRaw}`;
    const classified = classifyCreditCardSignedAmount({
      description,
      transferText,
      amount: rmbAmount,
      signedAmountInflowSign,
    });

    // CMB's section header is authoritative: "分期" rows are installment
    // payments (expense), not repayments — the word "还款" inside "分期还款"
    // must not flip them to transfer. "还款" rows are the only true transfers.
    let type: ParsedItem["type"] = classified.type;
    let isRepaymentTransfer = classified.isRepaymentTransfer;
    let isExpenseRefund = classified.isExpenseRefund;
    if (currentSection === "分期") {
      // 分期 section 里所有交易统一归为支出大类，分类"银行分期"。
      // 负数金额（财政贴息等贷项）也归为支出，但金额表现为负数（流入），
      // 通过 inflow 表达"负支出"，导入时按 expense 退款方向记为正数流入。
      type = "expense";
      isRepaymentTransfer = false;
      isExpenseRefund = rmbAmount < 0;
    } else if (currentSection === "还款") {
      type = "transfer";
      isRepaymentTransfer = true;
      isExpenseRefund = false;
    } else if (currentSection === "消费") {
      type = "expense";
      isRepaymentTransfer = false;
      isExpenseRefund = false;
    } else if (currentSection === "其他") {
      // 汇率补贴 etc. are credit adjustments; classify by sign.
      type = rmbAmount < 0 ? "income" : "expense";
      isRepaymentTransfer = false;
      isExpenseRefund = false;
    }

    const paymentFromAccount = type === "transfer" ? paymentTailAccountName(transferText) : "";
    const cardAccount = rowCardNumberMasked
      ? `${meta.institutionName || "招商银行"}信用卡(${rowCardNumberMasked})`
      : meta.accountName;
    const key = `${date}|${postDate ?? ""}|${rowCardNumberMasked}|${description}|${rmbAmount}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const remarkBase = description;
    const foreignNote = foreignCurrency && foreignAmount !== null && foreignAmount !== 0
      ? `（原币 ${foreignCurrency} ${Math.abs(foreignAmount)}）`
      : "";
    const remark = /分期/i.test(description) ? `${remarkBase}（分期交易）` : `${remarkBase}${foreignNote}`;
    const category = currentSection === "分期"
      ? SYSTEM_BANK_INSTALLMENT_EXPENSE_CATEGORY
      : aliasMatch(description).category || undefined;

    items.push({
      rawText: `${date} ${description} ${rmbRaw}${foreignRaw ? ` ${foreignRaw}` : ""}`.trim(),
      type,
      date,
      amount: absAmount,
      inflow: type === "income" || isExpenseRefund || isRepaymentTransfer ? absAmount : undefined,
      outflow: type === "expense" && !isExpenseRefund ? absAmount : undefined,
      account: cardAccount,
      fromAccount: type === "transfer" ? paymentFromAccount || undefined : undefined,
      toAccount: type === "transfer" ? cardAccount : undefined,
      counterparty: aliasMatch(description).counterparty || undefined,
      institution: aliasMatch(description).institution || undefined,
      category: category,
      remark: remark,
      postedDate: postDate,
      _meta: {
        ...baseMeta,
        cardNumberMasked: rowCardNumberMasked || baseMeta.cardNumberMasked,
        templateLocked: currentSection === "分期",
      },
    });
  }

  return items;
}

function inferCmbDelimitedSignedAmountInflowSign(
  rows: Array<{ rowText: string; cells: string[] }>,
  period: ReturnType<typeof extractCmbStatementPeriod>,
) {
  const samples: Array<{ amount: number | null; text: string }> = [];
  let headerIndexes: CmbTransactionHeaderIndexes | null = null;
  for (const { rowText, cells } of rows) {
    const detectedHeader = findCmbTransactionHeaderIndexes(cells);
    if (detectedHeader) {
      headerIndexes = detectedHeader;
      continue;
    }
    if (!headerIndexes) continue;
    if (CMB_TRANSACTION_BREAK_RE.test(rowText.replace(/\s+/g, ""))) break;
    const maxHeaderIndex = Math.max(headerIndexes.transactionDate, headerIndexes.postingDate, headerIndexes.description, headerIndexes.rmbAmount);
    if (cells.length <= maxHeaderIndex) continue;
    const date = normalizeCmbDate(cells[headerIndexes.transactionDate], period);
    const description = cleanupMerchantName(cells[headerIndexes.description] ?? "");
    const amount = parseMoney(cells[headerIndexes.rmbAmount] ?? "");
    if (!date || !description || amount === null || amount === 0) continue;
    if (isStatementSummaryText(description) || isNoiseLine(description)) continue;
    samples.push({ amount, text: `${description} ${rowText}` });
  }
  return inferSignedAmountInflowSign(samples);
}

type MinshengTransactionHeaderIndexes = {
  transactionDate: number;
  postingDate: number;
  description: number;
  transactionAmount: number;
  cardLast4: number;
};

type MinshengRow = { rowText: string; cells: string[] };

function findMinshengTransactionHeaderIndexes(cells: string[]): MinshengTransactionHeaderIndexes | null {
  const headers = cells.map(normalizeTableHeaderCell);
  const find = (pattern: RegExp) => headers.findIndex((header) => pattern.test(header));
  const indexes = {
    transactionDate: find(/交易日期|交易日/),
    postingDate: find(/记账日期|记账日|入账日期|入账日/),
    description: find(/交易摘要|交易说明|摘要|交易描述/),
    transactionAmount: find(/交易金额/),
    cardLast4: find(/卡号末四位|卡号后四位|末四位|后四位/),
  };
  if (indexes.transactionDate < 0 || indexes.postingDate < 0 || indexes.description < 0 || indexes.transactionAmount < 0 || indexes.cardLast4 < 0) return null;
  return indexes;
}

function extractMinshengLabeledMoney(text: string, labels: string[]) {
  const normalized = stripHtml(text);
  for (const label of labels) {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = normalized.match(new RegExp(`${escaped}\\s*[:：]?\\s*([+-]?[\\d,]+(?:\\.\\d+)?)`, "i"));
    const amount = parseLooseNumber(match?.[1]);
    if (amount !== undefined) return amount;
  }
  return undefined;
}

function extractMinshengCreditCardMeta(text: string): ParsedItemMeta & { accountName?: string } {
  const plain = stripHtml(text);
  const period = extractStatementPeriod(text);
  const billingDay = extractDateAfterLabels(plain, [...CREDIT_CARD_BILLING_DATE_LABELS]);
  const dueDate = extractDateAfterLabels(plain, [...CREDIT_CARD_DUE_DATE_LABELS]);
  const statementAmount = extractMinshengLabeledMoney(plain, [...CREDIT_CARD_STATEMENT_AMOUNT_TEMPLATE_LABELS]);
  const statementTotals = extractCreditCardStatementTotals(text);
  const minimumPayment = extractMinshengLabeledMoney(plain, [...CREDIT_CARD_MINIMUM_PAYMENT_LABELS]);
  const creditLimit = extractCreditLimit(plain);
  const cardNumberMasked = extractCreditCardLast4(plain, "民生银行");
  const ownerName = extractStatementOwnerName(plain);
  const accountCore = `民生银行信用卡${cardNumberMasked ? `(${cardNumberMasked})` : ""}`;
  const accountName = ownerName ? `${ownerName}的${accountCore}` : accountCore;

  return {
    institutionName: "民生银行",
    ownerName: ownerName || undefined,
    cardNumberMasked: cardNumberMasked || undefined,
    statementCurrency: "CNY",
    minimumPayment,
    creditLimit,
    billingDay: normalizeParsedCreditCardBillingDay({
      explicitDate: billingDay,
      periodEnd: period?.end,
    }),
    repaymentDay: dueDate?.day,
    statementAmount,
    statementOutflowTotal: statementTotals.outflowTotal,
    statementInflowTotal: statementTotals.inflowTotal,
    statementPeriodStart: period?.start?.ymd,
    statementPeriodEnd: period?.end?.ymd ?? billingDay?.ymd,
    statementDueDate: dueDate?.ymd,
    accountName,
  };
}

function isMinshengCreditCardStatement(text: string) {
  const compact = compactStatementText(text);
  return /(民生银行|民生信用卡|ChinaMinshengBank|CMBC)/i.test(compact) &&
    /(信用卡|贷记卡)/i.test(compact) &&
    /(本期账单日|本期最后还款日|本期应还金额)/i.test(compact) &&
    /(交易日|记账日|交易摘要|交易金额)/i.test(compact);
}

function cleanMinshengCells(cells: string[]) {
  return cells
    .map((cell) => cell.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function isMinshengHeaderOrSectionText(value: string) {
  const compact = normalizeTableHeaderCell(value).toLowerCase();
  return /^(交易日期|交易日|sold|记账日期|记账日|posted|交易摘要|交易说明|摘要|description|交易金额|amount|卡号末四位|卡号后四位|末四位|后四位|last4digits|其他|其它)$/.test(compact);
}

function normalizeMinshengDateCell(
  value: string | undefined,
  period: ReturnType<typeof extractStatementPeriod>,
  meta: ParsedItemMeta,
) {
  const raw = String(value ?? "").trim().replace(/\s+/g, "");
  const fullDate = normalizeDateTimeCell(raw);
  if (fullDate) return fullDate;

  const periodDate = normalizeStatementMonthDayCell(raw, period);
  if (periodDate) return periodDate;

  const match = raw.match(/^(\d{1,2})[\/.\-](\d{1,2})$/);
  if (!match) return undefined;

  const month = Number(match[1]);
  const day = Number(match[2]);
  const anchors = [
    period?.end,
    parseDateParts(meta.statementPeriodEnd),
    parseDateParts(meta.statementDueDate),
    parseDateParts(meta.statementPeriodStart),
  ].filter((item): item is StatementDateParts => Boolean(item));

  for (const anchor of anchors) {
    const ymd = ymdFromParts(anchor.year, month, day);
    if (ymd) return ymd;
  }

  return undefined;
}

function addMinshengParsedItem(
  items: ParsedItem[],
  seen: Set<string>,
  params: {
    meta: ParsedItemMeta & { accountName?: string };
    baseMeta: ParsedItemMeta;
    date: string;
    postDate?: string;
    description: string;
    amountRaw: string;
    amount: number;
    rowCardNumberMasked?: string;
  },
) {
  const { meta, baseMeta, date, postDate, description, amountRaw, amount, rowCardNumberMasked = "" } = params;
  const transferText = `${description} ${amountRaw}`;
  const classified = classifyCreditCardSignedAmount({
    description,
    transferText,
    amount,
    signedAmountInflowSign: null,
  });
  const cardAccount = rowCardNumberMasked
    ? `${meta.institutionName || "民生银行"}信用卡(${rowCardNumberMasked})`
    : meta.accountName;
  const key = `${date}|${postDate ?? ""}|${rowCardNumberMasked}|${description}|${amount}`;
  if (seen.has(key)) return;
  seen.add(key);

  items.push({
    rawText: `${date} ${description} ${amountRaw}`,
    type: classified.type,
    date,
    amount: Math.abs(amount),
    inflow: classified.isInflow ? Math.abs(amount) : undefined,
    outflow: !classified.isInflow ? Math.abs(amount) : undefined,
    account: cardAccount,
    fromAccount: classified.isRepaymentTransfer ? paymentTailAccountName(transferText) || undefined : undefined,
    toAccount: classified.isRepaymentTransfer ? cardAccount : undefined,
    counterparty: aliasMatch(description).counterparty || undefined,
    institution: aliasMatch(description).institution || undefined,
    category: aliasMatch(description).category || undefined,
    remark: postDate && postDate !== date ? `${description}（入账日 ${postDate}）` : description,
    postedDate: postDate,
    _meta: {
      ...baseMeta,
      cardNumberMasked: rowCardNumberMasked || baseMeta.cardNumberMasked,
    },
  });
}

function parseMinshengCreditCardStatement(text: string): ParsedItem[] {
  if (!isMinshengCreditCardStatement(text) || !/<tr[\s>]/i.test(text)) return [];

  const meta = extractMinshengCreditCardMeta(text);
  const period = extractStatementPeriod(text);
  const baseMeta: ParsedItemMeta = {
    institutionName: meta.institutionName,
    ownerName: meta.ownerName,
    cardNumberMasked: meta.cardNumberMasked,
    statementCurrency: meta.statementCurrency,
    minimumPayment: meta.minimumPayment,
    creditLimit: meta.creditLimit,
    billingDay: meta.billingDay,
    repaymentDay: meta.repaymentDay,
    statementAmount: meta.statementAmount,
    statementOutflowTotal: meta.statementOutflowTotal,
    statementInflowTotal: meta.statementInflowTotal,
    statementPeriodStart: meta.statementPeriodStart,
    statementPeriodEnd: meta.statementPeriodEnd,
    statementDueDate: meta.statementDueDate,
  };

  let inCurrentTransactions = false;
  let transactionRows: MinshengRow[] = [];

  for (const row of text.match(/<tr\b[\s\S]*?<\/tr>/gi) ?? []) {
    const rowText = stripHtml(row);
    const compactRowText = rowText.replace(/\s+/g, "");
    const cells = extractTableCells(row).map((cell) => cell.trim());

    if (/(上期|前期)账单交易明细/.test(compactRowText)) {
      inCurrentTransactions = false;
      transactionRows = [];
      continue;
    }
    if (/本期账单交易明细/.test(compactRowText)) {
      inCurrentTransactions = true;
      transactionRows = [];
      continue;
    }
    if (!inCurrentTransactions) continue;
    if (/(还款明细|积分明细|分期说明|分期计划|账单说明|温馨提示|风险提示|版权所有|客户服务热线)/i.test(compactRowText)) break;

    transactionRows.push({ rowText, cells });
  }

  const items: ParsedItem[] = [];
  const seen = new Set<string>();
  const headerRowIndex = transactionRows.findIndex((row) => Boolean(findMinshengTransactionHeaderIndexes(row.cells)));
  const headerIndexes = headerRowIndex >= 0
    ? findMinshengTransactionHeaderIndexes(transactionRows[headerRowIndex]?.cells ?? [])
    : null;

  if (headerIndexes) {
    for (const { cells } of transactionRows.slice(headerRowIndex + 1)) {
      const maxHeaderIndex = Math.max(...Object.values(headerIndexes));
      if (cells.length <= maxHeaderIndex) continue;

      const date = normalizeMinshengDateCell(cells[headerIndexes.transactionDate], period, baseMeta);
      const postDate = normalizeMinshengDateCell(cells[headerIndexes.postingDate], period, baseMeta) || date;
      const description = cleanupMerchantName(cells[headerIndexes.description] ?? "");
      const amountRaw = cells[headerIndexes.transactionAmount] ?? "";
      const amount = parseMoney(amountRaw);
      if (!date || !description || amount === null || amount === 0) continue;
      if (isStatementSummaryText(description) || isNoiseLine(description)) continue;

      addMinshengParsedItem(items, seen, {
        meta,
        baseMeta,
        date,
        postDate,
        description,
        amountRaw,
        amount,
        rowCardNumberMasked: cells[headerIndexes.cardLast4]?.match(/\d{4}/)?.[0] ?? "",
      });
    }
    return items;
  }

  for (let rowIndex = 0; rowIndex < transactionRows.length; rowIndex += 1) {
    const values = cleanMinshengCells(transactionRows[rowIndex]?.cells ?? []);
    const dates = values
      .map((value) => normalizeMinshengDateCell(value, period, baseMeta))
      .filter((value): value is string => Boolean(value));
    if (!dates[0]) continue;

    const date = dates[0];
    const postDate = dates[1] ?? date;
    let description = "";
    let amountRaw = "";
    let amount: number | null = null;
    let rowCardNumberMasked = "";

    for (let nextIndex = rowIndex + 1; nextIndex < Math.min(transactionRows.length, rowIndex + 9); nextIndex += 1) {
      const nextValues = cleanMinshengCells(transactionRows[nextIndex]?.cells ?? []);
      if (nextValues.some((value) => normalizeMinshengDateCell(value, period, baseMeta))) break;
      const meaningfulValues = nextValues.filter((value) => !isMinshengHeaderOrSectionText(value));
      if (meaningfulValues.length === 0) continue;

      if (!description) {
        const descriptionCandidate = meaningfulValues.find((value) =>
          parseMoney(value) === null &&
          !/^\d{4}$/.test(value) &&
          !normalizeMinshengDateCell(value, period, baseMeta)
        );
        if (descriptionCandidate) description = cleanupMerchantName(descriptionCandidate);
      }

      if (amount === null) {
        for (const value of meaningfulValues) {
          if (/^\d{4}$/.test(value) || normalizeMinshengDateCell(value, period, baseMeta)) continue;
          const parsedAmount = parseMoney(value);
          if (parsedAmount !== null && parsedAmount !== 0) {
            amount = parsedAmount;
            amountRaw = value;
            break;
          }
        }
      }

      if (!rowCardNumberMasked) {
        rowCardNumberMasked = meaningfulValues.find((value) => /^\d{4}$/.test(value)) ?? "";
      }

      if (description && amount !== null && rowCardNumberMasked) break;
    }

    if (!description || amount === null || amount === 0) continue;
    if (isStatementSummaryText(description) || isNoiseLine(description)) continue;

    addMinshengParsedItem(items, seen, {
      meta,
      baseMeta,
      date,
      postDate,
      description,
      amountRaw,
      amount,
      rowCardNumberMasked,
    });
  }

  return items;
}

type CreditCardStatementTemplate = {
  name: string;
  matches: (text: string) => boolean;
  parse: (text: string) => ParsedItem[];
};

const CREDIT_CARD_STATEMENT_TEMPLATES: CreditCardStatementTemplate[] = [
  {
    // 农行金穗：竖排表头的 HTML 邮件正文，通用 HTML 模板认不出来。
    name: "abc-abchina",
    matches: isAbchinaCreditCardStatement,
    parse: (text: string) => parseAbchinaCreditCardStatement(text, (value) => aliasMatch(value)),
  },
  {
    // 华夏信用卡：交易日/记账日/交易摘要/卡尾号后四位/交易金额，MM/DD 日期按账单月份推年份。
    name: "hxb-huaxia",
    matches: isHuaxiaCreditCardStatement,
    parse: (text: string) => parseHuaxiaCreditCardStatement(text, (value) => aliasMatch(value)),
  },
  {
    name: "minsheng",
    matches: isMinshengCreditCardStatement,
    parse: parseMinshengCreditCardStatement,
  },
  {
    name: "china-merchants-bank",
    matches: isChinaMerchantsBankCreditCardStatement,
    parse: parseChinaMerchantsBankCreditCardStatement,
  },
  {
    name: "icbc-history-detail",
    matches: isIcbcHistoryDetailStatement,
    parse: (text: string) => parseIcbcHistoryDetailStatement(text, (value) => aliasMatch(value)),
  },
  {
    name: "icbc",
    matches: isIcbcCreditCardStatement,
    parse: parseIcbcCreditCardStatement,
  },
  {
    name: "spdb-transaction-report",
    matches: isSpdbCreditCardTransactionReport,
    parse: parseSpdbCreditCardTransactionReport,
  },
  {
    name: "bank-of-communications",
    matches: isBankOfCommunicationsCreditCardStatement,
    parse: parseBankOfCommunicationsCreditCardStatement,
  },
];

function parseKnownBankCreditCardStatement(text: string): ParsedItem[] {
  for (const template of CREDIT_CARD_STATEMENT_TEMPLATES) {
    if (!template.matches(text)) continue;
    const items = template.parse(text);
    if (items.length > 0) return items;
  }
  return [];
}

function inferCreditCardHtmlSignedAmountInflowSign(text: string) {
  const samples: Array<{ amount: number | null; text: string }> = [];
  let inTransactionRows = false;

  for (const row of text.match(/<tr\b[\s\S]*?<\/tr>/gi) ?? []) {
    const rowText = stripHtml(row);
    if (CREDIT_CARD_HTML_ROW_DATE_HEADER_RE.test(rowText) && CREDIT_CARD_HTML_ROW_DESC_HEADER_RE.test(rowText)) {
      inTransactionRows = true;
      continue;
    }
    if (!inTransactionRows) continue;
    if (/(分期说明|账单说明|温馨提示|最新活动信息|版权所有)/i.test(rowText)) break;
    if (isStatementSummaryText(rowText)) continue;

    const cells = extractTableCells(row).filter(Boolean);
    if (cells.length < 3) continue;

    const dateIndexes = cells
      .map((cell, index) => ({ index, date: normalizeDateTimeCell(cell) }))
      .filter((item): item is { index: number; date: string } => Boolean(item.date));
    const amountCell = findAmountCell(cells);
    const usedIndexes = new Set<number>(dateIndexes.map((item) => item.index));
    if (amountCell) usedIndexes.add(amountCell.index);
    cells.forEach((cell, index) => {
      if (/^\d{4}$/.test(cell.trim())) usedIndexes.add(index);
    });
    const description = findDescriptionCell(cells, usedIndexes);
    if (!dateIndexes[0]?.date || !description || !amountCell || amountCell.amount === 0) continue;
    if (isStatementSummaryText(description)) continue;

    samples.push({ amount: amountCell.amount, text: `${description} ${amountCell.raw} ${rowText}` });
  }

  return inferSignedAmountInflowSign(samples);
}

/**
 * 行级检测：这一行是不是信用卡账单的交易表头。`parseCreditCardHtmlStatement` 与
 * `inferCreditCardHtmlSignedAmountInflowSign` 靠它进入交易区，这里抽成常量是为了让
 * `parseStructuredStatement` 的兜底闸门用同一判据（见下方 `hasCreditCardHtmlTransactionHeader`）。
 */
const CREDIT_CARD_HTML_ROW_DATE_HEADER_RE = /(交易日期|交易日|Trans Date)/i;
const CREDIT_CARD_HTML_ROW_DESC_HEADER_RE = /(交易摘要|交易说明|交易描述|摘要|Trans Description|金额|Amount)/i;

/**
 * HTML 里是否存在「信用卡交易表头」行。
 *
 * 为什么需要它：`parseStructuredStatement` 里有一道兜底闸门——
 * 「是 HTML 且认不出通用表头 → 直接 return []」。但通用表头
 * （`findGenericCreditCardHtmlHeaderIndexes`）走的是**整格精确匹配**，而很多银行把中英文
 * 塞进同一个单元格（平安：`交易日期<br>Trans Date` → `stripHtml` 后归一化是
 * "交易日期transdate"，永远不等于别名 "交易日期"）→ 通用表头认不出来 → 提前 `return []`
 * → **本来 `parseCreditCardHtmlStatement` 能完整解析的账单被整封丢掉**（平安实测：能解析
 * 出全部 5 笔，却因为这道闸门返回 0 条）。
 * 用行级判据补一次识别，只放宽、不收紧：原本能走到 `parseCreditCardHtmlStatement` 的账单
 * 行为完全不变（它们的通用表头本来就认得出来）。
 */
function hasCreditCardHtmlTransactionHeader(text: string) {
  if (!/<tr[\s>]/i.test(text)) return false;
  for (const row of text.match(/<tr\b[\s\S]*?<\/tr>/gi) ?? []) {
    const rowText = stripHtml(row);
    if (CREDIT_CARD_HTML_ROW_DATE_HEADER_RE.test(rowText) && CREDIT_CARD_HTML_ROW_DESC_HEADER_RE.test(rowText)) {
      return true;
    }
  }
  return false;
}

function parseCreditCardHtmlStatement(text: string): ParsedItem[] {
  if (!/<tr[\s>]/i.test(text) || !/(交易日期|交易日|记账日期|记账日|入账日期|Trans Date|Post Date|交易摘要|交易说明|交易描述|摘要|Trans Description|人民币金额|交易金额|入账金额|Amount)/i.test(text)) {
    return [];
  }

  const meta = extractCreditCardMeta(text);
  const account = meta.accountName;
  const itemMeta: ParsedItemMeta = {
    institutionName: meta.institutionName,
    ownerName: meta.ownerName,
    cardNumberMasked: meta.cardNumberMasked,
    statementCurrency: meta.statementCurrency,
    minimumPayment: meta.minimumPayment,
    creditLimit: meta.creditLimit,
    billingDay: meta.billingDay,
    repaymentDay: meta.repaymentDay,
    statementAmount: meta.statementAmount,
    statementOutflowTotal: meta.statementOutflowTotal,
    statementInflowTotal: meta.statementInflowTotal,
    statementPeriodStart: meta.statementPeriodStart,
    statementPeriodEnd: meta.statementPeriodEnd,
    statementDueDate: meta.statementDueDate,
  };
  const items: ParsedItem[] = [];
  const seen = new Set<string>();
  let inTransactionRows = false;
  let activeAccount = account;
  let activeItemMeta = itemMeta;
  let hasActiveAccountHeader = false;
  const signedAmountInflowSign = inferCreditCardHtmlSignedAmountInflowSign(text);

  for (const row of text.match(/<tr\b[\s\S]*?<\/tr>/gi) ?? []) {
    const rowText = stripHtml(row);
    if (CREDIT_CARD_HTML_ROW_DATE_HEADER_RE.test(rowText) && CREDIT_CARD_HTML_ROW_DESC_HEADER_RE.test(rowText)) {
      inTransactionRows = true;
      continue;
    }
    if (!inTransactionRows) continue;
    if (/(分期说明|账单说明|温馨提示|最新活动信息|版权所有)/i.test(rowText)) break;
    if (isStatementSummaryText(rowText)) continue;

    const accountHeader = extractStatementAccountHeader(rowText, meta.institutionName);
    if (accountHeader) {
      activeAccount = accountHeader.accountName;
      activeItemMeta = {
        ...itemMeta,
        institutionName: accountHeader.institutionName || itemMeta.institutionName,
        cardNumberMasked: accountHeader.cardNumberMasked,
      };
      hasActiveAccountHeader = true;
      continue;
    }

    const cells = extractTableCells(row).filter(Boolean);
    if (cells.length < 3) continue;

    const dateIndexes = cells
      .map((cell, index) => ({ index, date: normalizeDateTimeCell(cell) }))
      .filter((item): item is { index: number; date: string } => Boolean(item.date));
    const amountCell = findAmountCell(cells);
    const date = dateIndexes[0]?.date;
    const postDate = dateIndexes[1]?.date;
    const rowCardNumberMasked = !hasActiveAccountHeader && !isDebitOrRepaymentAccountContext(rowText)
      ? cells.find((cell) => /^\d{4}$/.test(cell.trim()))?.trim()
      : "";
    const usedIndexes = new Set<number>(dateIndexes.map((item) => item.index));
    if (amountCell) usedIndexes.add(amountCell.index);
    cells.forEach((cell, index) => {
      if (/^\d{4}$/.test(cell.trim())) usedIndexes.add(index);
    });
    const description = findDescriptionCell(cells, usedIndexes);
    if (!date || !description) continue;
    if (isStatementSummaryText(description)) continue;

    if (!amountCell || amountCell.amount === 0) continue;
    const amount = amountCell.amount;

    const absAmount = Math.abs(amount);
    const { counterparty, category, institution } = aliasMatch(description);
    const transferText = `${description} ${amountCell.raw}`;
    const { type, isInflow } = classifyCreditCardSignedAmount({
      description,
      transferText,
      amount,
      signedAmountInflowSign,
    });
    const paymentFromAccount = type === "transfer" ? paymentTailAccountName(transferText) : "";
    const cardAccount = hasActiveAccountHeader
      ? activeAccount
      : rowCardNumberMasked && meta.institutionName
        ? `${meta.institutionName}信用卡(${rowCardNumberMasked})`
        : account;
    const key = `${date}|${postDate ?? ""}|${cardAccount}|${description}|${amount}`;
    if (seen.has(key)) continue;
    seen.add(key);

    items.push({
      rawText: `${date} ${description} ${amountCell.raw}`,
      type,
      date,
      amount: absAmount,
      inflow: isInflow ? absAmount : undefined,
      outflow: isInflow ? undefined : absAmount,
      account: cardAccount,
      fromAccount: paymentFromAccount || undefined,
      toAccount: type === "transfer" ? cardAccount : undefined,
      counterparty: counterparty || undefined,
      institution: institution || undefined,
      category: category || undefined,
      remark: postDate && postDate !== date ? `${description}（入账日 ${postDate}）` : description,
      postedDate: postDate,
      _meta: Object.values(activeItemMeta).some((value) => value !== undefined) || rowCardNumberMasked ? {
        ...activeItemMeta,
        cardNumberMasked: rowCardNumberMasked || activeItemMeta.cardNumberMasked,
      } : undefined,
    });
  }

  return items;
}

type GenericCreditCardHtmlHeaderIndexes = {
  transactionDate: number;
  postedAt: number;
  description: number;
  amount: number;
  outflow: number;
  inflow: number;
  cardLast4: number;
  transactionType: number;
  counterAccount: number;
  remark: number;
  currency: number;
  originalAmount: number;
};

const CREDIT_CARD_HTML_TRANSACTION_BREAK_RE =
  /(账单说明|温馨提示|分期说明|分期计划|积分明细|还款明细|版权所有|客户服务热线)/i;

function findGenericCreditCardHtmlHeaderIndexes(cells: string[]): GenericCreditCardHtmlHeaderIndexes | null {
  const indexes = {
    transactionDate: findFirstStatementHeaderIndex(cells, CREDIT_CARD_HTML_TRANSACTION_FIELD_HEADERS.transactionDate),
    postedAt: findFirstStatementHeaderIndex(cells, CREDIT_CARD_HTML_TRANSACTION_FIELD_HEADERS.postedAt),
    description: findFirstStatementHeaderIndex(cells, CREDIT_CARD_HTML_TRANSACTION_FIELD_HEADERS.description),
    amount: findFirstStatementHeaderIndex(cells, CREDIT_CARD_HTML_TRANSACTION_FIELD_HEADERS.amount),
    outflow: findFirstStatementHeaderIndex(cells, CREDIT_CARD_HTML_TRANSACTION_FIELD_HEADERS.outflow),
    inflow: findFirstStatementHeaderIndex(cells, CREDIT_CARD_HTML_TRANSACTION_FIELD_HEADERS.inflow),
    cardLast4: findFirstStatementHeaderIndex(cells, CREDIT_CARD_HTML_TRANSACTION_FIELD_HEADERS.cardLast4),
    transactionType: findFirstStatementHeaderIndex(cells, CREDIT_CARD_HTML_TRANSACTION_FIELD_HEADERS.transactionType),
    counterAccount: findFirstStatementHeaderIndex(cells, CREDIT_CARD_HTML_TRANSACTION_FIELD_HEADERS.counterAccount),
    remark: findFirstStatementHeaderIndex(cells, CREDIT_CARD_HTML_TRANSACTION_FIELD_HEADERS.remark),
    currency: findFirstStatementHeaderIndex(cells, CREDIT_CARD_HTML_TRANSACTION_FIELD_HEADERS.currency),
    originalAmount: findFirstStatementHeaderIndex(cells, CREDIT_CARD_HTML_TRANSACTION_FIELD_HEADERS.originalAmount),
  };

  const hasDate = indexes.transactionDate >= 0;
  const hasAmount = indexes.amount >= 0 || indexes.outflow >= 0 || indexes.inflow >= 0;
  const hasDescription = indexes.description >= 0 || indexes.remark >= 0;
  return hasDate && hasAmount && hasDescription ? indexes : null;
}

function findGenericCreditCardHtmlHeader(text: string) {
  for (const row of text.match(/<tr\b[\s\S]*?<\/tr>/gi) ?? []) {
    const cells = extractTableCells(row).map((cell) => cell.trim());
    const headerIndexes = findGenericCreditCardHtmlHeaderIndexes(cells);
    if (headerIndexes) {
      return { rowText: stripHtml(row), cells, headerIndexes };
    }
  }
  return null;
}

function parseGenericCreditCardHtmlStatement(text: string): ParsedItem[] {
  const header = findGenericCreditCardHtmlHeader(text);
  if (!header) return [];

  const meta = extractCreditCardMeta(text);
  const period = extractStatementPeriod(text);
  // 机构名识别不出来时不能再拿「信用卡」当机构名去拼，否则账户会变成「信用卡信用卡」。
  const institutionName = meta.institutionName || "";
  const baseMeta: ParsedItemMeta = {
    institutionName,
    ownerName: meta.ownerName,
    cardNumberMasked: meta.cardNumberMasked,
    statementCurrency: meta.statementCurrency,
    minimumPayment: meta.minimumPayment,
    creditLimit: meta.creditLimit,
    billingDay: meta.billingDay,
    repaymentDay: meta.repaymentDay,
    statementAmount: meta.statementAmount,
    statementOutflowTotal: meta.statementOutflowTotal,
    statementInflowTotal: meta.statementInflowTotal,
    statementPeriodStart: meta.statementPeriodStart,
    statementPeriodEnd: meta.statementPeriodEnd,
    statementDueDate: meta.statementDueDate,
  };

  const items: ParsedItem[] = [];
  const seen = new Set<string>();
  let headerIndexes: GenericCreditCardHtmlHeaderIndexes | null = null;
  let sawTransactionHeader = false;
  const signedAmountInflowSign = inferCreditCardHtmlSignedAmountInflowSign(text);

  for (const row of text.match(/<tr\b[\s\S]*?<\/tr>/gi) ?? []) {
    const rowText = stripHtml(row);
    const cells = extractTableCells(row).map((cell) => cell.trim());

    const detectedHeader = findGenericCreditCardHtmlHeaderIndexes(cells);
    if (detectedHeader) {
      sawTransactionHeader = true;
      headerIndexes = detectedHeader;
      continue;
    }
    if (!sawTransactionHeader || !headerIndexes) continue;
    if (CREDIT_CARD_HTML_TRANSACTION_BREAK_RE.test(rowText.replace(/\s+/g, ""))) break;
    if (isStatementSummaryText(rowText)) continue;

    const maxHeaderIndex = Math.max(
      headerIndexes.transactionDate,
      headerIndexes.postedAt,
      headerIndexes.description,
      headerIndexes.amount,
      headerIndexes.outflow,
      headerIndexes.inflow,
    );
    if (cells.length <= maxHeaderIndex) continue;

    const date = normalizeStatementMonthDayCell(cells[headerIndexes.transactionDate], period);
    const postDate = headerIndexes.postedAt >= 0
      ? normalizeStatementMonthDayCell(cells[headerIndexes.postedAt], period) || date
      : date;
    const description = cleanupMerchantName(
      (headerIndexes.description >= 0 ? cells[headerIndexes.description] : cells[headerIndexes.remark]) ?? "",
    );
    if (!date || !description) continue;
    if (isStatementSummaryText(description) || isNoiseLine(description)) continue;

    let amountRaw = headerIndexes.amount >= 0 ? cells[headerIndexes.amount] ?? "" : "";
    let amount = parseMoney(amountRaw);
    if (amount === null || amount === 0) {
      const outflowRaw = headerIndexes.outflow >= 0 ? cells[headerIndexes.outflow] ?? "" : "";
      const inflowRaw = headerIndexes.inflow >= 0 ? cells[headerIndexes.inflow] ?? "" : "";
      const outflowAmount = parseMoney(outflowRaw);
      const inflowAmount = parseMoney(inflowRaw);
      if (outflowAmount !== null && outflowAmount !== 0) {
        amount = -Math.abs(outflowAmount);
        amountRaw = outflowRaw;
      } else if (inflowAmount !== null && inflowAmount !== 0) {
        amount = Math.abs(inflowAmount);
        amountRaw = inflowRaw;
      }
    }
    if (amount === null || amount === 0) continue;

    const rowCardNumberMasked = headerIndexes.cardLast4 >= 0
      ? extractSpdbCardLast4(cells[headerIndexes.cardLast4] ?? "")
      : "";
    const counterAccount = headerIndexes.counterAccount >= 0
      ? cleanupMerchantName(cells[headerIndexes.counterAccount] ?? "")
      : "";
    const currency = headerIndexes.currency >= 0
      ? extractStatementCurrency(cells[headerIndexes.currency] ?? "")
      : undefined;

    const absAmount = Math.abs(amount);
    const transferText = `${description} ${amountRaw}`;
    const { type, isRepaymentTransfer, isInflow } = classifyCreditCardSignedAmount({
      description,
      transferText,
      amount,
      signedAmountInflowSign,
    });
    const paymentFromAccount = type === "transfer"
      ? counterAccount || paymentTailAccountName(transferText)
      : "";
    const cardAccount = rowCardNumberMasked
      ? `${institutionName}信用卡(${rowCardNumberMasked})`
      : meta.accountName || `${institutionName}信用卡`;
    const key = `${date}|${postDate ?? ""}|${rowCardNumberMasked}|${description}|${amount}`;
    if (seen.has(key)) continue;
    seen.add(key);

    items.push({
      rawText: `${date} ${description} ${amountRaw}`.trim(),
      type,
      date,
      amount: absAmount,
      inflow: isInflow ? absAmount : undefined,
      outflow: !isInflow ? absAmount : undefined,
      account: cardAccount,
      fromAccount: isRepaymentTransfer ? paymentFromAccount || undefined : undefined,
      toAccount: isRepaymentTransfer ? cardAccount : undefined,
      counterparty: aliasMatch(description).counterparty || undefined,
      institution: aliasMatch(description).institution || undefined,
      category: aliasMatch(description).category || undefined,
      remark: postDate && postDate !== date ? `${description}（入账日 ${postDate}）` : description,
      postedDate: postDate,
      _meta: {
        ...baseMeta,
        cardNumberMasked: rowCardNumberMasked || baseMeta.cardNumberMasked,
        statementCurrency: currency ?? baseMeta.statementCurrency,
      },
    });
  }

  return items;
}

function parseStructuredStatement(text: string): ParsedItem[] {
  const bankTemplateItems = parseKnownBankCreditCardStatement(text);
  if (bankTemplateItems.length > 0) return bankTemplateItems;

  const genericHtmlItems = parseGenericCreditCardHtmlStatement(text);
  if (genericHtmlItems.length > 0) return genericHtmlItems;
  if (hasSpdbCreditCardTransactionHeader(text)) return [];

  if (
    /<[^>]+>/.test(text) &&
    !findGenericCreditCardHtmlHeader(text) &&
    !hasSpdbCreditCardTransactionHeader(text) &&
    !hasCreditCardHtmlTransactionHeader(text)
  ) {
    return [];
  }

  const htmlItems = parseCreditCardHtmlStatement(text);
  if (htmlItems.length > 0) return htmlItems;

  const plainTableItems = parsePlainStatementImportTable(text);
  if (plainTableItems.length > 0) return plainTableItems;

  const sourceText = /<[^>]+>/.test(text) ? htmlToLooseText(text) : text;
  const lines = sourceText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const items: ParsedItem[] = [];
  // 信用卡账单里带负号的金额是退款/还款（减少本期应还），不是消费；储蓄卡流水
  // 恰好相反（负号=支出），所以只在信用卡语境下反转方向。
  const isCreditCardContext = /信用卡|本期应还|最低应还|信用额度|credit\s*card/i.test(sourceText);
  // 没有专用模板的信用卡账单（平安/兴业等纯文本 PDF）也要带出账单摘要：
  // 本期应还金额用于导入时锁定该账期的账单金额，账单日/还款日/额度用于补账户档案。
  const creditCardMeta = isCreditCardContext ? extractCreditCardMeta(text) : null;
  const creditCardItemMeta: ParsedItemMeta | undefined = creditCardMeta
    ? {
        institutionName: creditCardMeta.institutionName,
        ownerName: creditCardMeta.ownerName,
        cardNumberMasked: creditCardMeta.cardNumberMasked,
        statementCurrency: creditCardMeta.statementCurrency,
        minimumPayment: creditCardMeta.minimumPayment,
        creditLimit: creditCardMeta.creditLimit,
        billingDay: creditCardMeta.billingDay,
        repaymentDay: creditCardMeta.repaymentDay,
        statementAmount: creditCardMeta.statementAmount,
        statementOutflowTotal: creditCardMeta.statementOutflowTotal,
        statementInflowTotal: creditCardMeta.statementInflowTotal,
        statementPeriodStart: creditCardMeta.statementPeriodStart,
        statementPeriodEnd: creditCardMeta.statementPeriodEnd,
        statementDueDate: creditCardMeta.statementDueDate,
      }
    : undefined;

  for (const line of lines) {
    if (isNoiseLine(line)) continue;

    const date = extractDate(line);
    const amount = extractAmount(line);
    if (!date) continue;
    if (amount === 0) continue;

    const { counterparty, category, institution } = aliasMatch(line);
    // 含券文案只排除还款/转账关键词误判；方向按退款词或金额负号判断（优惠券负数是费用返还）。
    const isVoucher = isCreditCardVoucherLikeText(line);
    const isRepaymentTransfer = isCreditCardRepaymentLike(line);
    const isExpenseRefund = isExpenseRefundLike(line) || (isCreditCardContext && hasNegativeMoneySign(line));
    const isIncome = !isExpenseRefund && /收入|工资|报销|退款|返现|返利|到账|奖金|红包/i.test(line);
    const isTransfer = !isVoucher && (isRepaymentTransfer || isLikelyTransfer(line));
    const paymentFromAccount = isTransfer ? paymentTailAccountName(line) : "";
    const transferAccounts = isTransfer ? extractDelimitedTransferAccounts(line) : null;

    const type = isTransfer ? "transfer" : isIncome ? "income" : "expense";
    const transferDirection = transferAccounts?.transferDirection;

    items.push({
      rawText: line,
      type,
      date,
      amount: amount || 0,
      inflow: transferDirection === "in" || type === "income" || isExpenseRefund || isRepaymentTransfer ? amount || 0 : undefined,
      outflow: transferDirection === "out" || (type === "expense" && !isExpenseRefund) ? amount || 0 : undefined,
      account: transferAccounts?.account,
      counterparty: counterparty || undefined,
      institution: institution || undefined,
      category: category || undefined,
      fromAccount: transferAccounts?.fromAccount || paymentFromAccount || undefined,
      toAccount: transferAccounts?.toAccount || undefined,
      transferDirection,
      remark: line,
      _meta: creditCardItemMeta,
    });
  }

  return items;
}

function parseNaturalLanguage(text: string): ParsedItem[] {
  const dateM = text.match(/(\d{4})[-\/.年](\d{1,2})[-\/.月](\d{1,2})/);
  const amountM = text.match(/-?[\d,]+\.?\d*/);
  const amount = amountM ? Math.abs(parseFloat(amountM[0].replace(/,/g,""))) : 0;

  const isExpenseRefund = isExpenseRefundLike(text);
  const isIncome = !isExpenseRefund && /收到|收入|工资|入账|退款|返现|到账|红包|奖金|报销/i.test(text);
  const isTransfer = isLikelyTransfer(text);
  const paymentFromAccount = isTransfer ? paymentTailAccountName(text) : "";

  const { counterparty, category, institution } = aliasMatch(text);

  return [{
    rawText: text,
    type: isTransfer ? "transfer" : isIncome ? "income" : "expense",
    date: dateM ? `${dateM[1]}-${dateM[2].padStart(2,"0")}-${dateM[3].padStart(2,"0")}` : undefined,
    amount,
    inflow: isIncome || isExpenseRefund ? amount : undefined,
    outflow: !isIncome && !isExpenseRefund && !isTransfer ? amount : undefined,
    counterparty: counterparty || undefined,
    institution: institution || undefined,
    category: category || undefined,
    fromAccount: paymentFromAccount || undefined,
    remark: text,
  }];
}

function normalizeExplicitStatementFlowDirections(items: ParsedItem[]) {
  return items.map((item) => {
    const source = [item.rawText, item.remark].map((value) => String(value ?? "")).join(" ");
    const amount = Math.abs(Number(item.amount ?? item.inflow ?? item.outflow ?? 0)) || 0;
    if (!amount || item.type === "investment") return item;

    const hasExplicitOutflow = /[（(]\s*(?:支出|转出)\s*[）)]/.test(source) || /(?:^|\s)(?:消费|取现)(?:\s|$)/.test(source);
    const hasExplicitInflow = /[（(]\s*(?:存入|收入|转入)\s*[）)]/.test(source);
    // 分期行是支出 + 「银行分期」，不是还款转账；旧导出表把部分分期行标成收入/流入。
    if (isCreditCardInstallmentLikeText(source)) {
      const installmentCredit = isCreditCardInstallmentCreditText(source);
      return {
        ...item,
        type: "expense" as const,
        amount,
        inflow: installmentCredit ? amount : undefined,
        outflow: installmentCredit ? undefined : amount,
        category: SYSTEM_BANK_INSTALLMENT_EXPENSE_CATEGORY,
        transferDirection: undefined,
        _meta: { ...item._meta, templateLocked: true },
      };
    }

    const isRepaymentTransfer = isCreditCardRepaymentLike(source);
    const isRefund = isExpenseRefundLike(source) || /(?:^|\s)(?:退款|退货|撤销|冲正)(?:\s|$)/.test(source);

    if (item.type === "transfer" || isRepaymentTransfer) {
      if (item.transferDirection === "in" || item.transferDirection === "out") {
        return {
          ...item,
          type: "transfer" as const,
          amount,
          inflow: item.transferDirection === "in" ? amount : undefined,
          outflow: item.transferDirection === "out" ? amount : undefined,
        };
      }
      return {
        ...item,
        type: "transfer" as const,
        amount,
        inflow: hasExplicitOutflow ? undefined : amount,
        outflow: hasExplicitOutflow ? amount : undefined,
      };
    }
    if (isRefund) {
      return { ...item, type: "expense" as const, amount, inflow: amount, outflow: undefined };
    }
    if (hasExplicitOutflow) {
      return { ...item, type: "expense" as const, amount, inflow: undefined, outflow: amount };
    }
    if (hasExplicitInflow) {
      return { ...item, type: "income" as const, amount, inflow: amount, outflow: undefined };
    }
    return item;
  });
}

export async function POST(req: Request) {
  try {
    const { householdId } = await getHouseholdScope();
    const body = await req.json().catch(() => null);
    const text = ((body?.text ?? "") as string).trim();
    // 邮箱链路：邮件正文 HTML 也送进来，供「非信用卡」表格账单（如中石化加油卡）识别。
    const mailHtml = typeof body?.html === "string" ? body.html : "";
    if (!text && !mailHtml) {
      return NextResponse.json({ ok: false, code: "MISSING_TEXT", error: "缺少 text" }, { status: 400 });
    }

    // 邮箱 HTML 表格账单优先：命中专用识别器（sinopec 等）即用，否则退回信用卡/文本解析。
    const htmlTableItems = mailHtml ? parseEmailHtmlTables(mailHtml) : [];
    if (htmlTableItems.length > 0) {
      const normalizedHtmlItems = normalizeExplicitStatementFlowDirections(htmlTableItems);
      return NextResponse.json({
        ok: true,
        items: normalizedHtmlItems,
        meta: {
          charCount: text.length || mailHtml.length,
          parseMethod: "email_html_table",
          itemCount: normalizedHtmlItems.length,
          hasDates: normalizedHtmlItems.filter((i) => i.date).length,
          hasAmounts: normalizedHtmlItems.filter((i) => i.amount > 0).length,
          hasCounterparties: normalizedHtmlItems.filter((i) => i.counterparty).length,
        },
      });
    }

    if (!text) {
      return NextResponse.json({ ok: false, code: "MISSING_TEXT", error: "缺少 text" }, { status: 400 });
    }

    const charCount = text.length;
    const isShortText = charCount <= 50;
    const isLongText = charCount > 100;

    let items: ParsedItem[] = [];
    let parseMethod = "";

    if (isLongText) {
      items = parseStructuredStatement(text);
      parseMethod = "structured";
    } else if (isShortText) {
      items = parseNaturalLanguage(text);
      parseMethod = "natural";
    } else {
      items = parseStructuredStatement(text);
      parseMethod = "auto";
    }

    if (items.length === 0) {
      items = [{ rawText: text, type: "expense", amount: 0 }];
      parseMethod = "unparsed";
    } else {
      // Rows whose type/category are locked by the statement template (e.g.
      // the CMB "分期" section) are authoritative and must not be re-classified
      // by the generic learning library. Run downstream normalization only on
      // the remaining rows, then merge the locked rows back unchanged.
      const lockedItems = items.filter((item) => item._meta?.templateLocked);
      const freeItems = items.filter((item) => !item._meta?.templateLocked);
      let normalizedFree = normalizeExplicitStatementFlowDirections(freeItems);
      normalizedFree = alignStatementIncomeRefunds(normalizedFree.map(enrichKnownStatementMerchantForImport));
      const categories = await prisma.category.findMany({
        where: {
          OR: [{ householdId }, { householdId: null }],
        },
        select: { id: true, name: true, type: true },
      });
      // Category/institution recognition is driven by the learning library
      // (statement_recognition_rules), not by scanning historical tx records.
      // Scanning 5000 tx records on every parse is slow and unnecessary.
      const recognitionSamples = await loadStatementRecognitionRuleSamples(prisma, householdId);
      normalizedFree = alignStatementRecognitionToLedger(normalizedFree, categories, recognitionSamples);
      items = [...normalizedFree, ...lockedItems];
    }

    return NextResponse.json({
      ok: true,
      items,
      meta: {
        charCount,
        parseMethod,
        itemCount: items.length,
        hasDates: items.filter(i => i.date).length,
        hasAmounts: items.filter(i => i.amount > 0).length,
        hasCounterparties: items.filter(i => i.counterparty).length,
      },
    });
  } catch (e) {
    console.error("[parse] error:", e);
    return NextResponse.json({ ok: false, code: "PARSE_FAILED", error: String(e) }, { status: 500 });
  }
}
