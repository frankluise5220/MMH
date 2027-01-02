"use client";

import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { UnifiedEntryLauncher } from "@/components/UnifiedEntryLauncher";
import { isSettlementCounterpartyType } from "@/lib/account-kinds";
import {
  isDepositAccount,
  isIncomeExpenseOptionSourceAccount,
  isPureInvestmentAccount,
  isTransferOptionSourceAccount,
} from "@/lib/account-kind-utils";
import { FINANCE_DATA_CHANGED_EVENT } from "@/lib/client/refresh";
import { sortByAccountUsage, useAccountUsage } from "@/lib/client/recentAccounts";
import { fetchSettingsBootstrap, type SettingsCategory } from "@/lib/client/settingsCache";
import { useI18n } from "@/lib/i18n";
import type {
  OverviewEntryFormAccount,
  OverviewEntryFormOptions,
} from "@/components/OverviewEntryFormModal";

// 记账表单体积大：概览首屏只带胶囊入口，点击后再取表单代码（账户选项数据在挂载时就取好，
// 菜单项的可用性要靠它判定）。
const OverviewEntryFormModal = dynamic(
  () => import("@/components/OverviewEntryFormModal"),
  { ssr: false },
);

const BRIDGE_FLAG = "__overviewEntryBridge";

/**
 * 胶囊菜单会派发的记账事件。概览页首次点击时这些事件的监听方还没挂载，
 * 先在这里拦下来，等弹窗宿主就绪后补齐默认账户再重新派发。
 * `mmh:regular-task:create` 不需要：不在计划任务页时入口直接整页跳转。
 */
const BRIDGED_EVENTS = [
  "mmh:create-transaction:open",
  "mmh:investment:create",
  "mmh:stock:create",
  "mmh:exchange-fund:create",
  "mmh:property:create",
  "mmh:wealth:create",
  "mmh:bond:create",
  "mmh:deposit:create",
  "mmh:insurance:create",
  "mmh:settlement:create",
  "mmh:loan:create",
  "mmh:opening-setup:open",
] as const;

type PendingEntry = { name: string; detail: Record<string, unknown> };

type BootstrapAccountRecord = {
  id: string;
  name: string;
  label?: string | null;
  listLabel?: string | null;
  displaySubLabel?: string | null;
  hoverTitle?: string | null;
  accountLast4?: string | null;
  kind?: string | null;
  currency?: string | null;
  groupId?: string | null;
  institutionId?: string | null;
  counterpartyId?: string | null;
  investProductType?: string | null;
  fixedAssetType?: string | null;
  loanType?: string | null;
  liabilityDirection?: string | null;
  isAggregate?: boolean | null;
  parentId?: string | null;
  allowForeignCurrency?: boolean | null;
  billingDay?: number | null;
  isActive?: boolean | null;
  isPlaceholder?: boolean | null;
  isSettlementAccount?: boolean | null;
  isConsumerLoan?: boolean | null;
  Institution?: { type?: string | null } | null;
};

const LOAN_TYPES = ["other", "home", "mortgage", "consumer"] as const;

function toLoanType(value: string | null | undefined): "other" | "home" | "mortgage" | "consumer" | null {
  return (LOAN_TYPES as readonly string[]).includes(value ?? "")
    ? (value as "other" | "home" | "mortgage" | "consumer")
    : null;
}

function toLiabilityDirection(value: string | null | undefined): "payable" | "receivable" | null {
  return value === "payable" || value === "receivable" ? value : null;
}

function buildCategoryOptions(categories: SettingsCategory[], type: string) {
  return categories
    .filter((category) => category.type === type)
    .map((category) => ({
      id: category.id,
      label: category.name,
      parentId: category.parentId ?? null,
      type: category.type,
      sortOrder: category.sortOrder,
      isSystem: category.isSystem,
    }));
}

async function loadMetalDictionaries() {
  try {
    const response = await fetch("/api/v1/precious-metals/dictionaries");
    const payload = await response.json().catch(() => null);
    if (!response.ok || !payload?.ok || !payload?.data) return { types: [], units: [] };
    return {
      types: (payload.data.types ?? []) as OverviewEntryFormOptions["metalTypes"],
      units: (payload.data.units ?? []) as OverviewEntryFormOptions["metalUnits"],
    };
  } catch {
    return { types: [], units: [] };
  }
}

