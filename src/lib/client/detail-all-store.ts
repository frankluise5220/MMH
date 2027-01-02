"use client";

import { applyConfirmedEntryOrder, rebaseRunningBalancesAfterSameDayReorder, startOfDayRunningBalanceSeed } from "@/lib/entry-reorder";
import { loadAccountProjection } from "@/lib/client/detail-account-projection";
import { isAbortError, loadAllDetailEntries } from "@/lib/client/detail-all-entries";
import { ALL_CASH_DETAIL_SCOPE_ID } from "@/lib/all-cash-entries";
import { todayDateBusinessYmd } from "@/lib/date-utils";
import {
  applyDetailRowEdit, rejectDetailRowEdit, rollbackDetailRowEdit, trackDetailRowEdit,
  type DetailBalanceContext, type DetailRowEdit, type RunningBalanceEntry,
} from "@/lib/detail-running-balance";

/**
 * 「全部」视图的分块加载任务仓库（模块级，跟组件生命周期解耦）。
 *
 * 之前的加载是由 `BasicDetailPanel` 自己在 effect 里发起的：切到别的页面，
 * 组件卸载、请求作废；切回来重新挂载，又从第 1 块开始拉 — 两万条要二十多秒，
 * 用户看到的就是「换了个页面回来，几万条又重头加载」。
 *
 * 现在加载任务属于这个仓库：
 * - 组件卸载只是取消订阅，任务在后台继续跑完并落缓存；
 * - 再回来时 `ensure` 直接拿到当前进度（或在途任务本身），不再重发请求；
 * - 同一 key 的在途任务永远不会并发启动第二份。
 *
 * 数据时效：`finance:changed` 里显式 `invalidateDetailAll()`；另外 TTL 兜底
 * 后台任务 / 其它设备的写入（它们不会触发本端事件）。TTL 与容量淘汰都只作用于
 * **没人看着**的缓存：视图挂载期间用 `pinDetailAll` 钉住的 key 不过期、不淘汰
 * （用户 2026-11-30 裁定：只要页面还开着就永不失效）。
 */
export type DetailAllSnapshot<T> = {
  entries: T[];
  totalCount: number;
  /** 已取回的条数（含还没合并进 `entries` 的并发分块），只用于进度文案。 */
  loadedCount: number;
  /** The row event will update mounted panels without rebuilding their entire window. */
  optimisticRowPatch?: boolean;
  failed?: boolean;
  done: boolean;
  /**
   * 这份数据是按哪个时间范围拉的（`from~to`，空串/undefined 表示无界）。
   * 调用方靠它判断「当前窗口的数据是不是已经在本地了」，不能只看 `done`：
   * 按 5 年窗口拉完的缓存，遇到 10 年窗口仍然是不够的。
   */
  range?: string;
};

type Listener<T> = (snapshot: DetailAllSnapshot<T>) => void;

type SavedOrder = { accountId: string; day: string; ids: readonly string[]; withBalances: boolean };

type Job<T> = {
  pendingOrders?: Map<string, SavedOrder>;
  owner?: string;
  failed?: boolean;
  key: string;
  entries: T[];
  totalCount: number;
  loadedCount: number;
  done: boolean;
  controller: AbortController;
  finishedAt: number;
  /** 加载时用的数据范围（`from~to`，空串表示无界）。缩小范围时靠它判断能否本地裁剪。 */
  range?: string;
  /** 加载时的服务端列筛选，避免「收益」开关前后复用同一份缓存。 */
  filtersKey?: string;
  /**
   * 任务在途期间被删掉的行。已取回的首屏 / 分块是删除之前查的，整份到齐时会把
   * 这些行又带回界面（转换交易后原记录复活、再点删除报未找到）。块落地时按它过滤。
   */
  hiddenIds?: Set<string>;
};

const TTL_MS = 10 * 60 * 1000;
/**
 * 已完成明细最多留几份，避免切账户切出几百 MB。
 * 未筛的整份（key 不带 `:f:`）与筛选派生桶各算一份额度：见 `pruneCache`。
 */
const MAX_CACHED_JOBS = 3;

const jobs = new Map<string, Job<RunningBalanceEntry>>();
const listeners = new Map<string, Set<Listener<unknown>>>();
type OptimisticCachePatch = {
  key: string;
  edit: DetailRowEdit<RunningBalanceEntry>;
  stale: boolean;
};
const optimisticPatches = new Map<string, OptimisticCachePatch[]>();

/**
 * 「缓存是否可用」的变更通知。
 *
 * `subscribeDetailAll` 只派发某个 key 的加载进度，看不到「整份到齐 / 被作废 /
 * 过期」这些状态变化 —— 而单账户视图正是靠它决定复用「全部收支」共享缓存还是
 * 按自己的 accountId 取数。漏一次就会在共享缓存作废后继续挂着 `__all_cash__`，
 * 为只有几千行的账户把全账簿几万行重拉一遍。
 */
