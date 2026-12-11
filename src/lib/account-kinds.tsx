export type I18nT = (key: string, params?: Record<string, string | number>) => string;

// Catalog keys for account-kind labels; keep in sync with the account.kind.* entries in i18n-core.ts.
const KIND_LABEL_KEYS: Record<string, string> = {
  cash: "account.kind.cash",
  bank_debit: "account.kind.bank_debit",
  bank_credit: "account.kind.bank_credit",
  ewallet: "account.kind.ewallet",
  deposit: "account.kind.deposit",
  investment: "account.kind.investment",
  fixed_asset: "account.kind.fixed_asset",
  settlement: "account.kind.settlement",
  loan: "account.kind.loan",
  insurance: "account.kind.insurance",
  other: "account.kind.other",
  // 历史别名（库里从未存在该 kind，Postgres 枚举 AccountKind 无此值）：仅防御旧库脏数据，
  // 统一按「借记卡」显示。储蓄卡与借记卡是同一个类型，别当成两种账户。
  bank_savings: "account.kind.bank_debit",
};

// Legacy account-kind labels kept as data for callers without a `t` function
// (server pages and shared libs). New code should pass `t` to kindLabel().
const KIND_LABEL_FALLBACK: Record<string, string> = {
  cash: "现金",
  bank_debit: "借记卡",
  bank_credit: "信用卡",
  ewallet: "电子钱包",
  deposit: "存款",
  investment: "投资",
  fixed_asset: "固定资产",
  settlement: "往来款",
  loan: "贷款",
  insurance: "保险",
  other: "其他",
  bank_savings: "借记卡",
};

export function kindLabel(k: string, t?: I18nT): string {
  const key = KIND_LABEL_KEYS[k];
  if (t && key) return t(key);
  return KIND_LABEL_FALLBACK[k] || k;
}

// Catalog keys for investment-product-category labels; keep in sync with the
// investment.product.* entries in i18n-core.ts.
const INVEST_PRODUCT_TYPE_LABEL_KEYS: Record<string, string> = {
  fund: "investment.product.fund",
  money: "investment.product.money",
  wealth: "investment.product.wealth",
  advisor: "investment.product.advisor",
  bond: "investment.product.bond",
  metal: "investment.product.metal",
  stock: "investment.product.stock",
  exchange_fund: "investment.product.exchange_fund",
  property: "investment.product.property",
  deposit: "investment.product.deposit",
};

// Legacy investment-product-category labels as fallback data for callers
// without a `t` function (server pages and shared libs).
const INVEST_PRODUCT_TYPE_LABEL_FALLBACK: Record<string, string> = {
  fund: "开放式基金",
  money: "货币基金",
  wealth: "银行理财",
  advisor: "投顾组合",
  bond: "债券",
  metal: "贵金属",
  stock: "股票",
  exchange_fund: "场内基金",
  property: "固定资产",
  deposit: "定期存款",
};

export function investProductTypeLabel(p: string | null, t?: I18nT): string {
  const key = INVEST_PRODUCT_TYPE_LABEL_KEYS[p ?? ""];
  if (t && key) return t(key);
  return INVEST_PRODUCT_TYPE_LABEL_FALLBACK[p ?? ""] ?? t?.("account.kind.investment") ?? "投资";
}

type AccountFilterGroupSource = {
  kind?: string | null;
  investProductType?: string | null;
};

const INVEST_PRODUCT_TYPE_GROUP_PREFIX = "__ipt__";

/**
 * Grouping key for account filter pickers (statistics/report account menu and
 * the scheduled-task account filter). Investment accounts group by product
 * category (fund/wealth/stock/property/...), everything else by account kind.
 * Shared so every picker shows the same group headers.
 */
export function accountFilterGroupKey(account: AccountFilterGroupSource): string {
  if (account.kind === "investment" && account.investProductType) {
    return `${INVEST_PRODUCT_TYPE_GROUP_PREFIX}${account.investProductType}`;
  }
  return account.kind ?? "other";
}

export function accountFilterGroupLabel(type: string, t?: I18nT): string {
  if (type.startsWith(INVEST_PRODUCT_TYPE_GROUP_PREFIX)) {
    return investProductTypeLabel(type.slice(INVEST_PRODUCT_TYPE_GROUP_PREFIX.length), t);
  }
  return kindLabel(type, t);
}

export type AccountTypeSearchSource = {
  kind?: string | null;
  investProductType?: string | null;
};

/**
 * 账户筛选输入器用的「类型词」（表格表头筛选、账户搜索等）。
 *
 * 词只按该账户自己的类型精确生成，不把整份词表拼给每个账户：输入「信用卡」
 * 命中所有 bank_credit 账户，不会让名字里恰好写着信用卡的借记卡账户多出命中。
 * 中文兜底与当前界面语言一起给出，切换语言后两种写法都能搜到。
 */
