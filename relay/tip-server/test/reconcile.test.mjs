import assert from "node:assert/strict";
import test from "node:test";

import { INTENT_TTL_MS, MATCH_GRACE_MS } from "../src/amounts.mjs";
import { getIntent } from "../src/intents.mjs";
import { importLedgerEntries } from "../src/ledger.mjs";
import { attachEntryToIntent, reconcile } from "../src/reconcile.mjs";
import { newIntent, testDatabase } from "./helpers.mjs";

const T0 = Date.UTC(2026, 10, 29, 4, 0, 0);

function entry({ amountCents, paidAt, memo = null, externalId = "tx-1" }) {
  return { externalId, amountCents, paidAt, memo, counterparty: "张三" };
}

test("confirms a tip when the statement amount and time window match", () => {
  const db = testDatabase();
  const intent = newIntent(db, { baseCents: 1990, now: T0 });
  importLedgerEntries(db, [entry({ amountCents: intent.payable_cents, paidAt: T0 + 60_000 })], { now: T0 });
  const summary = reconcile(db, { now: T0 + 120_000 });
  assert.equal(summary.matched, 1);
  const row = getIntent(db, intent.id);
  assert.equal(row.status, "confirmed");
  assert.ok(row.confirmed_at);
  assert.ok(row.ledger_entry_id);
});

test("ignores statement lines with a different amount", () => {
  const db = testDatabase();
  newIntent(db, { baseCents: 1990, now: T0 });
  importLedgerEntries(db, [entry({ amountCents: 1990, paidAt: T0 + 60_000 })], { now: T0 });
  const summary = reconcile(db, { now: T0 + 120_000 });
  assert.equal(summary.matched, 0);
  assert.equal(summary.unmatched, 1);
});

test("accepts late payments inside the grace window only", () => {
  const db = testDatabase();
  const intent = newIntent(db, { baseCents: 1990, now: T0 });
  const paidAt = T0 + INTENT_TTL_MS + MATCH_GRACE_MS - 1000;
  importLedgerEntries(db, [entry({ amountCents: intent.payable_cents, paidAt })], { now: paidAt });
  assert.equal(reconcile(db, { now: paidAt }).matched, 1);

  const db2 = testDatabase();
  const late = newIntent(db2, { baseCents: 1990, now: T0 });
  const tooLate = T0 + INTENT_TTL_MS + MATCH_GRACE_MS + 1000;
  importLedgerEntries(db2, [entry({ amountCents: late.payable_cents, paidAt: tooLate })], { now: tooLate });
  assert.equal(reconcile(db2, { now: tooLate }).matched, 0);
});

test("matches a payment made a few minutes before the quote was created", () => {
  const db = testDatabase();
  const intent = newIntent(db, { baseCents: 1990, now: T0 });
  importLedgerEntries(db, [entry({ amountCents: intent.payable_cents, paidAt: T0 - 2 * 60_000 })], { now: T0 });
  assert.equal(reconcile(db, { now: T0 }).matched, 1);
});

test("only one statement line can consume a tip amount", () => {
  const db = testDatabase();
  const intent = newIntent(db, { baseCents: 1990, now: T0 });
  importLedgerEntries(
    db,
    [
      entry({ amountCents: intent.payable_cents, paidAt: T0 + 60_000, externalId: "tx-a" }),
      entry({ amountCents: intent.payable_cents, paidAt: T0 + 120_000, externalId: "tx-b" }),
    ],
    { now: T0 },
  );
  const summary = reconcile(db, { now: T0 + 180_000 });
  assert.equal(summary.matched, 1);
  assert.equal(summary.unmatched, 1);
});

test("does not confirm rejected tips", () => {
  const db = testDatabase();
  const intent = newIntent(db, { baseCents: 1990, now: T0 });
  db.prepare("UPDATE intents SET status = 'rejected', updated_at = ? WHERE id = ?").run(T0, intent.id);
  importLedgerEntries(db, [entry({ amountCents: intent.payable_cents, paidAt: T0 + 60_000 })], { now: T0 });
  assert.equal(reconcile(db, { now: T0 + 120_000 }).matched, 0);
});

test("lets an admin attach a mismatched statement line to a tip", () => {
  const db = testDatabase();
  const intent = newIntent(db, { baseCents: 1990, now: T0 });
  importLedgerEntries(db, [entry({ amountCents: 1990, paidAt: T0 + 60_000 })], { now: T0 });
  const ledgerId = db.prepare("SELECT id FROM ledger_entries").get().id;
  attachEntryToIntent(db, { intentId: intent.id, entryId: ledgerId, now: T0 + 90_000 });
  assert.equal(getIntent(db, intent.id).status, "confirmed");
  assert.equal(db.prepare("SELECT status FROM ledger_entries").get().status, "matched");
});

test("MMH tip matches by memo email on a fixed amount long after the quote", () => {
  const db = testDatabase();
  const intent = newIntent(db, { baseCents: 1990, now: T0, email: "donor@example.com", mmhUserId: "u-123" });
  const paidAt = T0 + 60_000; // payer pays right after self-reporting
  importLedgerEntries(
    db,
    [entry({ amountCents: 1990, paidAt, memo: "谢谢 donor@example.com", externalId: "mmh-1" })],
    { now: paidAt },
  );
  const importTime = T0 + 3 * 24 * 60 * 60 * 1000; // author imports the statement days later
  const summary = reconcile(db, { now: importTime });
  assert.equal(summary.matched, 1);
  const row = getIntent(db, intent.id);
  assert.equal(row.status, "confirmed");
  assert.equal(row.mmh_user_id, "u-123");
});

test("two MMH tips sharing a fixed QR amount are told apart by memo email", () => {
  const db = testDatabase();
  newIntent(db, { baseCents: 1990, now: T0, email: "alice@example.com", mmhUserId: "u-alice" });
  newIntent(db, { baseCents: 1990, now: T0, email: "bob@example.com", mmhUserId: "u-bob" });
  importLedgerEntries(
    db,
    [entry({ amountCents: 1990, paidAt: T0 + 60_000, memo: "支持 bob@example.com", externalId: "mmh-bob" })],
    { now: T0 },
  );
  assert.equal(reconcile(db, { now: T0 + 120_000 }).matched, 1);
  const bob = db.prepare("SELECT * FROM intents WHERE mmh_user_id = 'u-bob'").get();
  const alice = db.prepare("SELECT * FROM intents WHERE mmh_user_id = 'u-alice'").get();
  assert.equal(bob.status, "confirmed");
  assert.equal(alice.status, "pending");
});
