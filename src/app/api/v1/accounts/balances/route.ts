/**
 * API: GET /api/v1/accounts/balances
 *
 * Returns display balances for a requested account id subset.
 * Used by SidebarClient / LiveAccountBalance for partial refresh so a
 * single fund/cash save does not recompute every household account.
 *
 * Query params:
 *   ids (required) - comma-separated account ID list
 */
import { NextResponse } from "next/server";
import { canWrite } from "@/lib/server/auth";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { recalcAndSaveAccountBalance } from "@/lib/server/account-balance";
import { loadScopedAccountBalances } from "@/lib/server/scoped-account-balances";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

// A detail discrepancy is a hint, never a client-supplied balance. Recompute
// one authorized cash account from the ledger, without posting an adjustment.
export async function POST(req: Request) {
  const accountId = new URL(req.url).searchParams.get("accountId")?.trim();
  if (!accountId || accountId.length > 128) {
    return NextResponse.json({ ok: false, code: "INVALID_ACCOUNT_ID" }, { status: 400 });
  }
  try {
    const ctx = await getHouseholdScope();
    if (!ctx.user) return NextResponse.json({ ok: false, code: "UNAUTHORIZED" }, { status: 401 });
    if (!canWrite(ctx.user)) return NextResponse.json({ ok: false, code: "READ_ONLY" }, { status: 403 });
    const saved = await recalcAndSaveAccountBalance(accountId, { householdId: ctx.householdId });
    if (!saved) return NextResponse.json({ ok: false, code: "BALANCE_NOT_UPDATED" }, { status: 409 });
    return NextResponse.json(await loadScopedAccountBalances(ctx, [accountId]));
  } catch (error) {
    console.error("Cash balance repair failed", error);
    return NextResponse.json({ ok: false, code: "INTERNAL_ERROR" }, { status: 500 });
  }
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  const idsRaw = (url.searchParams.get("ids") ?? "").trim();
  if (!idsRaw) {
    return NextResponse.json({ ok: false, code: "MISSING_IDS", error: "缺少 ids 参数" }, { status: 400 });
  }

  const ids = Array.from(new Set(idsRaw.split(",").map((s) => s.trim()).filter(Boolean)));
  if (ids.length === 0) {
    return NextResponse.json({ ok: false, code: "INVALID_IDS", error: "ids 参数无效" }, { status: 400 });
  }

  try {
    const ctx = await getHouseholdScope();
    return NextResponse.json(await loadScopedAccountBalances(ctx, ids));
  } catch (err) {
    console.error("GET /api/v1/accounts/balances error:", err);
    return NextResponse.json({ ok: false, code: "INTERNAL_ERROR", error: "服务器错误" }, { status: 500 });
  }
}
