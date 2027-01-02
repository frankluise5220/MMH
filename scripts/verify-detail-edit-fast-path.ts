import assert from "node:assert/strict";
import { compareDetailEntriesDesc, createDetailDateSorter } from "../src/lib/detail-entry-order";
import { coversBalanceScope, fetchScopedAccountBalances, invalidateBalanceRequests } from "../src/lib/client/account-balances-fetch";
import { runDetailMutation } from "../src/lib/client/detail-mutation";
import { DETAIL_ROW_OPTIMISTIC_PATCH_EVENT } from "../src/lib/client/refresh";
import {
  classifyTransactionEditImpact,
  isPostingAccountOnlyBalanceChange,
  isTransferCounterpartyOnlyBalanceChange,
  isTransferSourceOnlyBalanceChange,
  transactionEditAccountScopeUnchanged,
  transactionEditTransferCounterpartyChanged,
} from "../src/lib/transaction-edit-impact";
import { planEntryEditRefresh } from "../src/lib/entry-edit-refresh";

import {
  beginOptimisticDetailRowPatch, dropDetailAllCache, ensureDetailAll, finishOptimisticDetailRowPatch,
  patchDetailOrderAfterSave, peekDetailAll, pendingDetailEdit, subscribeDetailAll,
} from "../src/lib/client/detail-all-store";
import { applyDetailRowEdit, foldRunningBalancesInDescOrder, rollbackDetailRowEdit, type RunningBalanceEntry } from "../src/lib/detail-running-balance";

const scope = { accountId: "cash-a", accountKind: "cash", todayKey: "2026-12-29" };

async function seedCache(key: string, rows: RunningBalanceEntry[]) {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      const query = new URL(String(url), "http://localhost").searchParams;
      const size = Number(query.get("pageSize"));
      const offset = (Number(query.get("page")) - 1) * size;
      return Response.json({ ok: true, data: { entries: rows.slice(offset, offset + size), totalCount: rows.length } });
    };
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Detail load timed out")), 10000);
      const stop = subscribeDetailAll(key, ({ done }) => {
        if (!done) return;
        stop();
        clearTimeout(timer);
        resolve();
      });
      ensureDetailAll({ key, accountId: key });
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function ledger(size: number): RunningBalanceEntry[] {
  return Array.from({ length: size }, (_, index) => ({
    id: String(index), accountId: scope.accountId, type: "expense", amount: -1,
    date: new Date(Date.UTC(2026, 11, 28, 0, -index * 10)).toISOString(), runningBalance: index - size,
  }));
}

function cached(key = scope.accountId) {
  const snapshot = peekDetailAll<RunningBalanceEntry>(key);
  assert.ok(snapshot?.done);
  return snapshot.entries;
}

