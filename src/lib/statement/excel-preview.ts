import { accountLabelHasTail } from "@/lib/account-display";
import { parseFlexibleDateToYmd } from "@/lib/date-utils";
import {
  stripTemplateRows,
  TEMPLATE_GUIDE_TITLE_HINTS,
  type TemplateGuideTitle,
} from "@/lib/import-template-sample";
import {
  inferBalanceBasedInflowSign,
  inferSignedAmountInflowSign,
  isCreditCardInstallmentCreditText,
  isCreditCardInstallmentLikeText,
  isCreditCardConsumptionLikeText,
  isCreditCardRepaymentKeywordText,
  isCreditCardRepaymentLikeText,
  isCreditCardVoucherLikeText,
  isExpenseRefundLikeText,
  signedAmountDirection,
} from "@/lib/statement/amount-direction";
import {
  creditCardSummaryMeta,
  extractCreditCardStatementSummary,
} from "@/lib/statement/credit-card-summary";
import {
  STATEMENT_IMPORT_FIELD_HEADERS,
  SPDB_CREDIT_CARD_TRANSACTION_REPORT_PROFILE,
  createStatementHeaderReader,
  matchStatementHeaderProfile,
  normalizeSpdbCurrencyCode,
  parseSpdbOriginalAmount,
  type StatementImportField,
} from "@/lib/statement/header-catalog";
import type { CaizhiBalanceAdjustRow } from "@/lib/statement/caizhi-template";
import { EML_HTML_SHEET_NAME } from "@/lib/statement/eml-sheet-reader";
import { readStatementSheetRows } from "@/lib/statement/statement-sheet-reader";
import { normalizeStatementHeader as normalizeHeader } from "@/lib/statement/header-utils";
import { wechatMetaFromRow, wechatMetaHeaderIndexes } from "@/lib/statement/wechat-transfer-guard";
// 识别器清单/兜底/截表头/多 sheet 合并统一在 recognizer-pipeline（勿在此手抄）。
import {
  parseStatementSheetsStandard,
  type StatementFieldHeaders,
} from "@/lib/statement/recognizer-pipeline";
import {
  alignStatementIncomeRefunds,
  enrichKnownStatementMerchantForImport,
} from "@/lib/statement/import-normalization";
import {
  normalizeImportAccountMatchKey,
  parseSettlementAccountName,
  parseSettlementCounterpartyFromText,
  stripSettlementRemarkActionPrefix,
} from "@/lib/account-import-match";

type StatementExcelPreviewItem = {
  rawText: string;
  type: "expense" | "income" | "transfer" | "investment";
  date?: string;
  amount: number;
  inflow?: number;
  outflow?: number;
  account?: string;
  fromAccount?: string;
  toAccount?: string;
  transferDirection?: "in" | "out";
  category?: string;
  categoryUserEdited?: boolean;
  remark?: string;
  tags?: string;
  counterparty?: string;
  /** 该行来自微信账单（归一化行带「原交易类型」列）。 */
  wechatStatement?: boolean;
  /** 微信账单原文「交易类型」（转账 / 商户消费 / 红包…）：只在把「收支大类」改成转账时判定。 */
  statementTransactionType?: string;
  /** 微信账单原文「交易对方」：改成转账时按「<交易对方>的往来款」填对向账户。 */
  statementCounterparty?: string;
  /**
   * 原文「对向账户 / 对方账户」列的原始值。
   * 非转账行不参与导入（否则会被当成商户或账户），但用户把「收支大类」改成转账时
   * 要能据此回填对向账户，否则状态只会显示「缺对向账户」。
   */
  rawCounterAccount?: string;
  institution?: string;
  institutionUserEdited?: boolean;
  postedDate?: string;
  currency?: string;
  originalCurrency?: string;
  originalAmount?: number;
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
    statementOutflowTotal?: number;
    statementInflowTotal?: number;
    statementPeriodStart?: string;
    statementPeriodEnd?: string;
    statementDueDate?: string;
    templateLocked?: boolean;
  };
};

/** 银行分期统一三级分类（与 default-categories 的 SYSTEM_BANK_INSTALLMENT_EXPENSE_CATEGORY 一致；本文件在客户端用，不能引 prisma）。 */
const BANK_INSTALLMENT_CATEGORY = "银行分期";

/**
 * 「余额」列别名，只用于按余额差额反推收支方向（招行流水：「联机余额」）。
 * 刻意不加入 STATEMENT_IMPORT_FIELD_HEADERS：它不是导入字段，避免预览/字段映射 UI 多出一列。
 */
const STATEMENT_BALANCE_HEADER_ALIASES = [
  "余额",
  "联机余额",
  "账户余额",
  "帐户余额",
  "本次余额",
  "当前余额",
  "交易后余额",
  "交易后账户余额",
  "balance",
  "runningbalance",
  "残高",
] as const;

/**
 * 银行流水「摘要」里的本行内部资金划转 / 投资申赎判定。
 *
 * 只在既没有「收支大类」列、也没有流入/流出列时启用：支付宝、微信、京东、财智等模板
 * 归一化后自带类型列，模板给的类型优先，不会被摘要关键词改写。
 * 招行借记卡流水就是典型场景——摘要「朝朝宝转入/转出」「转账汇款」其实是转账，
 * 「基金申购/赎回」其实是投资，若按金额正负当成支出/收入，语义就丢了。
 */
