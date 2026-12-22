import { EARLY_TOLERANCE_MS, MATCH_GRACE_MS, expireIntents } from "./amounts.mjs";
import { logEvent } from "./db.mjs";
import { confirmIntent, getIntent, TipError } from "./intents.mjs";

function memoConfirmsIntent(intent, memo) {
  if (!memo) return false;
  const text = memo.toLowerCase();
  if (text.includes(intent.id.slice(0, 8).toLowerCase())) return true;
  if (intent.email && text.includes(intent.email.toLowerCase())) return true;
  return false;
}

export function setEntryState(db, entryId, status, intentId = null, candidates = null) {
  db.prepare(
    "UPDATE ledger_entries SET status = ?, intent_id = ?, candidates = ? WHERE id = ?",
  ).run(status, intentId, candidates ? JSON.stringify(candidates) : null, entryId);
}

/**
 * Matches one statement line against live intents.
 *
 * The amount alone identifies the tip; the time window rejects stale quotes
 * that happen to share the amount. A memo containing the intent id prefix or
 * the payer's email wins over the amount-only match, and anything with more
 * than one plausible owner is parked as ambiguous instead of being guessed.
 */
export function matchEntry(db, entry, now = Date.now()) {
  const DAY_MS = 24 * 60 * 60 * 1000;

  // MMH-linked tips carry the donor's userId and are matched by the email the
  // payer wrote into the Alipay memo. MMH pays a fixed-QR amount and the author
  // may import the statement long after the self-report, so generated amount
  // tails and the short quote TTL cannot be used for these. The memo email is
  // the identity anchor the sponsor page already asks the payer to fill in.
  const mmhCandidates = db
    .prepare(
      `SELECT * FROM intents
        WHERE mmh_user_id IS NOT NULL
          AND channel = 'alipay'
          AND status IN ('pending', 'claimed', 'expired')
          AND created_at BETWEEN ? AND ?`,
    )
    .all(entry.paid_at - DAY_MS, entry.paid_at + DAY_MS);
  const mmhStrong = mmhCandidates.filter((intent) => memoConfirmsIntent(intent, entry.memo));
  if (mmhStrong.length > 0) {
    const byAmount = mmhStrong.filter((intent) => Number(intent.payable_cents) === entry.amount_cents);
    const chosen = byAmount.length === 1 ? byAmount[0] : mmhStrong.length === 1 ? mmhStrong[0] : null;
    if (chosen) {
      confirmIntent(db, { id: chosen.id, entryId: entry.id, now, kind: "matched" });
      setEntryState(db, entry.id, "matched", chosen.id);
      return { state: "matched", intentId: chosen.id };
    }
    setEntryState(db, entry.id, "ambiguous", null, mmhStrong.map((intent) => intent.id));
    logEvent(db, { entryId: entry.id, kind: "ambiguous", detail: String(mmhStrong.length), now });
    return { state: "ambiguous", intentIds: mmhStrong.map((intent) => intent.id) };
  }

  const candidates = db
    .prepare(
      `SELECT * FROM intents
        WHERE payable_cents = ?
          AND mmh_user_id IS NULL
          AND channel = 'alipay'
          AND (
            status IN ('pending', 'claimed')
            OR (status = 'expired' AND expires_at + ? >= ?)
          )
          AND created_at <= ?
          AND expires_at >= ?
        ORDER BY created_at DESC`,
    )
    .all(
      entry.amount_cents,
      MATCH_GRACE_MS,
      entry.paid_at,
      entry.paid_at + EARLY_TOLERANCE_MS,
      entry.paid_at - MATCH_GRACE_MS,
    );

  const strong = candidates.filter((intent) => memoConfirmsIntent(intent, entry.memo));
  let chosen = null;
  if (strong.length === 1) {
    chosen = strong[0];
  } else if (strong.length === 0 && candidates.length === 1) {
    chosen = candidates[0];
  }

  if (chosen) {
    confirmIntent(db, { id: chosen.id, entryId: entry.id, now, kind: "matched" });
    setEntryState(db, entry.id, "matched", chosen.id);
    return { state: "matched", intentId: chosen.id };
  }

  if (candidates.length > 1) {
    setEntryState(db, entry.id, "ambiguous", null, candidates.map((intent) => intent.id));
    logEvent(db, {
      entryId: entry.id,
      kind: "ambiguous",
      detail: String(candidates.length),
      now,
    });
    return { state: "ambiguous", intentIds: candidates.map((intent) => intent.id) };
  }

  setEntryState(db, entry.id, "unmatched");
  return { state: "unmatched" };
}

export function reconcile(db, { now = Date.now() } = {}) {
  expireIntents(db, now);
  const entries = db
    .prepare(
      "SELECT * FROM ledger_entries WHERE status IN ('unmatched', 'ambiguous') ORDER BY paid_at ASC",
    )
    .all();
  const summary = { checked: entries.length, matched: 0, ambiguous: 0, unmatched: 0, matches: [] };
  for (const entry of entries) {
    const outcome = matchEntry(db, entry, now);
    if (outcome.state === "matched") {
      summary.matched += 1;
      summary.matches.push({ intentId: outcome.intentId, entryId: entry.id });
    } else if (outcome.state === "ambiguous") {
      summary.ambiguous += 1;
    } else {
      summary.unmatched += 1;
    }
  }
  return summary;
}

/** Admin override: bind a statement line to a tip even when the amount differs. */
export function attachEntryToIntent(db, { intentId, entryId, now = Date.now() }) {
  const intent = getIntent(db, intentId);
  if (!intent) throw new TipError("INTENT_NOT_FOUND", "Tip intent was not found.", 404);
  if (intent.status === "rejected") {
    throw new TipError("INTENT_REJECTED", "A rejected tip cannot be confirmed.", 409);
  }
  if (entryId) {
    const entry = db.prepare("SELECT * FROM ledger_entries WHERE id = ?").get(entryId);
    if (!entry) throw new TipError("ENTRY_NOT_FOUND", "Statement line was not found.", 404);
    if (entry.intent_id && entry.intent_id !== intentId) {
      throw new TipError("ENTRY_ALREADY_MATCHED", "Statement line is already matched.", 409);
    }
    setEntryState(db, entryId, "matched", intentId);
  }
  return confirmIntent(db, { id: intentId, entryId: entryId ?? null, now, kind: "manual" });
}