export function accountTypeSearchText(source: AccountTypeSearchSource, t?: I18nT): string {
  const rawKind = source.kind?.trim() ?? "";
  // 侧边栏等视图会把 investment 细化成 investment_stock，还原大类后才能同时
  // 命中「投资」和产品类别「股票」；只有产品类型没有 kind 时也按投资账户处理。
  const baseKind = rawKind
    ? (rawKind === "investment" || rawKind.startsWith("investment_") ? "investment" : rawKind)
    : (source.investProductType ? "investment" : "");
  const groupKey = accountFilterGroupKey({
    kind: baseKind,
    investProductType: source.investProductType ?? null,
  });
  const terms = new Set<string>();
  if (baseKind) {
    terms.add(kindLabel(baseKind));
    if (t) terms.add(kindLabel(baseKind, t));
  }
  terms.add(accountFilterGroupLabel(groupKey));
  if (t) terms.add(accountFilterGroupLabel(groupKey, t));
  return Array.from(terms).filter(Boolean).join(" ");
}

export function kindColor(k: string): string {
  if (k === "bank_credit") return "bg-amber-50 text-amber-700 border-amber-200";
  if (k === "bank_debit") return "bg-slate-50 text-slate-700 border-slate-200";
  if (k === "ewallet") return "bg-blue-50 text-blue-700 border-blue-200";
  if (k === "cash") return "bg-emerald-50 text-emerald-700 border-emerald-200";
  if (k === "deposit") return "bg-cyan-50 text-cyan-700 border-cyan-200";
  if (k === "investment") return "bg-purple-50 text-purple-700 border-purple-200";
  if (k === "fixed_asset") return "bg-orange-50 text-orange-700 border-orange-200";
  if (k === "loan" || k === "settlement") return "bg-red-50 text-red-700 border-red-200";
  if (k === "insurance") return "bg-indigo-50 text-indigo-700 border-indigo-200";
  return "bg-slate-50 text-slate-700 border-slate-200";
}


export function kindIconName(k: string): string {
  if (k === "bank_credit") return "credit-card";
  if (k === "bank_debit") return "landmark";
  if (k === "ewallet") return "wallet";
  if (k === "cash") return "banknote";
  if (k === "deposit") return "piggy-bank";
  if (k === "investment") return "piggy-bank";
  if (k === "fixed_asset") return "building-2";
  if (k === "loan" || k === "settlement") return "hand-coins";
  if (k === "insurance") return "shield";
  return "building-2";
}

// ⚠️ 类型 → 文案键的**唯一来源**。新增类型只改这张表：
// 下拉选项用 institutionTypeOptions() 生成、取文案用 institutionTypeLabel()，禁止各处再手抄一份
// （历史上抄了 5 份，AccountBatchImportButton 那份就漏了 merchant，导致新类型显示成「往来组织」）。
export const INSTITUTION_TYPE_VALUES = [
  "family_member",
  "person",
  "organization",
  "merchant",
  "bank",
  "insurance",
  "brokerage",
  "fund_company",
  "payment",
  "provident_fund",
  "lender",
  "other",
] as const;

const INSTITUTION_TYPE_LABEL_KEYS: Record<string, string> = {
  family_member: "institution.type.family_member",
  person: "institution.type.person",
  organization: "institution.type.organization",
  merchant: "institution.type.merchant",
  bank: "institution.type.bank",
  insurance: "institution.type.insurance",
  brokerage: "institution.type.brokerage",
  fund_company: "institution.type.fund_company",
  payment: "institution.type.payment",
  provident_fund: "institution.type.provident_fund",
  lender: "institution.type.lender",
  other: "institution.type.other",
};

// Legacy institution-type labels kept as data for callers without a `t` function.
const INSTITUTION_TYPE_LABEL_FALLBACK: Record<string, string> = {
  family_member: "家庭成员",
  person: "往来人员",
  organization: "往来组织",
  bank: "银行",
  insurance: "保险公司",
  brokerage: "证券",
  fund_company: "Fund Company",
  payment: "第三方支付",
  provident_fund: "公积金中心",
  merchant: "常用商户",
  lender: "放款机构",
  other: "其他",
};

/** 类型 → 下拉选项（{ value, labelKey }）。传 values 可只取子集，顺序按传入顺序。 */
export function institutionTypeOptions(values?: readonly string[]): Array<{ value: string; labelKey: string }> {
  const list = values ?? INSTITUTION_TYPE_VALUES;
  return list.map((value) => ({ value, labelKey: INSTITUTION_TYPE_LABEL_KEYS[value] ?? INSTITUTION_TYPE_LABEL_KEYS.other }));
}

