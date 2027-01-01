/**
 * 服务端赎回规则守卫：最短持有期/定期开放/封闭式产品，赎回份额不得超过
 * 截至交易日已解锁的份额（先进先出批次口径，与可赎回持仓下拉同源）。
 */
import { prisma } from "@/lib/db/prisma";
import { loadWealthTransactionEntryLike } from "@/lib/server/business-transaction-entries";
import { buildWealthHoldingOptions } from "@/lib/wealth-holdings";
import { eligibleWealthLots, hasWealthRedeemRestriction, ymdFromDateValue } from "@/lib/wealth-liquidity";
import { getServerT } from "@/lib/server/i18n";

export async function assertWealthRedeemWithinRules(params: {
  householdId: string;
  accountId: string;
  wealthProductId: string | null | undefined;
  tradeDate: Date;
  units: number | null;
  excludeEntryId?: string | null;
}): Promise<void> {
  if (!params.wealthProductId) return;
  const product = await prisma.wealthProduct.findFirst({
    where: { id: params.wealthProductId, householdId: params.householdId },
    select: {
      liquidityType: true,
      holdDays: true,
      openDayOfMonth: true,
      openEveryMonths: true,
      maturityDate: true,
      createdAt: true,
    },
  });
  if (!product || !hasWealthRedeemRestriction(product)) return;
  const account = await prisma.account.findFirst({
    where: { id: params.accountId, householdId: params.householdId },
    select: { id: true, name: true },
  });
  if (!account) return;
  const allEntries = await loadWealthTransactionEntryLike({
    householdId: params.householdId,
    accountIds: [account.id],
  });
  const entries = params.excludeEntryId
    ? allEntries.filter((entry) => entry.id !== params.excludeEntryId && entry.cashEntryId !== params.excludeEntryId)
    : allEntries;
  const holdings = buildWealthHoldingOptions({ entries, accounts: [account], unnamedFallback: "" });
  const holding = holdings.find((item) => item.wealthProductId === params.wealthProductId);
  const lots = holding?.lots ?? [];
  if (lots.length === 0) return;
  const asOf = ymdFromDateValue(params.tradeDate) ?? "";
  const eligible = eligibleWealthLots(
    {
      liquidityType: product.liquidityType,
      holdDays: product.holdDays,
      openDayOfMonth: product.openDayOfMonth,
      openEveryMonths: product.openEveryMonths,
      maturityDate: product.maturityDate,
      createdAt: product.createdAt,
    },
    lots,
    asOf,
  );
  const t = await getServerT();
  if (eligible.units <= 0.000001) {
    throw new Error(t("sidebar.action.wealthRedeemNotAvailable"));
  }
  if (params.units != null && params.units > eligible.units + 0.000001) {
    throw new Error(t("sidebar.action.wealthRedeemExceeds", { units: eligible.units.toFixed(6) }));
  }
}
