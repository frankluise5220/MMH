type CurrencyRow = {
  kind: string;
  balance: number;
  currency?: string | null;
  parentId?: string | null;
  counterpartyId?: string | null;
};

// Display only: keep all posting IDs available for edits, refreshes and bill cycles.
export function visibleCurrencyRows<T extends CurrencyRow>(rows: readonly T[], baseCurrency: string): T[] {
  const foreign = (row: CurrencyRow) => !!row.currency && row.currency.toUpperCase() !== baseCurrency.toUpperCase();
  const expanded = new Set<string>();
  for (const row of rows) {
    if (row.parentId && row.kind !== "bank_credit" && foreign(row) && row.balance !== 0) {
      expanded.add(row.parentId);
    }
  }
  return rows.filter(row => {
    if (row.parentId) {
      return row.kind !== "bank_credit" && expanded.has(row.parentId) && (!foreign(row) || row.balance !== 0);
    }
    // Settlement ledgers are partitioned by counterparty and currency, not a parent account.
    const settlement = row.kind === "settlement" || (row.kind === "loan" && row.counterpartyId);
    return !settlement || !foreign(row) || row.balance !== 0;
  });
}
