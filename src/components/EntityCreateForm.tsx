"use client";
import { ModalLayer } from "@/components/ModalLayer";

import { createPortal } from "react-dom";
import { useEffect, useMemo, useRef, useState, useCallback, type FormEvent, type ReactNode } from "react";
import { Plus, X } from "lucide-react";
import { COUNTERPARTY_TYPE_OPTIONS, FINANCIAL_INSTITUTION_TYPE_VALUES, institutionTypeLabel, institutionTypeOptions, kindOrder } from "@/lib/account-kinds";
import { PRODUCT_TYPES, supportsCostBasisMethod } from "@/lib/investment-config";
import { supportsTradingCalendarForAccount, TRADING_CALENDARS } from "@/lib/fund/trading-calendar";
import { DateStepper } from "@/components/DateStepper";
import { CalcInput } from "@/components/CalcInput";
import { ClearableNoteField } from "@/components/ClearableNoteField";
import { notifySmartSelectOptionCreated, SmartSelect, type SmartSelectOption } from "@/components/SmartSelect";
import { CurrencySmartSelect } from "@/components/CurrencySmartSelect";
import { fetchSettingsAccountData, notifySettingsDataChanged, type SettingsDataScope } from "@/lib/client/settingsCache";
import { accountNumberTail } from "@/lib/account-display";
import { dispatchFinanceDataChanged } from "@/lib/client/refresh";
import { CURRENCY_OPTIONS, normalizeCurrency } from "@/lib/currency";
import { institutionFullName } from "@/lib/institution-display";
import {
  accountInstitutionTypeIsAllowed,
  accountRequiresInstitution,
  allowedInstitutionTypesForAccount,
  isConsumerLoanInstitutionType,
  isStockAccountInstitutionType,
  isStockInvestmentAccount,
} from "@/lib/account-institution-rules";
import { useI18n } from "@/lib/i18n";
import { FIXED_ASSET_TYPES, isFixedAssetAccountLike } from "@/lib/fixed-asset";
import { LOAN_TYPES } from "@/lib/loan-type";
import { defaultsToMultiCurrency, isDepositAccount, supportsMultiCurrencyHierarchy } from "@/lib/account-kind-utils";
import { todayDateLocalYmd } from "@/lib/date-utils";
import { formatAmountDraft } from "@/lib/format";

/* ---- Types ---- */

type NestedEntityType = "institution" | "counterparty" | "account" | "group" | "category";

type EntityCreatedExtra = {
  parentId?: string;
  kind?: string;
  type?: string;
  groupId?: string;
  groupName?: string;
  institutionId?: string;
  institutionName?: string;
  institutionShortName?: string;
  counterpartyId?: string;
  counterpartyName?: string;
  liabilityDirection?: "payable" | "receivable" | null;
  loanType?: string | null;
  isConsumerLoan?: boolean | null;
  currency?: string;
  brokerageCashAccount?: {
    id: string;
    name: string;
    kind?: string | null;
    currency?: string | null;
    investProductType?: string | null;
    groupId?: string | null;
    institutionId?: string | null;
    AccountGroup?: { id?: string; name?: string | null } | null;
    Institution?: { id?: string; name?: string | null; shortName?: string | null; type?: string | null } | null;
  } | null;
};

/** 币种下拉里的「多币种」伪选项：选中表示开启 allowForeignCurrency，提交时换回真实币种。 */
const MULTI_CURRENCY_VALUE = "__multi_currency__";

type FieldDef = {
  key: string;
  labelKey: string;
  type: "text" | "select" | "date";
  placeholderKey?: string;
  /** Render text fields as a taller multiline textarea. */
  multiline?: boolean;
  /** Preferred textarea row count for multiline fields. */
  rows?: number;
  /** Static options (for selects whose values are fixed) */
  options?: ReadonlyArray<{ value: string; labelKey: string }>;
  /** Dynamic option key - maps to fieldData prop for runtime-populated selects */
  optionsFromData?: string;
  /** Condition to show/hide this field based on current form state */
  condition?: (form: Record<string, string>) => boolean;
  /** Default value when the form opens */
  defaultValue?: string;
  /** Whether this field supports nested inline creation (shows a "+ New" button) */
  nestedCreate?: NestedEntityType;
};

/* ---- Compact mode props (existing NestedAddModal behavior) ---- */

type CompactModeProps = {
  mode: "compact";
  entityType: NestedEntityType;
  open: boolean;
  onClose: () => void;
  onCreated: (id: string, name: string, extra?: EntityCreatedExtra) => void;
  /** Optional callback fired when a nested entity (e.g. institution/group) is
   *  created inside this form, so the parent can keep shared option data fresh. */
  onNestedCreated?: (id: string, name: string, extra?: { kind?: string; type?: string }) => void;
  defaultType?: string;
  /** Optional UI title override for reused entity concepts */
  title?: string;
  /** Optional name field label override */
  nameLabel?: string;
  /** Optional name field placeholder override */
  namePlaceholder?: string;
  /** Optional default name for compact create flows where the domain has a clear generated label */
  defaultName?: string;
  /** For institution creation: restrict type choices to a specific concept group */
  allowedInstitutionTypes?: string[];
  /** 往来对象：限制可选类型（例如「往来款对象」只能是 person/organization） */
  allowedCounterpartyTypes?: string[];
  /** For account creation: restrict selectable account kinds (e.g. a cash-account
   *  field may only allow bank_debit and ewallet). When exactly one kind is
   *  allowed the type selector is hidden and the kind is locked. */
  allowedAccountKinds?: string[];
  /** Extra fields to merge into the POST body (e.g. { kind: "investment", investProductType: "fund" }) */
  extraFields?: Record<string, string>;
  /** Fields to hide from the form UI (e.g. ["kind"] when extraFields already specifies it) */
  hiddenFields?: string[];
  /** Extra fields that should remain visible for confirmation but not editable. */
  readOnlyFields?: string[];
  /** Existing entity names for client-side duplicate check.
   *  For categories, pass only the names of the **same type** (income/expense each
   *  have their own namespace — see @@unique([householdId, type, name])). */
  existingNames?: string[];
  /** For category type: available parent categories to create subcategories under */
  parentCategories?: Array<{ id: string; name: string; label: string; type: string; depth?: number; parentId?: string; isGroup?: boolean }>;
  /** For category type: pre-selected parent category */
  defaultParentId?: string;
  /** Pre-populated data for dynamic select fields (groups & institutions) in compact account creation */
  nestedFieldData?: Record<string, Array<{ id: string; name: string; type?: string; institutionId?: string | null }>>;
  /** When creating a non-investment account, also collect initial balance anchor data. */
  includeInitialBalanceFields?: boolean;
  /** For account creation: initial currency selected from the current ledger setting. */
  defaultCurrency?: string;
  /** 只读提示条（表单顶部）：说明这套字段被锁定的默认口径，例如提取实物新建账户默认是收藏品。 */
  notice?: string;
};

/* ---- Full mode props (new, for settings pages) ---- */

type FullModeProps = {
  mode: "full";
  entityType: NestedEntityType;
  /** Layout variant for full mode */
  layout?: "card" | "inline" | "modal";
  open?: boolean;
  onClose?: () => void;
  onCreated: (id: string, name: string, extra?: EntityCreatedExtra) => void;
  /** Optional callback fired when a nested entity (e.g. institution/group) is
   *  created inside this form, so the parent can keep shared option data fresh. */
  onNestedCreated?: (id: string, name: string, extra?: { kind?: string; type?: string }) => void;
  /** Dynamic data for select fields that need runtime-populated options */
  fieldData?: Record<string, Array<{ id: string; name: string; type?: string; institutionId?: string | null }>>;
  /** Existing entity names for client-side duplicate check.
   *  For categories, pass only the names of the **same type** (income/expense each
   *  have their own namespace — see @@unique([householdId, type, name])). */
  existingNames?: string[];
  /** For category: available parent categories */
  parentCategories?: Array<{ id: string; name: string; label: string; type: string; depth?: number; parentId?: string; isGroup?: boolean }>;
  /** For category: pre-selected parent */
  defaultParentId?: string;
  /** For account: pre-selected kind */
  defaultType?: string;
  /** Optional UI title override for reused entity concepts */
  title?: string;
  /** Optional name field label override */
  nameLabel?: string;
  /** Optional name field placeholder override */
  namePlaceholder?: string;
  /** Optional default name for create flows where the domain has a clear generated label */
  defaultName?: string;
  /** For institution pages: restrict type choices to a specific concept group */
  allowedInstitutionTypes?: string[];
  /** 往来对象：限制可选类型（例如「往来款对象」只能是 person/organization） */
  allowedCounterpartyTypes?: string[];
  /** For account pages: restrict selectable account kinds (see CompactModeProps) */
  allowedAccountKinds?: string[];
  /** Extra fields to merge into POST body */
  extraFields?: Record<string, string>;
  /** Fields to hide from the form UI */
  hiddenFields?: string[];
  /** Extra fields that should remain visible for confirmation but not editable. */
  readOnlyFields?: string[];
  /** When creating a non-investment account, also collect initial balance anchor data. */
  includeInitialBalanceFields?: boolean;
  /** For account creation: initial currency selected from the current ledger setting. */
  defaultCurrency?: string;
};

type EntityCreateFormProps = CompactModeProps | FullModeProps;

/* ---- Institution type options ---- */

const ALL_INSTITUTION_TYPES = institutionTypeOptions();

const INSTITUTION_TYPES = institutionTypeOptions(FINANCIAL_INSTITUTION_TYPE_VALUES);

/* ---- Category type options ---- */

const CATEGORY_TYPES = [
  { value: "expense", labelKey: "transaction.type.expense" },
  { value: "income", labelKey: "transaction.type.income" },
  { value: "advance", labelKey: "txForm.advance" },
  { value: "transfer", labelKey: "transaction.type.transfer" },
  { value: "investment", labelKey: "account.kind.investment" },
];

/* ---- Cost basis method options ---- */

const COST_BASIS_OPTIONS = [
  { value: "moving_avg", labelKey: "settings.accounts.movingAverage" },
  { value: "fifo", labelKey: "settings.accounts.fifo" },
  { value: "lifo", labelKey: "settings.accounts.lifo" },
];

/* ---- Account kind options (from account-kinds.ts) ---- */

const ACCOUNT_KIND_OPTIONS = kindOrder
  .map((k) => ({ value: k, labelKey: `account.kind.${k}` }));

const LOAN_TYPE_OPTIONS = LOAN_TYPES.map((value) => ({
  value,
  labelKey: `loan.type.${value}`,
}));

/* ---- Investment product type options (from investment-config.ts) ---- */

const INVEST_PRODUCT_OPTIONS = PRODUCT_TYPES
  .filter((pt) => pt !== "deposit")
  .map((pt) => ({
    value: pt,
    labelKey: `investment.product.${pt}`,
  }));

/* ---- Fixed asset type options ---- */

const FIXED_ASSET_TYPE_OPTIONS = FIXED_ASSET_TYPES.map((value) => ({
  value,
  labelKey: `fixedAsset.type.${value}`,
}));

/* ---- Trading calendar options ---- */

const TRADING_CALENDAR_OPTIONS = TRADING_CALENDARS.map((value) => ({
  value,
  labelKey: `tradingCalendar.${value}`,
}));

/* ---- Currency options (labelKey per currency code) ---- */

const CURRENCY_OPTION_KEYS = CURRENCY_OPTIONS.map((option) => ({
  value: option.value,
  labelKey: `entityForm.currency.${option.value.toLowerCase()}`,
}));

/* ---- Credit bill mode options ---- */

// 账单模式不再提供「附属卡」：附属卡由卡别决定，账单无条件并入主卡。
const CREDIT_BILL_MODE_OPTIONS = [
  { value: "separate", labelKey: "entityForm.creditBillMode.separate" },
  { value: "consolidated", labelKey: "entityForm.creditBillMode.consolidated" },
];

/* ---- 卡别（主卡 / 附属卡）：与账单模式并存的独立属性 ---- */

const CARD_ROLE_OPTIONS = [
  { value: "primary", labelKey: "settings.accounts.cardRolePrimary" },
  { value: "supplementary", labelKey: "settings.accounts.cardRoleSupplementary" },
];

