import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { hashPassword } from "@/lib/auth/password";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { verifySensitiveOperationPassword } from "@/lib/server/sensitive-operation-auth";
import { getCurrentUser, isAdmin } from "@/lib/server/auth";
import { readGatewayFnosIdentity } from "@/lib/server/gateway-identity";
import { queueLedgerInventoryReport } from "@/lib/server/ledger-inventory";
import { revalidateAfterSettingsChange } from "@/lib/server/revalidate";
import { DEFAULT_SESSION_DAYS, normalizeSessionDays } from "@/lib/session-days";
import { isRegistrationConfigured } from "@/lib/server/registration-client";

export const runtime = "nodejs";

function cors() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
  } as const;
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: cors() });
}

function requireAdmin(user: Awaited<ReturnType<typeof getCurrentUser>>) {
  if (!user) return { ok: false as const, code: "UNAUTHORIZED" as const, error: "未登录", status: 401 };
  if (!isAdmin(user)) return { ok: false as const, code: "FORBIDDEN" as const, error: "需要管理员权限", status: 403 };
  return { ok: true as const };
}

function requireSignedIn(user: Awaited<ReturnType<typeof getCurrentUser>>) {
  if (!user) return { ok: false as const, code: "UNAUTHORIZED" as const, error: "未登录", status: 401 };
  return { ok: true as const };
}

