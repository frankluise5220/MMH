export const DETAIL_PAGE_SIZE_OPTIONS = [40, 80] as const;
export const DETAIL_ALL_PAGE_SIZE = 50000;
/**
 * 「全部」模式的分块大小。整份列表一次要回来几万行、几十 MB JSON：请求会在传输
 * 中途被浏览器重置，或者静默等到超时，而失败只写进 console —— 表格里一行都不变，
 * 用户只看到「切全部没反应」，表头漏斗也仍然只有原来那几十条可选。所以「全部」
 * 改成按块顺序拉取、逐块追加：首块先让列表长出来，剩下的边到边补。
 * 5000 行 ≈ 10MB，覆盖绝大多数账户的整份明细（一次请求即完成）；更大的口径
 * （全部收支 4 万+ 条）则分若干块渐进呈现。
 */
export const DETAIL_ALL_CHUNK_SIZE = 5000;
/**
 * 「全部」模式的首屏页大小。切到「全部」时整份数据要几秒到几十秒，先取一小页
 * （500 行 ≈ 1MB）立刻渲染：行数超过表格的虚拟化阈值（200 行）后虚拟滚动条
 * 马上出现，剩下的全量在后台继续拉，取完再整份替换。用户不再盯着原来那一页
 * 「自适应」行数干等。
 */
export const DETAIL_ALL_FIRST_PAGE_SIZE = 500;
/**
 * 「全部」首屏（服务端直出的那一页）最少要有多少行。
 *
 * 「全部」里没有「每页多少条」这回事：URL / 偏好里的 `pageSize`（用户手动选的
 * 18/40，或自适应落地值）只对分页模式有意义。而服务端只直出这一页、剩下的由
 * 客户端分块补 —— 几千行一个块，往返要几百毫秒到数秒。若这一页比一屏还少，
 * 分块回来之前表格底部就空着几行白块，看起来像「全部只有 18 条」。
 *
 * 60 行在 31px 紧凑行高下能铺 1860px、41px 行高下 2460px，覆盖到 4K 全屏；
 * 再多没有意义（首屏每一行都要带上账户 / 标签 / 附件摘要，RSC payload 会变大）。
 */
export const DETAIL_ALL_FIRST_VIEWPORT_PAGE_SIZE = 60;
/**
 * 分页模式首屏（服务端直出的那一页）最少取多少行。
 *
 * 「自适应」的落地页大小只有浏览器量得出来，服务端首屏只能用 cookie 里上一次
 * 的测量值。窗口变大（换显示器、关掉侧边栏、浏览器全屏）后那个值就偏小：首屏
 * 只铺十几行、下面空一大片，要等「表格测量 → 改页大小 → 重新取数」这一趟往返
 * 才补齐（大账户上实测数秒），用户看到的就是「自适应没在最初始生效」。
 *
 * 所以首屏按 `max(pageSize, 60)` 取数，客户端量出真实行数后**本地切片**显示
 * （`BasicDetailPanel` 的 `pageEntries`），第一帧就有足够行铺满视口，不再有那
 * 段空档。多取的行只是白拿的 RSC payload —— 覆盖范围与「全部」首屏相同，60 行
 * 在 31px 紧凑行高下 1860px、41px 行高下 2460px，够铺到 4K 全屏。
 */
export const DETAIL_PAGED_FIRST_FETCH_ROWS = 60;
/**
 * 分页模式下「整份窗口预取」推迟多久开始（毫秒）。
 *
 * 首屏那一页由 RSC 直出，整份预取只是翻页 / 缩窗时的备料；和首屏同时发起只会把
 * 服务端 CPU 占满，让用户紧接着的下一次「切账户」（又一次 RSC 渲染）排队 ——
 * 实测同一次切换从 1.3s 掉到 2.3-3.2s。留出一帧渲染 + 一个空档再开始。
 */
export const DETAIL_PRELOAD_IDLE_DELAY_MS = 1500;

export type DetailDateRangePreference = { from: string; to: string };

