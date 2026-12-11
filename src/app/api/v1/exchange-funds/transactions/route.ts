import { NextRequest, NextResponse } from "next/server";
import { ExchangeFundAction, ExchangeFundVariant } from "@prisma/client";
import { ENTRY_ORIGIN_MANUAL, TRANSACTION_SOURCE_MANUAL } from "@/lib/transaction-semantics";
import { toNumber } from "@/lib/date-utils";
import { prisma } from "@/lib/db/prisma";
import { logger } from "@/lib/logger";
import { recalcAndSaveAccountBalance } from "@/lib/server/account-balance";
import { getApiHouseholdScope } from "@/lib/server/api-auth";
import { invalidateCreditCardCycleCacheForAccountIds } from "@/lib/server/credit-card-cycle-cache";
import { revalidateAfterExchangeFundChange } from "@/lib/server/revalidate";
import { ensureExchangeFundTransactionCashFlow } from "@/lib/exchange-fund/cashFlow";
import { recalcExchangeFundPositions } from "@/lib/exchange-fund/recalcPosition";
import {
  inferExchangeFundMarketFromCode,
  inferExchangeFundVariant,
  normalizeExchangeFundCode,
  normalizeExchangeFundMarket,
} from "@/lib/exchange-fund/market";
import {
  normalizeUsableExchangeFundName,
  resolveOrCreateExchangeFundSecurity,
} from "@/lib/exchange-fund/securities";

export const runtime = "nodejs";

const EXCHANGE_FUND_ACTIONS = new Set(Object.values(ExchangeFundAction));

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Api-Key",
  } as const;
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: corsHeaders() });
}

function parseDateOnly(value: unknown) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const date = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? new Date(`${raw}T00:00:00.000Z`) : new Date(raw);
  return Number.isNaN(date.getTime()) ? null : date;
}

function parseOptionalNonNegativeNumber(value: unknown) {
  if (value == null || value === "") return null;
  const num = Number(String(value).replace(/,/g, ""));
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function normalizeAction(value: unknown) {
  const action = String(value ?? ExchangeFundAction.buy).trim();
  return EXCHANGE_FUND_ACTIONS.has(action as ExchangeFundAction)
    ? (action as ExchangeFundAction)
    : ExchangeFundAction.buy;
}

function isBuySellAction(action: ExchangeFundAction) {
  return action === ExchangeFundAction.buy || action === ExchangeFundAction.sell;
}

function normalizeVariant(value: unknown): ExchangeFundVariant | null {
  const raw = String(value ?? "").trim();
  return (Object.values(ExchangeFundVariant) as string[]).includes(raw) ? (raw as ExchangeFundVariant) : null;
}

async function assertExchangeFundAccount(accountId: string, householdId: string) {
  const account = await prisma.account.findFirst({
    where: { id: accountId, householdId, kind: "investment", investProductType: "exchange_fund" },
    select: { id: true, householdId: true, name: true, currency: true },
  });
  if (!account) throw new Error("场内基金账户不存在或不属于当前账簿");
  return account;
}

async function findCashAccount(accountId: string | null, householdId: string) {
  if (!accountId) return null;
  const account = await prisma.account.findFirst({
    where: { id: accountId, householdId, isPlaceholder: { not: true } },
    select: { id: true, name: true, kind: true, currency: true },
  });
  if (!account) throw new Error("资金账户不存在或不属于当前账簿");
  const isCashLike = account.kind === "bank_debit" || account.kind === "cash" || account.kind === "ewallet";
  if (!isCashLike) throw new Error("资金账户必须是现金、借记卡或钱包账户");
  return account;
}

function rowToCashFlow(row: {
  id: string;
  householdId: string;
  fundAccountId: string;
  cashAccountId: string | null;
  action: ExchangeFundAction;
  source: string | null;
  entryOrigin: string | null;
  tradeDate: Date;
  settleDate: Date | null;
  grossAmount: unknown;
  netAmount: unknown;
  quantity: unknown;
  price: unknown;
  fee: unknown;
  commission: unknown;
  stampTax: unknown;
  transferFee: unknown;
  otherFee: unknown;
  realizedProfit: unknown;
  fundCode: string;
  fundName: string | null;
  note: string | null;
  cashEntryId: string | null;
}) {
  return row;
}

/** GET /api/v1/exchange-funds/transactions — 列交易（编辑/展示用） */
export async function GET(req: NextRequest) {
  try {
    const { householdId } = await getApiHouseholdScope(req);
    const accountId = req.nextUrl.searchParams.get("accountId")?.trim() || "";
    const securityId = req.nextUrl.searchParams.get("securityId")?.trim() || "";
    const limitRaw = Number(req.nextUrl.searchParams.get("limit") ?? 200);
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(500, Math.floor(limitRaw))) : 200;
    if (accountId) await assertExchangeFundAccount(accountId, householdId);

    const rows = await prisma.exchangeFundTransaction.findMany({
      where: {
        householdId,
        deletedAt: null,
        ...(accountId ? { fundAccountId: accountId } : {}),
        ...(securityId ? { securityId } : {}),
      },
      orderBy: [{ tradeDate: "desc" }, { createdAt: "desc" }],
      take: limit,
    });
    return NextResponse.json({ ok: true, data: { transactions: rows } }, { headers: corsHeaders() });
  } catch (error) {
    return NextResponse.json(
      { ok: false, code: "FETCH_FAILED", error: error instanceof Error ? error.message : "Fetch failed" },
      { status: 500, headers: corsHeaders() },
    );
  }
}

