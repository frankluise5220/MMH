"use client";
import { ModalLayer } from "@/components/ModalLayer";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
/** 记账弹窗整窗外壳：宽度/标题栏/表单/FT 页签卡片/固定页脚/高度锁定统一由它负责。 */
import { EntryModalShell } from "@/components/EntryModalShell";
import { EntryConvertHeaderAction } from "@/components/EntryConvertHeaderAction";

import { Repeat, X } from "lucide-react";
import { DateStepper } from "./DateStepper";
import { CalcInput } from "./CalcInput";
import { ClearableNoteField } from "./ClearableNoteField";
import { SmartSelect, type SmartSelectOption } from "./SmartSelect";
import { useAccountSSFilter } from "./accountSSFilter";
import { NestedAddModal } from "./EntityCreateForm";
import { kindLabel } from "@/lib/account-kinds";
import { buildAccountDisplayOption } from "@/lib/account-display";
import { formatAmountDraft, formatMoneyLoose as formatMoney } from "@/lib/format";
import { dispatchFinanceDataChanged } from "@/lib/client/refresh";
import { runBackgroundCommit } from "@/lib/client/background-commit";
import { showToast } from "@/lib/client/confirm-dialog";
import { isEntryConversionRequest } from "@/lib/client/entry-conversion";
import { fetchSettingsAccountData } from "@/lib/client/settingsCache";
import { useSettingsDataVersion } from "@/lib/client/use-settings-data-version";
import { useI18n } from "@/lib/i18n";
import { readAccountDisplaySettings } from "@/lib/client/account-display-settings";
import { todayDateLocalYmd } from "@/lib/date-utils";
import {
  getInsuranceAction,
  getInsuranceAllowedActions,
  isInsuranceCashInAction,
  type InsuranceAction,
} from "@/lib/insurance/transaction";

type InsuranceFormSubtype = "buy" | InsuranceAction;

const ALL_INSURANCE_FORM_SUBTYPES: InsuranceFormSubtype[] = [
  "buy",
  "premium",
  "renewal",
  "additional_premium",
  "refund",
  "dividend",
  "maturity",
];

const INSURANCE_FORM_TABS: { id: InsuranceFormSubtype; labelKey: string }[] = [
  { id: "buy", labelKey: "insuranceFormModal.buy" },
  { id: "premium", labelKey: "insuranceFormModal.renewal" },
  { id: "renewal", labelKey: "insuranceFormModal.renewalPolicy" },
  { id: "additional_premium", labelKey: "insuranceFormModal.additionalPremium" },
  { id: "refund", labelKey: "insuranceFormModal.redeem" },
  { id: "dividend", labelKey: "insuranceFormModal.dividend" },
  { id: "maturity", labelKey: "insuranceFormModal.maturity" },
];

function isCashInSubtype(subtype: InsuranceFormSubtype) {
  return subtype !== "buy" && isInsuranceCashInAction(subtype);
}

type Entry = {
  id?: string;
  transactionId?: string;
  date: string;
  amount: number;
  note?: string | null;
  fundName?: string | null;
  fundProductType?: string | null;
  fundSubtype?: string | null;
  accountId?: string | null;
  toAccountId?: string | null;
  toAccountName?: string | null;
  source?: string | null;
  insuranceProductId?: string | null;
  insuranceAction?: string | null;
  fundArrivalDate?: string | null;
};

type NestedFieldData = Record<string, Array<{ id: string; name: string; type?: string }>>;

type InsuranceProductOption = {
  id: string;
  label: string;
  subLabel?: string;
  isMaster?: boolean;
  productMasterId?: string | null;
  accountId: string;
  accountLabel?: string;
  ownerGroupId?: string | null;
  ownerGroupName?: string | null;
  institutionId?: string | null;
  institutionName?: string | null;
  institutionShortName?: string | null;
  policyNo?: string | null;
  productType?: string | null;
  accountingType?: string | null;
  policyholderPersonId?: string | null;
  policyholderPersonName?: string | null;
  insuredPersonId?: string | null;
  insuredPersonName?: string | null;
  insuredUserId?: string | null;
  insuredUserName?: string | null;
  beneficiaryName?: string | null;
  premiumMode?: string | null;
  premiumFrequencyMonths?: number | null;
  premiumAmount?: number | null;
  paymentTermYears?: number | null;
  coverageTermYears?: number | null;
  coverageAmount?: number | null;
  status?: string | null;
  startDate?: string | null;
  effectiveDate?: string | null;
  maturityDate?: string | null;
  cashValueEnabled?: boolean | null;
  note?: string | null;
};

type OptionItem = {
  id: string;
  label: string;
  subLabel?: string;
};

type AccountMeta = {
  id: string;
  name: string;
  kind?: string | null;
  label: string;
  groupId?: string | null;
  groupName?: string | null;
  institutionId?: string | null;
  institutionName?: string | null;
  institutionShortName?: string | null;
};

type InsuranceSubmitOptions = {
  createPremiumPlan: boolean;
  backfillPastRecords: boolean;
};

type InternalAccountRow = {
  id: string;
  name: string;
  kind?: string | null;
  numberMasked?: string | null;
  groupId?: string | null;
  investProductType?: string | null;
  Institution?: { name?: string | null; shortName?: string | null } | null;
  AccountGroup?: { id?: string | null; name?: string | null } | null;
};


const PRODUCT_TYPE_OPTIONS = [
  { value: "savings", labelKey: "insuranceProduct.type.savings" },
  { value: "dividend", labelKey: "insuranceProduct.type.dividend" },
  { value: "annuity", labelKey: "insuranceProduct.type.annuity" },
  { value: "universal", labelKey: "insuranceProduct.type.universal" },
  { value: "investment_linked", labelKey: "insuranceProduct.type.investment_linked" },
  { value: "critical_illness", labelKey: "insuranceProduct.type.critical_illness" },
  { value: "medical", labelKey: "insuranceProduct.type.medical" },
  { value: "accident", labelKey: "insuranceProduct.type.accident" },
  { value: "term_life", labelKey: "insuranceProduct.type.term_life" },
  { value: "whole_life", labelKey: "insuranceProduct.type.whole_life" },
  { value: "other", labelKey: "insuranceProduct.type.other" },
] as const;

const PAYMENT_MODE_OPTIONS = [
  { value: 1, labelKey: "insuranceShell.frequency.monthly" },
  { value: 12, labelKey: "insuranceFormModal.payMode.annual" },
  { value: 999999, labelKey: "insuranceShell.frequency.single" },
] as const;

const PRODUCT_ACCOUNTING_TYPE: Record<string, "asset" | "protection" | "hybrid"> = {
  savings: "asset",
  dividend: "asset",
  annuity: "asset",
  universal: "asset",
  investment_linked: "asset",
  critical_illness: "protection",
  medical: "protection",
  accident: "protection",
  term_life: "protection",
  whole_life: "hybrid",
  other: "asset",
};

function productTypeLabel(t: (key: string) => string, type?: string | null) {
  const labelKey = PRODUCT_TYPE_OPTIONS.find((item) => item.value === type)?.labelKey;
  return labelKey ? t(labelKey) : t("insuranceFormModal.insurance");
}


function parseOptionalNumber(input: string) {
  const trimmed = String(input ?? "").trim();
  if (!trimmed) return null;
  const value = Number(trimmed.replace(/,/g, ""));
  return Number.isFinite(value) ? value : null;
}

function inferPremiumMode(frequencyMonths: number | null) {
  if (frequencyMonths === 999999) return "single";
  if (frequencyMonths && frequencyMonths > 0) return "recurring";
  return null;
}

