"use client";
import { ModalLayer } from "@/components/ModalLayer";

import { createPortal } from "react-dom";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useI18n } from "@/lib/i18n";
import { X } from "lucide-react";
import { ClearableNoteField } from "@/components/ClearableNoteField";
import { CalcInput } from "@/components/CalcInput";
import { DateStepper } from "@/components/DateStepper";
import { PRODUCT_TYPES, supportsCostBasisMethod } from "@/lib/investment-config";
import { fetchSettingsAccountData, notifySettingsDataChanged } from "@/lib/client/settingsCache";
import { dispatchFinanceDataChanged } from "@/lib/client/refresh";
import { normalizeCurrency } from "@/lib/currency";
import { supportsTradingCalendarForAccount, TRADING_CALENDARS } from "@/lib/fund/trading-calendar";
import { isSettlementCounterpartyType } from "@/lib/account-kinds";
import { institutionFullName } from "@/lib/institution-display";
import {
  accountKindOptionsForEdit,
  accountRecordLockErrorKey,
  isDepositAccount,
} from "@/lib/account-kind-utils";
import {
  accountInstitutionTypeIsAllowed,
  accountRequiresInstitution,
  allowedInstitutionTypesForAccount,
  isConsumerLoanInstitutionType,
  isStockAccountInstitutionType,
  isStockInvestmentAccount,
} from "@/lib/account-institution-rules";
import { FIXED_ASSET_TYPES, isFixedAssetAccountLike } from "@/lib/fixed-asset";
import { accountNumberTail } from "@/lib/account-display";
import { EQUAL_PAYMENT_REPAYMENT_METHOD,
  EQUAL_PRINCIPAL_REPAYMENT_METHOD,
  INSTALLMENT_REPAYMENT_METHOD,
  INTEREST_FIRST_REPAYMENT_METHOD,
} from "@/lib/loan-repayment";
import { isCollateralLoanType, isHomeLoanType, type LoanTypeValue } from "@/lib/loan-type";
import { CurrencySmartSelect } from "@/components/CurrencySmartSelect";
import { SmartSelect } from "@/components/SmartSelect";
import { AccountEditDialog } from "@/components/accounts/AccountEditDialog";
import { formatAmountDraft } from "@/lib/format";

type AccountKindValue = "cash" | "bank_debit" | "bank_credit" | "ewallet" | "deposit" | "investment" | "fixed_asset" | "settlement" | "loan" | "other";
type Institution = { id: string; name: string; shortName?: string | null; type?: string | null };
type LoanCategoryOption = { id: string; name: string; baseType: string; isSystem: boolean };
type Counterparty = { id: string; name: string; shortName?: string | null; type?: string | null };
type Group = { id: string; name: string };
export type AccountQuickEditValue = {
  id: string; name: string; kind: string; currency?: string | null; note?: string | null;
  groupId?: string | null; institutionId?: string | null; billingDay?: number | null;
  repaymentDay?: number | null; repaymentOffsetDays?: number | null; creditLimit?: unknown; creditBillMode?: "separate" | "consolidated" | "supplementary" | null;
  cardRole?: "primary" | "supplementary" | null;
  cardHolderName?: string | null; primaryCardId?: string | null;
  numberMasked?: string | null; investProductType?: string | null; costBasisMethod?: string | null;
  fundUnitsDecimals?: number | null; tradingCalendar?: string | null; fixedAssetType?: string | null;
  counterpartyId?: string | null; liabilityDirection?: string | null; isConsumerLoan?: boolean | null;
  loanType?: string | null; loanCategoryId?: string | null;
  /** 往来款约定（仅当数据源带出时才有值） */
  agreementAnnualRate?: string;
  agreementTermValue?: string;
  agreementDueDate?: string;
  recordCount?: number;
};

export type LoanQuickEditValue = {
  editEntryId: string;
  mode: "borrow_in";
  defaultLiabilityAccountId: string;
  defaultLiabilityAccountName?: string | null;
  defaultCashAccountId: string;
  defaultDate: string;
  defaultPrincipal: number;
  defaultInterest: number;
  defaultNote?: string | null;
  defaultAutoDebitCashAccountId?: string;
  defaultFixedAssetAccountId?: string;
  defaultFixedAssetAssetId?: string;
  defaultTagIds?: string[] | null;
  defaultRepaymentMethod?: string | null;
  defaultAnnualRate?: number | null;
  defaultMortgageLprDiscount?: number | null;
  defaultRepaymentIntervalMonths?: number | null;
  defaultLoanTotalRuns?: number | null;
  defaultFirstBillDate?: string | null;
  defaultFirstRepaymentDate?: string | null;
  defaultAutoDebit?: boolean | null;
  defaultAutoDebitFirstDate?: string | null;
  defaultLoanRateAdjustments?: Array<{ effectiveDate: string; annualRate: number }>;
  defaultLoanFundingMode?: "cash_disbursement" | "financed_purchase";
  dialogType?: "loan";
  loanType: LoanTypeValue;
};

type LoanEditAction = (formData: FormData) => Promise<
  | { ok: true; warning?: string; recalculateAfterSave?: { accountId: string; startDate: string } | null }
  | { ok: false; error: string }
>;

type AccountTypeQuickEditProps = {
  account: AccountQuickEditValue;
  accountLabel?: string;
  openSignal?: number;
  showTrigger?: boolean;
  loanDetails?: LoanQuickEditValue | null;
  loanEditAction?: LoanEditAction;
};

const ACCOUNT_KINDS: AccountKindValue[] = ["cash", "bank_debit", "bank_credit", "ewallet", "deposit", "investment", "fixed_asset", "settlement", "loan", "other"];
const SELECTABLE_ACCOUNT_KINDS = ACCOUNT_KINDS;

