export type CreditBillDueDate = { currentBill: number; dueDate?: string | null };

export function daysUntilLocalDate(dateText: string | null | undefined, now: Date = new Date()) {
  if (!dateText) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateText);
  if (!match) return null;
  const due = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.ceil((due.getTime() - today.getTime()) / 86400000);
}

export function selectUpcomingCreditBills<T extends CreditBillDueDate>(
  accounts: readonly T[],
  daysUntil: (dateText: string | null | undefined) => number | null,
): T[] {
  return accounts
    .filter((account) => account.currentBill > 0)
    .map((account) => ({ account, daysUntilDue: daysUntil(account.dueDate) }))
    .filter((item): item is { account: T; daysUntilDue: number } =>
      item.daysUntilDue !== null && item.daysUntilDue >= 0 && item.daysUntilDue <= 10,
    )
    .sort((a, b) => a.daysUntilDue - b.daysUntilDue)
    .slice(0, 3)
    .map((item) => item.account);
}
