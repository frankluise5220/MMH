import assert from "node:assert/strict";
import { generateKeyPairSync, sign as signPayload } from "node:crypto";
import test from "node:test";

import {
  afdianSign,
  buildAfdianOrderLink,
  extractIntentId,
  handleAfdianOrder,
  syncAfdianOrders,
  verifyAfdianOrderSign,
} from "../src/afdian.mjs";
import { createTipServer } from "../src/http.mjs";
import { createIntent, getIntent } from "../src/intents.mjs";
import { matchEntry } from "../src/reconcile.mjs";
import { fixedRandom, testDatabase } from "./helpers.mjs";

const ADMIN_TOKEN = "test-admin-token-0123456789";
const NOW = Date.UTC(2026, 10, 29, 4, 0, 0);

function afdianIntent(db, { baseCents = 1990, tier = "19.90", now = NOW } = {}) {
  return createIntent(db, {
    baseCents,
    tier,
    channel: "afdian",
    now,
    random: fixedRandom(),
  });
}

function paidOrder(overrides = {}) {
  return {
    out_trade_no: "202611292200100000000000001",
    custom_order_id: null,
    user_id: "afdian-user-1",
    plan_id: "plan_1990",
    total_amount: "19.90",
    status: 2,
    remark: "",
    create_time: Math.floor(NOW / 1000),
    ...overrides,
  };
}

function countEntries(db) {
  return Number(db.prepare("SELECT COUNT(*) AS count FROM ledger_entries").get().count);
}

test("afdian intents keep the plain price while alipay still gets a unique tail", () => {
  const db = testDatabase();
  try {
    const first = afdianIntent(db);
    const second = afdianIntent(db);
    assert.equal(first.payable_cents, 1990);
    assert.equal(second.payable_cents, 1990, "afdian intents are bound by id, not by amount");

    const alipay = createIntent(db, {
      baseCents: 1990,
      tier: "19.90",
      now: NOW,
      random: fixedRandom(),
    });
    assert.equal(alipay.payable_cents, 1991);
    assert.equal(alipay.channel, "alipay");
  } finally {
    db.close();
  }
});

test("afdianSign matches the documented example", () => {
  assert.equal(
    afdianSign({ token: "123", userId: "abc", params: '{"a":333}', ts: 1624339905 }),
    "a4acc28b81598b7e5d84ebdc3e91710c",
  );
});

test("verifies the RSA-SHA256 webhook signature over the order fields", () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = publicKey.export({ type: "spki", format: "pem" });
  const order = { out_trade_no: "A1", user_id: "u1", plan_id: "p1", total_amount: "9.90" };
  const signature = signPayload(
    "sha256",
    Buffer.from(`${order.out_trade_no}${order.user_id}${order.plan_id}${order.total_amount}`),
    privateKey,
  ).toString("base64");

  assert.equal(verifyAfdianOrderSign({ ...order, sign: signature }, pem), true);
  assert.equal(verifyAfdianOrderSign({ ...order, total_amount: "99.90", sign: signature }, pem), false);
  assert.equal(verifyAfdianOrderSign({ ...order }, pem), false);
});

test("builds a pay-what-you-want link that carries the amount and the intent id", () => {
  const link = new URL(
    buildAfdianOrderLink({
      userId: "creator-1",
      price: "50.00",
      customOrderId: "11111111-2222-3333-4444-555555555555",
      apiBase: "https://afdian.com",
    }),
  );
  assert.equal(link.pathname, "/order/create");
  assert.equal(link.searchParams.get("user_id"), "creator-1");
  assert.equal(link.searchParams.get("custom_price"), "50.00");
  assert.equal(link.searchParams.get("month"), "1", "custom_price is per month; the month must be pinned");
  assert.equal(link.searchParams.get("custom_order_id"), "11111111-2222-3333-4444-555555555555");
  assert.equal(link.searchParams.get("plan_id"), null);
  assert.equal(link.searchParams.get("sku"), null);
});

test("extractIntentId accepts a bare id, a prefixed id or surrounding text", () => {
  const id = "11111111-2222-3333-4444-555555555555";
  assert.equal(extractIntentId(id), id);
  assert.equal(extractIntentId(`mmh:${id}`), id);
  assert.equal(extractIntentId(`note-${id}-end`), id);
  assert.equal(extractIntentId("nothing here"), null);
});

test("a paid order confirms its intent by custom_order_id and is idempotent", () => {
  const db = testDatabase();
  try {
    const intent = afdianIntent(db);
    const order = paidOrder({ custom_order_id: `mmh:${intent.id}`, remark: "加油" });

    const result = handleAfdianOrder(db, order, { now: NOW });
    assert.equal(result.state, "matched");
    assert.equal(result.intentId, intent.id);

    const stored = getIntent(db, intent.id);
    assert.equal(stored.status, "confirmed");
    assert.equal(stored.afdian_order_id, order.out_trade_no);
    assert.equal(stored.afdian_remark, "加油");

    const entry = db
      .prepare("SELECT * FROM ledger_entries WHERE external_id = ?")
      .get(`afdian:${order.out_trade_no}`);
    assert.equal(entry.status, "matched");
    assert.equal(entry.intent_id, intent.id);

    const again = handleAfdianOrder(db, order, { now: NOW + 1000 });
    assert.equal(again.state, "duplicate");
    assert.equal(countEntries(db), 1, "a repeated push must not duplicate the ledger entry");
  } finally {
    db.close();
  }
});

