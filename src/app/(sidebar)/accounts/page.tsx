import { visibleCurrencyRows } from "@/lib/account-display-policy";
import { loadFundAggregateBalances } from "@/lib/server/account-display-balances";
import { AccountKind } from "@prisma/client";
import { Banknote, Coins, CreditCard, HandCoins, Landmark, PiggyBank, Wallet } from "lucide-react";
import type { Prisma } from "@prisma/client";
import { cookies } from "next/headers";
import Link from "next/link";

import { buildAccountDisplayOption, normalizeCreditCardLabelTemplate, accountRenderSettings } from "@/lib/account-display";
import { TopEntryLauncher } from "@/components/TopEntryLauncher";
import { DepositEntryHost } from "@/components/DepositEntryHost";
import { BondEntryHost } from "@/components/BondEntryHost";
import { createTransaction, editInvestment } from "@/lib/server/sidebar-actions/transaction-actions";
import { toNumber } from "@/lib/date-utils";
import { prisma } from "@/lib/db/prisma";
import { formatCurrencyMoney } from "@/lib/format";
import { pnlClassFromRedUp } from "@/lib/client/colors";
import { creditCardDisplayBalanceFromCurrentCycle } from "@/lib/credit/billing";
import { loadCreditCardBillGroupBalances, loadForeignBillConvertedByAccountMonth } from "@/lib/server/credit-card-display-balance";
import { creditBillGroupKey as buildCreditBillGroupKey } from "@/lib/server/credit-card-institution-settings";
import { isCreditCardMonthEndBillingDay } from "@/lib/credit/rules";
import { getMaintainedAccountBalances } from "@/lib/server/account-balance";
import { getHouseholdBaseCurrency, convertCurrencyAmounts } from "@/lib/server/fx-rates";
import { normalizeCurrency } from "@/lib/currency";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { ACCOUNT_LABEL_FIELDS_COOKIE, accountLabelFieldsFromCookieValue } from "@/lib/server/account-label-fields";
import { getServerT } from "@/lib/server/i18n";
import { MobileAccounts } from "@/components/mobile/MobileAccounts";

export const dynamic = "force-dynamic";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

type CurrentCreditCycle = {
  accountId: string;
  statementMonth: string;
  expenseAbs: Prisma.Decimal | number | string | null;
  income: Prisma.Decimal | number | string | null;
  effectiveBill: Prisma.Decimal | number | string | null;
  paid: Prisma.Decimal | number | string | null;
  cumulativeRemain: Prisma.Decimal | number | string | null;
  cumulativeOverpaid: Prisma.Decimal | number | string | null;
  dueDate: Date | null;
};

const MONEY_KINDS: AccountKind[] = [
  AccountKind.bank_debit,
  AccountKind.ewallet,
  AccountKind.cash,
  "deposit" as AccountKind,
  AccountKind.settlement,
  AccountKind.loan,
  AccountKind.other,
];
const CREDIT_KINDS: AccountKind[] = [AccountKind.bank_credit];
const KIND_ICON = {
  bank_debit: Landmark,
  ewallet: Coins,
  cash: Banknote,
  deposit: PiggyBank,
  bank_credit: CreditCard,
  settlement: HandCoins,
  loan: HandCoins,
  other: Wallet,
};

type T = (key: string, params?: Record<string, string | number>) => string;

function kindLabel(t: T, kind: string) {
  const labels: Record<string, string> = {
    bank_debit: t("account.kind.bank_debit"),
    ewallet: t("account.kind.ewallet"),
    cash: t("account.kind.cash"),
    deposit: t("account.kind.deposit"),
    bank_credit: t("account.kind.bank_credit"),
    settlement: t("account.kind.settlement"),
    loan: t("account.kind.loan"),
    other: t("account.kind.other"),
  };
  return labels[kind] ?? kind;
}

function dateLabel(t: T, date: Date | null | undefined) {
  return date ? date.toISOString().slice(0, 10) : t("accountsPage.notGenerated");
}

