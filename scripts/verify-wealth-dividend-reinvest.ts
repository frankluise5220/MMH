/**
 * 银行理财「分红再投」口径回归：
 * - 再投按除权日净值折份额（净值缺省 1 即 1:1），再投金额同时计入成本与已实现收益；
 * - 可赎回持仓按产品聚合时也同步增加份额与本金；
 * - 分类与备注按理财分红再投口径，不依赖基金编号。
 */
import assert from "node:assert/strict";
import { FundSubtype } from "@prisma/client";
import "dotenv/config";

void (async () => {
  const { calculateWealthPositionsFromEntries } = await import("../src/lib/wealth-position");
  const { buildWealthHoldingOptions } = await import("../src/lib/wealth-holdings");
  const { getInvestmentCategoryName } = await import("../src/lib/investment-category");
  const { buildWealthCashFlowNote } = await import("../src/lib/wealth-cash-note");

  const entries = [
    {
      id: "buy-1",
      productKey: "product:p1",
      action: FundSubtype.buy,
      tradeDate: "2026-01-10",
      createdAt: "2026-01-10T00:00:00.000Z",
      grossAmount: 1000,
      units: 1000,
      nav: 1,
    },
    {
      id: "reinvest-1",
      productKey: "product:p1",
      action: FundSubtype.dividend_reinvest,
      tradeDate: "2026-02-10",
      createdAt: "2026-02-10T00:00:00.000Z",
      grossAmount: 0,
      units: 6.17,
      nav: 2,
      interest: 12.34,
    },
  ];

  const calc = calculateWealthPositionsFromEntries(entries, 2);
  const bucket = calc.holdings.get("product:p1");
  assert.ok(bucket, "持仓桶应存在");
  assert.equal(bucket.units, 1006.17, "分红再投按除权日净值折份额");
  assert.equal(bucket.cost, 1012.34, "再投金额计入成本");
  assert.equal(bucket.historicalProfit, 12.34, "分红再投计入已实现收益");
  assert.equal(calc.realizedProfitByTransactionId.get("reinvest-1"), 12.34);

  const holdings = buildWealthHoldingOptions({
    accounts: [{ id: "acc-w", name: "招行理财" }],
    entries: [
      {
        id: "buy-1",
        fundProductType: "wealth",
        fundSubtype: "buy",
        accountId: "acc-cash",
        toAccountId: "acc-w",
        amount: -1000,
        wealthPrincipalAmount: 1000,
        fundUnits: 1000,
        wealthProductId: "p1",
        productName: "招行黄金",
        date: "2026-01-10",
      },
      {
        id: "reinvest-1",
        fundProductType: "wealth",
        fundSubtype: "dividend_reinvest",
        accountId: null,
        toAccountId: "acc-w",
        amount: 12.34,
        wealthPrincipalAmount: 12.34,
        fundUnits: 6.17,
        fundNav: 2,
        wealthProductId: "p1",
        productName: "招行黄金",
        date: "2026-02-10",
      },
    ],
    unnamedFallback: "未命名理财",
  });
  assert.equal(holdings.length, 1);
  assert.equal(holdings[0].remainingUnits, 1006.17, "可赎回持仓同步增加份额");
  assert.equal(holdings[0].lots?.[0]?.units, 1000);
  assert.equal(holdings[0].lots?.[1]?.units, 6.17);
  assert.equal(holdings[0].lots?.[1]?.principal, 12.34);

  assert.equal(
    getInvestmentCategoryName({ fundProductType: "wealth", fundSubtype: FundSubtype.dividend_reinvest }),
    "分红再投资",
  );
  const cashNote = buildWealthCashFlowNote({
    action: FundSubtype.dividend_reinvest,
    productName: "招行黄金",
    units: 12.34,
    userNote: "",
    productType: "wealth",
  });
  assert.ok(cashNote.startsWith("理财分红再投"), "备注以理财分红再投开头");
  assert.ok(cashNote.includes("招行黄金") && cashNote.includes("12.34"));

  console.log("verify-wealth-dividend-reinvest: 7 assertions passed");
})();