/** POST /api/v1/exchange-funds/transactions — 新建场内基金交易 */
export async function POST(req: NextRequest) {
  try {
    const { householdId } = await getApiHouseholdScope(req);
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return NextResponse.json({ ok: false, code: "INVALID_BODY", error: "Invalid request body" }, { status: 400, headers: corsHeaders() });

    const fundAccountId = String(body.fundAccountId ?? body.accountId ?? "").trim();
    if (!fundAccountId) return NextResponse.json({ ok: false, code: "ACCOUNT_REQUIRED", error: "场内基金账户不能为空" }, { status: 400, headers: corsHeaders() });
    const fundAccount = await assertExchangeFundAccount(fundAccountId, householdId);

    const action = normalizeAction(body.action);
    const cashAccountIdRaw = String(body.cashAccountId ?? "").trim();
    const cashAccount = await findCashAccount(cashAccountIdRaw || null, householdId);
    const tradeDate = parseDateOnly(body.tradeDate);
    const settleDate = parseDateOnly(body.settleDate);
    if (!tradeDate) return NextResponse.json({ ok: false, code: "INVALID_TRADE_DATE", error: "成交日期无效" }, { status: 400, headers: corsHeaders() });

    const quantityInput = parseOptionalNonNegativeNumber(body.quantity);
    const priceInput = parseOptionalNonNegativeNumber(body.price);
    const buySell = isBuySellAction(action);
    const grossFromQuantity = quantityInput != null && priceInput != null ? quantityInput * priceInput : 0;
    const grossAmountInput = parseOptionalNonNegativeNumber(body.grossAmount ?? body.amount);
    const grossAmount = buySell ? grossFromQuantity : (grossAmountInput ?? grossFromQuantity);
    const netAmount = parseOptionalNonNegativeNumber(body.netAmount);

    if (buySell && (!quantityInput || !priceInput || grossAmount <= 0)) {
      return NextResponse.json({ ok: false, code: "QUANTITY_AND_PRICE_REQUIRED", error: "买入/卖出必须填写数量与价格" }, { status: 400, headers: corsHeaders() });
    }
    if (action === ExchangeFundAction.dividend && grossAmount <= 0) {
      return NextResponse.json({ ok: false, code: "AMOUNT_REQUIRED", error: "分红必须填写金额" }, { status: 400, headers: corsHeaders() });
    }
    if ((buySell || action === ExchangeFundAction.dividend) && !cashAccount) {
      return NextResponse.json({ ok: false, code: "CASH_ACCOUNT_REQUIRED", error: "请选择资金账户" }, { status: 400, headers: corsHeaders() });
    }

    const requestedMarket = body.market ? normalizeExchangeFundMarket(body.market) : inferExchangeFundMarketFromCode(body.fundCode);
    const security = body.securityId
      ? await prisma.exchangeFundSecurity.findFirst({ where: { id: String(body.securityId).trim(), householdId, isActive: true } })
      : await resolveOrCreateExchangeFundSecurity(prisma, {
          householdId,
          market: requestedMarket,
          fundCode: normalizeExchangeFundCode(body.fundCode),
          fundName: normalizeUsableExchangeFundName(body.fundName, normalizeExchangeFundCode(body.fundCode)) ?? undefined,
          variant: normalizeVariant(body.variant) ?? inferExchangeFundVariant(requestedMarket, normalizeExchangeFundCode(body.fundCode)),
          currency: String(body.currency ?? "").trim() || undefined,
          exchange: String(body.exchange ?? "").trim() || null,
        });
    if (!security) return NextResponse.json({ ok: false, code: "SECURITY_NOT_FOUND", error: "场内基金证券未找到" }, { status: 400, headers: corsHeaders() });

    const row = await prisma.$transaction(async (tx) => {
      const created = await tx.exchangeFundTransaction.create({
        data: {
          householdId,
          fundAccountId,
          cashAccountId: cashAccount?.id ?? null,
          securityId: security.id,
          market: security.market,
          fundCode: security.fundCode,
          fundName: security.fundName,
          variant: security.variant,
          action,
          source: String(body.source ?? TRANSACTION_SOURCE_MANUAL),
          entryOrigin: String(body.entryOrigin ?? ENTRY_ORIGIN_MANUAL),
          tradeDate,
          settleDate,
          grossAmount,
          netAmount,
          quantity: quantityInput,
          price: priceInput,
          fee: parseOptionalNonNegativeNumber(body.fee),
          commission: parseOptionalNonNegativeNumber(body.commission),
          stampTax: parseOptionalNonNegativeNumber(body.stampTax),
          transferFee: parseOptionalNonNegativeNumber(body.transferFee),
          otherFee: parseOptionalNonNegativeNumber(body.otherFee),
          note: String(body.note ?? "").trim() || null,
        },
      });
      await ensureExchangeFundTransactionCashFlow(tx, {
        householdId,
        row: rowToCashFlow(created),
        fundAccount: { id: fundAccount.id, name: fundAccount.name, currency: fundAccount.currency },
        cashAccount: cashAccount ? { id: cashAccount.id, name: cashAccount.name, currency: cashAccount.currency } : null,
      });
      return created;
    });

    await recalcExchangeFundPositions(fundAccountId, [security.id]).catch(logger.catchLog("exchange-fund-recalc-failed", "exchange-funds/transactions"));
    for (const accountId of Array.from(new Set([fundAccountId, cashAccount?.id].filter((id): id is string => Boolean(id))))) {
      await recalcAndSaveAccountBalance(accountId).catch(logger.catchLog("account-balance-recalc-failed", "exchange-funds/transactions"));
    }
    await invalidateCreditCardCycleCacheForAccountIds(Array.from(new Set([fundAccountId, cashAccount?.id].filter((id): id is string => Boolean(id))))).catch(
      logger.catchLog("credit-card-cycle-cache-invalidation-failed", "exchange-funds/transactions"),
    );
    revalidateAfterExchangeFundChange();

    const full = await prisma.exchangeFundTransaction.findUnique({ where: { id: row.id } });
    return NextResponse.json({ ok: true, data: { transaction: full } }, { headers: corsHeaders() });
  } catch (error) {
    return NextResponse.json(
      { ok: false, code: "CREATE_FAILED", error: error instanceof Error ? error.message : "Create failed" },
      { status: 500, headers: corsHeaders() },
    );
  }
}

