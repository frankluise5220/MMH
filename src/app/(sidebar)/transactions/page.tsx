import { prisma } from "@/lib/db/prisma";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { MobileTransactions } from "@/components/mobile/MobileTransactions";
import { loadMobileEntries, mobileAccountSelect, mobileTransactionRows } from "@/lib/server/mobile-transaction-rows";
import { getServerAccountLabelFields } from "@/lib/server/account-label-fields";
import { getHouseholdBaseCurrency } from "@/lib/server/fx-rates";
import { getServerT } from "@/lib/server/i18n";
import { categoryOrderBy } from "@/lib/category-order";

export const dynamic = "force-dynamic";

export default async function TransactionsPage() {
  const t = await getServerT();
  const accountLabelFields = await getServerAccountLabelFields();
  const { householdId, hidFilter } = await getHouseholdScope();
  // 币种要进 label/hover：缺 baseCurrency 时非本位币只剩 ISO 代码也没有出处。
  const baseCurrency = await getHouseholdBaseCurrency(householdId);
  const [entries, accounts, categories] = await Promise.all([
    loadMobileEntries(hidFilter),
    prisma.account.findMany({
      where: { ...hidFilter, isActive: true, isPlaceholder: { not: true } },
      orderBy: { name: "asc" },
      select: mobileAccountSelect,
    }),
    prisma.category.findMany({
      where: { ...hidFilter, type: { in: ["expense", "income"] } },
      orderBy: categoryOrderBy(),
      select: { id: true, name: true, type: true, sortOrder: true, isSystem: true },
    }),
  ]);

  const rows = mobileTransactionRows(entries, accounts, accountLabelFields, baseCurrency);
  return (
    <>
      <div className="h-full desktop:hidden">
        <MobileTransactions
          entries={rows}
          form={{ accounts: accounts.map(account => ({ ...account, kind: String(account.kind) })), categories }}
        />
      </div>
      <div className="hidden h-full items-center justify-center desktop:flex">
        <div className="text-sm text-slate-500">{t("transactions.desktopHint")}</div>
      </div>
    </>
  );
}