/** 附属卡附加字段在「卡别=附属卡」时出现；兼容历史「账单模式=附属卡」的数据。 */
const isSupplementaryCardForm = (f: Record<string, string>) =>
  f.kind === "bank_credit" && (f.cardRole === "supplementary" || f.creditBillMode === "supplementary");

/* ---- Credit repayment day mode options ---- */

const CREDIT_REPAYMENT_DAY_MODE_OPTIONS = [
  { value: "fixed", labelKey: "entityForm.repaymentDayMode.fixed" },
  { value: "offset", labelKey: "entityForm.repaymentDayMode.offset" },
];

/* ---- Credit billing day tx period options ---- */

const CREDIT_BILLING_DAY_TX_PERIOD_OPTIONS = [
  { value: "current", labelKey: "settings.accounts.billingDayTxPeriod.current" },
  { value: "next", labelKey: "settings.accounts.billingDayTxPeriod.next" },
];

function todayStr() {
  return todayDateLocalYmd();
}

/* ---- ENTITY_CONFIG ---- */

const ENTITY_CONFIG = {
  institution: {
    titleKey: "settings.accounts.addInstitution",
    namePlaceholderKey: "settings.institutions.namePlaceholder",
    nameLabelKey: "settings.institutions.nameLabel",
    typeLabelKey: "entityForm.typeLabel",
    typeKey: "type",
    types: INSTITUTION_TYPES,
    apiPath: "/api/v1/institution",
    bodyKey: { name: "name", type: "type" },
    fullFields: [
      { key: "name", labelKey: "settings.institutions.nameLabel", type: "text", placeholderKey: "settings.institutions.namePlaceholder" },
      { key: "shortName", labelKey: "entityForm.shortNameLabel", type: "text", placeholderKey: "entityForm.institutionShortNamePlaceholder" },
      { key: "type", labelKey: "entityForm.typeLabel", type: "select", options: INSTITUTION_TYPES, defaultValue: "bank" },
    ] as FieldDef[],
  },
  counterparty: {
    titleKey: "txForm.addCounterparty",
    namePlaceholderKey: "entityForm.counterpartyNamePlaceholder",
    nameLabelKey: "entityForm.contactNameLabel",
    typeLabelKey: "entityForm.typeLabel",
    typeKey: "type",
    types: COUNTERPARTY_TYPE_OPTIONS,
    apiPath: "/api/v1/counterparty",
    bodyKey: { name: "name", type: "type" },
    fullFields: [
      { key: "name", labelKey: "entityForm.contactNameLabel", type: "text", placeholderKey: "entityForm.counterpartyNamePlaceholder" },
      { key: "shortName", labelKey: "entityForm.shortNameLabel", type: "text", placeholderKey: "entityForm.optional" },
      { key: "type", labelKey: "entityForm.typeLabel", type: "select", options: COUNTERPARTY_TYPE_OPTIONS, defaultValue: "person" },
    ] as FieldDef[],
  },
  account: {
    titleKey: "settings.accounts.add",
    namePlaceholderKey: "entityForm.accountNamePlaceholder",
    nameLabelKey: "entityForm.accountNameLabel",
    typeLabelKey: "entityForm.accountTypeLabel",
    typeKey: "kind",
    types: ACCOUNT_KIND_OPTIONS,
    apiPath: "/api/v1/accounts",
    bodyKey: { name: "name", kind: "kind" },
    fullFields: [
      { key: "name", labelKey: "entityForm.accountNameLabel", type: "text", placeholderKey: "entityForm.accountNamePlaceholder" },
      { key: "kind", labelKey: "entityForm.accountTypeLabel", type: "select", options: ACCOUNT_KIND_OPTIONS, defaultValue: "bank_debit" },
      // 卡别紧跟账户类型：选了信用卡就先定主卡/附属卡，再谈其它属性。
      { key: "cardRole", labelKey: "settings.accounts.cardRole", type: "select", options: CARD_ROLE_OPTIONS, defaultValue: "primary", condition: (f) => f.kind === "bank_credit" },
      // The loan category is one level below the account kind, so it follows `kind`;
      // the server derives the account's loanType from it.
      { key: "loanType", labelKey: "settings.accounts.loanCategory", type: "select", options: LOAN_TYPE_OPTIONS, defaultValue: "home", condition: (f) => f.kind === "loan" },
      { key: "fixedAssetType", labelKey: "fixedAssetEdit.assetType", type: "select", options: FIXED_ASSET_TYPE_OPTIONS, defaultValue: "property", condition: (f) => isFixedAssetAccountLike(f) },
      { key: "investProductType", labelKey: "settings.accounts.investmentAccountType", type: "select", options: INVEST_PRODUCT_OPTIONS, defaultValue: "fund", condition: (f) => f.kind === "investment" },
      { key: "fundUnitsDecimals", labelKey: "settings.accounts.fundUnitsDecimals", type: "text", defaultValue: "2", placeholderKey: "settings.accounts.defaultUnitsDecimals", condition: (f) => f.kind === "investment" && (f.investProductType ?? "fund") === "fund" },
      { key: "tradingCalendar", labelKey: "settings.accounts.tradingCalendar", type: "select", options: TRADING_CALENDAR_OPTIONS, defaultValue: "cn_fund", condition: (f) => supportsTradingCalendarForAccount(f.kind, f.investProductType ?? "fund") },
      { key: "groupId", labelKey: "settings.accounts.owner", type: "select", optionsFromData: "groupId", nestedCreate: "group" },
      {
        key: "institutionId",
        labelKey: "settings.accounts.institution",
        type: "select",
        optionsFromData: "institutionId",
        nestedCreate: "institution",
        condition: (f) => f.kind !== "settlement" && allowedInstitutionTypesForAccount(f.kind, f.investProductType ?? "fund").length > 0,
      },
      {
        key: "counterpartyId",
        labelKey: "txForm.counterparty",
        type: "select",
        optionsFromData: "counterpartyId",
        nestedCreate: "counterparty",
        condition: (f) => f.kind === "settlement",
      },
      // 往来款「约定」：挂在账户上（SettlementAgreement），建立往来款账户时提交
      { key: "agreementAnnualRate", labelKey: "liabilityTx.agreementAnnualRate", type: "text", placeholderKey: "stockFee.optional", condition: (f) => f.kind === "settlement" },
      { key: "agreementTermValue", labelKey: "liabilityTx.agreementTerm", type: "text", placeholderKey: "stockFee.optional", condition: (f) => f.kind === "settlement" },
      { key: "agreementDueDate", labelKey: "liabilityTx.agreementDueDate", type: "date", condition: (f) => f.kind === "settlement" },
      { key: "currency", labelKey: "detail.column.currency", type: "select", options: CURRENCY_OPTION_KEYS, defaultValue: "CNY" },
      // 账单日 / 还款日 / 额度都是主卡属性：附属卡一律从主卡继承，表单不再询问。
      { key: "billingDay", labelKey: "settings.accounts.billingDayLabel", type: "text", placeholderKey: "entityForm.billingDayPlaceholder", condition: (f) => f.kind === "bank_credit" && !isSupplementaryCardForm(f) },
      { key: "billingDayTxPeriod", labelKey: "settings.accounts.billingDayTxPeriodLabel", type: "select", options: CREDIT_BILLING_DAY_TX_PERIOD_OPTIONS, defaultValue: "current", condition: (f) => f.kind === "bank_credit" && !isSupplementaryCardForm(f) },
      { key: "repaymentDayMode", labelKey: "settings.accounts.repaymentDayModeLabel", type: "select", options: CREDIT_REPAYMENT_DAY_MODE_OPTIONS, defaultValue: "fixed", condition: (f) => f.kind === "bank_credit" && !isSupplementaryCardForm(f) },
      { key: "repaymentDay", labelKey: "settings.accounts.repaymentDayLabel", type: "text", placeholderKey: "entityForm.dayRangePlaceholder", condition: (f) => f.kind === "bank_credit" && !isSupplementaryCardForm(f) && f.repaymentDayMode !== "offset" },
      { key: "repaymentOffsetDays", labelKey: "settings.accounts.repaymentOffsetDaysLabel", type: "text", placeholderKey: "entityForm.repaymentOffsetDaysPlaceholder", condition: (f) => f.kind === "bank_credit" && !isSupplementaryCardForm(f) && f.repaymentDayMode === "offset" },
      { key: "creditLimit", labelKey: "settings.accounts.creditLimitLabel", type: "text", placeholderKey: "entityForm.creditLimitPlaceholder", condition: (f) => f.kind === "bank_credit" && !isSupplementaryCardForm(f) },
      { key: "creditBillMode", labelKey: "entityForm.creditBillModeLabel", type: "select", options: CREDIT_BILL_MODE_OPTIONS, defaultValue: "separate", condition: (f) => f.kind === "bank_credit" && !isSupplementaryCardForm(f) },
      // 附属卡：所有人由用户自由填写；主卡从同机构、非附属卡的信用卡账户中选（fieldData 由账户设置页提供）。
      { key: "cardHolderName", labelKey: "entityForm.cardHolderName", type: "text", placeholderKey: "entityForm.optional", condition: isSupplementaryCardForm },
      { key: "primaryCardId", labelKey: "entityForm.primaryCard", type: "select", optionsFromData: "primaryCardId", condition: isSupplementaryCardForm },
      { key: "numberMasked", labelKey: "settings.accounts.lastFourLabel", type: "text", placeholderKey: "entityForm.lastFourPlaceholder", condition: (f) => f.kind === "bank_credit" || f.kind === "bank_debit" },
      { key: "costBasisMethod", labelKey: "settings.accounts.costBasisMethod", type: "select", options: COST_BASIS_OPTIONS, defaultValue: "moving_avg", condition: (f) => f.kind === "investment" && supportsCostBasisMethod(f.investProductType ?? "fund") },
      { key: "note", labelKey: "detail.column.remark", type: "text", placeholderKey: "entityForm.notePlaceholder", multiline: true, rows: 4 },
    ] as FieldDef[],
  },
  group: {
    titleKey: "settings.accounts.addOwner",
    namePlaceholderKey: "settings.accounts.owner",
    nameLabelKey: "entityForm.groupNameLabel",
    typeLabelKey: null,
    typeKey: null,
    types: [],
    apiPath: "/api/v1/account-group",
    bodyKey: { name: "name" },
    fullFields: [
      { key: "name", labelKey: "entityForm.groupNameLabel", type: "text", placeholderKey: "settings.accounts.owner" },
    ] as FieldDef[],
  },
  category: {
    titleKey: "entityForm.categoryTitle",
    namePlaceholderKey: "entityForm.categoryNamePlaceholder",
    nameLabelKey: "entityForm.categoryNameLabel",
    typeLabelKey: "entityForm.typeLabel",
    typeKey: "type",
    types: CATEGORY_TYPES,
    apiPath: "/api/v1/category",
    bodyKey: { name: "name", type: "type" },
    fullFields: [
      { key: "name", labelKey: "entityForm.categoryNameLabel", type: "text", placeholderKey: "entityForm.categoryNamePlaceholder" },
      { key: "type", labelKey: "entityForm.typeLabel", type: "select", options: CATEGORY_TYPES, defaultValue: "expense",
        condition: (f) => !f.parentId /* hide type when parentId is set (inherits from parent) */ },
      { key: "parentId", labelKey: "entityForm.parentCategoryLabel", type: "select", optionsFromData: "parentId" },
    ] as FieldDef[],
  },
} as const;

/* ---- Helper: build select options for a dynamic field ---- */

type SelectOption = { value: string; label?: string; labelKey?: string };

function optionLabel(t: (key: string) => string, option: SelectOption) {
  return option.label ?? (option.labelKey ? t(option.labelKey) : "");
}

