import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/server/auth";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { getServerDisplayLanguage } from "@/lib/server/i18n";
import { getOverviewMonths, loadOverviewAssets, loadOverviewInvestment } from "@/lib/server/overview-summary";

export async function GET(req: NextRequest) {
  if (!await getCurrentUser()) {
    return NextResponse.json({ ok: false, code: "UNAUTHORIZED" }, { status: 401 });
  }
  const kind = req.nextUrl.searchParams.get("kind");
  if (kind !== "assets" && kind !== "investment") {
    return NextResponse.json({ ok: false, code: "INVALID_REPORT" }, { status: 400 });
  }
  try {
    const ctx = await getHouseholdScope();
    const months = await getOverviewMonths(ctx);
    // The client can reject a stale dashboard, never select a ledger or a date range.
    if (req.headers.get("x-overview-household") !== ctx.householdId ||
        req.headers.get("x-overview-month") !== months[months.length - 1]) {
      return NextResponse.json({ ok: false, code: "OVERVIEW_SCOPE_CHANGED" }, { status: 409 });
    }
    const data = kind === "assets"
      ? await loadOverviewAssets(ctx, months)
      : await loadOverviewInvestment(ctx, months, await getServerDisplayLanguage());
    return NextResponse.json({ ok: true, data }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    console.error("[overview/report] Failed to load report", kind, error);
    return NextResponse.json({ ok: false, code: "INTERNAL_ERROR" }, { status: 500 });
  }
}
