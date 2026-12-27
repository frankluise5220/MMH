import { isRuralBankName } from "./statement/credit-card-institution";

type ImportAccountKind = "bank_debit" | "bank_credit" | "loan" | "cash" | "ewallet" | "investment" | "other" | string;

type ImportAccountMatchSource = {
  id: string;
  name: string;
  kind?: ImportAccountKind | null;
  /**
   * 账户是否启用。停用账户不再被挡在匹配之外（2026-11-18 用户裁定「停用不要阻止匹配」），
   * 但它不参与竞争：候选里还有启用账户时只在启用账户里定案，所以 ambiguous 计数不被虚增。
   */
  isActive?: boolean | null;
  numberMasked?: string | null;
  /** 信用卡账单模式：consolidated = 同机构同所有人的卡合并成一份账单，导入时不必区分具体卡。 */
  creditBillMode?: string | null;
  institutionId?: string | null;
  Institution?: { id?: string | null; name?: string | null; shortName?: string | null } | null;
  /**
   * 账户所有人（分组）。2026-11-05：`Institution` 是配对到的家庭成员，
   * 它的姓名与**简称**和分组名一样，都是「所有人」的合法写法。
   */
  AccountGroup?: {
    name?: string | null;
    Institution?: { name?: string | null; shortName?: string | null } | null;
  } | null;
  AccountAlias?: Array<{ alias: string }> | null;
  /** 往来款/贷款账户挂的往来对象。调用方没查这张关系时保持 undefined（宽松口径不变）。 */
  Counterparty?: { name?: string | null; shortName?: string | null } | null;
};

type ImportAccountMatchResult<T extends ImportAccountMatchSource> = {
  account: T | null;
  ambiguousAccounts: T[];
  targetKind: ImportAccountKind | null;
  targetBankNames: string[];
};

type ImportOwnedMoneyAccountCandidate = {
  originalName: string;
  accountName: string;
  ownerName: string;
  kind: "bank_debit" | "cash" | "ewallet" | "investment";
  investProductType?: "fund" | "money" | "wealth" | "advisor" | "bond";
  institutionName?: string;
  institutionDisplayName?: string;
  numberMasked?: string;
};

type ImportAccountIdentityConflictKind =
  | "account"
  | "ambiguous"
  | "kind"
  | "last4"
  | "bank"
  | "owner";

export type ImportAccountIdentityConflict = {
  kind: ImportAccountIdentityConflictKind;
  originalText: string;
  selectedAccountId?: string;
  matchedAccountId?: string;
};

export const IMPORT_ACCOUNT_ID_PREFIX = "account-id:";

const CREDIT_BILL_MODE_CONSOLIDATED = "consolidated";

export function encodeImportAccountId(accountId: string) {
  return `${IMPORT_ACCOUNT_ID_PREFIX}${accountId}`;
}


// 往来对象的统一命名口径（2026-11-04 用户裁定）：凡是「XX的<往来款|应收款|应付款>」——
// 含财智变体「XX的普通应付款/XX的普通应收款」与旧软件写法「往来帐/往来账」——前面的
// XX 就是往来对象。账户名保留原名（原来是什么就是什么），往来款属性由
// kind=settlement + 往来对象体现。
const SETTLEMENT_ACCOUNT_SUFFIX = "(?:普通)?(?:往来[款帐账]|应收[款账]|应付[款账])";
/** 账户名/别名：前缀就是对象名，不设长度上限（账本里确有「旅游专用帐户的往来款」这类长名字）。 */
const SETTLEMENT_ACCOUNT_NAME_RE = new RegExp(`^(.+?)的${SETTLEMENT_ACCOUNT_SUFFIX}$`);
/** 自由文本（账单对向列、备注）：只有 5 字以内才认定为对象名，更长的多半是整句描述。 */
const SETTLEMENT_TEXT_NAME_RE = new RegExp(`^(.{1,5}?)的${SETTLEMENT_ACCOUNT_SUFFIX}$`);

/** 账户名 → 往来对象名：「XX的往来款/应收款/应付款」（含「普通」变体与「往来帐/往来账」）。 */
export function parseSettlementAccountName(v: string): string | null {
  const m = String(v ?? "").trim().match(SETTLEMENT_ACCOUNT_NAME_RE);
  return m?.[1]?.trim() ?? null;
}

/** 自由文本 → 往来对象名：口径同账户名，但对象名限 5 字以内。 */
export function parseSettlementCounterpartyFromText(v: string | null | undefined): string | null {
  const m = String(v ?? "").trim().match(SETTLEMENT_TEXT_NAME_RE);
  return m?.[1]?.trim() ?? null;
}

/**
 * 备注里的往来款句式：「转账汇款李明月的往来款」「转出-张三的应收款」。
 * 动作词（转账/汇款/转入/转出/借入/借出…）与分隔符只是前缀，剥掉后剩下的
 * 「X的往来款/应收款/应付款」才是账户名。
 */
const SETTLEMENT_REMARK_ACTION_PREFIX_RE =
  /^(?:(?:转账|转帐|汇款|汇入|汇出|转入|转出|借入|借出|收回|返还|还款|收款|付款|支出|收入)[\s\-—－·:：]*)+/;

/** 剥掉备注开头的动作词前缀，返回可能形如「X的往来款」的剩余文本。 */
export function stripSettlementRemarkActionPrefix(remark: string | null | undefined): string {
  return String(remark ?? "").trim().replace(SETTLEMENT_REMARK_ACTION_PREFIX_RE, "").trim();
}

/** 备注里的往来对象名：「转账汇款李明月的往来款」→「李明月」（对象名限 5 字）。 */
export function parseSettlementCounterpartyFromRemark(remark: string | null | undefined): string | null {
  return parseSettlementCounterpartyFromText(stripSettlementRemarkActionPrefix(remark));
}

/**
 * 结算/贷款账户挂的往来对象键（归一化）。`Counterparty` 未加载（undefined）时返回空数组
 * ——调用方凭这个区分「确定没有往来对象」与「没查这张关系」，后者保持宽松匹配口径。
 */
function accountCounterpartyKeys(account: ImportAccountMatchSource) {
  if (!account.Counterparty) return [];
  return [account.Counterparty.name, account.Counterparty.shortName]
    .map((value) => normalizeImportAccountMatchKey(value))
    .filter(Boolean);
}

/**
 * 「X的往来款」输入能不能落到这个结算/贷款账户上：账户名/别名写了 X、
 * 账户名本身就是「X的往来款（或其变体）」、或账户挂的往来对象叫 X。
 */
function settlementAccountMatchesPerson(
  item: { account: ImportAccountMatchSource; keys: string[] },
  personKey: string,
) {
  if (!personKey) return true;
  if (item.keys.includes(personKey)) return true;
  const accountPerson = parseSettlementAccountName(item.account.name);
  if (accountPerson && normalizeImportAccountMatchKey(accountPerson) === personKey) return true;
  if (accountCounterpartyKeys(item.account).includes(personKey)) return true;
  return false;
}

/** 判断名字是否银行/机构名（如「招商银行」「京东」）——这类前缀不能当往来对象人名。 */
function isImportBankLikeName(value: string): boolean {
  const key = normalizeImportAccountMatchKey(value);
  if (!key) return false;
  return BANK_ALIASES.some((item) =>
    [item.canonical, ...item.aliases].some(
      (variant) => normalizeImportAccountMatchKey(variant) === key,
    ),
  );
}

type ImportPersonAttributedCandidate = {
  personName: string;
  restName: string;
};

export type ImportCounterAccountKind = "credit" | "loan";

/**
 * 财智转账活动类型前缀 → 对向账户类型提示：
 * 「信用卡还款|X」→ X 是信用卡账户；「网贷收回|X」→ X 是贷款账户。
 * 其余前缀（转入/转出/借入/借出/收回/返还）不在此列——右侧按既有归属规则处理。
 */
export function importCounterKindFromCategory(category: string | undefined | null): ImportCounterAccountKind | null {
  const text = String(category ?? "").trim();
  if (!text) return null;
  if (text.includes("\u4fe1\u7528\u5361\u8fd8\u6b3e") || text.includes("\u8fd8\u4fe1\u7528\u5361")) return "credit";
  if (text.includes("\u7f51\u8d37\u6536\u56de")) return "loan";
  return null;
}

/**
 * 「XX的YYY」形态且 XX 不是所有人（不在账户分组名单内）→ 可归属为往来对象 XX 的往来款账户。
 * 往来款命名变体（XX的往来款/普通应付款/普通应收款）走 parseSettlementAccountName，不在此重复。
 */
export function parseImportPersonAttributedCandidate(
  value: string | undefined | null,
  ownerNames: readonly string[],
): ImportPersonAttributedCandidate | null {
  const raw = stripImportAccountScheduleSuffix(String(value ?? "").trim());
  const match = raw.match(/^(.{2,}?)的(.{1,})$/);
  if (!match) return null;
  const personName = match[1].trim();
  const restName = match[2].trim();
  if (!personName || !restName) return null;
  if (parseSettlementAccountName(raw)) return null;
  if (isImportBankLikeName(personName)) return null;
  const personKey = normalizeImportAccountMatchKey(personName);
  if (!personKey) return null;
  const isOwner = ownerNames.some(
    (name) => normalizeImportAccountMatchKey(String(name ?? "").trim()) === personKey,
  );
  if (isOwner) return null;
  return { personName, restName };
}
const BARE_PERSON_NAME_RE = /^[\u4e00-\u9fa5]{2,4}$/;
const BARE_PERSON_NON_NAME_RE = /银行|信用社|农商|农信|信用卡|借记卡|储蓄卡|支付|钱包|商城|超市|商店|公司|集团|基金|证券|保险|营业部|支行|分行|现金|利息|手续费|服务费|管理费|工资|奖金|报销|退款|转账|汇款|还款|消费|购物|餐饮|酒店|旅行|医疗|教育|缴费|充值|提现|美团|饿了么|淘宝|天猫|京东|拼多多|抖音|快手|滴滴|携程|星巴克|肯德基|麦当劳/;