type DetailPaginationPreference = {
  pageSize: number;
  detailPage: number;
  detailAll: boolean;
  /** Auto-fit rows to the viewport height; manual size choice turns it off. */
  autoFit?: boolean;
  /**
   * 时间轴「显示范围」，**按视图（账户 / 全部收支）各自一份**。
   *
   * `null` = 用户没动过，用服务端算的默认观测窗口（`设置 → 显示 → 明细默认观测
   * 窗口`）。以前范围只活在这个视图的组件状态里：切去别的账户再回来、或者刷新
   * 一次页面就回落到默认窗口 —— 用户明明改过，看起来就是「被改回去了」。
   */
  range?: DetailDateRangePreference | null;
  /**
   * 最后一次写入时间（毫秒）。同一份偏好会同时写进 sessionStorage / localStorage /
   * cookie 三处，但读的时候不能无脑信 sessionStorage：另一个标签页、或早先打开的
   * 页面里那份还是旧值（比如旧的自适应），按它恢复就会把手选的固定行数「打回
   * 自适应」。三份各带时间戳，读最新的一份。旧数据没有这个字段，按 0 算。
   */
  updatedAt?: number;
};

const DETAIL_DATE_PART_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 空串 = 「该端不限」，合法日期串原样返回，别的一律当没写。 */
export function normalizeDetailDatePart(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return "";
  return DETAIL_DATE_PART_RE.test(trimmed) ? trimmed : null;
}

/** 两端都为空（不限）时返回 null —— 与「没存过」等价，都走服务端默认窗口。 */
export function normalizeDetailDateRange(from: unknown, to: unknown): DetailDateRangePreference | null {
  const nextFrom = normalizeDetailDatePart(from);
  const nextTo = normalizeDetailDatePart(to);
  if (nextFrom === null || nextTo === null) return null;
  if (!nextFrom && !nextTo) return null;
  return { from: nextFrom, to: nextTo };
}

export function normalizeDetailPageSize(value: unknown, fallback = 40) {
  const parsed = typeof value === "number" ? value : parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  const floored = Math.floor(parsed);
  return floored <= DETAIL_ALL_PAGE_SIZE ? floored : fallback;
}

export function normalizeDetailPage(value: unknown, fallback = 1) {
  const parsed = typeof value === "number" ? value : parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : fallback;
}

/**
 * 「最近一次自适应量到的行数」，**不分账户**。
 *
 * 每个账户的落地值存在自己的 cookie 里，新账户（或刚清过 cookie 的账户）没有，
 * 服务端首屏只能退回写死的 40 行 —— 1080p 窗口下会先铺 40 行、溢出小半屏，
 * 等浏览器量完才收缩。而一台设备上一次量出来的行数对同一窗口里的所有账户都
 * 成立，拿它当首屏兜底，新账户的第一帧就基本正确。
 */
export const DETAIL_LAST_FIT_ROWS_COOKIE = "mmh_detail_last_fit_rows";

/**
 * 明细分页偏好（每页行数 / 页码 / 全部模式 / 时间轴范围）的 cookie。
 *
 * 这些偏好以前是「每个作用域一个 cookie」（`mmh_detail_pagination_<accountId>`），
 * 一年有效期、从不过期：272 个账户的账簿，只要挨个点过，浏览器每次请求都要带
 * 几十 KB 的 Cookie 头。Node 的 HTTP 解析器默认只允许 16KB 请求头，超了直接回
 * 431 —— 2026-12-01 用户现场就是「点某个银行账户后页面只剩 HTTP ERROR 431」。
 *
 * 现在所有作用域共用这一个 cookie，只保留最近写过的若干个（单个 cookie 上限
 * 约 4KB，超了浏览器会整条丢弃）；更早的作用域仍落在 sessionStorage 里，不进
 * 请求头，SSR 首屏读不到就按默认窗口渲染、水合后再纠正。
 */
