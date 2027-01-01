import { syncDetailCashBalance } from "@/lib/client/refresh";
import { DETAIL_ALL_CHUNK_SIZE } from "@/lib/detail-pagination-preference";

export type CachedDetailRow = { id: string; updatedAt?: string | null };
type AccountRowRef = [id: string, version: number | null, runningBalance: number];

function validRef(value: unknown): value is AccountRowRef {
  return Array.isArray(value) && value.length === 3 && typeof value[0] === "string"
    && (value[1] === null || Number.isFinite(value[1])) && Number.isFinite(value[2]);
}

/** Only the server determines membership, order and running balances. */
export async function projectAccountRows<T extends CachedDetailRow>(
  cached: Pick<ReadonlyMap<string, T>, "get">, refs: AccountRowRef[], fetchMissing: (ids: string[]) => Promise<T[]>,
) {
  const rows = new Map<string, T>();
  const missing: string[] = [];
  for (const [id, version] of refs) {
    const row = cached.get(id);
    if (row?.updatedAt && Date.parse(row.updatedAt) === version) rows.set(id, row);
    else missing.push(id);
  }
  for (let i = 0; i < missing.length; i += 100) {
    for (const row of await fetchMissing(missing.slice(i, i + 100))) rows.set(row.id, row);
  }
  return refs.map(([id, version, runningBalance]) => {
    const row = rows.get(id);
    if (!row || (version !== null && Date.parse(row.updatedAt ?? "") !== version)) {
      throw new Error("Detail row changed during projection");
    }
    return { ...row, runningBalance };
  });
}

export async function loadAccountProjection<T extends CachedDetailRow>(
  options: { accountId: string; range?: string; filtersJson?: string; signal?: AbortSignal },
  cached: Pick<ReadonlyMap<string, T>, "get">,
  onChunk?: (entries: T[], totalCount: number) => void,
) {
  const { accountId, range, filtersJson, signal } = options;
  const get = async (params: URLSearchParams) => {
    const response = await fetch(`/api/v1/transactions/detail?${params}`, { signal });
    const payload = await response.json();
    if (!response.ok || !payload?.ok || payload.data?.accountId !== accountId) {
      throw new Error(payload?.code ?? "Invalid detail projection response");
    }
    return payload.data;
  };
  const entries: T[] = [];
  const seen = new Set<string>();
  let expectedTotal: number | undefined;
  for (let page = 1; ; page++) {
    const params = new URLSearchParams({ accountId, projection: "cash", page: String(page), pageSize: String(DETAIL_ALL_CHUNK_SIZE) });
    if (range) params.set("range", range);
    if (filtersJson) params.set("filters", filtersJson);
    const data = await get(params);
    void syncDetailCashBalance(accountId, data);
    const refs: unknown[] = data.refs;
    if (!Array.isArray(refs) || !refs.every(validRef) || !Number.isSafeInteger(data.totalCount)
      || (expectedTotal !== undefined && expectedTotal !== data.totalCount)
      || refs.length !== Math.min(DETAIL_ALL_CHUNK_SIZE, data.totalCount - entries.length)) {
      throw new Error("Incomplete detail projection");
    }
    expectedTotal = data.totalCount;
    const batch = await projectAccountRows(cached, refs, async (ids) => {
      const result = await get(new URLSearchParams({ accountId, projection: "gaps", ids: JSON.stringify(ids) }));
      if (!Array.isArray(result.entries)) throw new Error("Missing detail rows");
      return result.entries;
    });
    for (const row of batch) {
      if (seen.has(row.id)) throw new Error("Duplicate detail projection row");
      seen.add(row.id);
      entries.push(row);
    }
    if (entries.length === data.totalCount) return { entries, totalCount: entries.length, stopped: false };
    onChunk?.([...entries], data.totalCount);
  }
}
