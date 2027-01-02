import { isLoanOrSettlementAccountKind } from "@/lib/liability";
import { resolveLoanTypeValue, type LoanTypeValue } from "@/lib/loan-type";
import { isFixedAssetAccountLike } from "@/lib/fixed-asset";

export { isLiabilityAccountKind, isLoanOrSettlementAccountKind } from "@/lib/liability";

export type AccountKindLike = {
  kind?: string | null;
  investProductType?: string | null;
  liabilityDirection?: string | null;
  isConsumerLoan?: boolean | null;
  loanType?: string | null;
  institutionType?: string | null;
  /** 多币种父账户（聚合账户）：只统计、不能记账，任何落账候选都必须排除。 */
  isAggregate?: boolean | null;
  Institution?: { type?: string | null; name?: string | null; shortName?: string | null } | null;
};

type CashTargetOperation = "transfer" | "investment" | "wealth" | "deposit" | "liability";

type InvestmentAccountView = "investfund" | "investmoney" | "investwealth" | "investbond" | "investstock" | "investexchange" | "investproperty" | "detail";

/**
 * Fund/cash family kinds that may still change among themselves after an
 * account already has active records. Cross-family changes stay locked.
 */
const FUND_CASH_ACCOUNT_KINDS = [
  "bank_debit",
  "cash",
  "ewallet",
  "settlement",
  "bank_credit",
  "other",
] as const;

type FundCashAccountKind = (typeof FUND_CASH_ACCOUNT_KINDS)[number];

function isFundCashAccountKind(kind: string | null | undefined): kind is FundCashAccountKind {
  return FUND_CASH_ACCOUNT_KINDS.includes(String(kind ?? "") as FundCashAccountKind);
}

/**
 * 多币种父/子层级允许资金账户与信用卡：现金、借记卡、电子钱包、信用卡
 * （2026-12-21 用户裁定：信用卡可以勾选「多币种信用卡」，首次非本币消费/转入时懒升级）。
 * 存款、投资/基金/股票持仓、固定资产、贷款、往来款、保险都不允许挂上级或不设上级。
 */
const MULTI_CURRENCY_HIERARCHY_KINDS = ["cash", "bank_debit", "ewallet", "bank_credit"] as const;

export function supportsMultiCurrencyHierarchy(kind: string | null | undefined): boolean {
  return (MULTI_CURRENCY_HIERARCHY_KINDS as readonly string[]).includes(String(kind ?? ""));
}

/**
 * 账户设置页面里手动设置「上级账户 / 多币种父账户」的候选范围。
 * 2026-12-22 用户裁定取消父账户这种手动设置，UI 不再提供入口；保留导出只为兼容旧调用点。
 */
export function supportsManualMultiCurrencyHierarchy(kind: string | null | undefined): boolean {
  const normalized = String(kind ?? "");
  return normalized !== "bank_credit" && supportsMultiCurrencyHierarchy(normalized);
}

/**
 * 默认开启多币种的账户类型（2026-12-22 用户裁定）：
 * 只有现金账户（cash）和信用卡（bank_credit）默认全币种，其他账户默认本币。
 */
export function defaultsToMultiCurrency(kind: string | null | undefined): boolean {
  const normalized = String(kind ?? "");
  return normalized === "cash" || normalized === "bank_credit";
}

/** 新建账户时未显式传 allowForeignCurrency 的默认值。 */
export function defaultAllowForeignCurrency(kind: string | null | undefined): boolean {
  return supportsMultiCurrencyHierarchy(kind) && defaultsToMultiCurrency(kind);
}

export function canChangeAccountKindWithRecords(
  fromKind: string | null | undefined,
  toKind: string | null | undefined,
) {
  const from = normalizeUserFacingAccountKind(fromKind);
  const to = normalizeUserFacingAccountKind(toKind);
  if (!from || !to || from === to) return true;
  return isFundCashAccountKind(from) && isFundCashAccountKind(to);
}

