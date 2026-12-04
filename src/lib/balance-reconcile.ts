import { toNumber } from "@/lib/date-utils";

export const BALANCE_RECONCILE_SOURCE = "balance_reconcile";
export const BALANCE_INITIALIZATION_SOURCE = "initialization";

export const BALANCE_RECONCILE_TARGET_PREFIX = "balance_reconcile_target:";

type BalanceReconcileEntryLike = {
  source?: string | null;
  toNote?: string | null;
  /** 对账锁定时钉住的本行「事后余额」；非空即该行是锚点（等价「余额校准」）。 */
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

/**
 * 「对账」锁定钉住的本行事后余额（`TxRecord.reconciledBalance`）。
 *
 * 非空 = 这一行已对账：在余额折叠里它是锚点，余额被钉成这个值，
 * 它之前流水的变化不再影响它及之后的行（与「余额校准」同一套语义）。
 * 与源标记（`source` + `toNote` 前缀）那套锚点**并存**：两者都算锚点。
 */
function getReconciledAnchorTarget(entry: { reconciledBalance?: unknown }) {
  const raw = entry.reconciledBalance;
  if (raw == null) return null;
  const value = toNumber(raw);
  return Number.isFinite(value) ? value : null;
}

/** 该行是否已对账锁定（不可删除 / 修改，编辑窗只读）。 */
export function isReconciledEntry(entry: { reconciledBalance?: unknown; reconciledAt?: unknown }) {
  if (entry.reconciledAt != null) return true;
  return getReconciledAnchorTarget(entry) != null;
}

/**
 * 与服务端明细 SQL 的 `isAnchor` 判定保持一致（detail-page-query.ts）：
 * ① 已对账锁定（`reconciledBalance` 非空）→ 锚点，target 就是它；
 * ② 来源必须是「余额校准」或「期初余额」，**并且**备注里带目标值。
 *
 * 只带备注前缀、来源不对的行，服务端不当锚点，客户端也不能当——否则本页余额
 * 重算会和服务端的窗口函数口径分叉，出现「前端一个数字、刷新后另一个数字」。
 */
export function getBalanceAnchorTarget(entry: BalanceReconcileEntryLike) {
  const reconciled = getReconciledAnchorTarget(entry);
  if (reconciled != null) return reconciled;
  const source = String(entry.source ?? "");
  if (source !== BALANCE_RECONCILE_SOURCE && source !== BALANCE_INITIALIZATION_SOURCE) return null;
  return getBalanceReconcileTarget(entry);
}

/**
 * 「合成锚点」= 余额校准 / 期初余额行（不是对账锁定行）。
 *
 * 两类锚点的排序位置不同：
 * - 合成锚点代表「当天结束时的账户余额」，只有它才是当天最末一笔；
 * - 对账锁定行钉住的是「这一条记录的事后余额」，留在自己原本的行位置。
 *   以前两者都按 `isAnchor DESC` 提前，锁当天中午那笔就成了当天的「最后一笔」，
 *   当天更晚的行反而落到它前面（用户报告：锁定像是锁了「这一天」而不是这一条）。
 *
 * 判定只看 source + 备注前缀，**不看** `reconciledBalance`：校准行本身也可能被
 * 对账锁定，那时它依然是日终余额行，位置不能因此掉回普通行（与 SQL 的
 * `anchorRank` 同口径）。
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
  // ① 已对账锁定的行：余额钉成对账当时的事后余额（等价「余额校准」）。
  // ② 余额校准 / 期初余额锚点行：沿用备注前缀里的目标值。
  const reconciled = getReconciledAnchorTarget(entry);
  if (reconciled != null) return reconciled;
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
