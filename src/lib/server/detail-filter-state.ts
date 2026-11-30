import { prisma } from "@/lib/db/prisma";
import { normalizeDetailFilters } from "@/lib/server/detail-query-filters";
import { detailFilterScopeKey } from "@/lib/detail-search";

/**
 * 明细表头筛选的服务端状态（2026-11-29 用户裁定：筛选条件不再依赖 URL）。
 *
 * URL 只留视图 / 时间轴 / 页码这些「可分享的浏览位置」；表头筛选（第三层结果集）
 * 存在 `DetailFilterState` 里，按 (household, user, 作用域) 取最新一份。
 * 于是：
 *   - 刷新页面、分享链接不会再带着十几 KB 的筛选参数；
 *   - RSC 首屏仍然能按筛选后的口径取数（服务端直接读这张表），不会先闪一屏全量；
 *   - 换时间轴范围不丢筛选（作用域不含 range），换账户 / 换视图才是另一份。
 */

export type DetailFilterStateValue = {
  /** 展示口径：漏斗勾选态（用户勾的文本）。 */
  display: Record<string, string[]>;
  /** 服务端口径：真正下推 SQL 的 accountId / categoryId / type… */
  server: Record<string, string[]>;
};

/** 单个作用域最多保留多少条筛选值（表头漏斗是枚举多选，正常不会到这个量级）。 */
const MAX_DISPLAY_VALUES = 300;
const MAX_VALUE_LENGTH = 200;
/** 30 天没动过的筛选状态顺手清掉，免得按「每个用户 × 每个账户」无限长。 */
const STALE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * 作用域键：账户（全部收支用 `__all_cash__`）+ 收益口径。
 *
 * 实现放在客户端安全的 `lib/detail-search.ts`：RSC 与客户端保存时必须是同一个键。
 */
export { detailFilterScopeKey };

function sanitizeDisplay(raw: unknown): Record<string, string[]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(value)) continue;
    const list = Array.from(new Set(
      value
        .map((item) => String(item ?? "").trim().slice(0, MAX_VALUE_LENGTH))
        .filter(Boolean),
    )).slice(0, MAX_DISPLAY_VALUES);
    if (list.length > 0 && key.trim()) out[key.trim().slice(0, 60)] = list;
  }
  return out;
}

export async function loadDetailFilterState(
  userId: string,
  householdId: string,
  scopeKey: string,
): Promise<DetailFilterStateValue | null> {
  if (!userId || !householdId || !scopeKey) return null;
  const row = await prisma.detailFilterState.findUnique({
    where: { householdId_userId_scopeKey: { householdId, userId, scopeKey } },
    select: { payload: true },
  });
  if (!row?.payload) return null;
  try {
    const parsed = JSON.parse(row.payload) as Partial<DetailFilterStateValue>;
    const display = sanitizeDisplay(parsed.display);
    const server = normalizeDetailFilters(parsed.server) as Record<string, string[]>;
    if (Object.keys(display).length === 0 && Object.keys(server).length === 0) return null;
    return { display, server };
  } catch {
    return null;
  }
}

/**
 * 保存（或清空）某个作用域的筛选。
 *
 * `display` 和 `server` 都为空时删除这一行：没筛选就不该在库里留状态，否则下次
 * 打开账户会被上一轮的旧条件复活。
 */
export async function saveDetailFilterState(
  userId: string,
  householdId: string,
  scopeKey: string,
  value: DetailFilterStateValue,
): Promise<void> {
  if (!userId || !householdId || !scopeKey) return;
  const display = sanitizeDisplay(value.display);
  const server = normalizeDetailFilters(value.server) as Record<string, string[]>;
  if (Object.keys(display).length === 0 && Object.keys(server).length === 0) {
    await prisma.detailFilterState.deleteMany({ where: { householdId, userId, scopeKey } });
    return;
  }
  const payload = JSON.stringify({ display, server });
  await prisma.detailFilterState.upsert({
    where: { householdId_userId_scopeKey: { householdId, userId, scopeKey } },
    create: { householdId, userId, scopeKey, payload },
    update: { payload },
  });
  // 顺手清过期行：表很小，一次 deleteMany 的成本可以忽略。
  const cutoff = new Date(Date.now() - STALE_MS);
  await prisma.detailFilterState.deleteMany({ where: { updatedAt: { lt: cutoff } } }).catch(() => undefined);
}