function buildSelectOptions(
  field: FieldDef,
  fieldData: Record<string, Array<{ id: string; name: string }>> | undefined,
  parentCategories: Array<{ id: string; name: string; label: string; type: string; depth?: number; parentId?: string; isGroup?: boolean }> | undefined,
  hideRootOption: boolean | undefined,
  t: (key: string) => string,
): SelectOption[] {
  if (field.options) return [...field.options];
  if (field.key === "parentId" && parentCategories) {
    const rootOpt = hideRootOption ? [] : [{ value: "", label: t("entityForm.noRootCategory") }];
    return [...rootOpt, ...parentCategories.map(pc => {
      // Use indentation for depth > 0 entries
      const indent = pc.depth && pc.depth > 0 ? "    ".repeat(pc.depth) : "";
      return { value: pc.id, label: `${indent}${pc.name}` };
    })];
  }
  if (field.optionsFromData && fieldData) {
    const data = fieldData[field.optionsFromData];
    if (data) {
      const emptyLabel = field.key === "groupId" ? t("settings.accounts.owner") : t("entityForm.none");
      return [{ value: "", label: emptyLabel }, ...data.map(d => ({ value: d.id, label: d.name }))];
    }
  }
  return [];
}

function getSmartSelectCreateLabel(t: (key: string) => string, entityType: NestedEntityType) {
  if (entityType === "institution") return t("settings.accounts.addInstitution");
  if (entityType === "counterparty") return t("txForm.addCounterparty");
  if (entityType === "group") return t("settings.accounts.addOwner");
  if (entityType === "category") return t("entityForm.categoryTitle");
  return t("entityForm.add");
}

function smartSelectPlaceholder(t: (key: string) => string, fieldKey: string) {
  if (fieldKey === "groupId") return t("settings.accounts.selectOwner");
  if (fieldKey === "counterpartyId") return t("liabilityTx.placeholder.selectCounterparty");
  if (fieldKey === "institutionId") return t("settings.accounts.selectInstitution");
  return t("txForm.selectPlaceholder");
}

function settingsScopeForEntity(entityType: NestedEntityType): SettingsDataScope {
  return entityType === "category" ? "categories" : "accounts";
}

function renderEntityCreatePortal(content: ReactNode) {
  if (typeof document === "undefined") return content;
  return createPortal(content, document.body);
}

/* ---- Main Component ---- */

