"use client";

import { useEffect, useState, type ComponentProps, type FormEvent } from "react";
import { CalcInput } from "@/components/CalcInput";
import { ClearableNoteField } from "@/components/ClearableNoteField";
import { DateStepper } from "@/components/DateStepper";
import { EntryModalShell } from "@/components/EntryModalShell";
import { SmartSelect, notifySmartSelectOptionCreated } from "@/components/SmartSelect";
import { StockTransactionFormModal } from "@/components/StockTransactionFormModal";
import { InvestmentFormModal } from "@/components/InvestmentFormModal";
import { WealthFormModal } from "@/components/WealthFormModal";
import { DepositFormModal } from "@/components/DepositFormModal";
import { InsuranceFormModal } from "@/components/InsuranceFormModal";
import { PropertyFormModal } from "@/components/PropertyFormModal";
import { LiabilityTransactionModal } from "@/components/LiabilityTransactionModal";
import { dispatchFinanceDataChanged } from "@/lib/client/refresh";
import { notifySettingsDataChanged } from "@/lib/client/settingsCache";
import { todayDateLocalYmd } from "@/lib/date-utils";
import { useI18n } from "@/lib/i18n";

/** 胶囊菜单「期初建账」打开的窗口事件。 */
export const OPENING_SETUP_OPEN_EVENT = "mmh:opening-setup:open";
/** 期初「其他」账户保存成功后关闭窗口的事件（不误发交易成功事件）。 */
export const OPENING_SETUP_SUCCESS_EVENT = "mmh:opening-setup:success";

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
  other: {
    groupOptions: Array<{ id: string; name: string }>;
  };
};

type TabId = "stock" | "fund" | "money" | "wealth" | "deposit" | "insurance" | "property" | "loan" | "settlement" | "other";

/** 各类资产保存成功事件：任一落地即关窗（数据刷新由事件自己的监听方处理）。 */
const SUCCESS_EVENTS = [
  "mmh:stock:create:success",
  "mmh:create-transaction:success",
  "mmh:wealth:create:success",
  "mmh:deposit:create:success",
  "mmh:insurance:create:success",
  "mmh:property:create:success",
  "mmh:settlement:create:success",
  OPENING_SETUP_SUCCESS_EVENT,
];

/**
 * 「其他」存量账户（公积金 / 社保 / 个人养老金等）：直接建 AccountKind.other 账户，
 * 通过账户自带的初始余额锚点写入期初余额，不生成收支 / 转账交易，也不改动其他账户余额。
 */
function OpeningOtherAssetForm({ groupOptions }: { groupOptions: Array<{ id: string; name: string }> }) {
  const { t } = useI18n();
  const [name, setName] = useState("");
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(() => todayDateLocalYmd());
  const [groupId, setGroupId] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError(t("openingSetup.other.nameRequired"));
      return;
    }
    const trimmedAmount = amount.trim();
    if (!trimmedAmount || !Number.isFinite(Number(trimmedAmount)) || Number(trimmedAmount) < 0) {
      setError(t("openingSetup.other.amountRequired"));
      return;
    }
    setSaving(true);
    setError("");
    try {
      const response = await fetch("/api/v1/accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: trimmedName,
          kind: "other",
          initialBalance: trimmedAmount,
          initialBalanceDate: date,
          ...(groupId ? { groupId } : {}),
          ...(note.trim() ? { note: note.trim() } : {}),
        }),
      });
      const data = await response.json();
      const created = data?.account;
      if (!response.ok || !data?.ok || !created?.id) {
        setError(typeof data?.error === "string" ? data.error : t("openingSetup.other.saveFailed"));
        return;
      }
      notifySmartSelectOptionCreated({ id: created.id, label: created.name, subLabel: t("account.kind.other") });
      void notifySettingsDataChanged({ scope: "accounts", reason: "opening-setup:other:create", prefetch: true });
      dispatchFinanceDataChanged({ reason: "opening-setup:other:create", accountIds: [created.id] });
      window.dispatchEvent(new CustomEvent(OPENING_SETUP_SUCCESS_EVENT));
    } catch {
      setError(t("openingSetup.other.saveFailed"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="space-y-3" onSubmit={handleSubmit}>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <div className="form-label">{t("openingSetup.other.name")} <span className="text-red-500">*</span></div>
          <input
            type="text"
            className="form-input"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={t("openingSetup.other.namePlaceholder")}
          />
        </div>
        <div className="space-y-1">
          <div className="form-label">{t("openingSetup.other.amount")} <span className="text-red-500">*</span></div>
          <CalcInput
            value={amount}
            onChange={setAmount}
            label={t("openingSetup.other.amount")}
            placeholder={t("liabilityTx.placeholder.exampleAmount")}
            precision={2}
          />
        </div>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <div className="form-label">{t("openingSetup.other.date")}</div>
          <DateStepper value={date} onChange={setDate} />
        </div>
        {groupOptions.length > 0 ? (
          <div className="space-y-1">
            <div className="form-label">{t("settings.accounts.owner")} <span className="text-slate-400">{t("stockFee.optional")}</span></div>
            <SmartSelect
              mode="single"
              value={groupId}
              onChange={setGroupId}
              options={groupOptions.map((item) => ({ id: item.id, label: item.name }))}
              placeholder={t("txForm.selectPlaceholder")}
              behavior={{ search: "auto", clearable: true }}
            />
          </div>
        ) : null}
      </div>
      <div className="space-y-1">
        <div className="form-label">{t("detail.column.remark")}</div>
        <ClearableNoteField
          name="note"
          placeholder={t("stockFee.optional")}
          value={note}
          onValueChange={setNote}
          className="form-input"
        />
      </div>
      {error ? <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-600">{error}</div> : null}
      <div className="flex justify-end pt-1">
        <button type="submit" className="primary-button h-9 px-4" disabled={saving || !name.trim()}>
          {saving ? t("txForm.saving") : t("common.save")}
        </button>
      </div>
    </form>
  );
}

/**
 * 胶囊菜单「期初建账」统一窗口：一个窗口内用 FT 页签切换全部期初类科目
 * （股票 / 开放式基金 / 货币基金 / 理财 / 存款 / 保险 / 固定资产 / 贷款 / 往来款 / 其他），每个页签复用对应科目现有的
 * 单笔表单（以 `embedded` 模式嵌入，只出字段与保存按钮，整窗外壳由本窗口提供）。
 * 各表单在 `embedded` 下都以「期初建账」口径打开（无资金来源、单边分录、source=opening）。
 */
export function OpeningSetupModal({ stock, investment, wealth, deposit, insurance, property, loan, settlement, other }: Props) {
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
    { id: "other", label: t("account.kind.other") },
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
      {tab === "other" ? <OpeningOtherAssetForm groupOptions={other.groupOptions} /> : null}
    </EntryModalShell>
  );
}