/**
 * 「转账汇款 / 行内转账 / 跨行转账 / 网银转账 / 手机银行转账」只是同一个词的不同包装，
 * 摘要里出现「转账」即转账，不列举变体。唯一需要收窄的场景见 WHOLE_ROW_TRANSFER_RE。
 */
const BANK_TRANSFER_RE = /转账|转帐/;
/** 同理：「基金申购 / 基金赎回 / 基金定投 / 基金认购」已被 申购/赎回/定投/认购 覆盖。 */
const BANK_INVESTMENT_RE = /申购|赎回|认购|定投/;
/**
 * 没有摘要列时 remark 会退回整行文本，整行里含着「微信转账」「支付宝转账」这类对手方名称，
 * 裸「转账」会把「快捷支付」误判成转账；这种兜底场景只认以「转账」开头的写法。
 */
const WHOLE_ROW_TRANSFER_RE = /^(?:转账|转帐)/;
const BANK_FEE_REMARK_RE = /手续费|服务费|工本费|年费|短信费|账户管理费|挂失费/;
/**
 * 「收支大类/类型」列明确写出资金性质的写法。这类显式分类是最高优先级语义：
 * 类型写明「支出/收入」的行，不能因为备注里的支付渠道描述（招行把渠道挂在
 * 备注尾部，如「银联无卡自助消费银联转账（云闪付）」）命中信用卡还款关键词
 * 就被翻转成转账。typeText 在使用点已 toLowerCase，英文大小写不敏感。
 */
const EXPLICIT_DIRECTION_TYPE_RE = /^(支出|支出金额|expense|outflow|installment|收入|收入金额|income|inflow|refund|credit|収入|給与|投资|investment|投資)/;

/**
 * 「X转入 / X转出」是各家银行对本行内部划转最通用的写法（朝朝宝、朝朝盈、理财、通知存款、
 * 信用卡溢缴款…），所以按后缀模式识别，不枚举产品名——产品会下架、会改名，枚举必然漏。
 */
const SELF_TRANSFER_SUFFIX_RE = /^(.{2,12}?)\s*(转入|转出)$/;
/** 这些前缀是收入语义（工资/汇入/结息…）或纯现金动作，虽然也以「转入/转出」结尾，但不是内部划转。 */
const SELF_TRANSFER_NON_TRANSFER_PREFIX_RE = /^(工资|代发|代付|结息|利息|分红|收益|退款|退货|赔付|红包|补贴|报销|奖金|快捷支付|消费|付款|收款|充值|提现|缴费|还款|汇入|汇出|现金|存款|取款|存入|支取)/;
/** 「行内转账转入」这类系统摘要不携带产品名，不能当对向账户。 */
const SELF_TRANSFER_SYSTEM_PREFIX_RE = /^(行内|跨行|网银|手机银行|银行|转账|转帐|他行|本行|ATM|自动)/;

type BankRemarkFlowType = "transfer" | "investment" | null;

type SelfTransferRemark = {
  /** 摘要前缀，通常就是被划转的产品名 / 账户名。 */
  name: string;
  inflow: boolean;
};

function parseSelfTransferRemark(remark: string): SelfTransferRemark | null {
  const text = String(remark ?? "").trim();
  const match = text.match(SELF_TRANSFER_SUFFIX_RE);
  const name = (match?.[1] ?? "").trim();
  if (!name || SELF_TRANSFER_NON_TRANSFER_PREFIX_RE.test(name)) return null;
  return { name, inflow: match?.[2] === "转入" };
}

function inferBankRemarkFlowType(
  remark: string,
  options: { fromWholeRow?: boolean } = {},
): BankRemarkFlowType {
  const text = String(remark ?? "").trim();
  if (!text) return null;
  // 「转账手续费」「基金申购手续费」是费用支出，不是资金划转/申赎本身。
  if (BANK_FEE_REMARK_RE.test(text)) return null;
  if (parseSelfTransferRemark(text)) return "transfer";
  if ((options.fromWholeRow ? WHOLE_ROW_TRANSFER_RE : BANK_TRANSFER_RE).test(text)) return "transfer";
  if (BANK_INVESTMENT_RE.test(text)) return "investment";
  return null;
}

/** 摘要前缀就是本行内部划转的对向产品名（对向账户由用户在预览里确认/批量替换）。 */
function inferSelfTransferCounterAccount(remark: string) {
  const selfTransfer = parseSelfTransferRemark(remark);
  if (!selfTransfer || SELF_TRANSFER_SYSTEM_PREFIX_RE.test(selfTransfer.name)) return "";
  return selfTransfer.name;
}

/** 「转账-张三」「汇款 李四」：有些行把对方名直接写在摘要里，可当对向账户的默认值。 */
const TRANSFER_COUNTERPARTY_IN_REMARK_RE = /^(?:转账|转帐|汇款)[-—－·:：\s]+([^\s\-—－·:：]{2,16})$/;
const TRANSFER_NON_NAME_RE = /手续费|服务费|退款|撤销|失败|利息/;

