import { NextRequest, NextResponse } from "next/server";

import { prisma } from "@/lib/db/prisma";
import { logger } from "@/lib/logger";
import { getApiHouseholdScope } from "@/lib/server/api-auth";
import { refreshExchangeFundLatestPrice } from "@/lib/exchange-fund/priceCache";
import { recalcExchangeFundPositions } from "@/lib/exchange-fund/recalcPosition";

export const runtime = "nodejs";

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Api-Key",
  } as const;
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: corsHeaders() });
}

/**
 * POST /api/v1/exchange-funds/prices/refresh
 * 单只：{ market, fundCode, securityId?, exchange? }
 * 整账户：{ accountId } —— 逐只补当日收盘价，然后重算持仓市值。
 */
export async function POST(req: NextRequest) {
  try {
    const { householdId } = await getApiHouseholdScope(req);
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    const accountId = String(body?.accountId ?? "").trim();
    if (accountId) {
      const account = await prisma.account.findFirst({
        where: { id: accountId, householdId, kind: "investment", investProductType: "exchange_fund" },
        select: { id: true },
      });
      if (!account) return NextResponse.json({ ok: false, code: "ACCOUNT_NOT_FOUND", error: "场内基金账户不存在" }, { status: 404, headers: corsHeaders() });

      const holdings = await prisma.exchangeFundHolding.findMany({
        where: { householdId, accountId, quantity: { gt: 0 } },
        select: { securityId: true, market: true, fundCode: true, Security: { select: { exchange: true } } },
      });
      let refreshed = 0;
      for (const holding of holdings) {
        const price = await refreshExchangeFundLatestPrice({
          market: holding.market,
          fundCode: holding.fundCode,
          securityId: holding.securityId,
          exchange: holding.Security?.exchange ?? null,
        }).catch(logger.catchLog("exchange-fund-price-refresh-failed", "exchange-funds/prices"));
        if (price) refreshed += 1;
      }
      await recalcExchangeFundPositions(accountId).catch(logger.catchLog("exchange-fund-recalc-failed", "exchange-funds/prices"));
      return NextResponse.json({ ok: true, data: { refreshed, total: holdings.length } }, { headers: corsHeaders() });
    }

    const market = String(body?.market ?? "").trim();
    const fundCode = String(body?.fundCode ?? "").trim();
    if (!market || !fundCode) {
      return NextResponse.json({ ok: false, code: "PARAMS_REQUIRED", error: "market 与 fundCode 不能为空" }, { status: 400, headers: corsHeaders() });
    }
    const price = await refreshExchangeFundLatestPrice({
      market,
      fundCode,
      securityId: body?.securityId ? String(body.securityId) : null,
      exchange: body?.exchange ? String(body.exchange) : null,
    }).catch(logger.catchLog("exchange-fund-price-refresh-failed", "exchange-funds/prices"));
    return NextResponse.json({ ok: true, data: { price } }, { headers: corsHeaders() });
  } catch (error) {
    return NextResponse.json(
      { ok: false, code: "REFRESH_FAILED", error: error instanceof Error ? error.message : "Refresh failed" },
      { status: 500, headers: corsHeaders() },
    );
  }
}
