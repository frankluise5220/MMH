// Shared fetch for account display balances.
//
// Several components (sidebar, page-header balance) listen to the same
// FINANCE_DATA_CHANGED_EVENT with slightly different debounce timers
// (~80ms vs ~100ms). Without coalescing, a single save triggers 2-3
// concurrent calls, and each full `/internal` call recomputes every
// household balance from the transaction history — one of the main
// reasons saving an entry feels slow on large datasets.
//
// In-flight coalescing only: results are never cached, so consumers always
// observe balances that are as fresh as the latest request.
//
// When a finance event carries `accountIds`, callers must use
// `fetchScopedAccountBalances` instead of the full household recompute.

type InternalAccountBalancesPayload = {
  ok?: boolean;
  baseCurrency?: string;
  totalConvertedBalance?: number;
  netWorthById?: Record<string, number>;
  missingFxCurrencies?: string[];
  accounts?: Array<Record<string, unknown>>;
} | null;

export type ScopedAccountBalance = {
  creditBillStorageId?: string | null;
  id: string;
  balance: number;
  kind: string;
  currency?: string | null;
  convertedBalance?: number | null;
  baseCurrency?: string | null;
  fxRate?: number | null;
  fxRateDate?: string | null;
  fxRateMissing?: boolean;
};

export type ScopedAccountBalancesPayload = {
  ok: true;
  baseCurrency: string;
  data: ScopedAccountBalance[];
  netWorthById: Record<string, number>;
};

export function coversBalanceScope(
  payload: ScopedAccountBalancesPayload | undefined, ids: string[],
): payload is ScopedAccountBalancesPayload {
  return !!payload?.ok && ids.length > 0 && ids.every(id => payload.data.some(row => row.id === id));
}

let inFlight: Promise<InternalAccountBalancesPayload> | null = null;
type ScopedRequest = Promise<ScopedAccountBalancesPayload | null>;
const scopedInFlight = new Map<string, ScopedRequest>();

// A request started before a write must not satisfy the post-write refresh.
export function invalidateBalanceRequests(ids: string[] | "full") {
  if (ids !== "full" && !ids.length) return;
  inFlight = null;
  for (const key of scopedInFlight.keys()) {
    if (ids === "full" || key.split(",").some(id => ids.includes(id))) scopedInFlight.delete(key);
  }
}

export function fetchInternalAccountBalances(): Promise<InternalAccountBalancesPayload> {
  if (inFlight) return inFlight;
  const request = (async () => {
    try {
      const res = await fetch("/api/v1/accounts/internal", { cache: "no-store" });
      const contentType = res.headers.get("content-type") || "";
      if (!res.ok || !contentType.includes("application/json")) return null;
      const payload = (await res.json()) as InternalAccountBalancesPayload;
      return payload;
    } catch (error) {
      console.warn("Account summary refresh failed", error);
      return null;
    }
  })().finally(() => {
    if (inFlight === request) inFlight = null;
  });
  inFlight = request;
  return request;
}

export function fetchScopedAccountBalances(
  accountIds: string[],
): ScopedRequest {
  const ids = Array.from(new Set(accountIds.map((id) => String(id ?? "").trim()).filter(Boolean)));
  if (ids.length === 0) return Promise.resolve(null);
  const idKey = ids.slice().sort().join(",");
  const existing = scopedInFlight.get(idKey);
  if (existing) return existing;
  const query = `/api/v1/accounts/balances?ids=${encodeURIComponent(idKey)}`;
  const request = (async () => {
    try {
      const res = await fetch(query, { cache: "no-store" });
      const contentType = res.headers.get("content-type") || "";
      if (!res.ok || !contentType.includes("application/json")) return null;
      const payload = await res.json() as {
        ok?: boolean;
        baseCurrency?: string;
        data?: ScopedAccountBalance[];
        netWorthById?: Record<string, number>;
      };
      if (!payload?.ok || !Array.isArray(payload.data)) return null;
      return {
        ok: true as const,
        baseCurrency: String(payload.baseCurrency || "CNY"),
        data: payload.data,
        netWorthById: payload.netWorthById ?? {},
      };
    } catch (error) {
      console.warn("Scoped balance refresh failed", error);
      return null;
    }
  })().finally(() => {
    if (scopedInFlight.get(idKey) === request) scopedInFlight.delete(idKey);
  });
  scopedInFlight.set(idKey, request);
  return request;
}
