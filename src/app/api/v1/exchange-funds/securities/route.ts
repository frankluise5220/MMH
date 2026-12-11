import { NextRequest, NextResponse } from "next/server";

import { prisma } from "@/lib/db/prisma";
import { getApiHouseholdScope } from "@/lib/server/api-auth";
import { getExchangeFundSecurityByCode } from "@/lib/exchange-fund/securities";

export const runtime = "nodejs";

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Api-Key",
  } as const;
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: corsHeaders() });
}

/**
 * GET /api/v1/exchange-funds/securities?code=510300&market=CN&localOnly=1
 * 本地优先，未命中再走公开行情源查名称。
 */
export async function GET(req: NextRequest) {
  try {
    const { householdId } = await getApiHouseholdScope(req);
    const code = (req.nextUrl.searchParams.get("code") ?? "").trim();
    const market = req.nextUrl.searchParams.get("market")?.trim() || undefined;
    const localOnly = req.nextUrl.searchParams.get("localOnly") === "1";
    if (!code) return NextResponse.json({ ok: false, code: "CODE_REQUIRED", error: "code 不能为空" }, { status: 400, headers: corsHeaders() });

    const security = await getExchangeFundSecurityByCode(prisma, { householdId, market, fundCode: code, localOnly });
    return NextResponse.json({ ok: true, data: { security } }, { headers: corsHeaders() });
  } catch (error) {
    return NextResponse.json(
      { ok: false, code: "LOOKUP_FAILED", error: error instanceof Error ? error.message : "Lookup failed" },
      { status: 500, headers: corsHeaders() },
    );
  }
}