export function parseImportBarePersonName(
  value: string | undefined | null,
  ownerNames: readonly string[],
): string | null {
  const raw = stripImportAccountScheduleSuffix(String(value ?? "").trim());
  if (!BARE_PERSON_NAME_RE.test(raw)) return null;
  if (BARE_PERSON_NON_NAME_RE.test(raw)) return null;
  if (isImportBankLikeName(raw)) return null;
  const key = normalizeImportAccountMatchKey(raw);
  if (!key) return null;
  const isOwner = ownerNames.some(
    (name) => normalizeImportAccountMatchKey(String(name ?? "").trim()) === key,
  );
  return isOwner ? null : raw;
}

export function parseImportAccountId(value?: string) {
  const text = String(value ?? "").trim();
  return text.startsWith(IMPORT_ACCOUNT_ID_PREFIX) ? text.slice(IMPORT_ACCOUNT_ID_PREFIX.length).trim() : "";
}

const BANK_ALIASES: Array<{ canonical: string; aliases: string[] }> = [
  { canonical: "支付宝", aliases: ["Alipay"] },
  { canonical: "微信", aliases: ["微信支付", "WeChat", "WeChat Pay"] },
  { canonical: "\u4eac\u4e1c", aliases: ["\u4eac\u4e1c\u91d1\u878d", "\u767d\u6761", "\u4eac\u4e1c\u652f\u4ed8"] },
  { canonical: "银联", aliases: ["云闪付", "银联支付"] },
  { canonical: "工商银行", aliases: ["中国工商银行", "工行"] },
  { canonical: "农业银行", aliases: ["中国农业银行", "农行"] },
  { canonical: "中国银行", aliases: ["中行"] },
  { canonical: "建设银行", aliases: ["中国建设银行", "建行"] },
  { canonical: "交通银行", aliases: ["交行"] },
  { canonical: "招商银行", aliases: ["招行", "招商"] },
  { canonical: "中信银行", aliases: ["中信"] },
  { canonical: "光大银行", aliases: ["中国光大银行", "光大"] },
  { canonical: "华夏银行", aliases: ["华夏"] },
  { canonical: "民生银行", aliases: ["中国民生银行", "民生"] },
  { canonical: "广发银行", aliases: ["广发"] },
  { canonical: "邮储银行", aliases: ["中国邮政储蓄银行", "邮政储蓄银行", "邮政银行", "邮储"] },
  { canonical: "浦发银行", aliases: ["上海浦东发展银行", "浦发"] },
  { canonical: "兴业银行", aliases: ["兴业"] },
  { canonical: "平安银行", aliases: ["平安"] },
  { canonical: "浙商银行", aliases: ["浙商"] },
  // 「农商行」「农商」是账单里最常见的简写（财智导出写「付斌·农商行·信用卡」）。
  { canonical: "农商银行", aliases: ["农村商业银行", "农村信用社", "农信社", "农信", "江苏农信", "江苏农商", "省农信", "农商行", "农商"] },
];

/** 农商体系的判定与账单解析共用一份（src/lib/statement/credit-card-institution.ts）。 */

const ACCOUNT_KIND_ALIASES: Array<{ kind: ImportAccountKind; aliases: string[] }> = [
  { kind: "bank_credit", aliases: ["信用卡", "贷记卡"] },
  { kind: "bank_debit", aliases: ["储蓄卡", "借记卡", "银行卡", "\u4e00\u5361\u901a"] },
  { kind: "ewallet", aliases: ["\u7535\u5b50\u94b1\u5305", "\u94b1\u5305", "\u96f6\u94b1\u8d26\u6237", "\u4eac\u4e1c\u5c0f\u91d1\u5e93", "\u5c0f\u91d1\u5e93"] },
  { kind: "cash", aliases: ["现金", "现金账户"] },
  { kind: "investment", aliases: ["投资账户", "投资", "基金", "基金账户", "货币基金", "货币基金账户", "理财", "理财账户"] },
  { kind: "deposit", aliases: ["存款", "定期存款"] },
  { kind: "insurance", aliases: ["保险"] },
  { kind: "loan", aliases: ["贷款"] },
  // 往来对象账户的统一识别词：往来款、应收款/应付款（含「普通应收款/普通应付款」变体）
  // 与旧软件写法「往来帐/往来账」，见 SETTLEMENT_ACCOUNT_NAME_RE。
  { kind: "settlement", aliases: ["往来款", "往来帐", "往来账", "应收款", "应付款"] },
];

/**
 * 「所有人 + 支付渠道名」= 该所有人的电子钱包账户（墨斗鱼的云闪付 / 墨斗鱼的微信）。
 * 渠道名既不是账户类型词、也没有卡号尾号，旧口径（只认 电子钱包/小金库/储蓄卡… 或 机构名+尾号）
 * 判定不出账户种类 → 整条文本不可创建 → 预览里一直显示「缺对向账户」
 * （2026-11-06 用户：勾选「创建所有人的账户」后「墨斗鱼的云闪付」仍然导入不进去）。
 * 账户名与机构名都取渠道名，与账本既有口径一致（零钱/微信、余额宝/支付宝、云闪付/云闪付）。
 */
const OWNED_PAYMENT_CHANNEL_ALIASES: Array<{ accountName: string; aliases: string[] }> = [
  { accountName: "云闪付", aliases: ["云闪付"] },
  { accountName: "微信", aliases: ["微信支付", "微信", "财付通"] },
  { accountName: "支付宝", aliases: ["支付宝"] },
  { accountName: "京东", aliases: ["京东支付", "京东"] },
];

function inferOwnedPaymentChannelName(value: string) {
  const key = normalizeImportAccountMatchKey(value);
  if (!key) return "";
  for (const item of OWNED_PAYMENT_CHANNEL_ALIASES) {
    if (item.aliases.some((alias) => key.includes(normalizeImportAccountMatchKey(alias)))) return item.accountName;
  }
  return "";
}

const ACCOUNT_KIND_SEPARATOR_WORDS = [
  "\u4fe1\u7528\u5361",
  "\u8d37\u8bb0\u5361",
  "\u50a8\u84c4\u5361",
  "\u501f\u8bb0\u5361",
  "\u94f6\u884c\u5361",
];

const ACCOUNT_SCHEDULE_SUFFIX_RE = /(?:[\/／\\-]\s*\d{1,2}){2}$/;

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function normalizeImportAccountMatchKey(value?: string | null) {
  return String(value ?? "")
    .trim()
    .replace(/[·•\-—_\s()[\]（）【】.。]/g, "")
    .toLowerCase();
}

function extractImportAccountLast4(value?: string) {
  const matches = Array.from(String(value ?? "").matchAll(/\d{4}(?!\d)/g));
  return matches.length > 0 ? matches[matches.length - 1][0] : "";
}

function isImportPaymentTailHint(value?: string | null) {
  return /^(?:付款|扣款|还款)?尾号[:：]?\s*\d{2,8}$/.test(String(value ?? "").trim());
}

export function isImportPaymentTailSourceHint(value?: string | null) {
  const text = String(value ?? "").trim();
  if (!text) return false;
  if (isImportPaymentTailHint(text)) return true;
  if (/信用卡.*尾号|尾号\s*\d{2,8}.*信用卡|贷记卡.*尾号|尾号\s*\d{2,8}.*贷记卡/.test(text)) return false;
  return /(?:付款|扣款|还款|银联转账|银联入账|自动扣款|自动还款|转账).*尾号[:：]?\s*\d{2,8}/.test(text);
}

function isImportUnionPayDebitTailSourceHint(value?: string | null) {
  const text = String(value ?? "").trim();
  if (!text) return false;
  return /银联入账|银联转账|银联代扣|银联支付|云闪付/i.test(text) && /\d{4}(?!\d)/.test(text);
}

function isBareLast4Hint(value?: string | null) {
  return /^\d{4}$/.test(String(value ?? "").trim());
}

function accountLast4(account: ImportAccountMatchSource) {
  const fromMasked = extractImportAccountLast4(account.numberMasked ?? "");
  if (fromMasked) return fromMasked;
  const fromName = extractImportAccountLast4(account.name);
  if (fromName) return fromName;
  for (const alias of account.AccountAlias ?? []) {
    const fromAlias = extractImportAccountLast4(alias.alias);
    if (fromAlias) return fromAlias;
  }
  return "";
}

function accountBankKeys(account: ImportAccountMatchSource) {
  return [
    account.Institution?.name ?? "",
    account.Institution?.shortName ?? "",
    ...inferBankNames(account.name),
    ...expandBankName(account.Institution?.name ?? ""),
    ...expandBankName(account.Institution?.shortName ?? ""),
  ].map(normalizeImportAccountMatchKey).filter(Boolean);
}

/**
 * 一个「所有人」的全部写法：分组名 + 配对家庭成员的姓名 + 简称。
 *
 * 2026-11-05 用户口径：家庭成员表里填的简称也是所有人，「墨」与「墨斗鱼」等价。
 * 简称在导入里承担两个作用——收窄候选（`墨·招商银行储蓄卡(9447)`）与
 * 冒号前的所有人前缀（`墨的零钱`），所以账户侧与文本侧必须用同一套写法。
 */
export function ownerNamesFromAccountGroup(
  group:
    | {
        name?: string | null;
        Institution?: { name?: string | null; shortName?: string | null } | null;
      }
    | null
    | undefined,
): string[] {
  const names = [group?.name, group?.Institution?.name, group?.Institution?.shortName]
    .map((name) => String(name ?? "").trim())
    .filter(Boolean);
  return Array.from(new Set(names));
}

