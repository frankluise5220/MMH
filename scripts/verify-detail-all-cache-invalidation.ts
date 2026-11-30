import assert from "node:assert/strict";
import { detailAllCacheExpired, expandDetailAllCacheKeys, pinDetailAll } from "../src/lib/client/detail-all-store";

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

console.log("Detail-all cache invalidation: scoped filter and display variants passed");
