import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { formatDateUtc, toNumber } from "@/lib/date-utils";
import { txRecordAccountScopeWhere } from "@/lib/transaction-account-scope";
import { accountRenderSettings, buildAccountDisplayOption, formatAccountTableLabel, type AccountLabelField } from "@/lib/account-display";

export const mobileAccountSelect = {
  id: true,
  name: true,
  kind: true,
  isAggregate: true,
  allowForeignCurrency: true,
  parentId: true,
  currency: true,
  numberMasked: true,
  groupId: true,
  investProductType: true,
  Institution: { select: { name: true, shortName: true, type: true } },
  AccountGroup: { select: { id: true, name: true } },
  Counterparty: { select: { name: true, shortName: true } },
} as const;

export function loadMobileEntries(hidFilter: { householdId: string }, accountId?: string) {
  return prisma.txRecord.findMany({
    where: { ...hidFilter, deletedAt: null, ...(accountId ? txRecordAccountScopeWhere(accountId) : {}) },
    orderBy: [{ date: "desc" }, { createdAt: "desc" }, { id: "desc" }],
    take: 200,
    select: {
      id: true, date: true, amount: true, type: true, categoryName: true,
      accountId: true, accountName: true, toAccountId: true, toAccountName: true, note: true,
    },
  });
}

type Entry = Awaited<ReturnType<typeof loadMobileEntries>>[number];
type Account = Prisma.AccountGetPayload<{ select: typeof mobileAccountSelect }>;

export function mobileEntryFields(entry: Entry, accountId?: string) {
  const amount = toNumber(entry.amount);
  return {
    id: entry.id,
    date: formatDateUtc(entry.date),
    amount,
    ...(accountId ? { flowAmount: entry.accountId === accountId ? amount : -amount } : {}),
    type: entry.type,
    categoryName: entry.categoryName ?? "",
    note: entry.note ?? "",
  };
}

export function mobileTransactionRows(
  entries: Entry[], accounts: Account[], fields: AccountLabelField[], baseCurrency: string, accountId?: string,
) {
  const settings = accountRenderSettings(fields, baseCurrency);
  const labels = new Map(accounts.map(account => {
    const option = buildAccountDisplayOption(account, undefined, settings);
    return [account.id, { label: formatAccountTableLabel(option, "", settings), title: option.tableHoverTitle }] as const;
  }));
  return entries.map(entry => {
    const account = labels.get(entry.accountId);
    const toAccount = entry.toAccountId ? labels.get(entry.toAccountId) : undefined;
    return {
      ...mobileEntryFields(entry, accountId),
      accountName: account?.label ?? entry.accountName ?? "",
      accountHoverTitle: account?.title ?? "",
      toAccountName: toAccount?.label ?? entry.toAccountName ?? "",
      toAccountHoverTitle: toAccount?.title ?? "",
    };
  });
}
