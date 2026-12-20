import { createHash, verify as verifySignature } from "node:crypto";

import { MATCH_GRACE_MS } from "./amounts.mjs";
import { logEvent } from "./db.mjs";
import {
  bindAfdianOrder,
  confirmIntent,
  getIntent,
  getIntentByAfdianOrderId,
  TipError,
} from "./intents.mjs";
import { importLedgerEntries } from "./ledger.mjs";
import { setEntryState } from "./reconcile.mjs";

/**
 * Afdian order status that means "paid". Afdian pushes every state change, so
 * anything else must be ignored instead of creating a ledger entry.
 */
export const AFDIAN_ORDER_PAID = 2;

/**
 * Platform public key used to sign webhook pushes since 2025-07-01. The signed
 * payload is `out_trade_no + user_id + plan_id + total_amount`, signature is
 * RSA-SHA256 in base64. Override with AFDIAN_WEBHOOK_PUBLIC_KEY if it rotates.
 */
export const AFDIAN_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAwwdaCg1Bt+UKZKs0R54y
lYnuANma49IpgoOwNmk3a0rhg/PQuhUJ0EOZSowIC44l0K3+fqGns3Ygi4AfmEfS
4EKbdk1ahSxu7Zkp2rHMt+R9GarQFQkwSS/5x1dYiHNVMiR8oIXDgjmvxuNes2Cr
8fw9dEF0xNBKdkKgG2qAawcN1nZrdyaKWtPVT9m2Hl0ddOO9thZmVLFOb9NVzgYf
jEgI+KWX6aY19Ka/ghv/L4t1IXmz9pctablN5S0CRWpJW3Cn0k6zSXgjVdKm4uN7
jRlgSRaf/Ind46vMCm3N2sgwxu/g3bnooW+db0iLo13zzuvyn727Q3UDQ0MmZcEW
MQIDAQAB
-----END PUBLIC KEY-----`;

/**
 * Afdian API signature: md5(token + "params" + params + "ts" + ts + "user_id" + user_id),
 * where `params` is the JSON string that is sent in the body.
 */
export function afdianSign({ token, userId, params, ts }) {
  return createHash("md5")
    .update(`${token}params${params}ts${ts}user_id${userId}`)
    .digest("hex");
}

export function verifyAfdianOrderSign(order, publicKey = AFDIAN_PUBLIC_KEY) {
  const signature = String(order?.sign ?? "").trim();
  if (!signature) return false;
  const signed = `${order.out_trade_no}${order.user_id}${order.plan_id}${order.total_amount}`;
  try {
    return verifySignature(
      "sha256",
      Buffer.from(signed, "utf8"),
      publicKey,
      Buffer.from(signature, "base64"),
    );
  } catch {
    return false;
  }
}

export function parseAfdianAmountCents(value) {
  const numeric = Number(String(value ?? "").replace(/[¥￥,\s]/g, ""));
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return Math.round(numeric * 100);
}

export function afdianOrderPaidAt(order, fallback = Date.now()) {
  const seconds = Number(order?.create_time);
  return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : fallback;
}

/**
 * Builds the order URL of the creator's pay-what-you-want page and embeds the
 * intent id, so the webhook can bind the payment even when two pending tips
 * share a price.
 *
 * Afdian ignores `custom_price` on a fixed-price plan; only the custom-amount
 * ("自选金额") plan honours it, and that plan lives on `/order/create?user_id=…`.
 * `custom_price` is the price **per month**, so `month=1` must be pinned or the
 * total multiplies by the number of months. The charge itself is one-off and
 * prepaid: the page says "赞助到期后不会自动续费".
 */
export function buildAfdianOrderLink({
  userId,
  price,
  customOrderId = null,
  remark = null,
  month = 1,
  apiBase = "https://afdian.com",
}) {
  if (!userId) throw new TipError("AFDIAN_USER_MISSING", "Afdian user id is not configured.", 503);
  const amount = String(price ?? "").trim();
  if (!amount) throw new TipError("AFDIAN_PRICE_MISSING", "Afdian order link needs an amount.", 500);
  const url = new URL("/order/create", apiBase);
  url.searchParams.set("user_id", userId);
  url.searchParams.set("custom_price", amount);
  url.searchParams.set("month", String(Number(month) || 1));
  if (customOrderId) url.searchParams.set("custom_order_id", customOrderId);
  if (remark) url.searchParams.set("remark", remark);
  return url.toString();
}

/** Afdian needs the creator id to build the pay-what-you-want order page. */
export function afdianEnabled(config) {
  return Boolean(config?.userId);
}

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** Accepts a bare intent id, `mmh:<id>` or any text that embeds the id. */
export function extractIntentId(customOrderId) {
  const text = String(customOrderId ?? "").trim();
  if (!text) return null;
  const match = UUID_PATTERN.exec(text);
  return match ? match[0] : null;
}

function insertOrderEntry(db, order, { amountCents, paidAt, now }) {
  const externalId = `afdian:${order.out_trade_no}`;
  importLedgerEntries(
    db,
    [
      {
        externalId,
        amountCents,
        paidAt,
        memo: order.remark ? String(order.remark).slice(0, 500) : null,
        counterparty: order.user_id ? String(order.user_id).slice(0, 200) : "afdian",
      },
    ],
    { now },
  );
  return db.prepare("SELECT * FROM ledger_entries WHERE external_id = ?").get(externalId);
}

function findIntentByOrder(db, order, { amountCents, now }) {
  const embeddedId = extractIntentId(order.custom_order_id);
  if (embeddedId) {
    const row = getIntent(db, embeddedId);
    if (row && (row.channel ?? "alipay") === "afdian") return row;
  }

  const rows = db
    .prepare(
      `SELECT * FROM intents
        WHERE channel = 'afdian'
          AND payable_cents = ?
          AND (
            status IN ('pending', 'claimed')
            OR (status = 'expired' AND expires_at + ? >= ?)
          )
          AND created_at <= ?
          AND expires_at >= ?
        ORDER BY created_at DESC`,
    )
    .all(amountCents, MATCH_GRACE_MS, now, now, now - MATCH_GRACE_MS);

  if (rows.length === 1) return rows[0];
  if (rows.length > 1) return rows;
  return null;
}

/**
 * Turns one paid Afdian order into a ledger entry and confirms the intent.
 *
 * Idempotent on out_trade_no: a repeated webhook push finds the existing intent
 * through afdian_order_id and only re-asserts the matched state.
 */
export function handleAfdianOrder(db, order, { now = Date.now() } = {}) {
  const outTradeNo = String(order?.out_trade_no ?? "").trim();
  if (!outTradeNo) throw new TipError("AFDIAN_ORDER_INVALID", "Afdian order has no out_trade_no.");

  if (Number(order.status) !== AFDIAN_ORDER_PAID) {
    logEvent(db, {
      kind: "afdian_unpaid",
      detail: `${outTradeNo}:${order.status}`,
      now,
    });
    return { state: "unpaid", orderId: outTradeNo };
  }

  const amountCents = parseAfdianAmountCents(order.total_amount);
  if (amountCents === null) {
    throw new TipError("AFDIAN_ORDER_INVALID", "Afdian order amount is not a positive number.");
  }
  const paidAt = afdianOrderPaidAt(order, now);
  const entry = insertOrderEntry(db, order, { amountCents, paidAt, now });

  const existing = getIntentByAfdianOrderId(db, outTradeNo);
  if (existing) {
    if (entry.status !== "matched" || entry.intent_id !== existing.id) {
      setEntryState(db, entry.id, "matched", existing.id);
    }
    if (existing.status !== "confirmed") {
      confirmIntent(db, { id: existing.id, entryId: entry.id, now, kind: "afdian" });
    }
    return { state: "duplicate", intentId: existing.id, entryId: entry.id, orderId: outTradeNo };
  }

  const found = findIntentByOrder(db, order, { amountCents, now });

  if (Array.isArray(found)) {
    setEntryState(db, entry.id, "ambiguous", null, found.map((row) => row.id));
    logEvent(db, {
      entryId: entry.id,
      kind: "afdian_ambiguous",
      detail: `${outTradeNo}:${found.length}`,
      now,
    });
    return { state: "ambiguous", orderId: outTradeNo, intentIds: found.map((row) => row.id) };
  }

  if (!found) {
    setEntryState(db, entry.id, "unmatched");
    logEvent(db, { entryId: entry.id, kind: "afdian_unmatched", detail: outTradeNo, now });
    return { state: "unmatched", orderId: outTradeNo };
  }

  bindAfdianOrder(db, { id: found.id, orderId: outTradeNo, remark: order.remark, now });
  confirmIntent(db, { id: found.id, entryId: entry.id, now, kind: "afdian" });
  setEntryState(db, entry.id, "matched", found.id);
  const amountMismatch = amountCents !== Number(found.payable_cents);
  if (amountMismatch) {
    // A fixed-price plan pays its own price, not the amount we quoted. Record
    // the truth (the ledger keeps the real amount) and leave a trail for the
    // admin instead of failing the confirmation.
    logEvent(db, {
      intentId: found.id,
      entryId: entry.id,
      kind: "afdian_amount_mismatch",
      detail: `${amountCents}:${found.payable_cents}`,
      now,
    });
  }
  logEvent(db, { intentId: found.id, entryId: entry.id, kind: "afdian_matched", detail: outTradeNo, now });
  return {
    state: "matched",
    intentId: found.id,
    entryId: entry.id,
    orderId: outTradeNo,
    amountMismatch,
  };
}

async function afdianApiPost(config, path, params, fetchImpl) {
  const ts = Math.floor(Date.now() / 1000);
  const paramText = JSON.stringify(params);
  let response;
  try {
    response = await fetchImpl(`${config.apiBase}/api/open/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        user_id: config.userId,
        params: paramText,
        ts,
        sign: afdianSign({ token: config.token, userId: config.userId, params: paramText, ts }),
      }),
    });
  } catch (error) {
    throw new TipError(
      "AFDIAN_API_UNREACHABLE",
      `Afdian API is unreachable: ${error?.message ?? "network error"}`,
      502,
    );
  }
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload || Number(payload.ec) !== 200) {
    throw new TipError(
      "AFDIAN_API_ERROR",
      payload?.em || `Afdian API returned HTTP ${response.status}.`,
      502,
    );
  }
  return payload.data ?? {};
}