/**
 * Map stored or requested account identity to the kind the UI shows.
 * Legacy deposit (`investment` + `deposit`) and fixed assets
 * (`investment` + `property`, or `fixed_asset`) compare as `deposit` /
 * `fixed_asset` so unchanged saves do not look like a type change.
 */
export function normalizeUserFacingAccountKind(
  account: Pick<AccountKindLike, "kind" | "investProductType"> | string | null | undefined,
): string {
  if (account == null) return "";
  if (typeof account === "string") {
    const kind = account.trim();
    if (kind === "fixed_asset") return "fixed_asset";
    if (kind === "deposit") return "deposit";
    return kind;
  }
  if (isFixedAssetAccountLike(account)) return "fixed_asset";
  if (isDepositAccount(account)) return "deposit";
  return String(account.kind ?? "").trim();
}

export function resolveRequestedUserFacingAccountKind(params: {
  existing: Pick<AccountKindLike, "kind" | "investProductType">;
  requestedKind?: string | null;
  requestedInvestProductType?: string | null;
}): string {
  const requestedKind = params.requestedKind == null ? "" : String(params.requestedKind).trim();
  if (!requestedKind) return normalizeUserFacingAccountKind(params.existing);
  const requestedInvestProductType = params.requestedInvestProductType == null
    ? params.existing.investProductType
    : String(params.requestedInvestProductType).trim() || null;
  return normalizeUserFacingAccountKind({
    kind: requestedKind,
    investProductType: requestedInvestProductType,
  });
}

export function accountKindOptionsForEdit(params: {
  currentKind: string | null | undefined;
  hasRecords: boolean;
  emptyAccountKinds: readonly string[];
}): { options: string[]; kindSelectDisabled: boolean } {
  const current = normalizeUserFacingAccountKind(params.currentKind);
  if (!params.hasRecords) {
    const options = [...params.emptyAccountKinds];
    if (current && !options.includes(current)) options.push(current);
    return { options, kindSelectDisabled: false };
  }
  if (isFundCashAccountKind(current)) {
    return { options: [...FUND_CASH_ACCOUNT_KINDS], kindSelectDisabled: false };
  }
  return { options: current ? [current] : [], kindSelectDisabled: true };
}

export function accountRecordLockErrorKey(code: string | null | undefined): string | null {
  if (code === "ACCOUNT_KIND_LOCKED") return "settings.accounts.kindLocked";
  if (code === "ACCOUNT_CURRENCY_LOCKED") return "settings.accounts.currencyLocked";
  if (code === "ACCOUNT_INVEST_TYPE_LOCKED") return "settings.accounts.investTypeLocked";
  return null;
}


export function isLegacyDepositAccount(account: AccountKindLike) {
  return account.kind === "investment" && account.investProductType === "deposit";
}

export function isDepositAccount(account: AccountKindLike | null | undefined) {
  if (!account) return false;
  return account.kind === "deposit" || isLegacyDepositAccount(account);
}

export function isPureInvestmentAccount(account: AccountKindLike) {
  return account.kind === "investment" && account.investProductType !== "deposit";
}

export function isFundLikeInvestmentAccount(account: AccountKindLike) {
  return isPureInvestmentAccount(account) && (account.investProductType === "fund" || account.investProductType === "money");
}

export function getInvestmentAccountView(account: Pick<AccountKindLike, "investProductType"> | null | undefined): InvestmentAccountView {
  if (account?.investProductType === "money") return "investmoney";
  // 债券有自己的视图（BondShell）：债券是「债单 + 票面利率 + 到期日 + 付息」模型，
  // 与基金的份额/净值模型不同，不复用 investwealth。
  if (account?.investProductType === "bond") return "investbond";
  // 投顾组合与理财共用理财视图（交易链路同构：份额 × 手动净值）。
  if (account?.investProductType === "wealth" || account?.investProductType === "advisor") return "investwealth";
  if (account?.investProductType === "stock") return "investstock";
  // 场内基金（ETF/LOF/封闭式/REITs）是「成交价 × 份额」的场内交易，与场外申赎无关，
  // 有自己的持仓/交易视图。
  if (account?.investProductType === "exchange_fund") return "investexchange";
  if (account?.investProductType === "property") return "investproperty";
  return "investfund";
}