async function verifyWindowEdits() {
  const rows = ledger(9);
  rows[0].date = "2026-12-31";
  // 历史 reconciledBalance 已不再充当余额锚点；锚点只用余额校准行表达。
  rows[0].reconciledBalance = 1000;
  rows[3].source = "balance_reconcile";
  rows[3].toNote = "balance_reconcile_target:0";
  rows[6].source = "balance_reconcile";
  rows[6].toNote = "balance_reconcile_target:135";
  rows[7].date = rows[8].date;
  const fold = (input: RunningBalanceEntry[]) =>
    foldRunningBalancesInDescOrder(input, scope.accountId, scope.accountKind, scope.todayKey, 500);
  const before = fold(rows);
  for (const index of [0, 1, 2, 4, 5, 7, 8]) {
    const patch = { amount: 3.25, type: "income" };
    const edit = applyDetailRowEdit(before, rows[index].id, patch, scope);
    assert.ok(edit);
    assert.deepEqual(edit.applied, fold(rows.map((row, i) => i === index ? { ...row, ...patch } : row)));
    for (const [i, row] of before.entries()) {
      if (i !== index && row.runningBalance === edit.applied[i].runningBalance) assert.equal(edit.applied[i], row);
    }
    assert.equal(rollbackDetailRowEdit(edit.applied, edit), before);
  }
  const other = "cash-b";
  await seedCache(other, ledger(10000).map((row) => ({ ...row, id: other + row.id, accountId: other })));
  const unrelated = cached(other);
  await seedCache(scope.accountId, before);
  const original = cached();
  const patch = { amount: -5 };
  const id = beginOptimisticDetailRowPatch("5", patch, scope);
  const panel = applyDetailRowEdit(original.slice(2, 7), "5", patch, scope, pendingDetailEdit(id, scope.accountId));
  assert.ok(panel);
  assert.notEqual(cached()[4], original[4]);
  assert.equal(panel.applied[2], cached()[4], "The panel must reuse the adjusted cache objects");
  assert.equal(cached()[3], original[3]);
  finishOptimisticDetailRowPatch(id, true);
  assert.equal(cached(), original);
  assert.equal(cached(other), unrelated);
  const missing = beginOptimisticDetailRowPatch("absent", patch, scope);
  finishOptimisticDetailRowPatch(missing, false);
  assert.equal(cached(), original);
  const rejected = await runDetailMutation({
    entryId: "8", optimisticPatch: patch, balanceContext: scope, persist: async () => ({ ok: false }),
  });
  assert.equal(rejected.ok, false);
  assert.equal(cached(), original);
  const first = beginOptimisticDetailRowPatch("5", { amount: -10 }, scope);
  const second = beginOptimisticDetailRowPatch("4", { amount: -20 }, scope);
  finishOptimisticDetailRowPatch(second, false);
  finishOptimisticDetailRowPatch(first, true);
  assert.deepEqual(cached(), fold(rows.map((row) => row.id === "4" ? { ...row, amount: -20 } : row)));
  const saved = cached();
  const third = beginOptimisticDetailRowPatch("5", { amount: -10 }, scope);
  const fourth = beginOptimisticDetailRowPatch("4", { amount: -30 }, scope);
  finishOptimisticDetailRowPatch(third, true);
  finishOptimisticDetailRowPatch(fourth, true);
  assert.deepEqual(cached(), saved);
  dropDetailAllCache([scope.accountId, other]);
}

