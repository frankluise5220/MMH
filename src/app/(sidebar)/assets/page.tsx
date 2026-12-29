import { prisma } from "@/lib/db/prisma";
import { AccountKind } from "@prisma/client";
import { formatCurrencyMoney } from "@/lib/format";
import { kindLabel } from "@/lib/account-kinds";
import { pnlClassFromRedUp } from "@/lib/client/colors";
import { accountRenderSettings, accountTableCell } from "@/lib/account-display";
import { loadAccountDisplayBalances } from "@/lib/server/account-display-balances";
import { getServerAccountLabelFields } from "@/lib/server/account-label-fields";
import { convertCurrencyAmounts, getHouseholdBaseCurrency } from "@/lib/server/fx-rates";
import { normalizeCurrency } from "@/lib/currency";
import { normalizeUserFacingAccountKind } from "@/lib/account-kind-utils";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { getServerT } from "@/lib/server/i18n";
import { cookies } from "next/headers";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { withBasePath } from "@/lib/base-path";

export const dynamic = "force-dynamic";

const ASSET_KINDS = [AccountKind.cash, AccountKind.bank_debit, AccountKind.ewallet, AccountKind.deposit];

export default async function AssetsPage() {
  const ctx = await getHouseholdScope();
  const { hidFilter } = ctx;
  const t = await getServerT();
  const [cookieStore, baseCurrency, accountLabelFields] = await Promise.all([
    cookies(),
    getHouseholdBaseCurrency(ctx.householdId),
    getServerAccountLabelFields(),
  ]);
  const isRedUp = (cookieStore.get("colorScheme")?.value ?? "red_up_green_down") === "red_up_green_down";
  const pnlCls = (n: number) => pnlClassFromRedUp(n, isRedUp);

  const accounts = await prisma.account.findMany({
    where: {
      isActive: true,
      isPlaceholder: { not: true },
      ...hidFilter,
      // 定期存款有两种存量形态：kind=deposit，和历史迁移留下的 kind=investment + productType=deposit。
      OR: [
        { kind: { in: ASSET_KINDS } },
        { kind: AccountKind.investment, investProductType: "deposit" },
      ],
    },
    include: { AccountGroup: true, Institution: true },
    orderBy: [{ name: "asc" }],
  });

  const displayBalances = await loadAccountDisplayBalances(ctx, accounts);
  const conversion = await convertCurrencyAmounts({
    householdId: ctx.householdId,
    toCurrency: baseCurrency,
    refreshMissing: false,
    amounts: accounts
      .filter((account) => !account.parentId)
      .map((account) => ({
        amount: displayBalances.balanceByAccountId.get(account.id) ?? Number(account.balance),
        currency: account.currency,
      })),
  });
  const renderSettings = accountRenderSettings(accountLabelFields, baseCurrency);

  return (
    <div className="flex-1 min-h-0 flex flex-col p-6 max-w-2xl overflow-y-auto">
      <div className="flex items-center gap-3 mb-6">
        <Link href="/" className="p-2 rounded-lg hover:bg-slate-100 transition-colors">
          <ArrowLeft size={20} />
        </Link>
        <div>
          <h1 className="text-2xl font-bold">💰 {t("assets.title")}</h1>
          <p className="text-sm text-slate-500 mt-1">{t("assets.accountCount", { count: accounts.length })}</p>
        </div>
      </div>

      <div className="page-card overflow-hidden mb-6">
        <div className="page-card-header">
          <span className="page-title">{t("assets.total")}</span>
          <span className={`text-xl font-bold tabular-nums ${pnlCls(conversion.total)}`}>{formatCurrencyMoney(conversion.total, baseCurrency)}</span>
        </div>
      </div>

      <div className="space-y-3">
        {accounts.map(a => {
          const bal = displayBalances.balanceByAccountId.get(a.id) ?? Number(a.balance);
          const currency = normalizeCurrency(a.currency);
          const display = accountTableCell(a, renderSettings);
          const kind = normalizeUserFacingAccountKind(a);
          return (
            <a
              key={a.id}
              // A raw anchor keeps the full page load this page has always done,
              // but has to carry the gateway prefix itself (next/link would, an
              // <a> does not).
              href={withBasePath(`/?accountId=${a.id}&view=${a.kind === AccountKind.deposit || a.investProductType === "deposit" ? "deposit" : "detail"}`)}
              title={display.title || undefined}
              className="block page-card px-6 py-4 transition-all"
            >
              <div className="flex justify-between items-center">
                <div>
                  <div className="font-semibold text-foreground">{display.label}</div>
                  <div className="text-xs text-slate-400 mt-0.5">
                    {kindLabel(kind, t)}
                  </div>
                </div>
                <div className={`text-lg font-bold tabular-nums ${pnlCls(bal)}`}>{formatCurrencyMoney(bal, currency)}</div>
              </div>
            </a>
          );
        })}
        {accounts.length === 0 && (
          <div className="text-center py-8 text-slate-400">{t("assets.empty")}</div>
        )}
      </div>
    </div>
  );
}
