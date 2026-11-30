import assert from "node:assert/strict";
import { runDetailMutation } from "../src/lib/client/detail-mutation";
import { DETAIL_ROW_OPTIMISTIC_PATCH_EVENT } from "../src/lib/client/refresh";
import {
  classifyTransactionEditImpact,
  isTransferCounterpartyOnlyBalanceChange,
  transactionEditAccountScopeUnchanged,
  transactionEditTransferCounterpartyChanged,
} from "../src/lib/transaction-edit-impact";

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