/** GET /api/v1/settings/users — Returns all users within the current household. */
export async function GET(req: NextRequest) {
  try {
    const currentUser = await getCurrentUser();
    const auth = requireSignedIn(currentUser);
    if (!auth.ok) return NextResponse.json({ ok: false, code: auth.code, error: auth.error }, { status: auth.status, headers: cors() });

    const { householdId } = await getHouseholdScope();
    // A household's user list must contain only users owned by that household.
    // System users are global operators (householdId = null), not members of
    // every ledger, so including them here makes the inviter appear in the
    // invited ledger's user list.
    const where = { householdId };

    let users: Array<{
      id: string;
      name: string;
      email: string | null;
      role: string;
      isSystem: boolean;
      passwordHash: string | null;
      registrationPrincipalId: string | null;
      fnosUid: string | null;
      createdAt: Date;
      updatedAt: Date;
    }>;
    try {
      users = await prisma.user.findMany({
        where,
        orderBy: { name: "asc" },
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          isSystem: true,
          fnosUid: true,
          registrationPrincipalId: true,
          registrationEmail: true,
          passwordHash: true,
          createdAt: true,
          updatedAt: true,
        },
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const looksLikeMissingEmailColumn = msg.toLowerCase().includes("email") && (msg.toLowerCase().includes("does not exist") || msg.toLowerCase().includes("unknown column") || msg.toLowerCase().includes("column"));
      if (looksLikeMissingEmailColumn) {
        const fallback = await prisma.user.findMany({
          where,
          orderBy: { name: "asc" },
          select: {
            id: true,
            name: true,
            role: true,
            isSystem: true,
            fnosUid: true,
            registrationPrincipalId: true,
            registrationEmail: true,
            passwordHash: true,
            createdAt: true,
            updatedAt: true,
          },
        });
        users = fallback.map((u) => ({
          ...u,
          email: null,
          registrationPrincipalId: null,
          registrationEmail: null,
        }));
      } else {
        throw error;
      }
    }

    const sessionDaysByUserId = new Map<string, number>();
    try {
      const settings = await prisma.userSettings.findMany({
        where: { userId: { in: users.map((u) => u.id) } },
        select: { userId: true, sessionDays: true },
      });
      for (const setting of settings) {
        sessionDaysByUserId.set(setting.userId, normalizeSessionDays(setting.sessionDays, DEFAULT_SESSION_DAYS));
      }
    } catch {
      // Missing older preference columns should not prevent the user list from loading.
    }

    const isFnosEnvironment = String(process.env.MMH_DEPLOY_TARGET ?? "").trim().toLowerCase() === "fnos";
    // 当前网关注入的飞牛用户名：用户管理页用它预填「绑定飞牛用户」输入框，
    // 免得管理员去猜一个内部数字 UID。不在网关后面（Docker / 群晖 / 直连）时为 null。
    const gatewayIdentity = readGatewayFnosIdentity(req.headers);
    return NextResponse.json({
      ok: true,
      isFnosEnvironment,
      gatewayFnosUser: gatewayIdentity?.username || gatewayIdentity?.uid || null,
      // Whether MMH membership can actually be used here. The user page hides
      // the MMH tab, the "register MMH" row action and the MMH status pill when
      // it is false, rather than offering controls that can only fail.
      mmhEnabled: isRegistrationConfigured(),
      users: users.map(u => ({
        ...u,
        sessionDays: sessionDaysByUserId.get(u.id) ?? DEFAULT_SESSION_DAYS,
        hasPassword: !!u.passwordHash,
        passwordHash: undefined,
      })),
      canManageUsers: isAdmin(currentUser),
    }, { headers: cors() });
  } catch {
    return NextResponse.json({ ok: false, code: "SERVER_ERROR", error: "服务器错误" }, { status: 500, headers: cors() });
  }
}

const CreateSchema = z.object({
  name: z.string().min(1).max(80),
  email: z.union([z.string().email(), z.literal("")]).optional(),
  role: z.enum(["admin", "user", "viewer"]).default("user"),
  password: z.string().optional(),
  sessionDays: z.number().optional(),
});

/** POST /api/v1/settings/users — Creates a user within the current household. */
export async function POST(req: NextRequest) {
  const currentUser = await getCurrentUser();
  const auth = requireAdmin(currentUser);
  if (!auth.ok) return NextResponse.json({ ok: false, code: auth.code, error: auth.error }, { status: auth.status, headers: cors() });

  const { householdId } = await getHouseholdScope();
  const body = await req.json().catch(() => null);
  const parse = CreateSchema.safeParse(body);
  if (!parse.success) {
    return NextResponse.json({ ok: false, code: "MISSING_NAME", error: "缺少必填字段（name）" }, { status: 400, headers: cors() });
  }

  const { name, role, password, email, sessionDays } = parse.data;

  // Check whether a user with the same name already exists in the current household
  const existing = await prisma.user.findFirst({ where: { name, householdId } });
  if (existing) {
    return NextResponse.json({ ok: false, code: "DUPLICATE_USERNAME", error: "用户名已存在" }, { status: 409, headers: cors() });
  }

  const data: { name: string; role: string; householdId: string; email?: string; passwordHash?: string } = { name, role, householdId };
  if (email != null) data.email = email.trim() ? email.trim() : undefined;
  if (password && password.trim()) {
    data.passwordHash = await hashPassword(password.trim());
  }

  const user = await prisma.user.create({
    data,
    select: { id: true, name: true, email: true, role: true, isSystem: true, createdAt: true, updatedAt: true },
  });
  await prisma.userSettings.create({
    data: {
      userId: user.id,
      sessionDays: normalizeSessionDays(sessionDays, DEFAULT_SESSION_DAYS),
    },
  });

  // The ledger gained a member; refresh the installation inventory.
  queueLedgerInventoryReport("member-changed");
  // Users are part of the settings snapshot (account owner options).
  revalidateAfterSettingsChange();

  return NextResponse.json({
    ok: true,
    user: { ...user, sessionDays: normalizeSessionDays(sessionDays, DEFAULT_SESSION_DAYS) },
  }, { headers: cors() });
}

const UpdateSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(80).optional(),
  email: z.union([z.string().email(), z.literal("")]).optional(),
  role: z.enum(["admin", "user", "viewer"]).optional(),
  password: z.string().optional(),
  sessionDays: z.number().optional(),
});