export function isInsuranceAccount(account: AccountKindLike) {
  return account.kind === "insurance";
}

function isConsumerLoanAccount(account: AccountKindLike | null | undefined) {
  return account?.kind === "loan" && account.isConsumerLoan === true;
}

/**
 * Resolve the effective loan type for a loan account. Falls back to a derived
 * value from isConsumerLoan when loanType is not stored yet (legacy data).
 */
export function resolveLoanType(account: { kind?: string | null; isConsumerLoan?: boolean | null; loanType?: string | null } | null | undefined): LoanTypeValue | null {
  if (!account || account.kind !== "loan") return null;
  return resolveLoanTypeValue(account.loanType, account.isConsumerLoan);
}

export function isSpendableAccount(account: AccountKindLike | null | undefined) {
  return account?.kind === "cash" ||
    account?.kind === "bank_debit" ||
    account?.kind === "ewallet" ||
    account?.kind === "bank_credit" ||
    isConsumerLoanAccount(account);
}

/**
 * 账户能不能记账只看**账户类型**，不看所属机构（2026-12-13 用户裁定）。
 *
 * 券商/基金公司名下的现金、借记卡、电子钱包就是结算资金账户（券商的资金账户），
 * 它照样会结息、收分红、被扣费用，和银行借记卡在记账资格上没有差别；
 * 反过来，挂在银行名下的基金/股票持仓仍然是持仓账户，不能拿来做普通收支。
 *
 * 普通收入/支出（含明细改账户）允许落到的账户：现金、借记卡、电子钱包、信用卡。
 * 贷款、定期存款、基金/股票/理财持仓、保险账户仍不算。
 */
export function isIncomeExpensePostingAccount(account: AccountKindLike | null | undefined) {
  if (!account) return false;
  // 多币种父账户（聚合账户）自身没有明细、不能记账：明细只能落到它的子账户上。
  if (account.isAggregate === true) return false;
  if (account.kind === "loan") return false;
  // 保险账户只走保险专用记账窗口，不能作为普通收支账户。
  if (account.kind === "insurance") return false;
  if (isDepositAccount(account) || isPureInvestmentAccount(account)) return false;
  return true;
}

/**
 * 普通收支（收入/支出）能否落到该账户——创建、编辑、批量改挂共用这一条判定：
 * 普通账户（现金/借记卡/电子钱包/信用卡/往来款）放行；存款账户仅分类白名单内放行
 * （收入=存款利息/利息；支出=存款手续费/利息支出/手续费）；贷款、纯投资、保险、
 * 聚合父账户一律拒绝。
 */
export function isIncomeExpensePostingAllowed(
  account: AccountKindLike | null | undefined,
  categoryName: string | null | undefined,
  type: "income" | "expense",
) {
  if (isIncomeExpensePostingAccount(account)) return true;
  return isDepositAccount(account) && isDepositPostingCategoryAllowed(categoryName, type);
}

/**
 * 存款账户参与收支记账时的分类白名单（2026-09-18 用户口径）：
 * 收入侧只能「存款利息」（利息收入）；支出侧「存款手续费」「利息支出」。
 * 转账不受此限制——资金侧来回转账走 isTransferDropdownAccount 已放行。
 */
const DEPOSIT_POSTING_INCOME_CATEGORY_NAMES = ["存款利息", "利息"];
const DEPOSIT_POSTING_EXPENSE_CATEGORY_NAMES = ["存款手续费", "利息支出", "手续费"];

/** 收入/支出弹窗的落账账户候选：普通账户全放行，存款账户也放行（分类在提交时校验白名单）。 */
export function isIncomeExpensePostingOrDepositAccount(account: AccountKindLike | null | undefined) {
  if (!account) return false;
  // 父账户即便是存款类也不能记账：这里不能只靠 isIncomeExpensePostingAccount 挡。
  if (account.isAggregate === true) return false;
  if (isIncomeExpensePostingAccount(account)) return true;
  return isDepositAccount(account);
}