function inferTransferCounterpartyFromRemark(remark: string) {
  const name = String(remark ?? "").trim().match(TRANSFER_COUNTERPARTY_IN_REMARK_RE)?.[1]?.trim() ?? "";
  if (!name || TRANSFER_NON_NAME_RE.test(name)) return "";
  return name;
}

/**
 * 银行流水的「对手信息」常是「名称 + 换行 + 账号」或「名称 卡号」。
 * 只保留名称首行并去掉末尾账号，避免卡号混进机构/对手方字段参与匹配。
 */
function cleanStatementCounterparty(value: string) {
  const firstLine = String(value ?? "").split(/\r?\n/).map((part) => part.trim()).find(Boolean) ?? "";
  return firstLine.replace(/[\s\u3000]*\d{6,}[\d\s]*$/, "").trim();
}


function normalizeDate(value: string) {
  const raw = value.trim().replace(/\s+/g, " ");
  if (!raw) return "";
  const compact = raw.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (compact) return `${compact[1]}-${compact[2]}-${compact[3]}`;
  const timeMatch = raw.match(/\s+(\d{1,2}:\d{2}(?::\d{2})?)$/);
  const match = raw
    .replace(/[\u5e74\u6708]/g, "-")
    .replace(/[\u65e5\u53f7]/g, "")
    .match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?/);
  if (match) {
    const datePart = `${match[1]}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}`;
    return timeMatch ? `${datePart} ${timeMatch[1]}` : datePart;
  }
  // Lenient fallback (e.g. "26-02-2026" day-first); re-append time if present.
  const fallback = parseFlexibleDateToYmd(raw);
  return fallback ? (timeMatch ? `${fallback} ${timeMatch[1]}` : fallback) : raw.slice(0, 10);
}

function parseAmount(value: string) {
  const normalized = value.replace(/[,，￥¥\s]/g, "");
  const amount = Number(normalized);
  return Number.isFinite(amount) ? amount : null;
}

function parsePositiveAmountCell(row: string[], index: number) {
  if (index < 0) return 0;
  const raw = String(row[index] ?? "").trim();
  if (!raw) return 0;
  const parsed = parseAmount(raw);
  return parsed === null ? 0 : Math.abs(parsed);
}

function rowText(row: string[]) {
  return row.filter(Boolean).join(" ");
}

function looksLikeStatementAccountCell(value: string) {
  const text = value.trim();
  if (!text) return false;
  if (/^(?:借|贷|收入|支出|转账|转帐|人民币|CNY|RMB|美元|USD|港币|HKD)$/i.test(text)) return false;
  if (parseAmount(text) !== null) return false;
  if (/^\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}/.test(text)) return false;
  return /\d{4,}/.test(text.replace(/[\s,]/g, "")) || /[·•*]/.test(text);
}

/**
 * PDF 转表常把表头丢掉（列名变成 `^`/空、`账户` 列整列为空），但账号列本身还有值。
 * 只在映射到的「账户」列整列为空时启用：从未被其它字段占用的列里挑出
 * 「大多数非空值都像账号」且覆盖行数最多的那一列（同分时取取值更少的，账号列会重复）。
 */
function detectUnmappedAccountColumn(dataRows: string[][], mappedIndexes: Set<number>) {
  const columnCount = dataRows.reduce((max, row) => Math.max(max, row.length), 0);
  let bestIndex = -1;
  let bestScore = 0;
  let bestDistinct = Number.POSITIVE_INFINITY;
  for (let column = 0; column < columnCount; column += 1) {
    if (mappedIndexes.has(column)) continue;
    let nonEmpty = 0;
    let accountLike = 0;
    const distinct = new Set<string>();
    for (const row of dataRows) {
      const value = String(row[column] ?? "").trim();
      if (!value) continue;
      nonEmpty += 1;
      distinct.add(value);
      if (looksLikeStatementAccountCell(value)) accountLike += 1;
    }
    if (nonEmpty < Math.max(1, Math.ceil(dataRows.length * 0.5))) continue;
    if (accountLike < nonEmpty * 0.8) continue;
    if (accountLike > bestScore || (accountLike === bestScore && distinct.size < bestDistinct)) {
      bestIndex = column;
      bestScore = accountLike;
      bestDistinct = distinct.size;
    }
  }
  return bestIndex;
}

export function hasImportableStatementRows(items: StatementExcelPreviewItem[]) {
  return items.some((item) => item.date && Number(item.amount) > 0);
}

function cardAccountHint(institutionName: string | undefined, defaultAccountName: string, last4: string) {
  const cardTail = last4.trim();
  if (!cardTail) return defaultAccountName;
  const bankName = String(institutionName ?? "").trim();
  if (bankName) return `${bankName}信用卡(${cardTail})`;
  const defaultName = defaultAccountName.trim();
  if (!defaultName) return `信用卡(${cardTail})`;
  if (accountLabelHasTail(defaultName, cardTail)) return defaultName;
  return `${defaultName}(${cardTail})`;
}

