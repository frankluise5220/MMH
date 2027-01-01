"use client";

import Link, { useLinkStatus } from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useState, useEffect, useMemo, useRef, useCallback, startTransition, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type FocusEvent as ReactFocusEvent } from "react";
import {
  LayoutDashboard,
  Users,
  CalendarClock,
  ChevronDown,
  Repeat,
  EyeOff,
  Landmark,
  Home,
  BarChart3,
  CreditCard,
  Compass,
  Shield,
  PanelLeftClose,
  PanelLeftOpen,
  UserRound,
  Table2,
  List,
  LogOut,
  MessageSquare,
  ReceiptText,
  X,
} from "lucide-react";
import { MmhLogo } from "@/components/MmhLogo";
import { useHintTrigger, type HintItem } from "@/components/HintLayer";
import { withBasePath, withoutBasePath } from "@/lib/base-path";
import { LedgerSwitcher } from "../LedgerSwitcher";
import { NewLedgerSetupCheck } from "../NewLedgerSetupCheck";
import { DailyTaskCheck } from "../DailyTaskCheck";
import { NotificationBell } from "../NotificationBell";
// 「待确认账单」入口（AutoDraftPanel）功能尚未完善，暂时不在侧边栏展示图标；
// 组件本身保留在 src/components/AutoDraftPanel.tsx，完善后恢复这两处渲染即可。
import { ClipboardBillListener } from "../ClipboardBillListener";
import { LanguageSwitcher } from "../LanguageSwitcher";
import { formatCurrencyMoney, isDisplayZeroMoney, roundDisplayNumber } from "@/lib/format";
import { matchesPinyinInitials } from "@/lib/pinyin-initials";
import { resolveAccountCurrencyDisplayValue } from "@/lib/account-currency-display";
import { accountRenderSettings, buildAccountDisplayOption, SIDEBAR_CREDIT_CARD_LABEL_TEMPLATE } from "@/lib/account-display";
import { balanceRefreshScope, FINANCE_DATA_CHANGED_EVENT, type FinanceDataChangedDetail } from "@/lib/client/refresh";
import {
  coversBalanceScope,
  fetchInternalAccountBalances,
  fetchScopedAccountBalances,
  type ScopedAccountBalance,
} from "@/lib/client/account-balances-fetch";
import {
  APP_PREFS_EVENT,
  getAccountUsageSortEnabledPreference,
  getAppPreferences,
  getSidebarCollapsedPreference,
  getSidebarGroupPreference,
  getSidebarHideZeroPreference,
  getSidebarMergeConsolidatedCreditCardsPreference,
  getSidebarMoneyFundWalletsAsInvestmentsPreference,
  getSidebarOwnerFilterPreference,
  getSidebarShowFixedAssetsPreference,
  getSidebarShowAllCashEntriesPreference,
  getSidebarShowReimbursementsPreference,
  setSidebarCollapsedPreference,
  setSidebarGroupPreference,
  setSidebarHideZeroPreference,
  setSidebarOwnerFilterPreference,
} from "@/lib/client/appPreferences";
import { useI18n } from "@/lib/i18n";
import { sortByAccountUsage, useAccountUsage } from "@/lib/client/recentAccounts";
import { accountUsageScore } from "@/lib/account-usage-score";
import { UndoLastOperationButton } from "@/components/UndoLastOperationButton";
import { readStoredDetailPreference } from "@/lib/detail-pagination-preference";
import { getInvestmentAccountView, isCashLedgerAccount, resolveLoanType } from "@/lib/account-kind-utils";
import { hasCompletedDetailCacheForScope } from "@/lib/client/detail-all-store";
import { visibleCurrencyRows } from "@/lib/account-display-policy";
import { ALL_CASH_DETAIL_SCOPE_ID } from "@/lib/all-cash-entries";
import { FIXED_ASSET_TYPES } from "@/lib/fixed-asset";
import { LOAN_TYPES, type LoanTypeValue } from "@/lib/loan-type";
import { getDesktopBridge } from "@/lib/client/desktop-bridge";

type AccountItem = {
  id?: string | null;
  name: string;
  label: string;
  shortLabel?: string;
  hoverTitle?: string;
  balance: number;
  convertedBalance?: number | null;
  currency?: string | null;
  baseCurrency?: string | null;
  fxRateMissing?: boolean;
  kind: string;
  groupName?: string;
  /** 账户自定义分组标签（2026-11-13），空 = 未分组。 */
  accountGroup?: string;
  institution?: string;
  /** 机构全称（标签里是简称「招行」，用户会按全称打拼音 zsyh）——只给筛选匹配用。 */
  institutionFullName?: string;
  /** 机构简称、往来对象名、卡号尾号、备注、自定义分组：同样只给筛选匹配用。 */
  institutionShortName?: string;
  counterpartyName?: string;
  numberMasked?: string;
  note?: string;
  institutionId?: string | null;
  institutionType?: string | null;
  counterpartyId?: string | null;
  counterpartyReimbursable?: boolean;
  liabilityDirection?: string | null;
  isConsumerLoan?: boolean;
  loanType?: string | null;
  investProductType?: string;
  /** 绑定货币基金的电子钱包：仅为「是否归入投资分组」的显示判断，不改 kind。 */
  linkedFundCode?: string | null;
  fixedAssetType?: string | null;
  /** 多币种层级：父账户 id（子账户才有）。 */
  parentId?: string | null;
  /** 聚合账户（父账户）：只参与统计，本身没有明细。 */
  isAggregate?: boolean | null;
  /** 子账户是否有过流水：决定外币子户在侧边栏是否显示。 */
  hasTransactions?: boolean | null;
  /**
   * 合并账单组（同机构 + 同所有人）的存储账户 id。
   * 组内每张卡显示同一份账单余额，汇总时必须按它去重，否则负债会算成 N 倍。
   */
  creditBillStorageId?: string | null;
  /** 合并账单组键（household + 机构 + 所有人）；仅合并账单信用卡有值。 */
  creditBillGroupKey?: string | null;
  /** 折叠后的「机构·信用卡」行：承载组内全部卡 id，供选中态判断。 */
  creditBillGroupAccountIds?: string[];
  isCreditBillGroupRow?: boolean;
  /**
   * 多币种子账户。独立于 `children`：`children` 已被固定资产小类、
   * 往来款汇总行等「分组节点」占用，混用会把那些节点也当账户行渲染出来。
   */
  subAccounts?: AccountItem[];
  children?: AccountItem[];
};

type SidebarSubgroup = {
  key: string;
  label: string;
  accounts: AccountItem[];
  total: number;
  href?: string;
};

type SidebarSection = {
  kind: string;
  label: string;
  accounts: AccountItem[];
  total: number;
  subgroups: SidebarSubgroup[];
};

function normalizeSidebarItemKind(item: Pick<AccountItem, "kind" | "investProductType">) {
  if (item.kind === "investment" && item.investProductType === "deposit") return "deposit";
  if (item.kind === "investment" && item.investProductType === "money") return "investment_money";
  if (item.kind === "investment" && (item.investProductType === "wealth" || item.investProductType === "advisor")) return "investment_wealth";
  if (item.kind === "investment" && item.investProductType === "bond") return "investment_bond";
  if (item.kind === "investment" && item.investProductType === "metal") return "investment_metal";
  if (item.kind === "investment" && item.investProductType === "stock") return "investment_stock";
  if (item.kind === "investment" && item.investProductType === "property") return "investment_property";
  if (item.kind === "investment" && item.investProductType === "fund") return "investment_fund";
  return item.kind;
}

function normalizeSidebarAccountItem(item: AccountItem): AccountItem {
  return {
    ...item,
    kind: normalizeSidebarItemKind(item),
  };
}

const ASSET_KINDS = ["cash", "bank_debit", "ewallet", "deposit"];
const CREDIT_KINDS = ["bank_credit"];
const INVEST_KINDS = ["investment", "investment_fund", "investment_money", "investment_wealth", "investment_bond", "investment_stock", "investment_metal"];
const FIXED_ASSET_SUMMARY_KIND = "fixed_asset_summary";
const FIXED_ASSET_SUMMARY_ID = "__fixed_assets__";
const FIXED_ASSET_SECTION = "fixed_assets";
const LOAN_SECTION = "loans";
const LIABILITY_SECTION = "liabilities";
const REIMBURSEMENT_SUMMARY_KIND = "reimbursement_summary";
const FIXED_ASSET_KINDS = [FIXED_ASSET_SUMMARY_KIND];
const INSURANCE_KINDS = ["insurance"];
const LOAN_KINDS = ["loan"];
const LIABILITY_KINDS = ["loan_summary"];
const ASSET_SUBGROUPS: Array<{ key: string; label: string; kinds: string[] }> = [
  { key: "cash_like", label: "现金", kinds: ["cash"] },
  { key: "bank_debit_like", label: "借记卡", kinds: ["bank_debit"] },
  { key: "ewallet_like", label: "电子钱包", kinds: ["ewallet"] },
  { key: "deposit_like", label: "存款", kinds: ["deposit"] },
];
const SECTION_ICON: Record<string, React.ElementType> = {
  资产: Landmark,
  信用卡: CreditCard,
  投资: BarChart3,
  [FIXED_ASSET_SECTION]: Home,
  保险: Shield,
  [LOAN_SECTION]: Landmark,
  [LIABILITY_SECTION]: Users,
};
const KIND_SORT_ORDER = new Map<string, number>([
  ["cash", 10],
  ["bank_debit", 20],
  ["ewallet", 30],
  ["deposit", 40],
  ["investment", 50],
  ["investment_money", 51],
  ["investment_fund", 52],
  ["investment_wealth", 53],
  ["investment_bond", 531],
  ["investment_stock", 54],
  ["investment_property", 55],
  ["investment_metal", 545],
  [FIXED_ASSET_SUMMARY_KIND, 56],
  ["insurance", 55],
  ["bank_credit", 60],
  ["loan_summary", 70],
  ["settlement", 71],
  ["loan", 71],
  [REIMBURSEMENT_SUMMARY_KIND, 72],
  ["other", 99],
]);
const SIDEBAR_USAGE_SORT_MIN_GROUP_SIZE = 10;

function isSidebarSettlementLoan(item: AccountItem) {
  return item.kind === "settlement" || (item.kind === "loan" && !!item.counterpartyId);
}

function isSidebarLoanItem(item: AccountItem) {
  return item.kind === "loan" && !isSidebarSettlementLoan(item);
}

function loanSubgroupKey(loanType: LoanTypeValue) {
  return `loan_${loanType}`;
}

function loanTypeForSidebarItem(item: AccountItem): LoanTypeValue {
  return resolveLoanType(item) ?? "home";
}

function isLoanTypeSidebarItem(type: LoanTypeValue) {
  return (item: AccountItem) => isSidebarLoanItem(item) && loanTypeForSidebarItem(item) === type;
}

function isOwnerScopedSidebarItem(item: AccountItem) {
  return item.kind !== "loan" && item.kind !== "loan_summary" && item.kind !== REIMBURSEMENT_SUMMARY_KIND && item.kind !== FIXED_ASSET_SUMMARY_KIND && item.kind !== "investment_property" && !isSidebarSettlementLoan(item);
}

function fixedAssetTypeLabel(type: string, t: (key: string, params?: Record<string, string | number>) => string) {
  const key = `fixedAsset.type.${type}`;
  const label = t(key);
  return label && label !== key ? label : t("txForm.fixedAssetToggle");
}

/** 账户筛选参与匹配的文本字段（逐字段匹配，避免查询跨字段拼出假命中）。 */
function accountItemFilterTexts(item: AccountItem) {
  return [
    item.label,
    item.shortLabel,
    item.name,
    item.hoverTitle,
    item.groupName,
    item.accountGroup,
    item.institution,
    item.institutionFullName,
    item.institutionShortName,
    item.counterpartyName,
    item.numberMasked,
    item.note,
  ].filter((value): value is string => !!value);
}

function accountItemMatchesFilter(item: AccountItem, query: string) {
  if (!query) return true;
  const lowered = query.toLowerCase();
  const texts = accountItemFilterTexts(item);
  return texts.some((text) => text.toLowerCase().includes(lowered) || matchesPinyinInitials(text, query));
}

/**
 * 把多币种子账户挂到父账户的 `subAccounts` 上（父账户行保持原位）。
 * 父账户不存在时（父账户被筛掉/停用）子账户仍然平铺，不会被吞掉。
 * 例外：信用卡的多币种子户（如 万事达金 · CNY / · USD）不进侧边栏——
 * 侧边栏维持历史「一卡一行」逻辑，父卡余额已按子户折算汇总（2026-12-22 用户裁定）；
 * 币种子户的明细在账单视图的展开行里呈现，不在这里重复占行。
 */