export const DETAIL_PREFERENCES_COOKIE = "mmh_detail_prefs";
const DETAIL_PREFERENCES_MAX_SCOPES = 16;
const DETAIL_PREFERENCES_MAX_LENGTH = 3500;
const LEGACY_DETAIL_PREFERENCE_COOKIE_PREFIX = "mmh_detail_pagination_";

/** sessionStorage 里每个作用域的键（cookie 已不再按这个名字写）。 */
export function detailPaginationCookieName(accountId: string) {
  const safeAccountId = String(accountId ?? "").replace(/[^A-Za-z0-9_-]/g, "_");
  return `mmh_detail_pagination_${safeAccountId}`;
}

function encodeDetailPaginationPreference(pref: DetailPaginationPreference) {
  const range = normalizeDetailDateRange(pref.range?.from, pref.range?.to);
  return encodeURIComponent(JSON.stringify({
    pageSize: normalizeDetailPageSize(pref.pageSize),
    detailPage: normalizeDetailPage(pref.detailPage),
    detailAll: pref.detailAll === true,
    autoFit: pref.autoFit !== false,
    // 没存过范围时不写这两个键：cookie 保持原样，默认窗口口径也不会被空串占位。
    ...(range ? { rangeFrom: range.from, rangeTo: range.to } : {}),
    // 写入时间戳（毫秒），三份存储各存一份，读取时按它取最新的一份。
    updatedAt: Number.isFinite(pref.updatedAt) ? Math.floor(pref.updatedAt as number) : Date.now(),
  }));
}

export function decodeDetailPaginationPreference(value: string | null | undefined): DetailPaginationPreference | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(decodeURIComponent(value)) as Partial<DetailPaginationPreference> & {
      rangeFrom?: unknown;
      rangeTo?: unknown;
    };
    return {
      pageSize: normalizeDetailPageSize(parsed.pageSize),
      detailPage: normalizeDetailPage(parsed.detailPage),
      detailAll: parsed.detailAll === true,
      autoFit: parsed.autoFit !== false,
      range: normalizeDetailDateRange(parsed.rangeFrom, parsed.rangeTo),
      updatedAt: typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt)
        ? parsed.updatedAt
        : 0,
    };
  } catch {
    return null;
  }
}

/** Clamp the page number to the [1, totalPages] range. */
export function clampDetailPage(page: number, totalPages: number) {
  return Math.min(Math.max(1, Math.floor(page) || 1), totalPages);
}

function readCookieValue(name: string) {
  if (typeof document === "undefined") return null;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = document.cookie.match(new RegExp(`(?:^|; )${escaped}=([^;]*)`));
  return match ? match[1] : null;
}

