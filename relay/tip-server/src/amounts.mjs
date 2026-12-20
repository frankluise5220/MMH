import { randomInt } from "node:crypto";

/**
 * Tail range added on top of the tier price. A tail of 0 is deliberately not
 * used: the payer must pay a visibly different amount than the plain price,
 * otherwise a forgetful payer who types 19.90 would be indistinguishable from
 * any other visitor paying the standard price.
 */
export const TAIL_MIN_CENTS = 1;
export const TAIL_MAX_CENTS = 99;

/** How long a quoted amount stays valid before it is released. */
export const INTENT_TTL_MS = 30 * 60 * 1000;

/** Late payments are still matched this long after the quote expired. */
export const MATCH_GRACE_MS = 30 * 60 * 1000;

/** Payments made slightly before the quote was created are still considered. */
export const EARLY_TOLERANCE_MS = 5 * 60 * 1000;

export const MIN_BASE_CENTS = 100;
export const MAX_BASE_CENTS = 9999999;

/** Marks pending quotes that ran out of time. Cooldown starts at this moment. */
export function expireIntents(db, now) {
  const result = db
    .prepare(
      `UPDATE intents
          SET status = 'expired', updated_at = ?
        WHERE status IN ('pending', 'claimed') AND expires_at < ?`,
    )
    .run(now, now);
  return Number(result.changes ?? 0);
}

/**
 * Picks an unused payable amount for `baseCents`.
 *
 * An amount stays blocked while any intent can still claim a payment for it:
 * live intents, and expired/rejected intents that are still inside the late
 * payment window. Reusing an amount earlier would let one transfer fit two
 * tips and make the import ambiguous.
 *
 * Returns null when the 99 tails are exhausted, which the caller turns into a
 * "try again later" response instead of reusing a live amount.
 */
export function allocatePayableCents(db, { baseCents, now, random = randomInt }) {
  const blocked = new Set();
  const rows = db
    .prepare(
      `SELECT payable_cents AS cents FROM intents
        WHERE status IN ('pending', 'claimed')
           OR (status IN ('expired', 'rejected') AND expires_at + ? > ?)`,
    )
    .all(MATCH_GRACE_MS, now);
  for (const row of rows) blocked.add(Number(row.cents));

  const free = [];
  for (let tail = TAIL_MIN_CENTS; tail <= TAIL_MAX_CENTS; tail += 1) {
    const cents = baseCents + tail;
    if (!blocked.has(cents)) free.push(cents);
  }
  if (free.length === 0) return null;
  return free[random(free.length)];
}

export function formatCents(cents) {
  const value = Number(cents);
  const sign = value < 0 ? "-" : "";
  const abs = Math.abs(value);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}