function isKnownCreditCardStatementRows(rows: string[][]) {
  for (const [index, row] of rows.entries()) {
    const indexes = matchStatementHeaderProfile(row, SPDB_CREDIT_CARD_TRANSACTION_REPORT_PROFILE);
    if (!indexes) continue;
    let validRows = 0;
    for (const sampleRow of rows.slice(index + 1, index + 21)) {
      const date = normalizeDate(sampleRow[indexes.transactionDate] ?? "");
      const amount = parseAmount(sampleRow[indexes.amount] ?? "");
      const description = String(sampleRow[indexes.description] ?? "").trim();
      const cardLast4 = String(sampleRow[indexes.cardLast4] ?? "").trim();
      if (date && amount !== null && amount !== 0 && description && /^\d{4}$/.test(cardLast4)) validRows += 1;
      if (validRows >= SPDB_CREDIT_CARD_TRANSACTION_REPORT_PROFILE.minValidSampleRows) return true;
    }
  }
  return false;
}

export function normalizeStatementExcelParsedItems(items: StatementExcelPreviewItem[]) {
  return alignStatementIncomeRefunds(items.map(enrichKnownStatementMerchantForImport));
}

export function parseStatementTemplateRows(
  rows: string[][],
  defaultAccountName: string,
  fieldHeaders: StatementFieldHeaders = STATEMENT_IMPORT_FIELD_HEADERS,
  /** 模板说明区标题行文案（可传多语言候选）；默认已含三种语言的标题前缀 */
  guideTitle: TemplateGuideTitle = TEMPLATE_GUIDE_TITLE_HINTS,
): StatementExcelPreviewItem[] {
  const [headers = [], ...rawDataRows] = rows;
  // 模板自带的样板行和底部字段说明区都不是真实账单数据。
  const dataRows = stripTemplateRows(rawDataRows, headers, guideTitle);
  const spdbIndexes = matchStatementHeaderProfile(headers, SPDB_CREDIT_CARD_TRANSACTION_REPORT_PROFILE);
  const knownInstitutionName = spdbIndexes ? SPDB_CREDIT_CARD_TRANSACTION_REPORT_PROFILE.institutionName : undefined;
  // 账单摘要与 PDF/文本通道共用同一份词表（credit-card-summary.ts）：Excel 里若带
  // 「本期应还金额」等摘要字段，用于预览展示与账户档案补齐；BillOverride 金额锁定只认
  // 完整的邮件账单导入（/statement/import 的 mailSource），Excel 导入不锁定账单金额。
  const statementSummaryMeta = creditCardSummaryMeta(
    extractCreditCardStatementSummary(rows.map((row) => row.join(" ")).join("\n")),
  );
  const hasStatementSummary = Object.keys(statementSummaryMeta).length > 0;
  const reader = createStatementHeaderReader(headers, fieldHeaders);
  const dateIndex = spdbIndexes?.transactionDate ?? reader.findFieldIndex("transactionDate");
  const typeIndex = reader.findIndex([...fieldHeaders.explicitType, ...fieldHeaders.majorType]);
  const sourceAccountColumnIndex = reader.findFieldIndex("sourceAccount");
  const legacyCardIndex = spdbIndexes?.cardLast4 ?? reader.findFieldIndex("creditAccount");
  const counterIndex = reader.findIndex([...fieldHeaders.transferCounterAccount, ...fieldHeaders.repaymentAccount]);
  const outflowIndex = reader.findFieldIndex("outflow");
  const inflowIndex = reader.findFieldIndex("inflow");
  const amountIndex = spdbIndexes?.amount ?? reader.findFieldIndex("amount");
  const categoryIndex = reader.findFieldIndex("category");
  const merchantIndex = reader.findFieldIndex("institution");
  const tagsIndex = reader.findFieldIndex("tags");
  const remarkIndex = spdbIndexes?.description ?? reader.findFieldIndex("remark");
  const postedIndex = spdbIndexes?.postingDate ?? reader.findFieldIndex("postedAt");
  const currencyIndex = spdbIndexes?.currency ?? -1;
  const originalAmountIndex = spdbIndexes?.originalAmount ?? -1;
  const balanceIndex = reader.findIndex(STATEMENT_BALANCE_HEADER_ALIASES);
  const mappedFieldIndexes = new Set<number>();
  for (const field of Object.keys(fieldHeaders) as StatementImportField[]) {
    const index = reader.findFieldIndex(field);
    if (index >= 0) mappedFieldIndexes.add(index);
  }
  if (balanceIndex >= 0) mappedFieldIndexes.add(balanceIndex);
  const sourceAccountColumnHasValues = sourceAccountColumnIndex >= 0
    && dataRows.some((row) => String(row[sourceAccountColumnIndex] ?? "").trim());
  const plainAccountIndex = sourceAccountColumnIndex >= 0 && sourceAccountColumnHasValues
    ? sourceAccountColumnIndex
    : sourceAccountColumnIndex >= 0
      ? detectUnmappedAccountColumn(dataRows, mappedFieldIndexes)
      : -1;
  const accountIndex = plainAccountIndex >= 0 ? plainAccountIndex : legacyCardIndex;
  const legacyCardAccountMode = plainAccountIndex < 0 && legacyCardIndex >= 0;
  // 信用卡模板同时有「账户」与「卡号末四位」两列时：账户列照常读，卡号列取尾号写进
  // _meta.cardNumberMasked，预览匹配时先按账户名、账户名不够明确再按尾号收口。
  const explicitCardTailIndex = plainAccountIndex >= 0 && legacyCardIndex >= 0 ? legacyCardIndex : -1;
  // 微信模板在归一化行末尾追加了原文「交易类型」「交易对方」，其它账单没有这两列（返回 null）。
  const wechatMetaIndexes = wechatMetaHeaderIndexes(headers);

  if (dateIndex < 0 || (amountIndex < 0 && inflowIndex < 0 && outflowIndex < 0)) return [];

  const keywordInflowSign = inferSignedAmountInflowSign(dataRows.flatMap((row) => {
    const rawInflowText = inflowIndex >= 0 ? String(row[inflowIndex] ?? "").trim() : "";
    const rawOutflowText = outflowIndex >= 0 ? String(row[outflowIndex] ?? "").trim() : "";
    const hasExplicitFlow =
      parsePositiveAmountCell(row, inflowIndex) > 0 ||
      parsePositiveAmountCell(row, outflowIndex) > 0 ||
      !!rawInflowText ||
      !!rawOutflowText;
    if (hasExplicitFlow) return [];
    const typeText = String(row[typeIndex] ?? "").trim();
    const category = String(row[categoryIndex] ?? "").trim();
    const institution = String(row[merchantIndex] ?? "").trim();
    const remark = String(row[remarkIndex] ?? "").trim();
    return [{
      amount: amountIndex >= 0 ? parseAmount(row[amountIndex] ?? "") : null,
      text: `${typeText} ${category} ${institution} ${remark} ${rowText(row)}`,
    }];
  }));
  // 显式「消费/支出/取现」行一定是流出：用它们的金额符号反推整表的正负号约定
  // （消费为负=借记卡口径 正数=流入；消费为正=信用卡口径 正数=流出），
  // 避免没有关键词/余额样本时把正数行按信用卡默认口径记成支出。
  const consumptionInflowSign = (() => {
    let positiveConsumption = 0;
    let negativeConsumption = 0;
    for (const row of dataRows) {
      const rawInflowText = inflowIndex >= 0 ? String(row[inflowIndex] ?? "").trim() : "";
      const rawOutflowText = outflowIndex >= 0 ? String(row[outflowIndex] ?? "").trim() : "";
      if (
        parsePositiveAmountCell(row, inflowIndex) > 0 ||
        parsePositiveAmountCell(row, outflowIndex) > 0 ||
        !!rawInflowText ||
        !!rawOutflowText
      ) {
        continue;
      }
      const text = [
        typeIndex >= 0 ? String(row[typeIndex] ?? "").trim() : "",
        categoryIndex >= 0 ? String(row[categoryIndex] ?? "").trim() : "",
        merchantIndex >= 0 ? String(row[merchantIndex] ?? "").trim() : "",
        remarkIndex >= 0 ? String(row[remarkIndex] ?? "").trim() : "",
        rowText(row),
      ].join(" ");
      if (!isCreditCardConsumptionLikeText(text)) continue;
      const signed = amountIndex >= 0 ? parseAmount(row[amountIndex] ?? "") : null;
      if (signed === null || signed === 0) continue;
      if (signed > 0) positiveConsumption += 1;
      else negativeConsumption += 1;
    }
    if (positiveConsumption === negativeConsumption) return null;
    return positiveConsumption > negativeConsumption ? "negative" : "positive";
  })();
  // 余额差额是流水事实，优先于关键词推断：借记卡「正数=收入」不会再被套用信用卡口径而整体反向。
  const signedAmountInflowSign = balanceIndex >= 0
    ? inferBalanceBasedInflowSign(dataRows.map((row) => ({
      amount: amountIndex >= 0 ? parseAmount(row[amountIndex] ?? "") : null,
      balance: parseAmount(row[balanceIndex] ?? ""),
    }))) ?? keywordInflowSign ?? consumptionInflowSign
    : keywordInflowSign ?? consumptionInflowSign;

  return dataRows.flatMap<StatementExcelPreviewItem>((row) => {
    const date = normalizeDate(row[dateIndex] ?? "");
    if (!date) return [];
    // 「分期总额(不计入账单)」是银行明示不计入本期账单的提示行，不是交易。
    if (/不计入账单/.test(rowText(row))) return [];

    const typeText = String(row[typeIndex] ?? "").trim().toLowerCase();
    const rawOutflow = parsePositiveAmountCell(row, outflowIndex);
    const rawInflow = parsePositiveAmountCell(row, inflowIndex);
    const rawOutflowText = outflowIndex >= 0 ? String(row[outflowIndex] ?? "").trim() : "";
    const rawInflowText = inflowIndex >= 0 ? String(row[inflowIndex] ?? "").trim() : "";
    const hasExplicitFlow = rawInflow > 0 || rawOutflow > 0 || !!rawInflowText || !!rawOutflowText;
    const amountSigned = amountIndex >= 0 ? parseAmount(row[amountIndex] ?? "") : null;
    const amount = amountSigned === null
      ? rawInflow || rawOutflow
      : Math.abs(amountSigned) || rawInflow || rawOutflow;
    if (amount === 0) return [];
    const explicitDirection: "in" | "out" | null =
      rawInflow > 0 && rawOutflow <= 0 ? "in"
      : rawOutflow > 0 && rawInflow <= 0 ? "out"
      : null;
    const signedDirection = hasExplicitFlow ? explicitDirection : signedAmountDirection(amountSigned, signedAmountInflowSign);
    const rawAccountValue = accountIndex >= 0 ? String(row[accountIndex] ?? "").trim() : defaultAccountName;
    const contextAccount = accountIndex < 0 ? defaultAccountName : "";
    const explicitCardTailRaw = explicitCardTailIndex >= 0 ? String(row[explicitCardTailIndex] ?? "").trim() : "";
    const explicitCardTail = explicitCardTailRaw.match(/\d{4}(?!\d)/g)?.pop() ?? "";
    const cardLast4 = legacyCardAccountMode
      ? rawAccountValue.match(/\d{4}(?!\d)/)?.[0] ?? ""
      : explicitCardTail;
    const accountValue = legacyCardAccountMode
      ? cardAccountHint(knownInstitutionName, defaultAccountName, cardLast4)
      : explicitCardTail && rawAccountValue && !accountLabelHasTail(rawAccountValue, explicitCardTail)
        // 卡号末四位填了就以尾号为准：拼成「账户名(尾号)」交给匹配器按尾号收口，
        // 账户名写得笼统或重名时也不会落错卡。
        ? `${rawAccountValue}(${explicitCardTail})`
        : rawAccountValue || (explicitCardTail ? cardAccountHint(knownInstitutionName, "", explicitCardTail) : "");
    const category = String(row[categoryIndex] ?? "").trim();
    const institution = cleanStatementCounterparty(String(row[merchantIndex] ?? "").trim());
    const tags = tagsIndex >= 0 ? String(row[tagsIndex] ?? "").trim() : "";
    // 备注只取「备注」列原文（或标签），不把整行结构化字段拼进来：
    // 日期/金额/账户/类型/分类都已经在各自字段里，拼进备注只会让导入后的明细变乱。
    const remarkColumnValue = remarkIndex >= 0 ? String(row[remarkIndex] ?? "").trim() : "";
    const remark = remarkColumnValue || tags;
    // 无类型列、无流入/流出列的银行流水（招行借记卡即如此）按摘要判断资金性质：
    // 「X转入/X转出」「转账汇款」是本行内部划转，「基金申购/赎回」是投资申赎。
    // 摘要与对手信息分开判定：摘要可能是整行兜底（此时不能裸认「转账」），
    // 对手信息则一律走严格模式——「微信转账」是商户名，不是转账动作。
    const remarkFromColumn = remarkIndex >= 0 && Boolean(remarkColumnValue || tags);
    const remarkFlowType = !typeText && !hasExplicitFlow && !category
      ? inferBankRemarkFlowType(remark, { fromWholeRow: !remarkFromColumn })
        || inferBankRemarkFlowType(institution, { fromWholeRow: true })
      : null;
    const postedDate = postedIndex >= 0 ? normalizeDate(row[postedIndex] ?? "") : undefined;
    const sourceText = `${typeText} ${category} ${institution} ${remark} ${rowText(row)}`;
    // 显式消费/支出/取现行只记支出流出，不因商户名含「券」「优惠」被翻成收入。
    const isExplicitConsumption = isCreditCardConsumptionLikeText(sourceText);
    // 分期行（分期还款/分期本金/分期利息/账单分期…）一律是支出 + 「银行分期」，
    // 既不是信用卡还款转账，也不能因为旧表标了「收入」被记成收入。
    const isInstallment = isCreditCardInstallmentLikeText(sourceText);
    const isRepayment = !isInstallment && !isCreditCardVoucherLikeText(sourceText) && (
      /转账|转帐|transfer|振替/.test(typeText)
      || (!EXPLICIT_DIRECTION_TYPE_RE.test(typeText) && (
        isCreditCardRepaymentLikeText(sourceText)
        // 备注列写「口袋银行一键还款」「银联在线还款」时严格词表不命中；整行兜底时不放宽。
        || (remarkFromColumn && isCreditCardRepaymentKeywordText(remark))
      ))
      || remarkFlowType === "transfer"
    );
    const isRefund = isExpenseRefundLikeText(sourceText);
    const isSignedInflow = signedDirection === "in";
    // 「类型」列明确写了「支出」时，流入只能是退款/费用冲抵（支出 + 流入，冲减原消费），
    // 不能再按流入方向判成收入。信用卡账单的退款行常这样：借贷标志=贷、流入>0、类型=支出。
    const declaredExpenseType = /^(支出|支出金额|expense|outflow|installment)/.test(typeText);
    // 含券文案不再单独判收入：方向按表头类型列/金额符号（显式消费、符号推断）决定。
    const isIncome = !isInstallment && !isExplicitConsumption && !isRefund && !declaredExpenseType
      && (/income|收入|収入/.test(typeText) || isSignedInflow);
    const rawCounterAccount = counterIndex >= 0
      ? cleanStatementCounterparty(String(row[counterIndex] ?? "").trim())
      : "";
    // 对向账户兜底：本行划转取摘要里的产品名（朝朝宝），对外转账取「对手信息」列的名称。
    // 只给转账行兜底，普通收支不受影响；匹配不到时由用户在预览里批量补齐。
    let counterAccount = rawCounterAccount
      || (isRepayment
        ? inferSelfTransferCounterAccount(remark)
          || inferTransferCounterpartyFromRemark(remark)
          || institution
        : "");
    // 借入/借出往来转账：备注里「（转账|汇款）X的往来款/应收款/应付款」的 X 才是真实往来对象
    // （2026-11-04 用户：备注「转账汇款李明月的往来款」被识别成往来对象「钱手」）。
    // 旧软件导出的对向账户列常是泛称「往来款」或沿用旧对象（「钱手的往来款」），
    // 命中的又是泛名账户；备注里的对象与列里解析出的对象不一致（或列是泛称）时以备注为准，
    // 账户名沿用备注原文（「X的应收款」就记「X的应收款」，不改写成「X的往来款」）。
    if (isRepayment) {
      const remarkSettlementName = stripSettlementRemarkActionPrefix(remark);
      const remarkPerson = parseSettlementCounterpartyFromText(remarkSettlementName) ?? "";
      if (remarkPerson) {
        const counterPerson = parseSettlementAccountName(counterAccount.trim());
        const sameObject = counterPerson &&
          normalizeImportAccountMatchKey(counterPerson) === normalizeImportAccountMatchKey(remarkPerson);
        if (!sameObject) {
          counterAccount = remarkSettlementName;
        }
      }
    }

    if (isRepayment) {
      const accountIsCurrent = normalizeHeader(accountValue) === normalizeHeader(defaultAccountName);
      const counterIsCurrent = normalizeHeader(counterAccount) === normalizeHeader(defaultAccountName);
      const accountSideIsPrimary = legacyCardAccountMode || accountIsCurrent || !counterIsCurrent;
      // 方向以「收支列/金额正负号」为准：借记卡里的「信用卡还款」是转出，
      // 不能因为摘要含「还款」就一律当成入账（那会把转出金额记成转入）。
      const transferIsInflow = explicitDirection
        ? explicitDirection === "in"
        : signedDirection
          ? signedDirection === "in"
          : isCreditCardRepaymentLikeText(sourceText);
      const fromAccount = transferIsInflow
        ? accountSideIsPrimary ? counterAccount : accountValue
        : accountSideIsPrimary ? (accountValue || contextAccount) : (counterAccount || contextAccount);
      const toAccount = transferIsInflow
        ? accountSideIsPrimary ? (accountValue || contextAccount) : (counterAccount || contextAccount)
        : accountSideIsPrimary ? counterAccount : accountValue;
      return [{
        rawText: rowText(row),
        type: "transfer" as const,
        date,
        amount,
        inflow: transferIsInflow ? amount : undefined,
        outflow: transferIsInflow ? undefined : amount,
        // 没有对向账户信息时（PDF 流水只有一列账户、无「对方账户」列）不能把账户丢空：
        // 整张表都属于账户列这张卡（页眉 6228 **** 2058），另一侧未知交给用户在预览里补。
        // 空账户会让预览里每一条转账都要手选账户，还会丢掉尾号匹配。
        account: (transferIsInflow ? toAccount : fromAccount) || accountValue || contextAccount,
        fromAccount,
        toAccount,
        transferDirection: transferIsInflow ? "in" as const : "out" as const,
        category,
        institution,
        counterparty: institution || undefined,
        ...wechatMetaFromRow(row, wechatMetaIndexes),
        rawCounterAccount: rawCounterAccount || undefined,
        remark,
        tags: tags || undefined,
        postedDate,
        _meta: cardLast4 || knownInstitutionName || hasStatementSummary ? {
          institutionName: knownInstitutionName,
          cardNumberMasked: cardLast4 || undefined,
          ...statementSummaryMeta,
        } : undefined,
      }];
    }

    const account = accountValue || contextAccount;
    // 投资申赎在流水里只有「钱出去/钱回来」，标的（基金/产品）不在本表：先落成投资类型的
    // 半截记录，账户仍是扣款账户，fundCode/fundName 留空由用户后续补充。
    const resolvedType = isInstallment
      ? "expense" as const
      : remarkFlowType === "investment"
        ? "investment" as const
        : explicitDirection === "out" ? "expense" : isIncome ? "income" : "expense";
    // 分期行的贷项（财政贴息/冲抵/退款）是支出 + 流入，其余分期行是支出 + 流出；
    // 旧导出表把部分分期行标成「收入/流入」，方向不能被它带偏。
    const accountSideInflow = isInstallment
      ? isCreditCardInstallmentCreditText(sourceText)
      : explicitDirection
        ? explicitDirection === "in"
        : isIncome || isRefund || isSignedInflow;
    // SPDB settlement facts: 交易币种 + 原始交易金额&币种 keep the foreign
    // provenance when the posted amount differs from the original spend.
    const settlementCurrency = currencyIndex >= 0 ? normalizeSpdbCurrencyCode(row[currencyIndex] ?? "") : "";
    const settlementAmount = originalAmountIndex >= 0 ? parseSpdbOriginalAmount(row[originalAmountIndex] ?? "") : null;
    const settlementDiffers = settlementCurrency !== "" && settlementCurrency !== "CNY"
      && settlementAmount != null && Math.abs(settlementAmount - amount) > 0.005;
    return [{
      rawText: rowText(row),
      type: resolvedType,
      date,
      amount,
      inflow: accountSideInflow ? amount : undefined,
      outflow: accountSideInflow ? undefined : amount,
      account,
      category: isInstallment ? BANK_INSTALLMENT_CATEGORY : category,
      institution,
      counterparty: institution || undefined,
      ...wechatMetaFromRow(row, wechatMetaIndexes),
      rawCounterAccount: rawCounterAccount || undefined,
      remark,
      tags: tags || undefined,
      postedDate,
      originalCurrency: settlementDiffers ? settlementCurrency : undefined,
      originalAmount: settlementDiffers ? settlementAmount ?? undefined : undefined,
      _meta: isInstallment || cardLast4 || knownInstitutionName || hasStatementSummary ? {
        institutionName: knownInstitutionName,
        cardNumberMasked: cardLast4 || undefined,
        ...statementSummaryMeta,
        templateLocked: isInstallment || undefined,
      } : undefined,
    }];
  });
}