/** 解析 `mmh_detail_prefs` 里「作用域 → 编码后的偏好」那张表。 */
export function parseDetailPreferenceMap(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {};
  // 服务端 `cookies()` 拿到的值已经由 Next 解过一次码，客户端 `document.cookie`
  // 拿到的还是原始值（整串百分号编码）——先按原样 JSON.parse，不行再解码。
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    try {
      parsed = JSON.parse(decodeURIComponent(raw));
    } catch {
      return {};
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const map: Record<string, string> = {};
  for (const [scope, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof scope === "string" && scope && typeof value === "string" && value) map[scope] = value;
  }
  return map;
}

/**
 * 服务端首屏用：从 `mmh_detail_prefs` 的 cookie 值里取某个作用域的那份偏好。
 * 返回值仍是「编码后的字符串」，交给 `decodeDetailPaginationPreference` 解析。
 */
export function readDetailPaginationPreferenceCookieValue(
  raw: string | null | undefined,
  scopeId: string | null | undefined,
): string | null {
  const scope = String(scopeId ?? "").trim();
  if (!scope) return null;
  return parseDetailPreferenceMap(raw)[scope] ?? null;
}

function readDetailPreferenceMap(): Record<string, string> {
  return parseDetailPreferenceMap(readCookieValue(DETAIL_PREFERENCES_COOKIE));
}

function writeDetailPreferenceMap(map: Record<string, string>) {
  if (typeof document === "undefined") return;
  const entries = Object.entries(map);
  const kept: Record<string, string> = {};
  // 最近写入的排最后：超量时从最旧的那个开始丢。
  for (const [scope, value] of entries.slice(-DETAIL_PREFERENCES_MAX_SCOPES)) kept[scope] = value;
  let serialized = encodeURIComponent(JSON.stringify(kept));
  while (serialized.length > DETAIL_PREFERENCES_MAX_LENGTH && Object.keys(kept).length > 1) {
    delete kept[Object.keys(kept)[0]];
    serialized = encodeURIComponent(JSON.stringify(kept));
  }
  document.cookie = `${DETAIL_PREFERENCES_COOKIE}=${serialized}; path=/; max-age=31536000; SameSite=Lax`;
}

/**
 * 清掉旧版本的「每个账户一个 cookie」。
 *
 * 这些 cookie 一年有效且没有任何清理入口，账户多的账簿会把 Cookie 头撑到几十 KB
 * （Node 16KB 上限 → 431）。新写入已经走单个 `mmh_detail_prefs`，这里顺手把
 * 遗留的一次性删掉，用户不必手动清站点数据。
 */
export function cleanupLegacyDetailPreferenceCookies() {
  if (typeof document === "undefined") return;
  const names = document.cookie
    .split(";")
    .map((part) => part.split("=")[0]?.trim() ?? "")
    .filter((name) => name.startsWith(LEGACY_DETAIL_PREFERENCE_COOKIE_PREFIX));
  for (const name of names) {
    document.cookie = `${name}=; path=/; max-age=0; SameSite=Lax`;
  }
}

/**
 * 同一份偏好同时存在 sessionStorage / localStorage / cookie 三处，取**最近写入**
 * 的那一份。不能无条件信 sessionStorage：另一个标签页（或早先打开、一直没关的
 * 页面）里它还是旧值，按旧值恢复就会把手选的固定行数打回自适应。旧数据没有
 * 时间戳（按 0），并列时仍按 session → local → cookie 的旧优先级。
 */
export function readStoredDetailPreference(accountId: string): DetailPaginationPreference | null {
  if (typeof window === "undefined") return null;
  const key = detailPaginationCookieName(accountId);
  const candidates = [
    decodeDetailPaginationPreference(readSessionPreference(key)),
    decodeDetailPaginationPreference(readLocalPreference(key)),
    decodeDetailPaginationPreference(readDetailPreferenceMap()[accountId]),
  ].filter((pref): pref is DetailPaginationPreference => !!pref);
  if (candidates.length === 0) return null;
  return candidates.reduce((newest, pref) => (
    (pref.updatedAt ?? 0) > (newest.updatedAt ?? 0) ? pref : newest
  ));
}

function readSessionPreference(key: string): string | null {
  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function readLocalPreference(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** Write the detail pagination preference to sessionStorage + cookie. */
export function writeStoredDetailPreference(
  accountId: string,
  pageSize: number,
  detailAll: boolean,
  detailPage: number,
  autoFit?: boolean,
) {
  if (typeof window === "undefined") return;
  // Panels that do not manage auto-fit themselves must not flip the flag:
  // keep the previously stored value when the caller omits it.
  const previous = readStoredDetailPreference(accountId);
  const value = encodeDetailPaginationPreference({
    pageSize,
    detailAll,
    detailPage,
    autoFit: autoFit ?? previous?.autoFit,
    // 翻页 / 改行数不该顺手把用户选的时间轴范围抹掉：偏好是一个整体，重写
    // 时必须把没参与的字段带上。
    range: previous?.range ?? null,
  });
  persistPreference(accountId, value);
  // 只有「自适应」的落地值才代表这台设备这个窗口能放多少行；手选的固定行数
  // 不能拿去给别的账户当首屏兜底。
  if (autoFit === true) {
    document.cookie = `${DETAIL_LAST_FIT_ROWS_COOKIE}=${normalizeDetailPageSize(pageSize)}; path=/; max-age=31536000; SameSite=Lax`;
  }
}

/**
 * 其他表（存款 / 债券 / 基金 / 股票 / 房产 / 换汇 / 报表）的「每页行数」偏好。
 *
 * 只存 localStorage，不进 `mmh_detail_prefs` cookie：这些表都是客户端渲染，SSR 首屏
 * 用不到；写进那个 cookie 还会挤掉明细面板那 16 个作用域（明细面板首屏依赖它）。
 * 作用域按「账户 + 表」各自一份，一张表改了不会动到别的表。
 */
export type DetailTableRowsPreference = {
  pageSize: number;
  detailAll: boolean;
  autoFit: boolean;
};

function detailTableRowsStorageKey(scopeId: string) {
  const safe = String(scopeId ?? "").replace(/[^A-Za-z0-9_-]/g, "_");
  return `mmh_table_rows_${safe}`;
}

/** 读某张表上次的行数选择；没存过（新账户 / 清过站点数据）返回 null。 */
export function readStoredTableRowsPreference(scopeId: string): DetailTableRowsPreference | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(detailTableRowsStorageKey(scopeId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DetailTableRowsPreference> | null;
    if (!parsed || typeof parsed !== "object") return null;
    return {
      pageSize: normalizeDetailPageSize(parsed.pageSize),
      detailAll: parsed.detailAll === true,
      autoFit: parsed.autoFit !== false,
    };
  } catch {
    return null;
  }
}

/** 写某张表的行数选择（只记行数来源与大小，不记页码）。 */
export function writeStoredTableRowsPreference(scopeId: string, pref: DetailTableRowsPreference) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      detailTableRowsStorageKey(scopeId),
      JSON.stringify({
        pageSize: normalizeDetailPageSize(pref.pageSize),
        detailAll: pref.detailAll === true,
        autoFit: pref.autoFit !== false,
      }),
    );
  } catch {
    // 配额满 / 隐私模式：只影响下次打开时的初始行数，不打断当前操作。
  }
}