/**
 * Re-queries one order and returns the authoritative copy. Used to confirm a
 * webhook that arrived without a signature (older platform versions).
 */
export async function fetchAfdianOrder(config, outTradeNo, { fetchImpl = fetch } = {}) {
  if (!config?.userId || !config?.token) {
    throw new TipError("AFDIAN_NOT_CONFIGURED", "Afdian API credentials are not configured.", 503);
  }
  const data = await afdianApiPost(config, "query-order", { out_trade_no: outTradeNo }, fetchImpl);
  const list = Array.isArray(data.list) ? data.list : [];
  return list.find((order) => String(order.out_trade_no) === String(outTradeNo)) ?? null;
}

/** Pulls recent orders so a missed webhook can still be reconciled by hand. */
export async function syncAfdianOrders(db, { config, now = Date.now(), fetchImpl = fetch, maxPages = 3 } = {}) {
  if (!config?.userId || !config?.token) {
    throw new TipError("AFDIAN_NOT_CONFIGURED", "Afdian API credentials are not configured.", 503);
  }
  const summary = { pages: 0, scanned: 0, matched: 0, duplicate: 0, unmatched: 0, ambiguous: 0, skipped: 0, failed: 0 };
  for (let page = 1; page <= maxPages; page += 1) {
    const data = await afdianApiPost(config, "query-order", { page }, fetchImpl);
    const list = Array.isArray(data.list) ? data.list : [];
    summary.pages += 1;
    summary.scanned += list.length;
    for (const order of list) {
      if (Number(order.status) !== AFDIAN_ORDER_PAID) {
        summary.skipped += 1;
        continue;
      }
      try {
        const result = handleAfdianOrder(db, order, { now });
        if (result.state === "matched") summary.matched += 1;
        else if (result.state === "duplicate") summary.duplicate += 1;
        else if (result.state === "ambiguous") summary.ambiguous += 1;
        else summary.unmatched += 1;
      } catch {
        summary.failed += 1;
      }
    }
    const totalPage = Number(data.total_page ?? 1);
    if (!list.length || page >= totalPage) break;
  }
  return summary;
}
