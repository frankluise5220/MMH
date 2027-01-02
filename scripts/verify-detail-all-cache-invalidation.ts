import { projectAccountRows } from "../src/lib/client/detail-account-projection";
import assert from "node:assert/strict";
import { loadAllDetailEntries } from "../src/lib/client/detail-all-entries";
import { patchDetailAllRowVariants, ensureDetailAll, subscribeDetailAll, invalidateDetailAll, dropDetailAllCache, peekDetailAll, detailAllCacheExpired, expandDetailAllCacheKeys, isRetainedSharedKey, isScopeDetailCacheKey, pinDetailAll } from "../src/lib/client/detail-all-store";

const accountKey = "cache-invalidation-account";
const filteredKey = `${accountKey}:f:${JSON.stringify({ type: ["investment"] })}`;
const displayVariantKey = `${accountKey}:hideBalanceReconcile`;
const unrelatedKey = `${accountKey}-other:f:investment`;
const availableKeys = [accountKey, filteredKey, displayVariantKey, unrelatedKey];

assert.deepEqual(
  [...expandDetailAllCacheKeys([accountKey], availableKeys, true)].sort(),
  [accountKey, filteredKey, displayVariantKey].sort(),
  "Scoped invalidation includes filter/display variants without matching neighboring account IDs",
);
assert.deepEqual(
  [...expandDetailAllCacheKeys([accountKey], availableKeys, false)],
  [accountKey],
  "Ordinary invalidation remains exact",
);

// 页面钉住期间不过期（用户裁定：只要页面还开着就永不失效）；解钉后按 TTL 恢复过期。
const longAgo = Date.now() - 24 * 60 * 60 * 1000;
assert.equal(detailAllCacheExpired(accountKey, longAgo), true, "Unpinned cache expires normally");
const release = pinDetailAll(accountKey);
assert.equal(detailAllCacheExpired(accountKey, longAgo), false, "Pinned cache never expires");
const releaseAgain = pinDetailAll(accountKey);
release();
assert.equal(detailAllCacheExpired(accountKey, longAgo), false, "Refcount keeps the cache pinned");
releaseAgain();
releaseAgain();
assert.equal(detailAllCacheExpired(accountKey, longAgo), true, "Releasing twice is idempotent and unpins");

// 切视图复用：「整份到齐」判定必须认得显示口径后缀，否则「全部收支」永远判成没缓存
// （它的 key 恒带 `:hideBalanceReconcile`），侧栏就会让 RSC 再跑一遍几万行的分页查询。
const allCashScope = "__all_cash__";
assert.equal(isScopeDetailCacheKey(allCashScope, allCashScope), true, "Bare scope key counts");
assert.equal(
  isScopeDetailCacheKey(`${allCashScope}:hideBalanceReconcile`, allCashScope),
  true,
  "Display variant (hide balance reconcile) counts as the scope's full snapshot",
);
assert.equal(
  isScopeDetailCacheKey(`${allCashScope}:hideIncome:hideBalanceReconcile`, allCashScope),
  true,
  "Stacked display variants count as the scope's full snapshot",
);
assert.equal(
  isScopeDetailCacheKey(`${allCashScope}:f:${JSON.stringify({ type: ["income"] })}`, allCashScope),
  false,
  "Filtered result-set bucket does not count (conditions changed)",
);
assert.equal(isScopeDetailCacheKey(`${allCashScope}-other`, allCashScope), false, "Neighbor account ids do not match");
assert.equal(isScopeDetailCacheKey(`${allCashScope}-other:f:income`, allCashScope), false, "Neighbor variants do not match");

// 「全部收支」基础那份常驻：切过几个账户也不该被淘汰，否则回程要重拉两万行。
assert.equal(isRetainedSharedKey(allCashScope), true, "Bare all-cash key is retained");
assert.equal(isRetainedSharedKey(`${allCashScope}:hideIncome`), true, "All-cash display variant is retained");
assert.equal(
  isRetainedSharedKey(`${allCashScope}:hideIncome:hideBalanceReconcile`),
  true,
  "Stacked all-cash display variants are retained",
);
assert.equal(
  isRetainedSharedKey(`${allCashScope}:f:${JSON.stringify({ type: ["income"] })}`),
  false,
  "All-cash filtered buckets still follow the eviction budget",
);
assert.equal(isRetainedSharedKey(accountKey), false, "Account snapshots are still evictable");
assert.equal(isRetainedSharedKey(`${accountKey}:hideIncome`), false, "Account display variants are still evictable");

