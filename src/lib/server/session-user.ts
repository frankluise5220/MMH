import { prisma } from "@/lib/db/prisma";
import type { SessionAuthMethod } from "@/lib/server/session-cookies";

/**
 * Session user resolution — the single source of truth for turning the three
 * login cookies (`mmh_user_id` / `mmh_username` / `householdId`) into a user
 * row.
 *
 * Both the page/action layer (`getCurrentUser`) and the proxy write gate
 * (`getSessionWriteRole`) MUST resolve the session the same way. They used to
 * diverge: the write gate looked the user up by id only, so a cookie whose id
 * no longer existed (a user row recreated by a restore / registration flow)
 * produced "GET pages render fine, every save returns 503" — which surfaces in
 * the browser as Next's generic "An unexpected response was received from the
 * server." Keep the fallback chain here so both sides stay in sync.
 */

export type SessionUserRow = {
  id: string;
  name: string;
  role: string;
  isSystem: boolean;
  householdId: string | null;
  fnosUid: string | null;
  email: string | null;
  registrationPrincipalId: string | null;
  registrationEmail: string | null;
  authVersion: number;
  /**
   * Identity the session was signed in with, or null when the cookie predates
   * that claim. Credential checks use it to ask for the matching secret; when
   * null they derive the type from the row's own fields instead.
   */
  authMethod: SessionAuthMethod | null;
};

const SESSION_USER_SELECT = {
  id: true,
  name: true,
  role: true,
  isSystem: true,
  householdId: true,
  fnosUid: true,
  email: true,
  registrationPrincipalId: true,
  registrationEmail: true,
  authVersion: true,
} as const;

type SessionUserCandidates = {
  /** Verified user id from the signed session cookie. */
  userId?: string | null;
  /** `mmh_username` cookie (user name, not necessarily an email). */
  username?: string | null;
  /** `householdId` cookie. */
  householdId?: string | null;
  /** Identity from the signed cookie; null when the session predates it. */
  authMethod?: SessionAuthMethod | null;
};

type SessionUserMatchedBy = "id" | "username" | "system" | "household-admin" | "household-member" | "single-user";

type SessionUserResolution =
  | { user: SessionUserRow; matchedBy: SessionUserMatchedBy }
  | { user: null; reason: "not-found" | "ambiguous" | "lookup-timeout" };

type LookupOutcome<T> = { ok: true; value: T } | { ok: false };

function withTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<LookupOutcome<T>> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<LookupOutcome<T>>((resolve) => {
    timeoutId = setTimeout(() => resolve({ ok: false }), timeoutMs);
  });

  try {
    return Promise.race([
      operation.then((value) => ({ ok: true as const, value })).catch(() => ({ ok: false as const })),
      timeout,
    ]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

/**
 * Resolve the session cookies to a user row.
 *
 * Order (mirrors the historical `getCurrentUser` behaviour):
 *  1. by id (the signed session's subject)
 *  2. name + household, then system user with that name, then unique name
 *  3. household admin / household member when no name is available
 *  4. the system user / the only user in the database
 *
 * `totalTimeoutMs` bounds the whole resolution, not each query, so a slow
 * database cannot stretch a single request indefinitely.
 */
/**
 * Resolves the session cookies to a user row, carrying the signed-in identity
 * from the cookie onto the row so no caller has to re-derive it.
 */
export async function resolveSessionUser(
  candidates: SessionUserCandidates,
  budget: { totalTimeoutMs: number },
): Promise<SessionUserResolution> {
  const resolution = await resolveSessionUserRow(candidates, budget);
  if (!resolution.user) return resolution;
  return {
    user: { ...resolution.user, authMethod: candidates.authMethod ?? null },
    matchedBy: resolution.matchedBy,
  };
}

async function resolveSessionUserRow(
  candidates: SessionUserCandidates,
  budget: { totalTimeoutMs: number },
): Promise<
  | { user: Omit<SessionUserRow, "authMethod">; matchedBy: SessionUserMatchedBy }
  | { user: null; reason: "not-found" | "ambiguous" | "lookup-timeout" }
> {
  const deadline = Date.now() + Math.max(1, budget.totalTimeoutMs);
  // 数据库连接超时/报错时，不能把「查不到人」当成「会话失效」：
  // 记住是否出现过查询失败，兜底分支统一报 lookup-timeout，让上层区分 401 与 503。
  let lookupFailed = false;
  const lookup = async <T>(operation: Promise<T>): Promise<T | null> => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      lookupFailed = true;
      return null;
    }
    const outcome = await withTimeout(operation, remaining);
    if (!outcome.ok) {
      lookupFailed = true;
      return null;
    }
    return outcome.value;
  };
  const missingReason = (reason: "not-found" | "ambiguous") =>
    lookupFailed ? { user: null, reason: "lookup-timeout" as const } : { user: null, reason };

  const userId = candidates.userId?.trim() ?? "";
  const username = candidates.username?.trim() ?? "";
  const householdId = candidates.householdId?.trim() ?? "";

  if (userId) {
    const user = await lookup(
      prisma.user.findUnique({ where: { id: userId }, select: SESSION_USER_SELECT }),
    );
    if (user) return { user, matchedBy: "id" };
  }

  if (username && householdId) {
    const scopedUser = await lookup(
      prisma.user.findFirst({ where: { name: username, householdId }, select: SESSION_USER_SELECT }),
    );
    if (scopedUser) return { user: scopedUser, matchedBy: "username" };

    const systemUser = await lookup(
      prisma.user.findFirst({
        where: { name: username, isSystem: true },
        select: SESSION_USER_SELECT,
        orderBy: { createdAt: "asc" },
      }),
    );
    if (systemUser) return { user: systemUser, matchedBy: "system" };

    const users = await lookup(
      prisma.user.findMany({
        where: { name: username },
        select: SESSION_USER_SELECT,
        take: 2,
        orderBy: { createdAt: "asc" },
      }),
    );
    if (!users) return { user: null, reason: "lookup-timeout" };
    return users.length === 1 ? { user: users[0], matchedBy: "username" } : missingReason("ambiguous");
  }

  if (!username && householdId) {
    const householdAdmin = await lookup(
      prisma.user.findFirst({
        where: { householdId, OR: [{ role: "admin" }, { isSystem: true }] },
        select: SESSION_USER_SELECT,
        orderBy: { createdAt: "asc" },
      }),
    );
    if (householdAdmin) return { user: householdAdmin, matchedBy: "household-admin" };

    const member = await lookup(
      prisma.user.findFirst({ where: { householdId }, select: SESSION_USER_SELECT, orderBy: { createdAt: "asc" } }),
    );
    return member ? { user: member, matchedBy: "household-member" } : missingReason("not-found");
  }

  if (!username) {
    const systemUser = await lookup(
      prisma.user.findFirst({ where: { isSystem: true }, select: SESSION_USER_SELECT, orderBy: { createdAt: "asc" } }),
    );
    if (systemUser) return { user: systemUser, matchedBy: "system" };

    const users = await lookup(
      prisma.user.findMany({ select: SESSION_USER_SELECT, take: 2, orderBy: { createdAt: "asc" } }),
    );
    if (!users) return { user: null, reason: "lookup-timeout" };
    return users.length === 1 ? { user: users[0], matchedBy: "single-user" } : missingReason("ambiguous");
  }

  const systemUser = await lookup(
    prisma.user.findFirst({
      where: { name: username, isSystem: true },
      select: SESSION_USER_SELECT,
      orderBy: { createdAt: "asc" },
    }),
  );
  if (systemUser) return { user: systemUser, matchedBy: "system" };

  const users = await lookup(
    prisma.user.findMany({
      where: { name: username },
      select: SESSION_USER_SELECT,
      take: 2,
      orderBy: { createdAt: "asc" },
    }),
  );
  if (!users) return { user: null, reason: "lookup-timeout" };
  return users.length === 1 ? { user: users[0], matchedBy: "username" } : missingReason("ambiguous");
}

/**
 * A session may only act while the user's authVersion matches the version
 * stamped into the signed cookie. Password set/clear/reset and admin resets
 * bump authVersion, which immediately invalidates older sessions.
 *
 * Only the "resolved by id" branch is gated: the name/household fallbacks
 * exist to keep a half-stale cookie usable, and they carry no version claim to
 * compare against (same as the pre-existing `getCurrentUser` behaviour).
 */
export function sessionMatchesAuthVersion(
  user: SessionUserRow,
  verified: { ok: true; authVersion: number } | { ok: false },
): boolean {
  return verified.ok ? verified.authVersion === user.authVersion : false;
}
