"use client";

import { coversBalanceScope, invalidateBalanceRequests, type ScopedAccountBalancesPayload } from "@/lib/client/account-balances-fetch";
import type { EntryEditField } from "@/lib/entry-edit-refresh";

export const FINANCE_DATA_CHANGED_EVENT = "mmh:finance:changed";
export const DETAIL_ROW_OPTIMISTIC_PATCH_EVENT = "mmh:detail:optimistic-row-patch";

export type OptimisticDetailRowPatchDetail = {
  transactionId: string;
  entryId: string;
  patch?: Record<string, unknown>;
  recalculateBalance?: { accountId: string; accountKind?: string | null; todayKey?: string };
  phase: "apply" | "rollback" | "commit";
};

export type FinanceDataChangedDetail = {
  reason?: string;
  accountIds?: string[];
  /** Accounts whose balances actually changed; omitted means `accountIds`. */
  balanceAccountIds?: string[];
  balances?: ScopedAccountBalancesPayload;
  mobileRow?: ReturnType<typeof import("@/lib/server/mobile-transaction-rows").mobileEntryFields>;
  entryIds?: string[];
  deletedEntryIds?: string[];
  statementMonth?: string;
  /**
   * false = this change does NOT affect any account balance (e.g. a remark-only
   * edit). Heavy listeners (sidebar balances, top summary, holdings) must skip
   * their refresh in that case and only the affected record area refreshes.
   * Absent/true keeps the previous full-refresh behavior.
   */
  balanceChanged?: boolean;
  /**
   * 这次编辑实际改到的字段维度。明细页据此用 `planEntryEditRefresh` 决定
   * 「本行补丁 / 重算逐笔余额 / 是否重取」，不再靠 `balanceChanged` 一刀切。
   * 没带的旧事件（导入、撤销、通知落账…）仍走原来的结构刷新。
   */
  editFields?: EntryEditField[];
  /**
   * 与 `editFields` 配套的行内补丁。明细页判定「不必重取」时用它把**本视图真正读的
   * 那个缓存桶**补齐 —— 共享桶 / `:hide` 变体的余额无法在本地重算，store 层会跳过
   * 金额补丁，但行字段本身仍是同一份值。
   */
  rowEditPatch?: Record<string, unknown>;
  /**
   * 对账锁定 / 解锁落库后的字段（`reason === "entry-reconcile"` 时带）。
   * 明细页据此按 id 就地改行：锁标记立刻出现 / 消失，余额列与行集合都不动。
   */
  reconciledRecords?: Array<{ id: string; reconciledAt?: string | null; reconciledBalance?: number | null }>;
  /**
   * 编辑前后的账户集合（转账两侧都在内）。明细页据此判断「这一行还在不在当前视图的
   * 账户范围里」：还在时改账户只需就地换账户名，不必把整份明细重取一遍。
   */
  accountScope?: { before: string[]; after: string[] };
};

/**
 * Broadcast a scoped finance-data change.
 *
 * Views should refresh only their affected rows, balances, and summaries.
 * A single event is dispatched: listeners must use FINANCE_DATA_CHANGED_EVENT.
 * (The legacy `mmh:fund:refresh` event and its dual-listening pattern were
 * removed so one save does not trigger every view's refresh twice.)
 */
export function compactFinanceAccountIds(ids: Array<string | null | undefined>) {
  return Array.from(new Set(ids.map((id) => String(id ?? "").trim()).filter(Boolean)));
}

export function balanceRefreshScope(detail?: FinanceDataChangedDetail): string[] | "full" {
  if (detail?.balanceChanged === false) return [];
  const ids = detail?.balanceAccountIds ?? detail?.accountIds;
  return ids == null ? "full" : compactFinanceAccountIds(ids);
}

export function dispatchFinanceDataChanged(detail: FinanceDataChangedDetail = {}) {
  invalidateBalanceRequests(balanceRefreshScope(detail));
  window.dispatchEvent(new CustomEvent(FINANCE_DATA_CHANGED_EVENT, { detail }));
}

const pendingCashRepairs = new Set<string>();

