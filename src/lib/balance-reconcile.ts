import { toNumber } from "@/lib/date-utils";

export const BALANCE_RECONCILE_SOURCE = "balance_reconcile";
export const BALANCE_INITIALIZATION_SOURCE = "initialization";

export const BALANCE_RECONCILE_TARGET_PREFIX = "balance_reconcile_target:";

type BalanceReconcileEntryLike = {
  source?: string | null;
  toNote?: string | null;
  /**
   * 历史字段，已不再参与余额锚点判定：对账锁定只写 `reconciledAt`，
   * 不钉住余额。保留在类型里只为兼容旧数据读取。
   */
  reconciledBalance?: unknown;
};

type AccountFlowEntryLike = BalanceReconcileEntryLike & {
  amount: unknown;
  principalAmount?: unknown;
  fundArrivalAmount?: unknown;
  toAccountId?: string | null;
  /** 券 / 包抵扣：到达账户那一行要把这部分算进金额（付款账户仍只记实付）。 */
  voucherAmount?: unknown;
};

/** 负债账户是转入方：还款/提前还款/借出。资金账户是转入方的收回/借入不能走本金。 */
const LIABILITY_ACCOUNT_RECEIVING_SOURCES = new Set([
  "liability_repay_out",
  "liability_prepay_out",
  "liability_lend_out",
  "scheduled_task",
]);

function isLiabilityAccountReceivingSide(entry: AccountFlowEntryLike, accountId?: string | null) {
  if (!accountId || entry.toAccountId !== accountId || entry.principalAmount == null) return false;
  const source = String(entry.source ?? "");
  // 收回/借入：toAccount 是资金账户，资金侧必须走本息合计（amount），不能用本金覆盖。
  if (source === "liability_collect_in" || source === "liability_borrow_in" || source === "liability_financed_purchase" || source === "reimbursement") {
    return false;
  }
  // 有明确负债 source 时，只有负债账户转入才用本金；无 source 的历史行沿用「转入方=本金」旧启发式。
  return !source || LIABILITY_ACCOUNT_RECEIVING_SOURCES.has(source);
}

export function encodeBalanceReconcileTarget(balance: number) {
  return `${BALANCE_RECONCILE_TARGET_PREFIX}${Number(balance).toFixed(2)}`;
}

export function getBalanceReconcileTarget(entry: BalanceReconcileEntryLike) {
  const raw = String(entry.toNote ?? "").trim();
  if (!raw.startsWith(BALANCE_RECONCILE_TARGET_PREFIX)) return null;
  const value = Number(raw.slice(BALANCE_RECONCILE_TARGET_PREFIX.length));
  return Number.isFinite(value) ? value : null;
}

/** 该行是否已对账锁定（不可删除 / 修改，编辑窗只读）。只认 `reconciledAt`。 */
export function isReconciledEntry(entry: { reconciledAt?: unknown }) {
  return entry.reconciledAt != null;
}

/**
 * 与服务端明细 SQL 的 `isAnchor` 判定保持一致（detail-page-query.ts）：
 * 来源必须是「余额校准」或「期初余额」，**并且**备注里带目标值。
 *
 * 对账锁定不再产生余额锚点（历史 `reconciledBalance` 也不再当作锚点）。
 * 只带备注前缀、来源不对的行，服务端不当锚点，客户端也不能当——否则本页余额
 * 重算会和服务端的窗口函数口径分叉，出现「前端一个数字、刷新后另一个数字」。
 */
export function getBalanceAnchorTarget(entry: BalanceReconcileEntryLike) {
  const source = String(entry.source ?? "");
  if (source !== BALANCE_RECONCILE_SOURCE && source !== BALANCE_INITIALIZATION_SOURCE) return null;
  return getBalanceReconcileTarget(entry);
}

/**
 * 「合成锚点」= 余额校准 / 期初余额行。
 *
 * 它代表「当天结束时的账户余额」，只有它才是当天最末一笔，排序时按 `isAnchor DESC`
 * 提前（与 SQL 的 `anchorRank` 同口径）。
 */
export function isSyntheticBalanceAnchor(entry: BalanceReconcileEntryLike) {
  const source = String(entry.source ?? "");
  if (source !== BALANCE_RECONCILE_SOURCE && source !== BALANCE_INITIALIZATION_SOURCE) return false;
  return getBalanceReconcileTarget(entry) != null;
}

function amountForAccount(entry: AccountFlowEntryLike, accountId?: string | null) {
  const amount = toNumber(entry.amount);
  if (isLiabilityAccountReceivingSide(entry, accountId)) return toNumber(entry.principalAmount);
  if (accountId && entry.toAccountId === accountId) {
    // 券 / 包抵扣（2026-12-03 用户口径）：资金账户只记实付（主交易 amount），
    // 资金到达账户这一笔要按含券包的全额体现。券包另有一条 source=voucher 的
    // 收入腿，折叠账户余额时那条腿不再单独累加（见 account-balance.ts），
    // 否则到达侧会多算一次。
    const base = Math.abs(toNumber(entry.fundArrivalAmount ?? amount));
    const voucher = Math.abs(toNumber(entry.voucherAmount ?? 0));
    return base + voucher;
  }
  return amount;
}

export function effectiveAmountForAccount(entry: AccountFlowEntryLike, accountId?: string | null) {
  const target = getBalanceReconcileTarget(entry);
  if (target != null) return 0;
  return amountForAccount(entry, accountId);
}

export function applyBalanceReconcileEntry(
  currentBalance: number,
  entry: AccountFlowEntryLike,
  accountId?: string | null,
) {
  // 只有余额校准 / 期初余额锚点行沿用备注前缀里的目标值；对账锁定行按普通流水累加。
  const target = getBalanceReconcileTarget(entry);
  if (target != null) return target;
  return currentBalance + effectiveAmountForAccount(entry, accountId);
}

/**
 * 锚点口径版折叠，与服务端明细 SQL 完全一致（detail-page-query.ts 的 isAnchor）。
 *
 * 备注带目标值、但来源不是「余额校准 / 期初余额」的行：服务端不认它是锚点，
 * 这里也必须按普通流水累加；直接沿用 applyBalanceReconcileEntry 会把它误判为
 * 锚点（那条函数只看备注），本页余额重算就会和服务端分叉。
 */
export function applyBalanceAnchorEntry(
  currentBalance: number,
  entry: AccountFlowEntryLike,
  accountId?: string | null,
) {
  const anchorTarget = getBalanceAnchorTarget(entry);
  if (anchorTarget != null) return anchorTarget;
  if (getBalanceReconcileTarget(entry) != null) return currentBalance + amountForAccount(entry, accountId);
  return applyBalanceReconcileEntry(currentBalance, entry, accountId);
}
