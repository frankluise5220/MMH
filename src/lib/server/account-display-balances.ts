import type { HouseholdContext } from "@/lib/server/household-scope";
import { normalizeCurrency } from "@/lib/currency";
import { prisma } from "@/lib/db/prisma";
import { getConversionRate, sumCurrencyAmounts } from "@/lib/server/fx-rates";

// Stored parent balances reflect the last posting, not necessarily today's FX rates.
// Fetch all siblings even on scoped refresh, and look up each currency pair once.
export async function loadFundAggregateBalances(
  ctx: HouseholdContext,
  accounts: readonly { id: string; kind: string; isAggregate?: boolean; currency?: string | null }[],
) {
  const parents = accounts.filter(account => account.isAggregate && account.kind !== "bank_credit");
  const totals = new Map<string, number>();
  if (!parents.length) return totals;
  const children = await prisma.account.findMany({
    where: { ...ctx.hidFilter, parentId: { in: parents.map(parent => parent.id) } },
    select: { parentId: true, balance: true, currency: true },
  });
  const amounts = new Map<string, { amount: number; currency: string }[]>();
  for (const child of children) {
    if (!child.parentId) continue;
    const group = amounts.get(child.parentId) ?? [];
    group.push({ amount: Number(child.balance), currency: normalizeCurrency(child.currency) });
    amounts.set(child.parentId, group);
  }
  const pairs = new Map<string, ReturnType<typeof getConversionRate>>();
  await Promise.all(parents.map(async parent => {
    const toCurrency = normalizeCurrency(parent.currency);
    const group = amounts.get(parent.id) ?? [];
    const rates = await Promise.all(group.map(({ currency: fromCurrency }) => {
      const key = fromCurrency + ":" + toCurrency;
      const rate = pairs.get(key) ?? getConversionRate({ householdId: ctx.householdId, fromCurrency, toCurrency, refreshMissing: false });
      pairs.set(key, rate);
      return rate;
    }));
    const conversion = sumCurrencyAmounts(group, toCurrency, new Map(rates.map(rate => [rate.fromCurrency, rate])));
    totals.set(parent.id, conversion.total);
  }));
  return totals;
}
