"use client";

import { useEffect, useState, type ComponentProps } from "react";
import { EntryModalShell } from "@/components/EntryModalShell";
import { StockTransactionFormModal } from "@/components/StockTransactionFormModal";
import { InvestmentFormModal } from "@/components/InvestmentFormModal";
import { WealthFormModal } from "@/components/WealthFormModal";
import { DepositFormModal } from "@/components/DepositFormModal";
import { InsuranceFormModal } from "@/components/InsuranceFormModal";
import { PropertyFormModal } from "@/components/PropertyFormModal";
import { LiabilityTransactionModal } from "@/components/LiabilityTransactionModal";
import { useI18n } from "@/lib/i18n";

/** 胶囊菜单「期初建账」打开的窗口事件。 */
export const OPENING_SETUP_OPEN_EVENT = "mmh:opening-setup:open";

type StockProps = ComponentProps<typeof StockTransactionFormModal>;
type InvestmentProps = ComponentProps<typeof InvestmentFormModal>;
type WealthProps = ComponentProps<typeof WealthFormModal>;
type DepositProps = ComponentProps<typeof DepositFormModal>;
type InsuranceProps = ComponentProps<typeof InsuranceFormModal>;
type PropertyProps = ComponentProps<typeof PropertyFormModal>;
type LiabilityProps = ComponentProps<typeof LiabilityTransactionModal>;

type Props = {
  stock: Pick<
    StockProps,
    | "stockAccounts"
    | "stockAccountSSOptions"
    | "cashAccounts"
    | "cashAccountSSOptions"
    | "editInvestmentAction"
  >;
  investment: Pick<
    InvestmentProps,
    | "cashAccounts"
    | "investmentAccounts"
    | "cashAccountSSOptions"
    | "investmentAccountSSOptions"
    | "metalTypes"
    | "metalUnits"
    | "nestedFieldData"
    | "holdings"
    | "allEntries"
    | "createAction"
    | "propertyAccounts"
    | "extractAction"
    | "fundUnitsDecimals"
  >;
  wealth: Pick<
    WealthProps,
    | "cashAccounts"
    | "investmentAccounts"
    | "cashAccountSSOptions"
    | "investmentAccountSSOptions"
    | "wealthHoldingOptions"
    | "nestedFieldData"
    | "createAction"
    | "editAction"
  >;
  deposit: Pick<
    DepositProps,
    | "cashAccounts"
    | "investmentAccounts"
    | "cashAccountSSOptions"
    | "investmentAccountSSOptions"
    | "redeemLotOptions"
    | "allRedeemLotOptions"
    | "nestedFieldData"
    | "createAction"
    | "editAction"
    | "renewAction"
    | "payInterestAction"
  >;
  insurance: Pick<InsuranceProps, "cashAccounts" | "cashAccountSSOptions" | "nestedFieldData">;
  property: Pick<
    PropertyProps,
    | "propertyAccounts"
    | "propertyAccountSSOptions"
    | "cashAccounts"
    | "cashAccountSSOptions"
    | "nestedFieldData"
    | "defaultPropertyAccountId"
    | "defaultAssetType"
  >;
  loan: Pick<
    LiabilityProps,
    | "liabilityAccounts"
    | "cashAccounts"
    | "liabilityObjectOptions"
    | "cashAccountSSOptions"
    | "nestedFieldData"
    | "expenseCategories"
    | "fixedAssetAccounts"
    | "fixedAssetAccountSSOptions"
    | "action"
  >;
  settlement: Pick<
    LiabilityProps,
    | "liabilityAccounts"
    | "cashAccounts"
    | "liabilityObjectOptions"
    | "cashAccountSSOptions"
    | "nestedFieldData"
    | "action"
  >;
};

type TabId = "stock" | "fund" | "money" | "wealth" | "deposit" | "insurance" | "property" | "loan" | "settlement";

/** 各类资产保存成功事件：任一落地即关窗（数据刷新由事件自己的监听方处理）。 */
const SUCCESS_EVENTS = [
  "mmh:stock:create:success",
  "mmh:create-transaction:success",
  "mmh:wealth:create:success",
  "mmh:deposit:create:success",
  "mmh:insurance:create:success",
  "mmh:property:create:success",
  "mmh:settlement:create:success",
];

/**
 * 胶囊菜单「期初建账」统一窗口：一个窗口内用 FT 页签切换全部期初类科目
 * （股票 / 开放式基金 / 货币基金 / 理财 / 存款 / 保险 / 固定资产 / 贷款 / 往来款），每个页签复用对应科目现有的
 * 单笔表单（以 `embedded` 模式嵌入，只出字段与保存按钮，整窗外壳由本窗口提供）。
 * 各表单在 `embedded` 下都以「期初建账」口径打开（无资金来源、单边分录、source=opening）。
 */
export function OpeningSetupModal({ stock, investment, wealth, deposit, insurance, property, loan, settlement }: Props) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<TabId>("stock");

  useEffect(() => {
    const onOpen = () => {
      setTab("stock");
      setOpen(true);
    };
    window.addEventListener(OPENING_SETUP_OPEN_EVENT, onOpen);
    return () => window.removeEventListener(OPENING_SETUP_OPEN_EVENT, onOpen);
  }, []);

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    for (const name of SUCCESS_EVENTS) window.addEventListener(name, close);
    return () => {
      for (const name of SUCCESS_EVENTS) window.removeEventListener(name, close);
    };
  }, [open]);

  if (!open) return null;

  const tabs = [
    { id: "stock", label: t("entry.kind.stock") },
    { id: "fund", label: t("investment.product.fund") },
    { id: "money", label: t("investment.product.money") },
    { id: "wealth", label: t("entry.kind.wealth") },
    { id: "deposit", label: t("entry.kind.deposit") },
    { id: "insurance", label: t("entry.kind.insurance") },
    { id: "property", label: t("entry.kind.property") },
    { id: "loan", label: t("entry.kind.loan") },
    { id: "settlement", label: t("entry.kind.settlement") },
  ];

  return (
    <EntryModalShell
      open={open}
      heightKey="opening-setup"
      width="lg"
      title={t("openingSetup.button")}
      onClose={() => setOpen(false)}
      onSubmit={(event) => event.preventDefault()}
      formless
      compactTabs
      tabs={tabs}
      activeTabId={tab}
      onTabChange={(id) => setTab(id as TabId)}
    >
      {tab === "stock" ? <StockTransactionFormModal embedded {...stock} /> : null}
      {tab === "fund" || tab === "money" ? (
        <InvestmentFormModal
          key={tab}
          mode="create"
          embedded
          hideTrigger
          listenCreateEvents={false}
          accountId=""
          accountProductType={tab}
          {...investment}
        />
      ) : null}
      {tab === "wealth" ? (
        <WealthFormModal mode="create" family="wealth" embedded accountId="" {...wealth} />
      ) : null}
      {tab === "deposit" ? <DepositFormModal mode="create" embedded accountId="" {...deposit} /> : null}
      {tab === "insurance" ? <InsuranceFormModal mode="create" embedded accountId="" {...insurance} /> : null}
      {tab === "property" ? <PropertyFormModal embedded {...property} /> : null}
      {tab === "loan" ? (
        <LiabilityTransactionModal dialogType="loan" embedded showTriggerButton={false} {...loan} />
      ) : null}
      {tab === "settlement" ? (
        <LiabilityTransactionModal dialogType="settlement" embedded showTriggerButton={false} {...settlement} />
      ) : null}
    </EntryModalShell>
  );
}
