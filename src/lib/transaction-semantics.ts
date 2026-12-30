import { BALANCE_INITIALIZATION_SOURCE, BALANCE_RECONCILE_SOURCE } from "@/lib/balance-reconcile";
import { toStatementMonth } from "@/lib/date-utils";
import { isLiabilityAccountKind, isLiabilityPrincipalAccount } from "@/lib/liability";

export { isLiabilityAccountKind };
export const ENTRY_ORIGIN_MANUAL = "manual" as const;
export const ENTRY_ORIGIN_AI_IMPORT = "ai_import" as const;
export const ENTRY_ORIGIN_EXCEL_IMPORT = "excel_import" as const;
export const ENTRY_ORIGIN_SCHEDULED_TASK = "scheduled_task" as const;
export const ENTRY_ORIGIN_EMAIL_IMPORT = "email_import" as const;

type CreditCardRepaymentLike = {
  readonly type?: string | null;
  readonly accountKind?: string | null;
  readonly toAccountKind?: string | null;
};

type StatementAccountLike = {
  readonly kind?: string | null;
  readonly billingDay?: number | null;
  readonly billingDayTxPeriod?: string | null;
};

const ENTRY_ORIGIN_VALUES = [
  ENTRY_ORIGIN_MANUAL,
  ENTRY_ORIGIN_AI_IMPORT,
  ENTRY_ORIGIN_EXCEL_IMPORT,
  ENTRY_ORIGIN_SCHEDULED_TASK,
  ENTRY_ORIGIN_EMAIL_IMPORT,
] as const;

type EntryOrigin = (typeof ENTRY_ORIGIN_VALUES)[number];

function isEntryOrigin(value: unknown): value is EntryOrigin {
  return ENTRY_ORIGIN_VALUES.includes(value as EntryOrigin);
}


export const TRANSACTION_SOURCE_MANUAL = "manual" as const;
export const TRANSACTION_SOURCE_INSURANCE = "insurance" as const;
const TRANSACTION_SOURCE_REGULAR_INVEST = "regular_invest" as const;
export const TRANSACTION_SOURCE_REGULAR_INVEST_REFUND = "regular_invest_refund" as const;
export const TRANSACTION_SOURCE_FUND_UNITS_RECONCILE = "fund_units_reconcile" as const;
/**
 * 货币基金每日收益结转（红利再投）写入的流水 source。
 *
 * 货基净值恒为 1，收益按监管口径只能红利再投：只增份额、没有现金流动，
 * 因此明细要显示成「收益结转」而不是「买入」，统计也不能算成新增投入。
 */
export const TRANSACTION_SOURCE_MONEY_INCOME = "money_fund_income" as const;
const TRANSACTION_SOURCE_SCHEDULED_TASK = "scheduled_task" as const;
/**
 * 债券执行器（买入/付息/赎回）写入的流水 source。
 * 与存款侧的 "deposit" 同构：由业务执行器写、不走通用 scheduled_task 分支，
 * 因此「计划任务」页统计「已执行次数」时必须按 source 单独匹配。
 */
export const TRANSACTION_SOURCE_BOND = "bond" as const;
/**
 * 贵金属提取实物（转固定资产/收藏品）写入的流水 source。
 *
 * 复用「赎回」子类型来减少克数与成本，但金额恰等于移出成本，已实现盈亏恒为 0；
 * 明细层据此把这一行显示成「提取实物」而不是「卖出」，固定资产侧也用它标记来源。
 */
export const TRANSACTION_SOURCE_METAL_EXTRACT = "metal_extract" as const;

export function isLicensedInsuranceEntry(entry: { source?: string | null; insuranceProductId?: string | null }) {
  return entry.source === TRANSACTION_SOURCE_INSURANCE || Boolean(entry.insuranceProductId);
}

export function isRegularInvestRefundEntry(entry: { source?: string | null; fundSubtype?: string | null }) {
  return entry.fundSubtype === "buy_failed" && entry.source === TRANSACTION_SOURCE_REGULAR_INVEST_REFUND;
}

/**
 * 买入退款的「资金腿」：钱从基金账户退回现金账户的那条流水。
 *
 * 独立基金交易里退款腿自己是一条 TxRecord（`accountId` = 基金账户，
 * `toAccountId` = 收款现金账户；历史上的单腿写法 `accountId` = 现金账户、
 * `toAccountId` = null 仍按同一口径读取），`fundSubtype` 有意留空、业务事实挂在
 * fund_transactions。
 * 部分退款时主业务行仍是 `buy`（只有整笔失败才落 `buy_failed`），所以不能只看
 * {@link isRegularInvestRefundEntry} 的 `buy_failed`：`source` 才是权威标记。
 *
 * ⚠️ 这类行的 `date` 就是「到账日期」、`amount` 就是退款金额，展示层如果把
 * FundTransaction 的买入口径（申请日 / 买入金额 / 现金→基金方向）套上去，
 * 资金侧就会把它显示成「又一笔申请日的买入」，退款当天反而看不到这笔收入。
 */
