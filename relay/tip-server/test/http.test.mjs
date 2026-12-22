import assert from "node:assert/strict";
import test from "node:test";

import { createTipServer } from "../src/http.mjs";
import { renderAdminPage } from "../src/admin-page.mjs";

const ADMIN_TOKEN = "test-admin-token-0123456789";

function beijingTimestamp(date) {
  const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  const pad = (value) => String(value).padStart(2, "0");
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())} ${pad(
    shifted.getUTCHours(),
  )}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}`;
}

function statementCsv({ amount, paidAt, memo = "" }) {
  return [
    "支付宝交易记录明细查询",
    "交易号,商家订单号,交易创建时间,付款时间,最近修改时间,交易来源地,类型,交易对方,商品名称,金额（元）,收/支,交易状态,服务费（元）,成功退款（元）,备注,资金状态",
    `2026113000001,,${paidAt},${paidAt},${paidAt},其他,即时到账交易,张三,赞赏,${amount},收入,交易成功,0.00,0.00,"${memo}",已支出`,
  ].join("\n");
}

async function startServer() {
  const { openDatabase } = await import("../src/db.mjs");
  const db = openDatabase(":memory:");
  const server = createTipServer({ db, adminToken: ADMIN_TOKEN });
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

test("creates a quote, imports the statement and confirms the tip end to end", async () => {
  const app = await startServer();
  try {
    const created = await fetch(`${app.base}/api/intents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ amount: "19.90", tier: "19.90", email: "payer@example.com", mmhUserId: "mmh-user-abc" }),
    });
    assert.equal(created.status, 201);
    const { data: intent } = await created.json();
    assert.equal(intent.status, "pending");
    assert.ok(intent.payableCents > 1990 && intent.payableCents <= 2089);
    assert.equal(intent.mmhUserId, "mmh-user-abc", "intent must carry the MMH user id to recognise the donor");

    const imported = await fetch(`${app.base}/api/admin/ledger/import`, {
      method: "POST",
      headers: { "x-admin-token": ADMIN_TOKEN, "content-type": "text/csv" },
      body: statementCsv({
        amount: (intent.payableCents / 100).toFixed(2),
        paidAt: beijingTimestamp(new Date()),
        memo: "payer@example.com",
      }),
    });
    assert.equal(imported.status, 200);
    const { data: report } = await imported.json();
    assert.equal(report.inserted, 1);
    assert.equal(report.reconcile.matched, 1);

    const polled = await fetch(`${app.base}/api/intents/${intent.id}`);
    const { data: after } = await polled.json();
    assert.equal(after.status, "confirmed");
    assert.equal(after.email, undefined, "public payload must not leak the payer email");
    assert.equal(after.mmhUserId, "mmh-user-abc", "confirmed intent keeps the donor identity");

    const adminList = await fetch(`${app.base}/api/admin/intents`, {
      headers: { "x-admin-token": ADMIN_TOKEN },
    });
    const { data: rows } = await adminList.json();
    assert.equal(rows.find((row) => row.id === intent.id)?.mmhUserId, "mmh-user-abc");
  } finally {
    await app.close();
  }
});

test("rejects admin calls without a token", async () => {
  const app = await startServer();
  try {
    const response = await fetch(`${app.base}/api/admin/intents`);
    assert.equal(response.status, 401);
    const health = await fetch(`${app.base}/api/health`);
    assert.equal(health.status, 200);
  } finally {
    await app.close();
  }
});

test("admin page script is syntactically valid", () => {
  const html = renderAdminPage();
  const match = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(match, "admin page must contain an inline script");
  assert.doesNotThrow(() => new Function(match[1]));
});

test("validates amounts and emails on creation", async () => {
  const app = await startServer();
  try {
    const badAmount = await fetch(`${app.base}/api/intents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ amount: "0", tier: "custom" }),
    });
    assert.equal(badAmount.status, 400);

    const badEmail = await fetch(`${app.base}/api/intents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ amount: "19.90", email: "not-an-email" }),
    });
    assert.equal(badEmail.status, 400);
  } finally {
    await app.close();
  }
});
