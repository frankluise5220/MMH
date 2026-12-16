import { Prisma, PrismaClient } from "@prisma/client";
import { PrismaBetterSqlite3WithSafeRollback } from "./sqlite-adapter";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";

const globalForPrisma = globalThis as unknown as {
  prisma?: PrismaClient;
  prismaPool?: Pool;
};

/**
 * 池上限。NAS 机器上 pg 的 max_connections 通常只有 100，不能开太大；
 * 但 4 太小：手动备份/系统备份会在一个 `Promise.all` 里发起 80+ 条查询，
 * 4 个连接瞬间被占满，同期的页面请求全部排在队尾并撞 `connectionTimeoutMillis`
 * （2026-11-20 生产现象：每 6 小时自动备份时全站 500 约 5 分钟）。
 * 提到 8 让备份与页面各有一半可用的连接，配合 backup.ts 里的大表串行化。
 *
 * 2026-12-09 再从 8 提到 16：开机自检会并行发起 auto-execute（Phase5 重算持仓
 * 约 50s）、refresh-pending、行情刷新、逆回购回款、货基收益结转，8 条连接被这批
 * 长事务占满后，页面首屏查询全部排到 `connectionTimeoutMillis` 才失败，表现为
 * 整站卡死。16 条仍远低于 `max_connections=100`（还要给 psql/备份留余量）。
 */
function defaultPgPoolMax() {
  return 16;
}

export function getConfiguredPgPoolMax() {
  const configured = Number(process.env.PG_POOL_MAX);
  return Number.isInteger(configured) && configured > 0 ? configured : defaultPgPoolMax();
}

/**
 * 当前连接池占用（只读，给 /api/health 用）。
 *
 * `waiting` 是最关键的信号：它持续 > 0 意味着查询已经在排队等连接，页面开始变慢；
 * 等满 `connectionTimeoutMillis` 就会整批报 `timeout exceeded when trying to connect`。
 * SQLite 部署没有 pg 池，返回 null，健康接口按「不适用」处理。
 */
export function getPrismaPoolStats(): {
  max: number;
  total: number;
  idle: number;
  waiting: number;
} | null {
  const pool = globalForPrisma.prismaPool;
  if (!pool) return null;
  return {
    max: getConfiguredPgPoolMax(),
    total: pool.totalCount,
    idle: pool.idleCount,
    waiting: pool.waitingCount,
  };
}

/**
 * Default options for interactive transactions ($transaction(async (tx) => ...)).
 *
 * Prisma's built-in defaults are `maxWait: 2000` / `timeout: 5000`. Those are far
 * too tight for low-power NAS deployments (e.g. Synology DS with a Celeron J1900
 * and a slow disk): creating a ledger runs ~500 sequential statements inside one
 * transaction (default categories + ~176 default institutions, each doing a
 * conflict check + insert), which takes 4-6s there and randomly tripped
 * `P2028: A query cannot be executed on an expired transaction` — surfacing to
 * users as "ledger creation failed" with no useful detail.
 *
 * Raising the default here fixes every interactive transaction at once instead of
 * sprinkling per-call options across ~140 call sites. Override per deployment with
 * `PRISMA_TX_TIMEOUT_MS` / `PRISMA_TX_MAX_WAIT_MS` if needed.
 */
export function getConfiguredTransactionOptions() {
  const timeout = Number(process.env.PRISMA_TX_TIMEOUT_MS);
  const maxWait = Number(process.env.PRISMA_TX_MAX_WAIT_MS);
  return {
    timeout: Number.isFinite(timeout) && timeout > 0 ? timeout : 30_000,
    maxWait: Number.isFinite(maxWait) && maxWait > 0 ? maxWait : 10_000,
  };
}

/**
 * 把几条查询排成一条串行链，避免它们在同一个 `Promise.all` 里同时抢连接。
 *
 * 只给备份导出里「单表就能读几十 MB」的查询用（`transactions`、`entryBusinessLinks`、
 * `attachments`、`entryTags`、`importBatches`）。链是进程级的，一旦有慢查询排进去，
 * 后续 `runSerialized` 调用都要等它，所以**不要**在请求路径上使用。
 */
let serializedTail: Promise<unknown> = Promise.resolve();

export function runSerialized<T>(task: () => Promise<T>): Promise<T> {
  const run = serializedTail.then(task, task);
  serializedTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * 查询事件开关（只给 scripts/bench-reports.ts 这类性能排查用）：打开后每个 SQL 都
 * 发一个 `query` 事件，脚本可以拿到「一条请求发了几条 SQL、SQL 总共花了多久」，
 * 用来区分「数据库慢」和「JS 汇总慢」。用 emit:'event' 而不是 'query'，避免把每条
 * SQL 都打到 stdout。生产环境不要开。
 */
const queryLogEnabled = process.env.MMH_PRISMA_QUERY_LOG === "1";

function logConfig(): Array<Prisma.LogLevel | Prisma.LogDefinition> {
  return queryLogEnabled ? [{ emit: "event", level: "query" }, { emit: "stdout", level: "error" }] : ["error"];
}

/**
 * 入账日期（postedAt）落库兜底（2026-12-16 用户裁定）：
 * 用户没写入账日期时，写库前替换为交易日期 date；用户明确写了就保留。
 * 所有走共享 Prisma 实例的 TxRecord 写入（含事务、批量导入、createMany、
 * createManyAndReturn）都在这里统一处理，路由与服务不必各自记得补。
 */
function resolveWriteFieldValue(value: unknown): unknown {
  if (value && typeof value === "object" && !(value instanceof Date)) {
    const record = value as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(record, "set")) return record.set;
  }
  return value;
}

