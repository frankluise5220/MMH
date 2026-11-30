import assert from "node:assert/strict";
import { expandDetailAllCacheKeys } from "../src/lib/client/detail-all-store";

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

console.log("Detail-all cache invalidation: scoped filter and display variants passed");