const cacheAvailabilityListeners = new Set<() => void>();

function notifyCacheAvailabilityChanged() {
  [...cacheAvailabilityListeners].forEach((listener) => listener());
}

/** 配合 `useSyncExternalStore`：缓存可用性一变就重算数据口径。 */
export function subscribeDetailAllCacheAvailability(listener: () => void) {
  cacheAvailabilityListeners.add(listener);
  return () => {
    cacheAvailabilityListeners.delete(listener);
  };
}

/**
 * 作废缓存时留下的「上一份完整结果」，只用于**展示兜底**，不参与数据正确性判断。
 *
 * 保存一笔账之后整份重拉，第一块只有 500 行：`entries` 从两万行骤降到 500 行，
 * 浏览器把 `scrollTop` 夹到新内容的底部，用户看到的就是「保存后一下跳到最底下」。
 * 所以在重拉期间继续把旧行发给界面，等新数据铺满（或拉完）再整体替换。
 */
type StaleSnapshot = { owner?: string; entries: RunningBalanceEntry[]; totalCount: number; range?: string };
const staleSnapshots = new Map<string, StaleSnapshot>();

function rememberStale<T extends RunningBalanceEntry>(job: Job<T>) {
  if (job.entries.length === 0) return;
  if (!staleSnapshots.has(job.key) && staleSnapshots.size >= MAX_CACHED_JOBS) {
    const oldest = staleSnapshots.keys().next();
    if (!oldest.done) staleSnapshots.delete(oldest.value);
  }
  staleSnapshots.set(job.key, { owner: job.owner, entries: job.entries, totalCount: job.totalCount, range: job.range });
}

/** 新数据还没铺满旧行数时用旧行展示：行数不缩水，滚动位置就不会被浏览器夹到底部。 */
function visibleRows<T>(job: Job<T>): { entries: T[]; totalCount: number } {
  const stale = staleSnapshots.get(job.key);
  if (!stale) return { entries: job.entries, totalCount: job.totalCount };
  if (job.done || job.entries.length >= stale.entries.length) {
    staleSnapshots.delete(job.key);
    return { entries: job.entries, totalCount: job.totalCount };
  }
  return { entries: stale.entries as T[], totalCount: stale.totalCount };
}

/**
 * 剔除在途任务记下的已删行。
 *
 * 返回剔除后的行与被剔除的条数（调用方据此修正总数）。首屏与已取回的块是删除之前
 * 查的，不剔除的话整份到齐后会把删掉的行又写回表格。
 */
function filterHiddenEntries<T extends RunningBalanceEntry>(job: Job<T>, entries: T[]) {
  const hidden = job.hiddenIds;
  if (!hidden || hidden.size === 0) return { entries, removed: 0 };
  let removed = 0;
  const kept: T[] = [];
  for (const entry of entries) {
    const id = String((entry as { id?: unknown } | null)?.id ?? "");
    if (id && hidden.has(id)) {
      removed += 1;
      continue;
    }
    kept.push(entry);
  }
  return removed === 0 ? { entries, removed: 0 } : { entries: kept, removed };
}

/**
 * 缓存按**账户**而不是「账户 + 范围」。
 *
 * 观测窗口从「最近 5 年」改成「最近 3 年」时，3 年的行是 5 年的子集：已经拉到
 * 本地的两万行里直接裁掉更早的部分就行，没有任何理由再发一轮请求、重新拉一万多行。
 * 只有范围**变大**（超出已加载的边界）才需要重载。
 */
export function detailAllCacheKey(accountId: string) {
  return accountId;
}

type ParsedDetailRange = { from: string; to: string };

function parseDetailRange(range: string | undefined | null): ParsedDetailRange {
  const [from = "", to = ""] = String(range ?? "").split("~");
  return { from: from.trim(), to: to.trim() };
}

/**
 * `loaded` 的范围是否覆盖 `wanted`（更宽或相同）。
 *
 * 两端的「空」不是同一种无界：
 * - 起点为空 = 最早的那一天，可以覆盖任何起点；
 * - 截止为空 **不再是「到数据末端」，而是「到今天为止」**（未来记账默认不列出，
 *   见 `detail-page-query.ts` 的 `ledger_visible`）。所以拿一份 `to` 为空的缓存去
 *   覆盖一个「截止日在今天之后」的窗口是错的：缓存里根本没有未来那几行，界面会
 *   出现「滑轨已经到 10-31、列表里却没有那笔账」。这种情况必须重取。
 */
export function detailRangeCovers(loaded: string | undefined, wanted: string | undefined): boolean {
  if (loaded === wanted) return true;
  const a = parseDetailRange(loaded);
  const b = parseDetailRange(wanted);
  const todayKey = todayDateBusinessYmd();
  // 截止日两端都按「空 = 今天」展开，再比大小：这样「开着含未来时缓存的整份」
  // 可以覆盖「关掉含未来」的窗口（多出来的未来行在本地裁掉即可），反过来不行。
  const loadedTo = a.to || todayKey;
  const wantedTo = b.to || todayKey;
  const lowerOk = !a.from || (!!b.from && b.from >= a.from);
  const upperOk = wantedTo <= loadedTo;
  return lowerOk && upperOk;
}