function accountOwnerNames(account: ImportAccountMatchSource) {
  if (account.kind === "loan" || account.kind === "settlement") return [];
  return ownerNamesFromAccountGroup(account.AccountGroup);
}

function accountOwnerKeys(account: ImportAccountMatchSource) {
  return accountOwnerNames(account).map(normalizeImportAccountMatchKey).filter(Boolean);
}

/**
 * 从账户文本开头推断所有人（「墨斗鱼·支付宝·余额宝」→「墨斗鱼」）。
 * 只认「所有人名 + 的/分隔符」这种明确前缀；匹配器的归属收窄、预览的
 * 身份冲突提示、服务端对 account-id: 的复核共用同一口径。
 */
export function inferImportOwnerKeysFromText(raw: string, ownerNames: string[]): string[] {
  const rawText = String(raw ?? "").trim();
  const rawKey = normalizeImportAccountMatchKey(rawText);
  if (!rawKey) return [];
  const keys = new Set<string>();
  for (const ownerName of ownerNames) {
    const ownerKey = normalizeImportAccountMatchKey(ownerName);
    if (!ownerKey || rawKey === ownerKey || !rawKey.startsWith(ownerKey)) continue;
    const ownerPrefix = new RegExp(`^\\s*(?:所有人\\s*[:：]?\\s*)?${escapeRegExp(ownerName)}(?:\\s*的|[\\s·•_\\-—.。/／\\\\()[\\]（）【】:：]|$)`);
    if (ownerPrefix.test(rawText)) keys.add(ownerKey);
  }
  return Array.from(keys);
}

function stripLeadingImportOwner(value: string, ownerName: string) {
  const pattern = new RegExp(`^\\s*(?:\\u6240\\u6709\\u4eba\\s*[:\\uff1a]?\\s*)?${escapeRegExp(ownerName)}(?:\\s*\\u7684|[\\s·•_\\-—.。/／\\\\()[\\]\\uff08\\uff09\\u3010\\u3011:\\uff1a]+)?\\s*`);
  return value.replace(pattern, "").trim();
}

function stripImportAccountScheduleSuffix(value: string) {
  return value.replace(ACCOUNT_SCHEDULE_SUFFIX_RE, "").trim();
}

function stripImportOwnerFieldPrefix(value: string) {
  return value.replace(/^\s*\u6240\u6709\u4eba\s*[:\uff1a]?\s*/, "").trim();
}

function stripLeadingInstitutionName(value: string, institutionNames: string[]) {
  let next = value.trim();
  for (const institutionName of institutionNames.sort((a, b) => b.length - a.length)) {
    if (!institutionName) continue;
    next = next.replace(new RegExp(`^\\s*${escapeRegExp(institutionName)}(?:\\s*\\u7684|[\\s·•_\\-—.。/／\\\\()[\\]\\uff08\\uff09\\u3010\\u3011:\\uff1a]+)?\\s*`), "").trim();
  }
  return next;
}

function inferBankDisplayName(value: string, canonicalName?: string) {
  const key = normalizeImportAccountMatchKey(value);
  if (!key) return canonicalName;
  for (const item of BANK_ALIASES) {
    const variants = [item.canonical, ...item.aliases]
      .filter(Boolean)
      .sort((a, b) => b.length - a.length);
    const matched = variants.find((variant) => key.includes(normalizeImportAccountMatchKey(variant)));
    if (matched) return matched;
  }
  return canonicalName;
}
function inferOwnedInvestmentProductType(value: string): ImportOwnedMoneyAccountCandidate["investProductType"] | null {
  if (/\u8d27\u5e01\u57fa\u91d1/.test(value)) return "money";
  if (/\u6295\u987e/.test(value)) return "advisor";
  if (/\u7406\u8d22/.test(value)) return "wealth";
  if (/\u57ce\u6295\u503a|\u503a\u5238/.test(value)) return "bond";
  if (/\u57fa\u91d1/.test(value)) return "fund";
  return null;
}
/**
 * 取出「纯卡号/尾号」的账户文本，返回其中的数字串（没有则返回空串）。
 * 银行流水导出常用「所有人 · 卡号/尾号」表示一个账户（如「墨斗鱼·2445」）：
 * 尾号位数并不固定（3 位、4 位、6 位、8 位都见过，也可能写成完整卡号），
 * 关键是所有人后面跟着一串数字，前缀词（尾号/卡号/账号/账户/卡）可有可无。
 */
function bareAccountTailDigits(value: string) {
  const text = String(value ?? "")
    .trim()
    .replace(/[\s:：·•\-—.。_\u2014\u2013/／()[\]（）【】]/g, "")
    .replace(/^(?:卡尾号|尾号|卡号|账号|账户|卡)/, "");
  return /^\d{2,20}$/.test(text) ? text : "";
}

/**
 * 账户部分只由数字/分隔符/掩码星号组成时（「****2222」「6222 0000 1111 2222」），
 * 返回其中的数字串；含字母或汉字则返回空串（那种情况保留原名当账户名）。
 */
function cardNumberDigitsOnly(value: string) {
  const text = String(value ?? "").trim();
  if (!/\d/.test(text)) return "";
  if (/[A-Za-z\u4e00-\u9fa5]/.test(text)) return "";
  const digits = text.replace(/\D/g, "");
  return /^\d{2,20}$/.test(digits) ? digits : "";
}

