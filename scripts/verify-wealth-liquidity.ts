/**
 * 理财产品通行赎回规则回归：
 * - open / cash 随时可赎；
 * - min_hold 每笔份额持有满 holdDays 天后解锁（先进先出）；
 * - periodic 按 openEveryMonths 个月的 openDayOfMonth 日开放；
 * - closed 到 maturityDate 才可赎。
 */
import assert from "node:assert/strict";
import {
  eligibleWealthLots,
  hasWealthRedeemRestriction,
  normalizeWealthLiquidityType,
  wealthEarliestRedeemDate,
  wealthNextOpenDate,
} from "../src/lib/wealth-liquidity";

const lots = [
  { date: "2026-01-01", units: 1000, principal: 1000 },
  { date: "2026-03-01", units: 500, principal: 500 },
];

assert.equal(normalizeWealthLiquidityType("bogus"), "open");
assert.equal(normalizeWealthLiquidityType("cash"), "cash");
assert.equal(hasWealthRedeemRestriction({ liquidityType: "open" }), false);
assert.equal(hasWealthRedeemRestriction({ liquidityType: "cash" }), false);
assert.equal(hasWealthRedeemRestriction({ liquidityType: "min_hold", holdDays: 30 }), true);

const openEligible = eligibleWealthLots({ liquidityType: "open" }, lots, "2026-04-01");
assert.equal(openEligible.units, 1500);
assert.equal(openEligible.lockedUnits, 0);
assert.equal(openEligible.nextUnlockDate, null);

const minHold = eligibleWealthLots({ liquidityType: "min_hold", holdDays: 30 }, lots, "2026-01-20");
assert.equal(minHold.units, 0);
assert.equal(minHold.nextUnlockDate, "2026-01-31");
const minHoldLater = eligibleWealthLots({ liquidityType: "min_hold", holdDays: 30 }, lots, "2026-04-01");
assert.equal(minHoldLater.units, 1500);
assert.equal(minHoldLater.lockedUnits, 0);

const closed = eligibleWealthLots(
  { liquidityType: "closed", maturityDate: new Date("2026-06-30T00:00:00.000Z") },
  lots,
  "2026-06-01",
);
assert.equal(closed.units, 0);
assert.equal(closed.lockedUnits, 1500);
const closedAtMaturity = eligibleWealthLots(
  { liquidityType: "closed", maturityDate: new Date("2026-06-30T00:00:00.000Z") },
  lots,
  "2026-06-30",
);
assert.equal(closedAtMaturity.units, 1500);

assert.equal(
  wealthEarliestRedeemDate({ liquidityType: "min_hold", holdDays: 30 }, "2026-01-01"),
  "2026-01-31",
);
assert.equal(
  wealthEarliestRedeemDate({ liquidityType: "closed", maturityDate: new Date("2026-06-30T00:00:00.000Z") }, "2026-01-01"),
  "2026-06-30",
);

const periodicRules = {
  liquidityType: "periodic" as const,
  openEveryMonths: 3,
  openDayOfMonth: 15,
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
};
const nextOpen = wealthNextOpenDate(periodicRules, "2026-02-01");
assert.equal(nextOpen, "2026-04-15");
const periodicEligible = eligibleWealthLots(periodicRules, lots, "2026-04-15");
assert.equal(periodicEligible.units, 1500);
const periodicLocked = eligibleWealthLots(periodicRules, lots, "2026-01-10");
assert.equal(periodicLocked.units, 0);
assert.equal(periodicLocked.nextUnlockDate, "2026-01-15");

console.log("verify-wealth-liquidity: all assertions passed");
