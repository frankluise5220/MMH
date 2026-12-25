import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";

import { toNumber } from "@/lib/date-utils";
import { prisma } from "@/lib/db/prisma";
import { getApiHouseholdScope } from "@/lib/server/api-auth";
import { revalidateAfterStockTransactionChange } from "@/lib/server/revalidate";
import { invalidateCreditCardCycleCacheForAccountIds } from "@/lib/server/credit-card-cycle-cache";
import { recalcAndSaveAccountBalance } from "@/lib/server/account-balance";
import { ensureStockTransactionCashFlow } from "@/lib/stock/cashFlow";
import { stockQuantityDecimals } from "@/lib/stock/market";
import { recalcStockPositions } from "@/lib/stock/recalcPosition";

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

function parseOptionalNonNegativeNumber(value: unknown) {
  if (value == null || value === "") return null;
  const num = Number(String(value).replace(/,/g, ""));
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function decimalString(value: number | null) {
  return value == null ? null : String(value);
}

function optionalNumber(value: unknown) {
  if (value == null) return null;
  return toNumber(value);
}

function isBuySellAction(action: string) {
  return action === "buy" || action === "sell";
}

/**
 * POST /api/v1/stocks/transactions/batch-update
 * Batch-updates stock transactions in one pass, then recalculates affected
 * stock holdings and balances once.
 *
 * Body:
 * - updates: Array<{ id, note?, quantity?, price?, netAmount?, fee? }>
 *   note: full replacement of the transaction note (empty string clears it)
 *   quantity / price: buy/sell rows rebuild grossAmount = quantity * price
 *   netAmount: full replacement of the net cash amount (empty string clears it)
 *   fee: total fee; replaces the fee total and zeroes the per-type components
 *
 * Linked cash flow is rebuilt for every updated row (same helper as the single
 * PATCH endpoint), and holdings/balances are recalculated once per account.
 */
export async function POST(req: NextRequest) {
  try {
    const { householdId } = await getApiHouseholdScope(req);
    const body = await req.json().catch(() => null) as { updates?: Array<Record<string, unknown>> } | null;
    const updates = Array.isArray(body?.updates) ? body.updates : [];
    if (updates.length === 0) {
      return NextResponse.json({ ok: false, code: "MISSING_UPDATES", error: "缺少要修改的记录" }, { status: 400, headers: corsHeaders() });
    }
    if (updates.length > 500) {
      return NextResponse.json({ ok: false, code: "TOO_MANY_UPDATES", error: "单次最多修改 500 条" }, { status: 400, headers: corsHeaders() });
    }

    const ids = Array.from(new Set(updates.map((item) => String(item.id ?? "").trim()).filter(Boolean)));
    if (ids.length === 0) {
      return NextResponse.json({ ok: false, code: "MISSING_TRANSACTION_IDS", error: "缺少交易 id" }, { status: 400, headers: corsHeaders() });
    }

    const existing = await prisma.stockTransaction.findMany({
      where: { householdId, deletedAt: null, id: { in: ids } },
      include: {
        StockAccount: { select: { id: true, name: true, currency: true } },
        CashAccount: { select: { id: true, name: true, currency: true } },
        StockSecurity: { select: { id: true, market: true, stockCode: true, stockName: true } },
      },
    });
    if (existing.length === 0) {
      return NextResponse.json({ ok: false, code: "RECORD_NOT_FOUND", error: "股票交易不存在" }, { status: 404, headers: corsHeaders() });
    }
    const existingById = new Map(existing.map((row) => [row.id, row]));

    type BatchPlan = {
      id: string;
      stockAccountId: string;
      securityId: string | null;
      cashAccountId: string | null;
      stockAccount: { id: string; name: string; currency: string | null };
      cashAccount: { id: string; name: string; currency: string | null } | null;
      data: Prisma.StockTransactionUpdateInput;
      cashRow: {
        id: string;
        householdId: string;
        stockAccountId: string;
        cashAccountId: string | null;
        action: (typeof existing)[number]["action"];
        source: string | null;
        entryOrigin: string | null;
        tradeDate: Date;
        settleDate: Date | null;
        grossAmount: number;
        netAmount: number | null;
        quantity: number | null;
        price: number | null;
        fee: number | null;
        commission: number | null;
        stampTax: number | null;
        transferFee: number | null;
        exchangeFee: number | null;
        regulatoryFee: number | null;
        otherFee: number | null;
        realizedProfit: unknown;
        stockCode: string;
        stockName: string | null;
        note: string | null;
        cashEntryId: string | null;
      };
    };

    const plans: BatchPlan[] = [];
    for (const item of updates) {
      const id = String(item.id ?? "").trim();
      const row = existingById.get(id);
      if (!row) continue;

      const touchesNote = item.note !== undefined;
      const touchesQuantity = item.quantity !== undefined;
      const touchesPrice = item.price !== undefined;
      const touchesNetAmount = item.netAmount !== undefined;
      const touchesFee = item.fee !== undefined;
      if (!touchesNote && !touchesQuantity && !touchesPrice && !touchesNetAmount && !touchesFee) continue;

      const buySell = isBuySellAction(row.action);
      const quantity = touchesQuantity
        ? parseOptionalNonNegativeNumber(item.quantity)
        : optionalNumber(row.quantity);
      const price = touchesPrice
        ? parseOptionalNonNegativeNumber(item.price)
        : optionalNumber(row.price);
      const grossAmount = buySell
        ? (quantity != null && price != null ? quantity * price : 0)
        : toNumber(row.grossAmount);
      const netAmount = touchesNetAmount
        ? parseOptionalNonNegativeNumber(item.netAmount)
        : optionalNumber(row.netAmount);

      if (buySell && (!quantity || !price || grossAmount <= 0)) {
        return NextResponse.json({ ok: false, code: "QUANTITY_AND_PRICE_REQUIRED", error: "买入/卖出的股票交易必须填写数量和价格" }, { status: 400, headers: corsHeaders() });
      }
      if (touchesQuantity) {
        const market = row.StockSecurity?.market ?? row.market;
        if (stockQuantityDecimals(market) === 0 && quantity != null && !Number.isInteger(quantity)) {
          return NextResponse.json({ ok: false, code: "QUANTITY_MUST_BE_INTEGER", error: "A 股数量必须为整数" }, { status: 400, headers: corsHeaders() });
        }
      }

      const existingFees = {
        fee: optionalNumber(row.fee),
        commission: optionalNumber(row.commission),
        stampTax: optionalNumber(row.stampTax),
        transferFee: optionalNumber(row.transferFee),
        exchangeFee: optionalNumber(row.exchangeFee),
        regulatoryFee: optionalNumber(row.regulatoryFee),
        otherFee: optionalNumber(row.otherFee),
      };
      const fees = touchesFee
        ? {
            fee: parseOptionalNonNegativeNumber(item.fee) ?? 0,
            commission: 0,
            stampTax: 0,
            transferFee: 0,
            exchangeFee: 0,
            regulatoryFee: 0,
            otherFee: 0,
          }
        : existingFees;

      const note = touchesNote ? (String(item.note ?? "").trim() || null) : row.note;

      const data: Prisma.StockTransactionUpdateInput = {};
      if (touchesNote) data.note = note;
      if (touchesQuantity) data.quantity = decimalString(quantity);
      if (touchesPrice) data.price = decimalString(price);
      if (buySell && (touchesQuantity || touchesPrice)) data.grossAmount = String(grossAmount);
      if (touchesNetAmount) data.netAmount = decimalString(netAmount);
      if (touchesFee) {
        data.fee = decimalString(fees.fee);
        data.commission = decimalString(fees.commission);
        data.stampTax = decimalString(fees.stampTax);
        data.transferFee = decimalString(fees.transferFee);
        data.exchangeFee = decimalString(fees.exchangeFee);
        data.regulatoryFee = decimalString(fees.regulatoryFee);
        data.otherFee = decimalString(fees.otherFee);
      }

      plans.push({
        id,
        stockAccountId: row.stockAccountId,
        securityId: row.securityId,
        cashAccountId: row.cashAccountId,
        stockAccount: row.StockAccount,
        cashAccount: row.CashAccount,
        data,
        cashRow: {
          id: row.id,
          householdId,
          stockAccountId: row.stockAccountId,
          cashAccountId: row.cashAccountId,
          action: row.action,
          source: row.source,
          entryOrigin: row.entryOrigin,
          tradeDate: row.tradeDate,
          settleDate: row.settleDate,
          grossAmount,
          netAmount,
          quantity,
          price,
          fee: fees.fee,
          commission: fees.commission,
          stampTax: fees.stampTax,
          transferFee: fees.transferFee,
          exchangeFee: fees.exchangeFee,
          regulatoryFee: fees.regulatoryFee,
          otherFee: fees.otherFee,
          realizedProfit: row.realizedProfit,
          stockCode: row.stockCode,
          stockName: row.stockName,
          note,
          cashEntryId: row.cashEntryId,
        },
      });
    }

    const changed: Array<{ id: string; stockAccountId: string; securityId: string | null; cashAccountId: string | null }> = [];
    await prisma.$transaction(async (tx) => {
      for (const plan of plans) {
        const updated = await tx.stockTransaction.update({ where: { id: plan.id }, data: plan.data });
        const cashRow = {
          ...plan.cashRow,
          cashAccountId: updated.cashAccountId,
          cashEntryId: updated.cashEntryId,
        };
        await ensureStockTransactionCashFlow(tx, {
          householdId,
          row: cashRow,
          stockAccount: plan.stockAccount,
          cashAccount: plan.cashAccount,
          metadata: { createdBy: "stocks-transactions-api", updatedBy: "stocks-transactions-batch-update" },
        });
        changed.push({
          id: plan.id,
          stockAccountId: plan.stockAccountId,
          securityId: plan.securityId,
          cashAccountId: plan.cashAccountId,
        });
      }
    });

    if (changed.length === 0) {
      return NextResponse.json({ ok: true, data: { updatedCount: 0, accountIds: [] } }, { headers: corsHeaders() });
    }

    const accountIds = new Set<string>();
    const securityIdsByAccount = new Map<string, Set<string>>();
    for (const row of changed) {
      accountIds.add(row.stockAccountId);
      if (row.cashAccountId) accountIds.add(row.cashAccountId);
      if (row.securityId) {
        const set = securityIdsByAccount.get(row.stockAccountId) ?? new Set<string>();
        set.add(row.securityId);
        securityIdsByAccount.set(row.stockAccountId, set);
      }
    }
    for (const [stockAccountId, securityIds] of securityIdsByAccount) {
      await recalcStockPositions(stockAccountId, Array.from(securityIds));
    }
    for (const accountId of accountIds) {
      await recalcAndSaveAccountBalance(accountId).catch(() => undefined);
    }
    await invalidateCreditCardCycleCacheForAccountIds(accountIds).catch(() => undefined);
    revalidateAfterStockTransactionChange();

    return NextResponse.json({
      ok: true,
      data: {
        updatedCount: changed.length,
        accountIds: Array.from(accountIds),
      },
    }, { headers: corsHeaders() });
  } catch (error) {
    return NextResponse.json(
      { ok: false, code: "BATCH_UPDATE_FAILED", error: error instanceof Error ? error.message : "批量修改失败" },
      { status: 500, headers: corsHeaders() },
    );
  }
}