export function isFundBuyRefundCashLeg(entry: { source?: string | null; fundSubtype?: string | null }) {
  if (entry.source !== TRANSACTION_SOURCE_REGULAR_INVEST_REFUND) return false;
  return entry.fundSubtype == null || entry.fundSubtype === "buy_failed";
}

// Opening principal and synthetic balance targets are not period flows. A real
// transaction with a reconciledBalance lock still counts. Fund units have their own P&L rules.
export function isOpeningOrBalanceAdjustment(entry: { source?: string | null }) {
  return entry.source === "opening" || entry.source === BALANCE_INITIALIZATION_SOURCE || entry.source === BALANCE_RECONCILE_SOURCE;
}

export function isFundUnitsReconcileEntry(entry: { source?: string | null }) {
  return entry.source === TRANSACTION_SOURCE_FUND_UNITS_RECONCILE;
}


export function recordMatchesRegularInvestPlan(taskType: string | null | undefined, entry: { source?: string | null }) {
  if (taskType === "fund_regular_invest") return entry.source === TRANSACTION_SOURCE_REGULAR_INVEST;
  if (taskType === "insurance_premium") return entry.source === TRANSACTION_SOURCE_INSURANCE;
  // 存款到期/取息的记录由存款执行器写入，source 固定为 "deposit"（本金赎回与利息收入同源），
  // 不走通用 scheduled_task 分支；贷款/转账等其它系统任务仍按 scheduled_task 匹配。
  if (taskType === "deposit_maturity" || taskType === "deposit_interest_accrual" || taskType === "deposit_interest_payout") {
    return entry.source === "deposit";
  }
  // 债券到期/付息同构：由债券执行器写入，source 固定为 "bond"（付息的生息+取息两条同源）。
  // 债券「买入/赎回」虽然也是 source="bond"，但它们不带 regularInvestPlanId，
  // 不会进入按计划分组的统计，因此不会污染「已执行次数」。
  if (taskType === "bond_maturity" || taskType === "bond_interest_accrual" || taskType === "bond_interest_payout") {
    return entry.source === TRANSACTION_SOURCE_BOND;
  }
  // 贷款：自动扣款写 scheduled_task（资金账户 → 贷款账户），账单制只写 loan_bill（不动现金）。
  // 两者都是这个计划的执行产物，否则账单制贷款在计划任务页会显示成「从未执行过」。
  // 与 scheduled-task-executor 的 getScheduledTaskSourceFilter("loan_repayment") 保持同一口径。
  if (taskType === "loan_repayment") {
    return entry.source === TRANSACTION_SOURCE_SCHEDULED_TASK || entry.source === "loan_bill";
  }
  return entry.source === TRANSACTION_SOURCE_SCHEDULED_TASK;
}

export const CREDIT_CARD_REPAYMENT_BUSINESS_TYPE = "credit_card_repayment" as const;
export const CREDIT_CARD_REPAYMENT_CATEGORY_NAME = "信用卡还款" as const;
export type CreditCardRepaymentBusinessType = typeof CREDIT_CARD_REPAYMENT_BUSINESS_TYPE;

const REPAYMENT_SOURCE_ACCOUNT_KINDS = new Set(["cash", "bank_debit", "ewallet"]);
const REPAYMENT_IMPORT_SOURCE_ACCOUNT_KINDS = new Set(["bank_debit", "ewallet"]);

export function isCreditCardRepaymentBusinessType(value: unknown) {
  return value === CREDIT_CARD_REPAYMENT_BUSINESS_TYPE;
}

function isCreditCardRepaymentSourceAccountKind(kind: string | null | undefined) {
  return REPAYMENT_SOURCE_ACCOUNT_KINDS.has(kind ?? "");
}

export function isCreditCardRepaymentImportSourceAccountKind(kind: string | null | undefined) {
  return REPAYMENT_IMPORT_SOURCE_ACCOUNT_KINDS.has(kind ?? "");
}

export function isCreditCardRepaymentTargetAccountKind(kind: string | null | undefined) {
  return kind === "bank_credit";
}

export function isCreditCardRepaymentTransfer(entry: CreditCardRepaymentLike) {
  return (
    entry.type === "transfer" &&
    isCreditCardRepaymentSourceAccountKind(entry.accountKind) &&
    isCreditCardRepaymentTargetAccountKind(entry.toAccountKind)
  );
}