async function verifySharedRows() {
  const updatedAt = "2026-12-29T01:23:45.000Z";
  const stamp = Date.parse(updatedAt);
  const cached = { id: "transfer", updatedAt, amount: -7, accountId: "a", toAccountId: "b" };
  const changed = { ...cached, id: "changed", updatedAt: "2026-12-28T00:00:00Z" };
  const index = new Map([[cached.id, cached], [changed.id, changed]]);
  const rows = await projectAccountRows(index, [
    ["changed", stamp, 94], ["anchor", stamp, 100], ["transfer", stamp, 93],
  ], async (ids) => {
    assert.deepEqual(ids, ["changed", "anchor"]);
    return [{ ...cached, id: "anchor" }, { ...cached, id: "changed", amount: -6 }];
  });
  assert.deepEqual(rows.map(row => [row.id, row.amount, row.runningBalance]), [
    ["changed", -6, 94], ["anchor", -7, 100], ["transfer", -7, 93],
  ]);
  assert.equal("runningBalance" in cached, false);
  await assert.rejects(projectAccountRows(index, [["missing", stamp, 3]], async () => []));
  await assert.rejects(projectAccountRows(index, [["changed", stamp, 3]], async () => [changed]));
  assert.deepEqual(await projectAccountRows(index, [], async () => assert.fail("Empty scope must not fetch")), []);
}

async function verifyProjectionSelection() {
  const range = "2020-01-01~";
  const owner = "household:user";
  const globalKey = allCashScope + ":hideIncome:hideBalanceReconcile";
  const row = { id: "transfer", type: "transfer", date: "2026-01-01", amount: -7,
    accountId: "a", toAccountId: "b", updatedAt: "2026-01-01T00:00:00.000Z" };
  const requests: string[] = [];
  const originalFetch = globalThis.fetch;
  const load = (key: string, accountId: string, scope = owner, window = range) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Detail snapshot timeout")), 3000);
    const stop = subscribeDetailAll(key, (snapshot) => {
      if (!snapshot.done && !snapshot.failed) return;
      clearTimeout(timer);
      stop();
      if (snapshot.failed) reject(new Error("Detail load failed"));
      else resolve();
    });
    ensureDetailAll({ key, accountId, range: window, owner: scope, reuseCashRows: accountId !== allCashScope });
  });
  try {
    globalThis.fetch = async (url) => {
      const query = new URL(String(url), "http://localhost").searchParams;
      const accountId = query.get("accountId");
      const projection = query.get("projection");
      requests.push(accountId + ":" + (projection ?? "list"));
      if (projection === "cash") {
        return Response.json({ ok: true, data: { accountId, totalCount: 2,
          refs: [["anchor", Date.parse(row.updatedAt), 42], [row.id, Date.parse(row.updatedAt), 35]] } });
      }
      const entries = projection === "gaps" ? [{ ...row, id: "anchor" }] : [row];
      return Response.json({ ok: true, data: { accountId, entries, totalCount: entries.length } });
    };
    await load(globalKey + ":f:test", allCashScope);
    await load("b", "b");
    assert.equal(requests.at(-1), "b:list", "Do not derive from a filtered bucket");
    invalidateDetailAll(["b"]);
    const loading = load(globalKey, allCashScope);
    await Promise.all([loading, load("b", "b")]);
    assert.equal(requests.at(-1), "b:list", "Do not derive from unfinished cash rows");
    for (const [scope, window] of [["other:user", range], [owner, "2010-01-01~"]]) {
      invalidateDetailAll(["b"]);
      await load("b", "b", scope, window);
      assert.equal(requests.at(-1), "b:list", "Wrong owner or insufficient coverage must use the account only");
    }
    invalidateDetailAll(["b"]);
    await load("b", "b");
    assert.deepEqual(requests.slice(-2), ["b:cash", "b:gaps"]);
    const loaded = peekDetailAll<typeof row & { runningBalance?: number }>("b");
    assert.deepEqual(loaded?.entries.map(x => [x.id, x.runningBalance]), [["anchor", 42], [row.id, 35]]);
    assert.equal(requests.filter(r => r.startsWith(allCashScope)).length, 2);
    assert.equal(peekDetailAll(globalKey, "another:owner"), null);
    patchDetailAllRowVariants([allCashScope, "b"], [{ id: row.id, reconciledBalance: 35 }]);
    assert.equal(peekDetailAll<{ reconciledBalance: number }>(globalKey, owner)?.entries[0]?.reconciledBalance, 35);
    invalidateDetailAll([allCashScope, "b"], { includeVariants: true });
    await load("b", "b");
    assert.equal(requests.at(-1), "b:list", "Never restart the ledger from an account request");
    let failedCalls = 0;
    globalThis.fetch = async () => {
      failedCalls++;
      return Response.json({ ok: false, error: "preview failed" }, { status: 500 });
    };
    await assert.rejects(loadAllDetailEntries({ accountId: "b" }), /preview failed/);
    assert.equal(failedCalls, 1, "A failed preview must not expand into concurrent chunk requests");
  } finally {
    globalThis.fetch = originalFetch;
    invalidateDetailAll();
  }
}