async function loadOverviewEntryOptions(baseCurrency: string): Promise<OverviewEntryFormOptions> {
  const [data, metal] = await Promise.all([
    fetchSettingsBootstrap(),
    loadMetalDictionaries(),
  ]);
  const counterparties = data.counterparties ?? [];
  const allAccounts: OverviewEntryFormAccount[] = (data.accounts as BootstrapAccountRecord[])
    .filter((account) => account && !account.isPlaceholder && account.isActive !== false)
    .map((account) => ({
      id: account.id,
      name: account.name,
      label: account.label || account.name,
      listLabel: account.listLabel ?? undefined,
      subLabel: account.displaySubLabel ?? undefined,
      title: account.hoverTitle ?? undefined,
      accountLast4: account.accountLast4 ?? undefined,
      kind: account.kind ?? undefined,
      currency: account.currency ?? null,
      groupId: account.groupId ?? null,
      institutionId: account.institutionId ?? null,
      institutionType: account.Institution?.type ?? null,
      counterpartyId: account.counterpartyId ?? null,
      investProductType: account.investProductType ?? null,
      fixedAssetType: account.fixedAssetType ?? null,
      loanType: toLoanType(account.loanType),
      liabilityDirection: toLiabilityDirection(account.liabilityDirection),
      isAggregate: account.isAggregate === true,
      accountParentId: account.parentId ?? null,
      allowForeignCurrency: account.allowForeignCurrency !== false,
      billingDay: account.billingDay ?? null,
      isSettlementAccount: account.isSettlementAccount === true ? true : undefined,
      isConsumerLoan: account.isConsumerLoan === true ? true : undefined,
    }));
  return {
    baseCurrency: data.baseCurrency || baseCurrency,
    accounts: allAccounts.filter(isIncomeExpenseOptionSourceAccount),
    transferAccounts: allAccounts.filter(isTransferOptionSourceAccount),
    allAccounts,
    expenseCategories: buildCategoryOptions(data.categories, "expense"),
    incomeCategories: buildCategoryOptions(data.categories, "income"),
    advanceCategories: buildCategoryOptions(data.categories, "advance"),
    tags: data.tags.map((tag) => ({
      id: tag.id,
      name: tag.name,
      color: tag.color,
      isActive: tag.isActive,
    })),
    metalTypes: metal.types,
    metalUnits: metal.units,
    nestedFieldData: {
      groupId: data.groups
        .filter((group) => group.name !== "未指定")
        .map((group) => ({ id: group.id, name: group.name })),
      institutionId: data.institutions.map((institution) => ({
        id: institution.id,
        name: institution.name,
        type: institution.type ?? "",
      })),
      counterpartyId: counterparties
        .filter((counterparty) => isSettlementCounterpartyType(counterparty.type))
        .map((counterparty) => ({
          id: counterparty.id,
          name: counterparty.shortName?.trim() || counterparty.name,
          type: counterparty.type ?? "person",
        })),
      merchantId: counterparties
        .filter((counterparty) => counterparty.type === "merchant")
        .map((counterparty) => ({
          id: counterparty.id,
          name: counterparty.shortName?.trim() || counterparty.name,
        })),
    },
  };
}

/**
 * 概览没有「当前账户」：按与其它选择器相同的使用频率评分排序后取第一个非信用卡资金账户
 * （设置里关掉「按使用频率调整账户顺序」时保持原顺序）。
 */
function resolveDefaultAccountId(
  options: OverviewEntryFormOptions,
  usage: ReturnType<typeof useAccountUsage>,
): string {
  const ranked = sortByAccountUsage(options.accounts, usage);
  return (
    ranked.find((account) => account.kind !== "bank_credit")?.id
    ?? ranked[0]?.id
    ?? ""
  );
}

function investmentAccountsOf(options: OverviewEntryFormOptions) {
  return options.allAccounts.filter(
    (account) => account.isAggregate !== true && (isPureInvestmentAccount(account) || isDepositAccount(account)),
  );
}

function pickInvestmentAccountId(options: OverviewEntryFormOptions, type: string) {
  return investmentAccountsOf(options).find((account) => account.investProductType === type)?.id ?? "";
}

