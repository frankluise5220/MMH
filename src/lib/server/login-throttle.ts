import type { NextRequest } from "next/server";

/**
 * In-process brute-force throttle for password login endpoints.
 *
 * Failures are counted per key (client IP, account identifier). Once a key
 * reaches its limit it is locked for an exponentially growing period (30s
 * doubling up to 15 minutes). A successful login clears the keys it used.
 *
 * The counters live in module/global scope, which is enough for the single
 * long-lived Node server this app runs as; a restart resets them, and the
 * per-account key still holds even when the client IP is spoofable.
 */

type ThrottleEntry = {
  failures: number;
  windowStart: number;
  blockedUntil: number;
};

const WINDOW_MS = 15 * 60 * 1000;
const BASE_LOCK_MS = 30 * 1000;
const MAX_LOCK_MS = 15 * 60 * 1000;
const PRUNE_INTERVAL_MS = 60 * 1000;
const PRUNE_THRESHOLD = 5_000;

const LIMITS: Record<string, number> = {
  ip: 30,
  account: 5,
};

declare global {
  var __loginThrottleEntries: Map<string, ThrottleEntry> | undefined;
  var __loginThrottleLastPrune: number | undefined;
}

const entries = (globalThis.__loginThrottleEntries ??= new Map<string, ThrottleEntry>());

function limitFor(key: string) {
  const kind = key.split(":", 1)[0];
  return LIMITS[kind] ?? LIMITS.account;
}

function pruneIfNeeded(now: number) {
  const last = globalThis.__loginThrottleLastPrune ?? 0;
  if (now - last < PRUNE_INTERVAL_MS && entries.size < PRUNE_THRESHOLD) return;
  globalThis.__loginThrottleLastPrune = now;
  for (const [key, entry] of entries) {
    if (entry.blockedUntil <= now && now - entry.windowStart > WINDOW_MS) {
      entries.delete(key);
    }
  }
}

export function getLoginClientIp(req: NextRequest): string {
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  const realIp = req.headers.get("x-real-ip");
  if (realIp?.trim()) return realIp.trim();
  return "unknown";
}

export type LoginThrottleState = {
  blocked: boolean;
  retryAfterSeconds: number;
};

export function checkLoginThrottle(keys: string[]): LoginThrottleState {
  const now = Date.now();
  pruneIfNeeded(now);
  let retryAfterMs = 0;
  for (const key of keys) {
    const entry = entries.get(key);
    if (!entry) continue;
    if (entry.blockedUntil > now) {
      retryAfterMs = Math.max(retryAfterMs, entry.blockedUntil - now);
    }
  }
  return {
    blocked: retryAfterMs > 0,
    retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
  };
}

export function recordLoginFailure(keys: string[]): void {
  const now = Date.now();
  pruneIfNeeded(now);
  for (const key of keys) {
    const existing = entries.get(key);
    const entry: ThrottleEntry =
      existing && now - existing.windowStart <= WINDOW_MS
        ? existing
        : { failures: 0, windowStart: now, blockedUntil: 0 };
    entry.failures += 1;
    const limit = limitFor(key);
    if (entry.failures >= limit) {
      const over = entry.failures - limit;
      const lockMs = Math.min(MAX_LOCK_MS, BASE_LOCK_MS * 2 ** Math.min(over, 5));
      entry.blockedUntil = now + lockMs;
    }
    entries.set(key, entry);
  }
}

export function clearLoginFailures(keys: string[]): void {
  for (const key of keys) {
    entries.delete(key);
  }
}
