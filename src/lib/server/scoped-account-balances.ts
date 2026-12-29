import { prisma } from "@/lib/db/prisma";
import { AccountKind } from "@prisma/client";
import type { HouseholdContext } from "@/lib/server/household-scope";
import { toNumber } from "@/lib/date-utils";
import { loadAccountDisplayBalances, netWorthContributions } from "@/lib/server/account-display-balances";
import { convertCurrencyAmounts, getHouseholdBaseCurrency } from "@/lib/server/fx-rates";
import { normalizeCurrency } from "@/lib/currency";

export async function loadScopedAccountBalances(ctx: HouseholdContext, ids: string[]) {
  if (!ids.length) throw new Error("ACCOUNT_IDS_REQUIRED");
  const { householdId, hidFilter } = ctx;
  const [baseCurrency, accounts] = await Promise.all([
    getHouseholdBaseCurrency(householdId),
    prisma.account.findMany({
      where: {
        OR: [{ id: { in: ids } }, { Children: { some: { ...hidFilter, id: { in: ids } } } }],
        ...hidFilter,
      },
      select: {
        id: true,
        isActive: true,
        isPlaceholder: true,
        balance: true,
        kind: true,
        investProductType: true,
        billingDay: true,
        currency: true,
        // 多币种父子层级：父账户的余额是子户折本位币之和，不能按明细重算。
        parentId: true,
        isAggregate: true,
      },
    }),
  ]);

  const displayBalances = await loadAccountDisplayBalances(ctx, accounts);
  const creditBillStorageIdByAccountId = displayBalances.creditBillStorageIdByAccountId;
  const enriched = accounts.map((a) => {
    return { ...a, balance: displayBalances.balanceByAccountId.get(a.id) ?? toNumber(a.balance) };
  });

  const conversion = await convertCurrencyAmounts({
    householdId,
    toCurrency: baseCurrency,
    refreshMissing: false,
    amounts: enriched.map((account) => ({
      amount: Number(account.balance ?? 0),
      currency: account.currency,
    })),
  });
  const rateByCurrency = new Map(conversion.rates.map((rate) => [rate.fromCurrency, rate]));

  const data = enriched.map((a) => {
    const currency = normalizeCurrency(a.currency);
    const rate = rateByCurrency.get(currency);
    const convertedBalance = rate?.rate == null ? null : Number(a.balance ?? 0) * rate.rate;
    return {
      id: a.id,
      balance: Number(a.balance ?? 0),
      kind: a.kind,
      currency,
      convertedBalance,
      baseCurrency,
      fxRate: rate?.rate ?? null,
      fxRateDate: rate?.rateDate ?? null,
      fxRateMissing: rate?.missing ?? false,
      // 合并账单组的去重键：组内每张卡余额相同，求和时同键只应计一次。
      creditBillStorageId: a.kind === AccountKind.bank_credit
        ? creditBillStorageIdByAccountId.get(a.id) ?? a.id
        : null,
    };
  });

  const netWorthById = netWorthContributions(accounts, displayBalances, rateByCurrency);
  return { ok: true as const, baseCurrency, data, netWorthById };
}