function pickDepositAccountId(options: OverviewEntryFormOptions) {
  return options.allAccounts.find((account) => isDepositAccount(account))?.id ?? "";
}

function pickInsuranceAccountId(options: OverviewEntryFormOptions) {
  return options.allAccounts.find((account) => account.kind === "insurance")?.id ?? "";
}

function fillEntryDefaults(
  name: string,
  detail: Record<string, unknown>,
  options: OverviewEntryFormOptions,
  defaultAccountId: string,
): Record<string, unknown> {
  const cashDefault = defaultAccountId || "";
  const fill = (defaults: Record<string, unknown>) => {
    const next = { ...detail };
    for (const [key, value] of Object.entries(defaults)) {
      if (value && !next[key]) next[key] = value;
    }
    return next;
  };
  switch (name) {
    case "mmh:create-transaction:open": {
      // 卖出外汇方向固定「外币 → 本币」，账户由用户在弹窗里选，不补默认资金账户。
      if (detail.fxDirection === "sell") return detail;
      const item = detail.item as { type?: string } | undefined;
      return fill({
        defaultAccountId: cashDefault,
        defaultFromAccountId: item?.type === "transfer" || item?.type === "fx" ? cashDefault : "",
        fixedAssetAccountId: pickInvestmentAccountId(options, "property"),
      });
    }
    case "mmh:investment:create": {
      const productType = typeof detail.defaultProductType === "string" ? detail.defaultProductType : "fund";
      const accountId = productType === "metal"
        ? pickInvestmentAccountId(options, "metal")
        : productType === "money"
          ? pickInvestmentAccountId(options, "money") || pickInvestmentAccountId(options, "fund")
          : pickInvestmentAccountId(options, "fund") || pickInvestmentAccountId(options, "money");
      return fill({ defaultAccountId: accountId, defaultCashAccountId: cashDefault });
    }
    case "mmh:stock:create":
      return fill({
        defaultStockAccountId: pickInvestmentAccountId(options, "stock"),
        defaultCashAccountId: cashDefault,
      });
    case "mmh:exchange-fund:create":
      return fill({
        defaultAccountId: pickInvestmentAccountId(options, "exchange_fund"),
        defaultCashAccountId: cashDefault,
      });
    case "mmh:property:create":
      return fill({
        defaultPropertyAccountId: pickInvestmentAccountId(options, "property"),
        defaultCashAccountId: cashDefault,
      });
    case "mmh:wealth:create":
      return fill({
        defaultWealthAccountId:
          pickInvestmentAccountId(options, "wealth") || pickInvestmentAccountId(options, "advisor"),
        defaultCashAccountId: cashDefault,
      });
    case "mmh:bond:create":
      return fill({
        defaultWealthAccountId: pickInvestmentAccountId(options, "bond"),
        defaultCashAccountId: cashDefault,
      });
    case "mmh:deposit:create":
      return fill({
        defaultDepositAccountId: pickDepositAccountId(options),
        defaultCashAccountId: cashDefault,
      });
    case "mmh:insurance:create":
      return fill({
        defaultInsuranceAccountId: pickInsuranceAccountId(options),
        defaultCashAccountId: cashDefault,
      });
    case "mmh:settlement:create":
    case "mmh:loan:create":
      return fill({ defaultCashAccountId: cashDefault });
    default:
      return detail;
  }
}

/**
 * 概览页右上角的胶囊菜单：与其它视图同一个 `UnifiedEntryLauncher`（主按钮 + 竖线 + 下拉）。
 * 概览页本身没有挂记账弹窗，这里做一层桥接：首次点击才挂载全部记账窗口，
 * 拦截这次派发的事件，等弹窗挂好监听后再补齐默认账户重新派发。
 */
