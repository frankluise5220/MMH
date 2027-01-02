"use client";

import { useEffect, useMemo } from "react";

import { BondFormModal } from "@/components/BondFormModal";
import { DepositFormModal } from "@/components/DepositFormModal";
import { ExchangeFundEntryHost } from "@/components/ExchangeFundEntryHost";
import { InsuranceFormModal } from "@/components/InsuranceFormModal";
import { InvestmentFormModal } from "@/components/InvestmentFormModal";
import { LiabilityTransactionModal } from "@/components/LiabilityTransactionModal";
import { OpeningSetupModal } from "@/components/OpeningSetupModal";
import { PropertyFormModal } from "@/components/PropertyFormModal";
import { StockTransactionFormModal } from "@/components/StockTransactionFormModal";
import { TransactionFormModal } from "@/components/TransactionFormModal";
import { WealthFormModal } from "@/components/WealthFormModal";
import {
  isDepositAccount,
  isInsuranceCashAccount,
  isLoanOrSettlementAccountKind,
  isPureInvestmentAccount,
} from "@/lib/account-kind-utils";
import { createLiabilityTransaction } from "@/lib/server/sidebar-actions/liability-actions";
import { extractMetalToFixedAsset } from "@/lib/server/sidebar-actions/metal-actions";
import {
  createTransaction,
  editInvestment,
  payDepositInterest,
  renewDeposit,
} from "@/lib/server/sidebar-actions/transaction-actions";

export type OverviewEntryFormAccount = {
  id: string;
  name?: string;
  label: string;
  listLabel?: string;
  subLabel?: string;
  title?: string;
  accountLast4?: string;
  kind?: string;
  currency?: string | null;
  groupId?: string | null;
  institutionId?: string | null;
  institutionType?: string | null;
  counterpartyId?: string | null;
  investProductType?: string | null;
  fixedAssetType?: string | null;
  loanType?: "other" | "home" | "mortgage" | "consumer" | null;
  liabilityDirection?: "payable" | "receivable" | null;
  isAggregate?: boolean;
  accountParentId?: string | null;
  allowForeignCurrency?: boolean | null;
  billingDay?: number | null;
  isSettlementAccount?: boolean;
  isConsumerLoan?: boolean;
};

export type OverviewEntryFormCategory = {
  id: string;
  label: string;
  parentId: string | null;
  type: string;
  sortOrder?: number;
  isSystem?: boolean;
};

export type OverviewEntryFormTag = {
  id: string;
  name: string;
  color?: string | null;
  isActive?: boolean | null;
};

export type OverviewEntryMetalType = {
  id: string;
  code: string;
  name: string;
  shortName?: string | null;
};

export type OverviewEntryMetalUnit = {
  id: string;
  code: string;
  name: string;
  symbol?: string | null;
  decimals?: number | null;
};

export type OverviewEntryFormOptions = {
  baseCurrency: string;
  /** 收支落账候选账户。 */
  accounts: OverviewEntryFormAccount[];
  /** 转账来源候选账户。 */
  transferAccounts: OverviewEntryFormAccount[];
  /** 全部启用账户：投资 / 股票 / 存款 / 负债等弹窗从这里按类型筛。 */
  allAccounts: OverviewEntryFormAccount[];
  expenseCategories: OverviewEntryFormCategory[];
  incomeCategories: OverviewEntryFormCategory[];
  advanceCategories: OverviewEntryFormCategory[];
  tags: OverviewEntryFormTag[];
  metalTypes: OverviewEntryMetalType[];
  metalUnits: OverviewEntryMetalUnit[];
  nestedFieldData: Record<string, Array<{ id: string; name: string; type?: string }>>;
};

/**
 * 概览页记账弹窗宿主：按需加载（`OverviewQuickEntry` 用 `next/dynamic` 引它）。
 * 挂载与首页同一套记账窗口（收支、股票、场内基金、固定资产、基金/货基/贵金属、
 * 理财、债券、存款、保险、期初建账、往来款、贷款），打开动作由父层派发事件驱动。
 */
