import assert from "node:assert/strict";

import {
  daysUntilLocalDate,
  selectUpcomingCreditBills,
} from "../src/lib/mobile-overview-credit-bills";

type TestAccount = { id: string; currentBill: number; dueDate: string | null };

function localDateWithOffset(days: number, from: Date): string {
  const date = new Date(from.getFullYear(), from.getMonth(), from.getDate() + days);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

const today = new Date(2026, 11, 29, 12);
assert.equal(daysUntilLocalDate(localDateWithOffset(0, today), today), 0);
assert.equal(daysUntilLocalDate(localDateWithOffset(10, today), today), 10);
assert.equal(daysUntilLocalDate(localDateWithOffset(11, today), today), 11);
assert.equal(daysUntilLocalDate(localDateWithOffset(-1, today), today), -1);
assert.equal(daysUntilLocalDate("not-a-date", today), null);
assert.equal(daysUntilLocalDate(null, today), null);

const accounts: TestAccount[] = [
  { id: "due-tomorrow", currentBill: 120, dueDate: localDateWithOffset(1, today) },
  { id: "due-today", currentBill: 80, dueDate: localDateWithOffset(0, today) },
  { id: "due-in-five", currentBill: 50, dueDate: localDateWithOffset(5, today) },
  { id: "due-in-ten", currentBill: 40, dueDate: localDateWithOffset(10, today) },
  { id: "due-later", currentBill: 30, dueDate: localDateWithOffset(11, today) },
  { id: "already-due", currentBill: 20, dueDate: localDateWithOffset(-1, today) },
  { id: "no-date", currentBill: 10, dueDate: null },
  { id: "no-bill", currentBill: 0, dueDate: localDateWithOffset(2, today) },
];
const calls: Array<string | null> = [];
const selected = selectUpcomingCreditBills(accounts, (dateText) => {
  calls.push(dateText ?? null);
  return daysUntilLocalDate(dateText, today);
});

assert.deepEqual(selected.map((account) => account.id), ["due-today", "due-tomorrow", "due-in-five"]);
assert.deepEqual(calls, accounts.filter((item) => item.currentBill > 0).map((item) => item.dueDate));
assert.equal(calls.includes(localDateWithOffset(2, today)), false, "accounts without a bill should skip due-day work");

console.log("verify-mobile-overview-credit-bills passed (date windows, ordering, limit, and one calculation per billed card)");
