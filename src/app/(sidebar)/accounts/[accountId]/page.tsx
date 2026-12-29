import { notFound } from "next/navigation";
import { AccountKind } from "@prisma/client";

import { MobileTransactions } from "@/components/mobile/MobileTransactions";
import { prisma } from "@/lib/db/prisma";
import { toNumber } from "@/lib/date-utils";
import { loadMobileEntries, mobileAccountSelect, mobileTransactionRows } from "@/lib/server/mobile-transaction-rows";
import { normalizeUserFacingAccountKind } from "@/lib/account-kind-utils";
import { loadAccountDisplayBalances } from "@/lib/server/account-display-balances";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { getServerAccountLabelFields } from "@/lib/server/account-label-fields";
import { getHouseholdBaseCurrency } from "@/lib/server/fx-rates";
import { normalizeCurrency } from "@/lib/currency";
import { getServerT } from "@/lib/server/i18n";
import { categoryOrderBy } from "@/lib/category-order";

export const dynamic = "force-dynamic";

const KIND_LABEL_KEYS: Record<string, string> = {
  bank_debit: "account.kind.bank_debit",
  bank_credit: "account.kind.bank_credit",
  ewallet: "account.kind.ewallet",
  cash: "account.kind.cash",
  deposit: "account.kind.deposit",
  loan: "account.kind.loan",
  other: "account.kind.other",
};

export default async function MobileAccountDetailPage({ params }: { params: Promise<{ accountId: string }> }) {
  const { accountId } = await params;
  const t = await getServerT();
  const accountLabelFields = await getServerAccountLabelFields();
  const { householdId, hidFilter } = await getHouseholdScope();
  // 币种要进 label/hover：缺 baseCurrency 时非本位币只剩 ISO 代码也没有出处。
  const baseCurrency = await getHouseholdBaseCurrency(householdId);
  const [account, accounts, categories] = await Promise.all([
    prisma.account.findFirst({
      where: { id: accountId, isPlaceholder: { not: true }, ...hidFilter },
      include: { AccountGroup: { select: { name: true } } },
    }),
    prisma.account.findMany({
      where: { isActive: true, isPlaceholder: { not: true }, ...hidFilter },
      orderBy: { name: "asc" },
      select: mobileAccountSelect,
    }),
    prisma.category.findMany({
      where: { type: { in: ["expense", "income"] }, ...hidFilter },
      orderBy: categoryOrderBy(),
      select: { id: true, name: true, type: true, sortOrder: true, isSystem: true },
    }),
  ]);
  if (!account) notFound();

  const [entries, displayBalances] = await Promise.all([
    loadMobileEntries(hidFilter, accountId),
    loadAccountDisplayBalances({ householdId, hidFilter, user: null }, [account]),
  ]);

  const rows = mobileTransactionRows(entries, accounts, accountLabelFields, baseCurrency, accountId);
  const balance = displayBalances.balanceByAccountId.get(account.id) ?? toNumber(account.balance);
  const kind = normalizeUserFacingAccountKind(account);

  return (
    <>
      <div className="h-full desktop:hidden">
        <MobileTransactions
          entries={rows}
          form={{ accounts: accounts.map(item => ({ ...item, kind: String(item.kind) })), categories }}
          accountSummary={{
            id: account.id,
            displayMultiplier: account.kind === AccountKind.bank_credit ? -1 : 1,
            creditBillStorageId: displayBalances.creditBillStorageIdByAccountId.get(account.id),
            isAggregate: account.isAggregate,
            title: account.name,
            subtitle: `${t(KIND_LABEL_KEYS[kind] ?? "account.kind.other")}${account.AccountGroup?.name ? ` · ${account.AccountGroup.name}` : ""}`,
            balance,
            currency: normalizeCurrency(account.currency),
            balanceLabel: kind === "bank_credit" ? t("mobile.detail.balanceDue") : t("mobile.detail.balance"),
            backHref: "/accounts",
          }}
        />
      </div>
      <div className="hidden h-full items-center justify-center desktop:flex">
        <div className="text-sm text-slate-500">{t("mobile.detail.desktopHint")}</div>
      </div>
    </>
  );
}
