import { randomUUID } from "node:crypto";

import {
  INTENT_TTL_MS,
  MAX_BASE_CENTS,
  MIN_BASE_CENTS,
  allocatePayableCents,
  expireIntents,
} from "./amounts.mjs";
import { logEvent } from "./db.mjs";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ACTIVE_STATUSES = new Set(["pending", "claimed"]);

export class TipError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function normalizeEmail(value) {
  if (typeof value !== "string") return null;
  const email = value.trim();
  if (!email) return null;
  if (email.length > 320 || !EMAIL_PATTERN.test(email)) {
    throw new TipError("INVALID_EMAIL", "Enter a valid email address.");
  }
  return email;
}

export function parseBaseCents(value) {
  const numeric = typeof value === "string" ? Number(value.trim()) : Number(value);
  if (!Number.isFinite(numeric)) {
    throw new TipError("INVALID_AMOUNT", "Enter a valid amount.");
  }
  const cents = Math.round(numeric);
  if (cents < MIN_BASE_CENTS || cents > MAX_BASE_CENTS) {
    throw new TipError("INVALID_AMOUNT", "Amount is out of range.");
  }
  return cents;
}

function normalizeTier(value) {
  if (typeof value !== "string") return "custom";
  const tier = value.trim().slice(0, 32);
  return tier || "custom";
}

export const CHANNELS = new Set(["alipay", "afdian"]);

export function normalizeChannel(value) {
  if (value === undefined || value === null || value === "") return "alipay";
  const channel = String(value).trim().toLowerCase();
  if (!CHANNELS.has(channel)) {
    throw new TipError("INVALID_CHANNEL", "Unsupported tip channel.");
  }
  return channel;
}

/** MMH passes its signed-in user id so the tip can be tied to an account. */
export function normalizeMmhUserId(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64) return null;
  return trimmed;
}

export function publicIntent(row) {
  if (!row) return null;
  return {
    id: row.id,
    channel: row.channel ?? "alipay",
    tier: row.tier,
    baseCents: Number(row.base_cents),
    payableCents: Number(row.payable_cents),
    status: row.status,
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    claimedAt: row.claimed_at === null ? null : Number(row.claimed_at),
    confirmedAt: row.confirmed_at === null ? null : Number(row.confirmed_at),
    mmhUserId: row.mmh_user_id ?? null,
  };
}

/**
 * Reserves a payable amount for one tip and stores the intent.
 *
 * Alipay is matched by amount, so the quoted amount gets a random 1-99 cent
 * tail and stays globally unique while the quote is live; the insert can still
 * lose a race against a concurrent request that grabbed the same amount
 * between allocation and write, and the partial unique index then throws, so we
 * retry with a fresh allocation.
 *
 * Afdian orders arrive with a custom_order_id that carries the intent id, so
 * no tail is added: the payer sees the plain tier price and the order is bound
 * by id rather than by amount.
 */
