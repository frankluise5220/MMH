import assert from "node:assert/strict";
import test from "node:test";

import { MATCH_GRACE_MS, TAIL_MAX_CENTS, TAIL_MIN_CENTS, allocatePayableCents, expireIntents, formatCents } from "../src/amounts.mjs";
import { TipError, createIntent } from "../src/intents.mjs";
import { fixedRandom, newIntent, testDatabase } from "./helpers.mjs";

const T0 = Date.UTC(2026, 10, 29, 4, 0, 0);

test("allocates a tail between 0.01 and 0.99 on top of the base amount", () => {
  const db = testDatabase();
  const intent = newIntent(db, { baseCents: 1990, now: T0 });
  assert.equal(intent.payable_cents, 1991);
  assert.ok(intent.payable_cents - intent.base_cents >= TAIL_MIN_CENTS);
  assert.ok(intent.payable_cents - intent.base_cents <= TAIL_MAX_CENTS);
});

test("never hands out the same amount twice while a quote is live", () => {
  const db = testDatabase();
  const amounts = new Set();
  for (let i = 0; i < 99; i += 1) {
    const intent = createIntent(db, { baseCents: 1990, tier: "19.90", now: T0, random: fixedRandom() });
    amounts.add(intent.payable_cents);
  }
  assert.equal(amounts.size, 99);
  assert.throws(
    () => createIntent(db, { baseCents: 1990, tier: "19.90", now: T0, random: fixedRandom() }),
    (error) => error instanceof TipError && error.code === "AMOUNTS_EXHAUSTED",
  );
});

test("keeps an expired amount blocked during the late payment window, then reuses it", () => {
  const db = testDatabase();
  const first = newIntent(db, { baseCents: 1990, now: T0 });
  expireIntents(db, T0 + 31 * 60 * 1000);
  const duringGrace = allocatePayableCents(db, { baseCents: 1990, now: T0 + 31 * 60 * 1000, random: fixedRandom() });
  assert.notEqual(duringGrace, first.payable_cents);
  const later = T0 + 60 * 60 * 1000 + MATCH_GRACE_MS + 1;
  assert.equal(allocatePayableCents(db, { baseCents: 1990, now: later, random: fixedRandom() }), first.payable_cents);
});

test("different tiers may reuse the same tail but not the same amount", () => {
  const db = testDatabase();
  const cheap = newIntent(db, { baseCents: 990, tier: "9.90", now: T0 });
  const normal = newIntent(db, { baseCents: 1990, tier: "19.90", now: T0 });
  assert.equal(cheap.payable_cents, 991);
  assert.equal(normal.payable_cents, 1991);
});

test("formats cents without floating point drift", () => {
  assert.equal(formatCents(1991), "19.91");
  assert.equal(formatCents(5), "0.05");
  assert.equal(formatCents(1000000), "10000.00");
});
