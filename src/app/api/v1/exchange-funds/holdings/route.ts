import { NextRequest, NextResponse } from "next/server";

import { toNumber } from "@/lib/date-utils";
import { prisma } from "@/lib/db/prisma";
import { logger } from "@/lib/logger";
import { getApiHouseholdScope } from "@/lib/server/api-auth";
import { getExchangeFundSecurityNameMap } from "@/lib/exchange-fund/securities";
import { recalcExchangeFundPositions } from "@/lib/exchange-fund/recalcPosition";

export const runtime = "nodejs";

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Api-Key",
  } as const;
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: corsHeaders() });
}

async function assertExchangeFundAccount(accountId: string, householdId: string) {
  const account = await prisma.account.findFirst({
    where: { id: accountId, householdId, kind: "investment", investProductType: "exchange_fund" },
    select: { id: true, name: true, currency: true },
  });
  if (!account) throw new Error("场内基金账户不存在或不属于当前账簿");
  return account;
}

/** GET /api/v1/exchange-funds/holdings?accountId=... */
export async function GET(req: NextRequest) {
  try {
    const { householdId } = await getApiHouseholdScope(req);
    const accountId = req.nextUrl.searchParams.get("accountId")?.trim() || "";
    if (!accountId) return NextResponse.json({ ok: false, code: "ACCOUNT_REQUIRED", error: "accountId 不能为空" }, { status: 400, headers: corsHeaders() });
    await assertExchangeFundAccount(accountId, householdId);

    const rows = await prisma.exchangeFundHolding.findMany({ where: { accountId, householdId } });
    const nameMap = await getExchangeFundSecurityNameMap(rows.map((r) => r.securityId));

    let totalMarketValue = 0;
    let totalCost = 0;
    let floatingPnL = 0;
    const holdings = rows.map((r) => {
      const marketValue = toNumber(r.marketValue);
      const cost = toNumber(r.cost);
      totalMarketValue += marketValue;
      totalCost += cost;
      floatingPnL += marketValue - cost;
      return {
        id: r.securityId,
        securityId: r.securityId,
        market: r.market,
        fundCode: r.fundCode,
        fundName: nameMap.get(r.securityId) ?? r.fundName ?? null,
        variant: r.variant,
        quantity: toNumber(r.quantity),
        avgCost: toNumber(r.avgCost),
        cost,
        latestPrice: r.latestPrice == null ? null : toNumber(r.latestPrice),
        latestPriceDate: r.latestPriceDate,
        marketValue,
        historicalProfit: toNumber(r.historicalProfit),
        totalProfit: marketValue - cost + toNumber(r.historicalProfit),
      };
    });

    return NextResponse.json(
      { ok: true, data: { holdings, totalMarketValue, totalCost, floatingPnL } },
      { headers: corsHeaders() },
    );
  } catch (error) {
    return NextResponse.json(
      { ok: false, code: "FETCH_FAILED", error: error instanceof Error ? error.message : "Fetch failed" },
      { status: 500, headers: corsHeaders() },
    );
  }
}

/** POST /api/v1/exchange-funds/holdings?accountId=... — 手动重算持仓 */
export async function POST(req: NextRequest) {
  try {
    const { householdId } = await getApiHouseholdScope(req);
    const accountId = req.nextUrl.searchParams.get("accountId")?.trim() || "";
    if (!accountId) return NextResponse.json({ ok: false, code: "ACCOUNT_REQUIRED", error: "accountId 不能为空" }, { status: 400, headers: corsHeaders() });
    await assertExchangeFundAccount(accountId, householdId);
    await recalcExchangeFundPositions(accountId).catch(logger.catchLog("exchange-fund-recalc-failed", "exchange-funds/holdings"));
    return NextResponse.json({ ok: true, data: { recalculated: true } }, { headers: corsHeaders() });
  } catch (error) {
    return NextResponse.json(
      { ok: false, code: "RECALC_FAILED", error: error instanceof Error ? error.message : "Recalc failed" },
      { status: 500, headers: corsHeaders() },
    );
  }
}
