import assert from "node:assert/strict";
import { detailAllCacheExpired, expandDetailAllCacheKeys, isRetainedSharedKey, isScopeDetailCacheKey, pinDetailAll } from "../src/lib/client/detail-all-store";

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

console.log("Detail-all cache invalidation: scoped filter and display variants passed");