/** 已选分类是否满足存款账户的收支白名单（用于提交校验与下拉过滤）。 */
export function isDepositPostingCategoryAllowed(categoryName: string | null | undefined, type: "income" | "expense") {
  const name = String(categoryName ?? "").trim();
  if (!name) return false;
  const whitelist = type === "income" ? DEPOSIT_POSTING_INCOME_CATEGORY_NAMES : DEPOSIT_POSTING_EXPENSE_CATEGORY_NAMES;
  return whitelist.some((allowed) => name === allowed || name.endsWith(`.${allowed}`) || name.includes(allowed));
}

/**
 * 「全部收支」的现金账户（含信用卡）：现金、借记卡、电子钱包，以及信用卡。
 * 同样只看**账户类型**，不看机构——证券/基金公司的资金账户与银行借记卡一视同仁。
 * 不含贷款、往来款、存款、保险和持仓（kind=investment）。
 */
export function isCashLedgerAccount(account: AccountKindLike | null | undefined) {
  if (!account) return false;
  if (account.kind === "bank_credit") return true;
  return account.kind === "cash" || account.kind === "bank_debit" || account.kind === "ewallet";
}

/**
 * 保险记账的资金账户候选（2026-12-18 用户裁定「保费缴费的口径放开，资金账户和信用卡
 * 都可以甚至往来款也可以」）：现金、借记卡、电子钱包、信用卡、往来款。
 * 贷款、存款、保险和持仓账户不算；多币种父账户（聚合账户）不能记账。
 */
export function isInsuranceCashAccount(account: AccountKindLike | null | undefined) {
  if (!account) return false;
  if (account.isAggregate === true) return false;
  return account.kind === "cash" ||
    account.kind === "bank_debit" ||
    account.kind === "ewallet" ||
    account.kind === "bank_credit" ||
    account.kind === "settlement";
}

/**
 * 换汇账户候选（2026-12-27 用户裁定「放开到资金账户，不限借记卡」）：
 * 现金、借记卡、电子钱包——只看账户类型。信用卡、贷款、往来款、存款、持仓、保险
 * 都不参与换汇；同币种资金划转仍走普通转账。多币种父账户（聚合账户）自身不落账。
 */
export function isFxAccountKind(kind: string | null | undefined): boolean {
  return kind === "cash" || kind === "bank_debit" || kind === "ewallet";
}

export function isFxAccount(account: AccountKindLike | null | undefined): boolean {
  if (!account) return false;
  if (account.isAggregate === true) return false;
  return isFxAccountKind(account.kind);
}

/** 代付资金侧：普通资金账户（同样按类型）。贷款、往来款、存款、持仓都不算。 */
export function isAdvanceFundingAccount(account: AccountKindLike | null | undefined) {
  if (!isIncomeExpensePostingAccount(account)) return false;
  return !isLoanOrSettlementAccountKind(account?.kind);
}

/**
 * 转账账户候选（下拉 / 转账表单，2026-10-13 用户口径「允许资金账户向贷款账户输出资金」）：
 * **只排除纯投资账户**（基金/股票/理财/债券/固定资产）—— 它们有自己的视图与录入窗口，
 * 而且服务端对含纯投资账户的普通转账仍然拒绝；保险账户只走保险专用窗口，同样排除。
 *
 * **贷款账户放行**：用户要在转账里「转入贷款账户 = 还款」。两侧都是贷款（或贷款↔往来款）时
 * 服务端仍拒（`transaction-actions.ts` / `transactions/detail` 的 `settlementTransferNotAllowed`），
 * 前端 `TransactionFormModal` 也会先拦。桌面与移动端共用本谓词 —— 服务端既已允许，两端不该漂移。
 */