/**
 * 页面还开着就一直用的 key（引用计数）。
 *
 * TTL / 容量淘汰是为「没人看着」的时候兜底的：其它设备写入、切了几十个账户。
 * 但用户正看着这道明细时，整份被过期 / 被挤掉，下一次取消筛选就得从第 1 页重拉
 * 几万行 —— 正是「取个筛选怎么又在加载全部 N 条」。所以只要视图还挂着，就钉住它
 * 用到的那几个 key：不过期、也不参与淘汰。本地写入仍走 `finance:changed` 正常作废。
 */
const pinnedCacheKeys = new Map<string, number>();

/** 钉住一个 key（可重入，返回解钉函数）。组件挂载时调用，卸载时解钉。 */
export function pinDetailAll(key: string) {
  pinnedCacheKeys.set(key, (pinnedCacheKeys.get(key) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (pinnedCacheKeys.get(key) ?? 1) - 1;
    if (next <= 0) pinnedCacheKeys.delete(key);
    else pinnedCacheKeys.set(key, next);
  };
}

function isPinned(key: string) {
  return pinnedCacheKeys.has(key);
}

/**
 * 这份已完成的结果是不是该被当成「没有」：过期，且没有页面在钉住它。
 *
 * 过期只影响复用与淘汰，不影响正在显示的表格 —— 调用方各自决定过期后怎么取数。
 */
export function detailAllCacheExpired(key: string, finishedAt: number, now = Date.now()) {
  if (isPinned(key)) return false;
  return now - finishedAt > TTL_MS;
}

/**
 * 某个 key 的整份明细是不是已经到齐、且覆盖当前窗口（渲染期只读）。
 *
 * 与 `ensureDetailAll` 的复用判断同一口径：没完成、已过期、窗口比缓存更宽都不算
 * 可用。组件靠它在渲染期决定数据口径，所以这里**不能**顺手删缓存或发请求 ——
 * 那会在 render 里改外部 store，触发重复渲染。
 */
export function isDetailAllReady(key: string, range?: string): boolean {
  const job = jobs.get(key);
  if (!job || !job.done) return false;
  if (detailAllCacheExpired(key, job.finishedAt)) return false;
  return detailRangeCovers(job.range, range);
}

/**
 * 按数据范围裁掉已加载的行（本地过滤，不发请求）。
 *
 * 截止为空 = **到今天为止**，不是「到数据末端」：缓存里可能带着未来那几行（用户
 * 之前打开过「含未来」），关掉开关后必须在这里把它们裁掉，否则列表会跟界面上的
 * 范围对不上。
 */
export function filterEntriesByRange<T extends { date?: string | null }>(entries: T[], range: string | undefined): T[] {
  const { from, to } = parseDetailRange(range);
  const upper = to || todayDateBusinessYmd();
  return entries.filter((entry) => {
    const date = String(entry.date ?? "").slice(0, 10);
    if (!date) return true;
    if (from && date < from) return false;
    if (upper && date > upper) return false;
    return true;
  });
}

function emit<T>(key: string, job: Job<T>, optimisticRowPatch = false) {
  const set = listeners.get(key);
  if (!set || set.size === 0) return;
  const visible = visibleRows(job);
  const snapshot: DetailAllSnapshot<T> = {
    optimisticRowPatch,
    failed: job.failed,
    entries: visible.entries,
    totalCount: visible.totalCount,
    loadedCount: Math.max(job.loadedCount, job.entries.length),
    done: job.done,
    range: job.range,
  };
  // 复制一份再派发：监听者在回调里 setState，不能边遍历边被取消订阅影响。
  [...set].forEach((listener) => (listener as Listener<T>)(snapshot));
}

/** 只读当前快照（不启动加载）。范围变化时用它立刻重渲染本地过滤结果。 */
export function peekDetailAll<T>(key: string, owner?: string): DetailAllSnapshot<T> | null {
  const job = jobs.get(key) as Job<T> | undefined;
  if (!job || (owner !== undefined && job.owner !== owner)) return null;
  if (job.done && detailAllCacheExpired(key, job.finishedAt)) {
    jobs.delete(key);
    staleSnapshots.delete(key);
    notifyCacheAvailabilityChanged();
    return null;
  }
  const visible = visibleRows(job);
  return {
    entries: visible.entries,
    totalCount: visible.totalCount,
    loadedCount: Math.max(job.loadedCount, job.entries.length),
    done: job.done,
    range: job.range,
  };
}

/**
 * 这个作用域下有没有「整份到齐」的未筛缓存（任意显示口径后缀）。
 *
 * 缓存 key 会带 `:hideIncome` / `:hideBalanceReconcile` 后缀（「收益」开关、
 * 「全部记录」隐藏余额校准行），按裸 scopeId 去查会漏掉真正在用的那一份 ——
 * 「全部收支」的 key 恒带 `:hideBalanceReconcile`，裸 key 根本不存在，于是
 * 侧栏永远判成「没有缓存」，切回去还是让 RSC 重跑一遍几万行的分页查询。
 *
 * `:f:` 是第三层筛选的结果集桶：换了筛选条件就用不上，不能当成「整份已到齐」。
 */
/**
 * 这个 key 是否属于某个作用域的「整份」缓存（含显示口径后缀，不含筛选结果集桶）。
 *
 * 拆成纯函数是为了让 `check:detail-all-cache` 能直接验证匹配规则：作用域前缀必须
 * 以 `:` 结尾再比，否则 `abc` 会误命中邻居 `abc-other`。
 */
export function isScopeDetailCacheKey(key: string, scopeId: string): boolean {
  if (key !== scopeId && !key.startsWith(`${scopeId}:`)) return false;
  return !key.includes(":f:");
}

export function hasCompletedDetailCacheForScope(scopeId: string): boolean {
  for (const [key, job] of jobs) {
    if (!isScopeDetailCacheKey(key, scopeId)) continue;
    if (!job.done) continue;
    if (detailAllCacheExpired(key, job.finishedAt)) continue;
    return true;
  }
  return false;
}

// Index once per immutable snapshot. Weak keys release both the index and row
// references when the last owner drops the source array.
const cashIndexes = new WeakMap<RunningBalanceEntry[], Map<string, Map<string, number>>>();

function cachedCashRows<T extends RunningBalanceEntry>(accountId: string, owner: string, range?: string) {
  if (!accountId || isRetainedSharedKey(accountId) || optimisticPatches.size) return;
  for (const [key, source] of jobs) {
    if (source.owner !== owner || !isRetainedSharedKey(key) || !isDetailAllReady(key, range)
      || source.entries.length !== source.totalCount) continue;
    let index = cashIndexes.get(source.entries);
    if (!index) {
      index = new Map();
      for (const [i, row] of source.entries.entries()) {
        for (const id of [row.accountId, row.toAccountId]) {
          if (!id) continue;
          let bucket = index.get(id);
          if (!bucket) index.set(id, bucket = new Map());
          bucket.set(row.id, i);
        }
      }
      cashIndexes.set(source.entries, index);
    }
    const rows = index.get(accountId);
    if (!rows?.size) continue;
    const snapshot = peekDetailAll<T>(key);
    if (!snapshot?.done) continue;
    return { get(id: string) {
      const i = rows.get(id);
      return i === undefined ? undefined : snapshot.entries[i];
    } };
  }
}

/** 订阅某个 key 的加载进度；任务还没建时先登记，`ensure` 启动后会照样收到。 */
export function subscribeDetailAll<T>(key: string, listener: Listener<T>) {
  let set = listeners.get(key);
  if (!set) {
    set = new Set();
    listeners.set(key, set);
  }
  set.add(listener as Listener<unknown>);
  return () => {
    const current = listeners.get(key);
    if (!current) return;
    current.delete(listener as Listener<unknown>);
    if (current.size === 0) listeners.delete(key);
  };
}

/**
 * 「全部收支」那一份不参与淘汰。
 *
 * 它是这个仓库里最贵的一份：整本两万行、几十 MB，重拉要二十多秒。而用户最常见的
 * 动作就是「全部收支 ↔ 某个账户」来回切 —— 按 `finishedAt` 排队时它总是最先加载、
 * 最先出局的那个，切过三个账户再回来，刚才那二十秒就白拉了。
 * 账户那几份重拉只要一页（0.5–1.5s），额度留给账户，全部收支常驻。
 * 只保基础那份（不带 `:f:`）：带筛选的派生桶仍按自己的额度淘汰。
 */
export function isRetainedSharedKey(key: string) {
  if (key.includes(":f:")) return false;
  return key === ALL_CASH_DETAIL_SCOPE_ID || key.startsWith(`${ALL_CASH_DETAIL_SCOPE_ID}:`);
}

/**
 * 淘汰已完成的任务：**先动筛选派生桶，别挤掉未筛的整份**。
 *
 * 未筛的整份（key 不带 `:f:`）是视图的基础数据 —— 取消筛选、切回按页、漏斗备料全靠它。
 * 以前所有 key 放在一个池子里按 `finishedAt` 淘汰，勾几次筛选就能把基础那份挤出去，
 * 用户一取消筛选又看到「正在加载全部 N 条」。现在两组各有一份额度，派生桶只在自己
 * 的额度内互相淘汰。
 *
 * 「全部收支」那一份不参与淘汰（见 `isRetainedSharedKey`）。
 */
function pruneCache() {
  // 钉住的 key 是用户正看着的，淘汰它等于让下一次筛选变化重拉整份。
  const settled = [...jobs.entries()].filter(([key, job]) => job.done && !isPinned(key));
  const evictable = settled.filter(([key]) => !isRetainedSharedKey(key));
  const groups: Array<[Array<[string, Job<RunningBalanceEntry>]>, number]> = [
    [evictable.filter(([key]) => key.includes(":f:")), MAX_CACHED_JOBS],
    [evictable.filter(([key]) => !key.includes(":f:")), MAX_CACHED_JOBS],
  ];
  let changed = false;
  for (const [group, limit] of groups) {
    if (group.length <= limit) continue;
    group.sort((a, b) => a[1].finishedAt - b[1].finishedAt);
    group.slice(0, group.length - limit).forEach(([key]) => {
      jobs.delete(key);
      changed = true;
    });
  }
  if (changed) notifyCacheAvailabilityChanged();
}

/**
 * 拿到这个 key 的整份明细：已完成且未过期直接返回；在途返回当前进度并续上；
 * 都没有才真正发起分块加载。组件重复调用（重挂载、事件刷新）不会重复请求。
 */
export function ensureDetailAll<T extends RunningBalanceEntry>(options: {
  key: string;
  accountId: string;
  owner?: string;
  reuseCashRows?: boolean;
  range?: string;
  errorMessage?: string;
  /** 「收益」开关关掉时排除货基结转行；整份缓存按它分口径。 */
  filters?: Record<string, string[]> | null;
}): DetailAllSnapshot<T> {
  const filtersKey = options.filters ? JSON.stringify(options.filters) : "";
  const existing = jobs.get(options.key) as Job<T> | undefined;
  // 已加载的范围覆盖当前请求的范围 → 直接复用，缩小窗口不会重新拉数据。
  if (
    existing
    && existing.owner === options.owner
    && (!existing.done || !detailAllCacheExpired(options.key, existing.finishedAt))
    && detailRangeCovers(existing.range, options.range)
    && (existing.filtersKey ?? "") === filtersKey
  ) {
    const visible = visibleRows(existing);
    return {
      entries: visible.entries,
      totalCount: visible.totalCount,
      loadedCount: Math.max(existing.loadedCount, existing.entries.length),
      done: existing.done,
      range: existing.range,
    };
  }
  if (existing) {
    // 范围变大 / 过期：这份数据不再够用，先停掉在途任务再重来。
    if (existing.owner === options.owner) rememberStale(existing);
    else staleSnapshots.delete(options.key);
    existing.controller.abort();
    jobs.delete(options.key);
    notifyCacheAvailabilityChanged();
  }
  // 兜底行只在覆盖新窗口时可用；范围变大时旧行不够，还留着会让计数对不上。
  const stale = staleSnapshots.get(options.key);
  if (stale && (stale.owner !== options.owner || !detailRangeCovers(stale.range, options.range))) staleSnapshots.delete(options.key);

  const job: Job<T> = {
    key: options.key,
    owner: options.owner,
    entries: [],
    totalCount: Number.NaN,
    loadedCount: 0,
    done: false,
    controller: new AbortController(),
    finishedAt: 0,
    range: options.range,
    filtersKey,
  };
  const isCurrent = () => jobs.get(options.key) === job;
  jobs.set(options.key, job);

  const cached = options.reuseCashRows && options.owner
    ? cachedCashRows<T>(options.accountId, options.owner, options.range)
    : undefined;
  const loadOptions = {
    accountId: options.accountId,
    range: options.range,
    filtersJson: filtersKey || undefined,
    errorMessage: options.errorMessage,
    signal: job.controller.signal,
    isCurrent,
    onChunk: (entries: T[], totalCount: number) => {
      if (!isCurrent()) return;
      const filtered = filterHiddenEntries(job, entries);
      job.entries = applyPendingOrders(job, filtered.entries);
      job.totalCount = filtered.removed > 0 && Number.isFinite(totalCount)
        ? Math.max(job.entries.length, totalCount - filtered.removed)
        : totalCount;
      emit(options.key, job);
    },
    onProgress: (loadedCount: number) => {
      if (!isCurrent() || loadedCount <= job.loadedCount) return;
      job.loadedCount = loadedCount;
      emit(options.key, job);
    },
  };
  const load = cached ? loadAccountProjection(loadOptions, cached, loadOptions.onChunk) : loadAllDetailEntries<T>(loadOptions);
  void load.then((result) => {
      if (!isCurrent()) return;
      // 被 invalidate 中止的半截结果不落地，下次仍然从头取（总比显示半份强）。
      if (result.stopped) {
        jobs.delete(options.key);
        notifyCacheAvailabilityChanged();
        return;
      }
      const filtered = filterHiddenEntries(job, result.entries);
      job.entries = applyPendingOrders(job, filtered.entries);
      // 被删的行在整份到齐时剔除后，服务端总数是否还含它取决于最后一块查于删除前
      // 还是之后，无从判断；整份已到齐，行数本身就是最准的计数。
      job.totalCount = filtered.removed > 0
        ? job.entries.length
        : (Number.isFinite(result.totalCount) ? result.totalCount : job.entries.length);
      job.loadedCount = job.entries.length;
      job.pendingOrders = undefined;
      job.done = true;
      job.finishedAt = Date.now();
      emit(options.key, job);
      notifyCacheAvailabilityChanged();
      pruneCache();
    })
    .catch((error) => {
      if (isCurrent()) {
        job.failed = true;
        emit(options.key, job);
        jobs.delete(options.key);
        notifyCacheAvailabilityChanged();
      }
      if (isAbortError(error)) return;
      console.error("Load all transaction detail entries failed:", error);
    });

  const visible = visibleRows(job);
  return { entries: visible.entries, totalCount: visible.totalCount, loadedCount: 0, done: false, range: job.range };
}

/**
 * 只改行文本后，把当前页返回的行按 id 覆盖缓存中的对应行。
 *
 * 只换同 id 的行：不增删、不重排、不改 totalCount / done，也不通知订阅者 ——
 * 调用方（父层）已经用同一批行更新了表格，再 emit 只会多一次整表重建。
 * 行必须来自明细**列表**接口，与缓存里的行同构（含 runningBalance /
 * reconciledAt / reconciledBalance），整行替换才安全；不要用 `?id=` 的编辑
 * 回填结果调它（那条分支缺余额字段，还会覆盖基金关联行的金额与账户）。
 */
export function patchDetailAllRows<T extends RunningBalanceEntry>(key: string, rows: T[]) {
  if (rows.length === 0) return;
  const byId = new Map(rows.map((row) => [row.id, row]));
  const apply = (entries: T[]) => entries.map((entry) => byId.get(entry.id) ?? entry);
  const job = jobs.get(key) as Job<T> | undefined;
  if (job?.entries.length) job.entries = apply(job.entries);
  const stale = staleSnapshots.get(key);
  if (stale) stale.entries = apply(stale.entries as T[]);
}

/**
 * 按 id 合并若干字段（不是整行替换）。
 *
 * 用于「服务端只回了几列」的局部更新（对账锁：`reconciledAt` / `reconciledBalance`）。
 * 这类补丁对象缺 `runningBalance` / 分类 / 关联业务字段，走 `patchDetailAllRows`
 * 整行替换会把这些列抹掉，所以必须这里按字段展开合并。
 */
export function patchDetailAllRowFields(
  key: string,
  patches: ReadonlyArray<{ id: string } & Record<string, unknown>>,
) {
  if (patches.length === 0) return;
  const byId = new Map(patches.map((patch) => [patch.id, patch]));
  const apply = (entries: RunningBalanceEntry[]) =>
    entries.map((entry) => {
      const patch = byId.get(entry.id);
      return patch ? { ...entry, ...patch } : entry;
    });
  const job = jobs.get(key);
  if (job?.entries.length) job.entries = apply(job.entries);
  const stale = staleSnapshots.get(key);
  if (stale) stale.entries = apply(stale.entries);
}

/** Reuse the cache projection only for the very same in-flight account edit. */
export function pendingDetailEdit<T extends RunningBalanceEntry>(transactionId: string, accountId: string) {
  return optimisticPatches.get(transactionId)?.find((change) => !change.stale && change.key === accountId)
    ?.edit as DetailRowEdit<T> | undefined;
}

export function beginOptimisticDetailRowPatch(
  entryId: string,
  patch: Record<string, unknown>,
  balanceContext?: DetailBalanceContext,
): string {
  const transactionId = `detail-edit-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const changes: OptimisticCachePatch[] = [];
  const apply = (key: string, target: { entries: RunningBalanceEntry[] }, stale: boolean) => {
    if (patch.amount !== undefined) {
      if (stale || key.includes(":f:") || (key.includes(":hide") && !isRetainedSharedKey(key))) return;
      if (balanceContext && key !== balanceContext.accountId && !isRetainedSharedKey(key)) return;
    }
    const context = key === balanceContext?.accountId ? balanceContext : undefined;
    const edit = applyDetailRowEdit(target.entries, entryId, patch, context);
    if (!edit) return;
    for (const pending of optimisticPatches.values()) {
      trackDetailRowEdit(edit, pending.map((item) => item.edit));
    }
    target.entries = edit.applied;
    changes.push({ key, edit, stale });
  };
  for (const [key, job] of jobs) apply(key, job, false);
  for (const [key, snapshot] of staleSnapshots) apply(key, snapshot, true);
  optimisticPatches.set(transactionId, changes);
  for (const { key, stale } of changes) {
    const job = !stale && jobs.get(key);
    if (job) emit(key, job, true);
  }
  return transactionId;
}

export function finishOptimisticDetailRowPatch(transactionId: string, rollback: boolean) {
  const changes = optimisticPatches.get(transactionId);
  optimisticPatches.delete(transactionId);
  if (!changes || !rollback) return;
  for (const { key, stale, edit } of changes) {
    const job = !stale && jobs.get(key);
    const target = stale ? staleSnapshots.get(key) : job;
    if (!target) continue;
    target.entries = rollbackDetailRowEdit(target.entries, rejectDetailRowEdit(edit));
    if (job) emit(key, job);
  }
}

/** 结构变化事件带来的行标识：用来修正兜底数据，避免删掉的行复活、新增的行被遮住。 */
export type CacheChangeOptions = {
  /** 本次事件涉及的行（新增 / 修改 / 删除都在内）。 */
  entryIds?: readonly string[];
  /** 本次事件删掉的行。 */
  deletedEntryIds?: readonly string[];
  /** 同时作废这些作用域下按列筛选、显示口径派生出的缓存。 */
  includeVariants?: boolean;
};

/**
 * 行集合变了之后修正「展示兜底」。
 *
 * 兜底行只适合「同一批行重拉一遍」（改金额 / 日期 / 账户，行数不变）：那时保留旧行
 * 能钉住滚动位置。但删除会让被删的行重新出现在表里，新增会让新行一直藏到整份拉完，
 * 所以这两类事件必须先把兜底数据改对：
 * - 删掉的行直接从兜底里剔除（行数仍然不变，滚动位置照样钉得住）；
 * - 事件里的 id 在兜底里根本不存在 = 新增行，整份兜底作废（宁可短暂缩水，也不能
 *   让刚记的一笔不出现）。
 *
 * 只做这两件事，不做重排：排序由表格自己做，兜底只要保证「行集合」大致正确。
 */
function reconcileStale(key: string, options?: CacheChangeOptions) {
  const stale = staleSnapshots.get(key);
  if (!stale) return;
  const touched = options?.entryIds ?? [];
  // A modified row can leave a saved filter result (e.g. investment -> transfer).
  // Keeping that stale filtered snapshot would keep showing the row until reload finishes.
  if (options?.includeVariants && key.includes(":f:") && touched.length > 0) {
    staleSnapshots.delete(key);
    return;
  }
  const deleted = new Set(options?.deletedEntryIds ?? []);
  if (deleted.size > 0) {
    const before = stale.entries.length;
    const kept = stale.entries.filter((entry) => !deleted.has(String(entry?.id ?? "")));
    if (kept.length < before) {
      stale.entries = kept;
      stale.totalCount = Math.max(0, stale.totalCount - (before - kept.length));
    }
    if (kept.length === 0) {
      staleSnapshots.delete(key);
      return;
    }
  }
  if (touched.length === 0) return;
  const known = new Set(stale.entries.map((entry) => String(entry?.id ?? "")));
  if (touched.some((id) => !known.has(id))) staleSnapshots.delete(key);
}

export function expandDetailAllCacheKeys(
  roots: readonly string[],
  availableKeys: Iterable<string>,
  includeVariants = false,
) {
  const expanded = new Set(roots);
  if (!includeVariants) return expanded;
  for (const key of availableKeys) {
    if (roots.some((root) => key.startsWith(`${root}:`))) expanded.add(key);
  }
  return expanded;
}

function affectedKeysOf(roots: readonly string[], includeVariants: boolean) {
  return expandDetailAllCacheKeys(
    roots,
    [...jobs.keys(), ...staleSnapshots.keys()],
    includeVariants,
  );
}

function applySavedOrder<T extends RunningBalanceEntry>(key: string, entries: T[], order: SavedOrder): T[] {
  const { accountId, day, ids, withBalances } = order;
  const ordered = applyConfirmedEntryOrder(entries, ids);
  if (!withBalances) return ordered;
  const affected = new Set(ids);
  if (key === accountId) {
    if (ordered === entries) return ordered;
    // A partially loaded day may be missing movements that determine its starting balance.
    for (const entry of entries) affected.delete(entry.id);
    if (affected.size) return ordered;
    const seed = startOfDayRunningBalanceSeed(entries, accountId, day);
    return rebaseRunningBalancesAfterSameDayReorder(ordered, accountId, day, seed);
  }
  // A filtered view can only copy balances from the full account, never sum a subset.
  const root = jobs.get(accountId);
  if (!root?.done) return ordered;
  const balances = new Map<string, number>();
  for (const row of root.entries) {
    if (affected.has(row.id) && row.runningBalance != null) balances.set(row.id, row.runningBalance);
  }
  let next = ordered;
  ordered.forEach((row, index) => {
    const runningBalance = balances.get(row.id);
    if (runningBalance == null || runningBalance === row.runningBalance) return;
    if (next === ordered) next = ordered.slice();
    next[index] = { ...row, runningBalance };
  });
  return next;
}

function applyPendingOrders<T extends RunningBalanceEntry>(job: Job<T>, entries: T[]) {
  if (!job.pendingOrders) return entries;
  for (const order of job.pendingOrders.values()) entries = applySavedOrder(job.key, entries, order);
  return entries;
}

// Reapply the latest confirmed order for each day when older in-flight chunks arrive.
export function patchDetailOrderAfterSave(accountId: string, ids: readonly string[], day: string, showRunningBalance: boolean) {
  if (!accountId || !ids.length) return;
  const order = { accountId, ids, day, withBalances: showRunningBalance && accountId !== ALL_CASH_DETAIL_SCOPE_ID };
  for (const key of affectedKeysOf([accountId], true)) {
    const job = jobs.get(key);
    if (job) {
      if (!job.done) (job.pendingOrders ??= new Map()).set(day, order);
      job.entries = applySavedOrder(key, job.entries, order);
    }
    const stale = staleSnapshots.get(key);
    if (stale?.entries.length) stale.entries = applySavedOrder(key, stale.entries, order);
  }
}

export function patchDetailAllRowVariants(
  roots: readonly string[] | undefined,
  patches: Parameters<typeof patchDetailAllRowFields>[1],
) {
  const keys = roots ? affectedKeysOf(roots, true) : new Set([...jobs.keys(), ...staleSnapshots.keys()]);
  for (const key of keys) patchDetailAllRowFields(key, patches);
}

/**
 * 丢掉已完成的缓存；在途任务不中止，但删行事件会记下被删的 id 让它在块落地时过滤。
 *
 * 不能假定在途任务拉到的都是删除之后的数据：首屏与已取回的块是删除之前查的，
 * 整份到齐会把删掉的行又带回界面（转换交易后原记录复活、再点删除报未找到）。
 * 已经落地的整份结果同样会带着被删的行，必须作废，否则下次切「全部」又显示出来。
 */
export function dropDetailAllCache(keys?: readonly string[], options?: CacheChangeOptions) {
  // 不传 keys = 影响域未知的全局事件，按全部作废；传了就只动这些账户视图，
  // 别因为 A 账户记了一笔就把 B 账户几万行的整份缓存也丢掉。
  const affected = keys?.length ? affectedKeysOf(keys, options?.includeVariants === true) : null;
  const deleted = options?.deletedEntryIds ?? [];
  let changed = false;
  [...jobs.entries()].forEach(([key, job]) => {
    if (affected && !affected.has(key)) return;
    if (!job.done) {
      if (deleted.length === 0) return;
      const hidden = job.hiddenIds ?? (job.hiddenIds = new Set<string>());
      let added = false;
      for (const id of deleted) {
        if (hidden.has(id)) continue;
        hidden.add(id);
        added = true;
      }
      if (!added) return;
      const filtered = filterHiddenEntries(job, job.entries);
      if (filtered.removed > 0) {
        job.entries = applyPendingOrders(job, filtered.entries);
        if (Number.isFinite(job.totalCount)) {
          job.totalCount = Math.max(job.entries.length, job.totalCount - filtered.removed);
        }
        emit(key, job);
      }
      return;
    }
    rememberStale(job);
    jobs.delete(key);
    changed = true;
  });
  // 任务可能上一轮就被删掉了，只剩兜底数据；这类残留同样要跟着行集变化修正。
  (affected ? [...affected] : [...staleSnapshots.keys()]).forEach((key) => reconcileStale(key, options));
  if (changed) notifyCacheAvailabilityChanged();
}

/** 大范围改写：中止受影响视图的在途任务并丢掉它们的缓存，其它视图照旧。 */
export function invalidateDetailAll(keys?: readonly string[], options?: CacheChangeOptions) {
  const affected = keys?.length ? affectedKeysOf(keys, options?.includeVariants === true) : null;
  const selected = [...jobs.entries()].filter(([key]) => !affected || affected.has(key));
  selected.forEach(([key, job]) => {
    rememberStale(job);
    job.controller.abort();
    jobs.delete(key);
  });
  (affected ? [...affected] : [...staleSnapshots.keys()]).forEach((key) => reconcileStale(key, options));
  if (selected.length === 0) return;
  notifyCacheAvailabilityChanged();
}

export function dropDetailAllCacheVariants(keys?: readonly string[]) {
  const roots = keys?.length ? keys : null;
  let changed = false;
  for (const [key, job] of [...jobs]) {
    if (!key.includes(":")) continue;
    if (roots && !roots.some((root) => key.startsWith(`${root}:`))) continue;
    job.controller.abort();
    jobs.delete(key);
    staleSnapshots.delete(key);
    changed = true;
  }
  for (const key of [...staleSnapshots.keys()]) {
    if (!key.includes(":")) continue;
    if (roots && !roots.some((root) => key.startsWith(`${root}:`))) continue;
    staleSnapshots.delete(key);
    changed = true;
  }
  if (changed) notifyCacheAvailabilityChanged();
}