// 在途任务里的删行：首屏 / 已取回的块是删除之前查的，整份到齐不能把已删行带回来
// （全部收支视图转换交易后，原转账复活且再删报「未找到匹配的记录」）。
async function verifyInFlightDeletion() {
  const key = "in-flight-delete-account";
  const rows = [
    { id: "keep-1", type: "income", date: "2026-01-01", amount: 100, accountId: key, updatedAt: "2026-01-01T00:00:00.000Z" },
    { id: "deleted-row", type: "transfer", date: "2026-01-02", amount: -50, accountId: key, updatedAt: "2026-01-01T00:00:00.000Z" },
  ];
  const originalFetch = globalThis.fetch;
  let releaseFetch: (() => void) | null = null;
  let started = false;
  globalThis.fetch = async () => {
    started = true;
    await new Promise<void>((resolve) => { releaseFetch = resolve; });
    return Response.json({ ok: true, data: { accountId: key, entries: rows, totalCount: rows.length } });
  };
  try {
    const snapshots: Array<{ ids: string[]; totalCount: number; done: boolean }> = [];
    const finished = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("In-flight detail snapshot timeout")), 3000);
      const stop = subscribeDetailAll<{ id: string }>(key, (snapshot) => {
        snapshots.push({ ids: snapshot.entries.map((entry) => entry.id), totalCount: snapshot.totalCount, done: snapshot.done });
        if (!snapshot.done && !snapshot.failed) return;
        clearTimeout(timer);
        stop();
        resolve();
      });
      ensureDetailAll({ key, accountId: key });
    });
    while (!started) await new Promise((resolve) => setTimeout(resolve, 0));
    dropDetailAllCache([key], { deletedEntryIds: ["deleted-row"], entryIds: ["deleted-row"], includeVariants: true });
    assert.ok(releaseFetch, "Fetch is still pending");
    (releaseFetch as () => void)();
    await finished;
    const last = snapshots.at(-1);
    assert.deepEqual(last?.ids, ["keep-1"], "Deleted row must not come back when the in-flight load finishes");
    assert.equal(last?.totalCount, 1, "Total count must drop with the deleted row");
    assert.deepEqual(peekDetailAll<{ id: string }>(key)?.entries.map((entry) => entry.id), ["keep-1"]);
  } finally {
    globalThis.fetch = originalFetch;
    invalidateDetailAll();
  }
}

void verifySharedRows().then(verifyProjectionSelection).then(verifyInFlightDeletion).then(() => {
  console.log("Detail cache: scope, projection, version, ordering and invalidation passed");
}).catch((error) => { console.error(error); process.exitCode = 1; });
