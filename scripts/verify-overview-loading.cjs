// Run with an authenticated local Playwright storage state (a ledger with investments).
// node scripts/verify-overview-loading.cjs <storage-state-path>
const assert = require("node:assert/strict");
const { chromium, devices } = require("playwright");

const origin = "http://127.0.0.1:7777";

async function verifyOverviewLoading(browser, storageState, mobile) {
  const context = await browser.newContext({
    storageState,
    ...(mobile ? devices["iPhone 13"] : { viewport: { width: 1440, height: 900 } }),
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(90000);
    // Keep unrelated startup jobs and their route compilation out of the measurement.
    const calls = { assets: 0, investment: 0 };
    await page.route("**/*", route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== origin || req.method() !== "GET") return route.abort();
      if (url.pathname.startsWith("/api/") && url.pathname !== "/api/v1/overview/report") {
        return route.fulfill({ json: { ok: false } });
      }
      if (url.pathname === "/api/v1/overview/report") {
        const kind = url.searchParams.get("kind");
        calls[kind]++;
        if (kind === "assets" && calls.assets === 1) return route.fulfill({ status: 503, json: { ok: false } });
      }
      return route.continue();
    });
    await page.goto(`${origin}/overview`);
    const panel = page.locator("main section").filter({ has: page.getByRole("tablist") }).last();
    const tabs = panel.getByRole("tab");
    await panel.locator(".recharts-wrapper").first().waitFor();
    assert.equal(await tabs.count(), 3);
    assert.equal(calls.assets, 0, "Cash flow must not load asset history");
    if (mobile) {
      await page.locator("main section button").first().click();
      await page.waitForFunction(() => document.querySelector("main section .break-all")?.textContent === "****");
    }
    await tabs.first().click();
    await panel.locator("tbody tr").first().waitFor();
    await tabs.last().click();
    await panel.getByRole("status").getByRole("button").click();
    await panel.getByRole("checkbox").first().waitFor();
    await tabs.nth(1).click();
    await tabs.first().click();
    await tabs.last().click();
    await panel.getByRole("checkbox").first().waitFor();
    assert.deepEqual(calls, { assets: 2, investment: 1 });
    const stale = await context.request.get(`${origin}/api/v1/overview/report?kind=assets`, {
      headers: { "x-overview-household": "other", "x-overview-month": "2001-01" },
    });
    assert.equal(stale.status(), 409);
    console.log(`Overview loading passed: ${mobile ? "mobile" : "desktop"}`);
  } finally {
    await context.close();
  }
}

async function run(storageState) {
  assert.ok(storageState, "Provide an authenticated Playwright storage state");
  const browser = await chromium.launch({ args: ["--no-proxy-server"] });
  try {
    await verifyOverviewLoading(browser, storageState, true);
    await verifyOverviewLoading(browser, storageState, false);
  } finally {
    await browser.close();
  }
}

if (require.main === module) void run(process.argv[2]);
module.exports = run;