export function EntityCreateForm(props: EntityCreateFormProps) {
  const { t } = useI18n();
  const mode = props.mode;
  const entityType = props.entityType;
  const config = ENTITY_CONFIG[entityType];
  const layout = mode === "full" ? (props.layout ?? "card") : "modal";
  const displayTitle = props.title ?? t(config.titleKey);
  const displayNameLabel = props.nameLabel ?? t(config.nameLabelKey);
  const displayNamePlaceholder = props.namePlaceholder ?? t(config.namePlaceholderKey);
  const defaultName = props.defaultName ?? "";
  const notice = mode === "compact" ? props.notice ?? "" : "";
  const includeInitialBalanceFields = entityType === "account" && Boolean(props.includeInitialBalanceFields);

  // Unpack mode-specific props
  const onCreated = props.onCreated;
  const onNestedCreated = props.onNestedCreated;
  const existingNames = props.existingNames;
  const extraFields = props.extraFields;
  const parentCategories = mode === "compact" ? props.parentCategories : props.parentCategories;
  const defaultParentId = mode === "compact" ? props.defaultParentId : props.defaultParentId ?? "";
  const fieldData = mode === "full" ? props.fieldData : undefined;
  const compactNestedFieldData = mode === "compact" ? props.nestedFieldData : undefined;
  const hiddenFields = mode === "compact" ? props.hiddenFields : props.hiddenFields ?? [];
  const readOnlyFields = mode === "compact" ? props.readOnlyFields ?? [] : props.readOnlyFields ?? [];
  const allowedInstitutionTypes =
    entityType === "institution" ? props.allowedInstitutionTypes : undefined;
  const allowedAccountKinds =
    entityType === "account" ? props.allowedAccountKinds : undefined;
  const allowedCounterpartyTypes =
    entityType === "counterparty" ? props.allowedCounterpartyTypes : undefined;
  /** 类型下拉白名单：机构用 allowedInstitutionTypes、往来对象用 allowedCounterpartyTypes。 */
  const allowedTypeValues = allowedInstitutionTypes?.length ? allowedInstitutionTypes : allowedCounterpartyTypes;

  /** 类型下拉选项（compact 顶部 + full 字段共用）：account 按 allowedAccountKinds，
   *  institution/counterparty 按 allowedTypeValues 白名单过滤——白名单必须生效，
   *  否则贷款弹窗新增机构会看到基金公司这类无关类型（历史教训：白名单只挂在
   *  selectOptionsForField 上，compact 顶部下拉漏了）。 */
  const typeSelectOptions = useMemo(
    () => (
      entityType === "account" && allowedAccountKinds?.length
        ? config.types.filter((option) => allowedAccountKinds.includes(option.value))
        : allowedTypeValues?.length
          ? config.types.filter((option) => allowedTypeValues.includes(option.value))
          : config.types
    ),
    [entityType, allowedAccountKinds, allowedTypeValues, config.types],
  );

  // Compact mode: open/onClose
  const open = mode === "compact" ? props.open : undefined;
  const onClose = mode === "compact" ? props.onClose : undefined;
  const defaultType = props.defaultType;
  const typeKey = config.typeKey;

  /* ---- Form state ---- */
  const [form, setForm] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [dupWarning, setDupWarning] = useState("");

  // Full card mode: expanded state
  const [expanded, setExpanded] = useState(false);

  // Nested creation state (for full mode "+ New" buttons on dynamic select fields)
  const [nestedEntityType, setNestedEntityType] = useState<NestedEntityType | null>(null);
  const [nestedOpen, setNestedOpen] = useState(false);
  const [nestedFieldData, setNestedFieldData] = useState<Record<string, Array<{ id: string; name: string; type?: string; institutionId?: string | null }>>>(fieldData ?? compactNestedFieldData ?? {});
  // Set when a nested entity is created so the compact sync effect does not
  // re-initialize (and wipe) the form that just gained the new entity.
  const nestedCreatedRef = useRef(false);
  const hasAccountDefaultCurrency = entityType === "account" && String(props.defaultCurrency ?? "").trim() !== "";
  const accountDefaultCurrency = hasAccountDefaultCurrency ? normalizeCurrency(props.defaultCurrency) : "";
  const currencyFieldExtraOptions = useMemo(() => {
    if (entityType !== "account") return undefined;
    const accountKind = form.kind || form.type || extraFields?.kind || defaultType || "";
    if (!supportsMultiCurrencyHierarchy(accountKind)) return undefined;
    return [{ id: MULTI_CURRENCY_VALUE, label: t("settings.accounts.hierarchyMultiCurrency") }];
  }, [entityType, form.kind, form.type, extraFields, defaultType, t]);
  const defaultValueForField = useCallback((field: FieldDef) => {
    if (entityType === "account" && field.key === "currency") return accountDefaultCurrency;
    return field.defaultValue ?? "";
  }, [accountDefaultCurrency, entityType]);
  const fallbackSelectValueForField = useCallback((field: FieldDef) => {
    if (entityType === "account" && field.key === "currency" && !accountDefaultCurrency && !(extraFields && field.key in extraFields)) {
      return "";
    }
    return field.options?.[0]?.value ?? "";
  }, [accountDefaultCurrency, entityType, extraFields]);
  const selectOptionsForField = useCallback((field: FieldDef) => {
    const opts = field.key === "type" && allowedTypeValues?.length
      ? (entityType === "institution" ? ALL_INSTITUTION_TYPES : config.types).filter((option) => allowedTypeValues.includes(option.value))
      : buildSelectOptions(field, nestedFieldData, parentCategories, undefined, t);
    if (entityType === "account" && field.key === "currency" && !accountDefaultCurrency && !(extraFields && field.key in extraFields)) {
      return [{ value: "", label: t("entityForm.ledgerDefaultCurrency") }, ...opts];
    }
    // 附属卡主卡候选先按当前机构过滤（原生 select 分支也走同一口径）。
    if (field.key === "primaryCardId") {
      const institutionId = String(form.institutionId ?? "");
      if (!institutionId) return [{ value: "", label: t("entityForm.none") }];
      return [
        { value: "", label: t("entityForm.none") },
        ...(nestedFieldData.primaryCardId ?? [])
          .filter((card) => card.institutionId === institutionId)
          .map((card) => ({ value: card.id, label: card.name })),
      ];
    }
    return opts;
  }, [accountDefaultCurrency, allowedTypeValues, config.types, entityType, extraFields, form.institutionId, nestedFieldData, parentCategories, t]);

  useEffect(() => {
    if (entityType !== "account" || form.kind !== "bank_credit" || !form.institutionId) return;
    let cancelled = false;
    fetch(`/api/v1/accounts/credit-card-defaults?institutionId=${encodeURIComponent(form.institutionId)}&groupId=${encodeURIComponent(form.groupId || "")}`, { cache: "no-store" })
      .then((response) => response.json())
      .then((result) => {
        if (cancelled || !result?.ok || !result.data) return;
        setForm((current) => {
          if (current.kind !== "bank_credit" || current.institutionId !== form.institutionId) return current;
          const offsetDays = result.data.repaymentOffsetDays == null ? "" : String(result.data.repaymentOffsetDays);
          return {
            ...current,
            billingDay: result.data.billingDay == null ? "" : String(result.data.billingDay),
            repaymentDay: result.data.repaymentDay == null ? "" : String(result.data.repaymentDay),
            repaymentOffsetDays: offsetDays,
            repaymentDayMode: offsetDays ? "offset" : "fixed",
            creditLimit: result.data.creditLimit == null ? "" : formatAmountDraft(result.data.creditLimit),
            // 附属卡账单由主卡决定，内部保持 supplementary；主卡才用机构默认账单模式。
            creditBillMode: current.cardRole === "supplementary" || current.creditBillMode === "supplementary"
              ? "supplementary"
              : result.data.creditBillMode === "consolidated" ? "consolidated" : "separate",
            billingDayTxPeriod: (result.data as { billingDayTxPeriod?: string }).billingDayTxPeriod === "next" ? "next" : "current",
          };
        });
      })
      .catch((error) => {
        console.warn("[account-create] failed to load credit-card institution defaults", error);
      });
    return () => {
      cancelled = true;
    };
  }, [entityType, form.institutionId, form.groupId, form.kind]);

  /** Get default type for compact mode */
  const getDefaultTypeCompact = useCallback((): string => {
    const typeKey = config.typeKey;
    if (extraFields && typeKey && extraFields[typeKey]) {
      if (config.types.some(t => t.value === extraFields[typeKey])) {
        if (!allowedAccountKinds?.length || allowedAccountKinds.includes(extraFields[typeKey])) return extraFields[typeKey];
      }
    }
    if (defaultType && config.types.some(t => t.value === defaultType)) {
      if (!allowedAccountKinds?.length || allowedAccountKinds.includes(defaultType)) return defaultType;
    }
    if (entityType === "institution") return allowedInstitutionTypes?.[0] ?? "bank";
    if (entityType === "counterparty") {
      if (allowedTypeValues?.length) return allowedTypeValues.includes(defaultType ?? "") ? defaultType! : allowedTypeValues[0];
      return "person";
    }
    if (entityType === "category") return "expense";
    if (entityType === "account") {
      if (allowedAccountKinds?.length) return allowedAccountKinds[0];
      return "bank_debit";
    }
    return "";
  }, [config.typeKey, config.types, defaultType, entityType, extraFields, allowedAccountKinds, allowedInstitutionTypes, allowedTypeValues]);

  /** Initialize form state */
  const initForm = useCallback(() => {
    const initial: Record<string, string> = {};

    if (mode === "compact") {
      initial.name = defaultName;
      if (typeKey) initial[typeKey] = getDefaultTypeCompact();
      if (defaultParentId) initial.parentId = defaultParentId ?? "";
      if (extraFields) {
        Object.entries(extraFields).forEach(([k, v]) => {
          if (v !== undefined) initial[k] = v;
        });
      }
      for (const field of config.fullFields) {
        if (field.condition && !field.condition(initial)) continue;
        if (initial[field.key] !== undefined) continue;
        if (field.key === "type" && allowedTypeValues?.length) {
          initial[field.key] = allowedTypeValues.includes(field.defaultValue ?? "")
            ? field.defaultValue!
            : allowedTypeValues[0];
          continue;
        }
        if (field.key === "kind" && entityType === "account" && allowedAccountKinds?.length) {
          initial[field.key] = allowedAccountKinds.includes(field.defaultValue ?? "")
            ? field.defaultValue!
            : allowedAccountKinds[0];
          continue;
        }
        const fieldDefaultValue = defaultValueForField(field);
        if (fieldDefaultValue) initial[field.key] = fieldDefaultValue;
        if (field.optionsFromData) initial[field.key] = "";
        if (field.type === "select" && !fieldDefaultValue && !field.optionsFromData) initial[field.key] = fallbackSelectValueForField(field);
        if ((field.type === "text" || field.type === "date") && !fieldDefaultValue) initial[field.key] = "";
      }
    } else {
      // Full mode: set parentId first so type condition can evaluate correctly
      if (defaultName) initial.name = defaultName;
      if (defaultParentId) initial.parentId = defaultParentId;
      // All fields from fullFields
      for (const field of config.fullFields) {
        // Check condition - now parentId is set if defaultParentId was provided
        if (field.condition && !field.condition(initial)) continue;
        // Skip if the key is already set (e.g. parentId from defaultParentId)
        if (initial[field.key] !== undefined) continue;
        // Default value
        const fieldDefaultValue = defaultValueForField(field);
        if (fieldDefaultValue) initial[field.key] = fieldDefaultValue;
        // For dynamic selects, default to empty
        if (field.optionsFromData) initial[field.key] = "";
        // For conditional selects without defaultValue, set to empty
        if (field.type === "select" && !fieldDefaultValue && !field.optionsFromData) initial[field.key] = fallbackSelectValueForField(field);
        // For text fields without defaultValue, set to empty
        if ((field.type === "text" || field.type === "date") && !fieldDefaultValue) initial[field.key] = "";
      }
      // Apply defaultType override
      if (defaultType && typeKey) initial[typeKey] = defaultType;
      if (typeKey && allowedTypeValues?.length && !allowedTypeValues.includes(initial[typeKey] ?? "")) {
        initial[typeKey] = allowedTypeValues[0];
      }
      if (
        entityType === "account" &&
        typeKey &&
        allowedAccountKinds?.length &&
        !allowedAccountKinds.includes(initial[typeKey] ?? "")
      ) {
        initial[typeKey] = allowedAccountKinds[0];
      }
      // Apply extraFields
      if (extraFields) {
        Object.entries(extraFields).forEach(([k, v]) => {
          if (v !== undefined) initial[k] = v;
        });
      }
    }

    if (entityType === "account" && !(extraFields && "currency" in extraFields)) {
      const initialKind = initial[typeKey ?? "kind"] || initial.kind || "";
      if (supportsMultiCurrencyHierarchy(initialKind)) {
        initial.currency = defaultsToMultiCurrency(initialKind)
          ? MULTI_CURRENCY_VALUE
          : (accountDefaultCurrency || normalizeCurrency(initial.currency || "CNY"));
      }
    }

    if (includeInitialBalanceFields && entityType === "account") {
      initial.initialBalanceDate = todayStr();
      initial.initialBalance = "";
    }

    setForm(initial);
    setSaving(false);
    setError("");
    setDupWarning("");
  }, [mode, defaultName, defaultType, extraFields, defaultParentId, typeKey, config.fullFields, getDefaultTypeCompact, entityType, allowedInstitutionTypes, allowedAccountKinds, includeInitialBalanceFields, accountDefaultCurrency, defaultValueForField, fallbackSelectValueForField]);

  /**
   * 表单只在「语义值」变化时重新初始化，绝不因为 props 引用换了个新对象就重置。
   *
   * 调用方普遍内联传 `allowedCounterpartyTypes={["person", "organization"]}`、
   * `allowedInstitutionTypes={[...VALUES]}`、`extraFields={{ type }}`、
   * `nestedFieldData={...}`，这些每次父组件渲染都是新引用；而 initForm 的依赖里
   * 正好包含它们。以前 effect 直接依赖 initForm，于是父组件任何一次异步重渲染
   * （例如弹窗打开几秒后账户/往来对象数据才加载完）都会把用户已经填好的
   * 「往来对象名称」整张表单清空（2026-11-17 用户报障）。
   * 现在把初始化条件收敛成一个值签名：内容没变就不动表单。
   */
  const initSignature = useMemo(
    () => JSON.stringify({
      mode,
      entityType,
      defaultName,
      defaultType,
      defaultParentId,
      typeKey,
      accountDefaultCurrency,
      includeInitialBalanceFields: Boolean(includeInitialBalanceFields),
      extraFields: extraFields ?? null,
      allowedInstitutionTypes: allowedInstitutionTypes ?? null,
      allowedAccountKinds: allowedAccountKinds ?? null,
      allowedTypeValues: allowedTypeValues ?? null,
    }),
    [
      mode,
      entityType,
      defaultName,
      defaultType,
      defaultParentId,
      typeKey,
      accountDefaultCurrency,
      includeInitialBalanceFields,
      extraFields,
      allowedInstitutionTypes,
      allowedAccountKinds,
      allowedTypeValues,
    ],
  );
  // initForm 的引用会随上面这些 props 的引用变化而无意义地重建，所以 effect 只通过 ref 调它。
  const initFormRef = useRef(initForm);
  initFormRef.current = initForm;
  const runInitForm = useCallback(() => { initFormRef.current(); }, []);
  const prevOpenRef = useRef(false);
  const lastInitSignatureRef = useRef<string | null>(null);

  useEffect(() => {
    if (mode !== "compact") return;
    const opened = Boolean(open);
    const justOpened = opened && !prevOpenRef.current;
    prevOpenRef.current = opened;
    if (!opened) {
      // Reset on close so a lingering flag never suppresses initialization
      // of the next open.
      nestedCreatedRef.current = false;
      return;
    }
    const signatureChanged = lastInitSignatureRef.current !== initSignature;
    lastInitSignatureRef.current = initSignature;
    // 刚打开、或初始化参数真的换了（例如正文父分类从 A 切到 B）才重建表单；
    // 父组件的异步刷新只换引用，不会走到这里。
    if ((justOpened || signatureChanged) && !nestedCreatedRef.current) runInitForm();
    nestedCreatedRef.current = false;
  }, [mode, open, initSignature, runInitForm]);

  useEffect(() => {
    // 只同步下拉数据源，不碰用户已填内容；调用方未提供主卡列表时保留兜底拉取的结果。
    if (mode !== "compact" || !compactNestedFieldData) return;
    setNestedFieldData((prev) => (
      "primaryCardId" in compactNestedFieldData || !prev.primaryCardId
        ? compactNestedFieldData
        : { ...compactNestedFieldData, primaryCardId: prev.primaryCardId }
    ));
  }, [mode, compactNestedFieldData]);

  useEffect(() => {
    if (mode !== "full") return;
    // 弹窗形态跟随 open 开关；卡片/行内形态常驻，只在参数值变化时重建。
    const opened = layout === "modal" ? Boolean(props.open) : true;
    const justOpened = opened && !prevOpenRef.current;
    prevOpenRef.current = opened;
    if (!opened) return;
    const signatureChanged = lastInitSignatureRef.current !== initSignature;
    lastInitSignatureRef.current = initSignature;
    if (justOpened || signatureChanged) runInitForm();
  }, [mode, layout, props.open, initSignature, runInitForm]);

  useEffect(() => {
    // 只同步下拉数据源，不碰用户已填内容；调用方未提供主卡列表时保留兜底拉取的结果。
    if (mode !== "full" || !fieldData) return;
    setNestedFieldData((prev) => (
      "primaryCardId" in fieldData || !prev.primaryCardId
        ? fieldData
        : { ...fieldData, primaryCardId: prev.primaryCardId }
    ));
  }, [mode, fieldData]);

  // 附属卡主卡候选：设置页会显式传 primaryCardId；记账弹窗等嵌套入口只传机构/分组等，
  // 缺主卡列表时统一从设置账户数据兜底（口径同设置页：同账簿非附属卡信用卡，带机构 id）。
  const accountFormVisible = entityType === "account" && (
    mode === "compact" ? Boolean(open) : layout === "modal" ? Boolean(props.open) : true
  );
  const providedPrimaryCards = (fieldData ?? compactNestedFieldData)?.primaryCardId;
  useEffect(() => {
    if (!accountFormVisible || providedPrimaryCards) return;
    let cancelled = false;
    fetchSettingsAccountData()
      .then((data) => {
        if (cancelled) return;
        const accounts = (data.accounts ?? []) as Array<{
          id: string;
          name?: string | null;
          kind?: string | null;
          creditBillMode?: string | null;
          cardRole?: string | null;
          numberMasked?: string | null;
          institutionId?: string | null;
        }>;
        const primaryCards = accounts
          .filter((account) => account.kind === "bank_credit" && account.creditBillMode !== "supplementary" && account.cardRole !== "supplementary")
          .map((account) => {
            const name = String(account.name ?? "");
            const tail = accountNumberTail(account.numberMasked);
            return {
              id: account.id,
              name: tail && !name.includes(tail) ? `${name} · ${tail}` : name,
              institutionId: account.institutionId ?? null,
            };
          });
        setNestedFieldData((prev) => (prev.primaryCardId ? prev : { ...prev, primaryCardId: primaryCards }));
      })
      .catch(() => null);
    return () => { cancelled = true; };
  }, [accountFormVisible, providedPrimaryCards]);

  /** Determine if the type selector should be shown in compact mode */
  const shouldHideType = !typeKey
    || (hiddenFields?.includes(typeKey))
    || (extraFields && typeKey in extraFields)
    || (entityType === "account" && allowedAccountKinds?.length === 1)
    || (entityType === "category" && form.parentId);
  const compactVisibleFields = config.fullFields.filter((field) => {
    if (field.key === "name" || field.key === typeKey || field.key === "parentId") return false;
    if (field.condition && !field.condition(form)) return false;
    if (hiddenFields?.includes(field.key)) return false;
    if (extraFields && field.key in extraFields && !readOnlyFields.includes(field.key)) return false;
    return true;
  });

  /** Client-side duplicate name check */
  function checkDuplicate(nameValue: string) {
    if (!existingNames || !nameValue.trim()) { setDupWarning(""); return; }
    const trimmed = nameValue.trim();
    if (existingNames.some(n => n.trim() === trimmed)) {
      setDupWarning(t("entityForm.dupWarning", { name: trimmed }));
    } else {
      setDupWarning("");
    }
  }

  function filterInstitutionDataForAccount(dataList: Array<{ id: string; name: string; type?: string }>) {
    if (entityType !== "account") return dataList;
    const accountKind = form.kind || form.type || extraFields?.kind || defaultType;
    const investProductType = form.investProductType || extraFields?.investProductType || "fund";
    if (isStockInvestmentAccount(accountKind, investProductType)) {
      return dataList.filter((item) => isStockAccountInstitutionType(item.type));
    }
    return dataList.filter((item) => accountInstitutionTypeIsAllowed(accountKind, investProductType, item.type));
  }

  /**
   * 切换账户类型时机构要不要跟着清空：只看「新类型是否仍允许这个机构」。
   * 用户裁定（2026-11-15）：银行同时允许借记卡与电子钱包，借记卡 → 电子钱包 这类迁移必须保留
   * 用户已填好的机构，切换类型不该抹掉其它字段。机构清单里查不到（还没加载到）时也保留原值，
   * 宁可保存时明确报「机构类型不符」，也不静默清空。
   * 返回 null 表示保持不动。
   */
  function nextInstitutionIdOnKindChange(nextKind: string, current: Record<string, string>): string | null {
    const institutionId = (current.institutionId ?? "").trim();
    if (!institutionId) return null;
    if (nextKind === "settlement") return "";
    const nextProductType = nextKind === "investment"
      ? (current.investProductType || "fund")
      : nextKind === "fixed_asset" ? "property" : "";
    if (allowedInstitutionTypesForAccount(nextKind, nextProductType).length === 0) return "";
    const institution = (nestedFieldData.institutionId ?? []).find((item) => item.id === institutionId);
    if (institution && !accountInstitutionTypeIsAllowed(nextKind, nextProductType, institution.type)) return "";
    return null;
  }

  function institutionTypeMatchesCurrentAccount(type?: string) {
    if (entityType !== "account") return true;
    const accountKind = form.kind || form.type || extraFields?.kind || defaultType;
    const investProductType = form.investProductType || extraFields?.investProductType || "fund";
    if (isStockInvestmentAccount(accountKind, investProductType)) {
      return isStockAccountInstitutionType(type);
    }
    if (accountKind === "loan") {
      return isConsumerLoanInstitutionType(type);
    }
    return accountInstitutionTypeIsAllowed(accountKind, investProductType, type);
  }

  function nestedInstitutionDefaultType() {
    if (entityType !== "account" || nestedEntityType !== "institution") return undefined;
    const accountKind = form.kind || form.type || extraFields?.kind || defaultType;
    const investProductType = form.investProductType || extraFields?.investProductType || "fund";
    const allowedTypes = allowedInstitutionTypesForAccount(accountKind, investProductType);
    if (isStockInvestmentAccount(accountKind, investProductType)) return "brokerage";
    if (accountKind === "investment" && (investProductType === "fund" || investProductType === "money")) return "fund_company";
    if (accountKind === "loan") return "bank";
    // 电子钱包的机构已放开（银行/基金公司/证券等），但新增时仍默认第三方支付——最常见的钱包形态。
    if (accountKind === "ewallet") return "payment";
    if (allowedTypes.length === 1) return allowedTypes[0];
    return undefined;
  }

  function nestedInstitutionAllowedTypes() {
    if (entityType !== "account" || nestedEntityType !== "institution") return undefined;
    const accountKind = form.kind || form.type || extraFields?.kind || defaultType;
    const investProductType = form.investProductType || extraFields?.investProductType || "fund";
    if (isStockInvestmentAccount(accountKind, investProductType)) return ["brokerage"];
    // 贷款账户的机构类型子集统一走 allowedInstitutionTypesForAccount（含公积金中心），
    // 不要在这里手抄一份（历史教训：手抄列表会漏新类型）。
    const allowedTypes = allowedInstitutionTypesForAccount(accountKind, investProductType);
    return allowedTypes.length > 0 ? allowedTypes : undefined;
  }

  // 多币种默认值跟随账户类型：现金/信用卡默认全币种，其余默认本币。
  const shouldShowInitialBalanceFields =
    includeInitialBalanceFields &&
    entityType === "account" &&
    (form.kind || form.type || defaultType) !== "investment" &&
    (form.kind || form.type || defaultType) !== "fixed_asset" &&
    !isDepositAccount({
      kind: form.kind || form.type || defaultType,
      investProductType: form.investProductType || extraFields?.investProductType,
    });

  function renderInitialBalanceFields() {
    if (!shouldShowInitialBalanceFields) return null;
    // 独占一整行（col-span-full）：日期+金额成对出现，不与币种/卡号/备注混排。
    // 内部两列，md 下与外层 4 列网格对齐（各占半行）。
    return (
      <div className="col-span-2 grid grid-cols-2 gap-3 md:col-span-4">
        <div>
          <label className="form-label mb-1 block">{t("entityForm.initialBalanceDateLabel")}</label>
          <DateStepper
            value={form.initialBalanceDate || todayStr()}
            onChange={(value) => setForm((prev) => ({ ...prev, initialBalanceDate: value }))}
          />
        </div>
        <div>
          <label className="form-label mb-1 block">{t("detail.column.balance")}</label>
          <CalcInput
            value={form.initialBalance ?? ""}
            onChange={(value) => setForm((prev) => ({ ...prev, initialBalance: value }))}
            placeholder={t("entityForm.balancePlaceholder")}
            label={t("detail.column.balance")}
            precision={2}
            inputClassName="text-right tabular-nums"
          />
        </div>
      </div>
    );
  }

  function textFieldPlaceholder(field: FieldDef) {
    return field.key === "name" ? displayNamePlaceholder : (field.placeholderKey ? t(field.placeholderKey) : "");
  }

  function textFieldInputMode(field: FieldDef) {
    return field.key === "billingDay" || field.key === "repaymentDay" || field.key === "repaymentOffsetDays" ? "numeric" : undefined;
  }

  function textFieldClassName(field: FieldDef, className = "", readOnly = false) {
    return [
      "form-input",
      field.multiline ? "min-h-[96px] resize-y leading-5" : "",
      readOnly ? "bg-slate-50 text-slate-500" : "",
      className,
    ].filter(Boolean).join(" ");
  }

  function textFieldWrapperClassName(field: FieldDef, className = "") {
    return [
      field.multiline ? "col-span-2 md:col-span-4" : "",
      className,
    ].filter(Boolean).join(" ");
  }

  function renderTextControl(
    field: FieldDef,
    options?: {
      className?: string;
      readOnly?: boolean;
      required?: boolean;
      placeholder?: string;
    },
  ) {
    const readOnly = options?.readOnly ?? false;
    const value = form[field.key] ?? defaultValueForField(field);
    const placeholder = options?.placeholder ?? textFieldPlaceholder(field);
    const onChange = (value: string) => {
      if (readOnly) return;
      setForm((prev) => ({ ...prev, [field.key]: value }));
    };

    if (field.multiline) {
      return (
        <ClearableNoteField
          key={field.key}
          multiline
          value={value}
          onValueChange={onChange}
          placeholder={placeholder}
          wrapperClassName={options?.className}
          className={textFieldClassName(field, options?.className, readOnly)}
          rows={field.rows ?? 4}
          readOnly={readOnly}
          required={options?.required}
        />
      );
    }

    // 额度是金额字段：走计算框，避免与其它窗口的金额输入手感不一致。
    if (field.key === "creditLimit") {
      return (
        <CalcInput
          key={field.key}
          value={value}
          onChange={onChange}
          placeholder={placeholder}
          label={t(field.labelKey)}
          precision={2}
          disabled={readOnly}
          className={options?.className}
          inputClassName="text-right tabular-nums"
        />
      );
    }

    return (
      <input
        key={field.key}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        type={field.type === "date" ? "date" : undefined}
        className={textFieldClassName(field, options?.className, readOnly)}
        inputMode={field.type === "date" ? undefined : textFieldInputMode(field)}
        readOnly={readOnly}
        required={options?.required}
      />
    );
  }

  function selectFieldPatch(field: FieldDef, value: string, current: Record<string, string>) {
    const patch: Record<string, string> = { [field.key]: value };
    if (field.key === "kind") {
      const keepInstitutionId = nextInstitutionIdOnKindChange(value, current);
      if (keepInstitutionId !== null) patch.institutionId = keepInstitutionId;
      patch.counterpartyId = "";
      patch.loanType = value === "loan" ? (current.loanType || "home") : "";
      patch.isConsumerLoan = value === "loan" && current.loanType === "consumer" ? "true" : "false";
      if (entityType === "account") {
        if (supportsMultiCurrencyHierarchy(value)) {
          patch.currency = defaultsToMultiCurrency(value)
            ? MULTI_CURRENCY_VALUE
            : (accountDefaultCurrency || normalizeCurrency(current.currency || "CNY"));
        } else if (current.currency === MULTI_CURRENCY_VALUE) {
          patch.currency = accountDefaultCurrency || "CNY";
        }
      }
    }
    if (field.key === "institutionId") {
      // 主卡按机构筛选：换机构后原选择必然不在候选里，必须清空而不是留一个隐藏的旧值。
      patch.primaryCardId = "";
    }
    if (field.key === "cardRole" && value !== "supplementary") {
      // 切回主卡：附属卡资料随之清空（账单模式由服务端按主卡口径重算）。
      patch.cardHolderName = "";
      patch.primaryCardId = "";
    }
    if (field.key === "loanType") {
      patch.isConsumerLoan = value === "consumer" ? "true" : "false";
    }
    if (field.key === "investProductType") {
      const accountKind = current.kind || current.type || extraFields?.kind || defaultType;
      if (isStockInvestmentAccount(accountKind, value)) {
        const selectedInstitution = (nestedFieldData.institutionId ?? []).find((item) => item.id === current.institutionId);
        if (!selectedInstitution || !isStockAccountInstitutionType(selectedInstitution.type)) {
          patch.institutionId = "";
        }
      }
    }
    return patch;
  }

  /** 附属卡主卡：候选先按当前机构过滤，再用 SmartSelect 下拉（与账户编辑/快编同口径）。 */
  function renderPrimaryCardSelect(field: FieldDef) {
    const institutionId = String(form.institutionId ?? "");
    const options: SmartSelectOption[] = !institutionId ? [] : (nestedFieldData.primaryCardId ?? [])
      .filter((card) => card.institutionId === institutionId)
      .map((card) => ({ id: card.id, label: card.name }));
    return (
      <div key={field.key}>
        <label className="form-label mb-1 block">{t(field.labelKey)}</label>
        <SmartSelect
          mode="single"
          value={form.primaryCardId ?? ""}
          onChange={(id) => setForm((prev) => ({ ...prev, primaryCardId: id }))}
          options={options}
          placeholder={t("settings.accounts.selectPrimaryCard")}
          searchable
        />
        <div className="mt-1 text-[11px] leading-4 text-slate-400">
          {t("settings.accounts.supplementaryBillingInheritHint")}
        </div>
      </div>
    );
  }

  /** Build the POST body and submit */
  async function onSubmit(e?: FormEvent<HTMLFormElement>) {
    e?.preventDefault();
    const name = form.name ?? "";
    if (saving || !name.trim()) return;
    // In compact mode for category: parentId is required (cannot create root category directly)
    if (mode === "compact" && entityType === "category" && parentCategories && parentCategories.length > 0 && !form.parentId) {
      setError(t("entityForm.selectParentCategory"));
      return;
    }
    if (entityType === "account" && isStockInvestmentAccount(form.kind || extraFields?.kind || defaultType, form.investProductType || extraFields?.investProductType || "fund")) {
      const selectedInstitution = (nestedFieldData.institutionId ?? []).find((item) => item.id === form.institutionId);
      if (!form.institutionId || (selectedInstitution && !isStockAccountInstitutionType(selectedInstitution.type))) {
        setError(t("entityForm.error.stockAccountInstitution"));
        return;
      }
    }
    if (entityType === "account") {
      const accountKind = form.kind || extraFields?.kind || defaultType;
      const investProductType = form.investProductType || extraFields?.investProductType || "fund";
      const selectedInstitution = (nestedFieldData.institutionId ?? []).find((item) => item.id === form.institutionId);
      if (accountKind === "settlement" && !form.counterpartyId) {
        setError(t("liabilityTx.placeholder.selectCounterparty"));
        return;
      }
      // 口径（2026-09-13）：贷款窗口建的账户一律是贷款账户，不按机构属性判定——
      // 贷款账户允许挂往来对象（贷款弹窗借入会带 counterpartyId），机构/往来对象至少其一。
      if (accountKind === "loan" && !form.institutionId && !form.counterpartyId) {
        setError(t("settings.accounts.import.institutionRequired"));
        return;
      }
      if (accountRequiresInstitution(accountKind, investProductType) && !form.institutionId) {
        setError(t("settings.accounts.import.institutionRequired"));
        return;
      }
      // 附属卡的账单日 / 还款日 / 额度都从主卡取，因此必须先选出主卡。
      if (accountKind === "bank_credit" && form.cardRole === "supplementary" && !form.primaryCardId) {
        setError(t("settings.accounts.primaryCardRequired"));
        return;
      }
      if (form.institutionId && !accountInstitutionTypeIsAllowed(accountKind, investProductType, selectedInstitution?.type)) {
        setError(t("settings.accounts.import.institutionNotAllowed"));
        return;
      }
    }
    if (shouldShowInitialBalanceFields && form.initialBalance?.trim()) {
      const initialBalance = Number(form.initialBalance);
      if (!Number.isFinite(initialBalance)) {
        setError(t("entityForm.error.invalidBalance"));
        return;
      }
    }
    setSaving(true);
    setError("");
    try {
      const body: Record<string, string> = {};
      for (const field of config.fullFields) {
        if (field.condition && !field.condition(form)) continue;
        const val = field.key === "name" ? name.trim() : form[field.key];
        if (val !== undefined && val !== "") {
          body[field.key] = val;
        }
      }
      if (extraFields) {
        Object.entries(extraFields).forEach(([k, v]) => {
          if (v !== undefined && v !== "") body[k] = v;
        });
      }
      if (entityType === "account" && body.kind === "fixed_asset") {
        body.kind = "investment";
        body.investProductType = "property";
        body.institutionId = "";
        body.fixedAssetType = form.fixedAssetType || "property";
      }
      if (entityType === "account" && body.kind === "settlement") {
        body.institutionId = "";
        body.loanType = "";
        body.isConsumerLoan = "false";
      }
      if (entityType === "account" && body.kind === "loan") {
        // 口径（2026-09-13）：不再清空 counterpartyId——贷款弹窗借入会显式携带
        // 往来对象（贷款账户挂往来款对象）；其余入口不会为 loan 传 counterpartyId。
        body.loanType = body.loanType || "home";
        body.isConsumerLoan = body.loanType === "consumer" ? "true" : "false";
      }
      if (entityType === "account" && supportsMultiCurrencyHierarchy(body.kind)) {
        const multiCurrency = form.currency === MULTI_CURRENCY_VALUE;
        body.allowForeignCurrency = multiCurrency ? "true" : "false";
        // 多币种根账户的底层币种仍是账簿本位币，由首次非本币交易懒建子户。
        if (multiCurrency) body.currency = accountDefaultCurrency || "CNY";
      }
      if (shouldShowInitialBalanceFields && form.initialBalance?.trim()) {
        body.initialBalance = form.initialBalance.trim();
        body.initialBalanceDate = form.initialBalanceDate || todayStr();
      }

      const res = await fetch(config.apiPath, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      const responseKey = entityType;
      if (data.ok && data[responseKey]?.id) {
        const created = data[responseKey];
        const selectedTypeValue = typeKey ? (form[typeKey] || created[typeKey] || "") : "";
        notifySmartSelectOptionCreated({
          id: created.id,
          // 新建机构后广播给机构下拉：机构是独立主体 → 全称；其余实体（账户等）沿用简称优先。
          label: entityType === "institution"
            ? institutionFullName(created)
            : created.shortName?.trim?.() || created.name,
          subLabel: entityType === "account"
            ? (created.AccountGroup?.name || (created.kind ? t(`account.kind.${created.kind}`) : undefined))
            : entityType === "institution" || entityType === "counterparty"
              ? institutionTypeLabel(selectedTypeValue || created.type, t)
              : undefined,
        });
        void notifySettingsDataChanged({
          scope: settingsScopeForEntity(entityType),
          reason: `${entityType}:create`,
          prefetch: true,
        });
        if (entityType === "account" && shouldShowInitialBalanceFields && form.initialBalance?.trim() && Number(form.initialBalance) !== 0) {
          dispatchFinanceDataChanged({ reason: "account-initial-balance:create", accountIds: [created.id] });
        }
        onCreated(created.id, created.name, {
          parentId: form.parentId || undefined,
          kind: entityType === "account" ? (form.kind || created.kind || "") : undefined,
          groupId: entityType === "account" ? created.groupId ?? form.groupId ?? undefined : undefined,
          groupName: entityType === "account" ? created.AccountGroup?.name : undefined,
          institutionId: entityType === "account" ? created.institutionId ?? form.institutionId ?? undefined : undefined,
          institutionName: entityType === "account" ? created.Institution?.name : undefined,
          institutionShortName: entityType === "account" ? created.Institution?.shortName : undefined,
          counterpartyId: entityType === "account" ? created.counterpartyId ?? form.counterpartyId ?? undefined : undefined,
          counterpartyName: entityType === "account" ? created.Counterparty?.name : undefined,
          liabilityDirection: entityType === "account" ? created.liabilityDirection ?? undefined : undefined,
          loanType: entityType === "account" ? created.loanType ?? form.loanType ?? undefined : undefined,
          isConsumerLoan: entityType === "account" ? created.isConsumerLoan ?? form.isConsumerLoan === "true" : undefined,
          currency: entityType === "account" ? created.currency ?? form.currency ?? undefined : undefined,
          brokerageCashAccount: entityType === "account" ? data.brokerageCashAccount ?? null : undefined,
          type: entityType === "institution" || entityType === "counterparty" || entityType === "category" ? selectedTypeValue : undefined,
        });
        // Reset form
        if (mode === "compact") {
          onClose?.();
        } else {
          // Full mode: close the surrounding surface and re-init form.
          if (layout === "modal") props.onClose?.();
          else setExpanded(false);
          initForm();
        }
      } else {
        setError(data.error ?? t("txForm.createFailed"));
      }
    } catch {
      setError(t("entityForm.error.networkError"));
    } finally {
      setSaving(false);
    }
  }

  /** Handle nested entity creation (e.g., "+ New Institution" inside the account full form) */
  function handleNestedCreated(id: string, name: string, extra?: { kind?: string; type?: string }) {
    // Add the newly created entity to the nested field data
    if (nestedEntityType === "institution") {
      setNestedFieldData(prev => ({
        ...prev,
        institutionId: [...(prev.institutionId ?? []), { id, name, type: extra?.type }],
      }));
      if (institutionTypeMatchesCurrentAccount(extra?.type)) {
        setForm(prev => ({ ...prev, institutionId: id }));
      }
    } else if (nestedEntityType === "group") {
      setNestedFieldData(prev => ({
        ...prev,
        groupId: [...(prev.groupId ?? []), { id, name }],
      }));
      setForm(prev => ({ ...prev, groupId: id }));
    } else if (nestedEntityType === "counterparty") {
      setNestedFieldData(prev => ({
        ...prev,
        counterpartyId: [...(prev.counterpartyId ?? []), { id, name, type: extra?.type }],
      }));
      setForm(prev => ({ ...prev, counterpartyId: id }));
    }
    // Notify the parent so shared option data stays fresh across dialog instances.
    onNestedCreated?.(id, name, extra);
    // Keep the current form (with the newly selected entity) on the next sync.
    nestedCreatedRef.current = true;
    setNestedOpen(false);
    setNestedEntityType(null);
  }

  /* ---- RENDER: Compact mode (modal) ---- */
  if (mode === "compact") {
    if (!open) return null;

    return renderEntityCreatePortal(
        <ModalLayer className="app-modal-backdrop">
          <div className="app-modal-panel max-w-sm">
            <div className="modal-header shrink-0">
              <div className="text-sm font-semibold text-slate-800">{displayTitle}</div>
              <button title={t("entityForm.close")} aria-label={t("entityForm.close")} type="button" onClick={onClose}
                className="secondary-button inline-flex h-8 w-8 shrink-0 items-center justify-center px-0">
                <X className="h-4 w-4" />
              </button>
            </div>
            <form className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4" onSubmit={onSubmit}>
              {notice ? (
                <div className="rounded-lg border border-sky-100 bg-sky-50 px-3 py-2 text-xs leading-5 text-sky-800">
                  {notice}
                </div>
              ) : null}
              <div className="space-y-1">
                <div className="form-label">{displayNameLabel}</div>
                <input
                  value={form.name ?? ""}
                  onChange={(e) => { setForm(prev => ({ ...prev, name: e.target.value })); checkDuplicate(e.target.value); }}
                  placeholder={displayNamePlaceholder}
                  className="form-input"
                  autoFocus
                  required
                />
                {dupWarning && <div className="text-xs text-amber-600">{dupWarning}</div>}
              </div>
              {!shouldHideType && config.typeLabelKey && typeSelectOptions.length > 0 && (
                <div className="space-y-1">
                  <div className="form-label">{t(config.typeLabelKey)}</div>
                  <select
                    value={(typeKey ? form[typeKey] : "") ?? ""}
                    onChange={(e) => {
                      const nextType = e.target.value;
                      setForm((prev) => {
                        const next: Record<string, string> = { ...prev, ...(typeKey ? { [typeKey]: nextType } : {}) };
                        if (typeKey === "kind") {
                          // 与全量模式同口径：新类型仍允许该机构就保留，不再一律清空。
                          const keepInstitutionId = nextInstitutionIdOnKindChange(nextType, prev);
                          if (keepInstitutionId !== null) next.institutionId = keepInstitutionId;
                        } else {
                          next.institutionId = "";
                        }
                        return next;
                      });
                    }}
                    className="form-input"
                  >
                    {typeSelectOptions.map((typeOption) => (
                      <option key={typeOption.value} value={typeOption.value}>{optionLabel(t, typeOption)}</option>
                    ))}
                  </select>
                </div>
              )}
              {compactVisibleFields.map((field) => {
                const isReadOnlyField = readOnlyFields.includes(field.key);
                if (field.type === "text" || field.type === "date") {
                  return (
                    <div key={field.key} className="space-y-1">
                      <div className="form-label">{t(field.labelKey)}</div>
                      {renderTextControl(field, { readOnly: isReadOnlyField })}
                    </div>
                  );
                }
                if (field.key === "primaryCardId") return renderPrimaryCardSelect(field);

                const opts = selectOptionsForField(field);
                if (opts.length === 0 && !field.optionsFromData) return null;

                if (field.optionsFromData && field.nestedCreate) {
                  const dataKey = field.optionsFromData;
                  const dataList = field.key === "institutionId"
                    ? filterInstitutionDataForAccount(nestedFieldData[dataKey] ?? [])
                    : nestedFieldData[dataKey] ?? [];
                  const ssOptions: SmartSelectOption[] = field.key === "institutionId"
                    ? dataList.map((item) => ({
                        id: item.id,
                        label: item.name,
                        subLabel: institutionTypeLabel(item.type, t),
                      }))
                    : dataList.map((item) => ({
                        id: item.id,
                        label: item.name,
                      }));
                  const selectPlaceholder = smartSelectPlaceholder(t, field.key);
                  if (isReadOnlyField) {
                    const label = ssOptions.find((option) => option.id === (form[field.key] ?? ""))?.label
                      || (form[field.key] ? t("entityForm.specified") : selectPlaceholder);
                    return (
                      <div key={field.key} className="space-y-1">
                        <div className="form-label">{t(field.labelKey)}</div>
                        <div className="flex h-9 items-center rounded-[10px] border border-slate-200 bg-slate-50 px-3 text-sm text-slate-500">
                          {label}
                        </div>
                      </div>
                    );
                  }

                  return (
                    <div key={field.key} className="space-y-1">
                      <div className="form-label">{t(field.labelKey)}</div>
                      <SmartSelect
                        mode="single"
                        value={form[field.key] ?? defaultValueForField(field)}
                        onChange={(id) => setForm((prev) => ({ ...prev, [field.key]: id }))}
                        options={ssOptions}
                        placeholder={selectPlaceholder}
                        searchable={field.key === "institutionId"}
                        onCreateClick={() => { setNestedEntityType(field.nestedCreate!); setNestedOpen(true); }}
                        createLabel={getSmartSelectCreateLabel(t, field.nestedCreate)}
                      />
                    </div>
                  );
                }

                // Currency uses SmartSelect with system + user-added currencies.
                if (field.key === "currency" && field.type === "select") {
                  const current = form[field.key] ?? defaultValueForField(field);
                  return (
                    <div key={field.key} className="space-y-1">
                      <div className="form-label">{t(field.labelKey)}</div>
                      {isReadOnlyField ? (
                        <div className="form-input flex h-9 items-center bg-slate-50 text-slate-500">
                          {current === MULTI_CURRENCY_VALUE
                            ? t("settings.accounts.hierarchyMultiCurrency")
                            : current ? t(`entityForm.currency.${String(current).toLowerCase()}`, { defaultValue: current }) : t("entityForm.ledgerDefaultCurrency")}
                        </div>
                      ) : (
                        <CurrencySmartSelect
                          value={current}
                          onChange={(id) => setForm((prev) => ({
                            ...prev,
                            ...selectFieldPatch(field, id, prev),
                          }))}
                          labelSystem={(code) => t(`entityForm.currency.${code.toLowerCase()}`, { defaultValue: code })}
                          extraOptions={currencyFieldExtraOptions}
                        />
                      )}
                    </div>
                  );
                }

                return (
                  <div key={field.key} className="space-y-1">
                    <div className="form-label">{t(field.labelKey)}</div>
                    <select
                      value={form[field.key] ?? defaultValueForField(field)}
                      onChange={(e) => setForm((prev) => ({
                        ...prev,
                        ...selectFieldPatch(field, e.target.value, prev),
                      }))}
                      className={`form-input ${isReadOnlyField ? "bg-slate-50 text-slate-500" : ""}`}
                      disabled={isReadOnlyField}
                    >
                      {(field.key === "type" && allowedTypeValues?.length
                        ? opts.filter((option) => allowedTypeValues.includes(option.value))
                        : opts
                      ).map((option) => (
                        <option key={option.value} value={option.value}>{optionLabel(t, option)}</option>
                      ))}
                    </select>
                  </div>
                );
              })}
              {renderInitialBalanceFields()}
              {/* Parent category selector - only for category entityType when parentCategories provided */}
              {entityType === "category" && parentCategories && parentCategories.length > 0 && (
                <div className="space-y-1">
                  <div className="text-xs font-medium text-foreground/60">{t("entityForm.parentCategoryLabel")}</div>
                  <SmartSelect
                    mode="single"
                    value={form.parentId ?? ""}
                    onChange={(id) => setForm(prev => ({ ...prev, parentId: id }))}
                    options={parentCategories.map(pc => {
                      // Every real category can be selected as a parent. Categories
                      // with children are still collapsible groups in the dropdown.
                      const indent = pc.depth && pc.depth > 0 ? "  ".repeat(pc.depth) : "";
                      return {
                        id: pc.id,
                        label: `${indent}${pc.name}`,
                        isGroup: pc.isGroup,
                        parentId: pc.parentId || undefined,
                      };
                    })}
                    placeholder={t("entityForm.selectParentCategory")}
                    behavior={{
                      hierarchy: true,
                      search: true,
                      selectableGroups: true,
                      groupSelectOnDoubleClick: false,
                    }}
                  />
                </div>
              )}
              {/* Hidden inputs for extraFields */}
              {extraFields && Object.entries(extraFields).map(([k, v]) => (
                k !== typeKey ? <input key={k} type="hidden" name={k} value={v} /> : null
              ))}
              {error && <div className="text-xs text-red-500">{error}</div>}
              <div className="flex justify-end gap-2">
                <button type="submit" disabled={saving || !(form.name?.trim())}
                  className="primary-button h-9 disabled:opacity-50">
                  {saving ? t("entityForm.saving") : t("common.save")}
                </button>
              </div>
            </form>
          </div>
          {/* Nested creation modals (for group/institution inside account compact mode) */}
          {nestedEntityType && nestedOpen && (
            <EntityCreateForm
              mode="compact"
              entityType={nestedEntityType}
              open={nestedOpen}
              onClose={() => { setNestedOpen(false); setNestedEntityType(null); }}
              onCreated={handleNestedCreated}
              defaultType={nestedInstitutionDefaultType()}
              allowedInstitutionTypes={nestedInstitutionAllowedTypes()}
              // 往来对象不能是「常用商户」（用户定版）
              allowedCounterpartyTypes={nestedEntityType === "counterparty" ? ["person", "organization"] : undefined}
            />
          )}
        </ModalLayer>
    );
  }

  /* ---- RENDER: Full mode ---- */

  const visibleFields = config.fullFields.filter(field => {
    if (field.condition && !field.condition(form)) return false;
    if (hiddenFields?.includes(field.key)) return false;
    if (extraFields && field.key in extraFields && field.key !== "name") return false;
    return true;
  });

  if (layout === "inline") {
    /* ---- Inline layout: compact row form ---- */
    return (
      <>
        <form className="flex items-center gap-2" onSubmit={onSubmit}>
          {visibleFields.map(field => {
            if (field.type === "text" || field.type === "date") {
              return renderTextControl(field, {
                className: field.multiline ? "min-w-[240px]" : "flex-1 min-w-[120px]",
                placeholder: field.key === "name" ? displayNamePlaceholder : (field.placeholderKey ? t(field.placeholderKey) : t(field.labelKey)),
                required: field.key === "name",
              });
            }
            // Select field
            const opts = selectOptionsForField(field);
            if (opts.length === 0) return null; // No data yet for dynamic select
            if (field.key === "currency" && field.type === "select") {
              const current = form[field.key] ?? defaultValueForField(field);
              return (
                <div key={field.key} className="min-w-[160px] flex-1">
                  <CurrencySmartSelect
                    value={current}
                    onChange={(id) => setForm((prev) => ({
                      ...prev,
                      ...selectFieldPatch(field, id, prev),
                    }))}
                    labelSystem={(code) => t(`entityForm.currency.${code.toLowerCase()}`, { defaultValue: code })}
                    extraOptions={currencyFieldExtraOptions}
                  />
                </div>
              );
            }
            const isReadOnlySelect = readOnlyFields.includes(field.key);
            return (
              <select
                key={field.key}
                value={form[field.key] ?? defaultValueForField(field)}
                onChange={e => setForm(prev => ({ ...prev, ...selectFieldPatch(field, e.target.value, prev) }))}
                disabled={isReadOnlySelect}
                aria-readonly={isReadOnlySelect || undefined}
                className={isReadOnlySelect ? "form-input opacity-70 cursor-not-allowed" : "form-input"}
              >
                {(field.key === "type" && allowedTypeValues?.length
                  ? opts.filter((option) => allowedTypeValues.includes(option.value))
                  : opts
                ).map(o => <option key={o.value} value={o.value}>{optionLabel(t, o)}</option>)}
              </select>
            );
          })}
          {shouldShowInitialBalanceFields && (
            <>
              <div className="min-w-[150px]">
                <DateStepper
                  value={form.initialBalanceDate || todayStr()}
                  onChange={(value) => setForm((prev) => ({ ...prev, initialBalanceDate: value }))}
                />
              </div>
              <CalcInput
                value={form.initialBalance ?? ""}
                onChange={(value) => setForm((prev) => ({ ...prev, initialBalance: value }))}
                placeholder={t("detail.column.balance")}
                label={t("detail.column.balance")}
                precision={2}
                className="min-w-[120px] flex-1"
                inputClassName="text-right tabular-nums"
              />
            </>
          )}
          <button
            type="submit"
            disabled={saving || !(form.name?.trim())}
            className="primary-button h-9 shrink-0"
          >
            {saving ? t("entityForm.adding") : t("entityForm.add")}
          </button>
        </form>
        {error && <div className="text-xs text-red-500 mt-1">{error}</div>}

        {/* Nested creation modals */}
        {nestedEntityType && (
          <EntityCreateForm
            mode="compact"
            entityType={nestedEntityType}
            open={nestedOpen}
            onClose={() => { setNestedOpen(false); setNestedEntityType(null); }}
            onCreated={handleNestedCreated}
            defaultType={nestedInstitutionDefaultType()}
            allowedInstitutionTypes={nestedInstitutionAllowedTypes()}
            // 往来对象不能是「常用商户」（用户定版）
            allowedCounterpartyTypes={nestedEntityType === "counterparty" ? ["person", "organization"] : undefined}
          />
        )}
      </>
    );
  }

  if (layout === "modal") {
    if (mode !== "full" || !props.open) return null;

    return renderEntityCreatePortal(
        <ModalLayer className="app-modal-backdrop">
          <div className="app-modal-panel max-w-3xl">
            <div className="modal-header shrink-0">
              <div className="text-sm font-semibold text-slate-800">{displayTitle}</div>
              <button title={t("entityForm.close")} aria-label={t("entityForm.close")}
                type="button"
                onClick={() => { props.onClose?.(); setError(""); initForm(); }}
                className="secondary-button inline-flex h-8 w-8 shrink-0 items-center justify-center px-0"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4" onSubmit={onSubmit}>
              {error && <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-600">{error}</div>}
              <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                {/* 账户表单：初始余额行紧跟第 4 格之后（第二行 = 日期+金额整行），其余字段顺延。 */}
                {visibleFields.slice(0, 4).map(field => {
                  if (field.type === "text" || field.type === "date") {
                    return (
                      <div key={field.key} className={textFieldWrapperClassName(field)}>
                        <label className="form-label mb-1 block">{t(field.labelKey)}</label>
                        {renderTextControl(field, { required: field.key === "name" })}
                      </div>
                    );
                  }

                  const opts = selectOptionsForField(field);
                  if (opts.length === 0 && !field.optionsFromData) return null;

                  if (field.optionsFromData && field.nestedCreate) {
                    const dataKey = field.optionsFromData;
                    const dataList = field.key === "institutionId"
                      ? filterInstitutionDataForAccount(nestedFieldData[dataKey] ?? [])
                      : nestedFieldData[dataKey] ?? [];
                    const ssOptions: SmartSelectOption[] = field.key === "institutionId"
                      ? dataList.map(d => ({
                          id: d.id,
                          label: d.name,
                          subLabel: institutionTypeLabel((d as { type?: string }).type, t),
                        }))
                      : dataList.map(d => ({
                          id: d.id,
                          label: d.name,
                        }));
                    const selectPlaceholder = smartSelectPlaceholder(t, field.key);

                    return (
                      <div key={field.key}>
                        <label className="form-label mb-1 block">{t(field.labelKey)}</label>
                        <SmartSelect
                          mode="single"
                          value={form[field.key] ?? defaultValueForField(field)}
                          onChange={id => setForm(prev => ({ ...prev, [field.key]: id }))}
                          options={ssOptions}
                          placeholder={selectPlaceholder}
                          searchable={field.key === "institutionId"}
                          onCreateClick={() => { setNestedEntityType(field.nestedCreate!); setNestedOpen(true); }}
                          createLabel={getSmartSelectCreateLabel(t, field.nestedCreate)}
                        />
                      </div>
                    );
                  }

                  // Currency uses SmartSelect with system + user-added currencies.
                  if (field.key === "currency" && field.type === "select") {
                    const current = form[field.key] ?? defaultValueForField(field);
                    return (
                      <div key={field.key}>
                        <label className="form-label mb-1 block">{t(field.labelKey)}</label>
                        <CurrencySmartSelect
                          value={current}
                          onChange={(id) => setForm((prev) => ({
                            ...prev,
                            ...selectFieldPatch(field, id, prev),
                          }))}
                          labelSystem={(code) => t(`entityForm.currency.${code.toLowerCase()}`, { defaultValue: code })}
                          extraOptions={currencyFieldExtraOptions}
                        />
                      </div>
                    );
                  }

                  return (
                    <div key={field.key}>
                      <label className="form-label mb-1 block">{t(field.labelKey)}</label>
                      <select
                        value={form[field.key] ?? defaultValueForField(field)}
                        onChange={e => setForm(prev => ({ ...prev, ...selectFieldPatch(field, e.target.value, prev) }))}
                        className="form-input"
                      >
                        {(field.key === "type" && allowedTypeValues?.length
                          ? opts.filter((option) => allowedTypeValues.includes(option.value))
                          : opts
                        ).map(o => <option key={o.value} value={o.value}>{optionLabel(t, o)}</option>)}
                      </select>
                    </div>
                  );
                })}
                {renderInitialBalanceFields()}
                {visibleFields.slice(4).map(field => {
                  if (field.type === "text" || field.type === "date") {
                    return (
                      <div key={field.key} className={textFieldWrapperClassName(field)}>
                        <label className="form-label mb-1 block">{t(field.labelKey)}</label>
                        {renderTextControl(field, { required: field.key === "name" })}
                      </div>
                    );
                  }
                  if (field.key === "primaryCardId") return renderPrimaryCardSelect(field);

                  const opts = selectOptionsForField(field);
                  if (opts.length === 0 && !field.optionsFromData) return null;

                  if (field.optionsFromData && field.nestedCreate) {
                    const dataKey = field.optionsFromData;
                    const dataList = field.key === "institutionId"
                      ? filterInstitutionDataForAccount(nestedFieldData[dataKey] ?? [])
                      : nestedFieldData[dataKey] ?? [];
                    const ssOptions: SmartSelectOption[] = field.key === "institutionId"
                      ? dataList.map(d => ({
                          id: d.id,
                          label: d.name,
                          subLabel: institutionTypeLabel((d as { type?: string }).type, t),
                        }))
                      : dataList.map(d => ({
                          id: d.id,
                          label: d.name,
                        }));
                    const selectPlaceholder = smartSelectPlaceholder(t, field.key);

                    return (
                      <div key={field.key}>
                        <label className="form-label mb-1 block">{t(field.labelKey)}</label>
                        <SmartSelect
                          mode="single"
                          value={form[field.key] ?? defaultValueForField(field)}
                          onChange={id => setForm(prev => ({ ...prev, [field.key]: id }))}
                          options={ssOptions}
                          placeholder={selectPlaceholder}
                          searchable={field.key === "institutionId"}
                          onCreateClick={() => { setNestedEntityType(field.nestedCreate!); setNestedOpen(true); }}
                          createLabel={getSmartSelectCreateLabel(t, field.nestedCreate)}
                        />
                      </div>
                    );
                  }

                  // Currency uses SmartSelect with system + user-added currencies.
                  if (field.key === "currency" && field.type === "select") {
                    const current = form[field.key] ?? defaultValueForField(field);
                    return (
                      <div key={field.key}>
                        <label className="form-label mb-1 block">{t(field.labelKey)}</label>
                        <CurrencySmartSelect
                          value={current}
                          onChange={(id) => setForm((prev) => ({
                            ...prev,
                            ...selectFieldPatch(field, id, prev),
                          }))}
                          labelSystem={(code) => t(`entityForm.currency.${code.toLowerCase()}`, { defaultValue: code })}
                          extraOptions={currencyFieldExtraOptions}
                        />
                      </div>
                    );
                  }
                  const isReadOnlySelect = readOnlyFields.includes(field.key);
                  return (
                    <div key={field.key}>
                      <label className="form-label mb-1 block">{t(field.labelKey)}</label>
                      <select
                        value={form[field.key] ?? defaultValueForField(field)}
                        onChange={e => setForm(prev => ({ ...prev, ...selectFieldPatch(field, e.target.value, prev) }))}
                        disabled={isReadOnlySelect}
                        aria-readonly={isReadOnlySelect || undefined}
                        className={isReadOnlySelect ? "form-input opacity-70 cursor-not-allowed" : "form-input"}
                      >
                        {(field.key === "type" && allowedTypeValues?.length
                          ? opts.filter((option) => allowedTypeValues.includes(option.value))
                          : opts
                        ).map(o => <option key={o.value} value={o.value}>{optionLabel(t, o)}</option>)}
                      </select>
                    </div>
                  );
                })}
              </div>

              <div className="flex justify-end gap-2 border-t border-slate-100 pt-3">
                <button
                  type="submit"
                  disabled={saving || !(form.name?.trim())}
                  className="primary-button h-9"
                >
                  {saving ? t("entityForm.saving") : t("entityForm.create")}
                </button>
              </div>
            </form>
          </div>
          {nestedEntityType && (
            <EntityCreateForm
              mode="compact"
              entityType={nestedEntityType}
              open={nestedOpen}
              onClose={() => { setNestedOpen(false); setNestedEntityType(null); }}
              onCreated={handleNestedCreated}
              defaultType={nestedInstitutionDefaultType()}
              allowedInstitutionTypes={nestedInstitutionAllowedTypes()}
              // 往来对象不能是「常用商户」（用户定版）
              allowedCounterpartyTypes={nestedEntityType === "counterparty" ? ["person", "organization"] : undefined}
            />
          )}
        </ModalLayer>
    );
  }

  /* ---- Card layout: expandable card form ---- */
  return (
    <>
      {!expanded ? (
        <button
          type="button"
          onClick={() => setExpanded(true)}
          className="primary-button h-9 shrink-0 gap-1.5"
        >
          <Plus className="h-3.5 w-3.5" />{displayTitle}
        </button>
      ) : (
        <div className="panel-surface overflow-hidden">
          <div className="panel-header">
            <div className="text-sm font-medium text-slate-700">{displayTitle}</div>
            {error && <div className="text-xs text-red-600">{error}</div>}
          </div>
          <form className="p-4 space-y-3" onSubmit={onSubmit}>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              {/* 与 modal 布局同口径：初始余额行紧跟第 4 格之后（第二行 = 日期+金额整行）。 */}
              {visibleFields.slice(0, 4).map(field => {
                if (field.type === "text" || field.type === "date") {
                  return (
                    <div key={field.key} className={textFieldWrapperClassName(field)}>
                      <label className="form-label mb-1 block">{t(field.labelKey)}</label>
                      {renderTextControl(field, { required: field.key === "name" })}
                    </div>
                  );
                }

                // Select field - use SmartSelect for dynamic fields with nestedCreate, plain <select> for static
                const opts = selectOptionsForField(field);
                if (opts.length === 0 && !field.optionsFromData) return null;

                // Build SmartSelect options for dynamic fields (institutionId / groupId)
                if (field.optionsFromData && field.nestedCreate) {
                  const dataKey = field.optionsFromData;
                  const dataList = field.key === "institutionId"
                    ? filterInstitutionDataForAccount(nestedFieldData[dataKey] ?? [])
                    : nestedFieldData[dataKey] ?? [];
                  let ssOptions: SmartSelectOption[];

                  if (field.key === "institutionId") {
                    ssOptions = dataList.map(d => ({
                      id: d.id,
                      label: d.name,
                      subLabel: institutionTypeLabel((d as { type?: string }).type, t),
                    }));
                  } else {
                    ssOptions = dataList.map(d => ({
                      id: d.id,
                      label: d.name,
                    }));
                  }

                  // Placeholder text for the SmartSelect (no empty option in the list)
                  const selectPlaceholder = smartSelectPlaceholder(t, field.key);

                  return (
                    <div key={field.key}>
                      <label className="form-label mb-1 block">{t(field.labelKey)}</label>
                      <SmartSelect
                        mode="single"
                        value={form[field.key] ?? defaultValueForField(field)}
                        onChange={id => setForm(prev => ({ ...prev, [field.key]: id }))}
                        options={ssOptions}
                        placeholder={selectPlaceholder}
                        searchable={field.key === "institutionId"}
                        onCreateClick={() => { setNestedEntityType(field.nestedCreate!); setNestedOpen(true); }}
                        createLabel={getSmartSelectCreateLabel(t, field.nestedCreate)}
                      />
                    </div>
                  );
                }

                // Currency uses SmartSelect with system + user-added currencies.
                if (field.key === "currency" && field.type === "select") {
                  const current = form[field.key] ?? defaultValueForField(field);
                  return (
                    <div key={field.key}>
                      <label className="form-label mb-1 block">{t(field.labelKey)}</label>
                      <CurrencySmartSelect
                        value={current}
                        onChange={(id) => setForm((prev) => ({
                          ...prev,
                          ...selectFieldPatch(field, id, prev),
                        }))}
                        labelSystem={(code) => t(`entityForm.currency.${code.toLowerCase()}`, { defaultValue: code })}
                        extraOptions={currencyFieldExtraOptions}
                      />
                    </div>
                  );
                }

                // Static select (kind, type, costBasisMethod, etc.)
                return (
                  <div key={field.key}>
                    <label className="form-label mb-1 block">{t(field.labelKey)}</label>
                    <select
                      value={form[field.key] ?? defaultValueForField(field)}
                      onChange={e => setForm(prev => ({
                        ...prev,
                        ...selectFieldPatch(field, e.target.value, prev),
                      }))}
                      className="form-input"
                    >
                      {(field.key === "type" && allowedTypeValues?.length
                        ? opts.filter((option) => allowedTypeValues.includes(option.value))
                        : opts
                      ).map(o => <option key={o.value} value={o.value}>{optionLabel(t, o)}</option>)}
                    </select>
                  </div>
                );
              })}
              {renderInitialBalanceFields()}
              {visibleFields.slice(4).map(field => {
                if (field.type === "text" || field.type === "date") {
                  return (
                    <div key={field.key} className={textFieldWrapperClassName(field)}>
                      <label className="form-label mb-1 block">{t(field.labelKey)}</label>
                      {renderTextControl(field, { required: field.key === "name" })}
                    </div>
                  );
                }

                // Select field - use SmartSelect for dynamic fields with nestedCreate, plain <select> for static
                const opts = selectOptionsForField(field);
                if (opts.length === 0 && !field.optionsFromData) return null;

                // Build SmartSelect options for dynamic fields (institutionId / groupId)
                if (field.optionsFromData && field.nestedCreate) {
                  const dataKey = field.optionsFromData;
                  const dataList = field.key === "institutionId"
                    ? filterInstitutionDataForAccount(nestedFieldData[dataKey] ?? [])
                    : nestedFieldData[dataKey] ?? [];
                  let ssOptions: SmartSelectOption[];

                  if (field.key === "institutionId") {
                    ssOptions = dataList.map(d => ({
                      id: d.id,
                      label: d.name,
                      subLabel: institutionTypeLabel((d as { type?: string }).type, t),
                    }));
                  } else {
                    ssOptions = dataList.map(d => ({
                      id: d.id,
                      label: d.name,
                    }));
                  }

                  // Placeholder text for the SmartSelect (no empty option in the list)
                  const selectPlaceholder = smartSelectPlaceholder(t, field.key);

                  return (
                    <div key={field.key}>
                      <label className="form-label mb-1 block">{t(field.labelKey)}</label>
                      <SmartSelect
                        mode="single"
                        value={form[field.key] ?? defaultValueForField(field)}
                        onChange={id => setForm(prev => ({ ...prev, [field.key]: id }))}
                        options={ssOptions}
                        placeholder={selectPlaceholder}
                        searchable={field.key === "institutionId"}
                        onCreateClick={() => { setNestedEntityType(field.nestedCreate!); setNestedOpen(true); }}
                        createLabel={getSmartSelectCreateLabel(t, field.nestedCreate)}
                      />
                    </div>
                  );
                }

                // Currency uses SmartSelect with system + user-added currencies.
                if (field.key === "currency" && field.type === "select") {
                  const current = form[field.key] ?? defaultValueForField(field);
                  return (
                    <div key={field.key}>
                      <label className="form-label mb-1 block">{t(field.labelKey)}</label>
                      <CurrencySmartSelect
                        value={current}
                        onChange={(id) => setForm((prev) => ({
                          ...prev,
                          ...selectFieldPatch(field, id, prev),
                        }))}
                        labelSystem={(code) => t(`entityForm.currency.${code.toLowerCase()}`, { defaultValue: code })}
                        extraOptions={currencyFieldExtraOptions}
                      />
                    </div>
                  );
                }

                // Static select (kind, type, costBasisMethod, etc.)
                return (
                  <div key={field.key}>
                    <label className="form-label mb-1 block">{t(field.labelKey)}</label>
                    <select
                      value={form[field.key] ?? defaultValueForField(field)}
                      onChange={e => setForm(prev => ({
                        ...prev,
                        ...selectFieldPatch(field, e.target.value, prev),
                      }))}
                      className="form-input"
                    >
                      {(field.key === "type" && allowedTypeValues?.length
                        ? opts.filter((option) => allowedTypeValues.includes(option.value))
                        : opts
                      ).map(o => <option key={o.value} value={o.value}>{optionLabel(t, o)}</option>)}
                    </select>
                  </div>
                );
              })}
            </div>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => { setExpanded(false); setError(""); initForm(); }}
                className="secondary-button h-9 px-4"
              >
                {t("common.cancel")}
              </button>
              <button
                type="submit"
                disabled={saving || !(form.name?.trim())}
                className="primary-button h-9"
              >
                {saving ? t("entityForm.saving") : t("entityForm.create")}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Nested creation modals */}
      {nestedEntityType && (
        <EntityCreateForm
          mode="compact"
          entityType={nestedEntityType}
          open={nestedOpen}
          onClose={() => { setNestedOpen(false); setNestedEntityType(null); }}
          onCreated={handleNestedCreated}
          defaultType={nestedInstitutionDefaultType()}
          allowedInstitutionTypes={nestedInstitutionAllowedTypes()}
          // 往来对象不能是「常用商户」（用户定版）
          allowedCounterpartyTypes={nestedEntityType === "counterparty" ? ["person", "organization"] : undefined}
        />
      )}
    </>
  );
}

/* ---- Backward-compatible alias ---- */
export const NestedAddModal = EntityCreateForm;
