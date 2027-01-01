import { isFixedAssetAccountLike } from "@/lib/fixed-asset";
import {
  isDepositAccount,
  isLoanOrSettlementAccountKind,
  isPureInvestmentAccount,
  type AccountKindLike,
} from "@/lib/account-kind-utils";

type CurrencyRow = {
  kind: string;
  balance: number;
  currency?: string | null;
  parentId?: string | null;
  counterpartyId?: string | null;
  /** The account has at least one live ledger record (as source or target). */
  hasTransactions?: boolean | null;
};

// Display only: keep all posting IDs available for edits, refreshes and bill cycles.
export function visibleCurrencyRows<T extends CurrencyRow>(rows: readonly T[], baseCurrency: string): T[] {
  const foreign = (row: CurrencyRow) => !!row.currency && row.currency.toUpperCase() !== baseCurrency.toUpperCase();
  // A currency child only exists once its currency has been used, but a child can be
  // created ahead of the posting (transfer confirm) or emptied later. Show a child only
  // when it still carries a balance or has ledger history; a never-used currency child
  // stays hidden even when zero-balance accounts are visible.
  const active = (row: CurrencyRow) => row.balance !== 0 || row.hasTransactions === true;
  const expanded = new Set<string>();
  for (const row of rows) {
    if (row.parentId && row.kind !== "bank_credit" && active(row)) {
      expanded.add(row.parentId);
    }
  }
  return rows.filter(row => {
    if (row.parentId) {
      return row.kind !== "bank_credit" && expanded.has(row.parentId) && active(row);
    }
    // Settlement ledgers are partitioned by counterparty and currency, not a parent account.
    const settlement = row.kind === "settlement" || (row.kind === "loan" && row.counterpartyId);
    return !settlement || !foreign(row) || row.balance !== 0;
  });
}

export type AccountDisplayDomain =
  | "funds"
  | "investment"
  | "fixed_asset"
  | "credit"
  | "liability"
  | "insurance"
  | "other_asset";

export type AccountDisplayBalanceLike = AccountKindLike & {
  id: string;
  balance?: unknown;
  billingDay?: number | null;
  currency?: string | null;
  parentId?: string | null;
};

export type AccountDisplayBalanceSources = {
  investment: ReadonlyMap<string, number>;
  maintained: ReadonlyMap<string, number>;
  aggregates?: ReadonlyMap<string, number>;
  credit: ReadonlyMap<string, number>;
  insurance: ReadonlyMap<string, number>;
  liability: ReadonlyMap<string, number>;
};

export function getAccountDisplayDomain(account: AccountKindLike): AccountDisplayDomain {
  if (isFixedAssetAccountLike(account)) return "fixed_asset";
  if (isDepositAccount(account)) return "funds";
  if (isPureInvestmentAccount(account)) return "investment";
  if (account.kind === "bank_credit") return "credit";
  if (isLoanOrSettlementAccountKind(account.kind)) return "liability";
  if (account.kind === "insurance") return "insurance";
  if (account.kind === "cash" || account.kind === "bank_debit" || account.kind === "ewallet") {
    return "funds";
  }
  return "other_asset";
}

export function resolveAccountDisplayBalance(
  account: AccountDisplayBalanceLike,
  sources: AccountDisplayBalanceSources,
): number {
  const rawBalance = Number(account.balance ?? 0);
  if (account.kind === "bank_credit") {
    return sources.credit.get(account.id) ?? 0;
  }
  if (account.isAggregate === true) return sources.aggregates?.get(account.id) ?? rawBalance;

  switch (getAccountDisplayDomain(account)) {
    case "investment":
    case "fixed_asset":
      return sources.investment.get(account.id) ?? 0;
    case "insurance":
      return sources.insurance.get(account.id) ?? 0;
    case "liability":
      return sources.liability.get(account.id) ?? sources.maintained.get(account.id) ?? rawBalance;
    case "funds":
    case "other_asset":
      return sources.maintained.get(account.id) ?? rawBalance;
  }
  return rawBalance;
}
