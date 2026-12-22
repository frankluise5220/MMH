import { NextRequest, NextResponse } from "next/server";

import { prisma } from "@/lib/db/prisma";
import { normalizeCurrency } from "@/lib/currency";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { resolveMultiCurrencyPostingAccount } from "@/lib/server/account-hierarchy";
import { supportsMultiCurrencyHierarchy } from "@/lib/account-kind-utils";
import { revalidateAfterSettingsChange } from "@/lib/server/revalidate";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ id: string }> };

/**
 * POST /api/v1/accounts/[id]/currency-child
 * Body: { currency: "USD" }
 *
 * 「转到外币」时的自动分户（2026-10-18 用户裁定）：转账目标账户币种与转出方
 * 不一致、且目标账户是资金类账户时，前端先问一句「是否创建子账户」，确认后调这里。
 *
 * - 目标账户还不是多币种父账户 → 先升级（父沿用原名、原账户原地降级为默认币种子户，
 *   不迁移任何流水）；
 * - 再按请求币种取/建子账户（`(parentId, currency)` 唯一，天然幂等）；
 * - 返回子账户 id，前端把 `toAccountId` 换成它，转账就变成同币种标准转账。
 */
export async function POST(req: NextRequest, context: RouteContext) {
  try {
    const { householdId } = await getHouseholdScope();
    const { id } = await context.params;
    const accountId = String(id ?? "").trim();
    if (!accountId) {
      return NextResponse.json({ ok: false, code: "MISSING_ID", error: "Missing account id" }, { status: 400 });
    }
    const body = (await req.json().catch(() => null)) as { currency?: string } | null;
    const currency = normalizeCurrency(body?.currency);

    const account = await prisma.account.findUnique({
      where: { id: accountId },
      select: { id: true, householdId: true, kind: true },
    });
    if (!account) {
      return NextResponse.json({ ok: false, code: "ACCOUNT_NOT_FOUND", error: "Account not found" }, { status: 404 });
    }
    if (account.householdId !== householdId) {
      return NextResponse.json({ ok: false, code: "FORBIDDEN", error: "Account belongs to another household" }, { status: 403 });
    }
    if (!supportsMultiCurrencyHierarchy(account.kind)) {
      return NextResponse.json(
        {
          ok: false,
          code: "ACCOUNT_HIERARCHY_KIND_NOT_ALLOWED",
          error: "Only cash, debit card, e-wallet and credit card accounts can have sub-accounts",
        },
        { status: 400 },
      );
    }

    // 统一多币种资金账户：按目标币种懒升级/取子户；关闭多币种的账户拒绝非默认币种。
    const resolved = await resolveMultiCurrencyPostingAccount({ householdId, accountId, currency });
    if (!resolved.ok) {
      if (resolved.code === "ACCOUNT_FOREIGN_CURRENCY_DISABLED") {
        return NextResponse.json(
          { ok: false, code: "ACCOUNT_FOREIGN_CURRENCY_DISABLED", error: "Foreign currency is disabled for this account" },
          { status: 400 },
        );
      }
      if (resolved.code === "ACCOUNT_KIND_NOT_ALLOWED") {
        return NextResponse.json(
          {
            ok: false,
            code: "ACCOUNT_HIERARCHY_KIND_NOT_ALLOWED",
            error: "Only cash, debit card, e-wallet and credit card accounts can have sub-accounts",
          },
          { status: 400 },
        );
      }
      return NextResponse.json(
        { ok: false, code: resolved.code, error: resolved.error },
        { status: resolved.code === "ACCOUNT_NOT_FOUND" ? 404 : 400 },
      );
    }
    const parent = await prisma.account.findFirst({
      where: { id: resolved.rootId, householdId },
      select: { id: true, name: true },
    });
    if (!parent) {
      return NextResponse.json({ ok: false, code: "PARENT_NOT_FOUND", error: "Parent account not found" }, { status: 404 });
    }
    revalidateAfterSettingsChange();

    return NextResponse.json({
      ok: true,
      upgraded: resolved.upgraded,
      parentId: parent.id,
      parentName: parent.name,
      accountId: resolved.account.id,
      accountName: resolved.account.name,
      currency,
      created: resolved.created,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ ok: false, code: "CURRENCY_CHILD_FAILED", error: message }, { status: 400 });
  }
}