export default function OverviewEntryFormModal({
  options,
  defaultAccountId,
  onReady,
}: {
  options: OverviewEntryFormOptions;
  defaultAccountId?: string;
  onReady?: () => void;
}) {
  const accounts = options.allAccounts;
  const derived = useMemo(() => {
    const cashAccounts = accounts.filter(
      (account) =>
        account.isAggregate !== true &&
        (account.kind === "bank_debit" || account.kind === "cash" || account.kind === "ewallet"),
    );
    const insuranceCashAccounts = accounts.filter(isInsuranceCashAccount);
    const investmentAccounts = accounts.filter(
      (account) => account.isAggregate !== true && (isPureInvestmentAccount(account) || isDepositAccount(account)),
    );
    const stockAccounts = investmentAccounts.filter((account) => account.investProductType === "stock");
    const exchangeFundAccounts = investmentAccounts.filter((account) => account.investProductType === "exchange_fund");
    const propertyAccounts = investmentAccounts.filter((account) => account.investProductType === "property");
    const metalPropertyAccounts = propertyAccounts.filter((account) => account.fixedAssetType === "collectible");
    const bondAccounts = investmentAccounts.filter((account) => account.investProductType === "bond");
    const wealthAccounts = investmentAccounts.filter(
      (account) => account.investProductType === "wealth" || account.investProductType === "advisor",
    );
    const metalAccounts = investmentAccounts.filter((account) => account.investProductType === "metal");
    const fundAccounts = investmentAccounts.filter(
      (account) => account.investProductType === "fund" || account.investProductType === "money",
    );
    const depositAccounts = accounts.filter(isDepositAccount);
    const insuranceAccounts = accounts.filter((account) => account.kind === "insurance");

    const liabilityAccounts = accounts.filter((account) => isLoanOrSettlementAccountKind(account.kind));
    const toLiabilityOption = (account: OverviewEntryFormAccount, isInstitutionLoan: boolean) => ({
      id: account.id,
      label: account.label,
      subLabel: account.subLabel,
      title: account.title,
      accountLast4: account.accountLast4,
      kind: account.kind,
      institutionId: account.institutionId ?? null,
      counterpartyId: account.counterpartyId ?? null,
      institutionType: account.institutionType ?? null,
      isInstitutionLoan,
      isConsumerLoan: account.isConsumerLoan === true,
      liabilityDirection: (account.liabilityDirection ?? null) as "payable" | "receivable" | null,
    });
    const settlementDialogAccounts = liabilityAccounts
      .filter((account) => !!account.counterpartyId)
      .map((account) => toLiabilityOption(account, false));
    const loanDialogAccounts = liabilityAccounts
      .filter((account) => account.loanType === "other" || (!!account.institutionId && !account.counterpartyId))
      .map((account) => toLiabilityOption(account, !!account.institutionId && !account.counterpartyId));

    return {
      cashAccounts,
      insuranceCashAccounts,
      investmentAccounts,
      stockAccounts,
      exchangeFundAccounts,
      propertyAccounts,
      metalPropertyAccounts,
      bondAccounts,
      wealthAccounts,
      metalAccounts,
      fundAccounts,
      depositAccounts,
      insuranceAccounts,
      settlementDialogAccounts,
      loanDialogAccounts,
    };
  }, [accounts]);

  // 子组件的 effect 先于父组件执行：这里触发时下面所有弹窗都已注册好事件监听。
  useEffect(() => {
    onReady?.();
  }, [onReady]);

  const cashAccountId = defaultAccountId || "";
  const investmentAccountId = derived.fundAccounts[0]?.id ?? derived.investmentAccounts[0]?.id ?? "";

  return (
    <>
      <TransactionFormModal
        accounts={options.accounts}
        transferAccounts={options.transferAccounts}
        fixedAssetAccounts={derived.propertyAccounts}
        fixedAssetAccountSSOptions={derived.propertyAccounts}
        expenseCategories={options.expenseCategories}
        incomeCategories={options.incomeCategories}
        advanceCategories={options.advanceCategories}
        allTags={options.tags}
        nestedFieldData={options.nestedFieldData}
        defaultAccountId={defaultAccountId || undefined}
        action={createTransaction}
        baseCurrency={options.baseCurrency}
        hideTrigger
      />
      <StockTransactionFormModal
        defaultStockAccountId={derived.stockAccounts[0]?.id ?? ""}
        defaultCashAccountId={cashAccountId}
        stockAccounts={derived.stockAccounts}
        stockAccountSSOptions={derived.stockAccounts}
        cashAccounts={derived.cashAccounts}
        cashAccountSSOptions={derived.cashAccounts}
        editInvestmentAction={editInvestment}
      />
      <ExchangeFundEntryHost
        accountOptions={derived.exchangeFundAccounts}
        cashAccountOptions={derived.cashAccounts}
        defaultAccountId={derived.exchangeFundAccounts[0]?.id ?? ""}
        defaultCashAccountId={cashAccountId}
        nestedFieldData={options.nestedFieldData}
      />
      <PropertyFormModal
        defaultPropertyAccountId={derived.propertyAccounts[0]?.id ?? ""}
        defaultCashAccountId={cashAccountId}
        propertyAccounts={derived.propertyAccounts}
        propertyAccountSSOptions={derived.propertyAccounts}
        cashAccounts={derived.cashAccounts}
        cashAccountSSOptions={derived.cashAccounts}
        nestedFieldData={options.nestedFieldData}
      />
      <InvestmentFormModal
        mode="create"
        hideTrigger
        accountId={investmentAccountId}
        cashAccounts={derived.cashAccounts}
        investmentAccounts={derived.investmentAccounts}
        cashAccountSSOptions={derived.cashAccounts}
        investmentAccountSSOptions={derived.investmentAccounts}
        metalTypes={options.metalTypes}
        metalUnits={options.metalUnits}
        nestedFieldData={options.nestedFieldData}
        createAction={createTransaction}
        propertyAccounts={derived.metalPropertyAccounts}
        extractAction={extractMetalToFixedAsset}
      />
      <WealthFormModal
        mode="create"
        family="wealth"
        accountId={derived.wealthAccounts[0]?.id ?? investmentAccountId}
        cashAccounts={derived.cashAccounts}
        investmentAccounts={derived.investmentAccounts}
        cashAccountSSOptions={derived.cashAccounts}
        investmentAccountSSOptions={derived.investmentAccounts}
        nestedFieldData={options.nestedFieldData}
        createAction={createTransaction}
        editAction={editInvestment}
      />
      <BondFormModal
        mode="create"
        accountId={derived.bondAccounts[0]?.id ?? investmentAccountId}
        cashAccounts={derived.cashAccounts}
        investmentAccounts={derived.investmentAccounts}
        cashAccountSSOptions={derived.cashAccounts}
        investmentAccountSSOptions={derived.investmentAccounts}
        nestedFieldData={options.nestedFieldData}
        createAction={createTransaction}
        editAction={editInvestment}
      />
      <DepositFormModal
        mode="create"
        accountId={derived.depositAccounts[0]?.id ?? investmentAccountId}
        cashAccounts={derived.cashAccounts}
        investmentAccounts={derived.investmentAccounts}
        cashAccountSSOptions={derived.cashAccounts}
        investmentAccountSSOptions={derived.investmentAccounts}
        nestedFieldData={options.nestedFieldData}
        createAction={createTransaction}
        editAction={editInvestment}
        renewAction={renewDeposit}
        payInterestAction={payDepositInterest}
      />
      <InsuranceFormModal
        mode="create"
        accountId={derived.insuranceAccounts[0]?.id ?? ""}
        cashAccounts={derived.insuranceCashAccounts}
        cashAccountSSOptions={derived.insuranceCashAccounts}
        nestedFieldData={options.nestedFieldData}
      />
      <OpeningSetupModal
        stock={{
          stockAccounts: derived.stockAccounts,
          stockAccountSSOptions: derived.stockAccounts,
          cashAccounts: derived.cashAccounts,
          cashAccountSSOptions: derived.cashAccounts,
          editInvestmentAction: editInvestment,
        }}
        investment={{
          cashAccounts: derived.cashAccounts,
          investmentAccounts: derived.investmentAccounts,
          cashAccountSSOptions: derived.cashAccounts,
          investmentAccountSSOptions: derived.investmentAccounts,
          metalTypes: options.metalTypes,
          metalUnits: options.metalUnits,
          nestedFieldData: options.nestedFieldData,
          createAction: createTransaction,
          propertyAccounts: derived.metalPropertyAccounts,
          extractAction: extractMetalToFixedAsset,
        }}
        wealth={{
          cashAccounts: derived.cashAccounts,
          investmentAccounts: derived.investmentAccounts,
          cashAccountSSOptions: derived.cashAccounts,
          investmentAccountSSOptions: derived.investmentAccounts,
          nestedFieldData: options.nestedFieldData,
          createAction: createTransaction,
          editAction: editInvestment,
        }}
        deposit={{
          cashAccounts: derived.cashAccounts,
          investmentAccounts: derived.investmentAccounts,
          cashAccountSSOptions: derived.cashAccounts,
          investmentAccountSSOptions: derived.investmentAccounts,
          nestedFieldData: options.nestedFieldData,
          createAction: createTransaction,
          editAction: editInvestment,
          renewAction: renewDeposit,
          payInterestAction: payDepositInterest,
        }}
        insurance={{
          cashAccounts: derived.insuranceCashAccounts,
          cashAccountSSOptions: derived.insuranceCashAccounts,
          nestedFieldData: options.nestedFieldData,
        }}
        property={{
          propertyAccounts: derived.propertyAccounts,
          propertyAccountSSOptions: derived.propertyAccounts,
          cashAccounts: derived.cashAccounts,
          cashAccountSSOptions: derived.cashAccounts,
          nestedFieldData: options.nestedFieldData,
          defaultPropertyAccountId: derived.propertyAccounts[0]?.id ?? "",
        }}
        loan={{
          liabilityAccounts: derived.loanDialogAccounts,
          cashAccounts: derived.cashAccounts,
          cashAccountSSOptions: derived.cashAccounts,
          nestedFieldData: options.nestedFieldData,
          expenseCategories: options.expenseCategories,
          fixedAssetAccounts: derived.propertyAccounts,
          fixedAssetAccountSSOptions: derived.propertyAccounts,
          action: createLiabilityTransaction,
        }}
        settlement={{
          liabilityAccounts: derived.settlementDialogAccounts,
          cashAccounts: derived.cashAccounts,
          cashAccountSSOptions: derived.cashAccounts,
          nestedFieldData: options.nestedFieldData,
          action: createLiabilityTransaction,
        }}
        other={{
          groupOptions: options.nestedFieldData.groupId ?? [],
        }}
      />
      <LiabilityTransactionModal
        dialogType="settlement"
        liabilityAccounts={derived.settlementDialogAccounts}
        cashAccounts={derived.cashAccounts}
        cashAccountSSOptions={derived.cashAccounts}
        nestedFieldData={options.nestedFieldData}
        defaultCashAccountId={cashAccountId}
        action={createLiabilityTransaction}
        showTriggerButton={false}
      />
      <LiabilityTransactionModal
        dialogType="loan"
        liabilityAccounts={derived.loanDialogAccounts}
        cashAccounts={derived.cashAccounts}
        cashAccountSSOptions={derived.cashAccounts}
        nestedFieldData={options.nestedFieldData}
        expenseCategories={options.expenseCategories}
        fixedAssetAccounts={derived.propertyAccounts}
        fixedAssetAccountSSOptions={derived.propertyAccounts}
        defaultCashAccountId={cashAccountId}
        action={createLiabilityTransaction}
        showTriggerButton={false}
      />
    </>
  );
}
