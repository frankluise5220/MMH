/**
 * API: /api/health
 *
 * Unauthenticated liveness + readiness probe for Docker healthchecks and
 * uptime monitors. Deliberately outside /api/v1 and exempt from auth: it
 * reports whether the process is up, whether the database answers a trivial
 * query, and lightweight runtime pressure signals for diagnostics.
 *
 * GET  200 { ok, status, version, time, db, dbPool, uptimeSeconds, runtime } when ready
 * GET  503 { ok: false, status: "degraded", ... }                    when the DB probe fails
 */
import { existsSync, readFileSync } from "node:fs";
import { freemem, totalmem } from "node:os";
import path from "node:path";
import { getHeapStatistics } from "node:v8";
import { NextResponse } from "next/server";
import { Client } from "pg";
import { getConfiguredPgPoolMax, getPrismaPoolStats, prisma } from "@/lib/db/prisma";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DB_PROBE_TIMEOUT_MS = 3000;
/**
 * 事件循环被同步重活占住时，定时器回调会比截止时间晚很多。超过这个宽限的
 * 「失败」实际上是探针回调被拖后，不是数据库不可达，不计入自愈连续失败。
 */
const DB_PROBE_STALL_GRACE_MS = 1500;
/**
 * 连续多少次探测失败后主动退出进程。
 *
 * Docker 只会把容器标成 unhealthy，不会因为 unhealthy 重启它；没有这段自愈，
 * 「连接池被死连接占满」这类故障会一直挂着，直到有人手动 `docker restart`
 * （2026-12-01 实测：群晖测试机因此静默挂了 2 天，页面一直报「页面出错了」）。
 * 按 30s 一次的 healthcheck 间隔，默认 6 次 ≈ 3 分钟，避免数据库瞬断就重启。
 * 设 0 关闭。
 *
 * 2026-12-16：探测改走独立直连（见 probePostgresDirect），只反映数据库本身
 * 是否可用。业务连接池被并发查询占满（池满排队）不再算失败，避免高峰期把
 * 正常运行的进程自己杀掉重启。
 */
const SELF_HEAL_AFTER_FAILURES = (() => {
  const raw = Number(process.env.MMH_HEALTH_RESTART_AFTER_FAILURES);
  return Number.isInteger(raw) && raw >= 0 ? raw : 6;
})();
let consecutiveDbProbeFailures = 0;
const BYTES_PER_MB = 1024 * 1024;
const MEMORY_WARNING_RATIO = 0.85;
const MEMORY_CRITICAL_RATIO = 0.95;

let cachedVersion: string | null = null;

type RuntimePressure = "ok" | "warning" | "critical";
type ProcessMemoryApi = typeof process & {
  availableMemory?: () => number;
  constrainedMemory?: () => number;
};

function appVersion(): string {
  if (cachedVersion) return cachedVersion;
  const injectedVersion = process.env.MMH_APP_VERSION?.trim() || process.env.APP_VERSION?.trim();
  if (injectedVersion) {
    cachedVersion = injectedVersion;
    return cachedVersion;
  }
  const versionFile = path.join(process.cwd(), ".mmh-version");
  try {
    if (existsSync(versionFile)) {
      const version = readFileSync(versionFile, "utf8").trim();
      if (version) {
        cachedVersion = version;
        return cachedVersion;
      }
    }
  } catch {
    // Fall through to the development fallback below.
  }
  try {
    const pkg = JSON.parse(readFileSync(path.join(process.cwd(), "package.json"), "utf8")) as { version?: string };
    cachedVersion = typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    cachedVersion = "unknown";
  }
  return cachedVersion;
}

function isPostgresConnectionString(url: string): boolean {
  return /^postgres(?:ql)?:\/\//i.test(url);
}

/**
 * PostgreSQL 直连探测：不经过业务连接池。
 *
 * 业务侧并发查询把池占满（waiting > 0）时，池内探测会排队等到超时；数据库本身
 * 和直连其实都是毫秒级。健康检查要测的是「数据库还能不能答」，不能因为连接池
 * 正在忙就把进程判定成数据库不可用。
 */
async function probePostgresDirect(connectionString: string): Promise<void> {
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: DB_PROBE_TIMEOUT_MS,
  });
  // 超时放弃后底层 socket 仍可能抛 error；没有监听器会变成 unhandled 'error' 带走进程。
  client.on("error", () => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      (async () => {
        await client.connect();
        await client.query("SELECT 1");
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("DB_PROBE_TIMEOUT")), DB_PROBE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    // 超时时连接可能还卡在建连阶段，不能等 end() 才返回健康响应。
    void client.end().catch(() => {});
  }
}

/** 非 PostgreSQL 部署（SQLite）仍走 Prisma，没有连接池排队问题。 */
async function probePrisma(): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      prisma.$queryRaw`SELECT 1`,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("DB_PROBE_TIMEOUT")), DB_PROBE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function probeDatabase(): Promise<"ok" | "unavailable"> {
  const startedAt = Date.now();
  try {
    const connectionString = process.env.DATABASE_URL?.trim() ?? "";
    if (isPostgresConnectionString(connectionString)) {
      await probePostgresDirect(connectionString);
    } else {
      await probePrisma();
    }
    consecutiveDbProbeFailures = 0;
    return "ok";
  } catch {
    // 失败发生得远晚于探针超时 = 事件循环被重活阻塞，探针回调被拖后而不是数据库
    // 给出了失败结论；不计入连续失败，避免高峰期把正常运行中的进程杀掉重启。
    const elapsedMs = Date.now() - startedAt;
    if (elapsedMs > DB_PROBE_TIMEOUT_MS + DB_PROBE_STALL_GRACE_MS) {
      return "unavailable";
    }
    consecutiveDbProbeFailures += 1;
    if (SELF_HEAL_AFTER_FAILURES > 0 && consecutiveDbProbeFailures >= SELF_HEAL_AFTER_FAILURES) {
      console.error(
        `[health] db probe failed ${consecutiveDbProbeFailures} times in a row; exiting so the container restarts`,
      );
      consecutiveDbProbeFailures = 0;
      // 先让本次 503 发出去再退出，否则健康检查只会看到连接被重置。
      setTimeout(() => process.exit(1), 1000);
    }
    return "unavailable";
  }
}

function roundToTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

function bytesToMb(bytes: number): number {
  return roundToTenth(bytes / BYTES_PER_MB);
}

function parseMemoryLimitMb(value: string | undefined): number | null {
  const trimmed = value?.trim().toLowerCase();
  if (!trimmed) return null;

  const match = /^(\d+(?:\.\d+)?)(b|kb|k|mb|m|gb|g)?$/.exec(trimmed);
  if (!match) return null;

  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;

  const unit = match[2] ?? "mb";
  if (unit === "b") return roundToTenth(amount / BYTES_PER_MB);
  if (unit === "kb" || unit === "k") return roundToTenth(amount / 1024);
  if (unit === "gb" || unit === "g") return roundToTenth(amount * 1024);
  return roundToTenth(amount);
}

function processMemoryApiValueMb(name: "availableMemory" | "constrainedMemory"): number | null {
  const fn = (process as ProcessMemoryApi)[name];
  if (typeof fn !== "function") return null;
  const bytes = fn();
  return Number.isFinite(bytes) && bytes > 0 ? bytesToMb(bytes) : null;
}

function ratioOrNull(used: number, limit: number | null): number | null {
  if (!limit || limit <= 0) return null;
  return used / limit;
}

function roundedRatio(value: number | null): number | null {
  return value === null ? null : Math.round(value * 1000) / 1000;
}

function pressureForRatio(value: number | null): RuntimePressure {
  if (value === null) return "ok";
  if (value >= MEMORY_CRITICAL_RATIO) return "critical";
  if (value >= MEMORY_WARNING_RATIO) return "warning";
  return "ok";
}

function maxPressure(values: RuntimePressure[]): RuntimePressure {
  if (values.includes("critical")) return "critical";
  if (values.includes("warning")) return "warning";
  return "ok";
}

function runtimeDiagnostics() {
  const memory = process.memoryUsage();
  const heapStats = getHeapStatistics();
  const heapLimitMb = bytesToMb(heapStats.heap_size_limit);
  const rssMb = bytesToMb(memory.rss);
  const totalMemoryMb = bytesToMb(totalmem());
  const freeMemoryMb = bytesToMb(freemem());
  const appMemoryLimitMb = parseMemoryLimitMb(process.env.MMH_APP_MEMORY_LIMIT);
  const constrainedMemoryMb = processMemoryApiValueMb("constrainedMemory");
  const processAvailableMemoryMb = processMemoryApiValueMb("availableMemory");
  const rssLimitMb = appMemoryLimitMb ?? constrainedMemoryMb;
  const heapRatio = ratioOrNull(memory.heapUsed, heapStats.heap_size_limit);
  const rssRatio = ratioOrNull(rssMb, rssLimitMb);
  const rssToSystemTotalRatio = ratioOrNull(rssMb, totalMemoryMb);
  const pressure = maxPressure([
    pressureForRatio(heapRatio),
    pressureForRatio(rssRatio),
    pressureForRatio(rssToSystemTotalRatio),
  ]);

  return {
    nodeVersion: process.version,
    pid: process.pid,
    limits: {
      appMemoryLimitMb,
      effectiveProcessMemoryLimitMb: rssLimitMb,
      nodeOldSpaceMb: parseMemoryLimitMb(process.env.MMH_NODE_MAX_OLD_SPACE_MB),
      pgPoolMax: getConfiguredPgPoolMax(),
    },
    system: {
      totalMemoryMb,
      freeMemoryMb,
      constrainedMemoryMb,
      processAvailableMemoryMb,
    },
    memory: {
      pressure,
      rssMb,
      heapUsedMb: bytesToMb(memory.heapUsed),
      heapTotalMb: bytesToMb(memory.heapTotal),
      heapLimitMb,
      externalMb: bytesToMb(memory.external),
      arrayBuffersMb: bytesToMb(memory.arrayBuffers),
      ratios: {
        heapUsedToLimit: roundedRatio(heapRatio),
        rssToEffectiveLimit: roundedRatio(rssRatio),
        rssToSystemTotal: roundedRatio(rssToSystemTotalRatio),
      },
    },
  };
}

export async function GET() {
  const db = await probeDatabase();
  const body = {
    ok: db === "ok",
    status: db === "ok" ? "ok" : "degraded",
    version: appVersion(),
    time: new Date().toISOString(),
    uptimeSeconds: Math.floor(process.uptime()),
    db,
    // 连接池实时占用：waiting > 0 就是「页面开始排队」的现场证据。SQLite 部署为 null。
    dbPool: getPrismaPoolStats(),
    runtime: runtimeDiagnostics(),
  };
  return NextResponse.json(body, {
    status: db === "ok" ? 200 : 503,
    headers: { "Cache-Control": "no-store" },
  });
}