export function parseImportOwnedMoneyAccountCandidate(
  value: string | undefined | null,
  ownerNames: string[],
): ImportOwnedMoneyAccountCandidate | null {
  const raw = stripImportAccountScheduleSuffix(String(value ?? "").trim());
  if (!raw) return null;
  const ownerSearchText = stripImportOwnerFieldPrefix(raw);
  const rawKey = normalizeImportAccountMatchKey(ownerSearchText);
  const ownerName = ownerNames
    .map((name) => name.trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .find((name) => {
      const ownerKey = normalizeImportAccountMatchKey(name);
      return ownerKey && rawKey.startsWith(ownerKey) && rawKey.length > ownerKey.length;
    });
  if (!ownerName) return null;

  const accountPart = stripLeadingImportOwner(ownerSearchText, ownerName);
  if (!accountPart) return null;
  const inferredKind = inferAccountKind(accountPart);
  if (inferredKind === "bank_credit") return null;
  const bankNames = inferBankNames(accountPart);
  const bankDisplayName = inferBankDisplayName(accountPart, bankNames[0]);
  const last4 = extractImportAccountLast4(accountPart);
  const hasBankHint = bankNames.length > 0;
  const investProductType = inferOwnedInvestmentProductType(accountPart);
  // 「所有人 + 支付渠道名」：渠道名本身就能定账户种类（电子钱包），
  // 但账户名要用渠道名而不是剥离机构名后的「电子钱包」。
  // 已有类型词（「京东小金库」「电子钱包」）或投资产品词（「墨支付宝基金」）时以原口径为准。
  const paymentChannelName = inferredKind || investProductType
    ? ""
    : inferOwnedPaymentChannelName(accountPart);
  // "光大卡"这类表述：剥掉机构名后只剩"卡"字——银行名+卡的借记卡说法（无尾号、无类型词）
  const withoutInstitutionProbe = stripLeadingInstitutionName(accountPart, bankNames);
  const bareCardSuffix = withoutInstitutionProbe === "\u5361";
  // 「所有人 + 一串数字」：没有机构名、没有类型词，但账户部分就是一串卡号/尾号
  //（位数不限，3 位、6 位、完整卡号都算），按借记卡建账户。
  const bareTailDigits = bareAccountTailDigits(accountPart);
  const kind = paymentChannelName
    ? "ewallet"
    : inferredKind === "cash" || inferredKind === "ewallet" || inferredKind === "bank_debit"
      ? inferredKind
      : inferredKind === "investment" && investProductType
        ? "investment"
        : hasBankHint && (last4 || bareCardSuffix)
          ? "bank_debit"
          : bareTailDigits
            ? "bank_debit"
            : null;
  if (kind !== "bank_debit" && kind !== "cash" && kind !== "ewallet" && kind !== "investment") return null;

  const withoutInstitution = withoutInstitutionProbe;
  // 纯尾号写法（「2445」「尾号2445」「卡号:6222 0000 1111 2222」）：
  // 账户名收敛为这串数字；位数过长时（如完整卡号）只取末 4 位当名字，
  // 完整数字仍写入 numberMasked，台账里不会出现一长串数字当账户名。
  const bareTailOnly = !hasBankHint && Boolean(bareTailDigits);
  const tailNameFor = (digits: string) => (digits.length > 8 ? digits.slice(-4) : digits);
  const bareTailName = tailNameFor(bareTailDigits);
  // 带机构名的卡号写法（「招商银行 6222 0000 1111 2222」「招行****2222」）：
  // 剥掉机构名后只剩卡号，账户名同样收敛为尾号，完整数字进 numberMasked。
  const withoutInstitutionDigits = cardNumberDigitsOnly(withoutInstitution);
  const fallbackName = kind === "bank_debit"
    ? "\u501f\u8bb0\u5361"
    : kind === "ewallet"
      ? "\u7535\u5b50\u94b1\u5305"
      : kind === "investment"
        ? investProductType === "wealth" || investProductType === "advisor"
          ? "\u7406\u8d22"
          : investProductType === "bond"
            ? "\u503a\u5238"
            : investProductType === "money"
              ? "\u8d27\u5e01\u57fa\u91d1"
              : "\u57fa\u91d1"
        : "\u73b0\u91d1";
  // "光大卡"这类银行+卡原名整体保留为账户名（与建账保留财智原名的口径一致），
  // 下次导入同文本才能精确复用已建账户；剥离后只剩"卡"不能当账户名。
  const accountName = paymentChannelName
    ? paymentChannelName
    : bareCardSuffix
      ? accountPart
      : bareTailOnly
        ? bareTailName
        : withoutInstitutionDigits
          ? tailNameFor(withoutInstitutionDigits)
          : (withoutInstitution || fallbackName);
  return {
    originalName: raw,
    accountName,
    ownerName,
    kind,
    investProductType: kind === "investment" ? investProductType ?? "fund" : undefined,
    // 渠道账户的机构就是渠道本身（云闪付/微信/支付宝/京东，账本里已有这些 payment 机构），
    // 不能用 inferBankNames 的规范名（「云闪付」会变成银行口径的「银联」）。
    institutionName: paymentChannelName
      ? paymentChannelName
      : kind === "bank_debit" || kind === "ewallet" || kind === "investment" ? bankNames[0] : undefined,
    institutionDisplayName: paymentChannelName
      ? paymentChannelName
      : kind === "bank_debit" || kind === "ewallet" || kind === "investment" ? bankDisplayName : undefined,
    numberMasked: kind === "bank_debit"
      ? bareTailDigits || withoutInstitutionDigits || last4 || undefined
      : undefined,
  };
}

function bankKeyMatchesAccount(account: ImportAccountMatchSource, targetBankNames: string[]) {
  const targetBankKeys = targetBankNames.map(normalizeImportAccountMatchKey).filter(Boolean);
  if (targetBankKeys.length === 0) return true;
  const bankKeys = accountBankKeys(account);
  return targetBankKeys.some((targetBankKey) =>
    bankKeys.some((bankKey) => bankKey.includes(targetBankKey) || targetBankKey.includes(bankKey)),
  );
}


export function createImportAccountIdentityConflictChecker<T extends ImportAccountMatchSource>(accounts: T[]) {
  const matchImportAccount = createImportAccountMatcher(accounts);
  const ownerNames = Array.from(new Set(accounts.flatMap((account) => accountOwnerNames(account))));
  return (
    selectedAccount: T | null | undefined,
    originalText: string | undefined,
  ): ImportAccountIdentityConflict | null => {
  const original = String(originalText ?? "").trim();
  if (!original || !selectedAccount) return null;

  const directAccountId = parseImportAccountId(original);
  if (directAccountId) {
    return directAccountId === selectedAccount.id
      ? null
      : { kind: "account", originalText: original, selectedAccountId: selectedAccount.id, matchedAccountId: directAccountId };
  }

  // 原文写明所有人时必须落在同一人名下。放在匹配结果判断之前：
  // 该所有人名下没有对应账户时 matchImportAccount 会返回未匹配，
  // 若不先拦，原文写了 A 却选中 B 名下的同名账户也会显示无冲突。
  const inferredOwnerKeys = inferImportOwnerKeysFromText(original, ownerNames);
  const selectedOwnerKeys = accountOwnerKeys(selectedAccount);
  if (
    inferredOwnerKeys.length > 0 &&
    selectedOwnerKeys.length > 0 &&
    !inferredOwnerKeys.some((key) => selectedOwnerKeys.includes(key))
  ) {
    return { kind: "owner", originalText: original, selectedAccountId: selectedAccount.id };
  }

  const match = matchImportAccount(original);
  if (match.account) {
    return match.account.id === selectedAccount.id
      ? null
      : { kind: "account", originalText: original, selectedAccountId: selectedAccount.id, matchedAccountId: match.account.id };
  }

  if (match.ambiguousAccounts.length > 0) {
    return match.ambiguousAccounts.some((account) => account.id === selectedAccount.id)
      ? null
      : { kind: "ambiguous", originalText: original, selectedAccountId: selectedAccount.id };
  }

  if (match.targetKind && selectedAccount.kind && selectedAccount.kind !== match.targetKind) {
    return { kind: "kind", originalText: original, selectedAccountId: selectedAccount.id };
  }

  const originalLast4 = extractImportAccountLast4(original);
  const selectedLast4 = accountLast4(selectedAccount);
  if (originalLast4 && selectedLast4 && originalLast4 !== selectedLast4) {
    return { kind: "last4", originalText: original, selectedAccountId: selectedAccount.id };
  }

  if (match.targetBankNames.length > 0 && !bankKeyMatchesAccount(selectedAccount, match.targetBankNames)) {
    return { kind: "bank", originalText: original, selectedAccountId: selectedAccount.id };
  }

  return null;
  };
}

// Bare bank-name match keys ("招商银行"/"招行"/"招商", etc.). Account-side
// candidates still generate them so bank-only statement cells can match by
// institution, but composite input text must not collapse to these keys.
const BARE_BANK_NAME_MATCH_KEYS = new Set(
  BANK_ALIASES.flatMap((item) => [item.canonical, ...item.aliases])
    .map((name) => normalizeImportAccountMatchKey(name))
    .filter(Boolean),
);

export function buildImportAccountInputCandidates(value?: string) {
  const raw = String(value ?? "").trim();
  if (!raw) return [];
  const candidates = expandImportAccountName(raw);
  // Composite inputs such as "张四·招行·8848" must not generate bare bank-name
  // exact candidates; otherwise they can exactly match every account at that
  // bank and turn an identifiable account into a false ambiguous match.
  // Preserve the old behavior only when the input itself is a bare bank name.
  if (BARE_BANK_NAME_MATCH_KEYS.has(normalizeImportAccountMatchKey(raw))) return candidates;
  return candidates.filter(
    (candidate) => !BARE_BANK_NAME_MATCH_KEYS.has(normalizeImportAccountMatchKey(candidate)),
  );
}

export function buildImportAccountCandidates(account: ImportAccountMatchSource) {
  // Kind words ("信用卡"/"储蓄卡") must NOT become account-side match keys.
  // They are not part of the account's real name: generating composite keys
  // like `${institution}${kindName}` made a generic input such as
  // "招商银行信用卡" exactly match every credit card at that bank (and a bare
  // "信用卡" match every credit card in the book), producing huge ambiguous
  // lists. Kind + institution disambiguation is handled separately by the
  // byBankAndKind stage in createImportAccountMatcher.
  const candidates = new Set<string>();
  const institutionNames = [
    account.Institution?.name?.trim() ?? "",
    account.Institution?.shortName?.trim() ?? "",
    ...inferBankNames(account.name),
  ].filter(Boolean);
  const ownerNames = accountOwnerNames(account);
  const accountNames = [account.name.trim()];
  const last4 = accountLast4(account);

  for (const name of accountNames) {
    candidates.add(name);
    for (const ownerName of ownerNames) {
      candidates.add(`${ownerName}${name}`);
      candidates.add(`${ownerName}·${name}`);
      candidates.add(`${name}(${ownerName})`);
      candidates.add(`${name}·${ownerName}`);
      if (last4) {
        candidates.add(`${ownerName}${name}${last4}`);
        candidates.add(`${ownerName}${name}(${last4})`);
        candidates.add(`${ownerName}·${name}·${last4}`);
        candidates.add(`${name}(${ownerName})${last4}`);
        candidates.add(`${name}·${ownerName}·${last4}`);
      }
    }
    for (const institutionName of institutionNames) {
      candidates.add(`${institutionName}${name}`);
      candidates.add(`${institutionName}·${name}`);
      if (last4) {
        candidates.add(`${institutionName}${name}${last4}`);
        candidates.add(`${institutionName}${name}(${last4})`);
        candidates.add(`${institutionName}·${name}·${last4}`);
      }
      for (const expandedInstitution of expandBankName(institutionName)) {
        candidates.add(`${expandedInstitution}${name}`);
        if (last4) candidates.add(`${expandedInstitution}${name}(${last4})`);
      }
      for (const ownerName of ownerNames) {
        candidates.add(`${institutionName}${name}(${ownerName})`);
        candidates.add(`${institutionName}·${name}(${ownerName})`);
        candidates.add(`${institutionName}${name}·${ownerName}`);
        candidates.add(`${institutionName}·${name}·${ownerName}`);
        candidates.add(`${ownerName}${institutionName}${name}`);
        candidates.add(`${ownerName}·${institutionName}·${name}`);
        candidates.add(`${ownerName}${institutionName}·${name}`);
        candidates.add(`${ownerName}·${institutionName}${name}`);
        if (last4) {
          candidates.add(`${ownerName}${institutionName}${name}${last4}`);
          candidates.add(`${ownerName}${institutionName}${name}(${last4})`);
          candidates.add(`${ownerName}·${institutionName}·${name}·${last4}`);
          candidates.add(`${institutionName}${name}(${ownerName})${last4}`);
          candidates.add(`${institutionName}·${name}(${ownerName})·${last4}`);
        }
        for (const expandedInstitution of expandBankName(institutionName)) {
          candidates.add(`${ownerName}${expandedInstitution}${name}`);
          candidates.add(`${ownerName}·${expandedInstitution}·${name}`);
          if (last4) candidates.add(`${ownerName}${expandedInstitution}${name}(${last4})`);
        }
      }
    }
    if (last4) {
      candidates.add(`${name}${last4}`);
      candidates.add(`${name}(${last4})`);
    }
  }

  if (account.AccountAlias) {
    for (const alias of account.AccountAlias) {
      for (const expanded of expandImportAccountName(alias.alias)) candidates.add(expanded);
    }
  }

  for (const value of [...candidates]) {
    for (const expanded of expandImportAccountName(value)) candidates.add(expanded);
  }

  return Array.from(candidates).filter(Boolean);
}

export type ImportPaymentCardAccount = {
  /** 原始文本（账单「支付方式 / 付款方式」列的原文）。 */
  raw: string;
  /** 账本机构口径的银行名（BANK_ALIASES 的 canonical，如「招商银行」）。 */
  institutionName: string;
  kind: "bank_debit" | "bank_credit";
  /** 中文卡类型（储蓄卡 / 信用卡）。 */
  kindLabel: string;
  /** 卡号尾号（4 位）；文本里没有尾号时为空串。 */
  last4: string;
  /** 拼好的账户名：`墨斗鱼招商银行储蓄卡(9447)`。 */
  accountName: string;
};

/**
 * 把账单「支付方式 / 付款方式」里的银行卡文本解析成结构化账户。
 *
 * 微信 2019 版这列写的是「招商银行储蓄卡(9447)」：机构 + 卡类型 + 尾号三段。
 * 原样丢给匹配器只能靠宽松包含猜（实测会落到同一家银行下另一张名字叫
 * 「一卡通」的卡上，因为「一卡通」是借记卡的同义展开，键里也有「招商银行储蓄卡」）。
 * 这里先把三段语义定死，账户名拼成 `墨斗鱼招商银行储蓄卡(9447)`，
 * 匹配器再用 机构 + 借记卡 + 尾号9447 精确落到那一个账户。
 *
 * 解析不出机构名（「亲属卡」「零钱」「余额」这类不是银行卡的文本）时返回 null，
 * 交给调用方的其他口径处理。
 */
export function parseImportPaymentCardAccount(
  value: string | null | undefined,
  ownerName?: string | null,
): ImportPaymentCardAccount | null {
  const raw = String(value ?? "").trim();
  if (!raw) return null;

  const key = normalizeImportAccountMatchKey(raw);
  const kind: ImportPaymentCardAccount["kind"] | null = /信用卡|贷记卡/.test(key)
    ? "bank_credit"
    : /储蓄卡|借记卡|一卡通|银行卡/.test(key)
      ? "bank_debit"
      : null;
  if (!kind) return null;

  const bank = BANK_ALIASES.find((item) =>
    [item.canonical, ...item.aliases].some((variant) => key.includes(normalizeImportAccountMatchKey(variant))),
  );
  if (!bank) return null;

  // 机构名优先用原文里写全的那个（「中国工商银行储蓄卡」比 canonical「工商银行」更准）；
  // 但农商体系例外：原文写「江苏农村商业银行」也要收到「农商银行」，与账本口径一致。
  const spellOut = raw.match(/[\u4e00-\u9fa5]{2,12}?(?:银行|信用社)/)?.[0] ?? "";
  const institutionName = isRuralBankName(spellOut)
    ? "农商银行"
    : spellOut && expandImportBankName(spellOut).length > 0
      ? spellOut
      : bank.canonical;

  const last4 = extractImportAccountLast4(raw);
  const kindLabel = raw.match(/储蓄卡|借记卡|一卡通|银行卡|信用卡|贷记卡/)?.[0] ?? (kind === "bank_credit" ? "信用卡" : "储蓄卡");
  const owner = String(ownerName ?? "").trim();
  return {
    raw,
    institutionName,
    kind,
    kindLabel,
    last4,
    accountName: `${owner}${institutionName}${kindLabel}${last4 ? `(${last4})` : ""}`,
  };
}

export function resolveImportAccountIdFromList(
  accountName: string | undefined,
  accounts: ImportAccountMatchSource[],
): string | null {
  return resolveImportAccountFromList(accountName, accounts)?.id ?? null;
}

type ImportAccountMatchContext = {
  /**
   * 导入来源已经确定的所有人：发起导入的账户视图（该账户的 AccountGroup），
   * 或流水文件名里的「XX的流水」。只用来给「同名但不同所有人」的账户消歧。
   */
  ownerName?: string | null;
};

/**
 * 匹配器缓存：构建一次要遍历全部账户（家底 273 个账户约 137ms）。
 *
 * 导入预览是按行调用解析器的（每行一次账户匹配 + 一次对向账户匹配），
 * 从前每次都重建索引，140 行就是 15 秒的主线程同步计算 —— 浏览器直接弹
 * 「页面无响应」。索引只依赖 accounts 数组，按数组身份缓存即可。
 */
const importAccountMatcherCache = new WeakMap<object, (accountName: string | undefined) => ImportAccountMatchResult<ImportAccountMatchSource>>();

function buildImportAccountMatcher<T extends ImportAccountMatchSource>(
  accounts: T[],
  context: ImportAccountMatchContext = {},
) {
  const contextOwnerKey = normalizeImportAccountMatchKey(context.ownerName ?? "");
  const indexed = accounts.map((account) => ({
    account,
    last4: accountLast4(account),
    keys: buildImportAccountCandidates(account).map(normalizeImportAccountMatchKey).filter(Boolean),
    ownerKeys: accountOwnerKeys(account),
    bankKeys: [
      account.Institution?.name ?? "",
      account.Institution?.shortName ?? "",
      ...inferBankNames(account.name),
      ...expandBankName(account.Institution?.name ?? ""),
      ...expandBankName(account.Institution?.shortName ?? ""),
    ].map(normalizeImportAccountMatchKey).filter(Boolean),
  }));
  /**
   * 所有人名（家庭组成员）不能当作账户识别键：它只用于收窄候选。
   * 否则输入「墨斗鱼·2445」（尾号在账本里不存在）时，宽松匹配会命中
   * 「墨斗鱼」这个 3 字键，把该所有人名下所有无尾号账户（信用卡/借记卡…）
   * 全列成候选，提示变成"账户中有 11 个墨斗鱼·2445 账户"。
   */
  const ownerOnlyKeys = new Set(indexed.flatMap((item) => item.ownerKeys).filter(Boolean));

  /**
   * 停用账户可以匹配，但不与启用账户抢候选（2026-11-18 用户裁定「停用不要阻止匹配」）。
   *
   * 背景：历史账单（财智导出的 2018-2021 流水）里几乎都是已经停用的老卡，把停用账户
   * 排除在候选之外，这 444 条流水就只能落到「新建账户」上，凭空多出一张同名卡；
   * 反过来把它们与启用账户同等对待，又会让「信用卡」这类泛词把 ambiguous 计数从 11 涨回 44。
   * 所以规则是：只要这一阶段还有启用账户可选，就只在启用账户里定案；
   * 一个启用账户都没有时才退回停用账户（此时唯一命中即认定为它）。
   */
  function activeFirst(matches: Array<(typeof indexed)[number]>, allowInactiveFallback = true) {
    const active = matches.filter((item) => item.account.isActive !== false);
    if (active.length > 0) return active;
    // 启发式/宽松包含阶段（"信用卡" 这种泛词、尾号不明的排名）不许停用账户兜底，
    // 否则一张停用的泛名卡会抢在银行/卡种都更贴合的那张启用卡前面定案。
    return allowInactiveFallback ? matches : [];
  }

  function bankKeyMatches(item: (typeof indexed)[number], targetBankKeys: string[]) {
    if (targetBankKeys.length === 0) return true;
    return targetBankKeys.some((targetBankKey) =>
      item.bankKeys.some((bankKey) => bankKey.includes(targetBankKey) || targetBankKey.includes(bankKey)),
    );
  }

  function ownerKeyMatches(item: (typeof indexed)[number], targetOwnerKeys: string[]) {
    if (targetOwnerKeys.length === 0) return true;
    return targetOwnerKeys.some((targetOwnerKey) => item.ownerKeys.includes(targetOwnerKey));
  }

  function inferTargetOwnerKeys(raw: string) {
    const rawText = raw.trim();
    const rawKey = normalizeImportAccountMatchKey(rawText);
    const ownerKeys = new Set<string>();
    for (const item of indexed) {
      for (const ownerKey of item.ownerKeys) {
        if (!ownerKey || rawKey === ownerKey || !rawKey.startsWith(ownerKey)) continue;
        const ownerName = accountOwnerNames(item.account).find((name) => normalizeImportAccountMatchKey(name) === ownerKey);
        if (!ownerName) continue;
        const ownerPrefix = new RegExp(`^\\s*(?:所有人\\s*[:：]?\\s*)?${escapeRegExp(ownerName)}(?:\\s*的|[\\s·•_\\-—.。/／\\\\()[\\]（）【】:：]|$)`);
        const restKey = rawKey.slice(ownerKey.length);
        const restHasAccountHint =
          inferBankNames(restKey).length > 0 ||
          inferAccountKind(restKey) !== null ||
          ACCOUNT_KIND_SEPARATOR_WORDS.some((word) => restKey.includes(normalizeImportAccountMatchKey(word)));
        if (ownerPrefix.test(rawText) || (restKey && restHasAccountHint)) ownerKeys.add(ownerKey);
      }
    }
    return Array.from(ownerKeys);
  }

  /**
   * 合并账单卡的归属键：同机构 + 同所有人 + creditBillMode=consolidated。
   * 任一项缺失就返回 null —— 宁可保留歧义让用户选，也不猜。
   */
  function consolidatedCreditKey(item: (typeof indexed)[number]) {
    const account = item.account;
    if (account.kind !== "bank_credit" || account.creditBillMode !== CREDIT_BILL_MODE_CONSOLIDATED) return null;
    const institutionName = account.Institution?.name?.trim() || account.Institution?.shortName?.trim() || "";
    const institutionKey = account.institutionId?.trim()
      ? `id:${account.institutionId.trim()}`
      : institutionName
        ? `name:${normalizeImportAccountMatchKey(institutionName)}`
        : null;
    if (!institutionKey) return null;
    if (item.ownerKeys.length === 0) return null;
    return `${institutionKey}|${[...item.ownerKeys].sort().join("|")}`;
  }

  /**
   * 2026-11-22 用户裁定：某机构信用卡设为合并账单时，导入不要求匹配到具体卡，
   * 取第一个匹配到的账户即可。只有「全部候选都是同一机构的合并信用卡」才收口，
   * 避免把别家银行、单独账单或不同所有人的卡吞进来。
   */
  function pickConsolidatedCreditAccount(matches: Array<(typeof indexed)[number]>) {
    const key = consolidatedCreditKey(matches[0]);
    if (!key) return null;
    return matches.every((item) => consolidatedCreditKey(item) === key) ? matches[0].account : null;
  }

  function result(
    account: T | null,
    ambiguousMatches: Array<(typeof indexed)[number]>,
    criteria: {
      targetKind: ImportAccountKind | null;
      targetBankNames: string[];
    },
  ): ImportAccountMatchResult<T> {
    // 歧义候选只报启用账户（有启用候选时）：停用账户参与匹配，但不该出现在
    // 「账户中有N个」的计数里。
    const ambiguousCandidates = activeFirst(ambiguousMatches);
    const ambiguousAccounts = Array.from(
      new Map(ambiguousCandidates.map((item) => [item.account.id, item.account])).values(),
    );
    const consolidated = account || ambiguousCandidates.length < 2
      ? null
      : pickConsolidatedCreditAccount(ambiguousCandidates);
    return {
      account: consolidated ?? account,
      ambiguousAccounts: consolidated ? [] : ambiguousAccounts,
      targetKind: criteria.targetKind,
      targetBankNames: criteria.targetBankNames,
    };
  }

  function hasCompatibleLast4(item: (typeof indexed)[number], targetLast4: string) {
    return !targetLast4 || !item.last4 || item.last4 === targetLast4;
  }

  function pickUnique(matches: Array<(typeof indexed)[number]>, criteria: {
    last4: string;
    targetKind: ImportAccountKind | null;
    targetBankKeys: string[];
    targetOwnerKeys: string[];
  }) {
    let narrowed = matches;
    if (criteria.last4) narrowed = narrowed.filter((item) => item.last4 === criteria.last4);
    if (criteria.targetKind) narrowed = narrowed.filter((item) => !item.account.kind || item.account.kind === criteria.targetKind);
    if (criteria.targetBankKeys.length > 0) narrowed = narrowed.filter((item) => bankKeyMatches(item, criteria.targetBankKeys));
    if (criteria.targetOwnerKeys.length > 0) narrowed = narrowed.filter((item) => ownerKeyMatches(item, criteria.targetOwnerKeys));
    narrowed = activeFirst(narrowed);
    return narrowed.length === 1 ? narrowed[0].account : null;
  }

  function pickPaymentTailSource(matches: Array<(typeof indexed)[number]>) {
    const score = (item: (typeof indexed)[number]) => {
      const kind = item.account.kind;
      if (kind === "bank_debit") return 100;
      if (kind === "cash") return 90;
      if (kind === "ewallet") return 85;
      if (kind === "deposit") return 50;
      if (kind === "bank_credit") return 20;
      if (kind === "investment") return -50;
      if (kind === "loan" || kind === "settlement") return -60;
      return 0;
    };
    const ranked = activeFirst(matches, false)
      .map((item) => ({ item, score: score(item) }))
      .sort((a, b) => b.score - a.score);
    if (ranked.length === 0) return null;
    const topScore = ranked[0].score;
    const topMatches = ranked.filter((item) => item.score === topScore);
    return topMatches.length === 1 ? topMatches[0].item.account : null;
  }

  function pickUnionPayDebitSource(matches: Array<(typeof indexed)[number]>) {
    const debitMatches = activeFirst(matches, false).filter((item) => item.account.kind === "bank_debit");
    if (debitMatches.length === 1) return debitMatches[0].account;
    return null;
  }

  function pickAlipayBalanceProduct(raw: string, effectiveOwnerKeys: string[]) {
    const key = normalizeImportAccountMatchKey(raw);
    if (!key || key.includes(normalizeImportAccountMatchKey("余利宝"))) return null;
    const isGenericAlipayInvestment =
      key.includes(normalizeImportAccountMatchKey("支付宝投资类")) ||
      key.endsWith(normalizeImportAccountMatchKey("支付宝投资")) ||
      key.includes(normalizeImportAccountMatchKey("支付宝理财类")) ||
      key.endsWith(normalizeImportAccountMatchKey("支付宝理财"));
    if (!key.includes(normalizeImportAccountMatchKey("余额宝")) && !isGenericAlipayInvestment) return null;

    // 归属键由 matchAccount 统一计算：这个兜底原先按「全库唯一」短路，
    // 账本里只有一个「余额宝」时会静默落到别人名下。
    const alipayKeys = expandBankName("支付宝").map(normalizeImportAccountMatchKey).filter(Boolean);
    const yuebaoKey = normalizeImportAccountMatchKey("余额宝");
    const matches = activeFirst(indexed.filter((item) => {
      if (item.account.kind && item.account.kind !== "ewallet") return false;
      if (!bankKeyMatches(item, alipayKeys)) return false;
      if (!ownerKeyMatches(item, effectiveOwnerKeys)) return false;
      return item.keys.some((candidateKey) => candidateKey === yuebaoKey || candidateKey.includes(yuebaoKey));
    }), false);
    return matches.length === 1 ? matches[0].account : null;
  }

  function pickUniqueThirdPartyPaymentProduct(raw: string, effectiveOwnerKeys: string[]) {
    const key = normalizeImportAccountMatchKey(raw);
    if (!key) return null;
    const productGroups = [
      {
        bank: "\u5fae\u4fe1",
        aliases: ["\u5fae\u4fe1\u96f6\u94b1\u901a", "\u5fae\u4fe1\u96f6\u94b1\u5b9d", "\u96f6\u94b1\u901a", "\u96f6\u94b1\u5b9d"],
      },
      {
        bank: "\u5fae\u4fe1",
        aliases: ["\u5fae\u4fe1\u96f6\u94b1", "\u96f6\u94b1"],
        excludes: ["\u96f6\u94b1\u901a", "\u96f6\u94b1\u5b9d"],
      },
      {
        bank: "\u652f\u4ed8\u5b9d",
        aliases: ["\u652f\u4ed8\u5b9d\u4f59\u989d\u5b9d", "\u4f59\u989d\u5b9d"],
      },
      {
        bank: "\u652f\u4ed8\u5b9d",
        aliases: ["\u652f\u4ed8\u5b9d\u4f59\u989d", "\u8d26\u6237\u4f59\u989d", "\u4f59\u989d"],
        excludes: ["\u4f59\u989d\u5b9d"],
      },
      {
        bank: "\u652f\u4ed8\u5b9d",
        aliases: ["\u652f\u4ed8\u5b9d\u82b1\u5457", "\u82b1\u5457"],
      },
      {
        bank: "\u4eac\u4e1c",
        aliases: ["\u4eac\u4e1c\u5c0f\u91d1\u5e93", "\u5c0f\u91d1\u5e93"],
        targetKind: "ewallet",
      },
      {
        bank: "\u4eac\u4e1c\u91d1\u878d",
        aliases: ["\u4eac\u4e1c\u767d\u6761", "\u767d\u6761"],
      },
    ];

    for (const group of productGroups) {
      const aliasKeys = group.aliases.map(normalizeImportAccountMatchKey).filter(Boolean);
      if (!aliasKeys.some((aliasKey) => key.includes(aliasKey))) continue;
      const excludeKeys = (group.excludes ?? []).map(normalizeImportAccountMatchKey).filter(Boolean);
      if (excludeKeys.some((excludeKey) => key.includes(excludeKey))) continue;

      const bankKeys = expandBankName(group.bank).map(normalizeImportAccountMatchKey).filter(Boolean);
      const matches = activeFirst(indexed.filter((item) =>
        (!group.targetKind || item.account.kind === group.targetKind) &&
        bankKeyMatches(item, bankKeys) &&
        ownerKeyMatches(item, effectiveOwnerKeys) &&
        item.keys.some((candidateKey) => aliasKeys.includes(candidateKey)),
      ), false);
      if (matches.length === 1) return matches[0].account;
      if (matches.length > 1) return null;
    }

    return null;
  }

  function matchAccount(accountName: string | undefined): ImportAccountMatchResult<T> {
    const raw = String(accountName ?? "").trim();
    if (!raw) return result(null, [], { targetKind: null, targetBankNames: [] });

    const targetKind = inferAccountKind(raw);
    const targetBankNames = inferBankNames(raw);
    const targetBankKeys = targetBankNames.map(normalizeImportAccountMatchKey);
    const targetOwnerKeys = inferTargetOwnerKeys(raw);
    // 文本自己写了所有人时以文本为准；否则退回导入来源确定的人（文件名/账户视图）。
    // 所有「按唯一候选定案」的兜底都必须带这个条件，否则账本里只有一个
    // 「余额宝」时会静默把写明所有人的流水落到另一个人名下。
    const effectiveOwnerKeys = targetOwnerKeys.length > 0
      ? targetOwnerKeys
      : contextOwnerKey ? [contextOwnerKey] : [];
    // 「X的往来款/应收款/应付款」里的 X 指定了往来对象：泛名结算账户（名字就叫「往来款」）
    // 不许吞掉它，否则备注写「李明月的往来款」的转账会落到别人的（或任何人的）往来款账户上。
    // 自由文本口径限 5 字；解析不出时退回完整前缀——它只用于「与既有结算账户的对象名精确等值」
    // 的匹配与排除，绝不会拿去新建往来对象（新建走 5 字口径的 parseSettlementCounterpartyFromText）。
    const settlementPersonKey = targetKind === "settlement"
      ? normalizeImportAccountMatchKey(
        parseSettlementCounterpartyFromText(raw) ?? parseSettlementAccountName(raw) ?? "",
      )
      : "";

    const directAccountId = parseImportAccountId(raw);
    if (directAccountId) {
      return result(indexed.find((item) => item.account.id === directAccountId)?.account ?? null, [], { targetKind, targetBankNames });
    }

    const targetKeys = buildImportAccountInputCandidates(raw).map(normalizeImportAccountMatchKey).filter(Boolean);
    if (targetKeys.length === 0) return result(null, [], { targetKind, targetBankNames });
    /** 用户输入的原文（归一化），用于「账户名与输入完全一致」的优先判断。 */
    const inputKey = normalizeImportAccountMatchKey(raw);
    const yuebaoRawKey = normalizeImportAccountMatchKey("余额宝");
    // 文本点名了余额宝时，宽松包含匹配不许落到同归属的其它支付宝账户
    // （如「墨支付宝基金」）——11-06 那批流水就是这样被记进基金账户的。
    const rawHasYuebao = inputKey.includes(yuebaoRawKey) &&
      !inputKey.includes(normalizeImportAccountMatchKey("余利宝"));

    const last4 = extractImportAccountLast4(raw);

    for (const targetKey of targetKeys) {
      const exactMatches = indexed.filter((item) => item.keys.includes(targetKey));
      const compatibleExactMatches = activeFirst(exactMatches.filter((item) => hasCompatibleLast4(item, last4)));
      if (compatibleExactMatches.length > 0) {
        // 「账户名就是用户输入的文本」优先于「只有机构名/别名撞上」。
        // 例子：账本里有「招商银行」(借记卡) 和「招商银行·朝朝宝」(投资)，
        // 输入「招商银行」时只有前者是账户名，不该因为它同时也命中了
        // 后者的机构别名就变成二选一。
        let sameName = compatibleExactMatches.filter(
          (item) => normalizeImportAccountMatchKey(item.account.name) === inputKey,
        );
        if (sameName.length > 1) {
          const ownerFilterKeys = effectiveOwnerKeys;
          if (ownerFilterKeys.length > 0) {
            const sameOwner = sameName.filter((item) =>
              ownerFilterKeys.some((ownerKey) => item.ownerKeys.includes(ownerKey)),
            );
            if (sameOwner.length > 0) sameName = sameOwner;
          }
        }
        if (sameName.length === 1) {
          // 账户名与原文完全一致也不能越过归属：账本里只有一个「余额宝」时，
          // 导入写明所有人的账单不该因为短名精确命中就落到另一个人名下。
          if (ownerKeyMatches(sameName[0], effectiveOwnerKeys)) {
            return result(sameName[0].account, [], { targetKind, targetBankNames });
          }
        }
        const narrowed = pickUnique(compatibleExactMatches, { last4, targetKind, targetBankKeys, targetOwnerKeys: effectiveOwnerKeys });
        if (narrowed) return result(narrowed, [], { targetKind, targetBankNames });
        if (
          compatibleExactMatches.length === 1 &&
          (!targetKind || !compatibleExactMatches[0].account.kind || compatibleExactMatches[0].account.kind === targetKind) &&
          // The single exact hit must still respect an explicit owner prefix:
          // "张四的招商银行信用卡" expands to a bare "招商银行信用卡" key which can
          // exact-match a differently-owned "信用卡" account; that hit must fall
          // through to owner-aware stages instead of returning here.
          ownerKeyMatches(compatibleExactMatches[0], effectiveOwnerKeys) &&
          // 输入带尾号、命中的账户却没有尾号时不在此定案：
          // 「招商银行储蓄卡(9447)」会精确命中「招商银行一卡通」账户的
          // 「招商银行储蓄卡」键（一卡通是借记卡的同义展开），但账本里真正
          // 带 9447 的是另一张卡。交给后面的 byLast4 阶段按尾号收口。
          !(last4 && !compatibleExactMatches[0].last4)
        ) {
          return result(compatibleExactMatches[0].account, [], { targetKind, targetBankNames });
        }
        if (!targetKind && compatibleExactMatches.length > 1 && isImportUnionPayDebitTailSourceHint(raw)) {
          const paymentSource = pickUnionPayDebitSource(compatibleExactMatches);
          if (paymentSource) return result(paymentSource, [], { targetKind, targetBankNames });
        }
        if (!targetKind && compatibleExactMatches.length > 1 && isBareLast4Hint(raw)) {
          const paymentSource = pickPaymentTailSource(compatibleExactMatches);
          if (paymentSource) return result(paymentSource, [], { targetKind, targetBankNames });
        }
        if (!targetKind && compatibleExactMatches.length > 1) {
          return result(null, compatibleExactMatches, { targetKind, targetBankNames });
        }
      }
    }

    // "XX的往来款" pattern: try to match extracted counterparty name directly
    // against loan account names, bypassing kind-alias partial matching.
    if (targetKind === "settlement" && settlementPersonKey) {
      const isSettlementLike = (item: (typeof indexed)[number]) =>
        item.account.kind === "settlement" || item.account.kind === "loan";
      // 先认「名字本身写着这个对象」的账户（「X的往来款」「X的普通应付款」）：
      // 账本里同时存在「加油卡的往来款」和挂在章啸名下的「加油卡」时，
      // 要落到名字写明对象的那一个，而不是变成歧义。
      const namedMatches = activeFirst(indexed.filter(
        (item) => isSettlementLike(item) &&
          normalizeImportAccountMatchKey(parseSettlementAccountName(item.account.name) ?? "") === settlementPersonKey,
      ));
      if (namedMatches.length === 1) {
        return result(namedMatches[0].account, [], { targetKind, targetBankNames });
      }
      if (namedMatches.length > 1) {
        return result(null, namedMatches, { targetKind, targetBankNames });
      }
      // 再认「泛名账户 + 挂的往来对象」：账户名只叫「往来款」，靠 counterpartyId 识别。
      const objectMatches = activeFirst(indexed.filter(
        (item) => isSettlementLike(item) &&
          (item.keys.includes(settlementPersonKey) ||
            accountCounterpartyKeys(item.account).includes(settlementPersonKey)),
      ));
      if (objectMatches.length === 1) {
        return result(objectMatches[0].account, [], { targetKind, targetBankNames });
      }
    }

    if (last4) {
      // 尾号是卡自己的身份，所有人只是提示：文本写了尾号时，账本里尾号唯一的账户
      // 就是它本身。导入入口 / 文件名判错所有人时（在「付斌」的账户视图里导入
      // 墨斗鱼的 9447 流水），按所有人硬过滤会把这唯一正确的卡滤掉，退化到
      // 「同一家银行下尾号为空的 3 张借记卡」，预览就变成「匹配到 3 个账户」，
      // 而列出来的 3 个候选全都不是这张卡。所以先用「尾号 + 类型 + 机构」取候选，
      // 再按所有人收窄；收窄后为空（上下文所有人不可信）才回到尾号候选。
      const byLast4IgnoringOwner = indexed.filter((item) => {
        if (item.last4 !== last4) return false;
        if (targetKind && item.account.kind && targetKind !== item.account.kind) return false;
        return bankKeyMatches(item, targetBankKeys);
      });
      const byLast4Owned = byLast4IgnoringOwner.filter((item) => ownerKeyMatches(item, effectiveOwnerKeys));
      const byLast4 = activeFirst(byLast4Owned.length > 0 ? byLast4Owned : byLast4IgnoringOwner);
      if (byLast4.length === 1) return result(byLast4[0].account, [], { targetKind, targetBankNames });
      if (byLast4.length > 1 && isImportUnionPayDebitTailSourceHint(raw)) {
        const paymentSource = pickUnionPayDebitSource(byLast4);
        if (paymentSource) return result(paymentSource, [], { targetKind, targetBankNames });
      }
      if (byLast4.length > 1 && isImportPaymentTailSourceHint(raw)) {
        const paymentSource = pickPaymentTailSource(byLast4);
        if (paymentSource) return result(paymentSource, [], { targetKind, targetBankNames });
      }
      if (byLast4.length > 1 && !targetKind && isBareLast4Hint(raw)) {
        const paymentSource = pickPaymentTailSource(byLast4);
        if (paymentSource) return result(paymentSource, [], { targetKind, targetBankNames });
      }
      // 写了机构名 + 尾号、没写卡种（银行流水里的「付斌·招行·2758」）时，同机构同尾号
      // 可能同时命中借记卡和名字里带同尾号的投资账户（「开放基金2758」）：按付款账户
      // 优先级（借记卡 > 现金 > 电子钱包 > … > 投资）定案，避免对手账户变成歧义。
      if (byLast4.length > 1 && !targetKind && targetBankKeys.length > 0) {
        const paymentSource = pickPaymentTailSource(byLast4);
        if (paymentSource) return result(paymentSource, [], { targetKind, targetBankNames });
      }
      if (byLast4.length > 1) return result(null, byLast4, { targetKind, targetBankNames });
    }

    const alipayBalanceProduct = pickAlipayBalanceProduct(raw, effectiveOwnerKeys);
    if (alipayBalanceProduct) return result(alipayBalanceProduct, [], { targetKind, targetBankNames });

    const uniqueThirdPartyPaymentProduct = pickUniqueThirdPartyPaymentProduct(raw, effectiveOwnerKeys);
    if (uniqueThirdPartyPaymentProduct) {
      return result(uniqueThirdPartyPaymentProduct, [], { targetKind, targetBankNames });
    }

    if (targetKind && targetBankKeys.length > 0) {
      const byBankAndKind = activeFirst(indexed.filter((item) => {
        if (item.account.kind !== targetKind) return false;
        if (!hasCompatibleLast4(item, last4)) return false;
        if (!ownerKeyMatches(item, effectiveOwnerKeys)) return false;
        return bankKeyMatches(item, targetBankKeys);
      }));
      if (byBankAndKind.length === 1) return result(byBankAndKind[0].account, [], { targetKind, targetBankNames });
      if (byBankAndKind.length > 1) return result(null, byBankAndKind, { targetKind, targetBankNames });
    }

    for (const targetKey of targetKeys) {
      // 纯所有人名两边都不参与"互相包含"匹配：它只能收窄，不能识别账户。
      if (ownerOnlyKeys.has(targetKey)) continue;
      const partialMatches = indexed.filter((item) => {
        if (rawHasYuebao && !item.keys.some((key) => key.includes(yuebaoRawKey))) return false;
        // 「X的往来款」不许被包含匹配吞到泛名/他人的结算账户上（账户名「往来款」
        // 会包含在「李明月的往来款」里）。往来对象信息未加载时无从判断，保持旧口径。
        if (settlementPersonKey && item.account.Counterparty !== undefined &&
          (item.account.kind === "settlement" || item.account.kind === "loan") &&
          !settlementAccountMatchesPerson(item, settlementPersonKey)) {
          return false;
        }
        return item.keys.some((key) =>
          key.length >= 3 &&
          !ownerOnlyKeys.has(key) &&
          (targetKey.includes(key) || key.includes(targetKey)),
        );
      });

      const compatiblePartialMatches = activeFirst(partialMatches.filter((item) => {
        if (!hasCompatibleLast4(item, last4)) return false;
        if (targetKind && item.account.kind && item.account.kind !== targetKind) return false;
        if (targetBankKeys.length > 0 && !bankKeyMatches(item, targetBankKeys)) return false;
        if (!ownerKeyMatches(item, effectiveOwnerKeys)) return false;
        return true;
      }), false);
      if (compatiblePartialMatches.length === 1) {
        return result(compatiblePartialMatches[0].account, [], { targetKind, targetBankNames });
      }
      if (compatiblePartialMatches.length > 1) {
        const narrowed = pickUnique(compatiblePartialMatches, { last4, targetKind, targetBankKeys, targetOwnerKeys: effectiveOwnerKeys });
        if (narrowed) return result(narrowed, [], { targetKind, targetBankNames });
        return result(null, compatiblePartialMatches, { targetKind, targetBankNames });
      }
    }

    return result(null, [], { targetKind, targetBankNames });
  }

  return (accountName: string | undefined): ImportAccountMatchResult<T> => {
    const matched = matchAccount(accountName);
    if (matched.account || !contextOwnerKey || matched.ambiguousAccounts.length < 2) return matched;
    // 文本自己写了所有人时以文本为准（它已经在匹配阶段被用作收窄条件）。
    if (inferTargetOwnerKeys(String(accountName ?? "")).length > 0) return matched;
    const sameOwner = matched.ambiguousAccounts.filter((account) =>
      accountOwnerKeys(account).includes(contextOwnerKey),
    );
    if (sameOwner.length === 0) return matched;
    if (sameOwner.length === 1) return { ...matched, account: sameOwner[0], ambiguousAccounts: [] };
    // 同一所有人下仍有多个：只保留这些候选，提示里不再混入别人的账户。
    return { ...matched, ambiguousAccounts: sameOwner };
  };
}

export function createImportAccountMatcher<T extends ImportAccountMatchSource>(
  accounts: T[],
  context: ImportAccountMatchContext = {},
): (accountName: string | undefined) => ImportAccountMatchResult<T> {
  const cacheable = Array.isArray(accounts) && !String(context.ownerName ?? "").trim();
  if (cacheable) {
    const cached = importAccountMatcherCache.get(accounts);
    if (cached) return cached as (accountName: string | undefined) => ImportAccountMatchResult<T>;
  }
  const matcher = buildImportAccountMatcher(accounts, context);
  if (cacheable) {
    importAccountMatcherCache.set(
      accounts,
      matcher as (accountName: string | undefined) => ImportAccountMatchResult<ImportAccountMatchSource>,
    );
  }
  return matcher;
}

export function createImportAccountResolver<T extends ImportAccountMatchSource>(accounts: T[]) {
  const matchImportAccount = createImportAccountMatcher(accounts);
  return (accountName: string | undefined): T | null => {
    return matchImportAccount(accountName).account;
  };
}

export function resolveImportAccountFromList<T extends ImportAccountMatchSource>(
  accountName: string | undefined,
  accounts: T[],
): T | null {
  return createImportAccountResolver(accounts)(accountName);
}

/**
 * 导入解析的最后一道兜底：账户名片段出现在导入文本里（或反过来）。
 *
 * 只认**唯一且具体**的命中：
 * - 跳过「机构名 / 机构+类型」这类泛化键（「支付宝」「支付宝投资账户」）——
 *   它们不包含账户自身的名字，任何以机构名开头的未识别文本都会被第一个
 *   同机构账户吞掉；
 * - 多个账户命中时不猜，留给用户在预览里选。
 *
 * 旧实现是「谁先命中就返回谁」：支付宝账单里的「张四支付宝基金」被同机构
 * 第一个投资账户「理财账户1100」匹配走，交易就记到了错误的账户上。
 */
export function findSoleFallbackImportAccount<T extends ImportAccountMatchSource>(
  accountName: string | undefined,
  accounts: readonly T[],
): T | null {
  const targetKey = normalizeImportAccountMatchKey(accountName);
  if (targetKey.length < 3) return null;

  const hits = new Map<string, T>();
  for (const account of accounts) {
    const specificKeys = [account.name, ...(account.AccountAlias?.map((alias) => alias.alias) ?? [])]
      .map((value) => normalizeImportAccountMatchKey(value))
      .filter((key) => key.length >= 3);
    if (specificKeys.length === 0) continue;
    // 候选键必须由账户自身的名字/别名派生（含它），纯机构键「支付宝」不算：
    // 否则「张四支付宝基金」会被「墨支付宝基金」的机构前缀撞上。
    const isSpecificKey = (key: string) => specificKeys.some((specific) => key.includes(specific));
    const matched = buildImportAccountCandidates(account)
      .map((candidate) => normalizeImportAccountMatchKey(candidate))
      .filter((key) => key.length >= 3 && isSpecificKey(key))
      .some((key) => targetKey.includes(key) || key.includes(targetKey));
    if (matched) hits.set(account.id, account);
  }

  return hits.size === 1 ? Array.from(hits.values())[0] : null;
}

function inferAccountKind(value: string): ImportAccountKind | null {
  const key = normalizeImportAccountMatchKey(value);
  for (const item of ACCOUNT_KIND_ALIASES) {
    if (item.aliases.some((alias) => key.includes(normalizeImportAccountMatchKey(alias)))) return item.kind;
  }
  return null;
}

function inferBankNames(value: string) {
  const key = normalizeImportAccountMatchKey(value);
  const names = new Set<string>();
  for (const item of BANK_ALIASES) {
    const variants = [item.canonical, ...item.aliases];
    if (variants.some((variant) => key.includes(normalizeImportAccountMatchKey(variant)))) {
      for (const variant of variants) names.add(variant);
    }
  }
  return Array.from(names);
}

export function expandImportBankName(value: string) {
  const key = normalizeImportAccountMatchKey(value);
  const names = new Set<string>();
  if (value.trim()) names.add(value.trim());
  for (const item of BANK_ALIASES) {
    const variants = [item.canonical, ...item.aliases];
    if (variants.some((variant) => key.includes(normalizeImportAccountMatchKey(variant)))) {
      for (const variant of variants) names.add(variant);
    }
  }
  return Array.from(names);
}

function expandBankName(value: string) {
  return expandImportBankName(value);
}

function stripAccountKindSeparatorWords(value: string) {
  const names = new Set<string>();
  for (const word of ACCOUNT_KIND_SEPARATOR_WORDS) {
    const normalizedWord = normalizeImportAccountMatchKey(word);
    const key = normalizeImportAccountMatchKey(value);
    if (!normalizedWord || !key.includes(normalizedWord)) continue;
    const next = value.replaceAll(word, "").trim();
    if (next) names.add(next);
  }
  return Array.from(names);
}

function expandImportAccountName(value: string) {
  const trimmed = value.trim();
  const withoutScheduleSuffix = stripImportAccountScheduleSuffix(trimmed);
  const names = new Set<string>([trimmed]);
  if (withoutScheduleSuffix && withoutScheduleSuffix !== trimmed) names.add(withoutScheduleSuffix);
  const last4 = extractImportAccountLast4(value);
  const kinds = new Set<string>();
  const banks = inferBankNames(value);
  const kind = inferAccountKind(value);
  if (kind === "bank_credit") kinds.add("信用卡");
  if (kind === "bank_debit") {
    kinds.add("储蓄卡");
    kinds.add("借记卡");
  }
  if (kind === "ewallet") {
    kinds.add("电子钱包");
    kinds.add("钱包");
  }
  if (kind === "cash") kinds.add("现金");
  if (kind === "investment") {
    kinds.add("投资账户");
    // 导出/模板身份串的尾缀是 kindLabel("investment") = 「投资」，必须一并剥掉。
    kinds.add("投资");
  }
  if (kind === "deposit") kinds.add("存款");
  if (kind === "insurance") kinds.add("保险");
  if (kind === "loan") kinds.add("贷款");
  if (kind === "settlement") kinds.add("往来款");

  for (const kindName of kinds) {
    const normalizedKindName = normalizeImportAccountMatchKey(kindName);
    const withoutKind = Array.from(names)
      .map((name) => name.trim())
      .filter(Boolean)
      .map((name) => ({ name, key: normalizeImportAccountMatchKey(name) }))
      .filter((item) => item.key.endsWith(normalizedKindName))
      .map((item) => item.name.slice(0, Math.max(0, item.name.length - kindName.length)).trim());
    for (const name of withoutKind) {
      if (name) names.add(name);
    }
  }

  for (const bank of banks) {
    names.add(bank);
    for (const cardKind of kinds) {
      names.add(`${bank}${cardKind}`);
      if (last4) {
        names.add(`${bank}${cardKind}${last4}`);
        names.add(`${bank}${cardKind}(${last4})`);
      }
    }
  }

  for (const name of [...names]) {
    for (const stripped of stripAccountKindSeparatorWords(name)) names.add(stripped);
  }

  return Array.from(names).filter(Boolean);
}
