import { FundProductType, FundSubtype, Prisma } from "@prisma/client";
import { NextResponse } from "next/server";

import { prisma } from "@/lib/db/prisma";
import { MONEY_FUND_NAV } from "@/lib/fund/moneyFund";
import { recalcFundPositions } from "@/lib/fund/recalcPosition";
import { logger } from "@/lib/logger";
import { recalcAndSaveAccountBalance } from "@/lib/server/account-balance";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { revalidateAfterInvestChange } from "@/lib/server/revalidate";
import { ENTRY_ORIGIN_MANUAL, TRANSACTION_SOURCE_MONEY_INCOME } from "@/lib/transaction-semantics";

/**
 * POST /api/v1/fund/money-income/manual
 *
 * 独立货基账户的「手工分红 / 收益结转」：直接补记一笔收益并调整份额（面值恒为 1，
 * 收益金额 = 份额增量，填负数即负收益、减少份额），不产生任何现金流水、不扣现金账户。
 *
 * 与逐日万份收益结转同形（source=money_fund_income、fundSubtype=buy、grossAmount=0、
 * nav=1、realizedProfit=金额），因此持仓成本按 1 元/份同步抬高、浮盈恒为 0，
 * 统计归入「货币基金收益」而不是新增投入。区别只在 entryOrigin=manual：
 * 自动结转 / 「重算收益结转」不会删掉这笔手工补记，也不会把它重复算进去。
 *
 * 适用场景：历史太久、不想逐年重算万份收益，或有一笔一次性收益要直接补记。
 * 手工补记之后再点「重算收益结转」会把这段历史按逐日收益再算一遍，界面须提示避免重复。
 */
export async function POST(request: Request) {
  try {
    const { householdId } = await getHouseholdScope();
    const body = (await request.json().catch(() => null)) as {
      accountId?: unknown;
      fundCode?: unknown;
      date?: unknown;
      amount?: unknown;
      note?: unknown;
    } | null;

    const accountId = typeof body?.accountId === "string" ? body.accountId.trim() : "";
    const fundCode = typeof body?.fundCode === "string" ? body.fundCode.trim() : "";
    const date = typeof body?.date === "string" ? body.date.trim() : "";
    const note = typeof body?.note === "string" ? body.note.trim().slice(0, 200) : "";
    const rawAmount = Number(body?.amount);
    const amount = Number.isFinite(rawAmount) ? Math.round(rawAmount * 100) / 100 : 0;

    if (!accountId || !fundCode || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return NextResponse.json(
        { ok: false, code: "MONEY_MANUAL_INCOME_INVALID", error: "请选择账户、基金与日期" },
        { status: 400 },
      );
    }
    // 份额增量可正可负：负收益（万份收益为负）按合同就是减少份额。
    if (amount === 0) {
      return NextResponse.json(
        { ok: false, code: "MONEY_MANUAL_INCOME_AMOUNT_INVALID", error: "收益金额不能为 0" },
        { status: 400 },
      );
    }

    const account = await prisma.account.findFirst({
      where: { id: accountId, householdId, kind: "investment", investProductType: FundProductType.money },
      select: { id: true },
    });
    if (!account) {
      return NextResponse.json(
        { ok: false, code: "MONEY_MANUAL_INCOME_ACCOUNT_INVALID", error: "不是本账簿的货币基金账户" },
        { status: 400 },
      );
    }

    const holding = await prisma.fundHolding.findUnique({
      where: { accountId_fundCode: { accountId, fundCode } },
      select: { fundCode: true, fundName: true },
    });
    if (!holding) {
      return NextResponse.json(
        { ok: false, code: "MONEY_MANUAL_INCOME_HOLDING_MISSING", error: "该账户下没有这只货基持仓" },
        { status: 404 },
      );
    }

    const applyDate = new Date(`${date}T00:00:00.000Z`);
    const entry = await prisma.$transaction(async (tx) => {
      const created = await tx.fundTransaction.create({
        data: {
          householdId,
          fundAccountId: accountId,
          cashAccountId: null,
          fundCode,
          fundName: holding.fundName,
          fundProductType: FundProductType.money,
          fundSubtype: FundSubtype.buy,
          source: TRANSACTION_SOURCE_MONEY_INCOME,
          entryOrigin: ENTRY_ORIGIN_MANUAL,
          applyDate,
          confirmDate: applyDate,
          arrivalDate: null,
          grossAmount: new Prisma.Decimal(0),
          refundAmount: new Prisma.Decimal(0),
          arrivalAmount: null,
          fee: null,
          nav: new Prisma.Decimal(MONEY_FUND_NAV),
          units: new Prisma.Decimal(amount),
          realizedProfit: new Prisma.Decimal(amount),
          note: note || `手工收益结转 ${amount.toFixed(2)} 份`,
        },
        select: { id: true },
      });
      await recalcFundPositions(accountId, [fundCode], tx);
      return created;
    });

    await recalcAndSaveAccountBalance(accountId);
    revalidateAfterInvestChange();
    return NextResponse.json({ ok: true, data: { entryId: entry.id, units: amount, date } });
  } catch (error) {
    logger.error("Manual money fund income failed", "money-fund-income", error);
    return NextResponse.json(
      { ok: false, code: "MONEY_MANUAL_INCOME_FAILED", error: error instanceof Error ? error.message : "保存失败" },
      { status: 500 },
    );
  }
}