function normalizedKind(account: AccountQuickEditValue): AccountKindValue {
  if (isFixedAssetAccountLike(account)) return "fixed_asset";
  return isDepositAccount(account) ? "deposit" : (ACCOUNT_KINDS.includes(account.kind as AccountKindValue) ? account.kind as AccountKindValue : "other");
}

function institutionMatches(kind: AccountKindValue, productType: string, institution: Institution) {
  return accountInstitutionTypeIsAllowed(kind, productType, institution.type);
}

export function AccountTypeQuickEdit({ account, accountLabel, openSignal = 0, showTrigger = true, loanDetails, loanEditAction }: AccountTypeQuickEditProps) {
  const { t } = useI18n();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  // 普通账户编辑：就地渲染「设置 → 账户管理」那份唯一实现，不跳转设置页。
  const [accountDialogOpen, setAccountDialogOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [groups, setGroups] = useState<Group[]>([]);
  const [institutions, setInstitutions] = useState<Institution[]>([]);
  const [counterparties, setCounterparties] = useState<Counterparty[]>([]);
  const [cashAccounts, setCashAccounts] = useState<Array<{ id: string; name: string }>>([]);
  // 附属卡主卡候选（非附属卡的信用卡，带机构用于筛选）。
  const [creditAccounts, setCreditAccounts] = useState<Array<{ id: string; name: string; institutionId: string | null }>>([]);
  const [loanCategories, setLoanCategories] = useState<LoanCategoryOption[]>([]);
  const [form, setForm] = useState<Record<string, string>>({});
  const [loanForm, setLoanForm] = useState<Record<string, string>>({});
  const [recordCount, setRecordCount] = useState(account.recordCount ?? 0);

  const kind = (form.kind || normalizedKind(account)) as AccountKindValue;
  const productType = form.investProductType || "fund";
  const hasRecords = recordCount > 0;
  const kindEdit = accountKindOptionsForEdit({
    currentKind: normalizedKind(account),
    hasRecords,
    emptyAccountKinds: SELECTABLE_ACCOUNT_KINDS,
  });
  const selectableAccountKinds = kindEdit.options;
  const kindSelectDisabled = kindEdit.kindSelectDisabled;
  const isFixedAssetAccount = kind === "fixed_asset" || isFixedAssetAccountLike({ kind, investProductType: productType });
  const isInvestment = kind === "investment";
  const isCredit = kind === "bank_credit";
  const isSupplementaryCard = isCredit && (form.cardRole === "supplementary" || form.creditBillMode === "supplementary");
  // 主卡候选必须先按当前机构过滤：机构未选时下拉为空，避免跨机构挂卡。
  const primaryCardOptions = !form.institutionId ? [] : creditAccounts
    .filter((item) => String(item.institutionId ?? "") === form.institutionId)
    .map((item) => ({ id: item.id, label: item.name }));
  const supportsInstitution = kind !== "settlement" && allowedInstitutionTypesForAccount(kind, productType).length > 0;
  const supportsLastFour = isCredit || kind === "bank_debit";
  const showCostBasis = isInvestment && supportsCostBasisMethod(productType);
  const settlementCounterparties = useMemo(
    () => counterparties.filter((counterparty) => isSettlementCounterpartyType(counterparty.type)),
    [counterparties],
  );
  const filteredInstitutions = useMemo(
    () => !supportsInstitution || isFixedAssetAccount ? [] : institutions.filter((institution) => institutionMatches(kind, productType, institution)),
    [institutions, isFixedAssetAccount, kind, productType, supportsInstitution],
  );
  const loanDetailsIsHomeLoan = loanDetails ? isHomeLoanType(loanDetails.loanType) : false;
  const loanDetailsInstitutionType = institutions.find((institution) => institution.id === (form.institutionId || account.institutionId))?.type ?? null;
  const loanDetailsUsesLpr = loanDetailsIsHomeLoan && loanDetailsInstitutionType !== "provident_fund";
  const loanDetailsIsCollateralLoan = loanDetails ? isCollateralLoanType(loanDetails.loanType) : false;
  // 负债侧编辑贷款账户：只允许改还款资金账户，其余账户属性与贷款计划只读。
  const loanAccountEditLocked = Boolean(loanDetails);

  const resetForm = useCallback(() => {
    const nextKind = normalizedKind(account);
    const nextInvestProductType = nextKind === "investment"
      ? account.investProductType ?? "fund"
      : nextKind === "fixed_asset" ? "property" : "";
    const nextSupportsInstitution = nextKind !== "settlement" && allowedInstitutionTypesForAccount(nextKind, nextInvestProductType).length > 0;
    setForm({
      name: account.name, kind: nextKind, note: account.note ?? "", currency: normalizeCurrency(account.currency ?? "CNY"),
      groupId: account.groupId ?? "", institutionId: nextSupportsInstitution ? account.institutionId ?? "" : "", billingDay: account.billingDay == null ? "" : String(account.billingDay),
      repaymentDay: account.repaymentDay == null ? "" : String(account.repaymentDay), creditLimit: account.creditLimit == null ? "" : formatAmountDraft(account.creditLimit),
      repaymentOffsetDays: account.repaymentOffsetDays == null ? "" : String(account.repaymentOffsetDays),
      repaymentDayMode: account.repaymentOffsetDays != null ? "offset" : "fixed",
      creditBillMode: account.creditBillMode === "consolidated" ? "consolidated" : account.creditBillMode === "supplementary" ? "supplementary" : "separate",
      cardRole: account.cardRole === "supplementary" ? "supplementary" : "primary",
      cardHolderName: account.cardHolderName ?? "",
      primaryCardId: account.primaryCardId ?? "",
      numberMasked: account.numberMasked ?? "",
      billingDayTxPeriod: (account as { billingDayTxPeriod?: string | null }).billingDayTxPeriod === "next" ? "next" : "current",
      investProductType: nextInvestProductType, costBasisMethod: account.costBasisMethod ?? "moving_avg",
      counterpartyId: nextKind === "settlement" ? account.counterpartyId ?? "" : "",
      loanType: account.loanType || (nextKind === "loan" ? (account.isConsumerLoan === true ? "consumer" : "home") : ""),
      loanCategoryId: nextKind === "loan" ? account.loanCategoryId ?? "" : "",
      fundUnitsDecimals: String(account.fundUnitsDecimals ?? 2), tradingCalendar: account.tradingCalendar ?? "cn_fund", fixedAssetType: account.fixedAssetType ?? "property",
      // 只有数据源确实带出约定时才放进 form —— 否则 { ...form } 会带上空串提交，
      // 服务端会把它当成「清空约定」（没查到 ≠ 要清空）。
      ...(account.agreementAnnualRate !== undefined
        ? {
            agreementAnnualRate: account.agreementAnnualRate,
            agreementTermValue: account.agreementTermValue ?? "",
            agreementDueDate: account.agreementDueDate ?? "",
          }
        : {}),
    });
    setLoanForm(loanDetails ? {
      principal: formatAmountDraft(Math.abs(Number(loanDetails.defaultPrincipal) || 0)),
      repaymentMethod: loanDetails.defaultRepaymentMethod || EQUAL_PAYMENT_REPAYMENT_METHOD,
      annualRate: loanDetails.defaultAnnualRate == null ? "0" : String(loanDetails.defaultAnnualRate),
      mortgageLprDiscount: loanDetails.defaultMortgageLprDiscount == null ? "" : String(loanDetails.defaultMortgageLprDiscount),
      repaymentIntervalMonths: String(loanDetails.defaultRepaymentIntervalMonths ?? 1),
      totalRuns: String(loanDetails.defaultLoanTotalRuns ?? 1),
      firstBillDate: loanDetails.defaultFirstBillDate ?? "",
      firstRepaymentDate: loanDetails.defaultFirstRepaymentDate ?? "",
      autoDebit: loanDetailsIsHomeLoan || loanDetails.defaultAutoDebit === true ? "true" : "false",
      autoDebitFirstDate: loanDetails.defaultAutoDebitFirstDate ?? loanDetails.defaultFirstRepaymentDate ?? "",
      cashAccountId: loanDetails.defaultCashAccountId ?? "",
      autoDebitCashAccountId: loanDetails.defaultAutoDebitCashAccountId ?? (loanDetailsIsCollateralLoan ? "" : loanDetails.defaultCashAccountId ?? ""),
    } : {});
    setError("");
    setRecordCount(account.recordCount ?? 0);
  }, [account, loanDetails, loanDetailsIsCollateralLoan, loanDetailsIsHomeLoan]);

  const openEditor = useCallback(async () => {
    // 账户编辑只有一套：就是「系统设置 → 账户管理」里的编辑界面（AccountEditDialog）。
    // 视图表头双击就地渲染同一个组件，不跳转、也不再维护第二套表单。
    // 只有负债侧编辑贷款资料（loanDetails）仍用本弹窗——设置页对贷款账户是只读的，
    // 还款资金账户只能在负债明细里调。
    if (!loanDetails) {
      setAccountDialogOpen(true);
      return;
    }
    resetForm();
    setOpen(true);
    const [data, categoryResponse] = await Promise.all([
      fetchSettingsAccountData().catch(() => null),
      fetch("/api/v1/loan-categories", { cache: "no-store" }).catch(() => null),
    ]);
    const categoryData = await categoryResponse?.json().catch(() => null) as { ok?: boolean; categories?: LoanCategoryOption[] } | null;
    setLoanCategories(categoryResponse?.ok && categoryData?.ok && Array.isArray(categoryData.categories) ? categoryData.categories : []);
    if (data) {
      setGroups(data.groups as Group[]);
      setInstitutions(data.institutions as Institution[]);
      setCounterparties((data.counterparties ?? []) as Counterparty[]);
      const cachedAccounts = data.accounts as Array<{ id: string; name: string; kind?: string; creditBillMode?: string | null; cardRole?: string | null; numberMasked?: string | null; institutionId?: string | null; isActive?: boolean; isPlaceholder?: boolean; recordCount?: number }>;
      const cachedAccount = cachedAccounts.find((item) => item.id === account.id);
      if (typeof cachedAccount?.recordCount === "number") setRecordCount(cachedAccount.recordCount);
      setCashAccounts(cachedAccounts
        .filter((item) => item.isActive !== false && item.isPlaceholder !== true && !["loan", "settlement", "investment", "fixed_asset"].includes(item.kind ?? ""))
        .map((item) => ({ id: item.id, name: item.name })));
      setCreditAccounts(cachedAccounts
        .filter((item) => item.kind === "bank_credit" && item.id !== account.id && item.creditBillMode !== "supplementary" && item.cardRole !== "supplementary")
        .map((item) => {
          // 卡号只显示后四位；名称里已经写着就不再重复。
          const tail = accountNumberTail(item.numberMasked);
          return {
            id: item.id,
            name: tail && !item.name.includes(tail) ? `${item.name} · ${tail}` : item.name,
            institutionId: item.institutionId ?? null,
          };
        }));
    }
  }, [account.id, loanDetails, resetForm]);

  useEffect(() => {
    if (openSignal <= 0) return;
    void openEditor();
  }, [openEditor, openSignal]);

  async function save() {
    if (saving) return;
    if (!form.name?.trim()) { setError(t("settings.accounts.nameRequired")); return; }
    if (!form.groupId) { setError(t("settings.accounts.ownerRequired")); return; }
    const selectedInstitution = institutions.find((institution) => institution.id === form.institutionId);
    if (isStockInvestmentAccount(kind, productType) && (!form.institutionId || !isStockAccountInstitutionType(selectedInstitution?.type))) { setError(t("entityForm.error.stockAccountInstitution")); return; }
    if (kind === "settlement" && !form.counterpartyId) { setError(t("liabilityTx.placeholder.selectCounterparty")); return; }
    // 口径（2026-09-13）：贷款账户允许挂往来对象（贷款窗口借入）——机构或往来对象至少其一。
    if (kind === "loan" && !form.institutionId && !form.counterpartyId) { setError(t("settings.accounts.import.institutionRequired")); return; }
    if (accountRequiresInstitution(kind, productType) && !form.institutionId) { setError(t("settings.accounts.import.institutionRequired")); return; }
    // 机构型贷款才校验机构类型（挂在往来对象上的贷款账户没有机构，走白名单分支即可）
    if (kind === "loan" && form.institutionId && !isConsumerLoanInstitutionType(selectedInstitution?.type)) { setError(t("settings.accounts.import.institutionNotAllowed")); return; }
    if (form.institutionId && !accountInstitutionTypeIsAllowed(kind, productType, selectedInstitution?.type)) { setError(t("settings.accounts.import.institutionNotAllowed")); return; }
    if (loanDetails && loanEditAction) {
      // 锁定编辑态：计划参数一律沿用打开时回填值，只校验还款资金账户。
      const autoDebit = loanDetailsIsHomeLoan || loanDetails.defaultAutoDebit === true || loanForm.autoDebit === "true";
      const debitAccountId = loanDetailsIsCollateralLoan ? loanForm.autoDebitCashAccountId : loanForm.cashAccountId;
      if (autoDebit && !debitAccountId) { setError(t("liabilityTx.alert.autoDebitAccountRequired")); return; }
    }
    setSaving(true);
    setError("");
    try {
      // 贷款侧打开时只锁定结构性字段（类型/币种/所有人/机构）与贷款计划的派生口径；
      // 名称、备注、贷款类别属于可由用户直接修改的内容，一律取表单值。
      const lockedLoanBaseLoanType = account.loanType || (account.isConsumerLoan === true ? "consumer" : "home");
      const lockedLoanAccountForm = loanAccountEditLocked
        ? {
            name: form.name,
            note: form.note ?? "",
            loanCategoryId: form.loanCategoryId ?? "",
            kind: "loan",
            currency: normalizeCurrency(account.currency ?? "CNY"),
            groupId: account.groupId ?? "",
            institutionId: account.institutionId ?? "",
            loanType: lockedLoanBaseLoanType,
            isConsumerLoan: lockedLoanBaseLoanType === "consumer" ? "true" : "false",
          }
        : null;
      const payload = isFixedAssetAccount
        ? { ...form, kind: "investment", investProductType: "property", institutionId: "", counterpartyId: "", fixedAssetType: form.fixedAssetType || "property", loanType: "", isConsumerLoan: "false" }
        : kind === "settlement"
          ? {
              ...form,
              institutionId: "",
              loanType: "",
              isConsumerLoan: "false",
              // 只有数据源带出过约定（编辑已存在的往来款账户）才提交，避免「没查到」被当成「清空」
              ...(account.agreementAnnualRate !== undefined
                ? {
                    agreementAnnualRate: form.agreementAnnualRate ?? "",
                    agreementTermValue: form.agreementTermValue ?? "",
                    agreementDueDate: form.agreementDueDate ?? "",
                  }
                : {}),
            }
          : kind === "loan"
            ? // 口径（2026-09-13）：贷款账户可挂往来对象（贷款窗口借入），快速编辑
              // 不再解绑——counterpartyId 置 undefined（JSON.stringify 丢键），
              // 服务端对未提交的 counterpartyId 保留原值。
              {
                ...(lockedLoanAccountForm ?? form),
                counterpartyId: undefined,
                loanType: (lockedLoanAccountForm ?? form).loanType || "home",
                isConsumerLoan: (lockedLoanAccountForm ?? form).loanType === "consumer" ? "true" : "false",
              }
            : { ...form, counterpartyId: "", loanType: "", isConsumerLoan: "false" };
      const response = await fetch("/api/v1/accounts", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: account.id, ...payload }) });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data?.ok) {
        const lockKey = accountRecordLockErrorKey(data?.code);
        throw new Error(lockKey ? t(lockKey) : (data?.error || t("settings.accounts.saveFailed")));
      }
      if (loanDetails && loanEditAction) {
        const autoDebit = loanDetailsIsHomeLoan || loanDetails.defaultAutoDebit === true || loanForm.autoDebit === "true";
        const debitAccountId = loanDetailsIsCollateralLoan ? loanForm.autoDebitCashAccountId : loanForm.cashAccountId;
        const loanData = new FormData();
        loanData.set("editEntryId", loanDetails.editEntryId);
        loanData.set("mode", "borrow_in");
        loanData.set("loanFundingMode", loanDetails.defaultLoanFundingMode ?? (loanDetailsIsCollateralLoan ? "cash_disbursement" : "financed_purchase"));
        loanData.set("date", loanDetails.defaultDate);
        loanData.set("liabilityAccountId", loanDetails.defaultLiabilityAccountId);
        // 不回写贷款账户名称：名称属于账户本身，编辑记录不重命名。
        loanData.set("liabilityItemName", "");
        loanData.set("loanType", loanDetails.loanType);
        // 只有还款资金账户取当前表单；其余计划参数沿用打开时回填值。
        loanData.set(
          "cashAccountId",
          loanDetailsIsCollateralLoan
            ? (loanDetails.defaultCashAccountId ?? "")
            : autoDebit
              ? (loanForm.cashAccountId || loanDetails.defaultCashAccountId || "")
              : "",
        );
        loanData.set("autoDebitCashAccountId", autoDebit ? (debitAccountId || "") : "");
        loanData.set("principal", String(Math.abs(Number(loanDetails.defaultPrincipal) || 0)));
        loanData.set("interest", String(loanDetails.defaultInterest ?? 0));
        loanData.set("penalty", "0");
        loanData.set("annualRate", loanDetails.defaultAnnualRate == null ? "0" : String(loanDetails.defaultAnnualRate));
        loanData.set("mortgageLprDiscount", loanDetailsUsesLpr && loanDetails.defaultMortgageLprDiscount != null ? String(loanDetails.defaultMortgageLprDiscount) : "");
        loanData.set("repaymentMethod", loanDetails.defaultRepaymentMethod || EQUAL_PAYMENT_REPAYMENT_METHOD);
        loanData.set("repaymentIntervalMonths", String(loanDetails.defaultRepaymentIntervalMonths ?? 1));
        loanData.set("loanTotalRuns", String(loanDetails.defaultLoanTotalRuns ?? 1));
        loanData.set("firstBillDate", loanDetailsIsHomeLoan ? "" : (loanDetails.defaultFirstBillDate ?? ""));
        loanData.set(
          "firstRepaymentDate",
          autoDebit
            ? (loanDetails.defaultAutoDebitFirstDate ?? loanDetails.defaultFirstRepaymentDate ?? "")
            : (loanDetails.defaultFirstRepaymentDate ?? ""),
        );
        loanData.set("createRepaymentPlan", "true");
        loanData.set("autoDebit", autoDebit ? "true" : "false");
        loanData.set("autoDebitFirstDate", autoDebit ? (loanDetails.defaultAutoDebitFirstDate ?? loanDetails.defaultFirstRepaymentDate ?? "") : "");
        if (loanDetails.defaultFixedAssetAccountId) loanData.set("fixedAssetAccountId", loanDetails.defaultFixedAssetAccountId);
        if (loanDetails.defaultFixedAssetAssetId) loanData.set("fixedAssetAssetId", loanDetails.defaultFixedAssetAssetId);
        loanData.set("createHistoricalRepaymentRecords", "false");
        loanData.set("historicalLoanRates", (loanDetails.defaultLoanRateAdjustments ?? [])
          .map((item) => `${item.effectiveDate} ${item.annualRate}`)
          .join("\n"));
        loanData.set("note", loanDetails.defaultNote ?? "");
        const loanResult = await loanEditAction(loanData);
        if (!loanResult.ok) throw new Error(loanResult.error);
      }
      setOpen(false);
      await notifySettingsDataChanged({ scope: "accounts", reason: "account:quick-edit", prefetch: true });
      dispatchFinanceDataChanged({ reason: "account:quick-edit", accountIds: [account.id] });
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("settings.accounts.saveFailed"));
    } finally { setSaving(false); }
  }

  // 切类型不清空机构：借记卡→电子钱包、借记卡→信用卡这类只是换账户形态，
  // 挂在同一家银行上，清掉机构用户得重新选一遍（2026-11-15 用户反馈「改类型后所属机构被清零」）。
  // 口径与设置页 changeEditKind 对齐：新类型仍接受该机构类型就保留；
  // 新类型本身不支持机构（现金/往来款/固定资产）或明确不兼容（如 payment 机构挂借记卡）才清空。
  const changeAccountKind = (nextKind: AccountKindValue) => {
    const nextProductType = nextKind === "investment" ? (form.investProductType || "fund") : nextKind === "fixed_asset" ? "property" : "";
    const supportsNextInstitution = nextKind !== "settlement" && allowedInstitutionTypesForAccount(nextKind, nextProductType).length > 0;
    const originalInstitutionId = form.institutionId || account.institutionId || "";
    const selectedInstitution = institutions.find((institution) => institution.id === originalInstitutionId);
    // 机构清单尚未加载时拿不到 type：此时保留原值，宁可保存时明确报「机构类型不符」，
    // 也不把用户填好的机构静默丢掉。
    const keepInstitution = supportsNextInstitution
      && Boolean(originalInstitutionId)
      && (!selectedInstitution || accountInstitutionTypeIsAllowed(nextKind, nextProductType, selectedInstitution.type));
    setForm((current) => {
      const nextLoanType = nextKind === "loan" ? (current.loanType || "home") : "";
      return {
        ...current,
        kind: nextKind,
        institutionId: keepInstitution ? (current.institutionId || originalInstitutionId) : "",
        counterpartyId: nextKind === "settlement" ? (current.counterpartyId || account.counterpartyId || "") : "",
        loanType: nextLoanType,
        isConsumerLoan: nextKind === "loan" && nextLoanType === "consumer" ? "true" : "false",
        investProductType: nextProductType,
      };
    });
  };
  const setField = (key: string, value: string) => setForm((current) => ({ ...current, [key]: value }));
  const setLoanField = (key: string, value: string) => setLoanForm((current) => ({ ...current, [key]: value }));
  const inputClass = "h-8 w-full rounded-md border border-slate-200 bg-white px-2 text-sm text-slate-800 outline-none focus:border-blue-400 focus:ring-1 focus:ring-blue-100 disabled:bg-slate-100 disabled:text-slate-400";

  const currentCurrency = normalizeCurrency(form.currency || "CNY");

  return (
    <>
      {showTrigger ? (
        <span
          className="page-title cursor-pointer"
          onDoubleClick={() => { void openEditor(); }}
          title={`${accountLabel || account.name} · ${t("accountTypeQuickEdit.openInSettingsHint")}`}
        >{accountLabel || account.name}</span>
      ) : null}
      {open && typeof document !== "undefined" ? createPortal(
        <ModalLayer className="fixed inset-0 flex items-center justify-center overflow-y-auto bg-slate-950/30 p-4" onMouseDown={() => !saving && setOpen(false)}>
          <div className="max-h-[calc(100dvh-2rem)] w-[720px] max-w-[calc(100vw-2rem)] overflow-y-auto rounded-xl border border-slate-200 bg-white p-4 shadow-xl" role="dialog" aria-modal="true" onMouseDown={(event) => event.stopPropagation()}>
            <div className="mb-3 flex items-center justify-between"><h2 className="text-sm font-semibold text-slate-800">{t("settings.accounts.editTitle", { name: account.name })}</h2><button type="button" className="secondary-button inline-flex h-8 w-8 items-center justify-center px-0 text-slate-600" onClick={() => setOpen(false)} title={t("common.close")} aria-label={t("common.close")}><X className="h-4 w-4" /></button></div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-3">
              <Field label={t("settings.accounts.name")}><input value={form.name ?? ""} onChange={(event) => setField("name", event.target.value)} className={inputClass} /></Field>
              <Field label={t("settings.accounts.type")}>{isFixedAssetAccount || loanAccountEditLocked ? <input value={isFixedAssetAccount ? t("txForm.fixedAssetToggle") : t(`account.kind.${kind}`)} readOnly className={`${inputClass} bg-slate-50 text-slate-500`} /> : <select value={kind} onChange={(event) => changeAccountKind(event.target.value as AccountKindValue)} disabled={kindSelectDisabled} className={inputClass}>{selectableAccountKinds.map((value) => <option key={value} value={value}>{t(`account.kind.${value}`)}</option>)}</select>}
              </Field>
              {kind === "loan" ? <Field label={t("settings.accounts.loanCategory")}><select value={form.loanCategoryId || loanCategories[0]?.id || ""} onChange={(event) => setField("loanCategoryId", event.target.value)} className={inputClass}>{loanCategories.map((category) => <option key={category.id} value={category.id}>{category.isSystem ? t(`loan.type.${category.baseType}`) : category.name}</option>)}</select></Field> : null}
              {isFixedAssetAccount && <Field label={t("fixedAssetEdit.assetType")}><select value={form.fixedAssetType || "property"} disabled={loanAccountEditLocked} onChange={(event) => setField("fixedAssetType", event.target.value)} className={inputClass}>{FIXED_ASSET_TYPES.map((value) => <option key={value} value={value}>{t(`fixedAsset.type.${value}`)}</option>)}</select></Field>}
              <Field label={t("settings.accounts.owner")}><select value={form.groupId ?? ""} disabled={loanAccountEditLocked} onChange={(event) => setField("groupId", event.target.value)} className={inputClass}><option value="">{t("settings.accounts.selectOwner")}</option>{groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}</select></Field>
              {supportsInstitution && !isFixedAssetAccount && <Field label={t("settings.accounts.institution")}><select value={form.institutionId ?? ""} disabled={loanAccountEditLocked} onChange={(event) => setForm((current) => ({
                ...current,
                institutionId: event.target.value,
                // 主卡按机构筛选：换机构后原主卡必然不在候选里。
                primaryCardId: "",
              }))} className={inputClass}><option value="">{t("settings.accounts.selectInstitution")}</option>{filteredInstitutions.map((institution) => <option key={institution.id} value={institution.id}>{institutionFullName(institution)}</option>)}</select></Field>}
              {kind === "settlement" && account.agreementAnnualRate !== undefined && (
                <>
                  <Field label={t("liabilityTx.agreementAnnualRate")}><input value={form.agreementAnnualRate ?? ""} onChange={(event) => setField("agreementAnnualRate", event.target.value)} inputMode="decimal" className={inputClass} /></Field>
                  <Field label={t("liabilityTx.agreementTerm")}><input type="number" min={1} value={form.agreementTermValue ?? ""} onChange={(event) => setField("agreementTermValue", event.target.value)} className={inputClass} /></Field>
                  <Field label={t("liabilityTx.agreementDueDate")}><DateStepper value={form.agreementDueDate ?? ""} onChange={(value) => setField("agreementDueDate", value)} className={`!h-8 ${inputClass}`} /></Field>
                </>
              )}
              {kind === "settlement" && <Field label={t("txForm.counterparty")}><select value={form.counterpartyId ?? ""} onChange={(event) => setField("counterpartyId", event.target.value)} className={inputClass}><option value="">{t("liabilityTx.placeholder.selectCounterparty")}</option>{settlementCounterparties.map((counterparty) => <option key={counterparty.id} value={counterparty.id}>{counterparty.shortName?.trim() || counterparty.name}</option>)}</select></Field>}
              <Field label={t("settings.accounts.currency")}>
                {loanAccountEditLocked || hasRecords ? (
                  <input value={currentCurrency} readOnly className={`${inputClass} bg-slate-50 text-slate-500`} />
                ) : (
                  <CurrencySmartSelect
                    value={currentCurrency}
                    onChange={(val) => setField("currency", val)}
                    labelSystem={(code) => t(`entityForm.currency.${code.toLowerCase()}`, { defaultValue: code })}
                    // 本面板其它字段都是 `inputClass` 的 h-8，货币下拉跟着走紧凑尺寸。
                    density="compact"
                  />
                )}
              </Field>
              {isInvestment && !isFixedAssetAccount && <Field label={t("settings.accounts.investmentAccountType")}><select value={productType} disabled={hasRecords} onChange={(event) => setField("investProductType", event.target.value)} className={inputClass}>{PRODUCT_TYPES.map((value) => <option key={value} value={value}>{t(`investment.product.${value}`)}</option>)}</select></Field>}
              {showCostBasis && <Field label={t("settings.accounts.costBasisMethod")}><select value={form.costBasisMethod || "moving_avg"} onChange={(event) => setField("costBasisMethod", event.target.value)} className={inputClass}><option value="moving_avg">{t("settings.accounts.movingAverage")}</option><option value="fifo">{t("settings.accounts.fifo")}</option><option value="lifo">{t("settings.accounts.lifo")}</option></select></Field>}
              {isInvestment && productType === "fund" && <Field label={t("settings.accounts.fundUnitsDecimals")}><input value={form.fundUnitsDecimals ?? "2"} onChange={(event) => setField("fundUnitsDecimals", event.target.value)} className={inputClass} inputMode="numeric" /></Field>}
              {isInvestment && supportsTradingCalendarForAccount(kind, productType) && <Field label={t("settings.accounts.tradingCalendar")}><select value={form.tradingCalendar || "cn_fund"} onChange={(event) => setField("tradingCalendar", event.target.value)} className={inputClass}>{TRADING_CALENDARS.map((value) => <option key={value} value={value}>{t(`tradingCalendar.${value}`)}</option>)}</select></Field>}
              {/* 账单日 / 还款日 / 额度都是主卡属性：附属卡一律从主卡继承，这里不再询问。 */}
              {isCredit && !isSupplementaryCard && <Field label={t("settings.accounts.billingDayLabel")}><input value={form.billingDay ?? ""} onChange={(event) => setField("billingDay", event.target.value)} className={inputClass} inputMode="numeric" placeholder={t("entityForm.billingDayPlaceholder")} /></Field>}
              {isCredit && !isSupplementaryCard && <Field label={t("settings.accounts.billingDayTxPeriodLabel")}><select value={form.billingDayTxPeriod || "current"} onChange={(event) => setField("billingDayTxPeriod", event.target.value)} className={inputClass}><option value="current">{t("settings.accounts.billingDayTxPeriod.current")}</option><option value="next">{t("settings.accounts.billingDayTxPeriod.next")}</option></select></Field>}
              {isCredit && !isSupplementaryCard && <Field label={t("settings.accounts.repaymentDayModeLabel")}><select value={form.repaymentDayMode || "fixed"} onChange={(event) => setField("repaymentDayMode", event.target.value)} className={inputClass}><option value="fixed">{t("entityForm.repaymentDayMode.fixed")}</option><option value="offset">{t("entityForm.repaymentDayMode.offset")}</option></select></Field>}
              {isCredit && !isSupplementaryCard && form.repaymentDayMode !== "offset" && <Field label={t("settings.accounts.repaymentDayLabel")}><input value={form.repaymentDay ?? ""} onChange={(event) => setField("repaymentDay", event.target.value)} className={inputClass} inputMode="numeric" placeholder={t("entityForm.dayRangePlaceholder")} /></Field>}
              {isCredit && !isSupplementaryCard && form.repaymentDayMode === "offset" && <Field label={t("settings.accounts.repaymentOffsetDaysLabel")}><input value={form.repaymentOffsetDays ?? ""} onChange={(event) => setField("repaymentOffsetDays", event.target.value)} className={inputClass} inputMode="numeric" placeholder={t("entityForm.repaymentOffsetDaysPlaceholder")} /></Field>}
              {isCredit && !isSupplementaryCard && <Field label={t("settings.accounts.creditLimitLabel")}><CalcInput value={form.creditLimit ?? ""} onChange={(value) => setField("creditLimit", value)} label={t("settings.accounts.creditLimitLabel")} precision={2} inputClassName={inputClass} /></Field>}
              {supportsLastFour && <Field label={t("settings.accounts.lastFourLabel")}><input value={form.numberMasked ?? ""} onChange={(event) => setField("numberMasked", event.target.value)} className={inputClass} /></Field>}
              {isCredit && <Field label={t("settings.accounts.cardRole")}><select
                value={form.cardRole || "primary"}
                onChange={(event) => setForm((current) => ({
                  ...current,
                  cardRole: event.target.value,
                  ...(event.target.value === "supplementary"
                    ? {} : { cardHolderName: "", primaryCardId: "" }),
                }))}
                className={inputClass}
              >
                <option value="primary">{t("settings.accounts.cardRolePrimary")}</option>
                <option value="supplementary">{t("settings.accounts.cardRoleSupplementary")}</option>
              </select></Field>}
              {/* 附属卡的账单无条件并入主卡，账单模式对它无意义，不显示。 */}
              {isCredit && !isSupplementaryCard && <Field label={t("settings.accounts.billMode")}><select
                value={form.creditBillMode === "supplementary" ? "separate" : form.creditBillMode || "separate"}
                onChange={(event) => setField("creditBillMode", event.target.value)}
                className={inputClass}
              >
                <option value="separate">{t("settings.accounts.separateBill")}</option>
                <option value="consolidated">{t("settings.accounts.consolidatedBill")}</option>
              </select>
              {form.creditBillMode === "consolidated" && <span className="mt-1 block text-[11px] leading-4 text-slate-400">{t("settings.accounts.consolidatedBillHint")}</span>}
            </Field>}
              {isSupplementaryCard && <Field label={t("settings.accounts.cardHolderName")}><input value={form.cardHolderName ?? ""} onChange={(event) => setField("cardHolderName", event.target.value)} className={inputClass} /></Field>}
              {isSupplementaryCard && <Field label={t("settings.accounts.primaryCard")}>
                <SmartSelect mode="single" value={form.primaryCardId ?? ""} onChange={(id) => setField("primaryCardId", id)} options={primaryCardOptions} placeholder={t("settings.accounts.selectPrimaryCard")} searchable />
                <span className="mt-1 block text-[11px] leading-4 text-slate-400">{t("settings.accounts.supplementaryBillingInheritHint")}</span>
              </Field>}

            </div>
            <Field label={t("settings.accounts.note")}><ClearableNoteField multiline value={form.note ?? ""} onValueChange={(value) => setField("note", value)} className="min-h-20 w-full rounded-md border border-slate-200 bg-white px-2 py-1.5 text-sm text-slate-800 outline-none focus:border-blue-400 focus:ring-1 focus:ring-blue-100 disabled:bg-slate-100 disabled:text-slate-400" /></Field>
            {loanDetails ? (
              <section className="mt-4 border-t border-slate-200 pt-4">
                <h3 className="mb-3 text-sm font-semibold text-slate-800">{t("accountTypeQuickEdit.loanDetails")}</h3>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-3">
                  <Field label={t("txForm.date")}><DateStepper value={loanDetails.defaultDate} disabled onChange={() => {}} className={`!h-8 !bg-slate-50 !text-slate-500 ${inputClass}`} /></Field>
                  <Field label={t("liabilityTx.totalBorrowing")}><CalcInput value={loanForm.principal ?? ""} disabled={loanAccountEditLocked} onChange={(value) => setLoanField("principal", value)} label={t("liabilityTx.totalBorrowing")} precision={2} inputClassName={inputClass} /></Field>
                  <Field label={t("liabilityTx.repaymentMethod")}><select value={loanForm.repaymentMethod ?? ""} disabled={loanAccountEditLocked} onChange={(event) => setLoanField("repaymentMethod", event.target.value)} className={inputClass}><option value={EQUAL_PAYMENT_REPAYMENT_METHOD}>{t("liabilityTx.method.equalInstallment")}</option><option value={EQUAL_PRINCIPAL_REPAYMENT_METHOD}>{t("liabilityTx.method.equalPrincipal")}</option><option value={INSTALLMENT_REPAYMENT_METHOD}>{t("liabilityTx.method.interestFreeInstallment")}</option><option value={INTEREST_FIRST_REPAYMENT_METHOD}>{t("liabilityTx.method.interestFirstThenPrincipal")}</option></select></Field>
                  <Field label={t("liabilityTx.totalRuns")}><input value={loanForm.totalRuns ?? ""} disabled={loanAccountEditLocked} onChange={(event) => setLoanField("totalRuns", event.target.value)} className={inputClass} inputMode="numeric" /></Field>
                  <Field label={t("liabilityShell.rateAdjust.annualRateLabel")}><input value={loanForm.annualRate ?? ""} disabled={loanAccountEditLocked} onChange={(event) => setLoanField("annualRate", event.target.value)} className={inputClass} inputMode="decimal" /></Field>
                  <Field label={t("regularInvest.repaymentIntervalMonths")}><input value={loanForm.repaymentIntervalMonths ?? ""} disabled={loanAccountEditLocked} onChange={(event) => setLoanField("repaymentIntervalMonths", event.target.value)} className={inputClass} inputMode="numeric" /></Field>
                  {loanDetailsUsesLpr ? <Field label={t("liabilityTx.mortgageLprDiscount")}><input value={loanForm.mortgageLprDiscount ?? ""} disabled={loanAccountEditLocked} onChange={(event) => setLoanField("mortgageLprDiscount", event.target.value)} className={inputClass} inputMode="decimal" /></Field> : null}
                  {loanDetailsIsCollateralLoan ? <Field label={t("liabilityTx.accountLabel.postingAccount")}><select value={loanForm.cashAccountId ?? ""} disabled={loanAccountEditLocked} onChange={(event) => setLoanField("cashAccountId", event.target.value)} className={inputClass}><option value="">{t("txForm.selectPlaceholder")}</option>{cashAccounts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field> : null}
                </div>
                {!loanDetailsIsHomeLoan ? <label className={`mt-3 flex items-center gap-2 text-xs text-slate-600 ${loanAccountEditLocked ? "cursor-not-allowed opacity-70" : ""}`}><input type="checkbox" checked={loanForm.autoDebit === "true"} disabled={loanAccountEditLocked} onChange={(event) => setLoanField("autoDebit", event.target.checked ? "true" : "false")} className="h-3.5 w-3.5 accent-blue-600" />{t("liabilityTx.autoDebitLabel")}</label> : null}
                {loanDetailsIsHomeLoan || loanForm.autoDebit === "true" ? (
                  <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                    {loanDetailsIsHomeLoan ? null : <Field label={t("liabilityTx.firstBillDate")}><DateStepper value={loanForm.firstBillDate ?? ""} disabled={loanAccountEditLocked} onChange={(value) => setLoanField("firstBillDate", value)} className={`!h-8 ${inputClass}`} /></Field>}
                    <Field label={t("liabilityTx.autoDebitDate")}><DateStepper value={loanForm.autoDebitFirstDate ?? ""} disabled={loanAccountEditLocked} onChange={(value) => setLoanField("autoDebitFirstDate", value)} className={`!h-8 ${inputClass}`} /></Field>
                    <Field label={t("liabilityTx.autoDebitAccount")}><select value={loanDetailsIsCollateralLoan ? loanForm.autoDebitCashAccountId ?? "" : loanForm.cashAccountId ?? ""} onChange={(event) => setLoanField(loanDetailsIsCollateralLoan ? "autoDebitCashAccountId" : "cashAccountId", event.target.value)} className={inputClass}><option value="">{t("txForm.selectPlaceholder")}</option>{cashAccounts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>
                  </div>
                ) : (
                  <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <Field label={t("liabilityTx.firstBillDate")}><DateStepper value={loanForm.firstBillDate ?? ""} disabled={loanAccountEditLocked} onChange={(value) => setLoanField("firstBillDate", value)} className={`!h-8 ${inputClass}`} /></Field>
                    <Field label={t("liabilityTx.firstRepaymentDate")}><DateStepper value={loanForm.firstRepaymentDate ?? ""} disabled={loanAccountEditLocked} onChange={(value) => setLoanField("firstRepaymentDate", value)} className={`!h-8 ${inputClass}`} /></Field>
                  </div>
                )}
              </section>
            ) : null}
            {error ? <p className="mt-3 text-sm text-red-600">{error}</p> : null}
            <div className="mt-4 flex justify-end gap-2"><button type="button" className="rounded bg-blue-600 px-3 py-2 text-sm text-white disabled:opacity-50" onClick={save} disabled={saving}>{saving ? t("accountTypeQuickEdit.saving") : t("common.save")}</button></div>
          </div>
        </ModalLayer>, document.body,
      ) : null}
      {accountDialogOpen ? (
        <AccountEditDialog accountId={account.id} onClose={() => { setAccountDialogOpen(false); }} />
      ) : null}
    </>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <label className="block text-xs text-slate-500">{label}<span className="mt-1 block">{children}</span></label>;
}