function parseDateOnly(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatDateOnly(date: Date) {
  return date.toISOString().slice(0, 10);
}


function addMonthsKeepingAnchorDay(date: Date, months: number, anchorDay?: number | null) {
  const interval = Number.isFinite(months) && months > 0 ? months : 12;
  const source = parseDateOnly(formatDateOnly(date)) ?? date;
  const targetMonth = source.getUTCMonth() + interval;
  const targetYear = source.getUTCFullYear() + Math.floor(targetMonth / 12);
  const normalizedMonth = ((targetMonth % 12) + 12) % 12;
  const maxDay = new Date(Date.UTC(targetYear, normalizedMonth + 1, 0)).getUTCDate();
  const targetDay = Math.min(anchorDay && anchorDay >= 1 ? anchorDay : source.getUTCDate(), maxDay);
  return new Date(Date.UTC(targetYear, normalizedMonth, targetDay));
}

function buildPremiumDueDates(startDate: Date, endDate: Date, frequencyMonths: number, totalRuns: number) {
  const dates: string[] = [];
  const anchorDay = startDate.getUTCDate();
  let current = parseDateOnly(formatDateOnly(startDate));
  let guard = 0;
  while (current && current <= endDate && dates.length < totalRuns) {
    dates.push(formatDateOnly(current));
    current = addMonthsKeepingAnchorDay(current, frequencyMonths, anchorDay);
    guard++;
    if (guard > 1200) break;
  }
  return dates;
}

function latestPremiumDueDate(startDate: Date, endDate: Date, frequencyMonths: number, totalRuns: number) {
  const dueDates = buildPremiumDueDates(startDate, endDate, frequencyMonths, totalRuns);
  return dueDates.length > 0 ? dueDates[dueDates.length - 1] : null;
}

function valueFromRecord(item: Record<string, unknown>, key: string) {
  const value = item[key];
  return value == null ? "" : String(value);
}

function nullableStringFromRecord(item: Record<string, unknown>, key: string) {
  const value = valueFromRecord(item, key).trim();
  return value || null;
}

function nullableNumberFromRecord(item: Record<string, unknown>, key: string) {
  const value = item[key];
  return value == null ? null : Number(value);
}

function mapInsuranceProduct(item: Record<string, unknown>, t: (key: string) => string): InsuranceProductOption {
  return {
    id: valueFromRecord(item, "id"),
    label: valueFromRecord(item, "name"),
    // 产品的机构信息是独立主体 → 全称（账户标签里才用简称）。
    subLabel: [valueFromRecord(item, "institutionName") || valueFromRecord(item, "institutionShortName"), productTypeLabel(t, nullableStringFromRecord(item, "productType"))].filter(Boolean).join(" · "),
    productMasterId: nullableStringFromRecord(item, "productMasterId"),
    accountId: valueFromRecord(item, "accountId"),
    accountLabel: valueFromRecord(item, "accountName"),
    ownerGroupId: nullableStringFromRecord(item, "ownerGroupId"),
    ownerGroupName: nullableStringFromRecord(item, "ownerGroupName"),
    institutionId: nullableStringFromRecord(item, "institutionId"),
    institutionName: nullableStringFromRecord(item, "institutionName"),
    institutionShortName: nullableStringFromRecord(item, "institutionShortName"),
    policyNo: nullableStringFromRecord(item, "policyNo"),
    productType: nullableStringFromRecord(item, "productType"),
    accountingType: nullableStringFromRecord(item, "accountingType"),
    policyholderPersonId: nullableStringFromRecord(item, "policyholderPersonId"),
    policyholderPersonName: nullableStringFromRecord(item, "policyholderPersonName"),
    insuredPersonId: nullableStringFromRecord(item, "insuredPersonId"),
    insuredPersonName: nullableStringFromRecord(item, "insuredPersonName"),
    insuredUserId: nullableStringFromRecord(item, "insuredUserId"),
    insuredUserName: nullableStringFromRecord(item, "insuredUserName"),
    beneficiaryName: nullableStringFromRecord(item, "beneficiaryName"),
    premiumMode: nullableStringFromRecord(item, "premiumMode"),
    premiumFrequencyMonths: nullableNumberFromRecord(item, "premiumFrequencyMonths"),
    premiumAmount: nullableNumberFromRecord(item, "premiumAmount"),
    paymentTermYears: nullableNumberFromRecord(item, "paymentTermYears"),
    coverageTermYears: nullableNumberFromRecord(item, "coverageTermYears"),
    coverageAmount: nullableNumberFromRecord(item, "coverageAmount"),
    status: nullableStringFromRecord(item, "status"),
    startDate: nullableStringFromRecord(item, "startDate"),
    effectiveDate: nullableStringFromRecord(item, "effectiveDate"),
    maturityDate: nullableStringFromRecord(item, "maturityDate"),
    cashValueEnabled: item.cashValueEnabled != null ? Boolean(item.cashValueEnabled) : null,
    note: nullableStringFromRecord(item, "note"),
  };
}

function mapInsuranceProductMaster(item: Record<string, unknown>, t: (key: string) => string): InsuranceProductOption {
  const id = valueFromRecord(item, "id");
  return {
    id,
    isMaster: true,
    productMasterId: id,
    label: valueFromRecord(item, "name"),
    // 产品的机构信息是独立主体 → 全称（账户标签里才用简称）。
    subLabel: [valueFromRecord(item, "institutionName") || valueFromRecord(item, "institutionShortName"), productTypeLabel(t, nullableStringFromRecord(item, "productType"))].filter(Boolean).join(" · "),
    accountId: "",
    institutionId: nullableStringFromRecord(item, "institutionId"),
    institutionName: nullableStringFromRecord(item, "institutionName"),
    institutionShortName: nullableStringFromRecord(item, "institutionShortName"),
    productType: nullableStringFromRecord(item, "productType"),
    accountingType: nullableStringFromRecord(item, "accountingType"),
    status: nullableStringFromRecord(item, "status"),
    note: nullableStringFromRecord(item, "note"),
  };
}

/** 这张保单/产品是否允许当前页签的动作（判定口径与 `getInsuranceAllowedActions` 一致，只看产品类型）。 */
function optionSupportsSubtype(option: InsuranceProductOption, subtype: InsuranceFormSubtype) {
  const allowed = getInsuranceAllowedActions({
    productType: option.productType,
    accountingType: option.accountingType,
    cashValueEnabled: option.cashValueEnabled,
  }) as InsuranceFormSubtype[];
  return allowed.includes(subtype);
}

export function InsuranceFormModal({
  mode = "create",
  accountId: defaultAccountId,
  entry,
  cashAccounts = [],
  cashAccountSSOptions,
  nestedFieldData,
  embedded = false,
}: {
  mode?: "create" | "edit";
  accountId: string;
  entry?: Entry;
  cashAccounts?: { id: string; label: string; icon?: string; subLabel?: string }[];
  cashAccountSSOptions?: SmartSelectOption[];
  nestedFieldData?: NestedFieldData;
  /** 嵌入统一「期初建账」窗口：不画自己的整窗外壳，直接以「期初建账」口径打开表单。 */
  embedded?: boolean;
}) {
  const today = todayDateLocalYmd();
  const { t } = useI18n();

  const initInsuranceAction: InsuranceFormSubtype =
    mode === "edit" && entry
      ? getInsuranceAction({
          source: "insurance",
          insuranceAction: entry.insuranceAction ?? null,
          fundSubtype: entry.fundSubtype ?? null,
        })
      : "buy";
  const initIsCashIn = initInsuranceAction !== "buy" && isInsuranceCashInAction(initInsuranceAction);
  const initAmount = mode === "edit" && entry ? formatAmountDraft(Math.abs(entry.amount)) : "";
  const initDate = mode === "edit" && entry?.date ? entry.date.slice(0, 10) : today;
  const initArrivalDate = mode === "edit" && entry?.fundArrivalDate ? entry.fundArrivalDate.slice(0, 10) : initDate;
  const initMemo = mode === "edit" && entry?.note ? entry.note : "";
  const initCashAccountId =
    mode === "edit" && entry
      ? (initIsCashIn ? (entry.toAccountId ?? "") : (entry.accountId ?? ""))
      : "";

  const [open, setOpen] = useState(false);
  const [subtype, setSubtype] = useState<InsuranceFormSubtype>(initInsuranceAction);
  const [date, setDate] = useState(initDate);
  const [arrivalDate, setArrivalDate] = useState(initArrivalDate);
  const arrivalDateTouchedRef = useRef(mode === "edit");
  const [amount, setAmount] = useState(initAmount);
  // 后台写库期间用户可能已经填下一笔：失败回调靠这个 ref 判断表单是否还停在刚清空的下一笔。
  const amountValueRef = useRef(amount);
  amountValueRef.current = amount;
  const [cashAccountId, setCashAccountId] = useState(initCashAccountId);
  const [openingMode, setOpeningMode] = useState(false);
  const [memo, setMemo] = useState(initMemo);
  const [requestId, setRequestId] = useState<string | null>(null);
  /** 本次新建来自「转换交易」：保存后要删原记录，因此不提供「保存并再记一笔」。 */
  const [conversionEntry, setConversionEntry] = useState(false);
  const [editEntryId, setEditEntryId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const [insuranceProductId, setInsuranceProductId] = useState(mode === "edit" ? (entry?.insuranceProductId ?? "") : "");
  /** 打开窗口时当前选中的保单 id：无论切到哪个页签都默认选中它。 */
  const [preferredPolicyId, setPreferredPolicyId] = useState("");
  const [productType, setProductType] = useState("savings");
  const [policyNo, setPolicyNo] = useState("");
  const [policyholderPersonId, setPolicyholderPersonId] = useState("");
  const [insuredPersonId, setInsuredPersonId] = useState("");
  const [beneficiaryPersonId, setBeneficiaryPersonId] = useState("");
  const [premiumFrequencyMonths, setPremiumFrequencyMonths] = useState("12");
  const isSinglePayment = premiumFrequencyMonths === "999999";
  const [productStartDateTouched, setProductStartDateTouched] = useState(false);
  const [productStartDate, setProductStartDate] = useState(initDate);
  const [paymentTermYears, setPaymentTermYears] = useState("");
  const [coverageTermYears, setCoverageTermYears] = useState("");
  const [coverageAmount, setCoverageAmount] = useState("");
  const [lastAppliedProductId, setLastAppliedProductId] = useState<string>("");
  const [showNewProductModal, setShowNewProductModal] = useState(false);
  const [newProductInstitutionId, setNewProductInstitutionId] = useState("");
  const [newProductName, setNewProductName] = useState("");
  const [newProductLookupCandidates, setNewProductLookupCandidates] = useState<
    Array<{
      id: string;
      name: string;
      institutionName?: string | null;
      productType?: string | null;
      accountingType?: string | null;
      status?: string | null;
    }>
  >([]);
  const [newProductSelectedCandidate, setNewProductSelectedCandidate] = useState(-1);
  const [newProductLookupLoading, setNewProductLookupLoading] = useState(false);
  const [newProductLookupError, setNewProductLookupError] = useState("");
  const [newProductSaving, setNewProductSaving] = useState(false);
  const [showConfirmDialog, setShowConfirmDialog] = useState(false);
  const [pendingPlanData, setPendingPlanData] = useState<{
    totalRuns: number;
    historyCount: number;
    dueCount: number;
    amount: number;
    planStartDate: string;
    currentRecordDate: string;
    frequencyLabel: string;
  } | null>(null);
  const [confirmBatchGenerate, setConfirmBatchGenerate] = useState(false);

  const [cashAccountList, setCashAccountList] = useState(cashAccounts);
  const [localCashSSOpts, setLocalCashSSOpts] = useState(cashAccountSSOptions);
  const [insuranceProductOptions, setInsuranceProductOptions] = useState<InsuranceProductOption[]>([]);
  const [institutionOptions, setInstitutionOptions] = useState<OptionItem[]>([]);
  const [familyMemberOptions, setFamilyMemberOptions] = useState<OptionItem[]>([]);
  const [accountMetaById, setAccountMetaById] = useState<Record<string, AccountMeta>>({});
  const [nestedEntityType, setNestedEntityType] = useState<"cash-account" | "family-member" | null>(null);
  // Local copy of nested option data so newly created institutions/groups persist
  // across account-dialog instances within this modal.
  const [localNestedFieldData, setLocalNestedFieldData] = useState<NestedFieldData | undefined>(nestedFieldData);

  // Keep local nested option data in sync when the server-provided prop changes.
  useEffect(() => {
    if (nestedFieldData) setLocalNestedFieldData(nestedFieldData);
  }, [nestedFieldData]);

  const selectedInsuranceProduct = useMemo(
    () => insuranceProductOptions.find((item) => item.id === insuranceProductId) ?? null,
    [insuranceProductId, insuranceProductOptions],
  );

  /** 操作页签：新建时全部常驻（能否执行由保单下拉过滤约束）；编辑旧流水时保留原动作页签。 */
  const allowedSubtypes = useMemo<InsuranceFormSubtype[]>(() => {
    if (mode !== "edit") return ALL_INSURANCE_FORM_SUBTYPES;
    if (!selectedInsuranceProduct) return ALL_INSURANCE_FORM_SUBTYPES;
    const allowed = getInsuranceAllowedActions({
      productType: selectedInsuranceProduct.productType,
      accountingType: selectedInsuranceProduct.accountingType,
      cashValueEnabled: selectedInsuranceProduct.cashValueEnabled,
    }) as InsuranceFormSubtype[];
    if (!allowed.includes(initInsuranceAction)) {
      return [...allowed, initInsuranceAction];
    }
    return allowed;
  }, [mode, selectedInsuranceProduct, initInsuranceAction]);

  // 当前保单不支持所在页签的动作时（切换页签/打开时带入的保单不匹配），清空或换成打开时带入的那张保单；不自动改页签。
  useEffect(() => {
    if (!open || mode === "edit" || subtype === "buy" || !selectedInsuranceProduct) return;
    if (optionSupportsSubtype(selectedInsuranceProduct, subtype)) return;
    const preferredOption = insuranceProductOptions.find(
      (item) => !item.isMaster && item.id === preferredPolicyId,
    );
    setInsuranceProductId(
      preferredOption && optionSupportsSubtype(preferredOption, subtype) ? preferredOption.id : "",
    );
  }, [open, mode, subtype, selectedInsuranceProduct, insuranceProductOptions, preferredPolicyId]);

  // 当前选中的保单：非投保页签直接选中它；投保页签选中它所属的产品库条目。
  useEffect(() => {
    if (!open || !preferredPolicyId) return;
    if (insuranceProductOptions.length === 0) return;
    if (subtype === "buy") {
      const currentOption = insuranceProductOptions.find((item) => item.id === insuranceProductId);
      if (currentOption?.isMaster) return;
      const policyOption = insuranceProductOptions.find((item) => item.id === preferredPolicyId);
      const masterId = policyOption?.productMasterId ?? "";
      if (
        masterId &&
        insuranceProductOptions.some((item) => item.isMaster && item.id === masterId)
      ) {
        setInsuranceProductId(masterId);
      }
      return;
    }
    if (insuranceProductOptions.some((item) => !item.isMaster && item.id === insuranceProductId)) {
      return;
    }
    const preferredOption = insuranceProductOptions.find(
      (item) => !item.isMaster && item.id === preferredPolicyId,
    );
    const preferredIsValid =
      !!preferredOption && (mode === "edit" || optionSupportsSubtype(preferredOption, subtype));
    setInsuranceProductId(preferredIsValid ? preferredPolicyId : "");
  }, [open, preferredPolicyId, subtype, insuranceProductOptions, insuranceProductId, mode]);

  const selectedPolicyholder = useMemo(
    () => familyMemberOptions.find((item) => item.id === policyholderPersonId) ?? null,
    [familyMemberOptions, policyholderPersonId],
  );
  const selectedPolicyholderName = selectedPolicyholder?.label.trim() ?? "";
  const selectedOwnerGroupId = useMemo(() => {
    if (!selectedPolicyholderName) return "";
    const matchedAccount = Object.values(accountMetaById).find(
      (account) => account.groupName?.trim() === selectedPolicyholderName,
    );
    return matchedAccount?.groupId ?? "";
  }, [accountMetaById, selectedPolicyholderName]);

  async function handleNewProductLookup() {
    const productName = newProductName.trim();
    const institutionId = newProductInstitutionId.trim();
    if (!productName || !institutionId) return;

    const institutionName = institutionOptions.find((item) => item.id === institutionId)?.label.trim() ?? "";
    setNewProductLookupLoading(true);
    setNewProductLookupError("");
    try {
      const params = new URLSearchParams({ name: productName });
      if (institutionName) params.set("institutionName", institutionName);
      const response = await fetch(`/api/v1/insurance-products/lookup?${params.toString()}`, {
        cache: "no-store",
      });
      const data = (await response.json().catch(() => null)) as
        | {
            ok?: boolean;
            error?: string;
            data?: { candidates?: Array<{ name?: string; institutionName?: string | null; productType?: string | null; status?: string | null; source?: string; url?: string | null; confidence?: "low" | "medium" | "high"; reason?: string }> };
          }
        | null;
      if (!response.ok || !data?.ok) {
        throw new Error(data?.error || t("insuranceFormModal.alert.lookupFailed"));
      }
      const candidates = data.data?.candidates ?? [];
      setNewProductLookupCandidates(
        candidates.map((candidate) => ({
          id: `${candidate.name ?? ""}__${candidate.institutionName ?? ""}__${candidate.source ?? ""}`,
          name: candidate.name ?? "",
          institutionName: candidate.institutionName ?? null,
          productType: candidate.productType ?? null,
          accountingType: null,
          status: candidate.status ?? null,
        })),
      );
      setNewProductSelectedCandidate(candidates.length > 0 ? 0 : -1);
    } catch (error) {
      setNewProductLookupCandidates([]);
      setNewProductSelectedCandidate(-1);
      setNewProductLookupError(error instanceof Error ? error.message : t("insuranceFormModal.alert.lookupFailed"));
    } finally {
      setNewProductLookupLoading(false);
    }
  }

  async function handleCreateProductMaster() {
    const productName = newProductName.trim();
    const institutionId = newProductInstitutionId.trim();
    if (!productName || !institutionId || newProductSaving) return;

    const selectedCandidate = newProductLookupCandidates[newProductSelectedCandidate] ?? null;
    setNewProductSaving(true);
    try {
      const nextProductType = selectedCandidate?.productType ?? "other";
      const response = await fetch("/api/v1/insurance-products", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          institutionId,
          name: productName,
          shortName: selectedCandidate?.name ?? null,
          productType: nextProductType,
          accountingType:
            selectedCandidate?.accountingType ?? PRODUCT_ACCOUNTING_TYPE[nextProductType] ?? "asset",
          currency: "CNY",
          note: selectedCandidate?.status ?? null,
          mode: "master",
        }),
      });
      const data = (await response.json().catch(() => null)) as
        | { ok?: boolean; error?: string; productMaster?: Record<string, unknown> }
        | null;
      if (!response.ok || !data?.ok || !data.productMaster) {
        throw new Error(data?.error || t("txForm.createFailed"));
      }
      const nextOption = mapInsuranceProductMaster(data.productMaster, t);
      setInsuranceProductOptions((prev) => [
        ...prev.filter((item) => item.id !== nextOption.id),
        nextOption,
      ]);
      setInsuranceProductId(nextOption.id);
      setShowNewProductModal(false);
      setNewProductInstitutionId("");
      setNewProductName("");
      setNewProductLookupCandidates([]);
      setNewProductSelectedCandidate(-1);
      setNewProductLookupError("");
    } catch (error) {
      setNewProductLookupError(error instanceof Error ? error.message : t("txForm.createFailed"));
    } finally {
      setNewProductSaving(false);
    }
  }

  function handleCancelConfirm() {
    setShowConfirmDialog(false);
    setPendingPlanData(null);
    setConfirmBatchGenerate(false);
  }

  function getPremiumRecordDate() {
    const start = parseDateOnly(productStartDate);
    if (!start) return date;

    const frequencyMonths = parseOptionalNumber(premiumFrequencyMonths);
    if (!frequencyMonths || frequencyMonths >= 999999) return formatDateOnly(start);

    const termYears = parseOptionalNumber(paymentTermYears);
    const todayDate = parseDateOnly(today);
    if (!termYears || !todayDate) return formatDateOnly(start);

    const totalRuns = Math.ceil((termYears * 12) / frequencyMonths);
    return latestPremiumDueDate(start, todayDate, frequencyMonths, totalRuns) ?? formatDateOnly(start);
  }

  function getPremiumPlanPreview() {
    const frequencyMonths = parseOptionalNumber(premiumFrequencyMonths);
    const termYears = parseOptionalNumber(paymentTermYears);
    const amountValue = parseOptionalNumber(amount);
    const start = parseDateOnly(productStartDate);
    const currentEntryDate = parseDateOnly(getPremiumRecordDate());
    const todayDate = parseDateOnly(today);
    if (
      !frequencyMonths ||
      frequencyMonths >= 999999 ||
      !termYears ||
      !amountValue ||
      !start ||
      !currentEntryDate ||
      !todayDate
    ) {
      return null;
    }
    const totalRuns = Math.ceil((termYears * 12) / frequencyMonths);
    if (totalRuns <= 1) return null;
    const dueDates = buildPremiumDueDates(start, todayDate, frequencyMonths, totalRuns);
    const currentEntryDateText = formatDateOnly(currentEntryDate);
    const historyCount = dueDates.filter((item) => item < currentEntryDateText).length;
    const dueCount = dueDates.filter((item) => item <= currentEntryDateText).length;
    return {
      totalRuns,
      historyCount,
      dueCount,
      amount: amountValue,
      planStartDate: formatDateOnly(start),
      currentRecordDate: formatDateOnly(currentEntryDate),
      frequencyLabel: frequencyMonths === 1
        ? t("insuranceShell.frequency.monthly")
        : frequencyMonths === 12
          ? t("insuranceShell.frequency.annual")
          : t("insuranceFormModal.frequencyMonths", { months: frequencyMonths }),
    };
  }

  function handleConfirmPlanAndBatch() {
    setShowConfirmDialog(false);
    setPendingPlanData(null);
    void submitInsurance({
      createPremiumPlan: true,
      backfillPastRecords: confirmBatchGenerate,
    });
  }

  const {
    ownerFilterLabel: cashOwnerFilterLabel,
    cycleOwnerFilter: cycleCashOwnerFilter,
    filteredOptions: cashFiltered,
  } = useAccountSSFilter(localCashSSOpts);

  const cashOwnerCycleButton = localCashSSOpts?.some((option) => option.isHeader) ? (
    <button
      type="button"
      onClick={cycleCashOwnerFilter}
      title={t("insuranceFormModal.ownerFilterTitle", { label: cashOwnerFilterLabel })}
      aria-label={t("insuranceFormModal.cycleOwnerAria", { label: cashOwnerFilterLabel })}
      className="secondary-button !px-0 h-7 w-7 shrink-0 text-slate-500"
    >
      <Repeat className="h-3.5 w-3.5" />
    </button>
  ) : undefined;

  const filteredInsuranceProductOptions = useMemo<SmartSelectOption[]>(() => {
    return insuranceProductOptions
      .filter((item) => {
        if (subtype === "buy") {
          if (!item.isMaster) return false;
        } else {
          if (item.isMaster) return false;
          // 新建时只列出支持当前动作页签的保单，避免切到做不了这个动作的保单。
          if (mode !== "edit" && !optionSupportsSubtype(item, subtype)) return false;
          if (
            selectedOwnerGroupId &&
            item.ownerGroupId !== selectedOwnerGroupId &&
            item.id !== insuranceProductId
          ) {
            return false;
          }
        }
        return true;
      })
      .map((item) => ({
        id: item.id,
        label: item.label,
        subLabel: item.subLabel,
      }));
  }, [insuranceProductOptions, insuranceProductId, selectedOwnerGroupId, subtype, mode]);

  function resetForm(defaults?: {
    requestId?: string | null;
    defaultSubtype?: string;
    defaultCashAccountId?: string;
    defaultInsuranceAccountId?: string;
    defaultInsuranceProductId?: string;
    defaultDate?: string;
    defaultAmount?: string;
    opening?: boolean;
  }) {
    const presetDate = defaults?.defaultDate && /^\d{4}-\d{2}-\d{2}$/.test(defaults.defaultDate) ? defaults.defaultDate : today;
    const isOpening = Boolean(defaults?.opening);
    setOpeningMode(isOpening);
    // 转换「流入交易」：同一笔钱进来对应的是退保页签，不是缴费。
    const requestedSubtype = isOpening
      ? "buy"
      : defaults?.defaultSubtype === "redeem" ? "refund" : defaults?.defaultSubtype;
    const nextSubtype = ALL_INSURANCE_FORM_SUBTYPES.includes(requestedSubtype as InsuranceFormSubtype)
      ? (requestedSubtype as InsuranceFormSubtype)
      : "buy";
    setSubtype(nextSubtype);
    setDate(presetDate);
    setArrivalDate(presetDate);
    arrivalDateTouchedRef.current = false;
    setAmount(defaults?.defaultAmount ?? "");
    setCashAccountId(isOpening ? "" : (defaults?.defaultCashAccountId ?? ""));
    setMemo("");
    setRequestId(defaults?.requestId ?? null);
    setConversionEntry(isEntryConversionRequest(defaults?.requestId));
    setEditEntryId(null);
    const preferredId = defaults?.defaultInsuranceProductId ?? "";
    setPreferredPolicyId(preferredId);
    setInsuranceProductId(preferredId && nextSubtype !== "buy" ? preferredId : "");
    setProductType("savings");
    setPolicyNo("");
    setPolicyholderPersonId("");
    setInsuredPersonId("");
    setBeneficiaryPersonId("");
    setPremiumFrequencyMonths("12");
    setProductStartDateTouched(false);
    setProductStartDate(today);
    setPaymentTermYears("");
    setCoverageTermYears("");
    setCoverageAmount("");
    setLastAppliedProductId("");
    setShowConfirmDialog(false);
    setPendingPlanData(null);
    setConfirmBatchGenerate(false);
  }

  /**
   * 保存并再记一笔：保单/产品、账户、日期保留（保单生效日不能自动改），
   * 金额、保单号、备注清空，让用户看得出这是新的一笔。
   */
  function resetAfterKeepAdding() {
    setAmount("");
    setPolicyNo("");
    setMemo("");
    setRequestId(null);
    setConversionEntry(false);
  }

  /** 在 resetAfterKeepAdding 清空表单之前抓一份「这一笔」的草稿，后台保存失败时填回。 */
  function captureKeepAddingDraft() {
    return { amount, policyNo, memo, requestId, conversionEntry };
  }

  /** 后台保存失败且用户还没开始填下一笔时，把上一笔草稿填回表单。 */
  function restoreKeepAddingDraft(snapshot: ReturnType<typeof captureKeepAddingDraft>) {
    setAmount(snapshot.amount);
    setPolicyNo(snapshot.policyNo);
    setMemo(snapshot.memo);
    setRequestId(snapshot.requestId);
    setConversionEntry(snapshot.conversionEntry);
  }

  useEffect(() => setCashAccountList(cashAccounts), [cashAccounts]);
  useEffect(() => setLocalCashSSOpts(cashAccountSSOptions), [cashAccountSSOptions]);

  function changeDate(nextDate: string) {
    setDate(nextDate);
    if (mode === "create" && isCashInSubtype(subtype) && !arrivalDateTouchedRef.current) {
      setArrivalDate(nextDate);
    }
  }

  function changeArrivalDate(nextDate: string) {
    arrivalDateTouchedRef.current = true;
    setArrivalDate(nextDate);
  }
  // The modal is mounted for the whole session, so option lists must refetch
  // whenever accounts / institutions / counterparties change.
  const settingsVersion = useSettingsDataVersion("accounts");

  useEffect(() => {
    let cancelled = false;

    async function loadInsuranceOptions() {
      try {
        const accountsData = await fetchSettingsAccountData().catch(() => null);
        if (cancelled || !accountsData) return;

        const institutions = Array.isArray(accountsData.institutions) ? accountsData.institutions : [];
        const accounts = (Array.isArray(accountsData.accounts) ? accountsData.accounts : []) as InternalAccountRow[];
        const nextFamilyMembers = institutions
          .filter((item) => item.type === "family_member")
          .map((item) => ({
            id: item.id,
            label: item.name,
            subLabel: t("institution.type.family_member"),
          }));
        const nextInstitutions = institutions
          .filter((item) => item.type === "insurance")
          // 机构下拉展示全称；简称只用于账户标签，不再作为副标签重复。
          .map((item) => ({
            id: item.id,
            label: item.name,
            subLabel: t("institution.type.insurance"),
          }));
        setFamilyMemberOptions(nextFamilyMembers);
        setInstitutionOptions(nextInstitutions);
        setAccountMetaById(() => {
          const nextMeta: Record<string, AccountMeta> = {};
          for (const item of accounts) {
            const display = buildAccountDisplayOption({
              id: item.id,
              name: item.name,
              kind: item.kind ?? "other",
              numberMasked: item.numberMasked ?? null,
              groupId: item.groupId ?? item.AccountGroup?.id ?? null,
              investProductType: item.investProductType ?? null,
              Institution: item.Institution
                ? {
                    name: item.Institution.name ?? null,
                    shortName: item.Institution.shortName ?? null,
                  }
                : null,
              AccountGroup: item.AccountGroup?.id
                ? {
                    id: item.AccountGroup.id,
                    name: item.AccountGroup.name ?? null,
                  }
                : null,
            }, undefined, readAccountDisplaySettings());
            nextMeta[item.id] = {
              id: item.id,
              name: item.name,
              label: display.selectorLabel || display.label,
              kind: item.kind,
              groupId: item.groupId ?? item.AccountGroup?.id ?? null,
              groupName: item.AccountGroup?.name ?? null,
            };
          }
          return nextMeta;
        });
      } catch {
        if (!cancelled) {
          setFamilyMemberOptions([]);
          setInstitutionOptions([]);
        }
      }
    }

    void loadInsuranceOptions();
    return () => {
      cancelled = true;
    };
  }, [settingsVersion]);

  useEffect(() => {
    let cancelled = false;

    async function loadInsuranceProducts() {
      try {
        const response = await fetch("/api/v1/insurance-products?includeMasters=1", { cache: "no-store" });
        const data = (await response.json().catch(() => null)) as
          | {
              ok?: boolean;
              products?: Array<Record<string, unknown>>;
              masters?: Array<Record<string, unknown>>;
            }
          | null;
        if (cancelled || !response.ok || !data?.ok) return;
        const nextOptions = [
          ...(Array.isArray(data.products) ? data.products.map((item) => mapInsuranceProduct(item, t)) : []),
          ...(Array.isArray(data.masters) ? data.masters.map((item) => mapInsuranceProductMaster(item, t)) : []),
        ];
        setInsuranceProductOptions(nextOptions);
      } catch {
        if (!cancelled) setInsuranceProductOptions([]);
      }
    }

    void loadInsuranceProducts();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    function onCreate(ev: Event) {
      const detail = (ev as CustomEvent<{
        requestId: string;
        opening?: boolean;
        defaultSubtype?: string;
        defaultCashAccountId?: string;
        defaultInsuranceAccountId?: string;
        defaultInsuranceProductId?: string;
        defaultDate?: string;
        defaultAmount?: number | string;
      }>).detail;
      resetForm({
        requestId: detail?.requestId ?? null,
        opening: Boolean(detail?.opening),
        defaultSubtype: detail?.defaultSubtype,
        defaultCashAccountId: detail?.defaultCashAccountId,
        defaultInsuranceAccountId: detail?.defaultInsuranceAccountId ?? defaultAccountId,
        defaultInsuranceProductId: detail?.defaultInsuranceProductId,
        defaultDate: detail?.defaultDate,
        defaultAmount: detail?.defaultAmount != null && Number(detail.defaultAmount) > 0
          ? formatAmountDraft(Number(detail.defaultAmount))
          : undefined,
      });
      setOpen(true);
    }

    window.addEventListener("mmh:insurance:create", onCreate as EventListener);
    return () => window.removeEventListener("mmh:insurance:create", onCreate as EventListener);
  }, [accountMetaById, defaultAccountId, today]);

  // 嵌入模式（统一期初建账窗口）：挂载即以「期初建账」口径打开。
  useEffect(() => {
    if (!embedded || mode !== "create") return;
    resetForm({ opening: true, requestId: `opening-insurance-${Date.now()}` });
    setOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [embedded, mode]);

  async function submitInsurance(options: InsuranceSubmitOptions, keepAdding = false) {
    if (submitting) return;

    const amountValue = parseOptionalNumber(amount);
    if (amountValue == null || amountValue <= 0) {
      window.alert(t("insuranceFormModal.alert.amountInvalid"));
      return;
    }

    if (!insuranceProductId) {
      window.alert(t("insuranceFormModal.alert.selectPolicy"));
      return;
    }
    if (!openingMode && !cashAccountId) {
      window.alert(t("investForm.selectCashAccount"));
      return;
    }
    if (!selectedInsuranceProduct) {
      window.alert(t("insuranceFormModal.alert.selectInsuranceProduct"));
      return;
    }

    const entryId = entry?.id || editEntryId || "";
    const isEdit = !!entryId;
    const isBuyTab = subtype === "buy";
    const isCashIn = isCashInSubtype(subtype);
    const insuranceAction: InsuranceAction = isBuyTab ? "premium" : subtype;
    const submitDate = !isEdit && isBuyTab ? getPremiumRecordDate() : date;

    setSubmitting(true);
    try {
      const payload = {
        id: isEdit ? entryId : undefined,
        type: "investment",
        date: submitDate,
        amount: amountValue,
        note: memo,
        cashAccountId: openingMode ? undefined : cashAccountId,
        accountId: selectedInsuranceProduct.accountId || undefined,
        fundName: selectedInsuranceProduct.label || undefined,
        insuranceProductId: selectedInsuranceProduct.isMaster ? undefined : selectedInsuranceProduct.id,
        insuranceProductMasterId: selectedInsuranceProduct.isMaster ? selectedInsuranceProduct.productMasterId : undefined,
        policyNo: !isEdit && isBuyTab ? policyNo.trim() || undefined : undefined,
        policyholderPersonId: policyholderPersonId || undefined,
        policyholderPersonName: selectedPolicyholderName || undefined,
        insuredPersonId: insuredPersonId || undefined,
        insuredPersonName:
          familyMemberOptions.find((item) => item.id === insuredPersonId)?.label.trim() ||
          undefined,
        beneficiaryName:
          familyMemberOptions.find((item) => item.id === beneficiaryPersonId)?.label.trim() ||
          undefined,
        startDate: productStartDate || undefined,
        effectiveDate: productStartDate || undefined,
        premiumMode: inferPremiumMode(parseOptionalNumber(premiumFrequencyMonths)),
        premiumFrequencyMonths: parseOptionalNumber(premiumFrequencyMonths) ?? undefined,
        premiumAmount: amountValue,
        paymentTermYears: parseOptionalNumber(paymentTermYears),
        coverageTermYears: parseOptionalNumber(coverageTermYears),
        coverageAmount: parseOptionalNumber(coverageAmount),
        cashValueEnabled: true,
        fundSubtype: isCashIn ? "redeem" : "buy",
        fundArrivalDate: isCashIn ? (arrivalDate || submitDate) : undefined,
        source: openingMode ? "opening" : "insurance",
        insuranceAction,
        createInsurancePremiumPlan: !openingMode && isBuyTab ? options.createPremiumPlan : false,
        insurancePremiumBackfillPastRecords: !openingMode && isBuyTab ? options.backfillPastRecords : false,
      };

      const keepOpen = keepAdding && !isEdit;
      const repeatSnapshot = keepOpen ? captureKeepAddingDraft() : null;
      // 校验都过了：除了「继续添加」要留着窗口，先把窗口关掉，写库交给后台；
      // 失败再原样打开，草稿不清。「继续添加」表单立刻清成下一笔，写库同样在后台跑。
      if (!keepOpen) setOpen(false);
      setSubmitting(false);
      if (keepOpen) resetAfterKeepAdding();
      runBackgroundCommit({
        id: `insurance-save:${isEdit ? entryId : `new:${Date.now()}`}`,
        title: isEdit ? t("insuranceFormModal.editPolicy") : t("insuranceFormModal.newPolicy"),
        steps: [
          {
            label: t("liabilityShell.saving"),
            run: async () => {
              const response = await fetch("/api/v1/transactions/detail", {
                method: isEdit ? "PUT" : "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload),
              });
              const data = (await response.json().catch(() => null)) as { ok?: boolean; error?: string; data?: { id?: string } } | null;
              if (!response.ok || !data?.ok) {
                return { ok: false, error: data?.error || (isEdit ? t("liabilityTx.alert.saveFailed") : t("txForm.alert.saveFailed")) };
              }
              return { ok: true };
            },
          },
        ],
        successLabel: t("backgroundTask.done"),
        onSuccess: () => {
          if (isEdit) {
            window.dispatchEvent(new CustomEvent("mmh:insurance:edit:success", { detail: { requestId } }));
          } else if (requestId) {
            // 「转换交易」靠 requestId 把这次新建和原记录串起来（见 lib/client/entry-conversion.ts）。
            window.dispatchEvent(new CustomEvent("mmh:insurance:create:success", { detail: { requestId } }));
          }
          if (!keepOpen && !isEdit) resetForm();
          requestAnimationFrame(() => {
            dispatchFinanceDataChanged({ reason: "insurance-save" });
          });
        },
        onFailure: (errorCode) => {
          const fallback = isEdit ? t("liabilityTx.alert.saveFailed") : t("txForm.alert.saveFailed");
          showToast({
            message: `${fallback}：${errorCode || fallback}`,
            tone: "error",
            duration: 9000,
          });
          if (keepOpen) {
            if (repeatSnapshot && !amountValueRef.current.trim()) restoreKeepAddingDraft(repeatSnapshot);
            return;
          }
          setOpen(true);
        },
      });
    } catch (error) {
      setSubmitting(false);
      window.alert(error instanceof Error ? error.message : t("liabilityTx.alert.saveFailed"));
    }
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (submitting) return;

    const shouldAskPremiumActions = !openingMode && mode !== "edit" && !editEntryId && subtype === "buy";
    const preview = shouldAskPremiumActions ? getPremiumPlanPreview() : null;
    if (preview) {
      setPendingPlanData(preview);
      setConfirmBatchGenerate(preview.historyCount > 0);
      setShowConfirmDialog(true);
      return;
    }

    await submitInsurance({ createPremiumPlan: false, backfillPastRecords: false });
  }

  // Called when a nested institution/group is created inside an account dialog.
  // Keep the shared nested option data fresh so subsequent account dialogs can
  // select the newly created entity.
  function handleNestedOptionCreated(id: string, name: string, extra?: { kind?: string; type?: string }) {
    setLocalNestedFieldData((prev) => {
      const base = prev ?? nestedFieldData ?? {};
      if (extra?.type !== undefined) {
        const existing = base.institutionId ?? [];
        if (existing.some((item) => item.id === id)) return base;
        return { ...base, institutionId: [...existing, { id, name, type: extra.type }] };
      }
      const existing = base.groupId ?? [];
      if (existing.some((item) => item.id === id)) return base;
      return { ...base, groupId: [...existing, { id, name }] };
    });
  }

  if ((!open && !embedded) || (!embedded && typeof document === "undefined")) return null;

  const isCashIn = isCashInSubtype(subtype);
  const isBuyTab = subtype === "buy";
  const isEditingRecord = mode === "edit" || !!editEntryId;
  const policyDateLabel =
    subtype === "refund"
      ? t("insuranceFormModal.redeemDate")
      : subtype === "dividend"
        ? t("insuranceFormModal.dividendDate")
        : subtype === "maturity"
          ? t("insuranceFormModal.maturityDate")
          : subtype === "additional_premium"
            ? t("insuranceFormModal.additionalDate")
            : subtype === "renewal"
              ? t("insuranceFormModal.renewalPolicyDate")
              : t("insuranceFormModal.renewalDate");
  const policyAmountLabel =
    subtype === "refund"
      ? t("insuranceFormModal.redeemAmount")
      : subtype === "dividend"
        ? t("insuranceFormModal.dividendAmount")
        : subtype === "maturity"
          ? t("insuranceFormModal.maturityAmount")
          : subtype === "additional_premium"
            ? t("insuranceFormModal.additionalAmount")
            : subtype === "renewal"
              ? t("insuranceFormModal.renewalPolicyAmount")
              : t("insuranceFormModal.premiumAmount");
  const cashAccountLabel =
    subtype === "refund"
      ? t("insuranceFormModal.refundCashAccount")
      : subtype === "dividend"
        ? t("insuranceFormModal.dividendCashAccount")
        : subtype === "maturity"
          ? t("insuranceFormModal.maturityCashAccount")
          : t("insuranceFormModal.cashSourceAccount");
  const submitLabel = isEditingRecord
    ? t("txForm.saveChanges")
    : openingMode
      ? t("common.save")
      : isBuyTab
      ? t("insuranceFormModal.recordBuy")
      : subtype === "premium"
        ? t("insuranceFormModal.recordRenewal")
        : subtype === "renewal"
          ? t("insuranceFormModal.recordRenewalPolicy")
          : subtype === "additional_premium"
            ? t("insuranceFormModal.recordAdditional")
            : subtype === "refund"
              ? t("insuranceFormModal.recordRedeem")
              : subtype === "dividend"
                ? t("insuranceFormModal.recordDividend")
                : t("insuranceFormModal.recordMaturity");

  return (
    // 整窗外壳见 `EntryModalShell`：买入/取出由表单内分段按钮提到窗口顶部，成为 FT 页签。
      <EntryModalShell
        open={open}
        embedded={embedded}
        heightKey="insurance"
        width="lg"
        title={isEditingRecord ? t("insuranceFormModal.editPolicy") : t("insuranceFormModal.newPolicy")}
        subtitle={t("insuranceFormModal.insurance")}
        onClose={() => {
          setOpen(false);
          if (mode === "create") resetForm();
        }}
        headerExtra={(
          <EntryConvertHeaderAction
            source={isEditingRecord ? {
              entryId: editEntryId ?? entry?.id ?? null,
              type: "insurance",
              date,
              amount,
              note: memo,
              accountId: cashAccountId,
              cashAccountId,
              // 退保/分红/满期是钱进来、缴费是钱出去：转换菜单只列同向目标。
              inflow: isCashIn,
            } : null}
            onBeforeConvert={() => {
              setOpen(false);
              resetForm();
            }}
          />
        )}
        onSubmit={onSubmit}
        tabs={INSURANCE_FORM_TABS.filter((tab) => allowedSubtypes.includes(tab.id) && (!openingMode || tab.id === "buy")).map((tab) => ({
          id: tab.id,
          label: t(tab.labelKey),
        }))}
        activeTabId={subtype}
        onTabChange={(id) => {
          if (openingMode) return;
          const next = id as InsuranceFormSubtype;
          if (next !== subtype) {
            const currentOption = insuranceProductOptions.find(
              (item) => item.id === insuranceProductId,
            );
            const preferredOption = preferredPolicyId
              ? insuranceProductOptions.find(
                  (item) => !item.isMaster && item.id === preferredPolicyId,
                )
              : null;
            const isCompatible = (item: InsuranceProductOption | null | undefined): item is InsuranceProductOption =>
              !!item && (mode === "edit" || optionSupportsSubtype(item, next));
            let nextProductId: string | null = null;
            if (next === "buy") {
              // 投保页签选的是产品库条目：把当前保单换成它所属的产品。
              if (subtype !== "buy") {
                const masterId = currentOption && !currentOption.isMaster
                  ? (currentOption.productMasterId ?? "")
                  : (currentOption?.isMaster ? currentOption.id : "");
                nextProductId =
                  masterId &&
                  insuranceProductOptions.some((item) => item.isMaster && item.id === masterId)
                    ? masterId
                    : "";
              }
            } else if (subtype === "buy") {
              // 从投保切到保单操作：优先回到当前选中的那张保单（须支持该动作），否则取该产品下第一张支持的保单。
              if (currentOption?.isMaster) {
                if (isCompatible(preferredOption) && preferredOption.productMasterId === currentOption.id) {
                  nextProductId = preferredOption.id;
                } else {
                  nextProductId =
                    insuranceProductOptions.find(
                      (item) =>
                        !item.isMaster &&
                        item.productMasterId === currentOption.id &&
                        isCompatible(item),
                    )?.id ?? "";
                }
              } else if (isCompatible(preferredOption)) {
                nextProductId = preferredOption.id;
              } else if (isCompatible(currentOption)) {
                nextProductId = currentOption.id;
              } else {
                nextProductId = "";
              }
            } else if (mode !== "edit") {
              // 保单操作页签之间切换：当前保单不支持新动作时换成打开时带入的保单，否则清空让用户重选。
              if (currentOption && !currentOption.isMaster && !isCompatible(currentOption)) {
                nextProductId = isCompatible(preferredOption) ? preferredOption.id : "";
              }
            }
            if (nextProductId !== null) {
              setInsuranceProductId(nextProductId);
              setLastAppliedProductId("");
            }
          }
          setSubtype(next);
          if (isCashInSubtype(next) && !arrivalDateTouchedRef.current) setArrivalDate(date);
        }}
        footer={(
          <>
            {!isEditingRecord && !conversionEntry && !openingMode ? (
              <button
                type="button"
                onClick={() => { void submitInsurance({ createPremiumPlan: false, backfillPastRecords: false }, true); }}
                className="secondary-button h-9 px-4 text-sm disabled:opacity-50"
                disabled={submitting}
              >
                {submitting ? t("txForm.saving") : t("txForm.saveAndRepeat")}
              </button>
            ) : null}
            <button
              type="submit"
              disabled={submitting}
              className={`h-9 rounded-[10px] px-4 text-sm text-white disabled:opacity-50 ${isCashIn ? "bg-orange-600 hover:bg-orange-700" : "primary-button"}`}
            >
              {submitting ? t("txForm.saving") : submitLabel}
            </button>
          </>
        )}
        overlays={
            <>
            {/* Nested modals */}
            {nestedEntityType === "cash-account" && (
              <NestedAddModal
                mode="compact"
                entityType="account"
                open={true}
                onClose={() => setNestedEntityType(null)}
                onCreated={(id, name, extra) => {
                  const option = { id, label: name, subLabel: kindLabel(extra?.kind ?? "bank_debit") };
                  setCashAccountList((prev) => [...prev, option]);
                  setLocalCashSSOpts((prev) => (prev ? [...prev, option] : prev));
                  setCashAccountId(id);
                  setNestedEntityType(null);
                }}
                allowedAccountKinds={["bank_debit", "ewallet"]}
                hiddenFields={[]}
                nestedFieldData={localNestedFieldData ?? nestedFieldData}
                onNestedCreated={handleNestedOptionCreated}
              />
            )}

            {nestedEntityType === "family-member" && (
              <NestedAddModal
                mode="compact"
                entityType="institution"
                open={true}
                onClose={() => setNestedEntityType(null)}
                onCreated={(id, name) => {
                  const option = { id, label: name, subLabel: t("institution.type.family_member") };
                  setFamilyMemberOptions((prev) => [...prev, option]);
                  setNestedEntityType(null);
                }}
                extraFields={{ type: "family_member" }}
                hiddenFields={["type"]}
                nestedFieldData={localNestedFieldData ?? nestedFieldData}
                onNestedCreated={handleNestedOptionCreated}
              />
            )}

            {/* New insurance product master modal */}
            {/* 内层窗口必须 portal 到 document.body：本组件挂在 `.page-header`（`position:sticky` +
                `backdrop-filter`）内部，该祖先既是 fixed 后代的**包含块**、又是 z-30 **层叠上下文** ——
                就地渲染时 `inset-0` 会相对 56px 高的 header 解析（弹窗被压扁进标题条）、且永远压不过
                portal 到 body 的外层遮罩，表现为「新增窗口藏在记账窗口后面、无法输入」。
                层级不用写：`ModalLayer` 自动取「当前窗口层 + 步长」。 */}
            {showNewProductModal ? (
              <ModalLayer className="fixed inset-0 flex items-center justify-center bg-black/35 p-4">
                <div className="w-full max-w-sm overflow-hidden rounded-xl border border-slate-200 bg-white shadow-lg">
                  <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-4 py-3">
                    <div className="text-sm font-semibold text-slate-800">{t("insuranceFormModal.newProductTitle")}</div>
                    <button title={t("table.close")} aria-label={t("table.close")}
                      type="button"
                      onClick={() => {
                        setShowNewProductModal(false);
                        setNewProductInstitutionId("");
                        setNewProductName("");
                        setNewProductLookupCandidates([]);
                        setNewProductSelectedCandidate(-1);
                        setNewProductLookupError("");
                      }}
                      className="secondary-button inline-flex h-8 w-8 shrink-0 items-center justify-center px-0"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                  <div className="space-y-3 p-4">
                    <div className="space-y-1">
                      <div className="text-xs font-medium text-slate-600">{t("insuranceFormModal.underwritingInstitution")}</div>
                      <select
                        value={newProductInstitutionId}
                        onChange={(event) => setNewProductInstitutionId(event.target.value)}
                        className="form-input bg-white"
                      >
                        <option value="">{t("insuranceFormModal.selectInstitution")}</option>
                        {institutionOptions.map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.label}{item.subLabel && item.subLabel !== t("institution.type.insurance") ? ` (${item.subLabel})` : ""}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <div className="text-xs font-medium text-slate-600">{t("investForm.productNameLabel")}</div>
                        <button
                          type="button"
                          onClick={handleNewProductLookup}
                          disabled={newProductLookupLoading || !newProductName.trim() || !newProductInstitutionId}
                          className="text-[11px] text-blue-600 hover:text-blue-700 disabled:text-slate-300"
                        >
                          {newProductLookupLoading ? t("insuranceFormModal.lookupLoading") : t("insuranceFormModal.lookup")}
                        </button>
                      </div>
                      <input
                        value={newProductName}
                        onChange={(event) => {
                          setNewProductName(event.target.value);
                          setNewProductLookupError("");
                          setNewProductLookupCandidates([]);
                          setNewProductSelectedCandidate(-1);
                        }}
                        placeholder={t("insuranceFormModal.productNamePlaceholder")}
                        className="form-input bg-white"
                      />
                    </div>

                    {newProductLookupError && (
                      <div className="text-[11px] text-rose-600">{newProductLookupError}</div>
                    )}

                    {newProductLookupCandidates.length > 0 && (
                      <div className="space-y-1">
                        <div className="text-xs font-medium text-slate-600">
                          {t("insuranceFormModal.lookupResultCount", { count: newProductLookupCandidates.length })}
                        </div>
                        <div className="max-h-40 overflow-auto rounded-md border border-slate-200">
                          {newProductLookupCandidates.map((candidate, index) => (
                            <label
                              key={`${candidate.name}-${candidate.institutionName}-${index}`}
                              className={`flex cursor-pointer items-start gap-2 border-b border-slate-100 px-3 py-2 text-xs last:border-b-0 hover:bg-slate-50 ${
                                newProductSelectedCandidate === index ? "bg-blue-50" : ""
                              }`}
                            >
                              <input
                                type="radio"
                                name="lookupCandidate"
                                checked={newProductSelectedCandidate === index}
                                onChange={() => setNewProductSelectedCandidate(index)}
                                className="mt-0.5 accent-blue-600"
                              />
                              <div>
                                <div className="text-slate-800">{candidate.name}</div>
                                <div className="text-[11px] text-slate-500">
                                  {candidate.institutionName}
                                  {candidate.productType ? ` · ${productTypeLabel(t, candidate.productType)}` : ""}
                                  {candidate.status ? ` · ${candidate.status}` : ""}
                                </div>
                              </div>
                            </label>
                          ))}
                        </div>
                      </div>
                    )}

                    <div className="flex justify-end gap-2 pt-1">
                      <button
                        type="button"
                        onClick={handleCreateProductMaster}
                        disabled={newProductSaving || !newProductName.trim() || !newProductInstitutionId}
                        className="h-9 rounded-md bg-blue-600 px-4 text-sm text-white hover:bg-blue-700 disabled:opacity-50"
                      >
                        {newProductSaving ? t("txForm.saving") : t("settings.fundApi.create")}
                      </button>
                    </div>
                  </div>
                </div>
              </ModalLayer>
            ) : null}

            {/* Confirm dialog: premium plan is always generated; user only confirms whether to backfill past records */}
            {showConfirmDialog && pendingPlanData ? (
              <ModalLayer className="fixed inset-0 flex items-center justify-center bg-black/35 p-4">
                <div className="w-full max-w-sm overflow-hidden rounded-xl border border-slate-200 bg-white shadow-lg">
                  <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-4 py-3">
                    <div className="text-sm font-semibold text-slate-800">{t("insuranceFormModal.planConfirmTitle")}</div>
                  </div>
                  <div className="space-y-4 p-4">
                    <div className="text-sm text-slate-600">
                      {t("insuranceFormModal.planConfirmSummary", { startDate: productStartDate, endDate: pendingPlanData.currentRecordDate })}
                    </div>
                    <div className="rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-700">
                      {t("insuranceFormModal.planSummary", { totalRuns: pendingPlanData.totalRuns, frequencyLabel: pendingPlanData.frequencyLabel, amount: formatMoney(pendingPlanData.amount) })}
                    </div>
                    <label className="flex cursor-pointer items-center gap-2 text-sm text-slate-700">
                      <input
                        type="checkbox"
                        checked={confirmBatchGenerate}
                        onChange={(e) => setConfirmBatchGenerate(e.target.checked)}
                        disabled={pendingPlanData.dueCount <= 0}
                        className="h-4 w-4 accent-blue-600"
                      />
                      {t("insuranceFormModal.planBackfill", { dueCount: pendingPlanData.dueCount, planStartDate: pendingPlanData.planStartDate, currentRecordDate: pendingPlanData.currentRecordDate })}
                    </label>
                    <div className="flex justify-end gap-2 pt-1">
                      <button
                        type="button"
                        onClick={handleCancelConfirm}
                        className="h-9 rounded-md border border-slate-200 bg-white px-4 text-sm text-slate-700 hover:bg-slate-50"
                      >
                        {t("liabilityTx.backToEdit")}
                      </button>
                      <button
                        type="button"
                        onClick={handleConfirmPlanAndBatch}
                        className="h-9 rounded-md bg-blue-600 px-4 text-sm text-white hover:bg-blue-700"
                      >
                        {t("insuranceFormModal.confirmAndSave")}
                      </button>
                    </div>
                  </div>
                </div>
              </ModalLayer>
            ) : null}
            </>
        }
      >

              {!isBuyTab ? (
                /* ========== Policy action mode (续期/追加/退保/分红/满期) ========== */
                <>
                  <div className="space-y-1">
                    <div className="form-label">{t("insuranceFormModal.policy")}</div>
                    <SmartSelect
                      mode="single"
                      value={insuranceProductId}
                      onChange={(id) => {
                        setInsuranceProductId(id);
                        setLastAppliedProductId("");
                      }}
                      options={filteredInsuranceProductOptions}
                      placeholder={t("insuranceFormModal.selectExistingPolicy")}
                      behavior={{ hierarchy: false, search: "auto", clearable: false }}
                    />
                  </div>

                  {!openingMode ? (
                  <div className="space-y-1">
                    <div className="form-label">{cashAccountLabel}</div>
                    <SmartSelect
                      mode="single"
                      value={cashAccountId}
                      onChange={setCashAccountId}
                      options={cashFiltered ?? cashAccountList}
                      placeholder={t("wealthForm.selectAccount")}
                      behavior={{
                        hierarchy: false,
                        search: "auto",
                        clearable: false,
                        headerExtra: cashOwnerCycleButton,
                        create: {
                          type: "button",
                          onClick: () => setNestedEntityType("cash-account"),
                          label: "+",
                        },
                      }}
                    />
                  </div>
                  ) : null}

                  {isCashIn ? (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                      <div className="space-y-1">
                        <div className="form-label">{policyDateLabel}</div>
                        <DateStepper
                          value={date}
                          onChange={changeDate}
                        />
                      </div>
                      <div className="space-y-1">
                        <div className="form-label">{t("investForm.arrivalDate")}</div>
                        <DateStepper
                          value={arrivalDate}
                          onChange={changeArrivalDate}
                        />
                      </div>
                      <div className="space-y-1">
                        <div className="form-label">{policyAmountLabel}</div>
                        <CalcInput
                          value={amount}
                          onChange={setAmount}
                          placeholder="0.00"
                          label={t("insuranceFormModal.redeem")}
                          precision={2}
                        />
                      </div>
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <div className="form-label">{policyDateLabel}</div>
                        <DateStepper
                          value={date}
                          onChange={changeDate}
                        />
                      </div>
                      <div className="space-y-1">
                        <div className="form-label">{policyAmountLabel}</div>
                        <CalcInput
                          value={amount}
                          onChange={setAmount}
                          placeholder="0.00"
                          label={policyAmountLabel}
                          precision={2}
                        />
                      </div>
                    </div>
                  )}

                  <div className="space-y-1">
                    <div className="form-label">{t("detail.column.remark")}</div>
                    <ClearableNoteField
                      value={memo}
                      onValueChange={setMemo}
                      placeholder={t("stockFee.optional")}
                      className="form-input"
                    />
                  </div>
                </>
              ) : (
                /* ========== Buy mode ========== */
                <>
                  {/* 1. Policyholder + 2. Cash account（期初建账：投保人与被保险人同一行） */}
                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <div className="form-label">{t("insuranceShell.colPolicyholder")}</div>
                      <SmartSelect
                        mode="single"
                        value={policyholderPersonId}
                        onChange={setPolicyholderPersonId}
                        options={familyMemberOptions}
                        placeholder={t("insuranceFormModal.selectPolicyholder")}
                        behavior={{
                          hierarchy: false,
                          search: "auto",
                          clearable: false,
                          create: {
                            type: "button",
                            onClick: () => setNestedEntityType("family-member"),
                            label: "+",
                          },
                        }}
                      />
                    </div>
                    {!openingMode ? (
                    <div className="space-y-1">
                      <div className="form-label">{t("insuranceFormModal.cashSourceAccount")}</div>
                      <SmartSelect
                        mode="single"
                        value={cashAccountId}
                        onChange={setCashAccountId}
                        options={cashFiltered ?? cashAccountList}
                        placeholder={t("wealthForm.selectAccount")}
                        behavior={{
                          hierarchy: false,
                          search: "auto",
                          clearable: false,
                          headerExtra: cashOwnerCycleButton,
                          create: {
                            type: "button",
                            onClick: () => setNestedEntityType("cash-account"),
                            label: "+",
                          },
                        }}
                      />
                    </div>
                    ) : (
                    <div className="space-y-1">
                      <div className="form-label">{t("insuranceFormModal.insured")}</div>
                      <SmartSelect
                        mode="single"
                        value={insuredPersonId}
                        onChange={setInsuredPersonId}
                        options={familyMemberOptions}
                        placeholder={t("insuranceFormModal.selectInsured")}
                        behavior={{
                          hierarchy: false,
                          search: "auto",
                          clearable: true,
                          create: {
                            type: "button",
                            onClick: () => setNestedEntityType("family-member"),
                            label: "+",
                          },
                        }}
                      />
                    </div>
                    )}
                  </div>

                  {/* 3. Insurance product */}
                  <div className="space-y-1">
                    <div className="form-label">{t("insuranceOverview.insuranceProducts")}</div>
                    <SmartSelect
                      mode="single"
                      value={insuranceProductId}
                      onChange={(id) => {
                        setInsuranceProductId(id);
                        setLastAppliedProductId("");
                      }}
                      options={filteredInsuranceProductOptions}
                      placeholder={t("insuranceFormModal.selectInsuranceProduct")}
                      behavior={{
                        hierarchy: false,
                        search: "auto",
                        clearable: false,
                        create: {
                          type: "button",
                          onClick: () => setShowNewProductModal(true),
                          label: "+",
                        },
                      }}
                    />
                  </div>

                  {/* 4. Insured + 5. Beneficiary（期初建账时被保险人已与投保人同一行） */}
                  {!openingMode && (
                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <div className="form-label">{t("insuranceFormModal.insured")}</div>
                      <SmartSelect
                        mode="single"
                        value={insuredPersonId}
                        onChange={setInsuredPersonId}
                        options={familyMemberOptions}
                        placeholder={t("insuranceFormModal.selectInsured")}
                        behavior={{
                          hierarchy: false,
                          search: "auto",
                          clearable: true,
                          create: {
                            type: "button",
                            onClick: () => setNestedEntityType("family-member"),
                            label: "+",
                          },
                        }}
                      />
                    </div>
                    <div className="space-y-1">
                      <div className="form-label">{t("insuranceFormModal.beneficiary")}</div>
                      <SmartSelect
                        mode="single"
                        value={beneficiaryPersonId}
                        onChange={setBeneficiaryPersonId}
                        options={familyMemberOptions}
                        placeholder={t("insuranceFormModal.selectBeneficiary")}
                        behavior={{
                          hierarchy: false,
                          search: "auto",
                          clearable: true,
                          create: {
                            type: "button",
                            onClick: () => setNestedEntityType("family-member"),
                            label: "+",
                          },
                        }}
                      />
                    </div>
                  </div>
                  )}

                  {!openingMode && (
                  <div className="grid grid-cols-3 gap-3">
                    <div className="space-y-1">
                      <div className="form-label">{t("insuranceShell.colPolicyNo")}</div>
                      <input
                        value={policyNo}
                        onChange={(event) => setPolicyNo(event.target.value)}
                        placeholder={t("stockFee.optional")}
                        className="form-input"
                      />
                    </div>
                    <div className="space-y-1">
                      <div className="form-label">{t("insuranceFormModal.paymentMode")}</div>
                      <select
                        value={premiumFrequencyMonths}
                        onChange={(event) => setPremiumFrequencyMonths(event.target.value)}
                        className="form-input"
                        title={t("insuranceFormModal.paymentMode")}
                        aria-label={t("insuranceFormModal.paymentMode")}
                      >
                        {PAYMENT_MODE_OPTIONS.map((item) => (
                          <option key={item.value} value={String(item.value)}>
                            {t(item.labelKey)}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="space-y-1">
                      <div className="form-label">{t("insuranceFormModal.paymentTermYears")}</div>
                      <input
                        type="number"
                        inputMode="numeric"
                        value={isSinglePayment ? "" : paymentTermYears}
                        onChange={(event) => setPaymentTermYears(event.target.value)}
                        min={2}
                        max={30}
                        placeholder={isSinglePayment ? t("insuranceFormModal.locked") : "2-30"}
                        disabled={isSinglePayment}
                        className="form-input disabled:bg-slate-100 disabled:text-slate-400"
                      />
                    </div>
                  </div>
                  )}

                  {/* 7. First purchase date + premium amount */}
                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <div className="form-label">{t("insuranceFormModal.firstPurchaseDate")}</div>
                      <DateStepper
                        value={productStartDate}
                        onChange={(value) => {
                          setProductStartDate(value);
                          setProductStartDateTouched(true);
                          if (!productStartDateTouched) setDate(value);
                        }}
                        className="form-input"
                      />
                    </div>
                    <div className="space-y-1">
                      <div className="form-label">{t("insuranceOverview.totalPremium")}</div>
                      <CalcInput
                        value={amount}
                        onChange={setAmount}
                        placeholder="0.00"
                        label={t("insuranceFormModal.buy")}
                        precision={2}
                      />
                    </div>
                  </div>

                  <div className={`grid gap-3 ${openingMode ? "grid-cols-1" : "grid-cols-2"}`}>
                    <div className="space-y-1">
                      <div className="form-label">{t("insuranceOverview.totalCoverage")}</div>
                      <CalcInput
                        value={coverageAmount}
                        onChange={setCoverageAmount}
                        placeholder="0.00"
                        label={t("insuranceOverview.totalCoverage")}
                        precision={2}
                      />
                    </div>
                    {!openingMode && (
                      <div className="space-y-1">
                        <div className="form-label">{t("insuranceFormModal.coverageTermYears")}</div>
                        <input
                          type="number"
                          inputMode="numeric"
                          value={coverageTermYears}
                          onChange={(event) => setCoverageTermYears(event.target.value)}
                          min={1}
                          max={30}
                          placeholder="1-30"
                          className="form-input"
                        />
                      </div>
                    )}
                  </div>

                  {/* 9. Note */}
                  <div className="space-y-1">
                    <div className="form-label">{t("detail.column.remark")}</div>
                    <ClearableNoteField
                      value={memo}
                      onValueChange={setMemo}
                      placeholder={t("stockFee.optional")}
                      className="form-input"
                    />
                  </div>
                </>
              )}
      </EntryModalShell>

  );
}