/** PUT /api/v1/settings/users — Updates a user within the current household. */
export async function PUT(req: NextRequest) {
  const currentUser = await getCurrentUser();
  const auth = requireAdmin(currentUser);
  if (!auth.ok) return NextResponse.json({ ok: false, code: auth.code, error: auth.error }, { status: auth.status, headers: cors() });

  const { householdId } = await getHouseholdScope();
  const body = await req.json().catch(() => null);
  const parse = UpdateSchema.safeParse(body);
  if (!parse.success) {
    return NextResponse.json({ ok: false, code: "MISSING_USER_ID", error: "缺少必填字段（id）" }, { status: 400, headers: cors() });
  }

  const { id, name, role, password, email, sessionDays } = parse.data;

  const existing = await prisma.user.findUnique({ where: { id } });
  if (!existing) {
    return NextResponse.json({ ok: false, code: "USER_NOT_FOUND", error: "用户不存在" }, { status: 404, headers: cors() });
  }

  // Permission check: system users can only be modified by the system admin (prevents a household admin from resetting the system admin password)
  if (existing.isSystem && !(currentUser?.isSystem === true)) {
    return NextResponse.json({ ok: false, code: "SYSTEM_ADMIN_RESTRICTED", error: "仅系统管理员可管理系统管理员" }, { status: 403, headers: cors() });
  }
  // Permission check: the user does not belong to the current household
  if (existing.householdId !== householdId && !existing.isSystem) {
    return NextResponse.json({ ok: false, code: "FORBIDDEN", error: "越权操作" }, { status: 403, headers: cors() });
  }

  // Renaming must respect the same uniqueness rule as creation. It used to skip
  // this check entirely, so two ledger members could end up sharing a name —
  // including through the "give this MMH account a local login" dialog, where the
  // local name is the account's primary human-facing identifier. Local sign-in
  // resolves a name with `findFirst({ where: { name } })`, which returns exactly
  // one row: with two members sharing a name inside one ledger, which account you
  // get is arbitrary. `householdId: null` is meaningful here — it is how the
  // global system user is matched, mirroring POST's scoping.
  if (name) {
    const nameTaken = await prisma.user.findFirst({
      where: { name, householdId: existing.householdId, id: { not: id } },
      select: { id: true },
    });
    if (nameTaken) {
      return NextResponse.json({ ok: false, code: "DUPLICATE_USERNAME", error: "用户名已存在" }, { status: 409, headers: cors() });
    }
  }

  // The last admin cannot be changed to a non-admin role.
  if (role !== undefined && role !== "admin" && existing.role === "admin" && !existing.isSystem) {
    const adminCount = await prisma.user.count({ where: { householdId, role: "admin" } });
    if (adminCount <= 1) {
      return NextResponse.json({ ok: false, code: "LAST_ADMIN_DEMOTE_BLOCKED", error: "不能将最后一个管理员改为非管理员角色" }, { status: 409, headers: cors() });
    }
  }

  const data: { name?: string; email?: string | null; role?: string; passwordHash?: string | null; authVersion?: { increment: number } } = {};
  if (name) data.name = name;
  if (email != null) data.email = email.trim() ? email.trim() : null;
  if (role) data.role = role;
  if (password && password.trim()) {
    data.passwordHash = await hashPassword(password.trim());
    // A new password kills every previously issued session for this user —
    // but not when the operator is changing their *own* password. The current
    // request has already authenticated the operator, so bumping authVersion
    // here would log them out mid-operation: the browser still holds the old
    // session cookie, but every subsequent request resolves to "not signed in"
    // (getCurrentUser → sessionMatchesAuthVersion mismatch) while the UI still
    // looks logged in. That is exactly the "bind a local account to myself"
    // flow (PasswordSetModal), where an fnOS-passwordless admin gives their own
    // account a local name + password.
    if (id !== currentUser?.id) {
      data.authVersion = { increment: 1 };
    }
  }

  const hasSessionDays = sessionDays !== undefined;
  if (Object.keys(data).length === 0 && !hasSessionDays) {
    return NextResponse.json({ ok: false, code: "NO_FIELDS_TO_UPDATE", error: "没有需要更新的字段" }, { status: 400, headers: cors() });
  }

  const user = Object.keys(data).length > 0
    ? await prisma.user.update({
        where: { id },
        data,
        select: { id: true, name: true, email: true, role: true, isSystem: true, createdAt: true, updatedAt: true },
      })
    : await prisma.user.findUnique({
        where: { id },
        select: { id: true, name: true, email: true, role: true, isSystem: true, createdAt: true, updatedAt: true },
      });
  if (!user) {
    return NextResponse.json({ ok: false, code: "USER_NOT_FOUND", error: "用户不存在" }, { status: 404, headers: cors() });
  }

  const normalizedSessionDays = normalizeSessionDays(sessionDays, DEFAULT_SESSION_DAYS);
  if (hasSessionDays) {
    await prisma.userSettings.upsert({
      where: { userId: id },
      update: { sessionDays: normalizedSessionDays },
      create: { userId: id, sessionDays: normalizedSessionDays },
    });
  }

  // Renames and role changes are visible in account owner options.
  revalidateAfterSettingsChange();

  return NextResponse.json({
    ok: true,
    user: { ...user, sessionDays: hasSessionDays ? normalizedSessionDays : DEFAULT_SESSION_DAYS },
  }, { headers: cors() });
}