type ReadStatementWorkbookResult = {
  rows: string[][];
  text: string;
  /** 检测为财智8格式时为标准化后的行（含 MMH 标准表头，可直接交 parseStatementTemplateRows）；否则 undefined */
  caizhiRows?: string[][];
  /** 检测为中石化加油卡格式时为标准化后的行（与 caizhiRows 同形态）；否则 undefined */
  sinopecRows?: string[][];
  /** 财智/中石化余额调整行（余额校准用：指定日期把账户余额校正为目标值） */
  caizhiBalanceAdjustRows?: CaizhiBalanceAdjustRow[];
};

export { guessCaizhiAccountNameFromFilename } from "@/lib/statement/caizhi-template";

/**
 * 已经读出来（甚至已经被过滤过）的原始工作表行 → 账单标准行。
 * 与 `readStatementWorkbookRowsAndText` 共用同一套模板识别，只是不碰文件。
 */
export function normalizeStatementSheetsRows(
  readonlySheetRows: readonly { sheetName: string; rows: string[][] }[],
  sourceFileName: string,
  fieldHeaders: StatementFieldHeaders = STATEMENT_IMPORT_FIELD_HEADERS,
): ReadStatementWorkbookResult {
  const sheetRows = readonlySheetRows.map((sheet) => ({ sheetName: sheet.sheetName, rows: sheet.rows }));
  // 「邮件正文」这张 sheet 只承载整篇 HTML（供服务端按 HTML 结构识别农行这类模板），
  // 不参与模板识别，也不该把上兆的长行丢进表格识别里。
  const htmlSheet = sheetRows.find((sheet) => sheet.sheetName === EML_HTML_SHEET_NAME);
  const contentSheets = htmlSheet ? sheetRows.filter((sheet) => sheet !== htmlSheet) : sheetRows;
  // 识别器清单（财智8→京东→支付宝→微信，短路）与兜底统一在 recognizer-pipeline。
  const result = parseStatementSheetsStandard(contentSheets, { sourceFileName, fieldHeaders });

  const text = htmlSheet
    ? String(htmlSheet.rows[0]?.[0] ?? "")
    : contentSheets
        .flatMap((sheet) => sheet.rows.filter((row) => row.some(Boolean)))
        .map((row) => row.join("\t"))
        .join("\n");

  return {
    rows: result.rows,
    text,
    caizhiRows: result.caizhiRows,
    sinopecRows: result.sinopecRows,
    caizhiBalanceAdjustRows: result.caizhiBalanceAdjustRows,
  };
}