test("an unpaid order is ignored instead of creating a ledger entry", () => {
  const db = testDatabase();
  try {
    const intent = afdianIntent(db);
    const result = handleAfdianOrder(
      db,
      paidOrder({ status: 1, custom_order_id: intent.id }),
      { now: NOW },
    );
    assert.equal(result.state, "unpaid");
    assert.equal(getIntent(db, intent.id).status, "pending");
    assert.equal(countEntries(db), 0);
  } finally {
    db.close();
  }
});

test("falls back to the amount when the payer skipped the generated link", () => {
  const db = testDatabase();
  try {
    const intent = afdianIntent(db);
    const result = handleAfdianOrder(db, paidOrder({ custom_order_id: null }), { now: NOW });
    assert.equal(result.state, "matched");
    assert.equal(result.intentId, intent.id);
  } finally {
    db.close();
  }
});

test("two live afdian intents at the same price park the order as ambiguous", () => {
  const db = testDatabase();
  try {
    afdianIntent(db);
    afdianIntent(db);
    const result = handleAfdianOrder(db, paidOrder({ custom_order_id: null }), { now: NOW });
    assert.equal(result.state, "ambiguous");
    assert.equal(result.intentIds.length, 2);
    const entry = db.prepare("SELECT * FROM ledger_entries LIMIT 1").get();
    assert.equal(entry.status, "ambiguous");
  } finally {
    db.close();
  }
});

test("alipay statement matching never steals an afdian intent", () => {
  const db = testDatabase();
  try {
    const intent = afdianIntent(db);
    db.prepare(
      "INSERT INTO ledger_entries (id, external_id, amount_cents, paid_at, memo, counterparty, status, imported_at) VALUES (?, ?, ?, ?, ?, ?, 'unmatched', ?)",
    ).run("ledger-1", "alipay-1", 1990, NOW, null, null, NOW);

    const outcome = matchEntry(
      db,
      { id: "ledger-1", amount_cents: 1990, paid_at: NOW, memo: null },
      NOW,
    );
    assert.equal(outcome.state, "unmatched");
    assert.equal(getIntent(db, intent.id).status, "pending");
  } finally {
    db.close();
  }
});

async function startServer(options = {}) {
  const db = testDatabase();
  const server = createTipServer({ db, adminToken: ADMIN_TOKEN, now: () => NOW, ...options });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    db,
    base: `http://127.0.0.1:${port}`,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      db.close();
    },
  };
}

const AFDIAN_CONFIG = {
  userId: "creator-1",
  token: "afdian-token",
  apiBase: "https://afdian.test",
  allowUnsigned: true,
};

test("an afdian order paid a different amount still confirms, with a trail", () => {
  const db = testDatabase();
  try {
    const intent = afdianIntent(db);
    const result = handleAfdianOrder(
      db,
      paidOrder({ custom_order_id: intent.id, total_amount: "5.00" }),
      { now: NOW },
    );
    assert.equal(result.state, "matched");
    assert.equal(result.amountMismatch, true);
    assert.equal(getIntent(db, intent.id).status, "confirmed");

    const event = db
      .prepare("SELECT * FROM tip_events WHERE intent_id = ? AND kind = 'afdian_amount_mismatch'")
      .get(intent.id);
    assert.ok(event);
    assert.equal(event.detail, "500:1990");
    const entry = db.prepare("SELECT * FROM ledger_entries LIMIT 1").get();
    assert.equal(entry.amount_cents, 500, "the ledger keeps what was actually paid");
  } finally {
    db.close();
  }
});

test("http: reports channels and creates an afdian intent with an order link", async () => {
  const app = await startServer({ afdian: AFDIAN_CONFIG });
  try {
    const channels = await (await fetch(`${app.base}/api/channels`)).json();
    assert.equal(channels.data.afdian.enabled, true);

    const created = await fetch(`${app.base}/api/intents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ channel: "afdian", amount: "19.90", tier: "19.90" }),
    });
    assert.equal(created.status, 201);
    const { data: intent } = await created.json();
    assert.equal(intent.channel, "afdian");
    assert.equal(intent.payableCents, 1990);
    const link = new URL(intent.orderLink);
    assert.equal(link.searchParams.get("user_id"), "creator-1");
    assert.equal(link.searchParams.get("custom_order_id"), intent.id);
    assert.equal(link.searchParams.get("custom_price"), "19.90");
    assert.equal(link.searchParams.get("month"), "1");
  } finally {
    await app.close();
  }
});

test("http: afdian is unavailable without a creator id", async () => {
  const app = await startServer();
  try {
    const response = await fetch(`${app.base}/api/intents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ channel: "afdian", amount: "19.90" }),
    });
    assert.equal(response.status, 400);
    const payload = await response.json();
    assert.equal(payload.code, "CHANNEL_UNAVAILABLE");
  } finally {
    await app.close();
  }
});