function withPostedAtFallback(dataRecord: unknown, create: boolean): unknown {
  if (!dataRecord || typeof dataRecord !== "object") return dataRecord;
  if (Array.isArray(dataRecord)) {
    return dataRecord.map((item) => withPostedAtFallback(item, create));
  }
  const data = dataRecord as Record<string, unknown>;
  const hasPostedAt = Object.prototype.hasOwnProperty.call(data, "postedAt");
  const postedAt = hasPostedAt ? resolveWriteFieldValue(data.postedAt) : undefined;
  if (postedAt != null && postedAt !== "") return data;
  // 更新时没写 postedAt 字段表示不动这一列，不能拿 date 覆盖用户已写入账日期。
  if (!create && !hasPostedAt) return data;
  const date = resolveWriteFieldValue(data.date);
  if (date == null || date === "") return data;
  return { ...data, postedAt: date };
}

function createExtendedClient(client: PrismaClient) {
  return client.$extends({
    query: {
      txRecord: {
        async $allOperations({ operation, args, query }) {
          if (!args || typeof args !== "object") return query(args);
          const nextArgs = args as Record<string, unknown>;
          if (operation === "create" || operation === "createMany" || operation === "createManyAndReturn") {
            if (nextArgs.data !== undefined) {
              nextArgs.data = withPostedAtFallback(nextArgs.data, true);
            }
          } else if (
            operation === "update"
            || operation === "updateMany"
            || operation === "updateManyAndReturn"
          ) {
            if (nextArgs.data !== undefined) {
              nextArgs.data = withPostedAtFallback(nextArgs.data, false);
            }
          }
          return query(args);
        },
      },
    },
  });
}

function createClient(): PrismaClient {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is required");
  }

  if (connectionString === ":memory:" || connectionString.startsWith("file:")) {
    const adapter = new PrismaBetterSqlite3WithSafeRollback({
      url: connectionString,
    });
    return new PrismaClient({
      log: logConfig(),
      adapter,
      transactionOptions: getConfiguredTransactionOptions(),
    });
  }

  const pool = globalForPrisma.prismaPool ?? new Pool({
    connectionString,
    max: getConfiguredPgPoolMax(),
    // 5s 只够「池里有空连接」的场景；备份那几十条并发查询排队时，5s 会让备份自己
    // 和同期页面请求一起失败（报错文案是 pg-pool 的 connection timeout，看起来像数据库挂了）。
    connectionTimeoutMillis: Number(process.env.PG_CONNECT_TIMEOUT_MS ?? 10_000),
    idleTimeoutMillis: Number(process.env.PG_IDLE_TIMEOUT_MS ?? 30_000),
    keepAlive: true,
    keepAliveInitialDelayMillis: Number(process.env.PG_KEEPALIVE_INITIAL_DELAY_MS ?? 10_000),
    /**
     * 连接寿命上限（pg >= 8.11）。
     *
     * NAS 上的 Docker 网桥会把长时间空闲的 TCP 连接静默丢掉：socket 已经不存在，
     * pg-pool 却仍把它算在 `max` 里，于是池被这批「死连接」占满，之后每条查询都要
     * 等到 `connectionTimeoutMillis` 才失败（2026-12-01 实测：群晖测试机启动 1h50m
     * 后全站 500，日志刷 `timeout exceeded when trying to connect`，同一时刻从容器
     * 内 pg 直连只需 77ms，PG 侧也看不到任何来自应用的连接）。
     *
     * keepAlive 只能发现「对端已关闭」的连接；连接被中间设备静默丢弃时它探测不到，
     * 所以必须再加一道「到期强制回收」：连接活过 1 分钟就在归还空闲时销毁重建。
     *
     * 从 5 分钟收紧到 1 分钟：生产上出现过「连接还在池里、实际已经不通」的状态，
     * 期间所有查询都要白等到 `connectionTimeoutMillis` 才失败；1 分钟的窗口把这种
     * 僵死状态限制在一分钟内，重建连接的开销（局域网握手）可以忽略。
     */
    maxLifetimeSeconds: Number(process.env.PG_MAX_LIFETIME_SECONDS ?? 60),
  });
  // 空闲连接被服务端/中间设备掐断时 pg 会在这里抛错；没有监听器会变成
  // unhandled 'error' 事件直接带走进程，日志里也看不到原因。
  pool.on("error", (error) => {
    console.error("[prisma] pg pool idle client error:", error instanceof Error ? error.message : String(error));
  });
  globalForPrisma.prismaPool = pool;

  const adapter = new PrismaPg(pool);
  return new PrismaClient({
    log: logConfig(),
    adapter,
    transactionOptions: getConfiguredTransactionOptions(),
  });
}

// In dev mode, webpack hot-reloading re-evaluates this module each time.
// With binary engine (PRISMA_CLIENT_ENGINE_TYPE="binary"), each PrismaClient
// spawns a separate query-engine child process. Without caching on globalThis,
// every hot reload creates a new PrismaClient -> a new node process, leading
// to hundreds of zombie processes that never get cleaned up.
// By caching on globalThis, we reuse the same PrismaClient across hot reloads.
// 缓存的是未扩展的 base client，再套 query 扩展：避免热重载叠加多层扩展。
const basePrisma = globalForPrisma.prisma ?? createClient();
if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = basePrisma;
}

export const prisma = createExtendedClient(basePrisma) as unknown as PrismaClient;