/** DELETE /api/v1/exchange-funds/transactions?id=... */
export async function DELETE(req: NextRequest) {
  try {
    const { householdId } = await getApiHouseholdScope(req);
    const ids = Array.from(new Set((req.nextUrl.searchParams.get("id") ?? "").split(",").map((s) => s.trim()).filter(Boolean)));
    if (ids.length === 0) return NextResponse.json({ ok: false, code: "ID_REQUIRED", error: "缺少要删除的交易 id" }, { status: 400, headers: corsHeaders() });

    const rows = await prisma.exchangeFundTransaction.findMany({
      where: { id: { in: ids }, householdId, deletedAt: null },
      select: { id: true, fundAccountId: true, cashAccountId: true, cashEntryId: true, securityId: true },
    });
    if (rows.length === 0) return NextResponse.json({ ok: true, data: { deletedIds: [] } }, { headers: corsHeaders() });

    const deletedAt = new Date();
    const deletedIds = rows.map((r) => r.id);
    const cashEntryIds = Array.from(new Set(rows.map((r) => r.cashEntryId).filter((id): id is string => Boolean(id))));
    const accountIds = Array.from(new Set(rows.flatMap((r) => [r.fundAccountId, r.cashAccountId]).filter((id): id is string => Boolean(id))));
    const securityIdsByAccount = new Map<string, Set<string>>();
    for (const r of rows) {
      const set = securityIdsByAccount.get(r.fundAccountId) ?? new Set<string>();
      if (r.securityId) set.add(r.securityId);
      securityIdsByAccount.set(r.fundAccountId, set);
    }

    await prisma.$transaction(async (tx) => {
      await tx.exchangeFundTransaction.updateMany({ where: { id: { in: deletedIds }, householdId }, data: { deletedAt } });
      if (cashEntryIds.length > 0) {
        await tx.txRecord.updateMany({ where: { id: { in: cashEntryIds }, householdId }, data: { deletedAt } });
      }
      await tx.entryBusinessLink.updateMany({
        where: {
          householdId,
          deletedAt: null,
          OR: [{ exchangeFundTransactionId: { in: deletedIds } }, ...(cashEntryIds.length > 0 ? [{ cashEntryId: { in: cashEntryIds } }] : [])],
        },
        data: { deletedAt },
      });
    });

    for (const [accountId, securityIds] of securityIdsByAccount) {
      await recalcExchangeFundPositions(accountId, Array.from(securityIds)).catch(logger.catchLog("exchange-fund-recalc-failed", "exchange-funds/transactions"));
    }
    for (const accountId of accountIds) {
      await recalcAndSaveAccountBalance(accountId).catch(logger.catchLog("account-balance-recalc-failed", "exchange-funds/transactions"));
    }
    await invalidateCreditCardCycleCacheForAccountIds(accountIds).catch(logger.catchLog("credit-card-cycle-cache-invalidation-failed", "exchange-funds/transactions"));
    revalidateAfterExchangeFundChange();

    return NextResponse.json({ ok: true, data: { deletedIds, cashEntryIds } }, { headers: corsHeaders() });
  } catch (error) {
    return NextResponse.json(
      { ok: false, code: "DELETE_FAILED", error: error instanceof Error ? error.message : "Delete failed" },
      { status: 500, headers: corsHeaders() },
    );
  }
}

