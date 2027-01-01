import { cookies } from "next/headers";

import { OverviewDashboard } from "@/components/OverviewDashboard";
import { MobileOverviewDashboard } from "@/components/mobile/MobileOverviewDashboard";
import { getDeviceKind } from "@/lib/server/device-kind";
import { MobileTransactionForm } from "@/components/mobile/MobileTransactionForm";
import { normalizeCreditCardLabelTemplate } from "@/lib/account-display";
import { getCachedHouseholdScope } from "@/lib/server/household-scope";
import { ACCOUNT_LABEL_FIELDS_COOKIE, accountLabelFieldsFromCookieValue } from "@/lib/server/account-label-fields";
import { getServerDisplayLanguage } from "@/lib/server/i18n";
import { computeInsuranceOverviewSummary } from "@/lib/server/insurance-overview-summary";
import { computeOverviewCore } from "@/lib/server/overview-summary";
import { prisma } from "@/lib/db/prisma";
import { categoryOrderBy } from "@/lib/category-order";

export const dynamic = "force-dynamic";

async function loadMobileEntryOptions(householdId: string) {
  const [accounts, categories] = await Promise.all([
    prisma.account.findMany({
      where: { householdId, isActive: true, isPlaceholder: { not: true } },
      orderBy: { name: "asc" },
      select: {
        id: true,
        name: true,
        kind: true,
        isAggregate: true,
        allowForeignCurrency: true,
        currency: true,
        parentId: true,
        numberMasked: true,
        groupId: true,
        investProductType: true,
        Institution: { select: { name: true, shortName: true, type: true } },
        AccountGroup: { select: { id: true, name: true } },
      },
    }),
    prisma.category.findMany({
      where: { householdId, type: { in: ["expense", "income"] } },
      orderBy: categoryOrderBy(),
      select: { id: true, name: true, type: true, sortOrder: true, isSystem: true },
    }),
  ]);
  return { accounts, categories };
}

export default async function OverviewPage() {
  const ctx = await getCachedHouseholdScope();
  const cookieStore = await cookies();
  const accountLabelFields = accountLabelFieldsFromCookieValue(cookieStore.get(ACCOUNT_LABEL_FIELDS_COOKIE)?.value);
  const language = await getServerDisplayLanguage();
  const isRedUp = (cookieStore.get("colorScheme")?.value ?? "red_up_green_down") === "red_up_green_down";
  const creditCardLabelMode = cookieStore.get("mmh_credit_card_label_mode")?.value === "full_name" ? "full_name" : "short_last4";
  const creditCardLabelTemplate = normalizeCreditCardLabelTemplate(
    cookieStore.get("mmh_credit_card_label_template")?.value,
    creditCardLabelMode,
  );
  const mobile = await getDeviceKind() === "mobile";
  const [summary, insuranceOverview, entryOptions] = await Promise.all([
    computeOverviewCore(ctx, creditCardLabelTemplate, language, { accountLabelFields }),
    mobile ? null : computeInsuranceOverviewSummary(ctx),
    mobile ? loadMobileEntryOptions(ctx.householdId) : null,
  ]);
  const Dashboard = mobile ? MobileOverviewDashboard : OverviewDashboard;

  return (
    <>
      <Dashboard
        reportScope={{ householdId: ctx.householdId, month: summary.monthlyCashFlow[summary.monthlyCashFlow.length - 1].month }}
        netWorth={summary.netWorth}
        accountTypeTotals={summary.accountTypeTotals}
        assetDistribution={summary.dailyAssetDistribution}
        monthIncome={summary.monthIncome}
        monthExpense={summary.monthExpense}
        monthlyCashFlow={summary.monthlyCashFlow}
        accountList={summary.dailyAccountList}
        creditAccountList={summary.creditAccountList}
        liabilityAccountList={summary.liabilityAccountList}
        topPositions={summary.topPositions}
        investmentAccountCount={summary.investmentAccountCount}
        insuranceAccountCount={summary.insuranceAccountCount}
        investmentMarketValue={summary.investmentMarketValue}
        investmentCost={summary.investmentCost}
        investmentFloatingPnL={summary.investmentFloatingPnL}
        investmentFloatingPnLRate={summary.investmentFloatingPnLRate}
        investmentTotalReturn={summary.investmentTotalReturn}
        fixedAssetAccountList={summary.fixedAssetAccountList}
        fixedAssetCount={summary.fixedAssetCount}
        fixedAssetMarketValue={summary.fixedAssetMarketValue}
        fixedAssetCost={summary.fixedAssetCost}
        fixedAssetFloatingPnL={summary.fixedAssetFloatingPnL}
        fixedAssetFloatingPnLRate={summary.fixedAssetFloatingPnLRate}
        insuranceOverview={insuranceOverview}
        baseCurrency={summary.baseCurrency}
        missingFxCurrencies={summary.missingFxCurrencies}
        isRedUp={isRedUp}
      />
      {entryOptions && (
        <MobileTransactionForm
          accounts={entryOptions.accounts.map((account) => ({ ...account, kind: String(account.kind) }))}
          categories={entryOptions.categories}
        />
      )}
    </>
  );
}
