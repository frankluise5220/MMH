import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { getCurrentUser, isAdmin } from "@/lib/server/auth";
import { refuseMmhSessionBindingChange } from "@/lib/server/mmh-binding-guard";
import { queueLedgerInventoryReport } from "@/lib/server/ledger-inventory";

export const runtime = "nodejs";

const UnbindSchema = z.object({
  userId: z.string().min(1),
});

function cors() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
  } as const;
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: cors() });
}

/**
 * POST /api/v1/settings/users/unbind-mmh — Removes the MMH binding from a user.
 *
 * Rules, all deliberate:
 *
 * 1. **Only a non-MMH session may do it.** Whoever is signed in with MMH can
 *    already act as that identity, so letting an MMH session unbind itself (or
 *    any row) adds no control — it only hands a single-factor session the power
 *    to revoke credentials. Unbinding is performed from a local-password or
 *    fnOS session.
 * 2. **Any local administrator may unbind any bound user.** 用户裁定
 *    （2026-12-25 修正口径）：解绑不要求目标用户有飞牛绑定——很多部署形态根本
 *    不存在飞牛用户。管理员操作即可，也不需要再验 MMH 密码。
 * 3. **Refuse to leave an account with no way in at all.** An MMH-only account
 *    (no local password, no fnOS identity) would simply stop being able to sign
 *    in, which is indistinguishable from losing the account. Setting a local
 *    password first keeps it reachable; deleting it outright is a different act.
 *
 * It removes the two MMH columns and nothing else. `User.email` is a local
 * contact property and is never touched — the local account stays exactly as
 * it was, the account simply stops being a member of the MMH account.
 */
export async function POST(req: NextRequest) {
  const currentUser = await getCurrentUser();
  if (!currentUser) {
    return NextResponse.json({ ok: false, code: "UNAUTHORIZED", error: "未登录" }, { status: 401, headers: cors() });
  }
  if (!isAdmin(currentUser)) {
    return NextResponse.json({ ok: false, code: "FORBIDDEN", error: "需要管理员权限" }, { status: 403, headers: cors() });
  }
  const mmhSessionRefusal = refuseMmhSessionBindingChange(currentUser.authMethod);
  if (mmhSessionRefusal) {
    return NextResponse.json(mmhSessionRefusal, { status: 403, headers: cors() });
  }

  const body = await req.json().catch(() => null);
  const parsed = UnbindSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ ok: false, code: "INVALID_REQUEST", error: "缺少必填字段（userId）" }, { status: 400, headers: cors() });
  }

  const { userId } = parsed.data;
  const { householdId } = await getHouseholdScope();

  const target = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      name: true,
      householdId: true,
      isSystem: true,
      passwordHash: true,
      fnosUid: true,
      registrationPrincipalId: true,
      registrationEmail: true,
    },
  });
  if (!target) {
    return NextResponse.json({ ok: false, code: "USER_NOT_FOUND", error: "用户不存在" }, { status: 404, headers: cors() });
  }
  if (target.isSystem && currentUser.isSystem !== true) {
    return NextResponse.json({ ok: false, code: "SYSTEM_ADMIN_RESTRICTED", error: "仅系统管理员可管理系统管理员" }, { status: 403, headers: cors() });
  }
  if (!target.isSystem && target.householdId !== householdId) {
    return NextResponse.json({ ok: false, code: "FORBIDDEN", error: "越权操作" }, { status: 403, headers: cors() });
  }
  if (!target.registrationPrincipalId) {
    return NextResponse.json({ ok: false, code: "MMH_NOT_BOUND", error: "该账号未绑定 MMH 账号" }, { status: 409, headers: cors() });
  }

  // 用户裁定（2026-12-25 修正）：管理员即可解绑，不要求目标有飞牛绑定。但纯 MMH
  // 账号（无本地密码、无飞牛绑定）解绑后将无法登录，必须先设本地密码或删除账号。
  if (!target.passwordHash && !target.fnosUid) {
    return NextResponse.json(
      {
        ok: false,
        code: "MMH_ONLY_ACCOUNT",
        error: "该账号没有本地密码或飞牛绑定，取消 MMH 绑定后将无法登录。请先为其设置本地密码，或直接删除该账号。",
      },
      { status: 409, headers: cors() },
    );
  }

  await prisma.user.update({
    where: { id: userId },
    data: { registrationPrincipalId: null, registrationEmail: null },
  });

  // The ledger lost an MMH-bound member; refresh the installation inventory.
  queueLedgerInventoryReport("member-changed");

  return NextResponse.json(
    { ok: true, unboundFrom: target.registrationEmail ?? null },
    { headers: cors() },
  );
}