import { prisma } from "@/lib/db/prisma";
import { cashBalanceNeedsRepair } from "@/lib/server/account-balance";
import { canWrite } from "@/lib/server/auth";
import { type Account, AccountKind } from "@prisma/client";
import type { HouseholdContext } from "@/lib/server/household-scope";
import { toNumber } from "@/lib/date-utils";
import { loadAccountDisplayBalances, netWorthContributions } from "@/lib/server/account-display-balances";
import { convertCurrencyAmounts, getHouseholdBaseCurrency } from "@/lib/server/fx-rates";
import { normalizeCurrency } from "@/lib/currency";
import { getAccountDisplayDomain } from "@/lib/account-display-policy";
import { isDepositAccount } from "@/lib/account-kind-utils";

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
  return formatScopedBalances(householdId, baseCurrency, accounts, displayBalances);
}

// A detail read has the current ledger value even if the maintained copy is
// stale. Share it with both views without waiting for (or requiring) a write.
export async function loadDetailCashBalanceUpdate(
  ctx: HouseholdContext, account: Account | null, closingBalance: number | undefined,
) {
  if (!account || account.householdId !== ctx.householdId || account.isPlaceholder || closingBalance == null
    || !cashBalanceNeedsRepair(account, closingBalance)) return undefined;
  const balanceByAccountId = new Map([[account.id, closingBalance]]);
  const currentBalances = await formatScopedBalances(
    ctx.householdId, await getHouseholdBaseCurrency(ctx.householdId), [account],
    { balanceByAccountId, netValueByAccountId: balanceByAccountId, creditBillStorageIdByAccountId: new Map() },
  );
  return { accountBalance: closingBalance, currentBalances, repairBalance: canWrite(ctx.user) };
}

async function formatScopedBalances(
  householdId: string, baseCurrency: string,
  accounts: Pick<Account, "id" | "kind" | "currency" | "balance" | "isActive" | "isPlaceholder" | "parentId">[],
  displayBalances: Pick<Awaited<ReturnType<typeof loadAccountDisplayBalances>>,
    "balanceByAccountId" | "netValueByAccountId" | "creditBillStorageIdByAccountId">,
) {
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

// Only a standalone cash posting has a bounded, single-account readback.
export async function readCashEditBalances(
  ctx: HouseholdContext,
  account: { id: string; kind: string; parentId: string | null; isAggregate: boolean | null; investProductType: string | null } | null,
) {
  if (!account || account.parentId || account.isAggregate || isDepositAccount(account)
    || getAccountDisplayDomain(account) !== "funds") return undefined;
  try {
    return await loadScopedAccountBalances(ctx, [account.id]);
  } catch (error) {
    // The write succeeded. Consumers will retry through the scoped GET.
    console.warn("Cash edit balance readback failed", error);
    return undefined;
  }
}
