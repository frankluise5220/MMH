/**
 * 理财期初建账持仓回归（issue #41）：
 * 期初建账无资金腿的理财记录投影成「账户=理财账户 / 对方账户=null / 金额为正」，
 * 不能被当成赎回，否则只靠期初建账建仓的持仓会被过滤出可赎回下拉。
 */
import assert from "node:assert/strict";
import "dotenv/config";

void (async () => {
  const { buildWealthHoldingOptions } = await import("../src/lib/wealth-holdings");

  const accounts = [{ id: "acc-w", name: "招行理财" }];
  const openingEntry = {
    id: "open-1",
    fundProductType: "wealth",
    fundSubtype: "buy",
    source: "opening",
    accountId: "acc-w",
    toAccountId: null,
    amount: 5000,
    wealthPrincipalAmount: 5000,
    fundUnits: 5000,
    wealthProductId: "p1",
    productName: "招行黄金",
    date: "2026-01-05",
  };

  const openingOnly = buildWealthHoldingOptions({
    accounts,
    entries: [openingEntry],
    unnamedFallback: "未命名理财",
  });
  assert.equal(openingOnly.length, 1, "仅期初建账的持仓应进入可赎回下拉");
  assert.equal(openingOnly[0].wealthProductId, "p1");
  assert.equal(openingOnly[0].wealthAccountId, "acc-w");
  assert.equal(openingOnly[0].remainingAmount, 5000, "期初本金按正向计入剩余本金");
  assert.equal(openingOnly[0].remainingUnits, 5000, "期初份额按正向计入剩余份额");
  assert.ok(openingOnly[0].movements.some((m) => m.delta > 0), "期初应产生正向本金 movement");
  assert.equal(openingOnly[0].lots?.length, 1, "期初形成一条份额批次");
  assert.equal(openingOnly[0].lots?.[0]?.principal, 5000);

  const afterRedeem = buildWealthHoldingOptions({
    accounts,
    entries: [
      openingEntry,
      {
        id: "redeem-1",
        fundProductType: "wealth",
        fundSubtype: "redeem",
        accountId: "acc-w",
        toAccountId: "acc-cash",
        amount: 2000,
        wealthPrincipalAmount: 2000,
        fundUnits: 2000,
        wealthProductId: "p1",
        productName: "招行黄金",
        date: "2026-02-05",
      },
    ],
    unnamedFallback: "未命名理财",
  });
  assert.equal(afterRedeem.length, 1);
  assert.equal(afterRedeem[0].remainingAmount, 3000, "期初持仓赎回后剩余本金正确");
  assert.equal(afterRedeem[0].remainingUnits, 3000, "期初持仓赎回后剩余份额正确");

  const normalBuy = buildWealthHoldingOptions({
    accounts,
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
    ],
    unnamedFallback: "未命名理财",
  });
  assert.equal(normalBuy.length, 1, "正常买入持仓不受影响");
  assert.equal(normalBuy[0].remainingAmount, 1000);

  console.log("verify-wealth-opening-holdings: 12 assertions passed");
})();