test("http: webhook confirms on status 2 and ignores the rest", async () => {
  const app = await startServer({ afdian: AFDIAN_CONFIG });
  try {
    const created = await fetch(`${app.base}/api/intents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ channel: "afdian", amount: "19.90" }),
    });
    const { data: intent } = await created.json();

    const unpaid = await fetch(`${app.base}/api/webhooks/afdian`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ec: 200, data: { type: "order", order: paidOrder({ status: 1, custom_order_id: intent.id }) } }),
    });
    assert.equal(unpaid.status, 200);
    assert.deepEqual(await unpaid.json(), { ec: 200, em: "" });

    const paid = await fetch(`${app.base}/api/webhooks/afdian`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ec: 200, data: { type: "order", order: paidOrder({ custom_order_id: intent.id }) } }),
    });
    assert.equal(paid.status, 200);

    const polled = await (await fetch(`${app.base}/api/intents/${intent.id}`)).json();
    assert.equal(polled.data.status, "confirmed");

    const replay = await fetch(`${app.base}/api/webhooks/afdian`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ec: 200, data: { type: "order", order: paidOrder({ custom_order_id: intent.id }) } }),
    });
    assert.equal(replay.status, 200);
    assert.equal(countEntries(app.db), 1);
  } finally {
    await app.close();
  }
});

test("http: an unsigned webhook is rejected when it cannot be re-verified", async () => {
  const app = await startServer({
    afdian: { ...AFDIAN_CONFIG, allowUnsigned: false, token: null },
  });
  try {
    const response = await fetch(`${app.base}/api/webhooks/afdian`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ec: 200, data: { type: "order", order: paidOrder() } }),
    });
    assert.equal(response.status, 401);
  } finally {
    await app.close();
  }
});

test("http: an unsigned webhook is confirmed by re-querying the order", async () => {
  const app = await startServer({
    afdian: { ...AFDIAN_CONFIG, allowUnsigned: false },
    fetchImpl: async (url, init) => {
      assert.equal(url, "https://afdian.test/api/open/query-order");
      const params = JSON.parse(JSON.parse(init.body).params);
      assert.equal(params.out_trade_no, "202611292200100000000000001");
      return {
        ok: true,
        status: 200,
        json: async () => ({ ec: 200, data: { list: [paidOrder()], total_page: 1 } }),
      };
    },
  });
  try {
    const created = await fetch(`${app.base}/api/intents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ channel: "afdian", amount: "19.90" }),
    });
    const { data: intent } = await created.json();

    const response = await fetch(`${app.base}/api/webhooks/afdian`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ec: 200, data: { type: "order", order: { out_trade_no: "202611292200100000000000001", status: 2 } } }),
    });
    assert.equal(response.status, 200);
    assert.equal(getIntent(app.db, intent.id).status, "confirmed");
  } finally {
    await app.close();
  }
});

test("sync pulls recent orders, signs the request and confirms them", async () => {
  const db = testDatabase();
  try {
    const intent = afdianIntent(db);
    const requests = [];
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      requests.push({ url, body });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ec: 200,
          data: { list: [paidOrder({ custom_order_id: intent.id })], total_page: 1 },
        }),
      };
    };

    const summary = await syncAfdianOrders(db, {
      config: AFDIAN_CONFIG,
      now: NOW,
      fetchImpl,
    });

    assert.equal(summary.matched, 1);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "https://afdian.test/api/open/query-order");
    assert.equal(
      requests[0].body.sign,
      afdianSign({
        token: AFDIAN_CONFIG.token,
        userId: AFDIAN_CONFIG.userId,
        params: requests[0].body.params,
        ts: requests[0].body.ts,
      }),
    );
    assert.equal(getIntent(db, intent.id).status, "confirmed");
  } finally {
    db.close();
  }
});

test("http: a free-form afdian amount is quoted exactly on the custom-amount plan", async () => {
  const app = await startServer({ afdian: AFDIAN_CONFIG });
  try {
    const response = await fetch(`${app.base}/api/intents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ channel: "afdian", tier: "custom", amount: "12.34" }),
    });
    assert.equal(response.status, 201);
    const { data: intent } = await response.json();
    assert.equal(intent.payableCents, 1234);
    const link = new URL(intent.orderLink);
    assert.equal(link.searchParams.get("custom_price"), "12.34");
    assert.equal(link.searchParams.get("month"), "1");
  } finally {
    await app.close();
  }
});