export function OverviewQuickEntry({ baseCurrency = "CNY" }: { baseCurrency?: string }) {
  const { t } = useI18n();
  const router = useRouter();
  const accountUsage = useAccountUsage();
  const [options, setOptions] = useState<OverviewEntryFormOptions | null>(null);
  const [hostRequested, setHostRequested] = useState(false);
  const [ready, setReady] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [pending, setPending] = useState<PendingEntry | null>(null);
  const optionsRef = useRef<OverviewEntryFormOptions | null>(null);
  const readyRef = useRef(false);
  const loadingRef = useRef(false);
  optionsRef.current = options;
  readyRef.current = ready;

  const handleReady = useCallback(() => setReady(true), []);
  const defaultAccountId = useMemo(
    () => (options ? resolveDefaultAccountId(options, accountUsage) : ""),
    [options, accountUsage],
  );

  const launcherContext = useMemo(() => {
    if (!options) {
      return { defaultAccountId: "", defaultCashAccountId: "" };
    }
    const investmentAccounts = investmentAccountsOf(options);
    const pick = (type: string) => investmentAccounts.find((account) => account.investProductType === type)?.id ?? "";
    return {
      defaultAccountId: defaultAccountId || "",
      defaultCashAccountId: defaultAccountId || "",
      defaultTransferFromAccountId: defaultAccountId || "",
      defaultInvestmentAccountId: pick("fund") || pick("money"),
      defaultStockAccountId: pick("stock"),
      defaultStockCashAccountId: defaultAccountId || "",
      defaultStockTransferFromAccountId: defaultAccountId || "",
      defaultExchangeFundAccountId: pick("exchange_fund"),
      defaultExchangeFundCashAccountId: defaultAccountId || "",
      defaultPropertyAccountId: pick("property"),
      defaultMetalAccountId: pick("metal"),
      defaultWealthAccountId: pick("wealth") || pick("advisor"),
      defaultBondAccountId: pick("bond"),
      defaultDepositAccountId: pickDepositAccountId(options),
      defaultDepositSubtype: "buy" as const,
      defaultInsuranceAccountId: pickInsuranceAccountId(options),
      defaultScheduledTaskType: "fund_regular_invest" as const,
    };
  }, [defaultAccountId, options]);

  const hasCashAccount = useMemo(() => {
    if (!options) return false;
    return options.allAccounts.some(
      (account) =>
        account.isAggregate !== true &&
        (account.kind === "bank_debit" || account.kind === "cash" || account.kind === "ewallet"),
    );
  }, [options]);

  // 记账保存后概览的净值/收支仍是服务端数据：跟随后端变化重新取一次。
  useEffect(() => {
    function onFinanceDataChanged() {
      router.refresh();
    }
    window.addEventListener(FINANCE_DATA_CHANGED_EVENT, onFinanceDataChanged);
    return () => window.removeEventListener(FINANCE_DATA_CHANGED_EVENT, onFinanceDataChanged);
  }, [router]);

  async function ensureOptions() {
    if (optionsRef.current || loadingRef.current) return;
    loadingRef.current = true;
    setLoadFailed(false);
    try {
      const loaded = await loadOverviewEntryOptions(baseCurrency);
      optionsRef.current = loaded;
      setOptions(loaded);
    } catch (error) {
      console.error("Failed to load entry form options on overview", error);
      setLoadFailed(true);
    } finally {
      loadingRef.current = false;
    }
  }

  // 菜单项的可用性（贵金属提取实物、往来款）取决于账户数据：挂载即取，
  // 免得第一次拉开菜单时这两项还停在禁用态。表单代码仍按需加载。
  useEffect(() => {
    void ensureOptions();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [baseCurrency]);

  // 捕获阶段拦下胶囊派发的事件：弹窗还没挂好监听时先存着，等就绪后再重新派发。
  useEffect(() => {
    function onLauncherEvent(ev: Event) {
      const detail = (ev as CustomEvent<Record<string, unknown> | undefined>).detail;
      if (!detail || detail[BRIDGE_FLAG] === true) return;
      if (readyRef.current && optionsRef.current) return;
      ev.stopImmediatePropagation();
      setPending({ name: ev.type, detail });
      setHostRequested(true);
      void ensureOptions();
    }
    for (const name of BRIDGED_EVENTS) window.addEventListener(name, onLauncherEvent, true);
    return () => {
      for (const name of BRIDGED_EVENTS) window.removeEventListener(name, onLauncherEvent, true);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [baseCurrency]);

  // 选项到位、弹窗监听就绪后，把拦截下来的这次点击补上默认账户重新派发。
  useEffect(() => {
    if (!ready || !pending || !options) return;
    const { name, detail } = pending;
    setPending(null);
    window.dispatchEvent(
      new CustomEvent(name, {
        detail: {
          ...fillEntryDefaults(name, detail, options, defaultAccountId),
          requestId: `overview-entry-${Date.now()}`,
          [BRIDGE_FLAG]: true,
        },
      }),
    );
  }, [defaultAccountId, options, pending, ready]);

  // 加载失败时丢弃这次点击，用户再点一次即可重试。
  useEffect(() => {
    if (loadFailed) setPending(null);
  }, [loadFailed]);

  return (
    <>
      <div className="flex items-center gap-2">
        {loadFailed ? (
          <span className="text-[11px] text-red-600">{t("stats.loadFailed")}</span>
        ) : null}
        <UnifiedEntryLauncher
          defaultAction="transaction"
          context={launcherContext}
          actions={[
            {
              key: "transaction",
              label: t("overview.recordEntry"),
              children: [
                { key: "transfer", label: t("entry.kind.transfer") },
                { key: "advance", label: t("entry.kind.advance") },
                { key: "income", label: t("transaction.type.income") },
                { key: "expense", label: t("transaction.type.expense") },
              ],
            },
            {
              key: "fx",
              label: t("entry.kind.fxGroup"),
              children: [
                { key: "fx", label: t("entry.kind.fx") },
                { key: "fx-sell", label: t("entry.kind.fxSell") },
              ],
            },
            {
              key: "investment",
              label: t("entry.kind.investment"),
              children: [
                { key: "investment", label: t("investment.product.fund"), productType: "fund" },
                { key: "investment", label: t("investment.product.money"), productType: "money" },
                { key: "exchange-fund", label: t("investment.product.exchange_fund") },
              ],
            },
            {
              key: "stock",
              label: t("entry.kind.stock"),
              children: [
                { key: "stock", label: t("stockPanel.action.buy") },
                { key: "stock-sell", label: t("stockPanel.action.sell") },
                { key: "stock-transfer", label: t("entry.kind.stockTransfer") },
                { key: "stock-dividend", label: t("stockPanel.action.dividend") },
                { key: "stock-repo", label: t("repoForm.title") },
              ],
            },
            {
              key: "property",
              label: t("entry.kind.property"),
              children: [
                { key: "property", label: t("propertyForm.title.assetChange") },
                { key: "property-expense", label: t("propertyForm.action.expense") },
              ],
            },
            {
              key: "metal",
              label: t("entry.kind.metal"),
              children: [
                { key: "metal", label: t("stockPanel.action.buy") },
                {
                  key: "metal-extract",
                  label: t("metalExtract.entryButton"),
                  disabled: !launcherContext.defaultMetalAccountId,
                },
              ],
            },
            { key: "wealth", label: t("entry.kind.wealth") },
            {
              key: "bond",
              label: t("entry.kind.bond"),
              children: [
                { key: "bond", label: t("bondForm.title.create") },
              ],
            },
            { key: "deposit", label: t("entry.kind.deposit") },
            { key: "insurance", label: t("entry.kind.insurance") },
            { key: "opening-setup", label: t("openingSetup.button") },
            { key: "settlement", label: t("entry.kind.settlement"), disabled: !hasCashAccount },
            {
              key: "loan",
              label: t("entry.kind.loan"),
              loanType: "home",
              children: [
                { key: "loan", label: t("loan.type.home"), loanType: "home" },
                { key: "loan", label: t("loan.type.mortgage"), loanType: "mortgage" },
                { key: "loan", label: t("loan.type.consumer"), loanType: "consumer" },
                { key: "loan", label: t("loan.type.other"), loanType: "other" },
                { key: "loan", label: t("liabilityShell.repayment"), mode: "repay_out" },
                { key: "loan", label: t("liabilityShell.prepayment"), mode: "prepay_out" },
              ],
            },
            { key: "regular-task", label: t("entry.kind.regularTask") },
          ]}
        />
      </div>
      {options && hostRequested ? (
        <OverviewEntryFormModal
          options={options}
          defaultAccountId={defaultAccountId || undefined}
          onReady={handleReady}
        />
      ) : null}
    </>
  );
}
