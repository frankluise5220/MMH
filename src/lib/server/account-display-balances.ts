import { AccountKind } from "@prisma/client";
import type { HouseholdContext } from "@/lib/server/household-scope";
import { computeInvestBalances, type InvestBalanceDetail } from "@/lib/invest-balance";
import { computeInsuranceAccountDisplayBalances } from "@/lib/insurance/balance";
import {
  getAccountDisplayDomain,
  resolveAccountDisplayBalance,
  type AccountDisplayBalanceLike,
} from "@/lib/account-display-policy";
import { getMaintainedAccountBalances } from "@/lib/server/account-balance";
import { loadCreditCardBillGroupBalances } from "@/lib/server/credit-card-display-balance";
import { loadLoanBalanceOverrides } from "@/lib/server/liability-display-summary";
import { normalizeCurrency } from "@/lib/currency";
import { prisma } from "@/lib/db/prisma";
import { getConversionRate, sumCurrencyAmounts } from "@/lib/server/fx-rates";

type InvestmentBalanceMap = ReadonlyMap<string, InvestBalanceDetail>;

export function netWorthContributions(
  accounts: readonly { id: string; parentId?: string | null; isActive: boolean; isPlaceholder?: boolean | null; currency?: string | null }[],
  balances: Pick<Awaited<ReturnType<typeof loadAccountDisplayBalances>>, "netValueByAccountId" | "creditBillStorageIdByAccountId">,
  rates: ReadonlyMap<string, { rate: number | null }>,
) {
  const byId = new Map<string, number>();
  for (const account of accounts) {
    if (account.parentId || !account.isActive || account.isPlaceholder) continue;
    const id = balances.creditBillStorageIdByAccountId.get(account.id) ?? account.id;
    const rate = rates.get(normalizeCurrency(account.currency))?.rate;
    if (!byId.has(id)) byId.set(id, (balances.netValueByAccountId.get(account.id) ?? 0) * (rate ?? 0));
  }
  return Object.fromEntries(byId);
}

// Stored parent balances reflect the last posting, not necessarily today's FX rates.
// Fetch all siblings even on scoped refresh, and look up each currency pair once.
async function loadFundAggregateBalances(ctx: HouseholdContext, parents: AccountDisplayBalanceLike[]) {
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

// Currency children are hidden in the sidebar unless they hold a balance or have
// ledger history, so the display policy needs one bounded "has any live record" read.
async function loadTransactedAccountIds(ctx: HouseholdContext, accountIds: readonly string[]) {
  const ids = Array.from(new Set(accountIds.filter(Boolean)));
  const transacted = new Set<string>();
  if (ids.length === 0) return transacted;
  const [fromRows, toRows] = await Promise.all([
    prisma.txRecord.groupBy({
      by: ["accountId"],
      where: { ...ctx.hidFilter, accountId: { in: ids }, deletedAt: null },
      _count: { _all: true },
    }),
    prisma.txRecord.groupBy({
      by: ["toAccountId"],
      where: { ...ctx.hidFilter, toAccountId: { in: ids }, deletedAt: null },
      _count: { _all: true },
    }),
  ]);
  for (const row of fromRows) if (row._count._all > 0) transacted.add(row.accountId);
  for (const row of toRows) if (row.toAccountId && row._count._all > 0) transacted.add(row.toAccountId);
  return transacted;
}

export async function loadAccountDisplayBalances(
  ctx: HouseholdContext,
  accounts: readonly AccountDisplayBalanceLike[],
  options: { investmentBalances?: InvestmentBalanceMap } = {},
) {
  const investments: AccountDisplayBalanceLike[] = [];
  const credits: AccountDisplayBalanceLike[] = [];
  const insurance: AccountDisplayBalanceLike[] = [];
  const loanIds: string[] = [];
  const maintained: AccountDisplayBalanceLike[] = [];
  for (const account of accounts) {
    const domain = getAccountDisplayDomain(account);
    if (domain === "investment" || domain === "fixed_asset") investments.push(account);
    else if (domain === "credit") credits.push(account);
    else if (domain === "insurance") insurance.push(account);
    else {
      if (account.kind === AccountKind.loan) loanIds.push(account.id);
      maintained.push(account);
    }
  }
  const investmentIds = investments.map((account) => account.id);
  const currencyChildIds = accounts
    .filter((account) => account.parentId && account.kind !== AccountKind.bank_credit)
    .map((account) => account.id);

  const [investmentByAccountId, maintainedByAccountId, creditGroup, insuranceByAccountId, aggregates, transactedAccountIds] =
    await Promise.all([
      options.investmentBalances ?? (investmentIds.length > 0
        ? computeInvestBalances(ctx, investmentIds)
        : Promise.resolve(new Map<string, InvestBalanceDetail>())),
      maintained.length > 0
        ? getMaintainedAccountBalances(
            maintained.map((account) => ({
              id: account.id,
              kind: account.kind as AccountKind,
              investProductType: account.investProductType,
              billingDay: account.billingDay,
            })),
            ctx.hidFilter,
          )
        : Promise.resolve(new Map<string, number>()),
      loadCreditCardBillGroupBalances(credits.map((account) => account.id)),
      insurance.length > 0
        ? computeInsuranceAccountDisplayBalances(insurance.map((account) => account.id), ctx.hidFilter)
        : Promise.resolve(new Map<string, number>()),
      loadFundAggregateBalances(ctx, maintained.filter(account => account.isAggregate && account.currency)),
      loadTransactedAccountIds(ctx, currencyChildIds),
    ]);

  const balanceSources = {
    investment: new Map(Array.from(investmentByAccountId, ([id, value]) => [id, value.marketValue] as const)),
    maintained: maintainedByAccountId,
    aggregates,
    credit: creditGroup.balanceByAccountId,
    insurance: insuranceByAccountId,
    liability: await loadLoanBalanceOverrides(ctx.householdId, loanIds, maintainedByAccountId),
  };

  const balanceByAccountId = new Map(accounts.map(account => [account.id, resolveAccountDisplayBalance(account, balanceSources)]));
  const netValueByAccountId = new Map(balanceByAccountId);
  for (const card of credits) {
    netValueByAccountId.set(card.id, -Math.max(0, creditGroup.outstandingByAccountId.get(card.id) ?? 0));
  }
  return {
    investmentByAccountId,
    maintainedByAccountId,
    balanceByAccountId,
    netValueByAccountId,
    creditOutstandingByAccountId: creditGroup.outstandingByAccountId,
    creditBalanceByAccountId: creditGroup.balanceByAccountId,
    foreignConvertedByAccountId: creditGroup.foreignConvertedByAccountId,
    creditBillStorageIdByAccountId: creditGroup.billStorageIdByAccountId,
    transactedAccountIds,
  };
}