/**
 * 时间轴的「显示范围」按视图单独落盘（sessionStorage + cookie）。
 *
 * 每次导航都会重新挂载面板，而服务端首屏按 cookie 里的这份范围取数（见
 * `app/(sidebar)/page.tsx` 的 `initialDetailDateRange`）——两边共用同一个 cookie，
 * 切走再回来、刷新页面都还是用户选的那段，不会「被改回去」。
 * `null` 表示恢复默认观测窗口。
 */
export function writeStoredDetailRangePreference(accountId: string, range: DetailDateRangePreference | null) {
  if (typeof window === "undefined") return;
  const previous = readStoredDetailPreference(accountId);
  const value = encodeDetailPaginationPreference({
    pageSize: previous?.pageSize ?? 40,
    detailPage: previous?.detailPage ?? 1,
    detailAll: previous?.detailAll === true,
    autoFit: previous?.autoFit,
    range,
  });
  persistPreference(accountId, value);
}

function persistPreference(accountId: string, value: string) {
  const storageKey = detailPaginationCookieName(accountId);
  try {
    window.sessionStorage.setItem(storageKey, value);
  } catch {
    // 隐私模式下 sessionStorage 可能写不进去；cookie 那份仍然要更新。
  }
  // localStorage 兜住被 cookie 上限挤掉的老账户：不进请求头，翻回旧账户时
  // 客户端仍然能按上次的范围/行数恢复（只是 SSR 首屏会先用默认窗口）。
  try {
    window.localStorage.setItem(storageKey, value);
  } catch {
    // 同上，配额满了就只靠 sessionStorage + cookie。
  }
  const map = readDetailPreferenceMap();
  // 删掉再写回：让这个作用域排到末尾（= 最近使用），写满时先挤掉最旧的那个。
  delete map[accountId];
  map[accountId] = value;
  writeDetailPreferenceMap(map);
}