export function createIntent(db, options) {
  const {
    baseCents,
    tier = "custom",
    email = null,
    note = null,
    source = null,
    mmhUserId = null,
    channel = "alipay",
    clientIp = null,
    now = Date.now(),
    ttlMs = INTENT_TTL_MS,
    random,
  } = options;

  const normalizedChannel = normalizeChannel(channel);
  const normalizedMmhUserId = normalizeMmhUserId(mmhUserId);
  expireIntents(db, now);

  const insert = db.prepare(
    `INSERT INTO intents
       (id, base_cents, payable_cents, tier, email, status, source, note, mmh_user_id, channel,
        client_ip, created_at, expires_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  if (normalizedChannel === "afdian") {
    const id = randomUUID();
    const expiresAt = now + ttlMs;
    insert.run(
      id,
      baseCents,
      baseCents,
      normalizeTier(tier),
      email,
      source ? String(source).slice(0, 120) : null,
      note ? String(note).slice(0, 500) : null,
      normalizedMmhUserId,
      normalizedChannel,
      clientIp,
      now,
      expiresAt,
      now,
    );
    logEvent(db, { intentId: id, kind: "created", detail: `afdian:${baseCents}`, now });
    return getIntent(db, id);
  }

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const payableCents = allocatePayableCents(db, { baseCents, now, random });
    if (payableCents === null) {
      throw new TipError(
        "AMOUNTS_EXHAUSTED",
        "No payable amount is available right now. Please try again in a few minutes.",
        429,
      );
    }
    const id = randomUUID();
    const expiresAt = now + ttlMs;
    try {
      insert.run(
        id,
        baseCents,
        payableCents,
        normalizeTier(tier),
        email,
        source ? String(source).slice(0, 120) : null,
        note ? String(note).slice(0, 500) : null,
        normalizedMmhUserId,
        normalizedChannel,
        clientIp,
        now,
        expiresAt,
        now,
      );
      logEvent(db, { intentId: id, kind: "created", detail: String(payableCents), now });
      return getIntent(db, id);
    } catch (error) {
      if (!/UNIQUE|constraint/i.test(String(error?.message ?? ""))) throw error;
    }
  }
  throw new TipError("AMOUNTS_EXHAUSTED", "Could not reserve a payable amount.", 429);
}

export function getIntent(db, id) {
  return db.prepare("SELECT * FROM intents WHERE id = ?").get(id) ?? null;
}

export function getIntentByAfdianOrderId(db, orderId) {
  return db.prepare("SELECT * FROM intents WHERE afdian_order_id = ?").get(orderId) ?? null;
}

/** Records the Afdian order that pays this intent (idempotent). */
export function bindAfdianOrder(db, { id, orderId, remark = null, now = Date.now() }) {
  db.prepare(
    `UPDATE intents
        SET afdian_order_id = COALESCE(afdian_order_id, ?),
            afdian_remark = COALESCE(?, afdian_remark),
            updated_at = ?
      WHERE id = ?`,
  ).run(orderId, remark ? String(remark).slice(0, 500) : null, now, id);
  return getIntent(db, id);
}

/** Marks the quote as "the payer says they paid"; the amount stays reserved. */
export function claimIntent(db, { id, email = null, now = Date.now() }) {
  const row = getIntent(db, id);
  if (!row) throw new TipError("INTENT_NOT_FOUND", "Tip intent was not found.", 404);
  if (!ACTIVE_STATUSES.has(row.status)) return row;
  db.prepare(
    `UPDATE intents
        SET status = 'claimed', claimed_at = ?, updated_at = ?,
            email = COALESCE(?, email)
      WHERE id = ? AND status IN ('pending', 'claimed')`,
  ).run(now, now, email, id);
  logEvent(db, { intentId: id, kind: "claimed", now });
  return getIntent(db, id);
}

export function confirmIntent(db, { id, entryId = null, now = Date.now(), kind = "confirmed" }) {
  const row = getIntent(db, id);
  if (!row) throw new TipError("INTENT_NOT_FOUND", "Tip intent was not found.", 404);
  if (row.status === "confirmed") return row;
  db.prepare(
    `UPDATE intents
        SET status = 'confirmed', confirmed_at = ?, updated_at = ?, ledger_entry_id = ?
      WHERE id = ?`,
  ).run(now, now, entryId, id);
  logEvent(db, { intentId: id, entryId, kind, now });
  return getIntent(db, id);
}

export function rejectIntent(db, { id, reason = null, now = Date.now() }) {
  const row = getIntent(db, id);
  if (!row) throw new TipError("INTENT_NOT_FOUND", "Tip intent was not found.", 404);
  if (row.status === "confirmed") {
    throw new TipError("INTENT_ALREADY_CONFIRMED", "Confirmed tips cannot be rejected.", 409);
  }
  db.prepare(
    "UPDATE intents SET status = 'rejected', updated_at = ? WHERE id = ?",
  ).run(now, id);
  logEvent(db, { intentId: id, kind: "rejected", detail: reason, now });
  return getIntent(db, id);
}

export function listIntents(db, { status = null, limit = 100 } = {}) {
  const capped = Math.min(Math.max(Number(limit) || 100, 1), 500);
  if (status) {
    return db
      .prepare("SELECT * FROM intents WHERE status = ? ORDER BY created_at DESC LIMIT ?")
      .all(status, capped);
  }
  return db.prepare("SELECT * FROM intents ORDER BY created_at DESC LIMIT ?").all(capped);
}