function nestCurrencyChildAccounts(items: AccountItem[]): AccountItem[] {
  if (!items.some((item) => item.parentId)) return items;
  const byId = new Map<string, AccountItem>();
  for (const item of items) {
    if (item.id) byId.set(item.id, item);
  }
  const isHiddenCurrencyChild = (item: AccountItem) =>
    !!(item.parentId && byId.get(item.parentId)?.kind === "bank_credit");
  // 信用卡的币种子户整体隐藏：不是折叠，是彻底不显示。
  const keptItems = items.filter((item) => !isHiddenCurrencyChild(item));
  const childrenByParentId = new Map<string, AccountItem[]>();
  for (const item of keptItems) {
    const parentId = item.parentId ?? "";
    if (!parentId || !byId.has(parentId)) continue;
    const list = childrenByParentId.get(parentId) ?? [];
    list.push(item);
    childrenByParentId.set(parentId, list);
  }
  if (childrenByParentId.size === 0) return keptItems;
  return keptItems
    .filter((item) => !(item.parentId && byId.has(item.parentId)))
    .map((item) => {
      const subAccounts = item.id ? childrenByParentId.get(item.id) : undefined;
      if (!subAccounts?.length) return item;
      return {
        ...item,
        subAccounts: [...subAccounts].sort((a, b) => (a.currency ?? "").localeCompare(b.currency ?? "")),
      };
    });
}

function normalizeSidebarItems(items: AccountItem[], t: (key: string, params?: Record<string, string | number>) => string) {
  const normalizedItems = nestCurrencyChildAccounts(items.map(normalizeSidebarAccountItem));
  const propertyItems = normalizedItems.filter((item) => item.kind === "investment_property");
  // 按账户的 fixedAssetType 分组，每个类别生成一个小类节点，下面挂对应账户。
  const fixedAssetGroups: AccountItem[] = propertyItems.length > 0
    ? FIXED_ASSET_TYPES.map((type) => {
        const children = propertyItems.filter((item) => (item.fixedAssetType ?? "property") === type);
        if (children.length === 0) return null;
        const label = fixedAssetTypeLabel(type, t);
        const baseCurrency = children.find((item) => item.baseCurrency)?.baseCurrency ?? children[0]?.currency ?? null;
        const convertedValues = children.map((item) => item.convertedBalance).filter((value): value is number => typeof value === "number" && Number.isFinite(value));
        const convertedBalance = convertedValues.length === children.length
          ? convertedValues.reduce((sum, value) => sum + value, 0)
          : null;
        return {
          id: `${FIXED_ASSET_SUMMARY_ID}:${type}`,
          name: label,
          label,
          shortLabel: label,
          hoverTitle: label,
          balance: convertedBalance ?? children.reduce((sum, item) => sum + item.balance, 0),
          convertedBalance,
          currency: convertedBalance == null ? children[0]?.currency ?? baseCurrency : baseCurrency,
          baseCurrency,
          fxRateMissing: convertedBalance == null && children.some((item) => item.fxRateMissing),
          kind: FIXED_ASSET_SUMMARY_KIND,
          groupName: undefined,
          institution: label,
          children,
        } as AccountItem;
      }).filter((item): item is AccountItem => item !== null)
    : [];
  const normalized = fixedAssetGroups.length > 0
    ? [...normalizedItems.filter((item) => item.kind !== "investment_property"), ...fixedAssetGroups]
    : normalizedItems;
  const settlementChildren = normalized.filter(isSidebarSettlementLoan);
  if (settlementChildren.length === 0) return normalized;
  const normalizedWithoutSettlementChildren = normalized.filter((item) => !isSidebarSettlementLoan(item));
  const buildSummaryItem = (children: AccountItem[], kind: string, label: string, hoverLabel: string): AccountItem => {
    const convertedValues = children
      .map((item) => item.convertedBalance)
      .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
    const allConverted = convertedValues.length === children.length;
    const convertedBalance = allConverted ? convertedValues.reduce((sum, value) => sum + value, 0) : null;
    const baseCurrency = children.find((item) => item.baseCurrency)?.baseCurrency ?? children[0]?.currency ?? null;
    return {
      id: kind === "loan_summary" ? "__settlement_summary__" : "__reimbursement_summary__",
      name: label,
      label,
      shortLabel: label,
      hoverTitle: hoverLabel,
      balance: convertedBalance ?? children.reduce((sum, item) => sum + item.balance, 0),
      convertedBalance,
      currency: convertedBalance == null ? children[0]?.currency ?? baseCurrency : baseCurrency,
      baseCurrency,
      fxRateMissing: convertedBalance == null && children.some((item) => item.fxRateMissing),
      kind,
      groupName: undefined,
      institution: hoverLabel,
      children,
    };
  };
  // Reimbursable counterparties move out of 往来款 into the dedicated 费用报销 group.
  const reimbursableChildren = settlementChildren.filter((item) => item.counterpartyReimbursable === true);
  const plainSettlementChildren = settlementChildren.filter((item) => item.counterpartyReimbursable !== true);
  const settlementSummary = plainSettlementChildren.length > 0
    ? buildSummaryItem(plainSettlementChildren, "loan_summary", t("sidebar.section.settlements"), t("sidebar.counterparty.counterpartySummary"))
    : null;
  const reimbursementSummary = reimbursableChildren.length > 0
    ? buildSummaryItem(reimbursableChildren, REIMBURSEMENT_SUMMARY_KIND, t("sidebar.section.reimbursements"), t("sidebar.section.reimbursements"))
    : null;
  return [
    ...normalizedWithoutSettlementChildren,
    ...(settlementSummary ? [settlementSummary] : []),
    ...(reimbursementSummary ? [reimbursementSummary] : []),
  ];
}

function patchSidebarAccountBalances(items: AccountItem[], updates: ScopedAccountBalance[]): { next: AccountItem[]; changed: boolean } {
  if (updates.length === 0) return { next: items, changed: false };
  const byId = new Map(updates.map((row) => [row.id, row]));
  const byBill = new Map(updates.filter(row => row.creditBillStorageId).map(row => [row.creditBillStorageId, row]));
  let changed = false;
  const apply = (item: AccountItem): AccountItem => {
    const children = item.children?.map(apply);
    const subAccounts = item.subAccounts?.map(apply);
    const childrenChanged = Boolean(children && children.some((child, index) => child !== item.children![index]));
    const subAccountsChanged = Boolean(subAccounts && subAccounts.some((child, index) => child !== item.subAccounts![index]));
    const update = (item.id ? byId.get(item.id) : undefined) ?? (item.creditBillStorageId ? byBill.get(item.creditBillStorageId) : undefined);
    if (!update && !childrenChanged && !subAccountsChanged) return item;
    changed = true;
    let next: AccountItem = update
      ? {
          ...item,
          children,
          subAccounts,
          balance: Number(update.balance ?? item.balance),
          convertedBalance: (() => {
            const convertedBalance = update.convertedBalance == null ? null : Number(update.convertedBalance);
            return convertedBalance != null && Number.isFinite(convertedBalance) ? convertedBalance : null;
          })(),
          currency: update.currency ?? item.currency,
          baseCurrency: update.baseCurrency ?? item.baseCurrency,
          fxRateMissing: !!update.fxRateMissing,
        }
      : { ...item, children, subAccounts };
    // 父账户（聚合账户）自己没有明细：子账户余额变了，父行余额必须按
    // 「子户折本位币之和」重算（与 `recomputeAggregateAccountBalance` 同口径），
    // 否则父行会一直显示改动前的折合总额。
    if (!update && subAccountsChanged && subAccounts && subAccounts.length > 0) {
      const convertedValues = subAccounts
        .map((child) => child.convertedBalance)
        .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
      const allConverted = convertedValues.length === subAccounts.length;
      const convertedTotal = convertedValues.reduce((sum, value) => sum + value, 0);
      next = {
        ...next,
        balance: allConverted ? convertedTotal : item.balance,
        convertedBalance: allConverted ? convertedTotal : null,
        currency: allConverted ? (next.baseCurrency ?? item.currency) : (subAccounts[0]?.currency ?? item.currency),
        fxRateMissing: !allConverted,
      };
    }
    return next;
  };
  return { next: items.map(apply), changed };
}

function getSidebarItemSignature(item: AccountItem): string {
  const childSignature = item.children?.map(getSidebarItemSignature).join("\u0002") ?? "";
  const subAccountSignature = item.subAccounts?.map(getSidebarItemSignature).join("\u0003") ?? "";
  return [
    item.id ?? "",
    item.name,
    item.label,
    item.shortLabel ?? "",
    item.hoverTitle ?? "",
    item.balance,
    item.convertedBalance ?? "",
    item.currency ?? "",
    item.baseCurrency ?? "",
    item.fxRateMissing ? "1" : "0",
    item.kind,
    item.groupName ?? "",
    item.institution ?? "",
    item.institutionId ?? "",
    item.institutionType ?? "",
    item.counterpartyId ?? "",
    item.counterpartyReimbursable ? "1" : "0",
    item.liabilityDirection ?? "",
    item.isConsumerLoan ? "1" : "0",
    item.loanType ?? "",
    item.investProductType ?? "",
    item.linkedFundCode ?? "",
    item.fixedAssetType ?? "",
    item.parentId ?? "",
    item.isAggregate ? "1" : "0",
    item.hasTransactions ? "1" : "0",
    item.creditBillStorageId ?? "",
    item.creditBillGroupKey ?? "",
    childSignature,
    subAccountSignature,
  ].join("\u0001");
}

function toSidebarAccountItem(a: any, t: (key: string, params?: Record<string, string | number>) => string, creditCardSidebarLabelTemplate = SIDEBAR_CREDIT_CARD_LABEL_TEMPLATE): AccountItem {
  const convertedBalance = a.convertedBalance == null ? null : Number(a.convertedBalance);
  const display = buildAccountDisplayOption({
    id: a.id,
    name: a.name,
    kind: a.kind,
    numberMasked: a.numberMasked,
    currency: a.currency ?? null,
    groupId: a.groupId ?? "",
    investProductType: a.investProductType ?? null,
    Institution: a.Institution ?? null,
    AccountGroup: a.AccountGroup ?? null,
    Counterparty: a.Counterparty ?? null,
  }, creditCardSidebarLabelTemplate, accountRenderSettings(undefined, a.baseCurrency ?? null));
  return {
    id: a.id,
    name: a.name,
    label: display.label,
    shortLabel: display.selectorCoreLabel,
    hoverTitle: display.hoverTitle,
    balance: Number(a.balance ?? 0),
    convertedBalance: convertedBalance != null && Number.isFinite(convertedBalance) ? convertedBalance : null,
    currency: a.currency ?? null,
    baseCurrency: a.baseCurrency ?? null,
    fxRateMissing: !!a.fxRateMissing,
    kind: a.kind,
    groupName: display.groupName || t("batchImport.ownerUnset"),
    accountGroup: display.accountGroupName || a.accountGroup || undefined,
    institution: a.Institution?.name?.trim() || display.institutionName || undefined,
    // 机构全称/简称只用于筛选：标签里可能只显示一端，用户会按另一端或拼音打。
    institutionFullName: display.institutionFullName || a.Institution?.name?.trim() || undefined,
    institutionShortName: a.Institution?.shortName?.trim() || display.institutionName || undefined,
    counterpartyName: a.Counterparty?.shortName?.trim() || a.Counterparty?.name?.trim() || undefined,
    numberMasked: a.numberMasked ?? undefined,
    note: a.note ?? undefined,
    institutionId: a.institutionId ?? null,
    institutionType: a.Institution?.type ?? a.institutionType ?? null,
    counterpartyId: a.counterpartyId ?? null,
    counterpartyReimbursable: a.Counterparty?.isReimbursable === true || a.counterpartyReimbursable === true,
    liabilityDirection: a.liabilityDirection ?? a.debtDirection ?? null,
    isConsumerLoan: a.isConsumerLoan === true,
    loanType: a.loanType ?? null,
    investProductType: a.investProductType || undefined,
    linkedFundCode: a.linkedFundCode ?? null,
    fixedAssetType: a.fixedAssetType ?? null,
    parentId: a.parentId ?? null,
    isAggregate: a.isAggregate === true,
    hasTransactions: a.hasTransactions === true,
    creditBillStorageId: a.creditBillStorageId ?? null,
    // 合并账单组键由 `/api/v1/accounts/internal` 一并返回。余额刷新会用这里
    // 重建整个侧边栏列表，漏掉它侧边栏的折叠会立刻失效（只剩逐张卡）。
    creditBillGroupKey: a.creditBillGroupKey ?? null,
  };
}

/**
 * 账户行的导航等待指示。
 * 视图切换（尤其从报销/报表等全屏工作区点回账户视图）时，目标路由是动态渲染，
 * 导航完成前地址栏和主体内容都不会变化，用户会误以为「点了没反应」并连续点击。
 * 这里用 Link 的 pending 状态给出行内反馈；非 pending 时保留同样尺寸的占位，避免行内跳动。
 */
function SidebarLinkPending() {
  const { pending } = useLinkStatus();
  return (
    <span
      aria-hidden
      data-sidebar-link-pending={pending ? "true" : "false"}
      className={`ml-1 inline-flex h-3 w-3 shrink-0 items-center justify-center transition-opacity duration-150 ${pending ? "opacity-100" : "opacity-0"}`}
    >
      <span className="h-3 w-3 animate-spin rounded-full border-[1.5px] border-slate-200 border-t-slate-500" />
    </span>
  );
}