function billingDayDisplayValue(day: number, t: T) {
  return isCreditCardMonthEndBillingDay(day)
    ? t("settings.accounts.billingDayMonthEndValue")
    : t("settings.accounts.billingDayValue", { day });
}

function neutralMoneyClass(value: number) {
  return value < 0 ? "text-slate-700" : "text-slate-900";
}

function liabilityMoneyClass(value: number, isRedUp: boolean) {
  return pnlClassFromRedUp(value, isRedUp, "strong");
}

function liabilityMoneyClassRedUp(value: number, isRedUp: boolean) {
  return pnlClassFromRedUp(value, isRedUp, "strong", true);
}

export default async function AccountsPage({ searchParams }: { searchParams: SearchParams }) {
  const t = await getServerT();
  const params = await searchParams;
  const tab = typeof params.tab === "string" && params.tab === "credit"
    ? "credit"
    : typeof params.tab === "string" && params.tab === "other"
      ? "other"
      : "assets";
  const ctx = await getHouseholdScope();
  const { hidFilter } = ctx;
  // 币种要进 hover：`buildAccountDisplayOption` 只有拿到账户币种与账簿本位币
  // 才会补「非本位币」的 ISO 代码（见 resolveAccountCurrencyText），不传就永远
  // 只有所有人/类型。本位币账户仍然不显示币种。
  const baseCurrency = await getHouseholdBaseCurrency(ctx.householdId);
  const cookieStore = await cookies();
  const accountLabelFields = accountLabelFieldsFromCookieValue(cookieStore.get(ACCOUNT_LABEL_FIELDS_COOKIE)?.value);
  const creditCardLabelMode = cookieStore.get("mmh_credit_card_label_mode")?.value === "full_name" ? "full_name" : "short_last4";
  const creditCardLabelTemplate = normalizeCreditCardLabelTemplate(
    cookieStore.get("mmh_credit_card_label_template")?.value,
    creditCardLabelMode,
  );
  const colorScheme = (cookieStore.get("colorScheme")?.value ?? "red_up_green_down") as "red_up_green_down" | "green_up_red_down";
  const isRedUp = colorScheme === "red_up_green_down";

  const [accounts, insuranceProductCount] = await Promise.all([
    prisma.account.findMany({
      where: { isActive: true, isPlaceholder: { not: true }, kind: { in: [...MONEY_KINDS, ...CREDIT_KINDS] }, ...hidFilter },
      include: { AccountGroup: true, Institution: true, Counterparty: true },
      orderBy: [{ kind: "asc" }, { name: "asc" }],
    }),
    prisma.insuranceProduct.count({ where: hidFilter }),
  ]);

  const creditIds = accounts.filter((account) => account.kind === AccountKind.bank_credit).map((account) => account.id);
  const currentCyclesPromise: Promise<CurrentCreditCycle[]> =
    creditIds.length > 0
      ? prisma.creditCardCycle.findMany({
          where: { accountId: { in: creditIds }, isCurrentCycle: true },
          select: {
            accountId: true,
            statementMonth: true,
            expenseAbs: true,
            income: true,
            effectiveBill: true,
            paid: true,
            cumulativeRemain: true,
            cumulativeOverpaid: true,
            dueDate: true,
          },
        })
      : Promise.resolve([]);
  const [displayBalanceByAccountId, currentCycles, creditBillGroup] = await Promise.all([
    getMaintainedAccountBalances(
      accounts
        .filter((account) => account.kind !== AccountKind.bank_credit)
        .map((account) => ({
          id: account.id,
          kind: account.kind,
          investProductType: account.investProductType,
          billingDay: account.billingDay,
        })),
      hidFilter,
    ),
    currentCyclesPromise,
    loadCreditCardBillGroupBalances(creditIds),
  ]);
  const foreignBillConvertedByAccountId = await loadForeignBillConvertedByAccountMonth({
    accountIds: Array.from(new Set([...creditIds, ...creditBillGroup.billStorageIdByAccountId.values()])),
    householdIdByAccountId: new Map(accounts.map((account) => [account.id, account.householdId])),
    accountCurrencyById: new Map(accounts.map((account) => [account.id, normalizeCurrency(account.currency)])),
  });
  const currentCreditBalanceByAccountId = creditBillGroup.balanceByAccountId;
  const creditBillStorageIdByAccountId = creditBillGroup.billStorageIdByAccountId;
  const cycleByAccountId = new Map<string, CurrentCreditCycle>(currentCycles.map((cycle) => [cycle.accountId, cycle]));

  const creditFxConversion = await convertCurrencyAmounts({
    householdId: ctx.householdId,
    toCurrency: baseCurrency,
    refreshMissing: false,
    amounts: accounts.map((account) => ({ amount: 0, currency: account.currency })),
  });
  const creditFxRateByCurrency = new Map(creditFxConversion.rates.map((rate) => [rate.fromCurrency, rate]));
  const convertCreditToBase = (amount: number, currency: string) => {
    const rate = creditFxRateByCurrency.get(currency)?.rate;
    return rate == null ? 0 : amount * rate;
  };
  const aggregates = await loadFundAggregateBalances(ctx, accounts);
  const moneyRows = accounts
    .filter((account) => MONEY_KINDS.includes(account.kind))
    .map((account) => {
      const display = buildAccountDisplayOption({
        id: account.id,
        name: account.name,
        kind: account.kind,
        numberMasked: account.numberMasked,
        currency: account.currency,
        groupId: account.groupId,
        investProductType: account.investProductType,
        Institution: account.Institution,
        AccountGroup: account.AccountGroup,
        Counterparty: account.Counterparty,
      }, creditCardLabelTemplate, accountRenderSettings(accountLabelFields, baseCurrency));
      return {
        id: account.id,
        name: display.label,
        hoverTitle: display.hoverTitle,
        kind: account.kind,
        groupName: account.AccountGroup?.name?.trim() || t("batchImport.ownerUnset"),
        balance: aggregates.get(account.id) ?? displayBalanceByAccountId.get(account.id) ?? toNumber(account.balance),
        currency: normalizeCurrency(account.currency),
        convertedBalance: (() => {
          const balance = aggregates.get(account.id) ?? displayBalanceByAccountId.get(account.id) ?? toNumber(account.balance);
          const rate = creditFxRateByCurrency.get(normalizeCurrency(account.currency))?.rate;
          return rate == null ? null : balance * rate;
        })(),
        parentId: account.parentId ?? null,
      };
    });

  const moneyAccounts = visibleCurrencyRows(moneyRows, baseCurrency);

  const creditMetricByStorageId = new Map<string, {
    balance: number;
    creditLimit: number;
    currentAmount: number;
    currentBill: number;
    paid: number;
    remain: number;
    dueDate: Date | null;
    currency: string;
  }>();
  for (const account of accounts) {
    if (account.kind !== AccountKind.bank_credit || account.isAggregate) continue;
    const storageId = creditBillStorageIdByAccountId.get(account.id) ?? account.id;
    if (creditMetricByStorageId.has(storageId)) continue;
    // 合并账单组只有主卡有 cycle 行：非主卡也取主卡那一份，组内账单数字才能一致。
    const cycle = cycleByAccountId.get(storageId) ?? cycleByAccountId.get(account.id);
    const foreignConverted = cycle?.statementMonth
      ? foreignBillConvertedByAccountId.get(storageId)?.get(cycle.statementMonth) ?? 0
      : 0;
    const balance = currentCreditBalanceByAccountId.get(account.id)
      ?? (cycle ? creditCardDisplayBalanceFromCurrentCycle(cycle) + foreignConverted : toNumber(account.balance));
    creditMetricByStorageId.set(storageId, {
      balance,
      creditLimit: toNumber(account.creditLimit),
      currentAmount: toNumber(cycle?.income) - toNumber(cycle?.expenseAbs),
      currentBill: toNumber(cycle?.effectiveBill) + foreignConverted,
      paid: toNumber(cycle?.paid),
      remain: toNumber(cycle?.cumulativeRemain) + foreignConverted,
      dueDate: cycle?.dueDate ?? null,
      currency: normalizeCurrency(account.currency),
    });
  }
  // 多币种信用卡父卡：各币种子户账单指标折本位币后汇总。
  const creditParentMetricById = new Map<string, {
    balance: number;
    creditLimit: number;
    currentAmount: number;
    currentBill: number;
    paid: number;
    remain: number;
    dueDate: Date | null;
  }>();
  for (const parent of accounts) {
    if (parent.kind !== AccountKind.bank_credit || !parent.isAggregate) continue;
    const childStorageIds = new Set<string>();
    for (const child of accounts) {
      if (child.kind !== AccountKind.bank_credit || child.isAggregate || child.parentId !== parent.id) continue;
      childStorageIds.add(creditBillStorageIdByAccountId.get(child.id) ?? child.id);
    }
    const childMetrics = Array.from(childStorageIds)
      .map((storageId) => creditMetricByStorageId.get(storageId))
      .filter((metric): metric is NonNullable<typeof metric> => !!metric);
    const sumBase = (pick: (metric: (typeof childMetrics)[number]) => number) =>
      Math.round(childMetrics.reduce((sum, metric) => sum + convertCreditToBase(pick(metric), metric.currency), 0) * 100) / 100;
    creditParentMetricById.set(parent.id, {
      balance: sumBase((metric) => metric.balance),
      creditLimit: convertCreditToBase(toNumber(parent.creditLimit), normalizeCurrency(parent.currency)),
      currentAmount: sumBase((metric) => metric.currentAmount),
      currentBill: sumBase((metric) => metric.currentBill),
      paid: sumBase((metric) => metric.paid),
      remain: sumBase((metric) => metric.remain),
      dueDate: childMetrics[0]?.dueDate ?? null,
    });
  }

  const creditAccounts = accounts
    .filter((account) => account.kind === AccountKind.bank_credit && !account.parentId)
    .map((account) => {
      const display = buildAccountDisplayOption({
        id: account.id,
        name: account.name,
        kind: account.kind,
        numberMasked: account.numberMasked,
        currency: account.currency,
        groupId: account.groupId,
        investProductType: account.investProductType,
        Institution: account.Institution,
        AccountGroup: account.AccountGroup,
        Counterparty: account.Counterparty,
      }, creditCardLabelTemplate, accountRenderSettings(accountLabelFields, baseCurrency));
      const creditBillStorageId = creditBillStorageIdByAccountId.get(account.id) ?? account.id;
      const parentMetric = account.isAggregate ? creditParentMetricById.get(account.id) : null;
      const childMetric = parentMetric ? null : creditMetricByStorageId.get(creditBillStorageId);
      const rawMetric = parentMetric ?? childMetric;
      // 页面上的信用卡数字统一按本位币展示；子户指标原本是自己币种，展示前折算。
      const toBase = (value: number) => (childMetric ? convertCreditToBase(value, childMetric.currency) : value);
      const balance = rawMetric
        ? toBase(rawMetric.balance)
        : convertCreditToBase(toNumber(account.balance), normalizeCurrency(account.currency));
      const creditLimit = rawMetric
        ? toBase(rawMetric.creditLimit)
        : convertCreditToBase(toNumber(account.creditLimit), normalizeCurrency(account.currency));
      const currentAmount = rawMetric ? toBase(rawMetric.currentAmount) : 0;
      const currentBill = rawMetric ? toBase(rawMetric.currentBill) : 0;
      const paid = rawMetric ? toBase(rawMetric.paid) : 0;
      const remain = rawMetric ? toBase(rawMetric.remain) : 0;
      const dueDate = rawMetric?.dueDate ?? null;
      return {
        id: account.id,
        name: display.label,
        hoverTitle: display.hoverTitle,
        kind: account.kind,
        creditBillStorageId,
        // 合并账单组键：与侧边栏折叠用同一份口径（同机构 + 同所有人 + 同币种）。
        // 多币种信用卡父卡余额已汇总各币种子户，不参与按币种的合并折叠。
        creditBillGroupKey: account.creditBillMode === "consolidated" && !account.isAggregate ? buildCreditBillGroupKey(account) : null,
        institutionName: account.Institution?.name?.trim() || account.Institution?.shortName?.trim() || "",
        groupName: account.AccountGroup?.name?.trim() || t("batchImport.ownerUnset"),
        balance,
        creditLimit,
        availableLimit: Math.max(0, creditLimit - Math.max(0, balance)),
        currentAmount,
        billingDay: account.billingDay,
        repaymentDay: account.repaymentDay,
        repaymentOffsetDays: account.repaymentOffsetDays,
        currentBill,
        paid,
        remain,
        dueDate,
        parentId: account.parentId ?? null,
        isAggregate: account.isAggregate === true,
      };
    });

  const assetTotal = moneyAccounts
    .filter((account) => !account.parentId && account.kind !== AccountKind.loan && account.kind !== AccountKind.settlement)
    .reduce((sum, account) => sum + (account.convertedBalance ?? 0), 0);
  const loanTotal = moneyAccounts
    .filter((account) => account.kind === AccountKind.loan || account.kind === AccountKind.settlement)
    .reduce((sum, account) => sum + Math.abs(Math.min(0, account.convertedBalance ?? 0)), 0);
  // 合并账单组内每张卡显示同一份账单余额，合计按账单组去重（组额度仍是每张卡各算）；
  // 多币种子户已由父卡汇总代表，合计只统计根账户，避免双计。
  const creditBillGroupLeaders = (() => {
    const seen = new Set<string>();
    return creditAccounts.filter((account) => {
      if (account.parentId) return false;
      if (seen.has(account.creditBillStorageId)) return false;
      seen.add(account.creditBillStorageId);
      return true;
    });
  })();
  const creditUsedTotal = creditBillGroupLeaders.reduce((sum, account) => sum + Math.max(0, account.balance), 0);
  const creditLimitTotal = creditAccounts
    .filter((account) => !account.parentId)
    .reduce((sum, account) => sum + account.creditLimit, 0);
  const creditAvailableTotal = Math.max(0, creditLimitTotal - creditUsedTotal);
  const creditCurrentAmountTotal = creditBillGroupLeaders.reduce((sum, account) => sum + account.currentAmount, 0);
  const creditBillTotal = creditBillGroupLeaders.reduce((sum, account) => sum + account.currentBill, 0);

  const groupedMoneyAccounts = MONEY_KINDS.map((kind) => ({
    kind,
    label: kindLabel(t, kind),
    accounts: moneyAccounts.filter((account) => account.kind === kind),
  })).filter((group) => group.accounts.length > 0);

  return (
    <>
    <div className="h-full desktop:hidden">
      <MobileAccounts
        assetTotal={assetTotal}
        groups={groupedMoneyAccounts.map((group) => ({
          kind: String(group.kind),
          label: group.label,
          accounts: group.accounts.map((account) => ({ ...account, kind: String(account.kind) })),
        }))}
        baseCurrency={baseCurrency}
        creditAccounts={creditAccounts.map((account) => ({ ...account, kind: String(account.kind) }))}
        activeTab={tab}
        initialMergeConsolidatedCreditCards={cookieStore.get("sidebar_merge_consolidated_credit_cards")?.value === "true"}
        insuranceCount={insuranceProductCount}
        liabilityCount={moneyAccounts.filter((account) => account.kind === AccountKind.loan || account.kind === AccountKind.settlement).length}
        isRedUp={isRedUp}
      />
    </div>
    <div className="hidden h-full desktop:flex desktop:flex-col">
    <div className="flex-1 min-h-0 overflow-auto bg-slate-50">
      <header className="page-header">
        <div className="flex min-h-14 flex-wrap items-center justify-between gap-2 px-4 py-2 md:px-5">
          <div className="min-w-0">
            <div className="text-sm font-semibold text-slate-900">{t("accountsPage.title")}</div>
            <div className="text-xs text-slate-500">{t("accountsPage.subtitle")}</div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
            <TopEntryLauncher defaultAction="transaction" />
            <DepositEntryHost createAction={createTransaction} editAction={editInvestment} />
            <BondEntryHost createAction={createTransaction} editAction={editInvestment} />
          </div>
        </div>
      </header>
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-4 px-4 py-4 md:px-5 md:py-5">
        <section className="panel-surface overflow-hidden">
          <div className="flex flex-col gap-5 px-5 py-5 md:flex-row md:items-end md:justify-between md:px-6">
            <div className="space-y-2">
              <div className="text-xs font-medium tracking-[0.18em] text-slate-400 uppercase">{t("accountsPage.eyebrow")}</div>
              <h1 className="text-2xl font-semibold tracking-tight text-slate-900">{t("accountsPage.title")}</h1>
              <p className="text-sm text-slate-500">{t("accountsPage.description")}</p>
            </div>
            <div className="grid grid-cols-2 gap-3 md:min-w-[420px]">
              <SummaryCard label={t("accountsPage.availableAssets")} value={formatCurrencyMoney(assetTotal, baseCurrency)} />
              <SummaryCard label={t("accountsPage.creditUsed")} value={formatCurrencyMoney(creditUsedTotal, baseCurrency)} />
              <SummaryCard label={t("accountsPage.creditAvailable")} value={formatCurrencyMoney(creditAvailableTotal, baseCurrency)} />
              <SummaryCard label={t("overview.loanBalance")} value={formatCurrencyMoney(loanTotal, baseCurrency)} />
            </div>
          </div>
          <div className="border-t border-slate-100 bg-slate-50/70 px-4 py-3">
            <div className="flex items-center gap-2">
              <TabLink href="/accounts" active={tab === "assets"} label={t("accountsPage.tab.assets")} />
              <TabLink href="/accounts?tab=credit" active={tab === "credit"} label={t("nav.creditCards")} />
            </div>
          </div>
        </section>

        {tab === "credit" ? (
          <section className="grid grid-cols-1 gap-4 xl:grid-cols-[0.9fr_1.2fr]">
            <div className="panel-surface">
              <div className="panel-header">
                <div className="flex items-center gap-2 text-sm font-semibold text-slate-800">
                  <CreditCard className="h-4 w-4 text-amber-500" />
                  {t("accountsPage.creditSummaryTitle")}
                </div>
                <div className="text-xs text-slate-400">{t("accountsPage.creditCardCount", { count: creditAccounts.length })}</div>
              </div>
              <div className="grid grid-cols-2 gap-3 px-4 py-4 md:grid-cols-3">
                <SummaryCard label={t("accountsPage.limitTotal")} value={formatCurrencyMoney(creditLimitTotal, baseCurrency)} compact />
                <SummaryCard label={t("accountsPage.usedLimit")} value={formatCurrencyMoney(creditUsedTotal, baseCurrency)} compact />
                <SummaryCard label={t("accountsPage.availableLimit")} value={formatCurrencyMoney(creditAvailableTotal, baseCurrency)} compact />
                <SummaryCard label={t("creditBillSummary.colNetAmount")} value={formatCurrencyMoney(creditCurrentAmountTotal, baseCurrency)} compact />
                <SummaryCard label={t("creditBill.currentBill")} value={formatCurrencyMoney(creditBillTotal, baseCurrency)} compact />
              </div>
            </div>

            <div className="panel-surface">
              <div className="panel-header">
                <div className="flex items-center gap-2 text-sm font-semibold text-slate-800">
                  <Wallet className="h-4 w-4 text-blue-500" />
                  {t("accountsPage.creditDetailTitle")}
                </div>
                <div className="text-xs text-slate-400">{t("accountsPage.creditDetailHint")}</div>
              </div>
              <div className="divide-y divide-slate-100">
                {creditAccounts.length > 0 ? (
                  creditAccounts.map((account) => (
                    <Link key={account.id} href={`/?accountId=${account.id}&view=bill`} title={account.hoverTitle} className="block px-4 py-4 hover:bg-slate-50">
                      <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
                        <div className="min-w-0">
                          <div className="truncate text-sm font-semibold text-slate-800" title={account.hoverTitle}>{account.name}</div>
                          <div className="mt-1 flex flex-wrap gap-2 text-[11px] text-slate-500">
                            <span className="rounded bg-slate-100 px-1.5 py-0.5">{account.groupName}</span>
                            <span>{account.billingDay ? t("settings.accounts.billingDay", { day: billingDayDisplayValue(account.billingDay, t) }) : t("liabilities.notSet")}</span>
                            <span>{account.repaymentOffsetDays != null ? t("settings.accounts.repaymentOffsetDays", { days: account.repaymentOffsetDays }) : account.repaymentDay ? t("settings.accounts.repaymentDay", { day: account.repaymentDay }) : t("liabilities.notSet")}</span>
                            <span>{t("depositShell.colMaturityDate")} {dateLabel(t, account.dueDate)}</span>
                          </div>
                        </div>
                        <div className="text-left md:text-right">
                          <div className="text-xs text-slate-400">{t("accountsPage.usedLimit")}</div>
                          <div className={`mt-1 text-sm font-semibold tabular-nums ${pnlClassFromRedUp(-account.balance, isRedUp, "strong")}`}>
                            {formatCurrencyMoney(-account.balance, baseCurrency)}
                          </div>
                        </div>
                      </div>
                      <div className="mt-3 grid grid-cols-2 gap-2 text-xs md:grid-cols-5">
                        <MiniMetric label={t("settings.accounts.creditLimitLabel")} value={formatCurrencyMoney(account.creditLimit, baseCurrency)} />
                        <MiniMetric label={t("accountsPage.available")} value={formatCurrencyMoney(account.availableLimit, baseCurrency)} />
                        <MiniMetric label={t("creditBillSummary.colNetAmount")} value={formatCurrencyMoney(account.currentAmount, baseCurrency)} valueClass={liabilityMoneyClassRedUp(account.currentAmount, isRedUp)} />
                        <MiniMetric label={t("creditBill.currentBill")} value={formatCurrencyMoney(account.currentBill, baseCurrency)} valueClass={liabilityMoneyClassRedUp(account.currentBill, isRedUp)} />
                        <MiniMetric label={t("accountsPage.repayRemain")} value={formatCurrencyMoney(account.remain, baseCurrency)} valueClass={liabilityMoneyClassRedUp(account.remain, isRedUp)} />
                      </div>
                    </Link>
                  ))
                ) : (
                  <div className="px-4 py-10 text-center text-sm text-slate-400">{t("accountsPage.noCreditAccounts")}</div>
                )}
              </div>
            </div>
          </section>
        ) : (
          <section className="grid grid-cols-1 gap-4 xl:grid-cols-[0.85fr_1.25fr]">
            <div className="panel-surface">
              <div className="panel-header">
                <div className="flex items-center gap-2 text-sm font-semibold text-slate-800">
                  <Landmark className="h-4 w-4 text-blue-500" />
                  {t("accountsPage.groupSummaryTitle")}
                </div>
                <div className="text-xs text-slate-400">{t("invest.accountCount", { count: moneyAccounts.length })}</div>
              </div>
              <div className="space-y-3 px-4 py-4">
                {groupedMoneyAccounts.map((group) => {
                  const total = group.accounts
                    .filter((account) => !account.parentId)
                    .reduce((sum, account) => sum + (account.convertedBalance ?? 0), 0);
                  const Icon = KIND_ICON[group.kind] ?? Wallet;
                  return (
                    <div key={group.kind} className="rounded-lg border border-slate-100 bg-slate-50/80 px-4 py-3">
                      <div className="flex items-center gap-3">
                        <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-white text-slate-500 shadow-sm">
                          <Icon className="h-4 w-4" />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="text-sm font-medium text-slate-700">{group.label}</div>
                          <div className={`text-base font-semibold tabular-nums ${neutralMoneyClass(total)}`}>{formatCurrencyMoney(total, baseCurrency)}</div>
                        </div>
                        <div className="text-xs text-slate-400">{t("settings.accounts.kindCount", { count: group.accounts.length })}</div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="panel-surface">
              <div className="panel-header">
                <div className="flex items-center gap-2 text-sm font-semibold text-slate-800">
                  <Wallet className="h-4 w-4 text-cyan-500" />
                  {t("accountsPage.accountDetailTitle")}
                </div>
                <div className="text-xs text-slate-400">{t("accountsPage.accountDetailHint")}</div>
              </div>
              <div className="divide-y divide-slate-100">
                {moneyAccounts.length > 0 ? (
                  moneyAccounts.map((account) => {
                    const Icon = KIND_ICON[account.kind] ?? Wallet;
                    const detailView =
                      String(account.kind) === "deposit"
                        ? "deposit"
                        : account.kind === "loan" || account.kind === "settlement"
                          ? "liability"
                          : "detail";
                    return (
                      <Link key={account.id} href={`/?accountId=${account.id}&view=${detailView}`} title={account.hoverTitle} className="flex items-center gap-3 px-4 py-3 hover:bg-slate-50">
                        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-500">
                          <Icon className="h-4 w-4" />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-sm font-semibold text-slate-800" title={account.hoverTitle}>{account.name}</div>
                          <div className="mt-1 flex flex-wrap gap-2 text-[11px] text-slate-500">
                            <span>{kindLabel(t, account.kind)}</span>
                            <span className="rounded bg-slate-100 px-1.5 py-0.5">{account.groupName}</span>
                          </div>
                        </div>
                        <div className={`shrink-0 text-sm font-semibold tabular-nums ${account.kind === AccountKind.loan || account.kind === AccountKind.settlement ? liabilityMoneyClass(account.balance, isRedUp) : neutralMoneyClass(account.balance)}`}>
                          {formatCurrencyMoney(account.balance, account.currency)}
                        </div>
                      </Link>
                    );
                  })
                ) : (
                  <div className="px-4 py-10 text-center text-sm text-slate-400">{t("accountsPage.noMoneyAccounts")}</div>
                )}
              </div>
            </div>
          </section>
        )}
      </div>
    </div>
    </div>
    </>
  );
}

function TabLink({ href, active, label }: { href: string; active: boolean; label: string }) {
  return (
    <Link
      href={href}
      className={`rounded-lg px-4 py-2 text-sm transition-colors ${
        active
          ? "bg-white text-blue-700 shadow-sm ring-1 ring-blue-100"
          : "text-slate-500 hover:bg-white/70 hover:text-slate-700"
      }`}
    >
      {label}
    </Link>
  );
}

function SummaryCard({ label, value, compact = false }: { label: string; value: string; compact?: boolean }) {
  return (
    <div className={`rounded-lg border border-slate-100 bg-slate-50/80 ${compact ? "px-3 py-2" : "px-4 py-3"}`}>
      <div className="text-xs text-slate-500">{label}</div>
      <div className="mt-1 text-sm font-semibold tabular-nums text-slate-900">{value}</div>
    </div>
  );
}

function MiniMetric({ label, value, valueClass = "text-slate-800" }: { label: string; value: string; valueClass?: string }) {
  return (
    <div className="rounded-lg bg-slate-50 px-3 py-2">
      <div className="text-[11px] text-slate-400">{label}</div>
      <div className={`mt-1 font-medium tabular-nums ${valueClass}`}>{value}</div>
    </div>
  );
}
