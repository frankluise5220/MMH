import assert from "node:assert/strict";
import { runDetailMutation } from "../src/lib/client/detail-mutation";
import { DETAIL_ROW_OPTIMISTIC_PATCH_EVENT } from "../src/lib/client/refresh";
import {
  classifyTransactionEditImpact,
  isTransferCounterpartyOnlyBalanceChange,
  transactionEditAccountScopeUnchanged,
  transactionEditTransferCounterpartyChanged,
} from "../src/lib/transaction-edit-impact";
import { planEntryEditRefresh } from "../src/lib/entry-edit-refresh";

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

async function main() {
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

  const reconcilePlan = planEntryEditRefresh(["reconcile"]);
  assert.equal(reconcilePlan.refetch, "none");
  assert.equal(reconcilePlan.recalcRunningBalance, false, "对账锁定只写两列，不动余额链");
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
