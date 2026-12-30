import assert from "node:assert/strict";
import { Prisma } from "@prisma/client";
import {
  accumulateInvestmentEntry,
  createInvestmentTotals,
  investmentAccountReturn,
} from "../src/lib/server/investment-return";

const totals = createInvestmentTotals(["fund", "stock"]);
const opening = {
  accountId: "fund", toAccountId: null, source: "opening", fundSubtype: null,
  amount: new Prisma.Decimal(100_000), fundFee: null,
};
accumulateInvestmentEntry(totals, opening);
const fund = totals.get("fund")!;
assert.equal(fund.totalBuy, 100_000);
assert.equal(fund.totalSell, 0);
assert.equal(fund.sellCount, 0);
assert.equal(fund.buyCount, 0);
for (const floatingPnL of [0, 10_000, -10_000]) {
  const detail = { marketValue: 100_000 + floatingPnL, totalCost: 100_000, floatingPnL };
  assert.deepEqual(investmentAccountReturn(fund, detail), { floatingPnL, realizedPnL: 0, totalReturn: floatingPnL });
}

const moneyFund = { marketValue: 100_025, totalCost: 100_000, floatingPnL: 25 };
assert.deepEqual(investmentAccountReturn(fund, { ...moneyFund, moneyFund }), {
  floatingPnL: 0, realizedPnL: 25, totalReturn: 25,
});

accumulateInvestmentEntry(totals, { ...opening, accountId: "stock", amount: new Prisma.Decimal(-100_000) });
assert.deepEqual(totals.get("stock"), fund, "opening principal is independent of leg sign");
const manual = { ...opening, source: "manual" };
accumulateInvestmentEntry(totals, {
  ...manual, accountId: "cash", toAccountId: "fund", amount: new Prisma.Decimal(-501), fundFee: new Prisma.Decimal(1),
});
accumulateInvestmentEntry(totals, {
  ...manual, toAccountId: "fund", fundSubtype: "dividend_cash", amount: new Prisma.Decimal(40),
});
accumulateInvestmentEntry(totals, {
  ...manual, toAccountId: "cash", amount: new Prisma.Decimal(101_000), fundFee: new Prisma.Decimal(2),
});
assert.deepEqual(fund, {
  totalBuy: 100_500, totalSell: 100_998, totalDividend: 40, totalFee: 3, buyCount: 1, sellCount: 1, txCount: 4,
});
assert.equal(investmentAccountReturn(fund, undefined).totalReturn, 538, "closed position retains realized profit");
assert.equal(totals.get("stock")?.txCount, 1);
assert.equal(totals.has("cash"), false);
console.log("Investment return guard passed");