/**
 * PATCH /api/v1/exchange-funds/transactions — 修改一笔场内基金交易。
 *
 * 编辑必须原地改（保留业务关联 id）：先更新交易行，再用
 * `ensureExchangeFundTransactionCashFlow` 就地改写现金分录；切成份额拆分/合并这类
 * 不带现金的动作时，把原来的现金分录软删并解绑，避免账上留一条孤立的资金流水。
 */
export async function PATCH(req: NextRequest) {
  try {
    const { householdId } = await getApiHouseholdScope(req);
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    const id = String(body?.id ?? "").trim();
    if (!body || !id) {
      return NextResponse.json({ ok: false, code: "INVALID_BODY", error: "缺少要修改的交易 id" }, { status: 400, headers: corsHeaders() });
    }

    const existing = await prisma.exchangeFundTransaction.findFirst({
      where: { id, householdId, deletedAt: null },
    });
    if (!existing) {
      return NextResponse.json({ ok: false, code: "NOT_FOUND", error: "交易不存在" }, { status: 404, headers: corsHeaders() });
    }

    const fundAccountId = String(body.fundAccountId ?? body.accountId ?? existing.fundAccountId).trim() || existing.fundAccountId;
    const fundAccount = await assertExchangeFundAccount(fundAccountId, householdId);

    const action = body.action == null ? existing.action : normalizeAction(body.action);
    const buySell = isBuySellAction(action);
    const tradeDate = parseDateOnly(body.tradeDate ?? existing.tradeDate);
    const settleDate = body.settleDate === undefined
      ? existing.settleDate
      : parseDateOnly(body.settleDate);
    if (!tradeDate) return NextResponse.json({ ok: false, code: "INVALID_TRADE_DATE", error: "成交日期无效" }, { status: 400, headers: corsHeaders() });

    const quantityInput = body.quantity === undefined
      ? (existing.quantity == null ? null : Number(existing.quantity))
      : parseOptionalNonNegativeNumber(body.quantity);
    const priceInput = body.price === undefined
      ? (existing.price == null ? null : Number(existing.price))
      : parseOptionalNonNegativeNumber(body.price);
    const grossFromQuantity = quantityInput != null && priceInput != null ? quantityInput * priceInput : 0;
    const grossAmountInput = body.grossAmount === undefined && body.amount === undefined
      ? null
      : parseOptionalNonNegativeNumber(body.grossAmount ?? body.amount);
    const grossAmount = buySell
      ? grossFromQuantity
      : (grossAmountInput ?? (existing.grossAmount == null ? grossFromQuantity : Number(existing.grossAmount)));
    const netAmount = body.netAmount === undefined
      ? (existing.netAmount == null ? null : Number(existing.netAmount))
      : parseOptionalNonNegativeNumber(body.netAmount);

    if (buySell && (!quantityInput || !priceInput || grossAmount <= 0)) {
      return NextResponse.json({ ok: false, code: "QUANTITY_AND_PRICE_REQUIRED", error: "买入/卖出必须填写数量与价格" }, { status: 400, headers: corsHeaders() });
    }
    if (action === ExchangeFundAction.dividend && grossAmount <= 0) {
      return NextResponse.json({ ok: false, code: "AMOUNT_REQUIRED", error: "分红必须填写金额" }, { status: 400, headers: corsHeaders() });
    }

    const cashAccountIdRaw = body.cashAccountId === undefined
      ? (existing.cashAccountId ?? "")
      : String(body.cashAccountId ?? "").trim();
    const cashAccount = await findCashAccount(cashAccountIdRaw || null, householdId);
    if ((buySell || action === ExchangeFundAction.dividend) && !cashAccount) {
      return NextResponse.json({ ok: false, code: "CASH_ACCOUNT_REQUIRED", error: "请选择资金账户" }, { status: 400, headers: corsHeaders() });
    }

    let securityId = existing.securityId;
    let market = existing.market;
    let fundCode = existing.fundCode;
    let fundName = existing.fundName;
    let variant = existing.variant;
    if (body.fundCode !== undefined || body.securityId !== undefined) {
      const requestedMarket = body.market ? normalizeExchangeFundMarket(body.market) : inferExchangeFundMarketFromCode(body.fundCode ?? existing.fundCode);
      const security = body.securityId
        ? await prisma.exchangeFundSecurity.findFirst({ where: { id: String(body.securityId).trim(), householdId, isActive: true } })
        : await resolveOrCreateExchangeFundSecurity(prisma, {
            householdId,
            market: requestedMarket,
            fundCode: normalizeExchangeFundCode(body.fundCode ?? existing.fundCode),
            fundName: normalizeUsableExchangeFundName(body.fundName, normalizeExchangeFundCode(body.fundCode ?? existing.fundCode)) ?? undefined,
            variant: normalizeVariant(body.variant) ?? inferExchangeFundVariant(requestedMarket, normalizeExchangeFundCode(body.fundCode ?? existing.fundCode)),
            currency: String(body.currency ?? "").trim() || undefined,
            exchange: String(body.exchange ?? "").trim() || null,
          });
      if (!security) return NextResponse.json({ ok: false, code: "SECURITY_NOT_FOUND", error: "场内基金证券未找到" }, { status: 400, headers: corsHeaders() });
      securityId = security.id;
      market = security.market;
      fundCode = security.fundCode;
      fundName = security.fundName;
      variant = security.variant;
    }

    const feeField = (key: "fee" | "commission" | "stampTax" | "transferFee" | "otherFee") =>
      body[key] === undefined
        ? (existing[key] == null ? null : Number(existing[key]))
        : parseOptionalNonNegativeNumber(body[key]);
    // 编辑窗只有一个「费用」输入，回填的是各项费用合计。只提交 fee 时按合计口径处理：
    // 把旧的佣金/印花税/过户费等拆项清零，否则合计会与拆项叠加、费用越改越大。
    const collapseFeeBreakdown =
      body.fee !== undefined
      && body.commission === undefined
      && body.stampTax === undefined
      && body.transferFee === undefined
      && body.otherFee === undefined;

    const row = await prisma.$transaction(async (tx) => {
      const updated = await tx.exchangeFundTransaction.update({
        where: { id: existing.id },
        data: {
          fundAccountId,
          cashAccountId: cashAccount?.id ?? null,
          securityId,
          market,
          fundCode,
          fundName,
          variant,
          action,
          tradeDate,
          settleDate,
          grossAmount,
          netAmount,
          quantity: quantityInput,
          price: priceInput,
          fee: feeField("fee"),
          commission: collapseFeeBreakdown ? null : feeField("commission"),
          stampTax: collapseFeeBreakdown ? null : feeField("stampTax"),
          transferFee: collapseFeeBreakdown ? null : feeField("transferFee"),
          otherFee: collapseFeeBreakdown ? null : feeField("otherFee"),
          note: body.note === undefined ? existing.note : (String(body.note ?? "").trim() || null),
        },
      });

      const needsCashFlow = action === ExchangeFundAction.buy || action === ExchangeFundAction.sell || action === ExchangeFundAction.dividend;
      if (needsCashFlow) {
        await ensureExchangeFundTransactionCashFlow(tx, {
          householdId,
          row: rowToCashFlow(updated),
          fundAccount: { id: fundAccount.id, name: fundAccount.name, currency: fundAccount.currency },
          cashAccount: cashAccount ? { id: cashAccount.id, name: cashAccount.name, currency: cashAccount.currency } : null,
        });
      } else if (existing.cashEntryId) {
        // 份额拆分/合并不产生资金流：原来的现金分录作废，别留在明细里。
        await tx.txRecord.updateMany({
          where: { id: existing.cashEntryId, householdId },
          data: { deletedAt: new Date() },
        });
        await tx.entryBusinessLink.updateMany({
          where: { householdId, deletedAt: null, cashEntryId: existing.cashEntryId },
          data: { deletedAt: new Date() },
        });
        await tx.exchangeFundTransaction.update({ where: { id: existing.id }, data: { cashEntryId: null } });
      }
      return updated;
    });

    const securityIds = Array.from(new Set([existing.securityId, securityId].filter((value): value is string => Boolean(value))));
    await recalcExchangeFundPositions(fundAccountId, securityIds).catch(logger.catchLog("exchange-fund-recalc-failed", "exchange-funds/transactions"));
    if (existing.fundAccountId !== fundAccountId) {
      await recalcExchangeFundPositions(existing.fundAccountId, securityIds).catch(logger.catchLog("exchange-fund-recalc-failed", "exchange-funds/transactions"));
    }
    const touchedAccountIds = Array.from(
      new Set([fundAccountId, existing.fundAccountId, cashAccount?.id, existing.cashAccountId].filter((value): value is string => Boolean(value))),
    );
    for (const accountId of touchedAccountIds) {
      await recalcAndSaveAccountBalance(accountId).catch(logger.catchLog("account-balance-recalc-failed", "exchange-funds/transactions"));
    }
    await invalidateCreditCardCycleCacheForAccountIds(touchedAccountIds).catch(
      logger.catchLog("credit-card-cycle-cache-invalidation-failed", "exchange-funds/transactions"),
    );
    revalidateAfterExchangeFundChange();

    const full = await prisma.exchangeFundTransaction.findUnique({ where: { id: row.id } });
    return NextResponse.json({ ok: true, data: { transaction: full } }, { headers: corsHeaders() });
  } catch (error) {
    return NextResponse.json(
      { ok: false, code: "UPDATE_FAILED", error: error instanceof Error ? error.message : "Update failed" },
      { status: 500, headers: corsHeaders() },
    );
  }
}