function statementMonthForBillSide(date: Date, account: StatementAccountLike | null | undefined) {
  if (!account?.billingDay) return null;
  if (account.kind !== "bank_credit" && account.kind !== "loan" && account.kind !== "settlement") return null;
  return toStatementMonth(date, account.billingDay, account.billingDayTxPeriod);
}

/**
 * Returns true for transfer records whose cash movement represents a liability-principal
 * flow (borrow/lend, repayment, collection) and should not be counted as income
 * or expense in cash-flow statistics.  These are:
 *   liability_borrow_in         — money I borrowed (principal enters my cash account)
 *   liability_financed_purchase — installment purchase (principal enters my cash account)
 *   liability_lend_out          — money I lent out (principal leaves my cash account)
 *   liability_collect_in        — money I borrowed / collected back (principal enters my cash account)
 *   liability_repay_out         — principal repaid to a creditor
 *   liability_prepay_out        — early repayment of principal
 *   scheduled_task         — scheduled repayment (same as liability_repay_out)
 *
 * Only the interest portion (handled separately via getBusinessResultStatisticItems)
 * should appear in income/expense statistics.
 *
 * ⚠️ 必须包含 `liability_borrow_in` / `liability_financed_purchase`：当 scope 排除负债账户时，
 * 这两种 source 的现金方向（现金账户 in、负债账户 out）会触发 `isToSelf && !isFromSelf`，
 * 本金会落入"收入来源"饼图。这是统计页与 API 端点都必须调用的过滤函数，
 * 任何漏配都会让借到的钱变成"收入"被错误呈现。
 */
/**
 * 以账户现状判断这笔转账是否仍构成负债活动。
 *
 * `source` 只记录写入时的业务语义（借出/收回/借入/还款）；账户被改成普通资金账户后，
 * 历史 `source` 不应再让该行按负债口径展示或统计。账户 kind 是账户当前属性的唯一权威。
 *
 * 返回 `null` 表示"两端都没有拿到账户 kind、无法判定"，由调用方维持原行为，避免信息缺失时
 * 静默改变统计口径。
 */
function isLiabilityActivityByAccount(
  entry: { accountKind?: string | null; toAccountKind?: string | null } | null | undefined,
) {
  if (!entry) return null;
  const sourceKind = entry.accountKind ?? null;
  const targetKind = entry.toAccountKind ?? null;
  if (!sourceKind && !targetKind) return null;
  return isLiabilityPrincipalAccount({ kind: sourceKind }) || isLiabilityPrincipalAccount({ kind: targetKind });
}

const LIABILITY_PRINCIPAL_SOURCES = new Set([
  "liability_borrow_in",
  "liability_financed_purchase",
  "liability_lend_out",
  "liability_collect_in",
  "liability_repay_out",
  "liability_prepay_out",
  "scheduled_task",
]);

function isLiabilityPrincipalSource(source?: string | null) {
  return LIABILITY_PRINCIPAL_SOURCES.has(source ?? "");
}

export function isLiabilityPrincipalTransfer(entry: {
  source?: string | null;
  accountKind?: string | null;
  toAccountKind?: string | null;
} | null | undefined) {
  const byAccount = isLiabilityActivityByAccount(entry);
  if (byAccount != null) return byAccount;
  return isLiabilityPrincipalSource(entry?.source);
}

/**
 * 资金统计收入/支出（含收入来源、支出来源饼图）应排除的负债本金现金流。
 *
 * 比 {@link isLiabilityPrincipalTransfer} 更严：只要账户一端当前是 loan/settlement，
 * 即便 source 不是 liability_*（手工/代付导入），本金也不进收入/支出。
 * 利息仍走 getBusinessResultStatisticItems，不在这里排除。
 *
 * ⚠️ 调用方必须用**全账本**账户 kind 表（含挂往来对象、已停用账户）。
 * 统计页筛选下拉会排除 `counterpartyId != null` 的往来款账户；若用那份列表
 * 建 kind 表，一端是资金账户、一端是往来款时 `isLiabilityActivityByAccount`
 * 会得到 false，本金被当成跨范围转账打进饼图。
 */
export function isLiabilityPrincipalCashFlow(entry: {
  source?: string | null;
  accountKind?: string | null;
  toAccountKind?: string | null;
} | null | undefined) {
  const byAccount = isLiabilityActivityByAccount(entry);
  if (byAccount != null) return byAccount;
  return isLiabilityPrincipalSource(entry?.source);
}

export function statementMonthForTransfer(
  date: Date,
  fromAccount: StatementAccountLike | null | undefined,
  toAccount: StatementAccountLike | null | undefined,
) {
  return statementMonthForBillSide(date, toAccount) ?? statementMonthForBillSide(date, fromAccount);
}
