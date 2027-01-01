import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import type { ZodType } from "zod";
import { prisma } from "@/lib/db/prisma";
import type { HouseholdContext } from "@/lib/server/household-scope";

// Bump when a calculation or one of its dependencies changes. Even on a
// rolling upgrade a worker can only consume results from its own version.
const VERSION = 1;
const MAX_BYTES = 256 * 1024;
type Row = { scope: string; slot: string; value: string };
type Projection = { period: string; slot: string; inputs: string; live?: boolean };
type MonthlyKind = "assets" | "assetFunds" | "cash";
type ReportKind = MonthlyKind | "investment";

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

// Keep three years of monthly slots and three annual slots per report variant.
// The absolute period is also signed into the stamp, not inferred from a slot.
export function monthSlot(kind: MonthlyKind, month: string) {
  return `${kind}:${Number(month.slice(0, 4)) % 3}:${month.slice(5)}`;
}

async function readRows(owner: string, kind: ReportKind, requests: Projection[]) {
  const slots = requests.map(r => r.slot);
  const changes = kind === "cash"
    ? Prisma.sql`slot IN (${Prisma.join(requests.map(r => `m:${r.period}`))})`
    : kind === "assetFunds" ? Prisma.sql`slot = 'ledger'`
    : Prisma.sql`(slot = 'ledger' OR slot LIKE 'm:%')`;
  return prisma.$queryRaw<Row[]>`
    SELECT scope, slot, value FROM "ReportSnapshot"
    WHERE (scope = '' AND slot IN ('epoch', 'market'))
       OR (scope = ${owner} AND (${changes} OR slot IN (${Prisma.join(slots)})))
    ORDER BY scope, slot`;
}

function decode<T>(raw: string | undefined, stamp: string, schema: ZodType<T>): T | undefined {
  if (!raw || Buffer.byteLength(raw) > MAX_BYTES) return;
  try {
    const saved: unknown = JSON.parse(raw);
    if (!Array.isArray(saved) || saved[0] !== stamp) return;
    if (saved[1] !== digest(saved[2])) throw new Error("Snapshot checksum mismatch");
    return schema.parse(saved[2]);
  } catch (error) {
    console.warn("[report-snapshot] Invalid projection, rebuilding", error instanceof Error ? error.name : "unknown");
  }
}

// Read markers AND payloads in a single statement. A concurrent edit can
// never bless an older computation: we only publish with its original stamp.
// No database lock or connection is held while the domain services run.
export async function loadReportSnapshots<T>(
  ctx: HouseholdContext,
  kind: ReportKind,
  requests: Projection[],
  schema: ZodType<T>,
  build: (periods: string[], revision?: string) => Promise<Map<string, T>>,
  pending?: Map<string, Promise<Map<string, T>>>,
): Promise<Map<string, T>> {
  if (!requests.length) return new Map();
  const owner = ctx.householdId;
  const periods = requests.map(r => r.period);
  if (!owner || owner !== ctx.hidFilter.householdId) throw new Error("Invalid report scope");
  if (requests.length > 36 || new Set(requests.map(r => r.slot)).size !== requests.length) return build(periods);
  let rows: Row[];
  try {
    rows = await readRows(owner, kind, requests);
  } catch (error) {
    console.warn("[report-snapshot] Read unavailable, computing directly",
      error instanceof Prisma.PrismaClientKnownRequestError ? error.code : error);
    return build(periods);
  }
  const values = new Map(rows.map(r => [r.slot, r.value]));
  const epoch = values.get("epoch");
  // db push alone is not enough: the installer marks readiness after triggers.
  if (!epoch) return build(periods);
  const changes = rows.filter(r => r.slot.startsWith("m:"));
  const common = [VERSION, owner, epoch, kind];
  if (kind !== "cash") common.push(values.get("market") ?? "", values.get("ledger") ?? "");
  const result = new Map<string, T>();
  const missing: Array<Pick<Projection, "period" | "slot" | "live"> & { stamp: string }> = [];
  for (const request of requests) {
    const { period, slot, inputs } = request;
    // Balance replay is cumulative; cash flow is not. An annual investment
    // report includes opening positions and first-year metadata across years.
    const revisions = kind === "cash" ? values.get(`m:${period}`)
      : kind === "assets" ? changes.filter(r => r.slot <= `m:${period}`) : changes;
    const stamp = digest([common, period, slot, inputs, revisions]);
    const value = request.live ? undefined : decode(values.get(slot), stamp, schema);
    if (value === undefined) missing.push({ period, slot, stamp, live: request.live });
    else result.set(period, value);
  }
  async function rebuild() {
    const fresh = await build(missing.map(r => r.period), missing.length === 1 ? missing[0].stamp : undefined);
    const writes: Prisma.Sql[] = [];
    for (const { period, slot, stamp, live } of missing) {
      const value = fresh.get(period);
      if (value === undefined || live) continue;
      const encoded = JSON.stringify([stamp, digest(value), value]);
      if (Buffer.byteLength(encoded) <= MAX_BYTES) writes.push(Prisma.sql`(${owner}, ${slot}, ${encoded})`);
    }
    if (writes.length) {
      try {
        await prisma.$executeRaw`INSERT INTO "ReportSnapshot" (scope,slot,value) VALUES ${Prisma.join(writes)}
          ON CONFLICT (scope,slot) DO UPDATE SET value=excluded.value`;
      } catch (error) {
        console.warn("[report-snapshot] Could not persist computed projections", error);
      }
    }
    return fresh;
  }
  if (missing.length) {
    // Share only concurrent builds with the same owner, inputs, months and DB
    // revisions. Keep the promise through publication, never after it settles.
    const key = pending && !missing.some(r => r.live) ? digest(missing) : null;
    let work = key ? pending?.get(key) : undefined;
    if (!work) {
      work = rebuild();
      if (key && pending && pending.size < 16) {
        work = work.finally(() => pending.delete(key));
        pending.set(key, work);
      }
    }
    const fresh = await work;
    for (const { period } of missing) {
      const value = fresh.get(period);
      if (value !== undefined) result.set(period, value);
    }
  }
  return new Map(periods.flatMap(period => {
    const value = result.get(period);
    return value === undefined ? [] : [[period, value] as const];
  }));
}