export type DetailCashBalanceUpdate = {
  currentBalances?: ScopedAccountBalancesPayload;
  repairBalance?: boolean;
};

export async function syncDetailCashBalance(accountId: string, update?: DetailCashBalanceUpdate) {
  if (!accountId || !update) return;
  const { currentBalances, repairBalance } = update;
  if (coversBalanceScope(currentBalances, [accountId])) {
    dispatchFinanceDataChanged({ reason: "cash-balance-repair", accountIds: [accountId], balances: currentBalances });
  }
  if (!repairBalance || pendingCashRepairs.has(accountId)) return;
  pendingCashRepairs.add(accountId);
  try {
    const res = await fetch(`/api/v1/accounts/balances?accountId=${encodeURIComponent(accountId)}`, { method: "POST" });
    if (!res.ok) throw new Error(`Cash balance repair failed: ${res.status}`);
    const balances: ScopedAccountBalancesPayload = await res.json();
    if (!coversBalanceScope(balances, [accountId])) throw new Error("Missing repaired account balance");
    dispatchFinanceDataChanged({ reason: "cash-balance-repair", accountIds: [accountId], balances });
  } catch (error) {
    console.warn("Unable to refresh cash balance", error);
  } finally {
    pendingCashRepairs.delete(accountId);
  }
}

export function dispatchBatchEntryChange(reason: string, result: FinanceDataChangedDetail) {
  const { accountIds, balanceAccountIds, balanceChanged, editFields } = result;
  dispatchFinanceDataChanged({ reason, accountIds, balanceAccountIds, balanceChanged, editFields });
}

export function dispatchOptimisticDetailRowPatch(detail: OptimisticDetailRowPatchDetail) {
  window.dispatchEvent(new CustomEvent(DETAIL_ROW_OPTIMISTIC_PATCH_EVENT, { detail }));
}

/**
 * 明确「不会新增 / 修改 / 删除流水明细行」的事件。
 *
 * 只放开机巡检与行情 / 净值类：它们改的是行情缓存、持仓市值，明细行的集合、
 * 金额、文本、余额都不变。清单必须保守 —— 导入、定投执行、撤销、通知强制落账
 * 这类会真实写流水但可能不带 entryIds 的 reason 一律不能放进来；未知 reason
 * 也按「会改明细」处理。宁可多刷一次当前页，也不能让刚记的一笔不出现。
 * `startup-check` 只允许用于「只有净值 / 行情变化」的开机巡检；auto-execute 真的
 * 执行了定投并写流水时必须改派 `startup-auto-execute`（结构事件），不能用它掩盖。
 */
const ENTRY_NEUTRAL_REASONS = new Set([
  "cash-balance-repair",
  "startup-check",
  "nav-add",
  "wealth-nav-add",
  "nav-refresh",
  "fund-nav-refilled",
  "stock-price-refresh",
  // 贵金属行情刷新：只写持仓的 latestPrice / marketValue，明细行一行不动。
  "metal-price-refresh",
  "invest-header-sync",
]);

/** 这次事件会不会动到流水明细行（决定要不要刷明细、要不要作废整份缓存）。 */
export function financeChangeTouchesEntries(detail: FinanceDataChangedDetail): boolean {
  return !detail.reason || !ENTRY_NEUTRAL_REASONS.has(detail.reason);
}

/**
 * 明细 / Shell 视图的行文本是否需要重新取。
 *
 * `balanceChanged === false` 只说明余额相关字段（类型 / 金额 / 日期 / 账户）没变，
 * 备注、分类、标签、附件仍可能已经改了。余额组件可以据此跳过，但会渲染行文本的
 * 视图不能整表跳过，否则改完备注界面还是旧值。这里只排除明确不动明细行的中性
 * 事件与对账锁（锁标记由 `useEntryReconcileState` 就地更新）。
 */
export function financeChangeNeedsRowRefresh(detail: FinanceDataChangedDetail): boolean {
  if (!financeChangeTouchesEntries(detail)) return false;
  if (detail.reason === "entry-reconcile") return false;
  return true;
}