/** 类型是否属于给定子集（子集一律引用本文件的常量，禁止各处再手抄）。 */
export function isInstitutionTypeOf(type: string | null | undefined, values: readonly string[]): boolean {
  return (values as readonly string[]).includes(type ?? "");
}

/** 通用「机构」表单可选的类型（设置→机构、EntityCreateForm 默认机构类型下拉）：金融/支付/公积金/其他，不含往来人员等非机构类型。 */
export const FINANCIAL_INSTITUTION_TYPE_VALUES = [
  "bank",
  "provident_fund",
  "insurance",
  "brokerage",
  "fund_company",
  "payment",
  "other",
] as const;

/** 贷款弹窗的「贷款机构」子集：银行 + 公积金中心 + 往来款（legacy）。不含基金公司/证券等投资类机构。 */
export const LOAN_DIALOG_INSTITUTION_TYPE_VALUES = ["bank", "provident_fund", "lender"] as const;

/** 贷款账户（kind=loan）允许挂的机构类型（账户层规则，比贷款弹窗多 payment/other）。 */
export const LOAN_ACCOUNT_INSTITUTION_TYPE_VALUES = ["bank", "provident_fund", "payment", "other"] as const;

/**
 * 电子钱包账户（kind=ewallet）允许挂的机构类型。
 * 2026-11-15 用户裁定放开：电子钱包不一定开在第三方支付，银行钱包、基金公司现金宝、
 * 券商余额理财都能记成钱包，因此不再只认 payment。顺序保持 payment 在首位（最常见的钱包形态，
 * 新增机构的默认类型也取它）。不含家庭/往来对象类与公积金中心/放款机构。
 */
export const EWALLET_INSTITUTION_TYPE_VALUES = [
  "payment",
  "bank",
  "fund_company",
  "brokerage",
  "insurance",
  "other",
] as const;

/** 负债页「来自机构」来源子集：贷款机构 + 可挂往来款的组织类。 */
export const LENDER_INSTITUTION_TYPE_VALUES = ["bank", "provident_fund", "lender", "organization", "other"] as const;

/** 往来对象类型的子集（同一张表派生，别再手抄）。 */
export const COUNTERPARTY_TYPE_VALUES = ["person", "organization", "merchant"] as const;
export const COUNTERPARTY_TYPE_OPTIONS = institutionTypeOptions(COUNTERPARTY_TYPE_VALUES);

/**
 * 能当「往来款对象」的类型：**不含常用商户**（用户定版）。
 * 所有「往来对象」下拉/列表都必须用它过滤，禁止各处再写 `!== "merchant"`（黑名单会漏 company 这类非法类型）。
 */
const SETTLEMENT_COUNTERPARTY_TYPE_VALUES = ["person", "organization"] as const;
export function isSettlementCounterpartyType(type: string | null | undefined): boolean {
  return (SETTLEMENT_COUNTERPARTY_TYPE_VALUES as readonly string[]).includes(type ?? "");
}

/**
 * 类型 → 展示文案的唯一入口。`t` 必传：不传会掉到只含中文的兜底表，
 * 英文/日文界面就会串成中文（历史 bug）。
 */
export function institutionTypeLabel(type: string | null | undefined, t: I18nT): string {
  const key = INSTITUTION_TYPE_LABEL_KEYS[type ?? "other"];
  // 运行时容错：`t` 可能是 undefined（热更新时新旧模块混用、或调用方漏传）——
  // 这种情况下掉到中文兜底表，**绝不抛错**（曾因直接调用导致整页崩）。
  if (typeof t === "function" && key) return t(key);
  return INSTITUTION_TYPE_LABEL_FALLBACK[type ?? "other"] ?? type ?? INSTITUTION_TYPE_LABEL_FALLBACK.other;
}


/** 「未打标签」账户在选择器里的哨兵值（真实标签是自由文本，不会等于它）。 */
export const UNGROUPED_GROUP_KEY = "__ungrouped__";

/**
 * 账户「自定义分组」键：`Account.accountGroup` 自由文本标签（如「日常现金」
 * 「孩子教育」），空 = 未分组。与 `accountFilterGroupKey`（按账户类型）以及
 * `AccountGroup`（归属人分组）是三个不同概念，别混用。
 *
 * 放这里（而不是 `AccountScopeFilter`）是因为那个文件带 `"use client"`，
 * 从它导出函数会让服务端组件拿到 client reference，调用时直接报错。
 */
export function accountCustomGroupKey(account: { accountGroup?: string | null }): string {
  const name = account.accountGroup?.trim() ?? "";
  return name || UNGROUPED_GROUP_KEY;
}

export const kindOrder: string[] = [
  "cash",
  "bank_debit",
  "bank_credit",
  "ewallet",
  "deposit",
  "investment",
  "fixed_asset",
  "insurance",
  "settlement",
  "loan",
  "other",
];