const DeleteSchema = z.object({
  password: z.string().min(1),
});

/** DELETE /api/v1/settings/users?id=xxx — Deletes a user within the current household; requires the current user's password for confirmation. */
export async function DELETE(req: NextRequest) {
  const currentUser = await getCurrentUser();
  const auth = requireAdmin(currentUser);
  if (!auth.ok) return NextResponse.json({ ok: false, code: auth.code, error: auth.error }, { status: auth.status, headers: cors() });

  const { householdId } = await getHouseholdScope();
  const { searchParams } = new URL(req.url);
  const id = searchParams.get("id") ?? "";
  const body = await req.json().catch(() => null);
  const parse = DeleteSchema.safeParse(body);

  if (!id) {
    return NextResponse.json({ ok: false, code: "MISSING_USER_ID", error: "缺少 id" }, { status: 400, headers: cors() });
  }
  if (!parse.success) {
    return NextResponse.json({ ok: false, code: "PASSWORD_REQUIRED", error: "请输入当前用户密码" }, { status: 400, headers: cors() });
  }

  const verification = await verifySensitiveOperationPassword(parse.data.password);
  if (!verification.ok) {
    return NextResponse.json({ ok: false, code: verification.code ?? "AUTH_VERIFICATION_FAILED", error: verification.error }, { status: verification.status ?? 403, headers: cors() });
  }

  const existing = await prisma.user.findUnique({ where: { id } });
  if (!existing) {
    return NextResponse.json({ ok: false, code: "USER_NOT_FOUND", error: "用户不存在" }, { status: 404, headers: cors() });
  }

  // Permission check: the user does not belong to the current household
  if (existing.householdId !== householdId && !existing.isSystem) {
    return NextResponse.json({ ok: false, code: "FORBIDDEN", error: "越权操作" }, { status: 403, headers: cors() });
  }

  // System users cannot be deleted
  if (existing.isSystem) {
    return NextResponse.json({ ok: false, code: "SYSTEM_USER_IMMUTABLE", error: "系统用户不可删除" }, { status: 403, headers: cors() });
  }

  // The last remaining user of the current household cannot be deleted
  const remainingUserCount = await prisma.user.count({ where: { householdId, isSystem: false } });
  if (remainingUserCount <= 1) {
    return NextResponse.json({ ok: false, code: "LAST_USER_DELETE_BLOCKED", error: "不能删除最后一个用户" }, { status: 409, headers: cors() });
  }

  // The last admin of the current household cannot be deleted
  const adminCount = await prisma.user.count({ where: { householdId, role: "admin" } });
  if (existing.role === "admin" && adminCount <= 1) {
    return NextResponse.json({ ok: false, code: "LAST_ADMIN_DELETE_BLOCKED", error: "不能删除最后一个管理员" }, { status: 409, headers: cors() });
  }

  await prisma.user.delete({ where: { id } });

  // The ledger lost a member; refresh the installation inventory.
  queueLedgerInventoryReport("member-changed");
  revalidateAfterSettingsChange();

  return NextResponse.json({ ok: true }, { headers: cors() });
}