async function verifyBalanceReadback() {
  const originalFetch = globalThis.fetch;
  const pending: Array<(response: Response) => void> = [];
  try {
    globalThis.fetch = async url => {
      assert.equal(url, "/api/v1/accounts/balances?ids=a");
      return new Promise<Response>(resolve => pending.push(resolve));
    };
    const before = fetchScopedAccountBalances(["a"]);
    invalidateBalanceRequests(["b"]);
    assert.equal(fetchScopedAccountBalances(["a"]), before);
    invalidateBalanceRequests(["a"]);
    const after = fetchScopedAccountBalances(["a"]);
    assert.notEqual(before, after);
    const resolve = (balance: number) => pending.shift()!(Response.json({
      ok: true, data: [{ id: "a", balance, kind: "cash" }], baseCurrency: "CNY", netWorthById: { a: balance },
    }));
    resolve(1);
    await before;
    assert.equal(fetchScopedAccountBalances(["a"]), after, "old completion cannot drop a newer request");
    resolve(2);
    const result = await after;
    assert.ok(result);
    assert.equal(result.data[0].balance, 2);
    assert.ok(coversBalanceScope(result, ["a"]));
    assert.equal(coversBalanceScope(result, ["a", "b"]), false);
    assert.equal(coversBalanceScope(result, []), false);
    assert.equal(coversBalanceScope(undefined, ["a"]), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

const descending = { key: "date", direction: "desc" } as const;
function verifyDateOrder() {
  const sort = createDetailDateSorter<RunningBalanceEntry>(scope.accountId);
  const rows = ledger(6);
  const canonical = (a: RunningBalanceEntry, b: RunningBalanceEntry) => compareDetailEntriesDesc(a, b, scope.accountId);
  assert.equal(sort(rows, descending), rows);
  for (const patch of [
    { postedAt: "2026-12-30" }, { date: "2026-11-15" }, { dayOrder: 5 },
    { type: "investment", toAccountId: scope.accountId, fundSubtype: "redeem", fundArrivalDate: "2026-12-31" },
  ]) {
    const changed = rows.slice();
    changed[3] = { ...changed[3], ...patch };
    assert.deepEqual(sort(changed, descending), [...changed].sort(canonical));
    assert.equal(sort(rows, descending), rows);
  }
  assert.deepEqual(sort(rows, { key: "date", direction: "asc" }), [...rows].reverse());
  assert.equal(sort(rows, { key: "amount", direction: "desc" }), null);
}

async function verifyLargeEdits() {
  for (const size of [10000, 50000, 100000]) {
    await seedCache(scope.accountId, ledger(size));
    const sort = createDetailDateSorter<RunningBalanceEntry>(scope.accountId);
    assert.equal(sort(cached(), descending), cached());
    for (const index of [0, size - 1]) {
      const times: number[] = [];
      const sortBefore: number[] = [];
      const sortAfter: number[] = [];
      let replaced = 0;
      for (let i = 0; i < 9; i++) {
        const before = cached();
        const amount = before[index].amount === -1 ? -3 : -1;
        const start = performance.now();
        const id = beginOptimisticDetailRowPatch(String(index), { amount }, scope);
        finishOptimisticDetailRowPatch(id, false);
        const elapsed = performance.now() - start;
        if (i >= 2) times.push(elapsed);
        const after = cached();
        assert.equal(after[0].runningBalance, Number(before[0].runningBalance) + amount - before[index].amount);
        const sortStart = performance.now();
        const expected = [...after].sort((a, b) => compareDetailEntriesDesc(a, b, scope.accountId));
        const sortMiddle = performance.now();
        const sorted = sort(after, descending);
        const sortEnd = performance.now();
        assert.equal(sorted, after);
        assert.ok(expected.every((row, pos) => sorted[pos] === row));
        if (i >= 2) {
          sortBefore.push(sortMiddle - sortStart);
          sortAfter.push(sortEnd - sortMiddle);
        }
        replaced = after.filter((row, pos) => row !== before[pos]).length;
      }
      const median = (samples: number[]) => samples.sort((a, b) => a - b)[3].toFixed(3);
      console.log({ size, index, replaced, medianMs: median(times), sortBeforeMs: median(sortBefore), sortAfterMs: median(sortAfter) });
      assert.equal(replaced, index + 1);
    }
    dropDetailAllCache([scope.accountId]);
  }
}

class TestCustomEvent<T> extends Event {
  detail: T;

  constructor(type: string, init: { detail: T }) {
    super(type);
    this.detail = init.detail;
  }
}

const browserEvents = new EventTarget();
Object.defineProperty(globalThis, "window", { configurable: true, value: browserEvents });
Object.defineProperty(globalThis, "CustomEvent", { configurable: true, value: TestCustomEvent });

type MutationEvent = {
  transactionId: string;
  entryId: string;
  phase: "apply" | "rollback" | "commit";
};

function listenForMutationEvents() {
  const events: MutationEvent[] = [];
  browserEvents.addEventListener(DETAIL_ROW_OPTIMISTIC_PATCH_EVENT, (event) => {
    events.push((event as TestCustomEvent<MutationEvent>).detail);
  });
  return events;
}

async function verifySavedOrder() {
  const day = "2026-01-01";
  const accountId = scope.accountId;
  const filtered = accountId + ":f:sample";
  const rows = [10, 20].map((amount, index) => ({
    accountId, date: day, type: "income", amount, id: index ? "b" : "a",
    runningBalance: index ? 20 : 30, dayOrder: index ? 1000 : 2000,
  }));
  const other = "unrelated";
  await seedCache(other, rows);
  const unrelated = cached(other);
  await seedCache(accountId, rows);
  await seedCache(filtered, [rows[1]]);
  const before = cached();
  patchDetailOrderAfterSave(accountId, [], day, true);
  assert.equal(cached(), before);
  patchDetailOrderAfterSave(accountId, ["b", "a"], day, true);
  assert.deepEqual(cached().map(row => [row.id, row.dayOrder, row.runningBalance]), [["b", 2000, 30], ["a", 1000, 10]]);
  assert.equal(cached(filtered)[0].runningBalance, 30);
  assert.equal(cached(other), unrelated);
  dropDetailAllCache([accountId, filtered, other]);
  const loading = seedCache(accountId, rows);
  patchDetailOrderAfterSave(accountId, ["b", "a"], day, true);
  await loading;
  assert.deepEqual(cached().map(row => row.id), ["b", "a"]);
  dropDetailAllCache([accountId]);
}

async function main() {
  await verifySavedOrder();
  await verifyBalanceReadback();
  verifyDateOrder();
  await verifyWindowEdits();
  await verifyLargeEdits();
  const unchanged = {
    date: "2026-11-30T00:00:00.000Z",
    postedAt: "2026-11-30T00:00:00.000Z",
    type: "expense",
    amount: -7800,
    accountId: "credit-card",
    toAccountId: null,
    categoryId: "category-a",
    categoryName: "银行分期",
    note: "installment",
    tagIds: ["tag-a", "tag-b"],
  };
  const categoryOnly = classifyTransactionEditImpact(
    unchanged,
    { ...unchanged, categoryId: "category-b", categoryName: "转账" },
  );
  assert.deepEqual(categoryOnly, {
    balance: false,
    creditBill: false,
    linkedAsset: false,
    presentation: true,
  }, "Category-only edits must not trigger calculated data maintenance");
  const counterpartyOnly = classifyTransactionEditImpact(
    unchanged,
    {
      ...unchanged,
      counterpartyInstitutionId: "institution-b",
      counterpartyInstitutionName: "Other bank",
    },
  );
  assert.deepEqual(counterpartyOnly, {
    balance: false,
    creditBill: false,
    linkedAsset: false,
    presentation: true,
  }, "Counterparty institution edits must only change presentation data");
  assert.equal(
    classifyTransactionEditImpact(unchanged, { ...unchanged, amount: -7801 }).balance,
    true,
    "Amount edits must trigger balance maintenance",
  );
  assert.equal(
    transactionEditAccountScopeUnchanged(
      "expense",
      { accountId: "credit-card", toAccountId: null },
      { accountId: "credit-card", toAccountId: "" },
    ),
    true,
    "An irrelevant empty counterparty account must not block expense-row optimistic updates",
  );
  assert.equal(
    transactionEditAccountScopeUnchanged(
      "expense",
      { accountId: "credit-card", toAccountId: null },
      { accountId: "another-credit-card", toAccountId: "" },
    ),
    false,
    "Changing the posting account must still block a text-only optimistic update",
  );
  assert.equal(
    transactionEditAccountScopeUnchanged(
      "transfer",
      { fromAccountId: "cash", toAccountId: "card" },
      { fromAccountId: "cash", toAccountId: "card" },
    ),
    true,
    "Transfer edits must compare both participating accounts",
  );
  assert.equal(
    transactionEditAccountScopeUnchanged(
      "transfer",
      { fromAccountId: "cash", toAccountId: "card" },
      { fromAccountId: "cash", toAccountId: "other-card" },
    ),
    false,
    "Changing either transfer account must block the text-only optimistic update",
  );
  assert.equal(
    transactionEditTransferCounterpartyChanged(
      { fromAccountId: "cash", toAccountId: "old-card" },
      { fromAccountId: "cash", toAccountId: "new-card" },
    ),
    true,
    "Changing only the transfer destination is a distinct, balance-affecting edit",
  );
  assert.equal(
    transactionEditTransferCounterpartyChanged(
      { fromAccountId: "old-cash", toAccountId: "card" },
      { fromAccountId: "new-cash", toAccountId: "card" },
    ),
    false,
    "Changing the transfer source is not a counterparty-only edit",
  );
  assert.equal(
    isTransferCounterpartyOnlyBalanceChange(
      {
        date: "2026-11-30T00:00:00.000Z",
        postedAt: "2026-11-30T00:00:00.000Z",
        type: "transfer",
        amount: 7800,
        accountId: "source",
        toAccountId: "old-destination",
      },
      {
        date: "2026-11-30T00:00:00.000Z",
        postedAt: "2026-11-30T00:00:00.000Z",
        type: "transfer",
        amount: 7800,
        accountId: "source",
        toAccountId: "new-destination",
      },
    ),
    true,
    "A destination-only transfer edit may recalculate only the old and new destination balances",
  );
  assert.equal(
    isTransferCounterpartyOnlyBalanceChange(
      {
        date: "2026-11-30T00:00:00.000Z",
        postedAt: "2026-11-30T00:00:00.000Z",
        type: "transfer",
        amount: 7800,
        accountId: "source",
        toAccountId: "old-destination",
      },
      {
        date: "2026-11-30T00:00:00.000Z",
        postedAt: "2026-11-30T00:00:00.000Z",
        type: "transfer",
        amount: 7900,
        accountId: "source",
        toAccountId: "new-destination",
      },
    ),
    false,
    "A simultaneous amount change must retain the full transfer balance recalculation scope",
  );
  const postedTimeEdit = classifyTransactionEditImpact(
    unchanged,
    { ...unchanged, postedAt: "2026-11-30T08:00:00.000Z" },
  );
  assert.equal(postedTimeEdit.balance, true, "Posting-time edits must update running balances");
  assert.equal(postedTimeEdit.creditBill, false, "Posting-time edits within the same day must not recalculate billing");
  assert.equal(
    classifyTransactionEditImpact(unchanged, { ...unchanged, date: "2026-12-01T00:00:00.000Z" }).creditBill,
    true,
    "Date edits must trigger credit-card billing maintenance",
  );
  const accountEdit = classifyTransactionEditImpact(
    unchanged,
    { ...unchanged, accountId: "another-credit-card" },
  );
  assert.equal(accountEdit.balance, true, "Account edits must trigger balance maintenance");
  assert.equal(accountEdit.creditBill, true, "Account edits must trigger billing maintenance");
  assert.equal(
    classifyTransactionEditImpact(unchanged, { ...unchanged, note: "updated" }).linkedAsset,
    true,
    "Note edits must sync linked fixed-asset transaction text",
  );
  assert.equal(
    classifyTransactionEditImpact(unchanged, { ...unchanged, tagIds: ["tag-b", "tag-a"] }).presentation,
    false,
    "Tag ordering alone must not be treated as a data change",
  );

  // ── 刷新判定表：每个维度该重算什么，一张表说了算 ──────────────────────────
  const amountOnly = planEntryEditRefresh(["amount"], {
    showsRunningBalance: false,
  });
  assert.equal(amountOnly.refetch, "none", "改金额不该重取任何一行（全部收支没有余额列）");
  assert.equal(amountOnly.patchRow, true, "改金额要就地补丁本行");
  assert.equal(amountOnly.recalcRunningBalance, true, "改金额要重算逐笔余额链");
  assert.equal(amountOnly.invalidateOpeningBalance, true, "改金额要让期初余额失效");
  assert.equal(amountOnly.windowCountMayChange, false, "改金额不影响表头「共 N 条」");
  assert.equal(amountOnly.resultSetMayChange, false, "无筛选时改金额不影响结果集");
  assert.equal(amountOnly.orderMayChange, false, "改金额不改行位置");

  const amountWithAmountFilter = planEntryEditRefresh(["amount"], {
    activeFilterKeys: ["amount"],
    showsRunningBalance: false,
  });
  assert.equal(amountWithAmountFilter.refetch, "scopes", "金额区间筛选在用：改金额可能让行进出结果集");
  assert.equal(amountWithAmountFilter.resultSetMayChange, true);

  const amountInAccountView = planEntryEditRefresh(["amount"], {
    showsRunningBalance: true,
    partialCache: false,
  });
  assert.equal(amountInAccountView.refetch, "none", "完整账户视图可以就地补丁 + 本地重算余额链");

  const amountInHiddenSubset = planEntryEditRefresh(["amount"], {
    showsRunningBalance: true,
    partialCache: true,
  });
  assert.equal(amountInHiddenSubset.refetch, "scopes", "子集缓存缺行推不出余额链，有余额列时必须重取");

  // 收入 ↔ 支出互换：与改金额同档（只改标签与符号），不得整份重拉。
  // 2026-12-11 实测：改类型落进「结构档」→「全部收支」两万行按 5000 一块重读，
  // 保存要等 20 秒；这几条断言就是防止再退回去。
  const typeSwap = planEntryEditRefresh(["type"], { showsRunningBalance: false });
  assert.equal(typeSwap.refetch, "none", "无类型筛选时改类型不该重取任何一行");
  assert.equal(typeSwap.patchRow, true, "改类型要就地补丁本行");
  assert.equal(typeSwap.recalcRunningBalance, true, "改类型要重算逐笔余额链");
  assert.equal(typeSwap.invalidateOpeningBalance, true, "改类型要让期初余额失效");
  assert.equal(typeSwap.windowCountMayChange, false, "改类型不改窗口行数");
  assert.equal(typeSwap.orderMayChange, false, "改类型不改行位置");

  const typeSwapWithTypeFilter = planEntryEditRefresh(["type"], {
    activeFilterKeys: ["type"],
    showsRunningBalance: false,
  });
  assert.equal(typeSwapWithTypeFilter.refetch, "scopes", "按类型筛选在用：改类型可能让行进出结果集");
  assert.equal(typeSwapWithTypeFilter.resultSetMayChange, true);

  const typeSwapInAccountView = planEntryEditRefresh(["type"], {
    showsRunningBalance: true,
    partialCache: false,
  });
  assert.equal(typeSwapInAccountView.refetch, "none", "完整账户视图可以就地补丁 + 本地重算余额链");

  const typeSwapInHiddenSubset = planEntryEditRefresh(["type"], {
    showsRunningBalance: true,
    partialCache: true,
  });
  assert.equal(typeSwapInHiddenSubset.refetch, "scopes", "子集缓存缺行推不出余额链，有余额列时必须重取");

  const noteOnly = planEntryEditRefresh(["note"], { activeFilterKeys: ["category"] });
  assert.equal(noteOnly.refetch, "none", "改备注而当前只筛了分类：行不可能进出结果集");
  assert.equal(noteOnly.recalcRunningBalance, false, "改备注不动余额链");
  assert.equal(noteOnly.windowCountMayChange, false);

  assert.equal(
    planEntryEditRefresh(["note"], { activeFilterKeys: ["keyword"] }).refetch,
    "scopes",
    "关键字筛选覆盖备注：改备注要让结果集重算",
  );
  assert.equal(
    planEntryEditRefresh(["category"], { activeFilterKeys: ["category"] }).resultSetMayChange,
    true,
    "改分类且正在按分类筛：结果集可能变",
  );

  const dateEdit = planEntryEditRefresh(["date"], { hasDateRange: true, showsRunningBalance: true });
  assert.equal(dateEdit.refetch, "scopes", "改日期要重排，必须重取");
  assert.equal(dateEdit.orderMayChange, true);
  assert.equal(dateEdit.windowCountMayChange, true, "有时间窗口时改日期可能让行出窗口");
  assert.equal(
    planEntryEditRefresh(["date"], { hasDateRange: false }).windowCountMayChange,
    false,
    "没有时间窗口时改日期不影响窗口总数",
  );

  const transferCounterpartyPlan = planEntryEditRefresh(["transferCounterparty"]);
  assert.equal(transferCounterpartyPlan.refetch, "none", "只换转账对方账户：当前视图留补丁");
  assert.equal(transferCounterpartyPlan.dropForeignScopes, true, "对方账户那份旧列表要丢掉");
  assert.equal(transferCounterpartyPlan.windowCountMayChange, true, "两个账户的条数都变了");

  const accountEditPlan = planEntryEditRefresh(["account"]);
  assert.equal(accountEditPlan.refetch, "scopes", "换账户是结构变化，必须重取");
  assert.equal(accountEditPlan.patchRow, false);

  // 全部收支里把转账的转出账户 A 改成 C（转入方 B 不变）：行还留在本视图里，
  // 只有「账户」那一列换了值 —— 只补这一行，不能把几万行的整份明细重拉一遍。
  const accountKeepsRowPlan = planEntryEditRefresh(["account"], { accountChangeKeepsRow: true });
  assert.equal(accountKeepsRowPlan.refetch, "none", "行还在本视图里：换账户不必重取任何一行");
  assert.equal(accountKeepsRowPlan.patchRow, true, "换账户要就地补丁本行");
  assert.equal(accountKeepsRowPlan.recalcRunningBalance, false, "没有余额列时不必重算余额链");
  assert.equal(accountKeepsRowPlan.windowCountMayChange, false, "行还在窗口里：表头「共 N 条」不变");
  assert.equal(accountKeepsRowPlan.resultSetMayChange, false, "无账户/关联账户筛选：结果集不变");
  assert.equal(
    planEntryEditRefresh(["account"], { accountChangeKeepsRow: true, activeFilterKeys: ["account"] }).refetch,
    "scopes",
    "正在按账户筛选：换账户可能让行进出结果集",
  );
  assert.equal(
    planEntryEditRefresh(["account"], { accountChangeKeepsRow: true, activeFilterKeys: ["related"] }).refetch,
    "scopes",
    "正在按关联账户筛选：换账户可能让行进出结果集",
  );
  assert.equal(
    isTransferSourceOnlyBalanceChange(
      {
        date: "2026-11-30T00:00:00.000Z",
        postedAt: "2026-11-30T00:00:00.000Z",
        type: "transfer",
        amount: -4500,
        accountId: "old-source",
        toAccountId: "destination",
      },
      {
        date: "2026-11-30T00:00:00.000Z",
        postedAt: "2026-11-30T00:00:00.000Z",
        type: "transfer",
        amount: -4500,
        accountId: "new-source",
        toAccountId: "destination",
      },
    ),
    true,
    "A source-only transfer edit may patch the row and recalculate only the two source balances",
  );
  assert.equal(
    isTransferSourceOnlyBalanceChange(
      {
        date: "2026-11-30T00:00:00.000Z",
        postedAt: "2026-11-30T00:00:00.000Z",
        type: "transfer",
        amount: -4500,
        accountId: "old-source",
        toAccountId: "destination",
      },
      {
        date: "2026-11-30T00:00:00.000Z",
        postedAt: "2026-11-30T00:00:00.000Z",
        type: "transfer",
        amount: -4500,
        accountId: "new-source",
        toAccountId: "other-destination",
      },
    ),
    false,
    "Changing both transfer accounts is not a source-only edit",
  );
  assert.equal(
    isTransferSourceOnlyBalanceChange(
      {
        date: "2026-11-30T00:00:00.000Z",
        postedAt: "2026-11-30T00:00:00.000Z",
        type: "transfer",
        amount: -4500,
        accountId: "old-source",
        toAccountId: "destination",
      },
      {
        date: "2026-11-30T00:00:00.000Z",
        postedAt: "2026-11-30T00:00:00.000Z",
        type: "transfer",
        amount: -4600,
        accountId: "new-source",
        toAccountId: "destination",
      },
    ),
    false,
    "A simultaneous amount change keeps the full transfer balance recalculation scope",
  );
  assert.equal(
    isPostingAccountOnlyBalanceChange(
      {
        date: "2026-11-30T00:00:00.000Z",
        postedAt: "2026-11-30T00:00:00.000Z",
        type: "expense",
        amount: -120,
        accountId: "old-cash",
        toAccountId: null,
      },
      {
        date: "2026-11-30T00:00:00.000Z",
        postedAt: "2026-11-30T00:00:00.000Z",
        type: "expense",
        amount: -120,
        accountId: "new-cash",
        toAccountId: null,
      },
    ),
    true,
    "An expense posting-account-only edit may patch the row and recalculate only the two account balances",
  );
  assert.equal(
    isPostingAccountOnlyBalanceChange(
      {
        date: "2026-11-30T00:00:00.000Z",
        postedAt: "2026-11-30T00:00:00.000Z",
        type: "income",
        amount: 500,
        accountId: "old-cash",
        toAccountId: null,
      },
      {
        date: "2026-11-30T00:00:00.000Z",
        postedAt: "2026-11-30T00:00:00.000Z",
        type: "income",
        amount: 500,
        accountId: "new-cash",
        toAccountId: null,
      },
    ),
    true,
    "An income posting-account-only edit is the same fast path",
  );
  assert.equal(
    isPostingAccountOnlyBalanceChange(
      {
        date: "2026-11-30T00:00:00.000Z",
        postedAt: "2026-11-30T00:00:00.000Z",
        type: "expense",
        amount: -120,
        accountId: "old-cash",
        toAccountId: null,
      },
      {
        date: "2026-11-30T00:00:00.000Z",
        postedAt: "2026-11-30T00:00:00.000Z",
        type: "expense",
        amount: -121,
        accountId: "new-cash",
        toAccountId: null,
      },
    ),
    false,
    "A simultaneous amount change keeps the full account change scope",
  );
  assert.equal(
    isPostingAccountOnlyBalanceChange(
      {
        date: "2026-11-30T00:00:00.000Z",
        postedAt: "2026-11-30T00:00:00.000Z",
        type: "expense",
        amount: -120,
        accountId: "old-cash",
        toAccountId: null,
      },
      {
        date: "2026-11-30T00:00:00.000Z",
        postedAt: "2026-11-30T00:00:00.000Z",
        type: "expense",
        amount: -120,
        accountId: "old-cash",
        toAccountId: "other",
      },
    ),
    false,
    "Changing the counterparty account is not a posting-account-only edit",
  );

  const reconcilePlan = planEntryEditRefresh(["reconcile"]);
  assert.equal(reconcilePlan.refetch, "none");
  assert.equal(reconcilePlan.recalcRunningBalance, false, "对账锁定只写 reconciledAt，不动余额链");
  assert.equal(reconcilePlan.invalidateOpeningBalance, false);

  const emptyPlan = planEntryEditRefresh([]);
  assert.equal(emptyPlan.refetch, "none");
  assert.equal(emptyPlan.recalcRunningBalance, false);

  const committedEvents = listenForMutationEvents();
  let resolveWrite!: (result: { ok: true }) => void;
  let writeCompleted = false;
  const pendingWrite = new Promise<{ ok: true }>((resolve) => {
    resolveWrite = resolve;
  });
  const save = runDetailMutation({
    entryId: "entry-commit",
    optimisticPatch: { categoryName: "Transfer" },
    persist: () => pendingWrite.then((result) => {
      writeCompleted = true;
      return result;
    }),
  });

  assert.equal(writeCompleted, false, "Persistence must still be pending after the optimistic patch");
  assert.deepEqual(
    committedEvents.map((event) => event.phase),
    ["apply"],
    "The display patch must be dispatched before persistence completes",
  );
  resolveWrite({ ok: true });
  await save;
  assert.deepEqual(
    committedEvents.map((event) => event.phase),
    ["apply", "commit"],
    "Successful persistence commits the optimistic patch",
  );

  const rolledBackEvents = listenForMutationEvents();
  await assert.rejects(
    runDetailMutation({
      entryId: "entry-rollback",
      optimisticPatch: { categoryName: "Transfer" },
      persist: async () => {
        throw new Error("write failed");
      },
    }),
    /write failed/,
  );
  assert.deepEqual(
    rolledBackEvents.map((event) => event.phase),
    ["apply", "rollback"],
    "Failed persistence must trigger a rollback",
  );
}

void main().then(() => {
  console.log("detail edit fast-path: optimistic ordering and rollback passed");
});
