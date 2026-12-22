import { timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { URL } from "node:url";

import { INTENT_TTL_MS, MATCH_GRACE_MS, formatCents } from "./amounts.mjs";
import {
  afdianEnabled,
  buildAfdianOrderLink,
  fetchAfdianOrder,
  handleAfdianOrder,
  syncAfdianOrders,
  verifyAfdianOrderSign,
} from "./afdian.mjs";
import { logEvent } from "./db.mjs";
import { claimIntent, createIntent, getIntent, listIntents, normalizeChannel, normalizeEmail, normalizeMmhUserId, parseBaseCents, publicIntent, rejectIntent, TipError } from "./intents.mjs";
import { importLedgerEntries, parseStatementInput } from "./ledger.mjs";
import { attachEntryToIntent, reconcile } from "./reconcile.mjs";
import { renderAdminPage } from "./admin-page.mjs";

const MAX_BODY_BYTES = 5 * 1024 * 1024;
const CREATE_WINDOW_MS = 10 * 60 * 1000;
const MAX_CREATES_PER_WINDOW = 20;
const MAX_ACTIVE_PER_IP = 10;

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function sendHtml(res, status, html) {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(html);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new TipError("BODY_TOO_LARGE", "Request body is too large.", 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJson(req) {
  const buffer = await readBody(req);
  if (buffer.length === 0) return {};
  try {
    return JSON.parse(buffer.toString("utf8"));
  } catch {
    throw new TipError("INVALID_JSON", "Request body must be valid JSON.");
  }
}

function clientIp(req) {
  const forwarded = req.headers["cf-connecting-ip"] ?? req.headers["x-real-ip"];
  if (typeof forwarded === "string" && forwarded.trim()) return forwarded.trim();
  const header = req.headers["x-forwarded-for"];
  if (typeof header === "string" && header.trim()) return header.split(",")[0].trim();
  return req.socket.remoteAddress ?? "unknown";
}

function tokenMatches(expected, provided) {
  if (!expected || !provided) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function createTipHandlers({ db, adminToken, now = () => Date.now(), random, afdian = null, fetchImpl = fetch }) {
  const createsByIp = new Map();

  function afdianLinkFor(row) {
    if (!row || (row.channel ?? "alipay") !== "afdian" || !afdianEnabled(afdian)) return undefined;
    return buildAfdianOrderLink({
      userId: afdian.userId,
      price: formatCents(Number(row.base_cents)),
      customOrderId: row.id,
      apiBase: afdian.apiBase,
    });
  }

  function publicPayload(row, current) {
    const link = afdianLinkFor(row);
    return {
      ...publicIntent(row),
      ...(link ? { orderLink: link } : {}),
      serverNow: current,
    };
  }

  function guardCreate(ip) {
    const current = now();
    const stamps = (createsByIp.get(ip) ?? []).filter((stamp) => current - stamp < CREATE_WINDOW_MS);
    if (stamps.length >= MAX_CREATES_PER_WINDOW) {
      throw new TipError("RATE_LIMITED", "Too many tips from this address. Try again later.", 429);
    }
    const active = db
      .prepare(
        "SELECT COUNT(*) AS count FROM intents WHERE client_ip = ? AND status IN ('pending', 'claimed')",
      )
      .get(ip);
    if (Number(active?.count ?? 0) >= MAX_ACTIVE_PER_IP) {
      throw new TipError("TOO_MANY_ACTIVE", "Too many open tips from this address.", 429);
    }
    stamps.push(current);
    createsByIp.set(ip, stamps);
  }

  function requireAdmin(req, url) {
    const headerToken =
      req.headers["x-admin-token"] ??
      (typeof req.headers.authorization === "string" && req.headers.authorization.startsWith("Bearer ")
        ? req.headers.authorization.slice(7)
        : "");
    const token = typeof headerToken === "string" ? headerToken.trim() : "";
    let provided = token;
    if (!provided && url.pathname === "/admin") provided = url.searchParams.get("token") ?? "";
    if (!tokenMatches(adminToken, provided)) {
      throw new TipError("UNAUTHORIZED", "Admin token is missing or invalid.", 401);
    }
  }

  function requestBaseCents(body) {
    if (Number.isFinite(body?.amountCents)) return parseBaseCents(body.amountCents);
    if (body?.amount !== undefined) {
      const numeric = Number(body.amount);
      if (!Number.isFinite(numeric)) throw new TipError("INVALID_AMOUNT", "Enter a valid amount.");
      return parseBaseCents(Math.round(numeric * 100));
    }
    throw new TipError("INVALID_AMOUNT", "An amount is required.");
  }

  async function handle(req, res) {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = req.method ?? "GET";
    const current = now();

    if (path === "/api/health" && method === "GET") {
      return sendJson(res, 200, {
        ok: true,
        data: {
          now: current,
          ttlMs: INTENT_TTL_MS,
          graceMs: MATCH_GRACE_MS,
          channels: { alipay: true, afdian: afdianEnabled(afdian) },
        },
      });
    }

    if (path === "/api/channels" && method === "GET") {
      return sendJson(res, 200, {
        ok: true,
        data: { alipay: { enabled: true }, afdian: { enabled: afdianEnabled(afdian) } },
      });
    }

    if (path === "/api/webhooks/afdian" && method === "POST") {
      const body = await readJson(req);
      const order = body?.data?.order ?? body?.order ?? null;
      if (!order) throw new TipError("AFDIAN_ORDER_INVALID", "Payload has no order.", 400);

      let verified = false;
      if (order.sign) {
        verified = verifyAfdianOrderSign(order, afdian?.webhookPublicKey);
        if (!verified) {
          throw new TipError("AFDIAN_BAD_SIGNATURE", "Webhook signature is invalid.", 401);
        }
      }
      if (!verified && afdian?.allowUnsigned) verified = true;

      // Pushes from platform versions before 2025-07 are unsigned; the API copy
      // is authoritative and also re-checks status and amount.
      let authoritative = order;
      if (!verified) {
        if (!afdianEnabled(afdian) || !afdian?.userId || !afdian?.token) {
          throw new TipError("AFDIAN_UNVERIFIED", "Webhook cannot be verified.", 401);
        }
        authoritative = await fetchAfdianOrder(afdian, order.out_trade_no, { fetchImpl });
        if (!authoritative) {
          throw new TipError("AFDIAN_ORDER_NOT_FOUND", "Afdian order was not found.", 404);
        }
      }

      const result = handleAfdianOrder(db, authoritative, { now: current });
      logEvent(db, { kind: "afdian_webhook", detail: JSON.stringify(result), now: current });
      return sendJson(res, 200, { ec: 200, em: "" });
    }

    if (path === "/api/intents" && method === "POST") {
      const ip = clientIp(req);
      guardCreate(ip);
      const body = await readJson(req);
      const email = normalizeEmail(body?.email);
      const channel = normalizeChannel(body?.channel);
      const baseCents = requestBaseCents(body);
      if (channel === "afdian" && !afdianEnabled(afdian)) {
        throw new TipError("CHANNEL_UNAVAILABLE", "Afdian is not configured.", 400);
      }
      const row = createIntent(db, {
        baseCents,
        tier: body?.tier,
        email,
        note: body?.note,
        source: body?.source,
        mmhUserId: normalizeMmhUserId(body?.mmhUserId),
        channel,
        clientIp: ip,
        now: current,
        random,
      });
      const payload = publicPayload(row, current);
      return sendJson(res, 201, { ok: true, data: payload });
    }

    const intentMatch = /^\/api\/intents\/([A-Za-z0-9-]{8,64})(\/claim)?$/.exec(path);
    if (intentMatch) {
      const [, id, claim] = intentMatch;
      if (claim && method === "POST") {
        const body = await readJson(req);
        const row = claimIntent(db, { id, email: normalizeEmail(body?.email), now: current });
        return sendJson(res, 200, { ok: true, data: publicPayload(row, current) });
      }
      if (!claim && method === "GET") {
        const row = getIntent(db, id);
        if (!row) throw new TipError("INTENT_NOT_FOUND", "Tip intent was not found.", 404);
        return sendJson(res, 200, { ok: true, data: publicPayload(row, current) });
      }
    }

    if (path === "/admin" && method === "GET") {
      requireAdmin(req, url);
      return sendHtml(res, 200, renderAdminPage());
    }

    if (path.startsWith("/api/admin/")) {
      requireAdmin(req, url);

      if (path === "/api/admin/intents" && method === "GET") {
        const status = url.searchParams.get("status");
        const rows = listIntents(db, { status, limit: url.searchParams.get("limit") });
        return sendJson(res, 200, {
          ok: true,
          data: rows.map((row) => ({
            ...publicIntent(row),
            email: row.email,
            source: row.source,
            note: row.note,
            afdianOrderId: row.afdian_order_id,
            afdianRemark: row.afdian_remark,
            ledgerEntryId: row.ledger_entry_id,
          })),
        });
      }

      if (path === "/api/admin/entries" && method === "GET") {
        const status = url.searchParams.get("status") ?? "ambiguous";
        const rows =
          status === "all"
            ? db.prepare("SELECT * FROM ledger_entries ORDER BY paid_at DESC LIMIT 200").all()
            : db
                .prepare("SELECT * FROM ledger_entries WHERE status = ? ORDER BY paid_at DESC LIMIT 200")
                .all(status);
        return sendJson(res, 200, { ok: true, data: rows });
      }

      if (path === "/api/admin/ledger/import" && method === "POST") {
        const raw = await readBody(req);
        const contentType = String(req.headers["content-type"] ?? "");
        let input;
        if (contentType.includes("application/json")) {
          const parsed = JSON.parse(raw.toString("utf8") || "[]");
          input = Array.isArray(parsed) ? parsed : parsed?.entries;
        } else {
          input = raw;
        }
        const entries = parseStatementInput(input);
        const imported = importLedgerEntries(db, entries, { now: current });
        const summary = reconcile(db, { now: current });
        logEvent(db, { kind: "import", detail: JSON.stringify(imported), now: current });
        return sendJson(res, 200, { ok: true, data: { ...imported, reconcile: summary } });
      }

      if (path === "/api/admin/reconcile" && method === "POST") {
        return sendJson(res, 200, { ok: true, data: reconcile(db, { now: current }) });
      }

      if (path === "/api/admin/afdian/sync" && method === "POST") {
        const summary = await syncAfdianOrders(db, {
          config: afdian,
          now: current,
          fetchImpl,
          maxPages: Number(url.searchParams.get("pages") ?? 3),
        });
        logEvent(db, { kind: "afdian_sync", detail: JSON.stringify(summary), now: current });
        return sendJson(res, 200, { ok: true, data: summary });
      }

      const adminIntentMatch = /^\/api\/admin\/intents\/([A-Za-z0-9-]{8,64})\/(confirm|reject)$/.exec(path);
      if (adminIntentMatch && method === "POST") {
        const [, id, action] = adminIntentMatch;
        const body = await readJson(req);
        if (action === "confirm") {
          const row = attachEntryToIntent(db, { intentId: id, entryId: body?.entryId, now: current });
          return sendJson(res, 200, { ok: true, data: publicIntent(row) });
        }
        const row = rejectIntent(db, { id, reason: body?.reason, now: current });
        return sendJson(res, 200, { ok: true, data: publicIntent(row) });
      }
    }

    throw new TipError("NOT_FOUND", "Not found.", 404);
  }

  return async function handler(req, res) {
    try {
      await handle(req, res);
    } catch (error) {
      if (error instanceof TipError) {
        return sendJson(res, error.status, { ok: false, code: error.code, error: error.message });
      }
      console.error("[tip-server]", error);
      return sendJson(res, 500, { ok: false, code: "INTERNAL", error: "Internal server error." });
    }
  };
}

export function createTipServer(options) {
  const handler = createTipHandlers(options);
  return createHttpServer((req, res) => {
    handler(req, res).catch((error) => {
      console.error("[tip-server] unhandled", error);
      if (!res.headersSent) sendJson(res, 500, { ok: false, code: "INTERNAL", error: "Internal server error." });
      else res.end();
    });
  });
}