export async function readStatementWorkbookRowsAndText(
  file: File,
  fieldHeaders: StatementFieldHeaders = STATEMENT_IMPORT_FIELD_HEADERS,
): Promise<ReadStatementWorkbookResult> {
  return normalizeStatementSheetsRows(await readStatementSheetRows(file), file.name, fieldHeaders);
}

export async function parseStatementExcelFile(
  file: File,
  defaultAccountName: string,
  fieldHeaders: StatementFieldHeaders = STATEMENT_IMPORT_FIELD_HEADERS,
  guideTitle: TemplateGuideTitle = TEMPLATE_GUIDE_TITLE_HINTS,
  /** 已经读过（可能还剔过基金买卖行）的工作表行；不传则自己读文件。 */
  sheetRows?: readonly { sheetName: string; rows: string[][] }[],
) {
  const { rows, text } = sheetRows
    ? normalizeStatementSheetsRows(sheetRows, file.name, fieldHeaders)
    : await readStatementWorkbookRowsAndText(file, fieldHeaders);
  const localItems = normalizeStatementExcelParsedItems(
    parseStatementTemplateRows(rows, defaultAccountName, fieldHeaders, guideTitle),
  );
  return {
    rows,
    text,
    localItems,
    preferServerRecognition: isKnownCreditCardStatementRows(rows),
  };
}
