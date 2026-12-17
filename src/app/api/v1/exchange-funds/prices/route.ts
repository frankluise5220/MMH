import { NextRequest, NextResponse } from "next/server";

import { prisma } from "@/lib/db/prisma";
import { todayDateBusinessYmd } from "@/lib/date-utils";
import { getApiHouseholdScope } from "@/lib/server/api-auth";
import { getExchangeFundClosePriceByDate } from "@/lib/exchange-fund/priceCache";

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
 * GET /api/v1/exchange-funds/prices?code=510300&market=CN&date=2026-12-11
 * 取指定日期的收盘价（缓存优先，未命中再查行情源）。记账窗的「获取收盘价」用它：
 * 与 prices/refresh 不同，这里不写持仓、不限定当天，只回一个价格给人填成交价。
 */
export async function GET(req: NextRequest) {
  try {
    await getApiHouseholdScope(req);
    const code = (req.nextUrl.searchParams.get("code") ?? "").trim();
    const market = req.nextUrl.searchParams.get("market")?.trim() || undefined;
    const date = (req.nextUrl.searchParams.get("date") ?? "").trim() || todayDateBusinessYmd();
    if (!code) {
      return NextResponse.json({ ok: false, code: "CODE_REQUIRED", error: "code 不能为空" }, { status: 400, headers: corsHeaders() });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return NextResponse.json({ ok: false, code: "DATE_INVALID", error: "date 需为 YYYY-MM-DD" }, { status: 400, headers: corsHeaders() });
    }

    const price = await getExchangeFundClosePriceByDate(prisma, { market, fundCode: code, priceDate: date });
    return NextResponse.json({ ok: true, data: { price } }, { headers: corsHeaders() });
  } catch (error) {
    return NextResponse.json(
      { ok: false, code: "LOOKUP_FAILED", error: error instanceof Error ? error.message : "Lookup failed" },
      { status: 500, headers: corsHeaders() },
    );
  }
}