// An omitted scope is unknown; an explicitly empty scope has no affected rows.
export function financeChangeAffectsAccount(
  detail: FinanceDataChangedDetail,
  accountId: string,
  scopeAccountIds?: readonly string[] | null,
): boolean {
  const ids = detail.accountIds;
  if (!ids) return true;
  if (ids.includes(accountId)) return true;
  return !!scopeAccountIds?.some((id) => ids.includes(id));
}

/**
 * 会大范围改写明细、必须连「在途分块任务」一起中止的事件。
 * 普通单笔新增 / 编辑不动在途任务（它们拉的就是最新数据，中途打断才是卡顿源）。
 */
export function isBulkFinanceEntryChange(detail: FinanceDataChangedDetail): boolean {
  return /import|batch|reconcile|undo|scheduled-task-execute|force-execute/.test(detail.reason ?? "");
}

export type FinanceEntryImpact = "none" | "text" | "structure";

/**
 * 交易记录被修改后，按「会不会改变行集合 / 排序 / 余额」分档，决定刷新范围。
 *
 * - `none`：行情、净值、开机巡检，明细行一行没变 → 完全不刷。
 * - `text`：编辑了已有记录，且余额相关字段（类型 / 金额 / 日期 / 账户）未变。
 *   行数、排序、逐笔余额、总条数都不变，只有行内文本可能变。索引分页视图只需
 *   取回当前页、按 id 覆盖那几行；缓存不作废、期初余额不重算、其它账户不动。
 *   注意这不是「只改了文本」的严格证明（生产端的 `balanceChanged` 只比较余额
 *   字段），所以这条路径仍然取服务端列表口径的**完整行**，不猜字段白名单。
 * - `structure`：新增 / 删除 / 金额 / 日期 / 账户 / 类型 / 导入 / 对账 / 批量等 →
 *   按账户影响域作废缓存并重取。
 *
 * 索引「全部」视图与筛选 / 标签视图不适用 `text` 档：前者编辑的行可能不在当前页，
 * 后者改了筛选列值会让该行进出结果集，两者都必须重算整个结果集。
 */
/**
 * 把对账落库结果按 id 合进现有行：只覆盖 `reconciledAt` / `reconciledBalance`。
 *
 * 与 `patchDetailAllRows` 的区别是它接受「缺字段的补丁对象」而不是整行 —— 对账返回的
 * 就只有这两列，拿它整行替换会把 runningBalance 等字段抹掉。一条都没命中时返回
 * 原数组引用，调用方可以据此跳过 setState。
 */
export function applyReconcileRecords<
  T extends { id: string; reconciledAt?: string | null; reconciledBalance?: number | null },
>(
  rows: T[],
  records: ReadonlyArray<{ id: string; reconciledAt?: string | null; reconciledBalance?: number | null }>,
): T[] {
  if (rows.length === 0 || records.length === 0) return rows;
  const byId = new Map(records.map((record) => [record.id, record]));
  let changed = false;
  const next = rows.map((row) => {
    const record = byId.get(row.id);
    if (!record) return row;
    const reconciledAt = record.reconciledAt ?? null;
    const reconciledBalance = record.reconciledBalance ?? null;
    if ((row.reconciledAt ?? null) === reconciledAt && (row.reconciledBalance ?? null) === reconciledBalance) {
      return row;
    }
    changed = true;
    return { ...row, reconciledAt, reconciledBalance };
  });
  return changed ? next : rows;
}

export function classifyFinanceEntryChange(detail: FinanceDataChangedDetail): FinanceEntryImpact {
  if (!financeChangeTouchesEntries(detail)) return "none";
  // 对账只写 reconciledAt（及清遗留 reconciledBalance）：行集合、日期、金额、账户、
  // 排序都没变，逐笔余额也不变。
  // 所以按「文本」档处理，由调用方用事件里的 records 就地改行；绝不能落进
  // 「结构」档 —— 那会让「全部」视图整份重拉（5 万行），用户点了锁要等半天。
  if (detail.reason === "entry-reconcile") return "text";
  if (
    detail.balanceChanged === false
    && (detail.entryIds?.length ?? 0) > 0
    && (detail.deletedEntryIds?.length ?? 0) === 0
  ) return "text";
  return "structure";
}