export function isTransferDropdownAccount(account: AccountKindLike | null | undefined) {
  if (!account) return false;
  // 落账账户不能是聚合父账户；多币种信用卡的父卡只在转账/还款下拉里作「一张卡」的代表
  // （见 isCreditCardAggregateAccount），由服务端按交易货币解析到币种子户落账。
  if (account.isAggregate === true) return false;
  // 保险账户只走保险专用记账窗口，不参与普通转账。
  if (account.kind === "insurance") return false;
  return !isPureInvestmentAccount(account);
}

/** 多币种信用卡的聚合父卡：侧边栏/账单视图都按「一张卡」呈现。 */
export function isCreditCardAggregateAccount(account: AccountKindLike | null | undefined): boolean {
  return Boolean(account && account.kind === "bank_credit" && account.isAggregate === true);
}

type CreditCardSelection = {
  kind?: string | null;
  parentId?: string | null;
  accountParentId?: string | null;
};

// SmartSelect uses parentId for the owner header, not the account hierarchy.
function creditCardParentId(account: CreditCardSelection) {
  if (account.kind !== "bank_credit") return null;
  return "accountParentId" in account ? account.accountParentId : account.parentId;
}

export function isCreditCardCurrencyChild(account: CreditCardSelection) {
  return Boolean(creditCardParentId(account));
}

export function creditCardSelectionId(account: CreditCardSelection & { id: string }) {
  return creditCardParentId(account) || account.id;
}

// Keep child metadata for old entries. Only the parent is selectable, never postable.
export function isIncomeExpenseOptionSourceAccount(account: AccountKindLike | null | undefined) {
  return isIncomeExpensePostingOrDepositAccount(account) || isCreditCardAggregateAccount(account);
}

export function isTransferOptionSourceAccount(account: AccountKindLike | null | undefined) {
  return isTransferDropdownAccount(account) || isCreditCardAggregateAccount(account);
}


export function getCashTargetOperation(account: AccountKindLike | null | undefined): CashTargetOperation {
  if (!account) return "transfer";
  if (isDepositAccount(account)) return "deposit";
  if (isPureInvestmentAccount(account)) {
    // Investment accounts (including stock) do not participate in normal transfers; they only use their dedicated entry windows
    // 债券/投顾账户与理财账户同样打开理财录入窗口（交易链路共用），表单内部再按类型分流。
    if (account.investProductType === "wealth" || account.investProductType === "advisor" || account.investProductType === "bond") return "wealth";
    return "investment";
  }
  if (isLoanOrSettlementAccountKind(account.kind)) return "liability";
  return "transfer";
}

export function isSpecialCashTargetAccount(account: AccountKindLike | null | undefined) {
  // 保险账户只走保险专用记账窗口，普通转账不接受它作为任何一侧。
  if (account?.kind === "insurance") return true;
  return getCashTargetOperation(account) !== "transfer";
}

export function accountParentErrorKey(code: string | undefined) {
  switch (code) {
    case "ACCOUNT_PARENT_NOT_FOUND": return "settings.accounts.parentError.notFound";
    case "ACCOUNT_PARENT_NOT_AGGREGATE": return "settings.accounts.parentError.notAggregate";
    case "ACCOUNT_PARENT_IS_AGGREGATE": return "settings.accounts.parentError.isAggregate";
    case "ACCOUNT_PARENT_SELF": return "settings.accounts.parentError.self";
    case "ACCOUNT_PARENT_CURRENCY_CONFLICT": return "settings.accounts.parentError.currencyConflict";
    case "ACCOUNT_PARENT_KIND_MISMATCH": return "settings.accounts.parentError.kindMismatch";
    case "ACCOUNT_HIERARCHY_KIND_NOT_ALLOWED": return "settings.accounts.parentError.kindNotAllowed";
    case "ACCOUNT_PARENT_KIND_NOT_ALLOWED": return "settings.accounts.parentError.kindNotAllowed";
    case "ACCOUNT_FOREIGN_CURRENCY_IN_USE": return "settings.accounts.parentError.foreignCurrencyInUse";
    default: return "";
  }
}