export function SidebarClient({
  items: initialItems,
  household,
  isRedUp,
  user,
  initialPreferences,
}: {
  items: AccountItem[];
  household: { id: string; name: string; baseCurrency?: string | null } | null;
  isRedUp: boolean;
  user: { id: string; name: string; role: string } | null;
  initialPreferences?: {
    sidebarOwnerFilter: string;
    sidebarHideZero: boolean;
    sidebarHideInitialData: boolean;
    sidebarShowFixedAssets: boolean;
    sidebarShowAllCashEntries: boolean;
    sidebarShowReimbursements: boolean;
    sidebarMergeConsolidatedCreditCards?: boolean;
    /** 绑定货基的电子钱包是否归到「投资」分组（默认关）。 */
    sidebarMoneyFundWalletsAsInvestments?: boolean;
    sidebarCollapsed: boolean;
    sidebarGroupBy: "kind" | "institution" | "accountGroup";
  };
}) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { t } = useI18n();
  // 侧边栏的提示锚点几乎全是动态的（每个分区、分组、账户行、导航项都是一个新锚点），
  // 没法为每个锚点单独调 useHint，所以统一用一个触发器 + 一个 props 工厂：延迟、配色、
  // 收起规则与表格表头完全同一套，不允许在这里另写 title / 原生 tooltip。
  const hintTrigger = useHintTrigger();
  const hintProps = useCallback(
    (key: string, label: string, options?: { icon?: HintItem["icon"]; wrap?: boolean }) => ({
      onPointerEnter: (event: ReactPointerEvent<HTMLElement>) => {
        if (event.pointerType === "touch") return;
        hintTrigger.enter(event.currentTarget, {
          key,
          items: [{ id: "hint", label, icon: options?.icon, wrap: options?.wrap }],
        });
      },
      onPointerLeave: () => hintTrigger.leave(key),
      onPointerDown: () => hintTrigger.press(key),
      onFocus: (event: ReactFocusEvent<HTMLElement>) => {
        if (event.target !== event.currentTarget) return;
        hintTrigger.enter(event.currentTarget, {
          key,
          items: [{ id: "hint", label, icon: options?.icon, wrap: options?.wrap }],
        });
      },
      onBlur: () => hintTrigger.leave(key),
    }),
    [hintTrigger],
  );
  const currentAppUrl = useMemo(() => {
    const query = searchParams.toString();
    return query ? `${pathname}?${query}` : pathname;
  }, [pathname, searchParams]);
  const selectedAccountId = (searchParams.get("accountId") ?? "").trim();
  const rawSelectedView = (searchParams.get("view") ?? "").trim();
  // 2026-10-06 口径定版：视图值 debt → liability，旧值永久保留为别名。
  const selectedView = rawSelectedView === "debt" ? "liability" : rawSelectedView;
  const selectedFixedAssetType = (searchParams.get("fixedAssetType") ?? "").trim();
  // 贷款类型参数 debtLoanType → loanType，旧参数名永久保留为别名。
  const selectedLiabilityLoanTypeRaw = (searchParams.get("loanType") ?? searchParams.get("debtLoanType") ?? "").trim();
  const selectedLiabilityLoanType = LOAN_TYPES.includes(selectedLiabilityLoanTypeRaw as LoanTypeValue)
    ? selectedLiabilityLoanTypeRaw as LoanTypeValue
    : null;
  const isRootInvestmentView =
    pathname === "/" &&
    (selectedView === "investfund" ||
      selectedView === "investmoney" ||
      selectedView === "investwealth" ||
      selectedView === "investbond" ||
      selectedView === "investstock" ||
      selectedView === "investexchange" ||
      selectedView === "investproperty" ||
      selectedView === "regularinvest");

  const [selectedOwnerFilter, setSelectedOwnerFilter] = useState(() => initialPreferences?.sidebarOwnerFilter ?? getSidebarOwnerFilterPreference());
  const [hideZero, setHideZero] = useState(() => initialPreferences?.sidebarHideZero ?? getSidebarHideZeroPreference());
  const [showFixedAssets, setShowFixedAssets] = useState(() => initialPreferences?.sidebarShowFixedAssets ?? getSidebarShowFixedAssetsPreference());
  const [showAllCashEntries, setShowAllCashEntries] = useState(() => initialPreferences?.sidebarShowAllCashEntries ?? getSidebarShowAllCashEntriesPreference());
  const [showReimbursements, setShowReimbursements] = useState(() => initialPreferences?.sidebarShowReimbursements ?? getSidebarShowReimbursementsPreference());
  const [mergeConsolidatedCreditCards, setMergeConsolidatedCreditCards] = useState(
    () => initialPreferences?.sidebarMergeConsolidatedCreditCards ?? getSidebarMergeConsolidatedCreditCardsPreference(),
  );
  const [moneyFundWalletsAsInvestments, setMoneyFundWalletsAsInvestments] = useState(
    () => initialPreferences?.sidebarMoneyFundWalletsAsInvestments ?? getSidebarMoneyFundWalletsAsInvestmentsPreference(),
  );
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => initialPreferences?.sidebarCollapsed ?? getSidebarCollapsedPreference());
  const [sidebarGroupBy, setSidebarGroupBy] = useState<"kind" | "institution" | "accountGroup">(() => initialPreferences?.sidebarGroupBy ?? getSidebarGroupPreference());
  const accountsScrollRef = useRef<HTMLDivElement | null>(null);
  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(new Set());
  const [collapsedAssetSubgroupKeys, setCollapsedAssetSubgroupKeys] = useState<Set<string>>(new Set());
  // 多币种子账户默认展开；收起状态按父账户 id 记忆（本会话内）。
  const [collapsedSubAccountParentIds, setCollapsedSubAccountParentIds] = useState<Set<string>>(new Set());
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [pendingSettings, setPendingSettings] = useState(false);
  const [hideFirstUseGuide, setHideFirstUseGuide] = useState(() => initialPreferences?.sidebarHideInitialData ?? getAppPreferences().sidebarHideInitialData);
  const [items, setItems] = useState(() => {
    const normalized = normalizeSidebarItems(initialItems, t);
    return normalized;
  });
  // 费用报销入口以「报销页真的有条目可列」为前提，条件与 /reimbursements 的查询完全一致：
  // 往来款/贷款账户 + 对象勾了「是否报销」+ 方向为应收。三条都满足才给入口，
  // 否则空账套（或只有付方向对象）点进去只会看到一个空工作区。
  const hasReimbursableAccounts = useMemo(() => {
    const isListedByReimbursementPage = (item: AccountItem): boolean =>
      (item.kind === "settlement" || item.kind === "loan")
      && item.counterpartyReimbursable === true
      && item.liabilityDirection === "receivable";
    const visit = (item: AccountItem): boolean =>
      isListedByReimbursementPage(item) || (item.children ?? []).some(visit);
    return items.some(visit);
  }, [items]);
  const reimbursementEntryVisible = showReimbursements && hasReimbursableAccounts;
  const [accountFilterOpen, setAccountFilterOpen] = useState(false);
  const [accountFilterText, setAccountFilterText] = useState("");
  const accountFilterQuery = accountFilterText.trim().toLowerCase();
  const openAccountFilter = useCallback(() => setAccountFilterOpen(true), []);
  const closeAccountFilter = useCallback(() => {
    setAccountFilterOpen(false);
    setAccountFilterText("");
  }, []);
  const accountUsage = useAccountUsage();
  const ledgerSwitcherAnchorRef = useRef<HTMLButtonElement>(null);
  const userMenuAnchorRef = useRef<HTMLButtonElement>(null);
  const userMenuRef = useRef<HTMLDivElement>(null);
  const initializedSectionsRef = useRef(false);
  const initializedAssetSubgroupsRef = useRef(false);
  const prefetchedHrefRef = useRef<Set<string>>(new Set());
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const [userMenuPosition, setUserMenuPosition] = useState<{ top: number; left: number } | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);
  const householdId = household?.id ?? "";
  const ownerOptions = useMemo(
    () => Array.from(new Set(items.flatMap((item) => (item.children?.length ? item.children : [item, ...(item.subAccounts ?? [])])
      .filter(isOwnerScopedSidebarItem)
      .map((child) => child.groupName || t("batchImport.ownerUnset")))))
      .filter((name) => name !== "未指定")
      .sort((a, b) => a.localeCompare(b, "zh-Hans-CN")),
    [items, t],
  );

  const updateUserMenuPosition = useCallback(() => {
    const anchor = userMenuAnchorRef.current;
    if (!anchor || typeof window === "undefined") return;
    const rect = anchor.getBoundingClientRect();
    const menuWidth = 160;
    const rawLeft = sidebarCollapsed ? rect.right + 8 : rect.left;
    const rawTop = sidebarCollapsed ? rect.top : rect.bottom + 6;
    const left = Math.min(Math.max(rawLeft, 8), Math.max(8, window.innerWidth - menuWidth - 8));
    const top = Math.min(Math.max(rawTop, 8), Math.max(8, window.innerHeight - 112));
    setUserMenuPosition({ top, left });
  }, [sidebarCollapsed]);

  function toggleUserMenu() {
    if (userMenuOpen) {
      setUserMenuOpen(false);
      return;
    }
    setSwitcherOpen(false);
    updateUserMenuPosition();
    setUserMenuOpen(true);
  }

  async function handleLogout() {
    setSwitcherOpen(false);
    setUserMenuOpen(false);
    setLoggingOut(true);
    try {
      const res = await fetch("/api/v1/auth/logout", {
        method: "POST",
        cache: "no-store",
      });
      const data = await res.json().catch(() => null) as { ok?: boolean; error?: string } | null;
      if (!res.ok || data?.ok !== true) {
        throw new Error(data?.error || `Logout API returned ${res.status}`);
      }
      // Desktop shell: the HTTP route only clears cookies in Chromium's memory.
      // Ask the main process to clear + flush them, otherwise closing the window
      // right now lets the old cookie come back from disk on the next launch.
      const desktop = getDesktopBridge();
      if (desktop) {
        try {
          await desktop.clearSession();
        } catch {
          // The cookies are already cleared over HTTP; never block the redirect.
        }
      }
      window.location.assign(withBasePath("/login"));
    } catch (error) {
      window.alert(error instanceof Error ? `${t("sidebarClient.logoutFailed")}: ${error.message}` : t("sidebarClient.logoutFailed"));
      setLoggingOut(false);
    }
  }

  useEffect(() => {
    if (!userMenuOpen) return;
    updateUserMenuPosition();
    function handlePointerDown(event: MouseEvent | PointerEvent) {
      const target = event.target as Node | null;
      if (!target) return;
      if (userMenuAnchorRef.current?.contains(target)) return;
      if (userMenuRef.current?.contains(target)) return;
      setUserMenuOpen(false);
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setUserMenuOpen(false);
    }
    window.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("resize", updateUserMenuPosition);
    window.addEventListener("scroll", updateUserMenuPosition, true);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("resize", updateUserMenuPosition);
      window.removeEventListener("scroll", updateUserMenuPosition, true);
    };
  }, [updateUserMenuPosition, userMenuOpen]);

  // Refresh items when fund data changes (debounced)
  // Only updates items whose data actually changed to minimize React re-renders
  const sidebarRefreshTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const sidebarRefreshBusy = useRef(false);
  const sidebarRefreshPending = useRef(false);
  const pendingScopedAccountIds = useRef<string[] | "full" | null>(null);

  useEffect(() => {
    startTransition(() => {
      const normalized = normalizeSidebarItems(initialItems, t);
      setItems(normalized);
    });
  }, [initialItems, t]);

  useEffect(() => {
    setCollapsedSections(new Set());
    setCollapsedAssetSubgroupKeys(new Set());
    initializedSectionsRef.current = false;
    initializedAssetSubgroupsRef.current = false;
  }, [householdId]);

  useEffect(() => {
    const applyScopedRows = (rows: ScopedAccountBalance[]) => {
      if (rows.length === 0) return;
      startTransition(() => {
        setItems((prev) => {
          const patched = patchSidebarAccountBalances(prev, rows);
          if (!patched.changed) return prev;
          const next = normalizeSidebarItems(patched.next, t);
          return next;
        });
      });
    };
    const debouncedRefresh = () => {
      if (sidebarRefreshTimer.current) clearTimeout(sidebarRefreshTimer.current);
      sidebarRefreshTimer.current = setTimeout(async () => {
        if (sidebarRefreshBusy.current) {
          sidebarRefreshPending.current = true;
          return;
        }
        const pendingIds = pendingScopedAccountIds.current;
        pendingScopedAccountIds.current = null;
        sidebarRefreshBusy.current = true;
        try {
          if (Array.isArray(pendingIds) && pendingIds.length > 0) {
            const scoped = await fetchScopedAccountBalances(pendingIds);
            const rows: ScopedAccountBalance[] = scoped?.ok ? scoped.data : [];
            if (rows.length > 0) applyScopedRows(rows);
            return;
          }
          if (pendingIds !== "full") return;
          const data = await fetchInternalAccountBalances();
          const freshAccounts = data?.ok && Array.isArray(data.accounts) ? data.accounts : null;
          if (freshAccounts) {
            startTransition(() => {
              setItems(prev => {
                const { creditCardSidebarLabelTemplate } = getAppPreferences();
                const fresh: AccountItem[] = normalizeSidebarItems(freshAccounts
                  .filter((a: any) => a.isActive !== false)
                  .map((a: any) => toSidebarAccountItem(a, t, creditCardSidebarLabelTemplate)), t);
                // Merge: only update items whose data actually changed
                // Unchanged items keep their object reference → React skips re-render
                let changed = false;
                const next = prev.map(p => {
                  const f = fresh.find(f => f.id === p.id);
                  if (f && getSidebarItemSignature(p) !== getSidebarItemSignature(f)) {
                    changed = true;
                    return f;
                  }
                  return p;
                });
                // Handle newly created accounts
                for (const f of fresh) {
                  if (!prev.some(p => p.id === f.id)) {
                    next.push(f);
                    changed = true;
                  }
                }
                if (next.length !== fresh.length) {
                  return fresh;
                }
                return changed ? next : prev;
              });
            });
          }
        } catch (error) {
          console.warn("Sidebar balance refresh failed", error);
        } finally {
          sidebarRefreshBusy.current = false;
          if (sidebarRefreshPending.current) {
            sidebarRefreshPending.current = false;
            debouncedRefresh();
          }
        }
      }, 100);
    };
    const onFinanceChanged = (event: Event) => {
      const detail = (event as CustomEvent<FinanceDataChangedDetail>).detail;
      const scopedIds = balanceRefreshScope(detail);
      if (scopedIds !== "full") {
        if (!scopedIds.length) return;
        if (!sidebarRefreshBusy.current && pendingScopedAccountIds.current === null && coversBalanceScope(detail.balances, scopedIds)) {
          applyScopedRows(detail.balances.data);
          return;
        }
        if (pendingScopedAccountIds.current !== "full") {
          const current = pendingScopedAccountIds.current;
          pendingScopedAccountIds.current = Array.from(new Set([...(Array.isArray(current) ? current : []), ...scopedIds]));
        }
      } else {
        pendingScopedAccountIds.current = "full";
      }
      debouncedRefresh();
    };
    window.addEventListener(FINANCE_DATA_CHANGED_EVENT, onFinanceChanged);
    return () => {
      window.removeEventListener(FINANCE_DATA_CHANGED_EVENT, onFinanceChanged);
      if (sidebarRefreshTimer.current) clearTimeout(sidebarRefreshTimer.current);
      sidebarRefreshPending.current = false;
    };
  }, [householdId, t]);

  // 客户端导航不会重新渲染 layout：侧边栏余额会一直停在首次 SSR 的数值上。
  // 账期切换 / 账单 cycle 缓存刚重建时，账单页已经是新数字，左侧还是旧值（典型：0）。
  // 每次导航后按「信用卡集合」做一次轻量校验，拿到新值走和记账后相同的 patch 路径。
  const creditSidebarIdsKey = useMemo(() => {
    const ids: string[] = [];
    const walk = (list: readonly AccountItem[]) => {
      for (const item of list) {
        if (item.id && item.kind === "bank_credit") ids.push(String(item.id));
        if (item.children?.length) walk(item.children);
        if (item.subAccounts?.length) walk(item.subAccounts);
      }
    };
    walk(items);
    return Array.from(new Set(ids)).sort().join(",");
  }, [items]);
  const creditBalanceCheckRef = useRef(0);

  useEffect(() => {
    if (!creditSidebarIdsKey) return;
    const now = Date.now();
    if (now - creditBalanceCheckRef.current < 15_000) return;
    creditBalanceCheckRef.current = now;
    const ids = creditSidebarIdsKey.split(",");
    let cancelled = false;
    void fetchScopedAccountBalances(ids)
      .then((scoped) => {
        if (cancelled || !scoped?.ok) return;
        startTransition(() => {
          setItems((prev) => {
            const patched = patchSidebarAccountBalances(prev, scoped.data);
            if (!patched.changed) return prev;
            const next = normalizeSidebarItems(patched.next, t);
            return next;
          });
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [pathname, creditSidebarIdsKey, t]);

  useEffect(() => {
    const applyPrefs = () => {
      const prefs = getAppPreferences();
      setSelectedOwnerFilter(prefs.sidebarOwnerFilter);
      setHideZero(prefs.sidebarHideZero);
      setShowFixedAssets(prefs.sidebarShowFixedAssets);
      setShowAllCashEntries(prefs.sidebarShowAllCashEntries);
      setShowReimbursements(prefs.sidebarShowReimbursements);
      setMergeConsolidatedCreditCards(prefs.sidebarMergeConsolidatedCreditCards);
      setMoneyFundWalletsAsInvestments(prefs.sidebarMoneyFundWalletsAsInvestments);
      setHideFirstUseGuide(prefs.sidebarHideInitialData);
      setSidebarCollapsed(prefs.sidebarCollapsed);
      setSidebarGroupBy(getSidebarGroupPreference());
    };
    applyPrefs();
    window.addEventListener(APP_PREFS_EVENT, applyPrefs as EventListener);
    return () => window.removeEventListener(APP_PREFS_EVENT, applyPrefs as EventListener);
  }, []);

  useEffect(() => {
    if (pathname.startsWith("/settings")) setPendingSettings(false);
  }, [pathname]);

  useEffect(() => {
    const clearPrefetchMarkers = () => {
      prefetchedHrefRef.current.clear();
    };
    window.addEventListener(FINANCE_DATA_CHANGED_EVENT, clearPrefetchMarkers);
    window.addEventListener(APP_PREFS_EVENT, clearPrefetchMarkers);
    return () => {
      window.removeEventListener(FINANCE_DATA_CHANGED_EVENT, clearPrefetchMarkers);
      window.removeEventListener(APP_PREFS_EVENT, clearPrefetchMarkers);
    };
  }, []);

  const prefetchRoute = useCallback((href: string) => {
    if (!href || href === currentAppUrl) return;
    const prefetched = prefetchedHrefRef.current;
    if (prefetched.has(href)) return;
    if (prefetched.size > 80) prefetched.clear();
    prefetched.add(href);

    const run = () => {
      try {
        router.prefetch(href);
      } catch {
        prefetched.delete(href);
      }
    };
    if (typeof window !== "undefined" && window.requestIdleCallback) {
      window.requestIdleCallback(run, { timeout: 250 });
    } else if (typeof window !== "undefined") {
      window.setTimeout(run, 40);
    }
  }, [currentAppUrl, router]);

  function cycleOwnerFilter() {
    const cycle = ["", ...ownerOptions];
    const current = getSidebarOwnerFilterPreference();
    const currentIndex = cycle.indexOf(current);
    const next = cycle[(currentIndex + 1 + cycle.length) % cycle.length] ?? "";
    setSelectedOwnerFilter(next);
    setSidebarOwnerFilterPreference(next);
  }

  function toggleHideZero() {
    const next = !hideZero;
    setHideZero(next);
    setSidebarHideZeroPreference(next);
  }

  function toggleSidebarCollapsed() {
    const next = !sidebarCollapsed;
    setSidebarCollapsed(next);
    setSidebarCollapsedPreference(next);
    if (next) setSwitcherOpen(false);
  }

  function cycleSidebarGroupBy() {
    // 三档循环：类型 → 机构 → 分组标签 → 类型。
    const next = sidebarGroupBy === "kind"
      ? "institution"
      : sidebarGroupBy === "institution"
        ? "accountGroup"
        : "kind";
    setSidebarGroupBy(next);
    setSidebarGroupPreference(next);
  }

  /**
   * 展开分区后把该分区的标题滚到账户区顶部。
   * 否则分区标题停在账户区底部，展开后只有第一行账户冒出来（其余在可视区外），
   * 用户点到的其实是滚动区外的行/背景，表现成「点账户没反应」。
   */
  function scrollSectionToTop(key: string) {
    requestAnimationFrame(() => {
      const node = accountsScrollRef.current?.querySelector<HTMLElement>(`[data-sidebar-section="${key}"]`);
      node?.scrollIntoView({ block: "start" });
    });
  }

  function toggleSection(key: string) {
    const willExpand = collapsedSections.has(key);
    setCollapsedSections(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
    if (willExpand) scrollSectionToTop(key);
  }

  function openOnlySection(key: string) {
    const willExpand = collapsedSections.has(key);
    setCollapsedSections(prev => {
      if (!prev.has(key)) {
        const next = new Set(prev);
        next.add(key);
        return next;
      }
      return new Set(sections.map((section) => section.kind).filter((sectionKey) => sectionKey !== key));
    });
    if (willExpand) scrollSectionToTop(key);
  }

  const navItemCls = (href: string, forceActive = false) =>
    `flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm transition-all duration-200 ${
      forceActive || (href === "/" ? pathname === "/" : pathname.startsWith(href))
        ? "sidebar-item-active"
        : "text-slate-600 hover:bg-white hover:text-slate-900"
    }`;

  const accountLinkCls = (active: boolean) =>
    `flex items-center justify-between rounded-lg px-3 py-1.5 text-xs transition-all duration-200 ${
      active
        ? "border border-blue-100 bg-blue-50/80 text-slate-900 shadow-sm"
        : "border border-transparent text-slate-600 hover:border-slate-100 hover:bg-white hover:text-slate-900"
    }`;

  const balCls = (n: number) => {
    const rounded = roundDisplayNumber(n);
    return rounded > 0 ? (isRedUp ? "text-red-700" : "text-emerald-800") : rounded < 0 ? (isRedUp ? "text-emerald-800" : "text-red-700") : "text-foreground/40";
  };
  const baseCurrency = household?.baseCurrency || "CNY";
  const resolveSidebarBalance = useCallback((item: AccountItem) => {
    const resolved = resolveAccountCurrencyDisplayValue(item, baseCurrency, "converted");
    return {
      ...resolved,
      value: resolved.value == null
        ? null
        : roundDisplayNumber(item.kind === "bank_credit" ? -resolved.value : resolved.value),
    };
  }, [baseCurrency]);
  const displayBalanceValue = useCallback((item: AccountItem) => resolveSidebarBalance(item).value, [resolveSidebarBalance]);
  const displayBalance = useCallback((item: AccountItem) => displayBalanceValue(item) ?? 0, [displayBalanceValue]);
  // 合并账单组内每张卡都显示同一份账单余额，节合计必须按账单组去重，
  // 否则同一份欠款会被算成「卡张数 × 账单金额」。
  const sumSectionBalance = useCallback((list: AccountItem[]) => {
    const seen = new Set<string>();
    let total = 0;
    for (const item of list) {
      const key = item.creditBillStorageId || item.id;
      if (!key || seen.has(key)) continue;
      seen.add(key);
      total += displayBalance(item);
    }
    return total;
  }, [displayBalance]);
  const formatSidebarBalance = useCallback((item: AccountItem) => {
    const resolved = resolveSidebarBalance(item);
    return resolved.value == null ? t("sidebar.balance.missingFxRate") : formatCurrencyMoney(resolved.value, resolved.currency);
  }, [resolveSidebarBalance, t]);
  const displaySectionTotal = (_kind: string, value: number) => roundDisplayNumber(value);
  const itemBalanceCls = (item: AccountItem) => {
    const value = displayBalanceValue(item);
    return value == null ? "text-amber-700" : balCls(value);
  };
  const sectionBalanceCls = (kind: string, value: number) => balCls(displaySectionTotal(kind, value));
  const sectionLabel = (label: string) => {
    if (label === "资产") return t("sidebar.section.fundingAccounts");
    if (label === "信用卡") return t("sidebar.section.creditCards");
    if (label === "投资") return t("sidebar.section.investments");
    if (label === FIXED_ASSET_SECTION) return t("sidebar.section.fixedAssets");
    if (label === "保险") return t("sidebar.section.insurance");
    if (label === LOAN_SECTION) return t("sidebar.section.loans");
    if (label === LIABILITY_SECTION) return t("sidebar.section.settlements");
    return label;
  };
  const assetSubgroupLabel = (label: string) => {
    if (label === "现金") return t("sidebar.kind.cash");
    if (label === "借记卡") return t("sidebar.kind.bankDebit");
    if (label === "电子钱包") return t("sidebar.kind.ewallet");
    if (label === "定期") return t("sidebar.kind.deposit");
    if (label === "其他资产") return t("sidebar.kind.other");
    return label;
  };
  const inlineKindLabel = (kind: string) => {
    if (kind === "cash") return t("sidebar.kind.cash");
    if (kind === "bank_debit") return t("sidebar.kind.bankDebit");
    if (kind === "ewallet") return t("sidebar.kind.ewallet");
    if (kind === "deposit") return t("sidebar.kind.deposit");
    if (kind === "investment" || kind === "investment_fund") return t("sidebar.kind.investment");
    if (kind === "investment_money") return t("sidebar.kind.moneyFund");
    if (kind === "investment_wealth") return t("sidebar.kind.wealth");
    if (kind === "investment_bond") return t("entry.kind.bond");
    if (kind === "investment_stock") return t("investment.product.stock");
    if (kind === "investment_metal") return t("investment.product.metal");
    if (kind === "investment_property") return t("investment.product.property");
    if (kind === FIXED_ASSET_SUMMARY_KIND) return t("sidebar.section.fixedAssets");
    if (kind === "insurance") return t("sidebar.kind.insurance");
    if (kind === "bank_credit") return t("sidebar.kind.creditCard");
    if (kind === "loan_summary") return t("sidebar.section.settlements");
    if (kind === REIMBURSEMENT_SUMMARY_KIND) return t("sidebar.section.reimbursements");
    if (kind === "settlement") return t("account.kind.settlement");
    if (kind === "loan") return t("account.kind.loan");
    return t("sidebar.kind.other");
  };
  const collapsedNavCls = (active: boolean) =>
    `flex h-10 w-10 items-center justify-center rounded-xl transition-all duration-200 ${
      active
        ? "bg-blue-50 text-blue-600 shadow-sm"
        : "text-slate-500 hover:bg-white hover:text-slate-900"
    }`;

  /**
   * 合并账单信用卡折叠：同一所有人在同一机构下的合并账单组只留一条
   * 「机构·信用卡」。余额/跳转沿用组内主卡（组内每张卡本就显示同一份账单），
   * 搜索账户时保持逐张卡，方便按卡名定位。
   */
  const collapseCreditBillGroups = useCallback((list: AccountItem[]): AccountItem[] => {
    if (!mergeConsolidatedCreditCards || accountFilterQuery) return list;
    const membersByGroup = new Map<string, AccountItem[]>();
    // 多币种父卡（聚合账户）也是合并账单成员：币种子户已在侧边栏隐藏，
    // 父卡是组内唯一代表行，折叠口径与普通卡一致（2026-12-22 用户裁定）。
    for (const item of list) {
      if (item.kind !== "bank_credit" || !item.creditBillGroupKey) continue;
      const members = membersByGroup.get(item.creditBillGroupKey) ?? [];
      members.push(item);
      membersByGroup.set(item.creditBillGroupKey, members);
    }
    if (membersByGroup.size === 0) return list;
    const emitted = new Set<string>();
    return list.flatMap((item) => {
      if (item.kind !== "bank_credit" || !item.creditBillGroupKey) return [item];
      const key = item.creditBillGroupKey;
      if (emitted.has(key)) return [];
      emitted.add(key);
      const members = membersByGroup.get(key) ?? [item];
      if (members.length <= 1) return members;
      const storageId = item.creditBillStorageId || item.id || "";
      const leader = members.find((member) => member.id === storageId) ?? members[0];
      const institution = (leader.institution || "").trim() || t("insurance.noInstitution");
      const label = `${institution}·${t("sidebar.kind.creditCard")}`;
      return [{
        ...leader,
        name: label,
        label,
        shortLabel: label,
        hoverTitle: [leader.groupName, label, members.map((member) => member.name).filter(Boolean).join(" / ")]
          .filter(Boolean)
          .join(" · "),
        isCreditBillGroupRow: true,
        creditBillGroupAccountIds: members.map((member) => member.id).filter((id): id is string => !!id),
      }];
    });
  }, [mergeConsolidatedCreditCards, accountFilterQuery, t]);

  // Restore and Refine Grouping logic
  const visibleItems = useMemo(() => {
    // 显式筛选账户时不受零余额隐藏影响（含「隐藏零余额」和已结清银行贷款的兜底隐藏）：
    // 否则搜「中信」只能看到仍有余额的中信·5856 等少数几张卡，其余账户全被藏掉。
    const hideZeroBalances = hideZero && !accountFilterQuery;
    const passesCommonVisibility = (item: AccountItem) => {
      const visibleBalance = displayBalanceValue(item);
      if (!accountFilterQuery && visibleBalance != null && item.kind === "loan" && item.institutionType === "bank" && isDisplayZeroMoney(visibleBalance)) return false;
      if (visibleBalance != null && hideZeroBalances && isDisplayZeroMoney(visibleBalance)) return false;
      if (selectedOwnerFilter && isOwnerScopedSidebarItem(item) && (item.groupName || t("batchImport.ownerUnset")) !== selectedOwnerFilter) return false;
      return true;
    };
    const isVisibleLeaf = (item: AccountItem) => {
      if (isSidebarSettlementLoan(item)) return false;
      return passesCommonVisibility(item);
    };
    const matchesAccountFilter = (item: AccountItem) =>
      accountItemMatchesFilter(item, accountFilterQuery);
    const childMatchesAccountFilter = (child: AccountItem) =>
      accountItemMatchesFilter(child, accountFilterQuery);
    const visible = items.flatMap<AccountItem>((item) => {
      if (item.kind === FIXED_ASSET_SUMMARY_KIND && item.children?.length) {
        if (!showFixedAssets) return [];
        const selfMatched = matchesAccountFilter(item);
        const children = item.children.filter((child) => passesCommonVisibility(child) && (selfMatched || childMatchesAccountFilter(child)));
        if (children.length === 0) return [];
        const convertedValues = children
          .map(displayBalanceValue)
          .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
        const allConverted = convertedValues.length === children.length;
        const convertedTotal = convertedValues.reduce((sum, value) => sum + value, 0);
        return [{
          ...item,
          children,
          balance: allConverted
            ? convertedTotal
            : children.reduce((sum, child) => sum + child.balance, 0),
          convertedBalance: allConverted ? convertedTotal : null,
          currency: allConverted ? baseCurrency : children[0]?.currency ?? baseCurrency,
          baseCurrency,
          fxRateMissing: !allConverted,
        }];
      }
      if ((item.kind !== "loan_summary" && item.kind !== REIMBURSEMENT_SUMMARY_KIND) || !item.children?.length) {
        const selfMatched = matchesAccountFilter(item);
        const subAccounts = visibleCurrencyRows(item.subAccounts ?? [], baseCurrency).filter(
          (child) => passesCommonVisibility(child) && (selfMatched || childMatchesAccountFilter(child)),
        );
        if (!selfMatched && !(item.children ?? []).some(childMatchesAccountFilter) && !subAccounts.length) return [];
        if (subAccounts?.length) {
          // 父账户是统计单元、自己没有明细：只要还有可见子账户就保留折叠行，
          // 否则「父账户余额为 0 / 被隐藏零」会把整个子账户树一起吞掉。
          return [{ ...item, subAccounts }];
        }
        return isVisibleLeaf(item) ? [{ ...item, subAccounts }] : [];
      }
      const selfMatched = matchesAccountFilter(item);
      const children = visibleCurrencyRows(item.children, baseCurrency).filter((child) => passesCommonVisibility(child) && (selfMatched || childMatchesAccountFilter(child)));
      if (children.length === 0) return [];
      const childrenTotal = children.reduce((sum, child) => sum + displayBalance(child), 0);
      return [{
        ...item,
        children,
        balance: childrenTotal,
        convertedBalance: childrenTotal,
        currency: baseCurrency,
        baseCurrency,
      }];
    });
    return collapseCreditBillGroups(visible);
  }, [items, hideZero, selectedOwnerFilter, showFixedAssets, baseCurrency, accountFilterQuery, displayBalance, displayBalanceValue, collapseCreditBillGroups, t]);

  const sections = useMemo(() => {
    // 「设置 → 显示 → 按使用频率调整账户顺序」关掉后保持账户原始顺序。
    // accountUsage 在开关切换时会被 useAccountUsage 置空，所以这个 memo 会重算。
    const usageSortEnabled = getAccountUsageSortEnabledPreference();
    const sortAccountsByUsage = (accounts: AccountItem[]) =>
      usageSortEnabled && accounts.length >= SIDEBAR_USAGE_SORT_MIN_GROUP_SIZE
        ? sortByAccountUsage(accounts, accountUsage)
        : accounts;
    // 机构分组内同样走统一打分（长期习惯分 + 起步阻尼），不再用裸使用次数，
    // 否则一次操作就能把账户从第 10 位顶到第 1 位。
    const usageNow = Date.now();
    const compareAccountUsage = (a: AccountItem, b: AccountItem) => {
      if (!usageSortEnabled) return 0;
      const aStat = a.id ? accountUsage[a.id] : undefined;
      const bStat = b.id ? accountUsage[b.id] : undefined;
      const scoreDiff = accountUsageScore(bStat, usageNow) - accountUsageScore(aStat, usageNow);
      if (scoreDiff !== 0) return scoreDiff;
      const recencyDiff = (bStat?.lastUsedAt ?? 0) - (aStat?.lastUsedAt ?? 0);
      if (recencyDiff !== 0) return recencyDiff;
      const countDiff = (bStat?.count ?? 0) - (aStat?.count ?? 0);
      if (countDiff !== 0) return countDiff;
      return a.label.localeCompare(b.label, "zh-Hans-CN");
    };
    const buildLoanSubgroups = (loanItems: AccountItem[]): SidebarSubgroup[] => {
      return LOAN_TYPES.map((loanType) => {
        const accounts = sortAccountsByUsage(loanItems.filter(isLoanTypeSidebarItem(loanType)));
        return {
          key: loanSubgroupKey(loanType),
          label: t(`loan.type.${loanType}`),
          accounts,
          total: sumSectionBalance(accounts),
          href: `/?view=liability&loanType=${loanType}`,
        };
      }).filter((subgroup) => subgroup.accounts.length > 0);
    };
    const buildLiabilitySections = (): SidebarSection[] => {
      const loanItems = visibleItems.filter(isSidebarLoanItem);
      const liabilityItems = visibleItems.filter((item) => item.kind === "loan_summary");
      const liabilitySections: SidebarSection[] = [];
      if (liabilityItems.length > 0) {
        liabilitySections.push({
          kind: LIABILITY_SECTION,
          label: LIABILITY_SECTION,
          accounts: sortAccountsByUsage(liabilityItems),
          total: sumSectionBalance(liabilityItems),
          subgroups: [],
        });
      }
      if (loanItems.length > 0) {
        liabilitySections.push({
          kind: LOAN_SECTION,
          label: LOAN_SECTION,
          accounts: sortAccountsByUsage(loanItems),
          total: sumSectionBalance(loanItems),
          subgroups: buildLoanSubgroups(loanItems),
        });
      }
      return liabilitySections;
    };
    // 机构 / 自定义分组标签两档：都是「按一个字符串字段切节」，只是取值来源不同。
    // 分组标签是用户自己起的名字（2026-11-13），空值归到「未分组」并排在最后。
    if (sidebarGroupBy === "institution" || sidebarGroupBy === "accountGroup") {
      const groupByLabel = sidebarGroupBy === "accountGroup";
      const ungroupedLabel = groupByLabel ? t("sidebar.ungroupedAccounts") : t("insurance.noInstitution");
      const liabilityKinds = new Set(["loan", "loan_summary", REIMBURSEMENT_SUMMARY_KIND]);
      const map = new Map<string, SidebarSection>();
      for (const item of visibleItems) {
        if (liabilityKinds.has(item.kind)) continue;
        const label = item.kind === FIXED_ASSET_SUMMARY_KIND
          ? FIXED_ASSET_SECTION
          : groupByLabel
            ? item.accountGroup?.trim() || ungroupedLabel
            : item.institution?.trim() || ungroupedLabel;
        const key = `${sidebarGroupBy}:${label}`;
        const existing = map.get(key);
        if (existing) {
          existing.accounts.push(item);
        } else {
          map.set(key, {
            kind: key,
            label,
            accounts: [item],
            total: 0,
            subgroups: [],
          });
        }
      }
      // 合计在收集完成后统一算：合并账单组内每张卡都显示同一份账单余额，
      // 边遍历边累加会把同一份欠款按卡张数重复计入。
      for (const section of map.values()) section.total = sumSectionBalance(section.accounts);
      const fieldSections = Array.from(map.values())
        .map((section) => ({
          ...section,
          accounts: section.accounts.length >= SIDEBAR_USAGE_SORT_MIN_GROUP_SIZE
            ? [...section.accounts].sort((a, b) => {
                const kindDiff = (KIND_SORT_ORDER.get(a.kind) ?? 999) - (KIND_SORT_ORDER.get(b.kind) ?? 999);
                if (kindDiff !== 0) return kindDiff;
                return compareAccountUsage(a, b);
              })
            : section.accounts,
        }))
        .sort((a, b) => {
          // 未分组的账户永远垫底，避免混在一堆用户自定义名字中间找。
          const aUngrouped = a.label === ungroupedLabel;
          const bUngrouped = b.label === ungroupedLabel;
          if (aUngrouped !== bUngrouped) return aUngrouped ? 1 : -1;
          return a.label.localeCompare(b.label, "zh-Hans-CN");
        });
      return [...fieldSections, ...buildLiabilitySections()];
    }

    // 「设置 → 显示 → 绑定货基的电子钱包归入投资」打开后，带 6 位货基代码的钱包
    // 在侧边栏按投资成员参与分组；item.kind 仍是 ewallet，导航目标（钱包视图）
    // 与余额口径都不变，所以只在这里换一个用于分组的显示类型。
    const sectionKindOf = (item: AccountItem) =>
      moneyFundWalletsAsInvestments && item.kind === "ewallet" && item.linkedFundCode
        ? "investment_money"
        : item.kind;
    const groups = [
      { label: "资产", kinds: ASSET_KINDS },
      { label: "信用卡", kinds: CREDIT_KINDS },
      { label: "投资", kinds: INVEST_KINDS },
      { label: FIXED_ASSET_SECTION, kinds: FIXED_ASSET_KINDS },
      { label: "保险", kinds: INSURANCE_KINDS },
      { label: LIABILITY_SECTION, kinds: LIABILITY_KINDS },
      { label: LOAN_SECTION, kinds: LOAN_KINDS },
    ];
    return groups.map(g => {
      const filtered = visibleItems.filter(it => {
        const kind = sectionKindOf(it);
        return g.kinds.includes(kind) || (g.label === "投资" && kind.startsWith("investment_") && kind !== "investment_property");
      });
      const subgroups =
        g.label === "资产"
          ? (() => {
              const subgroupItems = ASSET_SUBGROUPS.map((subgroup) => {
                const accounts = sortAccountsByUsage(filtered.filter((item) => subgroup.kinds.includes(sectionKindOf(item))));
                return {
                  key: subgroup.key,
                  label: subgroup.label,
                  accounts,
                  total: sumSectionBalance(accounts),
                };
              }).filter((subgroup) => subgroup.accounts.length > 0);
              const coveredKinds = new Set(ASSET_SUBGROUPS.flatMap((subgroup) => subgroup.kinds));
              const fallbackAccounts = sortAccountsByUsage(filtered.filter((item) => !coveredKinds.has(sectionKindOf(item))));
              if (fallbackAccounts.length > 0) {
                subgroupItems.push({
                  key: "other_asset",
                  label: "其他资产",
                  accounts: fallbackAccounts,
                  total: sumSectionBalance(fallbackAccounts),
                });
              }
              return subgroupItems;
            })()
          : g.label === LOAN_SECTION
            ? buildLoanSubgroups(filtered)
          : [];
      return {
        kind: g.label, label: g.label, accounts: sortAccountsByUsage(filtered),
        total: sumSectionBalance(filtered),
        subgroups,
      };
    }).filter(s => s.accounts.length > 0);
  }, [visibleItems, sidebarGroupBy, accountUsage, displayBalance, sumSectionBalance, t, moneyFundWalletsAsInvestments]);

  const selectedLiabilityPerson = (searchParams.get("liabilityPerson") ?? "").trim();
  const liabilityPersonKeyFor = (item: AccountItem) => item.id ? `account:${item.id}` : "";
  const isLiabilityAccountSelected = (item: AccountItem) =>
    pathname === "/" && selectedView === "liability" && liabilityPersonKeyFor(item) === selectedLiabilityPerson;

  function isAccountItemActive(item: AccountItem) {
    if (pathname === "/reimbursements") {
      const selectedReimbursementAccountId = (searchParams.get("accountId") ?? "").trim();
      if (item.kind === REIMBURSEMENT_SUMMARY_KIND) {
        return !selectedReimbursementAccountId || (item.children?.some((child) => child.id === selectedReimbursementAccountId) ?? false);
      }
      return item.counterpartyReimbursable === true && !!item.id && selectedReimbursementAccountId === item.id;
    }
    if (pathname !== "/") return false;
    if (item.kind === "loan_summary") {
      return selectedView === "liability" && (!selectedLiabilityPerson || (item.children?.some(isLiabilityAccountSelected) ?? false));
    }
    if (item.kind === "loan" || item.kind === "settlement") return isLiabilityAccountSelected(item) || (!!item.id && selectedAccountId === item.id && selectedView === "liability");
    if (item.kind === FIXED_ASSET_SUMMARY_KIND) {
      if (selectedFixedAssetType) {
        const itemType = item.id?.startsWith(`${FIXED_ASSET_SUMMARY_ID}:`)
          ? item.id.slice(FIXED_ASSET_SUMMARY_ID.length + 1)
          : "";
        return selectedView === "investproperty" && itemType === selectedFixedAssetType;
      }
      return selectedView === "investproperty" && !selectedAccountId;
    }
    if (item.creditBillGroupAccountIds?.includes(selectedAccountId)) return true;
    if (item.id && selectedAccountId === item.id) return true;
    // 选中的是多币种子账户时，父账户行、所属分区/子分组也必须算「选中」，
    // 否则打开子账户后侧边栏会把当前分区折叠掉、滚动位置也找不到它。
    return (item.subAccounts ?? []).some((child) =>
      child.id && selectedAccountId === child.id,
    );
  }

  function sidebarItemHref(it: AccountItem) {
    if (it.kind === FIXED_ASSET_SUMMARY_KIND) {
      const type = it.id?.startsWith(`${FIXED_ASSET_SUMMARY_ID}:`)
        ? it.id.slice(FIXED_ASSET_SUMMARY_ID.length + 1)
        : "";
      const q = new URLSearchParams();
      q.set("view", "investproperty");
      if (type) q.set("fixedAssetType", type);
      return `/?${q.toString()}`;
    }
    if (it.kind === "loan_summary") return "/?view=liability";
    if (it.kind === REIMBURSEMENT_SUMMARY_KIND) return "/reimbursements";
    if (it.kind === "loan" || it.kind === "settlement") {
      if (it.counterpartyReimbursable) {
        return it.id ? `/reimbursements?accountId=${it.id}` : "/reimbursements";
      }
      const q = new URLSearchParams();
      q.set("view", "liability");
      const liabilityPersonKey = liabilityPersonKeyFor(it);
      if (liabilityPersonKey) q.set("liabilityPerson", liabilityPersonKey);
      return `/?${q.toString()}`;
    }
    const q = new URLSearchParams();
    if (!it.id) return "/overview";
    q.set("accountId", it.id);
    const view = it.kind.startsWith("investment")
      ? getInvestmentAccountView(it)
      : it.kind === "deposit"
        ? "deposit"
        : it.kind === "insurance"
          ? "insurance"
          : (it.kind === "bank_credit" ? "bill" : "detail");
    q.set("view", view);
    return `/?${q.toString()}`;
  }

  function handleSidebarAccountClick(
    event: ReactMouseEvent<HTMLAnchorElement>,
    href: string,
    item: AccountItem,
  ) {
    if (accountFilterOpen) closeAccountFilter();
    if (
      event.defaultPrevented
      || event.button !== 0
      || event.metaKey
      || event.ctrlKey
      || event.shiftKey
      || event.altKey
      || !item.id
      || item.id === selectedAccountId
    ) return;

    const target = new URL(href, window.location.href);
    // 认显示口径后缀：绑货基的钱包默认关「收益」，缓存 key 是 `<id>:hideIncome`，
    // 按裸 id 查会永远判成没缓存 —— 那正是这条快路径以前把 ewallet 整个排除掉的原因。
    if (target.searchParams.get("view") !== "detail") return;
    const canProject = isCashLedgerAccount(item) && readStoredDetailPreference(item.id)?.detailAll
      && hasCompletedDetailCacheForScope(ALL_CASH_DETAIL_SCOPE_ID);
    if (!hasCompletedDetailCacheForScope(item.id) && !canProject) return;
    target.searchParams.set("_detailCache", "1");
    event.preventDefault();
    router.push(withoutBasePath(`${target.pathname}${target.search}${target.hash}`), { scroll: false });
  }

  /**
   * 「全部收支记录」也走同一套缓存快路径。
   *
   * 这份视图的首屏要服务端在几万行的账本上重算一遍分页 CTE（实测 2.7s），而客户端
   * 模块缓存里往往已经握着整份（用户刚从这份视图切走）——那次 RSC 查询纯粹是白等：
   * 路由切过去以后表格立刻就被缓存快照替换掉。所以整份到齐时带上 `_detailCache=1`，
   * 让 RSC 跳过明细查询，切视图立刻完成；数据由客户端缓存直接铺，再后台校正。
   */
  function handleAllCashClick(event: ReactMouseEvent<HTMLAnchorElement>, href: string) {
    if (
      event.defaultPrevented
      || event.button !== 0
      || event.metaKey
      || event.ctrlKey
      || event.shiftKey
      || event.altKey
      || selectedView === "allcash"
    ) return;
    if (!hasCompletedDetailCacheForScope(ALL_CASH_DETAIL_SCOPE_ID)) return;
    const target = new URL(href, window.location.href);
    target.searchParams.set("_detailCache", "1");
    event.preventDefault();
    router.push(withoutBasePath(`${target.pathname}${target.search}${target.hash}`), { scroll: false });
  }

  function sidebarItemHoverTitle(it: AccountItem) {
    return it.hoverTitle ?? [isSidebarSettlementLoan(it) ? "" : it.groupName, it.label, inlineKindLabel(it.kind), it.currency].filter(Boolean).join(" · ");
  }

  function sidebarItemRowLabel(it: AccountItem) {
    // 折叠后的「机构·信用卡」已经是最终文案；按机构/分组视图不能再给它加一次类型前缀。
    if (it.isCreditBillGroupRow) return it.label;
    return sidebarGroupBy !== "kind" && it.kind !== "loan_summary" && it.kind !== REIMBURSEMENT_SUMMARY_KIND
      ? it.kind === FIXED_ASSET_SUMMARY_KIND
        ? it.label
        : it.kind === "insurance"
          ? (it.shortLabel || it.label)
          : `${inlineKindLabel(it.kind)}·${it.shortLabel || it.label}`
      : it.label;
  }

  // 子账户行只补「父行看不到的差异」：币种。账户名通常已带 ` · USD`（多币种子账户默认名），
  // 不带时补一个 ISO 后缀，避免同一父账户下两行文字完全一样。
  function sidebarSubAccountLabel(child: AccountItem) {
    // 用服务端按「账户显示格式」渲染好的 label，而不是原始 name：
    // 直接取 name 会在设置含机构/类型时只显示名称。
    const name = child.label?.trim() || child.name?.trim() || sidebarItemRowLabel(child);
    const currency = (child.currency ?? "").trim();
    if (!currency) return name;
    return name.toUpperCase().includes(currency.toUpperCase()) ? name : `${name} · ${currency}`;
  }

  const activeSectionKind = sections.find((section) => {
    if (
      pathname === "/" &&
      selectedView === "liability" &&
      selectedLiabilityLoanType &&
      section.kind === LOAN_SECTION &&
      section.subgroups.some((subgroup) => subgroup.key === loanSubgroupKey(selectedLiabilityLoanType))
    ) {
      return true;
    }
    return section.accounts.some(isAccountItemActive);
  })?.kind ?? sections[0]?.kind ?? "";

  const activeSubgroupKey = (() => {
    if (sidebarGroupBy !== "kind") return "";
    if (pathname === "/" && selectedView === "liability" && selectedLiabilityLoanType) {
      const key = loanSubgroupKey(selectedLiabilityLoanType);
      const loanSection = sections.find((section) => section.kind === LOAN_SECTION);
      if (loanSection?.subgroups.some((subgroup) => subgroup.key === key)) return key;
    }
    const groupedSection = sections.find((section) => section.accounts.some(isAccountItemActive) && section.subgroups?.length);
    if (!groupedSection?.subgroups?.length) return "";
    return groupedSection.subgroups.find((subgroup) => subgroup.accounts.some(isAccountItemActive))?.key ?? groupedSection.subgroups[0]?.key ?? "";
  })();

  useEffect(() => {
    if (initializedSectionsRef.current || sections.length === 0) return;
    initializedSectionsRef.current = true;
    const openKey = activeSectionKind || sections[0]?.kind;
    if (!openKey) return;
    setCollapsedSections(new Set(sections.map((section) => section.kind).filter((key) => key !== openKey)));
  }, [sections, activeSectionKind]);

  useEffect(() => {
    if (sidebarGroupBy !== "kind") {
      if (collapsedAssetSubgroupKeys.size > 0) setCollapsedAssetSubgroupKeys(new Set());
      initializedAssetSubgroupsRef.current = false;
      return;
    }
    const groupedSections = sections.filter((section) => section.subgroups?.length);
    if (groupedSections.length === 0) {
      if (collapsedAssetSubgroupKeys.size > 0) setCollapsedAssetSubgroupKeys(new Set());
      initializedAssetSubgroupsRef.current = false;
      return;
    }
    if (!initializedAssetSubgroupsRef.current) {
      initializedAssetSubgroupsRef.current = true;
      const openKeys = new Set(
        groupedSections.flatMap((section) => {
          const openKey = section.kind === activeSectionKind
            ? activeSubgroupKey
            : section.subgroups?.[0]?.key ?? "";
          return openKey ? [openKey] : [];
        }),
      );
      setCollapsedAssetSubgroupKeys(new Set(groupedSections.flatMap((section) => section.subgroups?.map((subgroup) => subgroup.key) ?? []).filter((key) => !openKeys.has(key))));
      return;
    }
    const subgroupKeys = new Set(groupedSections.flatMap((section) => section.subgroups?.map((subgroup) => subgroup.key) ?? []));
    let changed = false;
    const nextCollapsed = new Set<string>();
    for (const key of collapsedAssetSubgroupKeys) {
      if (subgroupKeys.has(key)) nextCollapsed.add(key);
      else changed = true;
    }
    if (changed) setCollapsedAssetSubgroupKeys(nextCollapsed);
  }, [sections, activeSubgroupKey, activeSectionKind, collapsedAssetSubgroupKeys, sidebarGroupBy]);

  function toggleAssetSubgroup(key: string) {
    setCollapsedAssetSubgroupKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function focusAssetSubgroup(key: string, allKeys: string[]) {
    setCollapsedAssetSubgroupKeys((prev) => {
      if (!prev.has(key)) {
        const next = new Set(prev);
        next.add(key);
        return next;
      }
      return new Set(allKeys.filter((groupKey) => groupKey !== key));
    });
  }

  function subAccountParentKey(item: AccountItem) {
    return item.id || `name:${item.name}`;
  }

  function toggleSubAccounts(item: AccountItem) {
    const key = subAccountParentKey(item);
    setCollapsedSubAccountParentIds((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  // 从别处（账户页、搜索、最近使用）跳到某个子账户时，父账户行不能还是收起状态，
  // 否则选中的账户在侧边栏里根本看不到。
  useEffect(() => {
    if (!selectedAccountId) return;
    setCollapsedSubAccountParentIds((prev) => {
      if (prev.size === 0) return prev;
      let next: Set<string> | null = null;
      for (const item of items) {
        const key = subAccountParentKey(item);
        if (!prev.has(key)) continue;
        if (!(item.subAccounts ?? []).some((child) => child.id === selectedAccountId)) continue;
        next = next ?? new Set(prev);
        next.delete(key);
      }
      return next ?? prev;
    });
  }, [items, selectedAccountId]);

  const userMenu = userMenuOpen && userMenuPosition ? (
    <div
      ref={userMenuRef}
      className="fixed z-[1200] w-40 overflow-hidden rounded-lg border border-slate-200 bg-white text-sm shadow-lg shadow-slate-900/12"
      style={{ top: userMenuPosition.top, left: userMenuPosition.left }}
      role="menu"
      aria-label={t("sidebarClient.userMenu")}
    >
      <div className="border-b border-slate-100 px-3 py-2">
        <div className="text-[10px] font-medium text-slate-400">{t("sidebarClient.currentUser")}</div>
        <div
          className="mt-0.5 truncate text-xs font-semibold text-slate-800"
          {...hintProps("sidebar:current-user", user?.name || t("sidebarClient.user"), { wrap: true })}
        >
          {user?.name || t("sidebarClient.user")}
        </div>
      </div>
      <button
        type="button"
        onClick={() => void handleLogout()}
        disabled={loggingOut}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs font-medium text-red-600 transition-colors hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-60"
        role="menuitem"
      >
        <LogOut size={14} />
        <span>{loggingOut ? t("sidebarClient.loggingOut") : t("sidebarClient.logout")}</span>
      </button>
    </div>
  ) : null;

  if (sidebarCollapsed) {
    return (
      <>
        <aside className="flex h-screen w-16 shrink-0 flex-col items-center overflow-hidden border-r border-slate-200/80 bg-white/84 px-2 py-3 backdrop-blur-xl transition-[width] duration-200">
          <div className="flex shrink-0 flex-col items-center gap-1">
            <button
              ref={ledgerSwitcherAnchorRef}
              type="button"
              onClick={() => setSwitcherOpen((open) => !open)}
              className="mb-1 flex h-12 w-12 items-center justify-center rounded-2xl transition-colors hover:bg-slate-100"
              {...hintProps("sidebar:collapsed-ledger", t("ledgerSwitch.switchLedger"))}
            >
              <MmhLogo size={32} />
            </button>
            <button
              ref={userMenuAnchorRef}
              type="button"
              onClick={toggleUserMenu}
              className={collapsedNavCls(userMenuOpen)}
              {...hintProps(
                "sidebar:collapsed-user",
                user?.name ? t("sidebarClient.userMenuWithName", { name: user.name }) : t("sidebarClient.userMenu"),
              )}
              aria-haspopup="menu"
              aria-expanded={userMenuOpen}
            >
              <UserRound size={18} />
            </button>
            <NotificationBell collapsed />
            <LanguageSwitcher />
            <button
              onClick={toggleSidebarCollapsed}
              className="flex h-10 w-10 items-center justify-center rounded-xl text-slate-500 transition-colors hover:bg-white hover:text-slate-900"
              {...hintProps("sidebar:collapsed-expand", t("common.expand"))}
            >
              <PanelLeftOpen size={18} />
            </button>
            <LedgerSwitcher
              current={household}
              anchorRef={ledgerSwitcherAnchorRef}
              open={switcherOpen}
              onOpenChange={setSwitcherOpen}
            />
          </div>

          <nav className="mt-5 flex min-h-0 flex-1 flex-col items-center gap-1">
          <Link href="/overview" className={collapsedNavCls(pathname.startsWith("/overview"))} {...hintProps("sidebar:collapsed-overview", t("nav.overview"))}>
            <LayoutDashboard size={18} />
          </Link>
          {showAllCashEntries ? (
            <Link href="/?view=allcash" onClick={(event) => handleAllCashClick(event, "/?view=allcash")} className={collapsedNavCls(pathname === "/" && selectedView === "allcash")} {...hintProps("sidebar:collapsed-allcash", t("nav.allCashEntries"))}>
              <List size={18} />
            </Link>
          ) : null}
          <Link href="/regular-invest" className={collapsedNavCls(pathname.startsWith("/regular-invest"))} {...hintProps("sidebar:collapsed-scheduled", t("nav.scheduledTasks"))}>
            <CalendarClock size={18} />
          </Link>
          <Link href="/reports" className={collapsedNavCls(pathname.startsWith("/reports"))} {...hintProps("sidebar:collapsed-reports", t("nav.reports"))}>
            <Table2 size={18} />
          </Link>
          {reimbursementEntryVisible ? (
            <Link href="/reimbursements" className={collapsedNavCls(pathname.startsWith("/reimbursements"))} {...hintProps("sidebar:collapsed-reimbursements", t("sidebar.section.reimbursements"))}>
              <ReceiptText size={18} />
            </Link>
          ) : null}
          {!hideFirstUseGuide ? (
            <Link href="/guide" className={collapsedNavCls(pathname.startsWith("/guide"))} {...hintProps("sidebar:collapsed-guide", t("nav.firstUseGuide"))}>
              <Compass size={18} />
            </Link>
          ) : null}
          <Link href="/accounts" className={collapsedNavCls(pathname.startsWith("/accounts") || (pathname === "/" && selectedView !== "allcash" && !isRootInvestmentView))} {...hintProps("sidebar:collapsed-accounts", t("nav.accounts"))}>
            <Landmark size={18} />
          </Link>
          <Link
            href="/accounts?tab=credit"
            className={collapsedNavCls(pathname.startsWith("/accounts") && searchParams.get("tab") === "credit")}
            {...hintProps("sidebar:collapsed-credit", t("nav.creditCards"))}
          >
            <CreditCard size={18} />
          </Link>
          <Link href="/investments" className={collapsedNavCls(isRootInvestmentView || pathname.startsWith("/investments") || pathname.startsWith("/invest") || pathname.startsWith("/funds"))} {...hintProps("sidebar:collapsed-investments", t("nav.investments"))}>
            <BarChart3 size={18} />
          </Link>
          <Link href="/liabilities" className={collapsedNavCls(pathname.startsWith("/liabilities"))} {...hintProps("sidebar:collapsed-liabilities", t("nav.liabilities"))}>
            <Landmark size={18} />
          </Link>
        </nav>

          <UndoLastOperationButton compact />

          <NewLedgerSetupCheck />
          <DailyTaskCheck />
          <ClipboardBillListener />
        </aside>
        {userMenu}
      </>
    );
  }

  return (
    <>
    <aside className="flex h-screen w-72 shrink-0 flex-col overflow-hidden border-r border-slate-200/80 bg-white/84 backdrop-blur-xl transition-[width] duration-200">
      {/* Fixed Header */}
      <div className="shrink-0 px-4 pb-2 pt-4">
        <div className="flex items-center gap-1">
          <button
            ref={ledgerSwitcherAnchorRef}
            type="button"
            onClick={() => setSwitcherOpen((open) => !open)}
            className="flex h-9 w-9 items-center justify-center rounded-2xl transition-colors hover:bg-slate-100"
            {...hintProps("sidebar:ledger-switcher", t("ledgerSwitch.switchLedger"))}
          >
            <MmhLogo size={26} />
          </button>
          <button
            ref={userMenuAnchorRef}
            type="button"
            onClick={toggleUserMenu}
            className={`flex h-7 min-w-0 max-w-[92px] items-center gap-1 rounded-md px-1.5 text-xs font-medium transition-colors ${userMenuOpen ? "bg-slate-100 text-slate-800" : "text-slate-500 hover:bg-slate-100 hover:text-slate-800"}`}
            {...hintProps(
              "sidebar:user-menu",
              user?.name ? t("sidebarClient.userMenuWithName", { name: user.name }) : t("sidebarClient.userMenu"),
            )}
            aria-haspopup="menu"
            aria-expanded={userMenuOpen}
          >
            <UserRound size={15} className="shrink-0" />
            <span className="truncate">{user?.name || t("sidebarClient.user")}</span>
            <ChevronDown size={12} className={`shrink-0 transition-transform ${userMenuOpen ? "rotate-180" : ""}`} />
          </button>
          <div className="flex shrink-0 items-center gap-0.5">
            <UndoLastOperationButton
              compact
              iconSize={15}
              className="flex h-7 w-6 items-center justify-center rounded-md text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-800 disabled:cursor-not-allowed disabled:text-slate-300"
            />
            <Link
              href="/settings/feedback"
              className="flex h-7 w-6 items-center justify-center rounded-md text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-800"
              {...hintProps("sidebar:feedback", t("settings.feedback.buttonTitle"))}
              aria-label={t("settings.feedback.buttonTitle")}
            >
              <MessageSquare size={15} />
            </Link>
            <NotificationBell collapsed={false} />
          </div>
          <div className="ml-auto flex items-center justify-end gap-1">
            <LanguageSwitcher />
            <button
              onClick={toggleSidebarCollapsed}
              className="flex h-7 w-7 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700"
              {...hintProps("sidebar:collapse", t("common.collapse"))}
            >
              <PanelLeftClose size={18} />
            </button>
          </div>
        </div>
        <LedgerSwitcher
          current={household}
          anchorRef={ledgerSwitcherAnchorRef}
          open={switcherOpen}
          onOpenChange={setSwitcherOpen}
        />
      </div>

      {/* Main Body (Accounts scroll, bottom nav pinned) */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-4 pb-4">
        <div className="shrink-0">
          <nav className="space-y-1">
            <Link href="/overview" className={navItemCls("/overview")}>
              <LayoutDashboard size={18} />
              <span className="font-medium">{t("nav.overview")}</span>
            </Link>
            {showAllCashEntries ? (
              <Link href="/?view=allcash" onClick={(event) => handleAllCashClick(event, "/?view=allcash")} className={navItemCls("/?view=allcash", pathname === "/" && selectedView === "allcash")}>
                <List size={18} />
                <span className="font-medium">{t("nav.allCashEntries")}</span>
              </Link>
            ) : null}
            <Link href="/regular-invest" className={navItemCls("/regular-invest")}>
              <CalendarClock size={18} />
              <span className="font-medium">{t("nav.scheduledTasks")}</span>
            </Link>
            <Link href="/reports" className={navItemCls("/reports")}>
              <Table2 size={18} />
              <span className="font-medium">{t("nav.reports")}</span>
            </Link>
            {reimbursementEntryVisible ? (
              <Link href="/reimbursements" className={navItemCls("/reimbursements")}>
                <ReceiptText size={18} />
                <span className="font-medium">{t("sidebar.section.reimbursements")}</span>
              </Link>
            ) : null}
            {!hideFirstUseGuide ? (
              <Link href="/guide" className={navItemCls("/guide")}>
                <Compass size={18} />
                <span className="font-medium">{t("nav.firstUseGuide")}</span>
              </Link>
            ) : null}
          </nav>
        </div>

        <div className="mt-5 mb-3 flex shrink-0 items-center justify-between px-2">
          {/* 筛选框右侧自带「关闭筛选」×，用 data-no-clear 让全局清空机制别再叠一个图标上去。 */}
          {accountFilterOpen ? (
            <div className="flex h-6 min-w-0 flex-1 items-center gap-0.5 rounded-md border border-blue-200 bg-white pl-2 pr-1 focus-within:border-blue-400" data-no-clear="">
              <input
                type="text"
                value={accountFilterText}
                onChange={(event) => setAccountFilterText(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") closeAccountFilter();
                }}
                placeholder={t("sidebar.accountFilterPlaceholder")}
                autoFocus
                className="h-full min-w-0 flex-1 border-0 bg-transparent text-xs text-slate-700 outline-none placeholder:text-slate-300"
              />
              <button
                type="button"
                onClick={closeAccountFilter}
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600"
                {...hintProps("sidebar:account-filter-close", t("sidebar.accountFilterClose"))}
                aria-label={t("sidebar.accountFilterClose")}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ) : (
            <>
              <div className="min-w-0">
                <button
                  type="button"
                  onClick={cycleOwnerFilter}
                  className="truncate text-[11px] font-medium tracking-[0.08em] text-slate-400 transition-colors hover:text-slate-600"
                  {...hintProps("sidebar:owner-filter", `${t("sidebar.ownerFilterTitle")}：${selectedOwnerFilter || t("common.all")}`)}
                >
                  {`${t("common.account")}·${selectedOwnerFilter || t("common.all")}`}
                </button>
              </div>
              {/* 隐形双击区：双击标题右侧空白打开账户筛选输入框。手势本身看不见，只能靠提示讲。 */}
              <div
                className="h-6 min-w-0 flex-1 cursor-text"
                onDoubleClick={openAccountFilter}
                {...hintProps("sidebar:account-filter", t("sidebar.accountFilterHint"), { icon: "filter" })}
                aria-hidden="true"
              />
            </>
          )}
          <div className="flex items-center gap-1">
            <button type="button"
              onClick={cycleSidebarGroupBy}
              className={`rounded-md p-1 transition-colors ${sidebarGroupBy !== "kind" ? "bg-slate-100 text-slate-600" : "text-slate-300 hover:bg-slate-50 hover:text-slate-500"}`}
              {...hintProps("sidebar:group-by", `${t("sidebar.groupByHint")}：${sidebarGroupBy === "kind" ? t("sidebar.groupByKind") : sidebarGroupBy === "institution" ? t("sidebar.groupByInstitution") : t("sidebar.groupByAccountGroup")}`)}
            >
              <Repeat size={14} />
            </button>
            <button onClick={toggleHideZero} className={`rounded-md p-1.5 text-xs transition-colors ${hideZero ? "bg-slate-100 text-slate-600" : "text-slate-300 hover:bg-slate-50 hover:text-slate-500"}`} {...hintProps("sidebar:hide-zero", t("sidebar.hideZero"))}>
              <EyeOff size={14} />
            </button>
          </div>
        </div>

        <div ref={accountsScrollRef} className="flex-1 min-h-0 overflow-x-hidden overflow-y-scroll custom-scrollbar [scrollbar-gutter:stable]">
          <nav className="space-y-1">
            <div className="space-y-2">
              {sections.map((sec) => {
                const collapsed = !accountFilterQuery && collapsedSections.has(sec.kind);
                const SectionIcon = SECTION_ICON[sec.label] ?? Landmark;
                const sidebarGroups: SidebarSubgroup[] = sec.subgroups?.length
                  ? sec.subgroups
                  : [{ key: `${sec.kind}_default`, label: "", accounts: sec.accounts, total: sec.total }];
                return (
                  <div key={sec.kind} data-sidebar-section={sec.kind}>
                    {/* 不用 sticky：吸顶的分区标题会盖住滚动到它下方的账户行，
                        点击这些行会落到标题上（表现为「点账户没反应」或分区被收起）。 */}
                    <div
                      className="flex w-full items-center rounded-lg bg-white px-3 py-2 transition-all duration-200 group"
                    >
                      <button
                        type="button"
                        onClick={() => openOnlySection(sec.kind)}
                        className="flex min-w-0 flex-1 items-center gap-2 text-left text-sm font-semibold text-slate-800"
                        {...hintProps(`sidebar:section:${sec.kind}`, t("sidebar.sectionOnlyHint"), { icon: "filter" })}
                      >
                        <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-slate-100 text-slate-500">
                          <SectionIcon size={14} />
                        </span>
                        <span className="min-w-0 flex-1 truncate">{sectionLabel(sec.label)}</span>
                        <span className={`text-xs font-semibold tabular-nums ${sectionBalanceCls(sec.kind, sec.total)}`}>
                          {formatCurrencyMoney(displaySectionTotal(sec.kind, sec.total), baseCurrency)}
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => toggleSection(sec.kind)}
                        className="ml-2 inline-flex h-6 w-6 items-center justify-center rounded-md text-slate-300 transition-all duration-200 hover:bg-white hover:text-slate-500"
                        {...hintProps(`sidebar:section-toggle:${sec.kind}`, collapsed ? t("common.expand") : t("common.collapse"))}
                      >
                        <ChevronDown
                          size={18}
                          className={collapsed ? "-rotate-90" : ""}
                        />
                      </button>
                    </div>
                    {!collapsed && (
                      <div className="mt-1 space-y-1">
                        {sidebarGroups.map((group) => {
                          const hasSubgroups = !!sec.subgroups?.length;
                          const isLoanTypeNode = sec.kind === LOAN_SECTION && !!group.href;
                          const subgroupCollapsed = !accountFilterQuery && !isLoanTypeNode && hasSubgroups && collapsedAssetSubgroupKeys.has(group.key);
                          const loanTypeActive = isLoanTypeNode && pathname === "/" && selectedView === "liability" && group.key === (selectedLiabilityLoanType ? loanSubgroupKey(selectedLiabilityLoanType) : "");
                          const subgroupLabel = sec.kind === "资产" ? assetSubgroupLabel(group.label) : group.label;
                          return (
                            <div key={group.key} className="space-y-1">
                              {isLoanTypeNode && group.href ? (
                                <Link
                                  href={group.href}
                                  prefetch={false}
                                  scroll={false}
                                  {...hintProps(`sidebar:loan-type:${group.key}`, group.label)}
                                  onMouseEnter={() => prefetchRoute(group.href ?? "")}
                                  onFocus={() => prefetchRoute(group.href ?? "")}
                                  onTouchStart={() => prefetchRoute(group.href ?? "")}
                                  className={`ml-3 flex items-center justify-between rounded-lg border-l px-3 py-1.5 pl-2.5 text-xs transition-all duration-200 ${
                                    loanTypeActive
                                      ? "border-blue-100 bg-blue-50/80 text-slate-900 shadow-sm"
                                      : "border-slate-100 text-slate-600 hover:border-slate-200 hover:bg-white hover:text-slate-900"
                                  }`}
                                >
                                  <span className="min-w-0 flex-1 truncate font-medium">{group.label}</span>
                                  <span className={`shrink-0 pl-2 text-[11px] font-medium tabular-nums ${sectionBalanceCls(sec.kind, group.total)}`}>
                                    {formatCurrencyMoney(displaySectionTotal(sec.kind, group.total), baseCurrency)}
                                  </span>
                                </Link>
                              ) : group.label ? (
                                <button
                                  type="button"
                                  onClick={() => focusAssetSubgroup(group.key, sec.subgroups?.map((subgroup) => subgroup.key) ?? [group.key])}
                                  className="flex w-full items-center gap-1.5 rounded-md px-3 py-0.5 text-left hover:bg-slate-50/80"
                                  {...hintProps(`sidebar:group:${group.key}`, t("sidebar.subgroupOnlyHint"), { icon: "filter" })}
                                >
                                  <div className="text-[10px] font-medium text-slate-400">{subgroupLabel}</div>
                                  <div className="h-px flex-1 bg-slate-100" />
                                  <div className={`text-[10px] font-medium tabular-nums ${sectionBalanceCls(sec.kind, group.total)}`}>
                                    {formatCurrencyMoney(displaySectionTotal(sec.kind, group.total), baseCurrency)}
                                  </div>
                                  {hasSubgroups ? (
                                    <ChevronDown
                                      size={14}
                                      onClick={(event) => {
                                        event.stopPropagation();
                                        toggleAssetSubgroup(group.key);
                                      }}
                                      className={`shrink-0 text-slate-300 transition-transform ${subgroupCollapsed ? "-rotate-90" : ""}`}
                                    />
                                  ) : null}
                                </button>
                              ) : null}
                              {!isLoanTypeNode && (!hasSubgroups || !group.label || !subgroupCollapsed) && group.accounts.map((it, index) => {
                                const active = isAccountItemActive(it);
                                const href = sidebarItemHref(it);
                                const itemTitle = sidebarItemHoverTitle(it);
                                const subAccounts = it.subAccounts ?? [];
                                const subAccountsCollapsed =
                                  subAccounts.length > 0 &&
                                  !accountFilterQuery &&
                                  collapsedSubAccountParentIds.has(subAccountParentKey(it));
                                // 只有一个子账户时，父子两层没有意义（侧边栏按本位币折算，
                                // 父行和唯一子行显示的是同一个数字），直接把子账户当普通账户平铺：
                                // 不缩进、不显示折叠箭头，也不额外占一行。
                                const soloChild = subAccounts.length === 1 ? subAccounts[0] : null;
                                const soloHref = soloChild ? sidebarItemHref(soloChild) : "";
                                const soloTitle = soloChild ? sidebarItemHoverTitle(soloChild) : "";
                                const soloActive = soloChild ? active || isAccountItemActive(soloChild) : false;
                                // 本位币子户用父账户名（去掉「 · CNY」这类纯噪音）；外币子户保留币种。
                                const soloLabel = soloChild
                                  ? (String(soloChild.currency ?? "").toUpperCase() !== String(it.baseCurrency ?? "").toUpperCase()
                                      ? sidebarSubAccountLabel(soloChild)
                                      : sidebarItemRowLabel(it))
                                  : "";
                                const rowIndentCls = group.label ? "ml-3 pl-2.5 border-l border-slate-100 rounded-l-none" : "";
                                const rowBorderCls = index > 0 ? "border-t border-slate-100/90" : "";
                                return (
                                  <div key={`${group.key}:${it.id}:${it.name}`} className="space-y-1">
                                    {soloChild ? (
                                      <Link
                                        href={soloHref}
                                        prefetch={false}
                                        scroll={false}
                                        title={soloTitle}
                                        onMouseEnter={() => prefetchRoute(soloHref)}
                                        onFocus={() => prefetchRoute(soloHref)}
                                        onTouchStart={() => prefetchRoute(soloHref)}
                                        onClick={(event) => handleSidebarAccountClick(event, soloHref, soloChild)}
                                        className={`${accountLinkCls(soloActive)} ${rowIndentCls} ${rowBorderCls}`}
                                      >
                                        <span className="min-w-0 flex-1 pr-2">
                                          <span className="text-fade-right block min-w-0" title={soloTitle}>{soloLabel}</span>
                                        </span>
                                        <span className={`shrink-0 pl-2 text-[11px] font-medium tabular-nums ${itemBalanceCls(soloChild)}`}>{formatSidebarBalance(soloChild)}</span>
                                        <SidebarLinkPending />
                                      </Link>
                                    ) : subAccounts.length > 0 ? (
                                      <button
                                        type="button"
                                        onClick={() => toggleSubAccounts(it)}
                                        {...hintProps(
                                          `sidebar:account-toggle:${group.key}:${it.id ?? it.name}`,
                                          `${t(subAccountsCollapsed ? "common.expand" : "common.collapse")}：${itemTitle}`,
                                        )}
                                        aria-expanded={!subAccountsCollapsed}
                                        className={`${accountLinkCls(active)} ${rowIndentCls} ${rowBorderCls} w-full text-left`}
                                      >
                                        <span className="min-w-0 flex-1 pr-2">
                                          <span className="text-fade-right block min-w-0" title={itemTitle}>{sidebarItemRowLabel(it)}</span>
                                        </span>
                                        <span className={`shrink-0 pl-2 text-[11px] font-medium tabular-nums ${itemBalanceCls(it)}`}>{formatSidebarBalance(it)}</span>
                                        <ChevronDown size={14} className={`ml-1 shrink-0 text-slate-300 transition-transform ${subAccountsCollapsed ? "-rotate-90" : ""}`} />
                                      </button>
                                    ) : (
                                      <Link
                                        href={href}
                                        prefetch={false}
                                        scroll={false}
                                        title={itemTitle}
                                        onMouseEnter={() => prefetchRoute(href)}
                                        onFocus={() => prefetchRoute(href)}
                                        onTouchStart={() => prefetchRoute(href)}
                                        onClick={(event) => handleSidebarAccountClick(event, href, it)}
                                        className={`${accountLinkCls(active)} ${rowIndentCls} ${rowBorderCls}`}
                                      >
                                        <span className="min-w-0 flex-1 pr-2">
                                          <span className="text-fade-right block min-w-0" title={itemTitle}>{sidebarItemRowLabel(it)}</span>
                                        </span>
                                        <span className={`shrink-0 pl-2 text-[11px] font-medium tabular-nums ${itemBalanceCls(it)}`}>{formatSidebarBalance(it)}</span>
                                        <SidebarLinkPending />
                                      </Link>
                                    )}
                                    {!soloChild && subAccounts.length > 0 && !subAccountsCollapsed
                                      ? subAccounts.map((child) => {
                                          const childHref = sidebarItemHref(child);
                                          const childTitle = sidebarItemHoverTitle(child);
                                          return (
                                            <Link
                                              key={`${group.key}:${child.id}:${child.name}`}
                                              href={childHref}
                                              prefetch={false}
                                              scroll={false}
                                              title={childTitle}
                                              onMouseEnter={() => prefetchRoute(childHref)}
                                              onFocus={() => prefetchRoute(childHref)}
                                              onTouchStart={() => prefetchRoute(childHref)}
                                              onClick={(event) => handleSidebarAccountClick(event, childHref, child)}
                                              className={`${accountLinkCls(isAccountItemActive(child))} ml-6 rounded-l-none border-l border-slate-200 pl-2.5 text-[11px]`}
                                            >
                                              <span className="min-w-0 flex-1 pr-2">
                                                <span className="text-fade-right block min-w-0" title={childTitle}>{sidebarSubAccountLabel(child)}</span>
                                              </span>
                                              <span className={`shrink-0 pl-2 text-[10px] font-medium tabular-nums ${itemBalanceCls(child)}`}>{formatSidebarBalance(child)}</span>
                                            </Link>
                                          );
                                        })
                                      : null}
                                  </div>
                                );
                              })}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
              {accountFilterQuery && sections.length === 0 ? (
                <div className="px-3 py-6 text-center text-xs text-slate-400">{t("sidebar.accountFilterNoMatch")}</div>
              ) : null}
            </div>
          </nav>
        </div>

        <div className="mt-4 shrink-0 space-y-1 border-t border-slate-200 pt-4">
          <Link
            href="/settings"
            prefetch={false}
            onMouseEnter={() => prefetchRoute("/settings")}
            onFocus={() => prefetchRoute("/settings")}
            onClick={() => {
              if (!pathname.startsWith("/settings")) setPendingSettings(true);
            }}
            className={navItemCls("/settings", pendingSettings)}
          >
            <Users size={18} />
            <span className="font-medium">{t("nav.settings")}</span>
            {pendingSettings ? (
              <span className="ml-auto h-1.5 w-1.5 rounded-full bg-blue-500 animate-pulse" />
            ) : null}
          </Link>
        </div>
      </div>

      <NewLedgerSetupCheck />
      <DailyTaskCheck />
      <ClipboardBillListener />
    </aside>
    {userMenu}
    </>
  );
}
