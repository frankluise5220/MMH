"use client";

import { ArrowLeftRight, ArrowRight,  ChevronDown, ChevronUp } from "lucide-react";
import { useState, useEffect, useRef, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { CalcInput } from "./CalcInput";
import { ClearableNoteField } from "./ClearableNoteField";
import { DateStepper } from "./DateStepper";
/** 记账弹窗整窗外壳（FT 卡片 + 页签 + 固定页脚 + 高度锁定），与 理财/债券/存款 弹窗共用。 */
import { EntryModalShell } from "./EntryModalShell";
import { SmartSelect, type SmartSelectOption, type SmartSelectProps } from "./SmartSelect";
import { useAccountSSFilter } from "./accountSSFilter";
import { CATEGORY_SMART_SELECT_BEHAVIOR, type CategorySmartSelectOption } from "./categorySmartSelect";
import { NestedAddModal } from "./EntityCreateForm";
import { useI18n } from "@/lib/i18n";
import { scheduledTaskTypeLabel, type LoanScheduledPlanRole, type ScheduledTaskType } from "@/lib/scheduled-task";
import { recordRecentAccounts, sortByAccountUsage, useAccountUsage } from "@/lib/client/recentAccounts";
import { APP_PREFS_EVENT, getSidebarHideInitialDataPreference } from "@/lib/client/appPreferences";
import { REQUIRED_FIELD_CLASS } from "@/lib/client/required-field";
import { useCloseOnNavigation } from "@/lib/client/useCloseOnNavigation";
import { runBackgroundCommit } from "@/lib/client/background-commit";
import { showToast } from "@/lib/client/confirm-dialog";
import { formatDateUtc, lastDayOfMonthUtc, todayDateLocalYmd } from "@/lib/date-utils";
import { formatAmountDraft } from "@/lib/format";
import { decodeYearlyExecutionDay, encodeYearlyExecutionDay, isYearlyExecutionDay } from "@/lib/scheduled-task-date";
import {
  INSTALLMENT_REPAYMENT_METHOD,
  allowsZeroAnnualRateRepaymentMethod,
  normalizeLoanRepaymentMethod,
} from "@/lib/loan-repayment";

const INTERVAL_LABELS: Record<string, string> = {
  once: "regularInvest.interval.once",
  day: "regularInvest.interval.day",
  week: "regularInvest.interval.week",
  month: "regularInvest.interval.month",
  year: "regularInvest.interval.year",
};

// 表单顶部页签 = 任务模板。还贷款的计划虽然由贷款账户的还款安排自动生成，
// 但编辑它时表单必须有自己的一格来承接 activeTabId，否则上方没有任何激活标签
// （点在「系统计划任务」里编辑还贷款，却看不到自己属于哪一类）。所以单列一项。
const TASK_TYPE_OPTIONS: Array<{ value: ScheduledTaskType; labelKey: string }> = [
  { value: "fund_regular_invest", labelKey: "detailView.fundRegularInvest" },
  { value: "metal_regular_invest", labelKey: "regularInvest.taskType.metalRegularInvest" },
  { value: "transfer", labelKey: "transaction.type.transfer" },
  { value: "loan_repayment", labelKey: "regularInvest.taskType.loanRepayment" },
  { value: "insurance_premium", labelKey: "regularInvest.taskType.insurancePremium" },
  { value: "income", labelKey: "transaction.type.income" },
  { value: "expense", labelKey: "transaction.type.expense" },
];

type SingleSmartSelectBehavior = Extract<SmartSelectProps, { mode: "single" }>["behavior"];

const REGULAR_INVEST_CATEGORY_SMART_SELECT_BEHAVIOR = {
  ...CATEGORY_SMART_SELECT_BEHAVIOR,
  density: "regular",
} satisfies SingleSmartSelectBehavior;

const ACCOUNT_KIND_LABEL_KEYS: Record<string, string> = {
  cash: "account.kind.cash",
  bank_debit: "account.kind.bank_debit",
  bank_credit: "account.kind.bank_credit",
  ewallet: "account.kind.ewallet",
  deposit: "account.kind.deposit",
  investment: "account.kind.investment",
  loan: "account.kind.loan",
  insurance: "account.kind.insurance",
  other: "account.kind.other",
  // 历史别名，库里不存在该 kind：统一按借记卡显示。
  bank_savings: "account.kind.bank_debit",
};

function accountKindLabel(t: (key: string) => string, kind: string) {
  const labelKey = ACCOUNT_KIND_LABEL_KEYS[kind];
  return labelKey ? t(labelKey) : kind;
}

const LOAN_REPAYMENT_METHOD_OPTIONS = ["等额本息", "等额本金", INSTALLMENT_REPAYMENT_METHOD, "自由还款", "先还利息一次性还本"];
const LOAN_REPAYMENT_METHOD_LABEL_KEYS = new Map([
  [LOAN_REPAYMENT_METHOD_OPTIONS[0], "liabilityTx.method.equalInstallment"],
  [LOAN_REPAYMENT_METHOD_OPTIONS[1], "liabilityTx.method.equalPrincipal"],
  [INSTALLMENT_REPAYMENT_METHOD, "liabilityTx.method.interestFreeInstallment"],
  [LOAN_REPAYMENT_METHOD_OPTIONS[3], "liabilityTx.method.freeRepayment"],
  [LOAN_REPAYMENT_METHOD_OPTIONS[4], "liabilityTx.method.interestFirstThenPrincipal"],
]);
const FIXED_LOAN_REPAYMENT_METHODS = new Set(["等额本息", "等额本金", INSTALLMENT_REPAYMENT_METHOD, "先还利息一次性还本"]);

function parseLoanAnnualRateInput(value: string, allowZero: boolean) {
  const text = value.trim();
  if (!text) return allowZero ? 0 : null;
  const parsed = Number(text);
  if (!Number.isFinite(parsed)) return null;
  return allowZero ? (parsed >= 0 ? parsed : null) : (parsed > 0 ? parsed : null);
}

type SaveAction = (formData: FormData) => Promise<{ ok: true } | { ok: false; error: string; code?: string }>;
type ApiAction = (payload: any) => Promise<{ ok: boolean; error?: string; message?: string; code?: string }>;
type NestedFieldData = Record<string, Array<{ id: string; name: string; type?: string }>>;

function getRegularInvestSaveErrorMessage(
  result: { error?: string; message?: string; code?: string } | undefined,
  t: (key: string, params?: Record<string, string | number>) => string,
) {
  if (result?.code === "NEXT_RUN_DATE_BEFORE_START_DATE") {
    return t("regularInvest.alert.nextRunDateBeforeStartDate");
  }
  return result?.error || result?.message || t("regularInvest.alert.saveFailed");
}

/**
 * 新建计划的默认保存通道：调用方既没传 server action 也没传 apiAction 时（例如
 * 「基金资料」页就地新增本基金的计划），直接打同一个 REST 接口。
 * 以前这种情况会弹「保存入口未配置」，等于资料页的新增按钮永远存不下来。
 */
async function postRegularInvestCreate(
  payload: any,
): Promise<{ ok: boolean; error?: string; message?: string; code?: string }> {
  try {
    const res = await fetch("/api/v1/regular-invest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => null);
    if (!data) return { ok: false, error: `HTTP ${res.status}` };
    return data as { ok: boolean; error?: string; message?: string; code?: string };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "" };
  }
}

function toDateInput(value?: string | Date | null): string {
  if (!value) return "";
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : "";
}

function todayInput(): string {
  return todayDateLocalYmd();
}

function parseDateInput(value: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return Number.isFinite(date.getTime()) ? date : null;
}

function weekdayFromDateInput(value: string): string {
  const date = parseDateInput(value);
  if (!date) return "";
  const weekday = date.getUTCDay();
  return String(weekday === 0 ? 7 : weekday);
}

function firstWeekdayInMonth(year: number, month: number, weekday: number): string {
  const firstDate = new Date(Date.UTC(year, month, 1));
  const firstWeekday = firstDate.getUTCDay() === 0 ? 7 : firstDate.getUTCDay();
  const offset = (weekday - firstWeekday + 7) % 7;
  return formatDateUtc(new Date(Date.UTC(year, month, 1 + offset)));
}

function weeklyExecutionDateInStartMonth(startDateValue: string, executionDay: string): string {
  const startDate = parseDateInput(startDateValue);
  if (!startDate) return startDateValue;
  const weekday = Number(executionDay);
  if (!Number.isInteger(weekday) || weekday < 1 || weekday > 7) return startDateValue;

  const year = startDate.getUTCFullYear();
  const month = startDate.getUTCMonth();
  let candidate = new Date(firstWeekdayInMonth(year, month, weekday) + 'T00:00:00.000Z');
  while (candidate < startDate) candidate = new Date(candidate.getTime() + 7 * 24 * 60 * 60 * 1000);
  return formatDateUtc(candidate);
}

function monthlyExecutionDateInStartMonth(startDateValue: string, executionDay: string): string {
  const startDate = parseDateInput(startDateValue);
  if (!startDate) return startDateValue;
  const day = Number(executionDay);
  if (!Number.isInteger(day) || day < 1 || day > 31) return startDateValue;

  const year = startDate.getUTCFullYear();
  const month = startDate.getUTCMonth();
  let candidate = new Date(Date.UTC(year, month, Math.min(day, lastDayOfMonthUtc(year, month))));
  if (candidate < startDate) {
    const nextYear = month === 11 ? year + 1 : year;
    const nextMonth = (month + 1) % 12;
    candidate = new Date(Date.UTC(nextYear, nextMonth, Math.min(day, lastDayOfMonthUtc(nextYear, nextMonth))));
  }
  return formatDateUtc(candidate);
}

function yearlyExecutionDateInStartYear(startDateValue: string, executionDay: string): string {
  const startDate = parseDateInput(startDateValue);
  const encoded = parseInt(executionDay, 10);
  if (!startDate || !Number.isFinite(encoded) || !isYearlyExecutionDay(encoded)) return startDateValue;
  let decoded = decodeYearlyExecutionDay(encoded, startDate.getUTCFullYear());
  if (decoded && decoded < startDate) decoded = decodeYearlyExecutionDay(encoded, startDate.getUTCFullYear() + 1);
  return decoded ? formatDateUtc(decoded) : startDateValue;
}

function secondaryExecutionDateInStartPeriod(
  startDateValue: string,
  unit: string,
  encodedExecutionDay: string,
): string {
  const startDate = parseDateInput(startDateValue);
  const encoded = parseInt(encodedExecutionDay, 10);
  if (!startDate || !Number.isFinite(encoded)) return "";
  if (unit === "week") {
    if (encoded < 1 || encoded > 7) return "";
    return weeklyExecutionDateInStartMonth(startDateValue, String(encoded));
  }
  if (unit === "month") {
    if (encoded < 1 || encoded > 31) return "";
    return formatDateUtc(new Date(Date.UTC(
      startDate.getUTCFullYear(),
      startDate.getUTCMonth(),
      Math.min(encoded, lastDayOfMonthUtc(startDate.getUTCFullYear(), startDate.getUTCMonth())),
    )));
  }
  if (unit === "year" && isYearlyExecutionDay(encoded)) {
    const date = decodeYearlyExecutionDay(encoded, startDate.getUTCFullYear());
    return date ? formatDateUtc(date) : "";
  }
  return "";
}

// Execution-day bounds are anchored to the plan's effective date. In edit mode
// the same field is the next run date, but it may still be moved within the
// plan's effective-date boundary.
function executionDayBounds(value: string, minDate?: string): { min: string; max: string } {
  return {
    min: minDate || value || "1900-01-01",
    max: "2999-12-31",
  };
}

// Secondary execution-day bounds. The second execution day must fall within
// the same period as the primary execution day (same week for weekly, same
// month for monthly, same year for yearly) AND be strictly after the primary
// execution day.
function secondaryExecutionDayBounds(primaryDate: string, unit: string): { min: string; max: string } {
  const date = parseDateInput(primaryDate);
  if (!date) return { min: "1900-01-01", max: "2999-12-31" };
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const dayAfter = new Date(Date.UTC(year, month, date.getUTCDate() + 1));
  if (unit === "week") {
    const dow = date.getUTCDay();
    const mondayOffset = dow === 0 ? -6 : 1 - dow;
    const sunday = new Date(Date.UTC(year, month, date.getUTCDate() + mondayOffset + 6));
    return { min: formatDateUtc(dayAfter), max: formatDateUtc(sunday) };
  }
  if (unit === "month") {
    return {
      min: formatDateUtc(dayAfter),
      max: formatDateUtc(new Date(Date.UTC(year, month, lastDayOfMonthUtc(year, month)))),
    };
  }
  if (unit === "year") {
    return {
      min: formatDateUtc(dayAfter),
      max: formatDateUtc(new Date(Date.UTC(year, 11, 31))),
    };
  }
  return { min: "1900-01-01", max: "2999-12-31" };
}

function serializeExecutionDay(executionDay: string): number | null {
  const trimmed = executionDay.trim();
  if (!trimmed) return null;
  const parsed = parseInt(trimmed, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function serializeSecondaryExecutionDay(executionDate: string, unit: string): number | null {
  const date = parseDateInput(executionDate);
  if (!date) return null;
  if (unit === "week") {
    const weekday = date.getUTCDay();
    return weekday === 0 ? 7 : weekday;
  }
  if (unit === "month") return date.getUTCDate();
  return unit === "year" ? encodeYearlyExecutionDay(date) : null;
}

function remainingRunsInput(totalRuns?: number | null, executedRuns?: number | null): string {
  if (totalRuns == null) return "";
  return String(Math.max(0, totalRuns - Math.max(0, executedRuns ?? 0)));
}

function serializeTotalRunsFromRemaining(remainingRuns: string, executedRuns?: number | null): number | null {
  const trimmed = remainingRuns.trim();
  if (!trimmed) return null;
  const remaining = parseInt(trimmed, 10);
  if (!Number.isFinite(remaining) || remaining <= 0) return null;
  return remaining + Math.max(0, executedRuns ?? 0);
}

function positiveIntervalValue(value: string) {
  const parsed = parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

function clampIntervalValue(value: string | number, delta: number) {
  const current = typeof value === "number" ? value : positiveIntervalValue(value);
  return String(Math.max(1, current + delta));
}

function normalizeBiweekFormData(intervalUnit: string, intervalValue: string) {
  if (intervalUnit !== "biweek") return { intervalUnit, intervalValue };
  const value = positiveIntervalValue(intervalValue) * 2;
  return { intervalUnit: "week", intervalValue: String(value) };
}

function stripDefaultGroupLabel(label?: string) {
  return (label ?? "").trim().replace(new RegExp(`^${"\u6240\u6709\u4eba"}\\s*[/\uFF0F]\\s*`), "");
}

function stripDefaultGroupOptions(options: SmartSelectOption[]) {
  const defaultGroupName = "\u6240\u6709\u4eba";
  const defaultGroupIds = new Set(
    options
      .filter((option) => option.isHeader && option.label.trim() === defaultGroupName)
      .map((option) => option.id),
  );

  if (defaultGroupIds.size === 0) return options;

  return options
    .filter((option) => !(option.isHeader && defaultGroupIds.has(option.id)))
    .map((option) => defaultGroupIds.has(option.parentId ?? "") ? { ...option, parentId: undefined } : option);
}

function isOrdinaryTaskType(taskType: ScheduledTaskType) {
  return taskType === "income" || taskType === "expense";
}

/**
 * 存款/债券三动作计划在「计划任务」表单里按普通模板渲染（2026-09-30 用户裁定）：
 * - 利息生成 → income（收入模板：目标账户=存款账户，可选分类）
 * - 利息取出 / 本金取出 → transfer（转账模板：存款账户→资金账户）
 * 保存时仍提交原始 taskType（deposit 与 bond 系列），后端据此保留 memo.type 与存单关联，
 * 不破坏执行器路由。展示类型只用于决定表单渲染哪些控件。
 */
function planFormDisplayTaskType(taskType: ScheduledTaskType): ScheduledTaskType {
  if (taskType === "deposit_interest_accrual" || taskType === "bond_interest_accrual") return "income";
  if (
    taskType === "deposit_interest_payout" ||
    taskType === "deposit_maturity" ||
    taskType === "bond_interest_payout" ||
    taskType === "bond_maturity"
  ) {
    return "transfer";
  }
  return taskType;
}

function cleanOptionLabel(label?: string) {
  return (label ?? "").replace(/\u3000/g, "").trim();
}

interface RegularInvestFormData {
  taskType: ScheduledTaskType;
  accountId: string;
  fundCode: string;
  fundName: string;
  planName: string;
  categoryId: string;
  categoryName: string;
  insuranceProductId: string;
  policyholderGroupId: string;
  /** 贵金属积存：品种与计量单位（metal_regular_invest 专用） */
  metalTypeId: string;
  metalTypeName: string;
  metalUnitId: string;
  metalUnitName: string;
  note: string;
  amount: string;
  intervalUnit: string;
  intervalValue: string;
  startDate: string;
  nextRunDate: string;
  weeklyExecutionDate: string;
  secondaryWeeklyExecutionDate: string;
  monthlyExecutionDate: string;
  yearlyExecutionDate: string;
  secondaryMonthlyExecutionDate: string;
  secondaryYearlyExecutionDate: string;
  endDate: string;
  totalRuns: string;
  executionDay: string;
  cashAccountId: string;
  feeRate: string;
  confirmDays: string;
  arrivalDays: string;
  annualRate: string;
  repaymentMethod: string;
  repaymentIntervalMonths: string;
  skipPendingPreceding: boolean;
}

/** 「选还款表」下拉的一行：期次 / 应还日 / 该期应还本息。 */
export type LoanSchedulePickRow = {
  period: number;
  date: string;
  payment: number;
  principal: number;
  interest: number;
  remainingPrincipal: number;
};

/** 还款表（服务端 buildLiabilityRepaymentScheduleRows 的输出）里本表单只关心支付行。 */
type LoanRepaymentScheduleLike = {
  rows: Array<{
    rowType: string;
    period: number;
    date: string;
    payment: number;
    principal: number;
    interest: number;
    remainingPrincipal: number;
  }>;
} | null;

interface EditData {
  id: string;
  taskType?: ScheduledTaskType;
  taskInsuranceProductId?: string | null;
  /** 贵金属积存计划的品种与计量单位（memo 解出后由调用方下发） */
  taskMetalTypeId?: string | null;
  taskMetalTypeName?: string | null;
  taskMetalUnitId?: string | null;
  taskMetalUnitName?: string | null;
  taskCategoryId?: string | null;
  taskCategoryName?: string | null;
  taskNote?: string | null;
  taskTitle?: string | null;
  taskSystemSource?: { kind: "deposit" | "bond"; name: string; linked: boolean } | null;
  accountId: string;
  fundCode: string;
  fundName: string | null;
  planName?: string | null;
  amount: number;
  intervalUnit: string;
  intervalValue: number;
  executionDay: number | null;
  secondaryExecutionDay: number | null;
  startDate: string;
  nextRunDate?: string | null;
  lastRunDate?: string | null;
  endDate: string | null;
  totalRuns: number | null;
  executedRuns?: number | null;
  cashAccountId: string | null;
  feeRate: number | null;
  confirmDays: number | null;
  arrivalDays: number | null;
  annualRate?: number | null;
  repaymentMethod?: string | null;
  repaymentIntervalMonths?: number | null;
  taskLoanPlanRole?: LoanScheduledPlanRole | null;
  skipPendingPreceding: boolean;
}

/**
 * Unified recurring-investment plan form component (create + edit).
 *
 * Two modes:
 * - create: create a new recurring investment plan
 * - edit: modify an existing plan (fund code is not changeable)
 *
 * Two submit paths:
 * 1. Server Action (home page) — action prop + submitMethod="serverAction"
 * 2. API (recurring investment page) — submitMethod="api" (default)
 */
export function RegularInvestForm({
  accountId,
  accountLabel,
  investmentAccounts,
  metalAccounts,
  cashAccounts,
  loanAccounts,
  transferTargetAccounts,
  ordinaryAccounts,
  insuranceProductOptions,
  investmentAccountSSOptions,
  cashAccountSSOptions,
  transferTargetAccountSSOptions,
  ordinaryAccountSSOptions,
  incomeCategoryOptions,
  expenseCategoryOptions,
  nestedFieldData,
  prefilledFundCode,
  prefilledFundName,
  prefilledAccountId,
  prefilledCashAccountId,
  prefilledFeeRate,
  prefilledConfirmDays,
  prefilledArrivalDays,
  lastUsedCashAccountId,
  defaultInvestProductType = null,
  showTriggerButton = true,
  open,
  onOpenChange,
  action,
  apiAction,
  mode = "create",
  editData,
  editAccountLabel,
  repaymentSchedule,
  submitMethod = "api",
  onSuccess,
}: {
  accountId: string;
  accountLabel?: string;
  investmentAccounts?: { id: string; name: string; label: string }[];
  /**
   * 当前上下文的产品类型（fund / money / …）。只在「定投里顺手新建账户」时用到：
   * 建出来的账户必须和当前账户同类，避免在货基页面里凭空建出一个开放式基金账户。
   */
  defaultInvestProductType?: string | null;
  /** 贵金属投资账户（investProductType === "metal"），供贵金属积存页签使用 */
  metalAccounts?: { id: string; name: string; label: string }[];
  cashAccounts?: { id: string; label: string; icon?: string; subLabel?: string }[];
  loanAccounts?: { id: string; label: string; icon?: string; subLabel?: string }[];
  transferTargetAccounts?: { id: string; label: string; icon?: string; subLabel?: string }[];
  ordinaryAccounts?: { id: string; label: string; icon?: string; subLabel?: string }[];
  insuranceProductOptions?: {
    id: string;
    label: string;
    accountId: string;
    accountLabel?: string | null;
    subLabel?: string | null;
    ownerGroupId?: string | null;
    ownerGroupName?: string | null;
    premiumAmount?: number | null;
    premiumFrequencyMonths?: number | null;
  }[];
  /** Hierarchical SmartSelect options for investment account dropdown (grouped by AccountGroup) */
  investmentAccountSSOptions?: SmartSelectOption[];
  /** Hierarchical SmartSelect options for cash account dropdown (grouped by AccountGroup) */
  cashAccountSSOptions?: SmartSelectOption[];
  /** Hierarchical SmartSelect options for transfer target account dropdown (grouped by AccountGroup) */
  transferTargetAccountSSOptions?: SmartSelectOption[];
  /** Hierarchical SmartSelect options for fixed income/expense account dropdown */
  ordinaryAccountSSOptions?: SmartSelectOption[];
  incomeCategoryOptions?: CategorySmartSelectOption[];
  expenseCategoryOptions?: CategorySmartSelectOption[];
  /** Groups & institutions data for nested account creation inside SmartSelect. */
  nestedFieldData?: NestedFieldData;
  prefilledFundCode?: string;
  prefilledFundName?: string | null;
  /**
   * 新建时默认选中的投资账户。资料页（某个基金）里点「新增计划」时用来把当前账户带上：
   * 一旦传了 investmentAccounts，账户下拉默认是空的，必须靠它回填。
   */
  prefilledAccountId?: string | null;
  prefilledCashAccountId?: string | null;
  prefilledFeeRate?: number | string | null;
  prefilledConfirmDays?: number | null;
  prefilledArrivalDays?: number | null;
  lastUsedCashAccountId?: string | null;
  showTriggerButton?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  action?: SaveAction;
  apiAction?: ApiAction;
  mode?: "create" | "edit";
  editData?: EditData;
  editAccountLabel?: string;
  /** 贷款计划编辑时服务端推演好的还款表；还贷款金额只从这张表取，不再用手填的计划金额。 */
  repaymentSchedule?: LoanRepaymentScheduleLike;
  submitMethod?: "serverAction" | "api";
  onSuccess?: (plan?: unknown) => void;
}) {
  const [internalOpen, setInternalOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [nameLoading, setNameLoading] = useState(false);
  const [cashAccountList, setCashAccountList] = useState(cashAccounts ?? []);
  const [investmentAccountList, setInvestmentAccountList] = useState(investmentAccounts ?? []);
  const [metalAccountList, setMetalAccountList] = useState(metalAccounts ?? []);
  const [loanAccountList, setLoanAccountList] = useState(loanAccounts ?? []);
  const [transferTargetAccountList, setTransferTargetAccountList] = useState(transferTargetAccounts ?? []);
  const [ordinaryAccountList, setOrdinaryAccountList] = useState(ordinaryAccounts ?? []);
  const [localCashSSOptions, setLocalCashSSOptions] = useState(cashAccountSSOptions);
  const [localInvestmentSSOptions, setLocalInvestmentSSOptions] = useState(investmentAccountSSOptions);
  const [localTransferTargetSSOptions, setLocalTransferTargetSSOptions] = useState(transferTargetAccountSSOptions);
  // 贵金属积存：品种 / 计量单位字典（首次切到该页签时按需拉取）
  const [metalCatalog, setMetalCatalog] = useState<{
    types: Array<{ id: string; name: string; code: string }>;
    units: Array<{ id: string; name: string; code: string; symbol: string | null }>;
  }>({ types: [], units: [] });
  const [localOrdinarySSOptions, setLocalOrdinarySSOptions] = useState(ordinaryAccountSSOptions);
  const confirmDaysTouchedRef = useRef(false);
  const arrivalDaysTouchedRef = useRef(false);
  const lastFundRuleKeyRef = useRef("");
  // 设置页「基金确认日」保存过的基金：这里的 T+N 只读，不再覆盖。
  const [confirmRuleLocked, setConfirmRuleLocked] = useState(false);
  // 编辑态「剩余次数」输入框是否被用户真正改过。未改动时必须原样回写存储的总期数：
  // 剩余次数 = totalRuns - executedRuns，若计划已执行完（剩余 = 0），
  // serializeTotalRunsFromRemaining("0") 会返回 null（= 无限期），
  // 于是「改执行日/改金额」这种无关编辑会把总期数静默抹掉。
  const totalRunsTouchedRef = useRef(false);
  // 新增还贷款计划时从还款表带出的「未还期次」列表（选哪一期就还哪一期）。
  const [loanScheduleRows, setLoanScheduleRows] = useState<LoanSchedulePickRow[]>([]);
  const [loanDueLoading, setLoanDueLoading] = useState(false);
  // 新手期（首次使用向导未关闭）才显示解释性文案；老用户只看字段本身。
  const [showGuideHints, setShowGuideHints] = useState(false);
  useEffect(() => {
    const sync = () => setShowGuideHints(!getSidebarHideInitialDataPreference());
    sync();
    window.addEventListener(APP_PREFS_EVENT, sync);
    return () => window.removeEventListener(APP_PREFS_EVENT, sync);
  }, []);

  const { t } = useI18n();

  const { ownerFilter: cfOwnerFilter, ownerFilterLabel: cfLabel, cycleOwnerFilter: cfCycle, filteredOptions: cashFiltered } = useAccountSSFilter(localCashSSOptions);
  const { ownerFilterLabel: ifLabel, cycleOwnerFilter: ifCycle, filteredOptions: investFiltered } = useAccountSSFilter(localInvestmentSSOptions);
  const { filteredOptions: transferTargetFiltered } = useAccountSSFilter(localTransferTargetSSOptions, cfOwnerFilter);
  const { ownerFilterLabel: ofLabel, cycleOwnerFilter: ofCycle, filteredOptions: ordinaryFiltered } = useAccountSSFilter(localOrdinarySSOptions);
  const [nestedEntityType, setNestedEntityType] = useState<"cash-account" | "invest-account" | null>(null);
  // Local copy of nested option data so newly created institutions/groups persist
  // across account-dialog instances within this modal.
  const [localNestedFieldData, setLocalNestedFieldData] = useState<NestedFieldData | undefined>(nestedFieldData);

  // Keep local nested option data in sync when the server-provided prop changes.
  useEffect(() => {
    if (nestedFieldData) setLocalNestedFieldData(nestedFieldData);
  }, [nestedFieldData]);

  const actualOpen = showTriggerButton ? internalOpen : open ?? false;
  const setActualOpen = showTriggerButton ? setInternalOpen : onOpenChange ?? (() => {});
  useCloseOnNavigation(actualOpen, () => {
    setActualOpen(false);
    setNestedEntityType(null);
  });

  function getDefaultFormData(): RegularInvestFormData {
    if (mode === "edit" && editData) {
      const insuranceProduct = editData.taskInsuranceProductId
        ? (insuranceProductOptions ?? []).find((item) => item.id === editData.taskInsuranceProductId)
        : null;
      const normalizedInterval = normalizeBiweekFormData(
        editData.intervalUnit || "day",
        String(editData.intervalValue || 1),
      );
      const editTaskType = editData.taskType ?? "fund_regular_invest";
      const isFundEditTask = editTaskType === "fund_regular_invest";
      const isStoredOneTime = editData.totalRuns === 1;
      const originalStartDate = toDateInput(editData.startDate) || todayInput();
      const startDate = originalStartDate;
      const nextRunDate = toDateInput(editData.nextRunDate) || originalStartDate;
      const executionDay = editData.executionDay != null ? String(editData.executionDay) : "";
      const secondaryExecutionDay = editData.secondaryExecutionDay != null ? String(editData.secondaryExecutionDay) : "";
      const yearlyExecutionDayValue = editData.executionDay != null ? String(editData.executionDay) : "";
      const taskFallbackName = editData.fundName || editData.taskCategoryName || (
        editTaskType === "income"
          ? t("transaction.type.income")
          : editTaskType === "expense"
            ? t("transaction.type.expense")
            : scheduledTaskTypeLabel(editTaskType)
      );
      // 存款/债券系统计划的「计划名称」与列表一致：优先用 taskTitle（含动作前缀，
      // 如「存款利息取出：测试」），其次存单名，最后才是通用任务标签。
      const isSystemPlanEdit =
        editTaskType === "deposit_maturity" ||
        editTaskType === "deposit_interest_accrual" ||
        editTaskType === "deposit_interest_payout" ||
        editTaskType === "bond_maturity" ||
        editTaskType === "bond_interest_accrual" ||
        editTaskType === "bond_interest_payout";
      const planNameFallback = isSystemPlanEdit
        ? (editData.taskTitle || editData.fundName || taskFallbackName)
        : taskFallbackName;
      return {
        taskType: editTaskType,
        accountId: editData.accountId || "",
        // Non-fund plans use fundCode as a storage compatibility field. Never
        // expose that task-type enum as a fund code in the form.
        fundCode: isFundEditTask ? editData.fundCode || "" : "",
        fundName: taskFallbackName,
        planName: editData.planName || planNameFallback,
        categoryId: editData.taskCategoryId || "",
        categoryName: editData.taskCategoryName || "",
        insuranceProductId: editData.taskInsuranceProductId || "",
        policyholderGroupId: insuranceProduct?.ownerGroupId || "",
        metalTypeId: editData.taskMetalTypeId || "",
        metalTypeName: editData.taskMetalTypeName || "",
        metalUnitId: editData.taskMetalUnitId || "",
        metalUnitName: editData.taskMetalUnitName || "",
        note: editData.taskNote || "",
        amount: editData.amount ? formatAmountDraft(editData.amount) : "",
        // 「一次性」只是**总期数**口径（totalRuns === 1），不代表存储周期本身是 once：
        // 存款到期/生息/取息系统计划就是 month/1 + totalRuns=1，且带 executionDay / endDate。
        // 因此编辑态一律按存储值回填，不再把周期、执行日、停用日期、总期数抹成 once / 空值 ——
        // 否则「改一下执行日」会把执行日、停用日期、总期数一起静默清掉（2026-10-03 修复）。
        intervalUnit: normalizedInterval.intervalUnit,
        intervalValue: normalizedInterval.intervalValue,
        startDate,
        nextRunDate,
        weeklyExecutionDate: !isStoredOneTime && normalizedInterval.intervalUnit === "week"
          ? weeklyExecutionDateInStartMonth(originalStartDate, executionDay)
          : "",
        monthlyExecutionDate: !isStoredOneTime && normalizedInterval.intervalUnit === "month"
          ? monthlyExecutionDateInStartMonth(originalStartDate, executionDay)
          : "",
        yearlyExecutionDate: !isStoredOneTime && normalizedInterval.intervalUnit === "year"
          ? yearlyExecutionDateInStartYear(originalStartDate, yearlyExecutionDayValue)
          : "",
        secondaryWeeklyExecutionDate: !isStoredOneTime && normalizedInterval.intervalUnit === "week"
          ? secondaryExecutionDateInStartPeriod(originalStartDate, "week", secondaryExecutionDay)
          : "",
        secondaryMonthlyExecutionDate: !isStoredOneTime && normalizedInterval.intervalUnit === "month"
          ? secondaryExecutionDateInStartPeriod(originalStartDate, "month", secondaryExecutionDay)
          : "",
        secondaryYearlyExecutionDate: !isStoredOneTime && normalizedInterval.intervalUnit === "year"
          ? secondaryExecutionDateInStartPeriod(originalStartDate, "year", secondaryExecutionDay)
          : "",
        endDate: toDateInput(editData.endDate),
        totalRuns: remainingRunsInput(editData.totalRuns, editData.executedRuns),
        executionDay,
        cashAccountId: isOrdinaryTaskType(editTaskType) ? "" : editData.cashAccountId || "",
        feeRate: editData.feeRate != null ? String(editData.feeRate) : "0",
        confirmDays: editData.confirmDays != null ? String(editData.confirmDays) : "0",
        arrivalDays: editData.arrivalDays != null ? String(editData.arrivalDays) : "2",
        annualRate: editData.annualRate != null ? String(editData.annualRate) : "",
        repaymentMethod: normalizeLoanRepaymentMethod(editData.repaymentMethod),
        repaymentIntervalMonths: editData.repaymentIntervalMonths != null ? String(editData.repaymentIntervalMonths) : "1",
        skipPendingPreceding: editData.skipPendingPreceding !== undefined ? editData.skipPendingPreceding : true,
      };
    }
    return {
      taskType: "fund_regular_invest",
      accountId: prefilledAccountId
        || (investmentAccounts && investmentAccounts.length > 0 ? "" : accountId),
      fundCode: prefilledFundCode ?? "",
      fundName: prefilledFundName ?? "",
      planName: prefilledFundName ?? "",
      categoryId: "",
      categoryName: "",
      insuranceProductId: "",
      policyholderGroupId: "",
      metalTypeId: "",
      metalTypeName: "",
      metalUnitId: "",
      metalUnitName: "",
      note: "",
      amount: "",
      intervalUnit: "day",
      intervalValue: "1",
      startDate: todayInput(),
      nextRunDate: "",
      weeklyExecutionDate: "",
      secondaryWeeklyExecutionDate: "",
      monthlyExecutionDate: "",
      yearlyExecutionDate: "",
      secondaryMonthlyExecutionDate: "",
      secondaryYearlyExecutionDate: "",
      endDate: "",
      totalRuns: "",
      executionDay: "",
      cashAccountId: prefilledCashAccountId ?? lastUsedCashAccountId ?? "",
      feeRate: prefilledFeeRate != null ? String(prefilledFeeRate) : "0",
      confirmDays: prefilledConfirmDays != null ? String(prefilledConfirmDays) : "0",
      arrivalDays: prefilledArrivalDays != null ? String(prefilledArrivalDays) : "2",
      annualRate: "",
      repaymentMethod: "自由还款",
      repaymentIntervalMonths: "1",
      skipPendingPreceding: true,
    };
  }

  const [formData, setFormData] = useState<RegularInvestFormData>(getDefaultFormData);
  const amountValueRef = useRef(formData.amount);
  amountValueRef.current = formData.amount;

  function derivedNamePatch(prev: RegularInvestFormData, nextFundName: string) {
    const currentPlanName = prev.planName.trim();
    const previousFundName = prev.fundName.trim();
    if (!currentPlanName || currentPlanName === previousFundName) {
      return { fundName: nextFundName, planName: nextFundName };
    }
    return { fundName: nextFundName };
  }

  useEffect(() => {
    setFormData(getDefaultFormData());
    confirmDaysTouchedRef.current = false;
    arrivalDaysTouchedRef.current = false;
    lastFundRuleKeyRef.current = "";
    totalRunsTouchedRef.current = false;
    setConfirmRuleLocked(false);
  }, [editData, mode]);

  useEffect(() => { setCashAccountList(cashAccounts ?? []); }, [cashAccounts]);
  useEffect(() => { setInvestmentAccountList(investmentAccounts ?? []); }, [investmentAccounts]);
  useEffect(() => { setMetalAccountList(metalAccounts ?? []); }, [metalAccounts]);
  useEffect(() => { setLoanAccountList(loanAccounts ?? []); }, [loanAccounts]);
  useEffect(() => { setTransferTargetAccountList(transferTargetAccounts ?? []); }, [transferTargetAccounts]);
  useEffect(() => { setOrdinaryAccountList(ordinaryAccounts ?? []); }, [ordinaryAccounts]);
  useEffect(() => { setLocalCashSSOptions(cashAccountSSOptions); }, [cashAccountSSOptions]);
  useEffect(() => { setLocalInvestmentSSOptions(investmentAccountSSOptions); }, [investmentAccountSSOptions]);
  useEffect(() => { setLocalTransferTargetSSOptions(transferTargetAccountSSOptions); }, [transferTargetAccountSSOptions]);
  // 贵金属积存字典：进入该页签时才拉取，避免打扰其它任务类型。
  useEffect(() => {
    if (formData.taskType !== "metal_regular_invest") return;
    if (metalCatalog.types.length > 0 && metalCatalog.units.length > 0) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch("/api/v1/precious-metals/dictionaries");
        const payload = await res.json();
        if (cancelled || !payload?.ok) return;
        const nextTypes: Array<{ id: string; name: string; code: string }> = payload.data?.types ?? [];
        const nextUnits: Array<{ id: string; name: string; code: string; symbol: string | null }> = payload.data?.units ?? [];
        setMetalCatalog({ types: nextTypes, units: nextUnits });
        // 默认落到第一个品种 / 单位：银行积存绝大多数就是黄金·克，省一次下拉。
        setFormData((d) => {
          if (d.taskType !== "metal_regular_invest") return d;
          const typeId = d.metalTypeId || nextTypes[0]?.id || "";
          const unitId = d.metalUnitId || nextUnits[0]?.id || "";
          const type = nextTypes.find((item) => item.id === typeId);
          const unit = nextUnits.find((item) => item.id === unitId);
          return {
            ...d,
            metalTypeId: typeId,
            metalTypeName: d.metalTypeName || type?.name || "",
            metalUnitId: unitId,
            metalUnitName:
              d.metalUnitName || (unit ? (unit.symbol ? `${unit.name}(${unit.symbol})` : unit.name) : ""),
          };
        });
      } catch {
        // 字典拉取失败时保持空列表，重开弹窗再试
      }
    })();
    return () => { cancelled = true; };
  }, [formData.taskType, metalCatalog.types.length, metalCatalog.units.length]);
  useEffect(() => { setLocalOrdinarySSOptions(ordinaryAccountSSOptions); }, [ordinaryAccountSSOptions]);

  useEffect(() => {
    if (mode !== "create") return;
    function onCreate(ev: Event) {
      const detail = (ev as CustomEvent<{
        requestId?: string;
        taskType?: ScheduledTaskType;
        defaultCashAccountId?: string;
        defaultAccountId?: string;
      }>).detail;
      resetForm();
      const nextTaskType = detail?.taskType ?? "fund_regular_invest";
      handleTaskTypeChange(nextTaskType);
      setFormData((prev) => ({
        ...prev,
        taskType: nextTaskType,
        cashAccountId: detail?.defaultCashAccountId ?? prev.cashAccountId,
        accountId:
          nextTaskType === "fund_regular_invest"
            ? (detail?.defaultAccountId ?? prev.accountId)
            : prev.accountId,
      }));
      setActualOpen(true);
    }
    window.addEventListener("mmh:regular-task:create", onCreate as EventListener);
    return () => window.removeEventListener("mmh:regular-task:create", onCreate as EventListener);
  }, [mode, setActualOpen]);

  useEffect(() => {
    if (!actualOpen || formData.taskType !== "fund_regular_invest") return;
    const code = formData.fundCode.trim();
    const investAccountId = formData.accountId || accountId;
    if (!code || code.length !== 6 || !investAccountId) return;
    const ruleKey = `${investAccountId}:${code}`;
    if (lastFundRuleKeyRef.current !== ruleKey) {
      confirmDaysTouchedRef.current = false;
      arrivalDaysTouchedRef.current = false;
      lastFundRuleKeyRef.current = ruleKey;
    }

    // T+N 只有一个来源（确认库）：新建和编辑都按 account+fund 读取规则。
    let cancelled = false;

    fetch(`/api/v1/fund/confirm-days?accountId=${encodeURIComponent(investAccountId)}&fundCode=${encodeURIComponent(code)}`)
      .then(r => r.json())
      .then(d => {
        if (cancelled) return;
        if (d.ok && d.days != null) {
          // 有行即只读：T+N 已记录就不能在这里改。
          setConfirmRuleLocked(Boolean(d.exists ?? d.manualOverride));
          setFormData(f => ({
            ...f,
            confirmDays: confirmDaysTouchedRef.current ? f.confirmDays : String(d.days),
            arrivalDays: arrivalDaysTouchedRef.current ? f.arrivalDays : String(d.arrivalDays ?? 2),
          }));
        }
      })
      .catch(() => {});

    fetch(`/api/v1/fund/fee-rate?accountId=${encodeURIComponent(investAccountId)}&fundCode=${encodeURIComponent(code)}&feeType=buy`)
      .then(r => r.json())
      .then(d => {
        if (cancelled) return;
        if (d.ok && d.rate != null) {
          setFormData(f => ({ ...f, feeRate: String(d.rate) }));
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [actualOpen, accountId, editData?.confirmDays, formData.accountId, formData.fundCode, formData.taskType, mode]);

  async function handleFundCodeBlur() {
    const code = formData.fundCode.trim();
    if (!code || code.length !== 6) {
      setFormData(d => ({ ...d, ...derivedNamePatch(d, "") }));
      return;
    }

    if (mode === "edit" && editData && code === editData.fundCode && editData.fundName) {
      return;
    }
    const ruleKey = `${formData.accountId}:${code}`;
    if (lastFundRuleKeyRef.current !== ruleKey) {
      confirmDaysTouchedRef.current = false;
      arrivalDaysTouchedRef.current = false;
      lastFundRuleKeyRef.current = ruleKey;
    }

    setNameLoading(true);
    try {
      const res = await fetch(`/api/v1/fund/name?code=${code}`);
      const data = await res.json();
      if (data.ok && data.name) {
        setFormData(f => ({ ...f, ...derivedNamePatch(f, data.name) }));
      } else {
        setFormData(f => ({ ...f, ...derivedNamePatch(f, "") }));
      }
    } finally {
      setNameLoading(false);
    }

    if (!formData.accountId) return;

    fetch(`/api/v1/fund/confirm-days?accountId=${encodeURIComponent(formData.accountId)}&fundCode=${encodeURIComponent(code)}`)
      .then(r => r.json())
      .then(d => {
        if (d.ok && d.days != null) {
          // 有行即只读：T+N 已记录就不能在这里改。
          setConfirmRuleLocked(Boolean(d.exists ?? d.manualOverride));
          setFormData(f => ({
            ...f,
            confirmDays: confirmDaysTouchedRef.current ? f.confirmDays : String(d.days),
            arrivalDays: arrivalDaysTouchedRef.current ? f.arrivalDays : String(d.arrivalDays ?? 2),
          }));
        }
      })
      .catch(() => {});

    fetch(`/api/v1/fund/fee-rate?accountId=${encodeURIComponent(formData.accountId)}&fundCode=${encodeURIComponent(code)}`)
      .then(r => r.json())
      .then(d => {
        if (d.ok && d.rate != null) {
          setFormData(f => ({ ...f, feeRate: String(d.rate) }));
        } else {
          setFormData(f => ({ ...f, feeRate: "0" }));
        }
      })
      .catch(() => {
        setFormData(f => ({ ...f, feeRate: "0" }));
      });
  }

  async function fetchFundName(code: string) {
    if (!code || code.length !== 6) return;
    setNameLoading(true);
    try {
      const res = await fetch(`/api/v1/fund/name?code=${code}`);
      const data = await res.json();
      if (data.ok && data.name) {
        setFormData(f => ({ ...f, ...derivedNamePatch(f, data.name) }));
      } else {
        setFormData(f => ({ ...f, ...derivedNamePatch(f, "") }));
      }
    } finally {
      setNameLoading(false);
    }
  }

  function resetForm() {
    setFormData(getDefaultFormData());
    confirmDaysTouchedRef.current = false;
    arrivalDaysTouchedRef.current = false;
    totalRunsTouchedRef.current = false;
  }

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    await savePlan(false);
  }

  /** 保存并再记一笔：保留任务类型、账户、产品/分类与执行周期，只清空金额（金额才是下一份计划要重填的）。 */
  function resetAfterKeepAdding() {
    setFormData((prev) => ({ ...prev, amount: "" }));
  }

  async function savePlan(keepAdding: boolean) {
    if (submitting) return;

    const finalAmount = parseFloat(formData.amount);
    // 还贷款不是「像转账那样手填一笔金额」：必须选中还款表里的某一期，
    // 金额/还款周期/执行日全部取自该期；取不到表就不允许创建。
    if (isLoanTask && mode !== "edit" && (!selectedLoanScheduleRow || loanDueAmount == null)) {
      window.alert(t("regularInvest.alert.loanDueMissing"));
      return;
    }
    if (!finalAmount || finalAmount <= 0) {
      window.alert(t("regularInvest.alert.validAmount"));
      return;
    }

    if (!formData.accountId) {
      const accountLabel =
        formData.taskType === "fund_regular_invest"
          ? t("viewImport.fundAccount")
          : formData.taskType === "metal_regular_invest"
            ? t("regularInvest.metal.account")
            : formData.taskType === "loan_repayment"
            ? t("regularInvest.account.loanAccount")
            : formData.taskType === "insurance_premium"
              ? t("settings.insuranceProducts")
              : isOrdinaryTaskType(formData.taskType)
                ? t("regularInvest.account.cashFundAccount")
                : t("regularInvest.account.targetAccount");
      window.alert(t("regularInvest.alert.selectAccount", { label: accountLabel }));
      return;
    }
    if (formData.taskType === "fund_regular_invest" && !formData.fundCode.trim()) {
      window.alert(t("regularInvest.alert.fundCodeRequired"));
      return;
    }
    if (formData.taskType === "insurance_premium" && !formData.insuranceProductId) {
      window.alert(t("regularInvest.alert.selectInsuranceProduct"));
      return;
    }
    if (formData.taskType === "metal_regular_invest" && (!formData.metalTypeId || !formData.metalUnitId)) {
      window.alert(t("regularInvest.alert.selectMetalProduct"));
      return;
    }
    if (
      (formData.taskType === "transfer" ||
        formData.taskType === "loan_repayment" ||
        formData.taskType === "insurance_premium" ||
        formData.taskType === "metal_regular_invest") &&
      !formData.cashAccountId
    ) {
      window.alert(t("regularInvest.alert.selectCashAccount"));
      return;
    }
    if (formData.taskType === "transfer" && formData.accountId === formData.cashAccountId) {
      window.alert(t("regularInvest.alert.sameTransferAccounts"));
      return;
    }
    const submitRepaymentMethod = normalizeLoanRepaymentMethod(formData.repaymentMethod);
    const allowsZeroLoanAnnualRate = allowsZeroAnnualRateRepaymentMethod(submitRepaymentMethod);
    const isFixedLoanRepayment = formData.taskType === "loan_repayment" && FIXED_LOAN_REPAYMENT_METHODS.has(submitRepaymentMethod);
    const loanAnnualRate = parseLoanAnnualRateInput(formData.annualRate, allowsZeroLoanAnnualRate);
    const loanRepaymentIntervalMonths = parseInt(lockedLoanRepaymentIntervalMonths || "1", 10);
    if (isFixedLoanRepayment) {
      if (loanAnnualRate == null) {
        window.alert(t("regularInvest.alert.fixedRepaymentRateRequired"));
        return;
      }
      if (!Number.isFinite(loanRepaymentIntervalMonths) || loanRepaymentIntervalMonths <= 0) {
        window.alert(t("regularInvest.alert.invalidRepaymentInterval"));
        return;
      }
    }

    setSubmitting(true);
    try {
      let submitConfirmDays = formData.confirmDays;
      let submitArrivalDays = formData.arrivalDays;
      if (formData.taskType === "fund_regular_invest") {
        const code = formData.fundCode.trim();
        const accountIdForRule = formData.accountId || accountId;
        const ruleKey = `${accountIdForRule}:${code}`;
        if (lastFundRuleKeyRef.current !== ruleKey) {
          confirmDaysTouchedRef.current = false;
          arrivalDaysTouchedRef.current = false;
          lastFundRuleKeyRef.current = ruleKey;
        }
        if (code && code.length === 6 && accountIdForRule && (!confirmDaysTouchedRef.current || !arrivalDaysTouchedRef.current)) {
          try {
            const res = await fetch(`/api/v1/fund/confirm-days?accountId=${encodeURIComponent(accountIdForRule)}&fundCode=${encodeURIComponent(code)}`);
            const data = await res.json();
            if (data.ok && data.days != null) {
              if (!confirmDaysTouchedRef.current) submitConfirmDays = String(data.days);
              if (!arrivalDaysTouchedRef.current) submitArrivalDays = String(data.arrivalDays ?? 2);
            }
          } catch {
          }
        }
      }

      const rawIntervalUnit = mode === "edit" && editData ? editData.intervalUnit || "day" : formData.intervalUnit;
      const rawIntervalValue = mode === "edit" && editData ? String(editData.intervalValue || 1) : formData.intervalValue;
      const isOneTimeInterval = rawIntervalUnit === "once";
      const normalizedInterval = normalizeBiweekFormData(rawIntervalUnit, rawIntervalValue);
      const effectiveIntervalUnit = isOneTimeInterval ? "day" : formData.taskType === "loan_repayment" ? "month" : normalizedInterval.intervalUnit;
      const effectiveIntervalValue = isOneTimeInterval ? "1" : formData.taskType === "loan_repayment"
          ? String(Number.isFinite(loanRepaymentIntervalMonths) && loanRepaymentIntervalMonths > 0 ? loanRepaymentIntervalMonths : 1)
          : normalizedInterval.intervalValue;
      const effectiveExecutionDay = isOneTimeInterval ? null : serializeExecutionDay(formData.executionDay);
      const effectiveSecondaryExecutionDay = isOneTimeInterval ||
        positiveIntervalValue(normalizedInterval.intervalValue) !== 1 ||
        !effectiveExecutionDay
        ? null
        : normalizedInterval.intervalUnit === "week"
          ? serializeSecondaryExecutionDay(formData.secondaryWeeklyExecutionDate, "week")
          : normalizedInterval.intervalUnit === "month"
          ? serializeSecondaryExecutionDay(formData.secondaryMonthlyExecutionDate, "month")
          : normalizedInterval.intervalUnit === "year"
            ? serializeSecondaryExecutionDay(formData.secondaryYearlyExecutionDate, "year")
            : null;
      // 「剩余次数」输入框的三种提交语义（2026-10-03 修复「改执行日把期数抹掉」）：
      //  - 用户没动过 → 原样回写存储的总期数。编辑态该框显示的是 totalRuns - executedRuns，
      //    计划执行完时显示 0；若照旧走 serializeTotalRunsFromRemaining("0") 会得到 null
      //    （= 无限期），于是「改执行日/改金额」这种无关编辑会把总期数静默清空。
      //  - 改成正整数 N → 总期数 = N + 已执行次数。
      //  - 清空 → 无限期（null）；填 0 或非法值 → 视为无效输入，保持原值不动。
      const storedTotalRuns = mode === "edit" ? editData?.totalRuns ?? null : null;
      const storedExecutedRuns = mode === "edit" ? editData?.executedRuns ?? 0 : 0;
      // 存储态的「一次性」计划 totalRuns === 1，且 intervalUnit 已落成 day/1，
      // 因此 rawIntervalUnit 看不到 "once"，需要单独识别，否则会被当成无限期计划。
      const isStoredOneTime = mode === "edit" && storedTotalRuns === 1;
      const touchedTotalRunsRaw = formData.totalRuns.trim();
      const touchedRemaining = touchedTotalRunsRaw ? parseInt(touchedTotalRunsRaw, 10) : NaN;
      const editedTotalRuns = touchedTotalRunsRaw === ""
        ? null
        : Number.isFinite(touchedRemaining) && touchedRemaining > 0
          ? serializeTotalRunsFromRemaining(touchedTotalRunsRaw, storedExecutedRuns)
          : storedTotalRuns;
      // 还贷款的期数/结束时间由还款表剩余期次推演，表单不提供「停止日期 / 次数」：
      // 新增态不限次，编辑态原样保留，避免把残留输入写进计划。
      const effectiveTotalRuns = isLoanTask
        ? (mode === "edit" ? storedTotalRuns : null)
        : isOneTimeInterval
          ? Math.max(0, mode === "edit" ? editData?.executedRuns ?? 0 : 0) + 1
          : isStoredOneTime
            ? storedTotalRuns
            : totalRunsTouchedRef.current
              ? editedTotalRuns
              : storedTotalRuns;
      const effectiveEndDate = isOneTimeInterval || isLoanTask ? "" : formData.endDate;
      // 展示类型口径：存款利息生成按收入模板、取息/本金取出按转账模板提交。
      const isOrdinaryTask = isOrdinaryTaskType(planFormDisplayTaskType(formData.taskType));
      const taskTypeTitle = formData.taskType === "income" ? t("transaction.type.income") : formData.taskType === "expense" ? t("transaction.type.expense") : scheduledTaskTypeLabel(formData.taskType);
      const submitFundCode = formData.taskType === "fund_regular_invest" ? formData.fundCode.trim() : formData.taskType;
      const submitFundName = isMetalTask
        ? (formData.fundName.trim() || formData.metalTypeName || scheduledTaskTypeLabel(formData.taskType))
        : isOrdinaryTask
          ? (formData.categoryName.trim() || formData.fundName.trim() || taskTypeTitle)
          : (formData.fundName.trim() || formData.fundCode.trim() || scheduledTaskTypeLabel(formData.taskType));
      const submitPlanName = formData.planName.trim() || (mode === "create" ? submitFundName : "");
      const submitCashAccountId = isOrdinaryTask ? "" : formData.cashAccountId || "";

      if (mode === "edit" && editData) {
        let savedPlan: unknown;
        if (submitMethod === "serverAction" && action) {
          // Server Action path (home page)
          const fd = new FormData();
          fd.set("intent", "updateRegularInvest");
          fd.set("planId", editData.id);
          fd.set("taskType", formData.taskType);
          fd.set("insuranceProductId", formData.insuranceProductId || "");
          fd.set("metalTypeId", isMetalTask ? formData.metalTypeId : "");
          fd.set("metalTypeName", isMetalTask ? formData.metalTypeName : "");
          fd.set("metalUnitId", isMetalTask ? formData.metalUnitId : "");
          fd.set("metalUnitName", isMetalTask ? formData.metalUnitName : "");
          fd.set("accountId", formData.accountId);
          fd.set("fundCode", submitFundCode);
          fd.set("fundName", submitFundName);
          fd.set("planName", submitPlanName);
          fd.set("categoryId", isOrdinaryTask ? formData.categoryId : "");
          fd.set("categoryName", isOrdinaryTask ? formData.categoryName.trim() : "");
          fd.set("note", isOrdinaryTask ? formData.note.trim() : "");
          fd.set("amount", String(finalAmount));
          fd.set("intervalUnit", effectiveIntervalUnit);
          fd.set("intervalValue", effectiveIntervalValue);
          fd.set("nextRunDate", mode === "edit" ? formData.nextRunDate : formData.startDate);
          fd.set("endDate", effectiveEndDate || "");
          fd.set("totalRuns", effectiveTotalRuns != null ? String(effectiveTotalRuns) : "");
          fd.set("executionDay", effectiveExecutionDay != null ? String(effectiveExecutionDay) : "");
          fd.set("secondaryExecutionDay", effectiveSecondaryExecutionDay != null ? String(effectiveSecondaryExecutionDay) : "");
          fd.set("cashAccountId", submitCashAccountId);
          fd.set("feeRate", formData.feeRate.trim() ? formData.feeRate : "");
          fd.set("confirmDays", submitConfirmDays.trim() ? submitConfirmDays : "");
          fd.set("arrivalDays", submitArrivalDays.trim() ? submitArrivalDays : "");
          fd.set("annualRate", formData.annualRate.trim());
          fd.set("repaymentMethod", submitRepaymentMethod);
          fd.set("repaymentIntervalMonths", String(Number.isFinite(loanRepaymentIntervalMonths) && loanRepaymentIntervalMonths > 0 ? loanRepaymentIntervalMonths : 1));
          fd.set("skipPendingPreceding", formData.skipPendingPreceding ? "true" : "false");
          const res = await action(fd);
          if (!res.ok) {
            window.alert(getRegularInvestSaveErrorMessage(res, t));
            return;
          }
        } else {
          // API path (recurring investment page) — direct PUT
          const payload = {
            id: editData.id,
            taskType: formData.taskType,
            insuranceProductId: formData.insuranceProductId || null,
            metalTypeId: isMetalTask ? formData.metalTypeId || null : null,
            metalTypeName: isMetalTask ? formData.metalTypeName || null : null,
            metalUnitId: isMetalTask ? formData.metalUnitId || null : null,
            metalUnitName: isMetalTask ? formData.metalUnitName || null : null,
            accountId: formData.accountId,
            fundCode: submitFundCode,
            fundName: submitFundName,
            planName: submitPlanName,
            categoryId: isOrdinaryTask ? formData.categoryId || null : null,
            categoryName: isOrdinaryTask ? formData.categoryName.trim() || null : null,
            note: isOrdinaryTask ? formData.note.trim() || null : null,
            amount: finalAmount,
            intervalUnit: effectiveIntervalUnit,
            intervalValue: parseInt(effectiveIntervalValue) || 1,
            executionDay: effectiveExecutionDay,
            secondaryExecutionDay: effectiveSecondaryExecutionDay,
            nextRunDate: mode === "edit" ? formData.nextRunDate : formData.startDate,
            endDate: effectiveEndDate || null,
            totalRuns: effectiveTotalRuns,
            cashAccountId: submitCashAccountId || null,
            feeRate: formData.feeRate.trim() ? parseFloat(formData.feeRate) : 0,
            confirmDays: submitConfirmDays !== "" ? parseInt(submitConfirmDays) : 0,
            arrivalDays: submitArrivalDays !== "" ? parseInt(submitArrivalDays) : 2,
            annualRate: loanAnnualRate,
            repaymentMethod: submitRepaymentMethod,
            repaymentIntervalMonths: Number.isFinite(loanRepaymentIntervalMonths) && loanRepaymentIntervalMonths > 0 ? loanRepaymentIntervalMonths : 1,
            skipPendingPreceding: formData.skipPendingPreceding,
            action: "update",
          };
          const res = await fetch("/api/v1/regular-invest", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          });
          const data = await res.json();
          if (!data.ok) {
            window.alert(getRegularInvestSaveErrorMessage(data, t));
            return;
          }
          savedPlan = data.plan;
        }

        recordRecentAccounts([formData.accountId, submitCashAccountId]);
        setActualOpen(false);
        onSuccess?.(savedPlan);
      } else {
        // Create mode
        if (action) {
          const fd = new FormData();
          fd.set("intent", "createRegularInvest");
          fd.set("taskType", formData.taskType);
          fd.set("insuranceProductId", formData.insuranceProductId || "");
          fd.set("metalTypeId", isMetalTask ? formData.metalTypeId : "");
          fd.set("metalTypeName", isMetalTask ? formData.metalTypeName : "");
          fd.set("metalUnitId", isMetalTask ? formData.metalUnitId : "");
          fd.set("metalUnitName", isMetalTask ? formData.metalUnitName : "");
          fd.set("accountId", formData.accountId);
          fd.set("fundCode", submitFundCode);
          fd.set("fundName", submitFundName);
          fd.set("planName", submitPlanName);
          fd.set("categoryId", isOrdinaryTask ? formData.categoryId : "");
          fd.set("categoryName", isOrdinaryTask ? formData.categoryName.trim() : "");
          fd.set("note", isOrdinaryTask ? formData.note.trim() : "");
          fd.set("amount", String(finalAmount));
          fd.set("intervalUnit", effectiveIntervalUnit);
          fd.set("intervalValue", effectiveIntervalValue);
          fd.set("startDate", formData.startDate);
          fd.set("endDate", effectiveEndDate || "");
          fd.set("totalRuns", effectiveTotalRuns != null ? String(effectiveTotalRuns) : "");
          fd.set("executionDay", effectiveExecutionDay != null ? String(effectiveExecutionDay) : "");
          fd.set("secondaryExecutionDay", effectiveSecondaryExecutionDay != null ? String(effectiveSecondaryExecutionDay) : "");
          fd.set("cashAccountId", submitCashAccountId);
          fd.set("feeRate", formData.feeRate.trim() ? formData.feeRate : "");
          fd.set("confirmDays", submitConfirmDays.trim() ? submitConfirmDays : "");
          fd.set("arrivalDays", submitArrivalDays.trim() ? submitArrivalDays : "");
          fd.set("annualRate", formData.annualRate.trim());
          fd.set("repaymentMethod", submitRepaymentMethod);
          fd.set("repaymentIntervalMonths", String(Number.isFinite(loanRepaymentIntervalMonths) && loanRepaymentIntervalMonths > 0 ? loanRepaymentIntervalMonths : 1));
          fd.set("skipPendingPreceding", formData.skipPendingPreceding ? "true" : "false");

          if (keepAdding) {
            // 保存并再记一笔：表单立刻切到下一笔，写库交给后台。
            const repeatAmount = formData.amount;
            resetAfterKeepAdding();
            setSubmitting(false);
            runBackgroundCommit({
              id: `regular-invest-save:new:${Date.now()}`,
              title: t("regularInvest.title.create"),
              steps: [
                {
                  label: t("liabilityShell.saving"),
                  run: async () => {
                    try {
                      const res = await action(fd);
                      if (!res.ok) return { ok: false, error: res.error || t("regularInvest.alert.saveFailed") };
                      return { ok: true };
                    } catch (err) {
                      return { ok: false, error: err instanceof Error ? err.message : t("regularInvest.alert.saveFailed") };
                    }
                  },
                },
              ],
              successLabel: t("backgroundTask.done"),
              onSuccess: () => {
                recordRecentAccounts([formData.accountId, submitCashAccountId]);
              },
              onFailure: (errorCode) => {
                const message = errorCode || t("regularInvest.alert.saveFailed");
                if (!amountValueRef.current.trim()) {
                  setFormData((prev) => ({ ...prev, amount: repeatAmount }));
                  window.alert(message);
                } else {
                  showToast({ message, tone: "error", duration: 9000 });
                }
              },
            });
            return;
          }
          const res = await action(fd);
          if (!res.ok) {
            window.alert(res.error);
            return;
          }
          recordRecentAccounts([formData.accountId, submitCashAccountId]);
          setActualOpen(false);
          resetForm();
        } else {
          const payload = {
            accountId: formData.accountId,
            taskType: formData.taskType,
            insuranceProductId: formData.insuranceProductId || null,
            metalTypeId: isMetalTask ? formData.metalTypeId || null : null,
            metalTypeName: isMetalTask ? formData.metalTypeName || null : null,
            metalUnitId: isMetalTask ? formData.metalUnitId || null : null,
            metalUnitName: isMetalTask ? formData.metalUnitName || null : null,
            fundCode: submitFundCode,
            fundName: submitFundName,
            planName: submitPlanName || submitFundName,
            categoryId: isOrdinaryTask ? formData.categoryId || null : null,
            categoryName: isOrdinaryTask ? formData.categoryName.trim() || null : null,
            note: isOrdinaryTask ? formData.note.trim() || null : null,
            amount: finalAmount,
            intervalUnit: effectiveIntervalUnit,
            intervalValue: parseInt(effectiveIntervalValue) || 1,
            executionDay: effectiveExecutionDay,
            secondaryExecutionDay: effectiveSecondaryExecutionDay,
            startDate: formData.startDate,
            endDate: effectiveEndDate || null,
            totalRuns: effectiveTotalRuns,
            cashAccountId: submitCashAccountId || null,
            feeRate: formData.feeRate.trim() ? parseFloat(formData.feeRate) : 0,
            confirmDays: submitConfirmDays !== "" ? parseInt(submitConfirmDays) : 0,
            arrivalDays: submitArrivalDays !== "" ? parseInt(submitArrivalDays) : 2,
            annualRate: loanAnnualRate,
            repaymentMethod: submitRepaymentMethod,
            repaymentIntervalMonths: Number.isFinite(loanRepaymentIntervalMonths) && loanRepaymentIntervalMonths > 0 ? loanRepaymentIntervalMonths : 1,
            skipPendingPreceding: formData.skipPendingPreceding,
          };

          if (keepAdding) {
            // 保存并再记一笔：表单立刻切到下一笔，写库交给后台。
            const repeatAmount = formData.amount;
            resetAfterKeepAdding();
            setSubmitting(false);
            runBackgroundCommit({
              id: `regular-invest-save:new:${Date.now()}`,
              title: t("regularInvest.title.create"),
              steps: [
                {
                  label: t("liabilityShell.saving"),
                  run: async () => {
                    try {
                      const res = apiAction ? await apiAction(payload) : await postRegularInvestCreate(payload);
                      if (!res.ok) return { ok: false, error: getRegularInvestSaveErrorMessage(res, t) };
                      return { ok: true };
                    } catch (err) {
                      return { ok: false, error: err instanceof Error ? err.message : t("regularInvest.alert.saveFailed") };
                    }
                  },
                },
              ],
              successLabel: t("backgroundTask.done"),
              onSuccess: () => {
                recordRecentAccounts([formData.accountId, submitCashAccountId]);
              },
              onFailure: (errorCode) => {
                const message = errorCode || t("regularInvest.alert.saveFailed");
                if (!amountValueRef.current.trim()) {
                  setFormData((prev) => ({ ...prev, amount: repeatAmount }));
                  window.alert(message);
                } else {
                  showToast({ message, tone: "error", duration: 9000 });
                }
              },
            });
            return;
          }
          const res = apiAction ? await apiAction(payload) : await postRegularInvestCreate(payload);
          if (!res.ok) {
            window.alert(getRegularInvestSaveErrorMessage(res, t));
            return;
          }
          recordRecentAccounts([formData.accountId, submitCashAccountId]);
          setActualOpen(false);
          resetForm();
        }
      }
    } catch (err) {
      window.alert(err instanceof Error ? err.message : t("regularInvest.alert.saveFailed"));
    } finally {
      setSubmitting(false);
    }
  }

  const title = mode === "edit" ? t("regularInvest.title.edit") : t("regularInvest.title.create");
  const accountUsage = useAccountUsage();

  // Account display label in edit mode
  const displayAccountLabel = stripDefaultGroupLabel(mode === "edit" ? (editAccountLabel ?? accountLabel) : accountLabel);
  const investmentOptions = investFiltered
    ? sortByAccountUsage(stripDefaultGroupOptions(investFiltered), accountUsage)
    : sortByAccountUsage(investmentAccountList.map(a => ({ id: a.id, label: stripDefaultGroupLabel(a.label), subLabel: (a as { subLabel?: string }).subLabel })), accountUsage);
  // 贵金属积存只列贵金属投资账户（由页面按 investProductType 过滤后传入）
  const metalAccountOptions = sortByAccountUsage(
    metalAccountList.map((a) => ({ id: a.id, label: stripDefaultGroupLabel(a.label), subLabel: (a as { subLabel?: string }).subLabel })),
    accountUsage,
  );
  const cashOptions = sortByAccountUsage(cashFiltered ?? cashAccountList.map(a => ({ id: a.id, label: a.label, subLabel: a.subLabel })), accountUsage);
  const loanOptions = loanAccountList.map(a => ({ id: a.id, label: a.label, subLabel: a.subLabel }));
  const transferTargetOptions = sortByAccountUsage(transferTargetFiltered ?? transferTargetAccountList.map(a => ({ id: a.id, label: a.label, subLabel: a.subLabel })), accountUsage);
  const ordinaryOptions = sortByAccountUsage(ordinaryFiltered ?? ordinaryAccountList.map(a => ({ id: a.id, label: a.label, subLabel: a.subLabel })), accountUsage);
  const insuranceOptions = (insuranceProductOptions ?? []).map(item => ({ id: item.id, label: item.label, subLabel: item.subLabel ?? item.accountLabel ?? undefined }));
  const ordinaryCategoryOptions = formData.taskType === "income" ? incomeCategoryOptions ?? [] : expenseCategoryOptions ?? [];
  const selectedInsuranceProduct = (insuranceProductOptions ?? []).find((item) => item.id === formData.insuranceProductId) ?? null;
  const policyholderOptions = (nestedFieldData?.groupId ?? [])
    .filter((item) => item.name && item.name !== "未指定")
    .map((item) => ({ id: item.id, label: item.name }));
  const isFundTask = formData.taskType === "fund_regular_invest";
  const isMetalTask = formData.taskType === "metal_regular_invest";
  const isLoanTask = formData.taskType === "loan_repayment";
  const isInsuranceTask = formData.taskType === "insurance_premium";
  // 展示类型：存款/债券三动作计划映射为普通 income/transfer 模板渲染，
  // 但保存仍提交原始 taskType（deposit_*/bond_*）以保留 memo.type 与存单关联。
  const displayTaskType = planFormDisplayTaskType(formData.taskType);
  const isTransferTask = displayTaskType === "transfer";
  const isOrdinaryTask = displayTaskType === "income" || displayTaskType === "expense";
  // 存款/债券系统计划（三动作）编辑时允许改周期/金额/下一执行日（manualOverride 纠错），
  // 因此不受「编辑模式锁定周期」的约束；其余计划编辑仍锁定周期（需删了重建）。
  const isDepositSystemPlan =
    formData.taskType === "deposit_maturity" ||
    formData.taskType === "deposit_interest_accrual" ||
    formData.taskType === "deposit_interest_payout" ||
    formData.taskType === "bond_maturity" ||
    formData.taskType === "bond_interest_accrual" ||
    formData.taskType === "bond_interest_payout";
  // 生息动作（income 语义）：收入落在存款/债券账户上，编辑时账户只读 + 显示分类；
  // 取息/本金（transfer 语义）：存款账户转出到资金账户，编辑时账户只读 + 资金账户可选。
  const isDepositAccrualPlan =
    formData.taskType === "deposit_interest_accrual" || formData.taskType === "bond_interest_accrual";
  const scheduleLocked = (isLoanTask || mode === "edit") && !isDepositSystemPlan;
  // Loan-derived fields and the schedule-derived repayment amount are locked
  // when editing a loan plan: the repayment table is the source of truth and
  // auto-debit edits only allow funding account and next run date changes.
  const loanDerivedFieldsLocked = isLoanTask && mode === "edit";
  // 还贷款不是「填一个计划金额」，而是「还还款表里的某一期」：
  // 编辑态直接用服务端下发的 repaymentSchedule 第一行支付行（= 下一期），
  // 新增态按所选贷款账户 + 还款日向后端取「最近一次未还期次」的应还本息。
  const loanScheduleOptions: LoanSchedulePickRow[] = isLoanTask
    ? (mode === "edit" && repaymentSchedule
      ? repaymentSchedule.rows
          .filter((row) => row.rowType === "payment")
          .map((row) => ({
            period: row.period,
            date: row.date,
            payment: row.payment,
            principal: row.principal,
            interest: row.interest,
            remainingPrincipal: row.remainingPrincipal,
          }))
      : loanScheduleRows)
    : [];
  // 选还款表：下拉里的日期同时就是计划的「下次执行日」，选哪一期就还哪一期。
  const selectedLoanScheduleRow = loanScheduleOptions.find((row) => row.date === formData.nextRunDate)
    ?? loanScheduleOptions[0]
    ?? null;
  // 编辑态若服务端没下发还款表（例如从首页弹窗进入），退回计划金额展示，不阻塞保存；
  // 新增态必须有表值，否则没有可执行的扣款金额。
  const loanDueAmount = selectedLoanScheduleRow?.payment
    ?? (mode === "edit" && isLoanTask && Number(formData.amount) > 0 ? Number(formData.amount) : null);
  // 还贷款的还款周期只能来自还款表：周期、执行日、金额都由表里那一期决定，
  // 不存在「手填周期」的降级路径（没有表就不允许创建，见 onSubmit 校验）。
  const loanIntervalLocked = isLoanTask;
  // 有还款表时，还款方式/利率/周期全部由表决定，表单里不再出现这些输入项。
  const hasLoanSchedule = isLoanTask && loanScheduleOptions.length > 0;
  // 利率也成功从还款表带回，才真正隐藏这些输入；老计划没有 memo 时仍保留输入，
  // 否则用户既看不到利率也补不了，保存会被服务端卡住。
  const hideLoanDerivedInputs = hasLoanSchedule && formData.annualRate.trim() !== "";

  // 新增还贷款计划：金额不在表单里手填，而是按贷款账户拉还款表的后续未还期次
  // （includeSchedule=1，与负债页还款窗口同源），供用户挑「还哪一期」。
  useEffect(() => {
    if (!isLoanTask || mode === "edit") {
      setLoanScheduleRows([]);
      return;
    }
    if (!actualOpen || !formData.accountId) {
      setLoanScheduleRows([]);
      return;
    }
    const controller = new AbortController();
    const requestedAccountId = formData.accountId;
    setLoanDueLoading(true);
    void (async () => {
      try {
        const params = new URLSearchParams({ date: todayInput(), includeSchedule: "1" });
        const res = await fetch(`/api/v1/liability/repayable-loan-accounts?${params.toString()}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        const payload = res.ok ? await res.json() : null;
        if (controller.signal.aborted) return;
        const rows: Array<Record<string, unknown>> = Array.isArray(payload?.data) ? payload.data : [];
        const row = rows.find((item) => item.accountId === requestedAccountId);
        const rawSchedule = Array.isArray(row?.schedule) ? row.schedule as Array<Record<string, unknown>> : [];
        const parsed: LoanSchedulePickRow[] = rawSchedule
          .map((item) => ({
            period: Number(item.period),
            date: typeof item.date === "string" ? item.date : "",
            payment: Number(item.payment),
            principal: Number(item.principal),
            interest: Number(item.interest),
            remainingPrincipal: Number(item.remainingPrincipal),
          }))
          .filter((item) => Boolean(item.date) && Number.isFinite(item.period) && Number.isFinite(item.payment) && item.payment > 0);
        if (parsed.length === 0) {
          // 兼容旧回包：没有 schedule 时退化成接口给的「最近一次未还期次」。
          const payment = Number(row?.currentPayment);
          if (row && Number.isFinite(payment) && payment > 0 && typeof row.currentDueDate === "string") {
            parsed.push({
              period: Number(row.currentUnpaidPeriod) || 1,
              date: row.currentDueDate,
              payment,
              principal: Number(row.currentPrincipal) || 0,
              interest: Number(row.currentInterest) || 0,
              remainingPrincipal: Math.abs(Number(row.balance) || 0),
            });
          }
        }
        setLoanScheduleRows(parsed);
        if (parsed.length > 0) {
          // 还款周期由还款表决定：新建计划不允许自定义周期，一律采用该贷款还款计划的间隔月数。
          const scheduleIntervalMonths = Number(row?.repaymentIntervalMonths);
          const intervalMonthsPatch = Number.isFinite(scheduleIntervalMonths) && scheduleIntervalMonths > 0
            ? String(scheduleIntervalMonths)
            : null;
          // 还款方式与利率也由该贷款的还款计划决定，表单里不再让用户填。
          const scheduleRepaymentMethod = typeof row?.repaymentMethod === "string" && row.repaymentMethod.trim()
            ? normalizeLoanRepaymentMethod(row.repaymentMethod)
            : null;
          const scheduleAnnualRate = Number(row?.annualRate);
          const annualRatePatch = Number.isFinite(scheduleAnnualRate) && scheduleAnnualRate >= 0 && row?.annualRate != null
            ? String(scheduleAnnualRate)
            : null;
          setFormData((prev) => {
            const picked = parsed.find((item) => item.date === prev.nextRunDate) ?? parsed[0];
            return {
              ...prev,
              nextRunDate: picked.date,
              // 开始日期默认取所选期次，用户仍可自行调整；执行日必须与期次一致。
              startDate: picked.date,
              monthlyExecutionDate: picked.date,
              executionDay: parseDateInput(picked.date)?.getUTCDate().toString() ?? prev.executionDay,
              ...(intervalMonthsPatch ? { repaymentIntervalMonths: intervalMonthsPatch } : {}),
              ...(scheduleRepaymentMethod ? { repaymentMethod: scheduleRepaymentMethod } : {}),
              ...(annualRatePatch ? { annualRate: annualRatePatch } : {}),
              // 计划金额 = 还款表这一期应还本息，执行器后续按同一张表逐期推演。
              amount: picked.payment.toFixed(2),
              cashAccountId: prev.cashAccountId
                || (typeof row?.repaymentAccountId === "string" ? row.repaymentAccountId : ""),
            };
          });
        }
      } catch {
        if (!controller.signal.aborted) setLoanScheduleRows([]);
      } finally {
        if (!controller.signal.aborted) setLoanDueLoading(false);
      }
    })();
    return () => controller.abort();
  }, [actualOpen, formData.accountId, isLoanTask, mode]);
  const lockedEditInterval = mode === "edit" && editData
    ? normalizeBiweekFormData(editData.intervalUnit || "day", String(editData.intervalValue || 1))
    : null;
  const lockedLoanRepaymentIntervalMonths = mode === "edit" && editData
    ? String(editData.repaymentIntervalMonths ?? 1)
    : formData.repaymentIntervalMonths;
  const displayedIntervalUnit = isLoanTask ? "month" : lockedEditInterval?.intervalUnit ?? formData.intervalUnit;
  const displayedIntervalValue = isLoanTask ? lockedLoanRepaymentIntervalMonths || "1" : lockedEditInterval?.intervalValue ?? formData.intervalValue;
  const isOneTimeInterval = displayedIntervalUnit === "once";
  const startDateLocked = mode === "edit";
  // The "cycle" row flattens to 3 columns (unit / interval / execution day)
  // whenever the optional secondary execution day is not rendered; the 4th
  // column only appears for single-interval week/month/year in create mode.
  // 还贷款每周期的执行日由还款表那一期唯一确定，不存在「第二执行日」。
  const showSecondaryExecutionDay = !isOneTimeInterval
    && !isLoanTask
    && mode !== "edit"
    && positiveIntervalValue(formData.intervalValue) === 1
    && (displayedIntervalUnit === "week" || displayedIntervalUnit === "month" || displayedIntervalUnit === "year");
  const nextRunDateMin = mode === "edit" ? toDateInput(editData?.startDate) : undefined;
  const readonlyTransferFromLabel =
    cashOptions.find((option) => option.id === formData.cashAccountId)?.label
    ?? cashAccountList.find((option) => option.id === formData.cashAccountId)?.label
    ?? t("batchImport.unselected");
  const runsLabel =
    mode === "edit"
      ? t("regularInvest.remainingRunsLabel")
      : t("regularInvest.runsOptional");

  function handleTaskTypeChange(taskType: ScheduledTaskType) {
    confirmDaysTouchedRef.current = false;
    arrivalDaysTouchedRef.current = false;
    const nextIsOrdinaryTask = isOrdinaryTaskType(taskType);
    setFormData((prev) => {
      const nextFundName = taskType === "fund_regular_invest"
        ? prev.fundName
        : nextIsOrdinaryTask
          ? (taskType === "income" ? t("transaction.type.income") : t("transaction.type.expense"))
          : scheduledTaskTypeLabel(taskType);
      return {
        ...prev,
        ...derivedNamePatch(prev, nextFundName),
        taskType,
        accountId: taskType === "fund_regular_invest"
          ? ""
          : taskType === "loan_repayment"
            ? ""
            : taskType === "transfer"
              ? ""
              : nextIsOrdinaryTask
                ? (ordinaryAccountList.some((item) => item.id === prev.accountId) ? prev.accountId : "")
                : selectedInsuranceProduct?.accountId ?? "",
        fundCode: taskType === "fund_regular_invest" && prev.taskType === "fund_regular_invest" ? prev.fundCode : "",
        categoryId: nextIsOrdinaryTask && isOrdinaryTaskType(prev.taskType) && prev.taskType === taskType ? prev.categoryId : "",
        categoryName: nextIsOrdinaryTask && isOrdinaryTaskType(prev.taskType) && prev.taskType === taskType ? prev.categoryName : "",
        insuranceProductId: taskType === "insurance_premium" ? prev.insuranceProductId : "",
        policyholderGroupId: taskType === "insurance_premium" ? prev.policyholderGroupId : "",
        metalTypeId: taskType === "metal_regular_invest" ? prev.metalTypeId : "",
        metalTypeName: taskType === "metal_regular_invest" ? prev.metalTypeName : "",
        metalUnitId: taskType === "metal_regular_invest" ? prev.metalUnitId : "",
        metalUnitName: taskType === "metal_regular_invest" ? prev.metalUnitName : "",
        intervalUnit: taskType === "insurance_premium" ? "month" : prev.intervalUnit,
        intervalValue: taskType === "insurance_premium" ? "1" : prev.intervalValue,
        executionDay: taskType === "insurance_premium" ? "" : prev.executionDay,
        cashAccountId: nextIsOrdinaryTask ? "" : prev.cashAccountId,
        feeRate: taskType === "fund_regular_invest" ? prev.feeRate : "0",
        confirmDays: taskType === "fund_regular_invest" ? prev.confirmDays : "0",
        arrivalDays: taskType === "fund_regular_invest" ? prev.arrivalDays : "0",
        annualRate: taskType === "loan_repayment" ? prev.annualRate : "",
        repaymentMethod: taskType === "loan_repayment" ? normalizeLoanRepaymentMethod(prev.repaymentMethod) : "自由还款",
        repaymentIntervalMonths: taskType === "loan_repayment" ? prev.repaymentIntervalMonths : "1",
        skipPendingPreceding: taskType === "fund_regular_invest" ? prev.skipPendingPreceding : false,
      };
    });
  }

  function handleIntervalUnitChange(intervalUnit: string) {
    if (mode === "edit") return;
    setFormData((prev) => ({
      ...prev,
      intervalUnit,
      intervalValue: intervalUnit === "once" ? "1" : prev.intervalValue,
      endDate: intervalUnit === "once" ? "" : prev.endDate,
      totalRuns: intervalUnit === "once" ? "" : prev.totalRuns,
      weeklyExecutionDate: intervalUnit === "week" ? prev.startDate : prev.weeklyExecutionDate,
      monthlyExecutionDate: intervalUnit === "month" ? prev.startDate : prev.monthlyExecutionDate,
      yearlyExecutionDate: intervalUnit === "year" ? prev.startDate : prev.yearlyExecutionDate,
      secondaryWeeklyExecutionDate: intervalUnit === "week" ? prev.secondaryWeeklyExecutionDate : "",
      secondaryMonthlyExecutionDate: intervalUnit === "month" ? prev.secondaryMonthlyExecutionDate : "",
      secondaryYearlyExecutionDate: intervalUnit === "year" ? prev.secondaryYearlyExecutionDate : "",
      executionDay: intervalUnit === "week"
        ? weekdayFromDateInput(prev.startDate) || prev.executionDay
        : intervalUnit === "year"
          ? String(encodeYearlyExecutionDay(prev.startDate) ?? "")
          : intervalUnit === "day" || intervalUnit === "once"
            ? ""
            : intervalUnit === "month"
              ? parseDateInput(prev.startDate)?.getUTCDate().toString() ?? prev.executionDay
              : prev.executionDay,
    }));
  }

  function changeIntervalValue(delta: number) {
    if (mode === "edit") return;
    setFormData((prev) => {
      const intervalValue = clampIntervalValue(prev.intervalValue, delta);
      return {
        ...prev,
        intervalValue,
        ...(positiveIntervalValue(intervalValue) !== 1
          ? {
              secondaryWeeklyExecutionDate: "",
              secondaryMonthlyExecutionDate: "",
              secondaryYearlyExecutionDate: "",
            }
          : {}),
      };
    });
  }

  function handleNestedAccountCreated(id: string, name: string, extra?: { kind?: string }) {
    const kind = extra?.kind ?? (nestedEntityType === "cash-account" ? "bank_debit" : "investment");
    const option = { id, label: name, subLabel: accountKindLabel(t, kind) };

    if (nestedEntityType === "cash-account") {
      setCashAccountList(prev => [...prev, option]);
      setLocalCashSSOptions(prev => prev ? [...prev, option] : prev);
      if (isOrdinaryTaskType(formData.taskType)) {
        setOrdinaryAccountList(prev => [...prev, option]);
        setLocalOrdinarySSOptions(prev => prev ? [...prev, option] : prev);
        setFormData(prev => ({ ...prev, accountId: id }));
      } else {
        setFormData(prev => ({ ...prev, cashAccountId: id }));
      }
    } else {
      setInvestmentAccountList(prev => [...prev, { id, name, label: name }]);
      setLocalInvestmentSSOptions(prev => prev ? [...prev, option] : prev);
      setFormData(prev => ({ ...prev, accountId: id }));
    }

    setNestedEntityType(null);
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

  return (
    <EntryModalShell
        open={actualOpen}
        heightKey="regularInvest"
        // 宽度和高度一样固定：页签切换不再变宽变窄。
        // 宽度必须容得下全部页签：FT 页签组按「N × 最长标签」等宽排布（这里 7 个：
        // 基金定投/贵金属积存/转账/还贷款/保费缴费/收入/支出，约 830px），
        // 档位窄了页签条会顶出卡片右边（md 608 时溢出 33px、最后一个页签露出卡片外）。
        width="2xl"
        title={title}
        onClose={() => setActualOpen(false)}
        onSubmit={onSubmit}
        tabs={TASK_TYPE_OPTIONS.map((item) => ({
          id: item.value,
          label: t(item.labelKey),
          // 编辑态只读：沿用原按钮组的 `disabled`
          disabled: mode === "edit",
        }))}
        activeTabId={displayTaskType}
        onTabChange={(id) => {
          if (mode === "create") handleTaskTypeChange(id as ScheduledTaskType);
        }}
        footer={(
          <>
            {mode === "create" ? (
              <button
                type="button"
                disabled={submitting}
                onClick={() => { void savePlan(true); }}
                className="secondary-button h-9 px-4 text-sm disabled:opacity-50"
              >
                {submitting ? t("txForm.saving") : t("txForm.saveAndRepeat")}
              </button>
            ) : null}
            <button
              type="submit"
              disabled={submitting}
              className="primary-button h-9 px-4 text-sm disabled:opacity-50"
            >
              {submitting ? t("txForm.saving") : t("common.save")}
            </button>
          </>
        )}
        overlays={
                  <>
            {nestedEntityType && typeof document !== "undefined" ? createPortal(
                    <NestedAddModal
                      mode="compact"
                      entityType="account"
                      open={true}
                      onClose={() => setNestedEntityType(null)}
                      onCreated={handleNestedAccountCreated}
                      extraFields={nestedEntityType === "cash-account"
                        ? undefined
                        : { kind: "investment", investProductType: defaultInvestProductType || "fund" }}
                      hiddenFields={nestedEntityType === "cash-account" ? [] : ["kind", "investProductType"]}
                      allowedAccountKinds={nestedEntityType === "cash-account" ? ["bank_debit", "ewallet"] : undefined}
                      nestedFieldData={localNestedFieldData ?? nestedFieldData}
                      onNestedCreated={handleNestedOptionCreated}
                    />,
                    document.body,
                  ) : null}
                  </>
        }
      >

              <div className="space-y-1">
                <div className="text-xs font-medium text-slate-600">{t("regularInvest.planName")}</div>
                <input
                  className="h-9 w-full rounded-md border border-slate-200 px-3 text-sm outline-none focus:border-blue-300"
                  value={formData.planName}
                  onChange={(e) => setFormData(d => ({ ...d, planName: e.target.value }))}
                  placeholder={t("regularInvest.placeholder.planName")}
                />
              </div>

              {isDepositSystemPlan ? (
                <div className="space-y-3 rounded-lg border border-slate-100 bg-slate-50/60 p-2">
                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <div className="text-xs font-medium text-slate-600">
                        {isDepositAccrualPlan ? t("regularInvest.account.cashFundAccount") : t("txForm.transferFrom")}
                      </div>
                      <div className="h-9 w-full rounded-md border border-slate-200 bg-slate-50 px-3 text-sm text-slate-700 flex items-center">
                        {displayAccountLabel}
                      </div>
                    </div>
                    {isDepositAccrualPlan ? (
                      <div className="space-y-1">
                        <div className="text-xs font-medium text-slate-600">{t("regularInvest.category")}</div>
                        <div className="h-9 w-full rounded-md border border-slate-200 bg-slate-50 px-3 text-sm text-slate-700 flex items-center">
                          {t("systemCategory.depositInterest")}
                        </div>
                      </div>
                    ) : cashAccountList.length > 0 ? (
                      <div className="space-y-1">
                        <div className="text-xs font-medium text-slate-600">{t("txForm.transferTo")}</div>
                        <SmartSelect mode="single" value={formData.cashAccountId}
                          onChange={(id) => { setFormData(d => ({ ...d, cashAccountId: id })); }}
                          options={cashOptions}
                          placeholder={t("regularInvest.placeholder.transferTo")}
                          onCreateClick={() => setNestedEntityType("cash-account")}
                          createLabel={t("settings.accounts.add")}
                          onCycleOwnerFilter={cfCycle} ownerFilterLabel={cfLabel} />
                      </div>
                    ) : null}
                  </div>
                  {editData?.taskSystemSource ? (
                    <div className="space-y-1">
                      <div className="text-xs font-medium text-slate-600">
                        {editData.taskSystemSource.kind === "bond" ? t("regularInvest.client.linkedBond") : t("regularInvest.client.linkedDeposit")}
                      </div>
                      <div className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm text-slate-700 flex items-center">
                        {editData.taskSystemSource.name}
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : isTransferTask ? (
                <div className={`grid items-end gap-3 rounded-lg border border-slate-100 bg-slate-50/60 p-2 ${mode === "edit" ? "grid-cols-2" : "grid-cols-[1fr_auto_1fr]"}`}>
                  <div className="space-y-1">
                    <div className="text-xs font-medium text-slate-600">{t("txForm.transferFrom")}</div>
                    {mode === "edit" ? (
                      <div className="h-9 w-full rounded-md border border-slate-200 bg-slate-50 px-3 text-sm text-slate-600 flex items-center">
                        {readonlyTransferFromLabel}
                      </div>
                    ) : (
                      <div className={REQUIRED_FIELD_CLASS}>
                        <SmartSelect mode="single" value={formData.cashAccountId}
                          onChange={(id) => { setFormData(d => ({ ...d, cashAccountId: id })); }}
                          options={cashOptions}
                          placeholder={t("regularInvest.placeholder.transferFrom")}
                          onCreateClick={() => setNestedEntityType("cash-account")}
                          createLabel={t("settings.accounts.add")}
                          onCycleOwnerFilter={cfCycle} ownerFilterLabel={cfLabel} />
                      </div>
                    )}
                  </div>

                  {mode === "edit" ? null : (
                    <div className="flex flex-col items-center gap-1 pb-0.5">
                      <div className="flex h-6 items-center justify-center text-emerald-600" title={t("regularInvest.fundDirection")}>
                        <ArrowRight className="h-4 w-4" />
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          const fromId = formData.cashAccountId;
                          const toId = formData.accountId;
                          const nextTarget = transferTargetOptions.find((item) => item.id === fromId);
                          setFormData(d => ({
                            ...d,
                            ...derivedNamePatch(d, nextTarget?.label ?? d.fundName),
                            cashAccountId: toId,
                            accountId: fromId,
                          }));
                        }}
                        disabled={!formData.cashAccountId && !formData.accountId}
                        className="flex h-9 w-9 items-center justify-center rounded-md border border-slate-200 bg-white text-slate-600 hover:border-blue-200 hover:bg-blue-50 disabled:cursor-not-allowed disabled:opacity-50"
                        title={t("txForm.swapAccountsTitle")}
                      >
                        <ArrowLeftRight className="h-4 w-4" />
                      </button>
                    </div>
                  )}

                  <div className="space-y-1">
                    <div className="text-xs font-medium text-slate-600">{t("txForm.transferTo")}</div>
                    <div className={REQUIRED_FIELD_CLASS}>
                      <SmartSelect mode="single" value={formData.accountId}
                        onChange={(id) => { setFormData(d => ({
                          ...d,
                          ...derivedNamePatch(d, transferTargetOptions.find((item) => item.id === id)?.label ?? t("transaction.type.transfer")),
                          accountId: id,
                        })); }}
                        options={transferTargetOptions}
                        placeholder={t("regularInvest.placeholder.transferTo")} />
                    </div>
                  </div>
                </div>
              ) : isInsuranceTask ? (
                <div className="space-y-3">
                  <div className="space-y-1">
                    <div className="text-xs font-medium text-slate-600">{t("settings.insuranceProducts")}</div>
                    {mode === "edit" ? (
                      <div className="h-9 w-full rounded-md border border-slate-200 bg-slate-50 px-3 text-sm text-slate-700 flex items-center">
                        {selectedInsuranceProduct?.label || formData.fundName || t("regularInvest.taskType.insurancePremium")}
                      </div>
                    ) : (
                      <SmartSelect mode="single" value={formData.insuranceProductId}
                        onChange={(id) => {
                          const product = (insuranceProductOptions ?? []).find((item) => item.id === id);
                          const nextFundName = product?.label ?? t("regularInvest.taskType.insurancePremium");
                          setFormData(d => ({
                            ...d,
                            ...derivedNamePatch(d, nextFundName),
                            insuranceProductId: id,
                            policyholderGroupId: product?.ownerGroupId ?? d.policyholderGroupId,
                            accountId: product?.accountId ?? "",
                            amount: !d.amount && product?.premiumAmount != null ? String(product.premiumAmount) : d.amount,
                            intervalUnit: product?.premiumFrequencyMonths === 12
                              ? "year"
                              : product?.premiumFrequencyMonths && product.premiumFrequencyMonths > 0 && product.premiumFrequencyMonths !== 999999
                                ? "month"
                                : d.intervalUnit,
                            intervalValue: product?.premiumFrequencyMonths && product.premiumFrequencyMonths > 0 && product.premiumFrequencyMonths !== 999999
                              ? String(product.premiumFrequencyMonths === 12 ? 1 : product.premiumFrequencyMonths)
                              : d.intervalValue,
                          }));
                        }}
                        options={insuranceOptions}
                        placeholder={t("regularInvest.placeholder.insuranceProduct")} />
                    )}
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <div className="text-xs font-medium text-slate-600">{t("regularInvest.policyholderOptional")}</div>
                      <SmartSelect mode="single" value={formData.policyholderGroupId}
                        onChange={(id) => setFormData(d => ({ ...d, policyholderGroupId: id }))}
                        options={policyholderOptions}
                        placeholder={t("regularInvest.allPolicyholders")} />
                    </div>

                    {cashAccountList.length > 0 && (
                      <div className="space-y-1">
                        <div className="text-xs font-medium text-slate-600">{t("txForm.cashAccount")}</div>
                        <SmartSelect mode="single" value={formData.cashAccountId}
                          onChange={(id) => { setFormData(d => ({ ...d, cashAccountId: id })); }}
                          options={cashOptions}
                          placeholder={t("regularInvest.placeholder.account")}
                          onCreateClick={() => setNestedEntityType("cash-account")}
                          createLabel={t("settings.accounts.add")}
                          onCycleOwnerFilter={cfCycle} ownerFilterLabel={cfLabel} />
                      </div>
                    )}
                  </div>
                </div>
              ) : isOrdinaryTask ? (
                <div className="space-y-3 rounded-lg border border-slate-100 bg-slate-50/60 p-2">
                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <div className="text-xs font-medium text-slate-600">{t("regularInvest.account.cashFundAccount")}</div>
                      <div className={REQUIRED_FIELD_CLASS}>
                        <SmartSelect mode="single" value={formData.accountId}
                          onChange={(id) => { setFormData(d => ({ ...d, accountId: id })); }}
                          options={ordinaryOptions}
                          placeholder={t("regularInvest.placeholder.cashFundAccount")}
                          onCreateClick={() => setNestedEntityType("cash-account")}
                          createLabel={t("settings.accounts.add")}
                          onCycleOwnerFilter={ofCycle} ownerFilterLabel={ofLabel} />
                      </div>
                    </div>
                    <div className="space-y-1">
                      <div className="text-xs font-medium text-slate-600">{t("regularInvest.category")}</div>
                      <SmartSelect mode="single" value={formData.categoryId}
                        onChange={(id) => {
                          const category = ordinaryCategoryOptions.find((option) => option.id === id);
                          const categoryName = category?.sourceName ?? cleanOptionLabel(category?.label);
                          const nextFundName = categoryName || (formData.taskType === "income" ? t("transaction.type.income") : t("transaction.type.expense"));
                          setFormData(d => ({
                            ...d,
                            ...derivedNamePatch(d, nextFundName),
                            categoryId: id,
                            categoryName,
                          }));
                        }}
                        options={ordinaryCategoryOptions}
                        placeholder={t("regularInvest.placeholder.category")}
                        behavior={REGULAR_INVEST_CATEGORY_SMART_SELECT_BEHAVIOR} />
                    </div>
                  </div>
                </div>
              ) : isLoanTask ? (
                <div className="grid grid-cols-2 gap-3">
                  {/* 还贷款是「从资金账户扣款、偿还贷款账户」，两个账户缺一不可；
                      贷款账户在编辑态只读 —— 还款表才是事实来源，见 loanDerivedFieldsLocked。 */}
                  <div className="space-y-1">
                    <div className="text-xs font-medium text-slate-600">{t("regularInvest.account.loanAccount")}</div>
                    {mode === "edit" ? (
                      <div className="h-9 w-full rounded-md border border-slate-200 bg-slate-50 px-3 text-sm text-slate-600 flex items-center">
                        {displayAccountLabel}
                      </div>
                    ) : (
                      <div className={REQUIRED_FIELD_CLASS}>
                        <SmartSelect mode="single" value={formData.accountId}
                          onChange={(id) => { setFormData(d => ({
                            ...d,
                            ...derivedNamePatch(d, loanOptions.find((item) => item.id === id)?.label ?? scheduledTaskTypeLabel("loan_repayment")),
                            accountId: id,
                          })); }}
                          options={loanOptions}
                          placeholder={t("regularInvest.placeholder.loanAccount")} />
                      </div>
                    )}
                  </div>
                  {cashAccountList.length > 0 && (
                    <div className="space-y-1">
                      <div className="text-xs font-medium text-slate-600">{t("txForm.cashAccount")}</div>
                      <div className={REQUIRED_FIELD_CLASS}>
                        <SmartSelect mode="single" value={formData.cashAccountId}
                          onChange={(id) => { setFormData(d => ({ ...d, cashAccountId: id })); }}
                          options={cashOptions}
                          placeholder={t("regularInvest.placeholder.account")}
                          onCreateClick={() => setNestedEntityType("cash-account")}
                          createLabel={t("settings.accounts.add")}
                          onCycleOwnerFilter={cfCycle} ownerFilterLabel={cfLabel} />
                      </div>
                    </div>
                  )}
                  {/* 选好贷款账户就自动带出还款表：期次决定金额、执行日与还款周期，
                      这些都不再让用户填，只剩开始日期可选。 */}
                  <div className="col-span-2 space-y-1">
                    <div className="text-xs font-medium text-slate-600">{t("regularInvest.loanSchedulePick")}</div>
                    <select
                      value={selectedLoanScheduleRow?.date ?? ""}
                      onChange={(event) => {
                        const picked = loanScheduleOptions.find((row) => row.date === event.target.value);
                        if (!picked) return;
                        setFormData((prev) => ({
                          ...prev,
                          nextRunDate: picked.date,
                          // 期次决定金额/执行日/周期；开始日期由用户自己选，不跟着变。
                          monthlyExecutionDate: picked.date,
                          executionDay: parseDateInput(picked.date)?.getUTCDate().toString() ?? prev.executionDay,
                          amount: picked.payment.toFixed(2),
                        }));
                      }}
                      disabled={loanScheduleOptions.length === 0}
                      className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-500"
                    >
                      {loanScheduleOptions.length === 0 ? (
                        <option value="">
                          {loanDueLoading ? t("regularInvest.loanCurrentDueLoading") : t("regularInvest.loanScheduleEmpty")}
                        </option>
                      ) : loanScheduleOptions.map((row) => (
                        <option key={row.date} value={row.date}>
                          {t("regularInvest.loanScheduleOption", {
                            period: String(row.period),
                            date: row.date,
                            amount: row.payment.toFixed(2),
                          })}
                        </option>
                      ))}
                    </select>
                    {mode !== "edit" && !loanDueLoading && loanScheduleOptions.length === 0 ? (
                      <div className="text-[11px] text-amber-600">{t("regularInvest.loanScheduleRequiredHint")}</div>
                    ) : null}
                    {showGuideHints ? (
                      <div className="text-[11px] text-slate-400">
                        {selectedLoanScheduleRow
                          ? t("regularInvest.loanCurrentDueHint", {
                              period: String(selectedLoanScheduleRow.period),
                              date: selectedLoanScheduleRow.date,
                              amount: selectedLoanScheduleRow.payment.toFixed(2),
                            })
                          : mode === "edit"
                            ? t("regularInvest.loanCurrentDueFallback", { amount: Number(formData.amount || 0).toFixed(2) })
                            : t("regularInvest.loanCurrentDueSource")}
                      </div>
                    ) : null}
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <div className="text-xs font-medium text-slate-600">
                      {isFundTask
                        ? t("viewImport.fundAccount")
                        : isMetalTask
                          ? t("regularInvest.metal.account")
                          : isInsuranceTask
                            ? t("settings.insuranceProducts")
                            : t("regularInvest.account.targetAccount")}
                    </div>
                    {isMetalTask ? (
                      metalAccountOptions.length > 0 ? (
                        <div className={REQUIRED_FIELD_CLASS}>
                          <SmartSelect mode="single" value={formData.accountId}
                            onChange={(id) => { setFormData(d => ({ ...d, accountId: id })); }}
                            options={metalAccountOptions}
                            placeholder={t("regularInvest.metal.accountPlaceholder")} />
                        </div>
                      ) : (
                        <div className="h-9 w-full rounded-md border border-slate-200 bg-slate-50 px-3 text-sm text-slate-700 flex items-center">
                          {t("regularInvest.metal.accountEmpty")}
                        </div>
                      )
                    ) : isFundTask ? (
                      investmentAccountList.length > 0 ? (
                        <div className={REQUIRED_FIELD_CLASS}>
                          <SmartSelect mode="single" value={formData.accountId}
                            onChange={(id) => { setFormData(d => ({ ...d, accountId: id })); }}
                            options={investmentOptions}
                            placeholder={t("regularInvest.placeholder.fundAccount")}
                            onCreateClick={() => setNestedEntityType("invest-account")}
                            createLabel={t("settings.accounts.add")}
                            onCycleOwnerFilter={ifCycle} ownerFilterLabel={ifLabel} />
                        </div>
                      ) : (
                        <div className="h-9 w-full rounded-md border border-slate-200 bg-slate-50 px-3 text-sm text-slate-700 flex items-center">
                          {displayAccountLabel}
                        </div>
                      )
                    ) : mode === "edit" && isInsuranceTask ? (
                      <div className="h-9 w-full rounded-md border border-slate-200 bg-slate-50 px-3 text-sm text-slate-700 flex items-center">
                        {selectedInsuranceProduct?.label || formData.fundName || t("regularInvest.taskType.insurancePremium")}
                      </div>
                    ) : (
                      <SmartSelect mode="single" value={formData.insuranceProductId}
                        onChange={(id) => {
                          const product = (insuranceProductOptions ?? []).find((item) => item.id === id);
                          const nextFundName = product?.label ?? t("regularInvest.taskType.insurancePremium");
                          setFormData(d => ({
                            ...d,
                            ...derivedNamePatch(d, nextFundName),
                            insuranceProductId: id,
                            accountId: product?.accountId ?? "",
                          }));
                        }}
                        options={insuranceOptions}
                        placeholder={t("regularInvest.placeholder.insuranceProduct")} />
                    )}
                  </div>

                  {cashAccountList.length > 0 && (
                    <div className="space-y-1">
                      <div className="text-xs font-medium text-slate-600">{t("txForm.cashAccount")}</div>
                      <div className={REQUIRED_FIELD_CLASS}>
                        <SmartSelect mode="single" value={formData.cashAccountId}
                          onChange={(id) => { setFormData(d => ({ ...d, cashAccountId: id })); }}
                          options={cashOptions}
                          placeholder={t("regularInvest.placeholder.account")}
                          onCreateClick={() => setNestedEntityType("cash-account")}
                          createLabel={t("settings.accounts.add")}
                          onCycleOwnerFilter={cfCycle} ownerFilterLabel={cfLabel} />
                      </div>
                    </div>
                  )}
                </div>
              )}

              {isMetalTask && (
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <div className="text-xs font-medium text-slate-600">{t("regularInvest.metal.type")}</div>
                    <div className={REQUIRED_FIELD_CLASS}>
                      <SmartSelect
                        mode="single"
                        value={formData.metalTypeId}
                        onChange={(id) => {
                          const type = metalCatalog.types.find((item) => item.id === id);
                          setFormData((d) => ({ ...d, metalTypeId: id, metalTypeName: type?.name ?? "" }));
                        }}
                        options={metalCatalog.types.map((item) => ({ id: item.id, label: `${item.name}·${item.code}` }))}
                        placeholder={t("regularInvest.metal.typePlaceholder")}
                      />
                    </div>
                  </div>
                  <div className="space-y-1">
                    <div className="text-xs font-medium text-slate-600">{t("regularInvest.metal.unit")}</div>
                    <div className={REQUIRED_FIELD_CLASS}>
                      <SmartSelect
                        mode="single"
                        value={formData.metalUnitId}
                        onChange={(id) => {
                          const unit = metalCatalog.units.find((item) => item.id === id);
                          setFormData((d) => ({
                            ...d,
                            metalUnitId: id,
                            metalUnitName: unit ? (unit.symbol ? `${unit.name}(${unit.symbol})` : unit.name) : "",
                          }));
                        }}
                        options={metalCatalog.units.map((item) => ({
                          id: item.id,
                          label: item.symbol ? `${item.name} (${item.symbol})` : item.name,
                        }))}
                        placeholder={t("regularInvest.metal.unitPlaceholder")}
                      />
                    </div>
                  </div>
                </div>
              )}

              {isFundTask && (
                // 「基金代码」只占原来的三分之一宽度（1fr : 5fr），省下的空间全部给右侧的基金名称
                <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,5fr)] gap-2 items-end">
                  <div className="space-y-1">
                    <div className="text-xs font-medium text-slate-600">{t("viewImport.fundCode")}</div>
                    {mode === "edit" ? (
                      <div className="h-9 w-full rounded-md border border-slate-200 bg-slate-50 px-3 text-sm text-slate-700 flex items-center">{formData.fundCode}</div>
                    ) : (
                      <input
                        value={formData.fundCode}
                        onChange={(e) => setFormData(d => ({ ...d, fundCode: e.target.value }))}
                        onBlur={handleFundCodeBlur}
                        placeholder={t("regularInvest.codePlaceholder")}
                        className={`h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none ${REQUIRED_FIELD_CLASS}`}
                      />
                    )}
                  </div>
                  {mode === "create" && (
                    <button
                      type="button"
                      onClick={() => fetchFundName(formData.fundCode)}
                      disabled={nameLoading || !formData.fundCode}
                      className="h-9 px-2 rounded-md border border-slate-200 bg-white text-xs text-blue-600 hover:bg-blue-50 disabled:opacity-50 shrink-0"
                    >
                      {nameLoading ? "…" : t("regularInvest.fetch")}
                    </button>
                  )}
                  {mode === "edit" && <div />}
                  <div className="space-y-1">
                    <div className="text-xs font-medium text-slate-600">
                      {t("viewImport.fundName")}{nameLoading && <span className="ml-1 text-slate-400 font-normal">{t("regularInvest.fetching")}</span>}
                    </div>
                    <input
                      value={formData.fundName}
                      onChange={(e) => setFormData(d => ({ ...d, ...derivedNamePatch(d, e.target.value) }))}
                      placeholder={formData.fundCode?.length === 6 && !formData.fundName && !nameLoading ? t("regularInvest.fetchFailed") : ""}
                      className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none"
                    />
                  </div>
                </div>
              )}

              {isFundTask && (
                <>
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <div className="text-xs font-medium text-slate-600">{t("regularInvest.confirmDaysLabel")}</div>
                    <input
                      inputMode="numeric"
                      min="0"
                      value={formData.confirmDays}
                      disabled={confirmRuleLocked}
                      title={confirmRuleLocked ? t("fundConfirmDays.localEditHint") : undefined}
                      onChange={(e) => {
                        confirmDaysTouchedRef.current = true;
                        setFormData(d => ({ ...d, confirmDays: e.target.value }));
                      }}
                      placeholder="1"
                      className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none disabled:bg-slate-50 disabled:text-slate-500"
                    />
                  </div>
                  <div className="space-y-1">
                    <div className="text-xs font-medium text-slate-600">{t("regularInvest.arrivalDaysLabel")}</div>
                    <input
                      inputMode="numeric"
                      min="0"
                      value={formData.arrivalDays}
                      disabled={confirmRuleLocked}
                      title={confirmRuleLocked ? t("fundConfirmDays.localEditHint") : undefined}
                      onChange={(e) => {
                        arrivalDaysTouchedRef.current = true;
                        setFormData(d => ({ ...d, arrivalDays: e.target.value }));
                      }}
                      placeholder="2"
                      className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none disabled:bg-slate-50 disabled:text-slate-500"
                    />
                  </div>
                </div>
                {confirmRuleLocked ? (
                  <div className="text-[11px] leading-4 text-slate-400">{t("fundConfirmDays.localEditHint")}</div>
                ) : null}
                </>
              )}

              <div className={isOneTimeInterval
                ? "grid grid-cols-1 gap-3"
                : isLoanTask
                  // 还贷款只有「开始日期 + 本期应还」两个字段，并排一行即可（日期固定占第一格）。
                  ? "grid grid-cols-2 gap-3"
                  : "grid grid-cols-[minmax(0,3fr)_minmax(0,3fr)_minmax(0,1fr)] gap-3"}>
                <div className="space-y-1">
                  <div className="text-xs font-medium text-slate-600">{t("stockFee.effectiveDateLabel")}</div>
                  <DateStepper
                    value={formData.startDate}
                    onChange={(value) => setFormData(d => mode === "edit"
                        ? { ...d, startDate: value }
                        : ({
                      ...d,
                      startDate: value,
                      weeklyExecutionDate: d.intervalUnit === "week"
                        ? weeklyExecutionDateInStartMonth(value, weekdayFromDateInput(d.weeklyExecutionDate) || d.executionDay)
                        : d.weeklyExecutionDate,
                      secondaryWeeklyExecutionDate: d.intervalUnit === "week" && d.secondaryWeeklyExecutionDate
                        ? weeklyExecutionDateInStartMonth(value, weekdayFromDateInput(d.secondaryWeeklyExecutionDate))
                        : d.secondaryWeeklyExecutionDate,
                      monthlyExecutionDate: monthlyExecutionDateInStartMonth(value, d.executionDay),
                      yearlyExecutionDate: d.intervalUnit === "year"
                        ? yearlyExecutionDateInStartYear(value, d.executionDay || String(encodeYearlyExecutionDay(d.yearlyExecutionDate || d.startDate) ?? ""))
                        : d.yearlyExecutionDate,
                      secondaryMonthlyExecutionDate: d.intervalUnit === "month" && d.secondaryMonthlyExecutionDate
                        ? secondaryExecutionDateInStartPeriod(
                            value,
                            "month",
                            parseDateInput(d.secondaryMonthlyExecutionDate)?.getUTCDate().toString() ?? "",
                          )
                        : d.secondaryMonthlyExecutionDate,
                      secondaryYearlyExecutionDate: d.intervalUnit === "year" && d.secondaryYearlyExecutionDate
                        ? secondaryExecutionDateInStartPeriod(
                            value,
                            "year",
                            String(encodeYearlyExecutionDay(d.secondaryYearlyExecutionDate) ?? ""),
                          )
                        : d.secondaryYearlyExecutionDate,
                      }))}
                      // 还贷款里唯一可调的就是开始日期（默认取所选期次日期），
                      // 金额、还款周期与执行日都由还款表固定。
                      disabled={startDateLocked}
                      className={REQUIRED_FIELD_CLASS}
                    />
                  {showGuideHints && (startDateLocked || isLoanTask) ? (
                    <div className="text-[11px] text-slate-400">
                      {startDateLocked ? t("regularInvest.startDateLockedHint") : t("regularInvest.loanStartDateOptional")}
                    </div>
                  ) : null}
                </div>
                {isLoanTask && (
                  <div className="space-y-1">
                    <div className="text-xs font-medium text-slate-600">{t("regularInvest.loanCurrentDue")}</div>
                    <div className={`flex h-9 items-center rounded-md border px-3 text-sm tabular-nums ${
                      loanDueAmount != null
                        ? "border-slate-200 bg-slate-50 text-slate-700"
                        : "border-amber-200 bg-amber-50 text-amber-700"
                    }`}>
                      {loanDueAmount != null
                        ? loanDueAmount.toFixed(2)
                        : loanDueLoading
                          ? t("regularInvest.loanCurrentDueLoading")
                          : t("regularInvest.loanCurrentDueMissing")}
                    </div>
                  </div>
                )}
                {!isOneTimeInterval && !isLoanTask && (
                  <div className="space-y-1">
                    <div className="text-xs font-medium text-slate-600">{t("regularInvest.stopDateOptional")}</div>
                    <DateStepper
                      value={formData.endDate}
                      onChange={(value) => setFormData(d => ({ ...d, endDate: value }))}
                    />
                  </div>
                )}
                {!isOneTimeInterval && !isLoanTask && (
                  <div className="space-y-1">
                    <div className="text-xs font-medium text-slate-600">
                      {runsLabel}
                    </div>
                    <input
                      inputMode="numeric"
                      min="1"
                      value={formData.totalRuns}
                      onChange={(e) => {
                        totalRunsTouchedRef.current = true;
                        setFormData(d => ({ ...d, totalRuns: e.target.value }));
                      }}
                      placeholder={t("regularInvest.unlimited")}
                      className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none"
                    />
                  </div>
                )}
              </div>

              <div className="space-y-2">
                <div className={
                    isOneTimeInterval
                      ? "grid grid-cols-1 gap-3"
                    : showSecondaryExecutionDay
                      // 「周期」「间隔」只占日期组件的一半宽度，剩余空间全部让给右侧的日期组件
                      ? "grid grid-cols-[minmax(0,0.5fr)_minmax(0,0.5fr)_minmax(0,1fr)_minmax(0,1fr)] gap-3"
                      : "grid grid-cols-[minmax(0,0.5fr)_minmax(0,0.5fr)_minmax(0,1fr)] gap-3"
                }>
                  <div className="space-y-1">
                    <div className="text-xs font-medium text-slate-600">{t("regularInvest.intervalUnit")}</div>
                    <select
                      value={displayedIntervalUnit}
                      onChange={(e) => handleIntervalUnitChange(e.target.value)}
                      disabled={scheduleLocked}
                      className={`h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none ring-1 ring-rose-200/80 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-500`}
                    >
                      {Object.entries(INTERVAL_LABELS).map(([v, labelKey]) => (
                        <option key={v} value={v}>{t(labelKey)}</option>
                      ))}
                    </select>
                  </div>
                  {!isOneTimeInterval && (
                  <div className="space-y-1">
                    <div className="text-xs font-medium text-slate-600">{t("regularInvest.interval")}</div>
                    <div className="relative">
                      <input
                        inputMode="numeric"
                        min="1"
                        value={scheduleLocked ? displayedIntervalValue : formData.intervalValue}
                        onChange={(e) => setFormData(d => ({
                          ...d,
                          intervalValue: e.target.value,
                          ...(positiveIntervalValue(e.target.value) !== 1
                            ? {
                                secondaryWeeklyExecutionDate: "",
                                secondaryMonthlyExecutionDate: "",
                                secondaryYearlyExecutionDate: "",
                              }
                            : {}),
                        }))}
                        disabled={scheduleLocked}
                        className={`h-9 w-full rounded-md border border-slate-200 bg-white px-3 pr-8 text-sm outline-none ring-1 ring-rose-200/80 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-500`}
                      />
                      <div className="absolute bottom-px right-px top-px flex w-5 flex-col overflow-hidden rounded-r bg-white/95">
                        <button
                          type="button"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => changeIntervalValue(1)}
                          disabled={scheduleLocked}
                          className="flex flex-1 items-center justify-center text-slate-500 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40"
                          title={t("dateStepper.nextDay")}
                          aria-label={t("dateStepper.nextDay")}
                        >
                          <ChevronUp className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => changeIntervalValue(-1)}
                          disabled={scheduleLocked || positiveIntervalValue(formData.intervalValue) <= 1}
                          className="flex flex-1 items-center justify-center border-t border-slate-200 text-slate-500 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40"
                          title={t("dateStepper.prevDay")}
                          aria-label={t("dateStepper.prevDay")}
                        >
                          <ChevronDown className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                  )}
                  <div className="space-y-1">
                    <div className="text-xs font-medium text-slate-600">{mode === "edit" ? t("regularInvest.nextRunDateLabel") : t("regularInvest.executionDay")}</div>
                    {displayedIntervalUnit === "day" || displayedIntervalUnit === "once" ? (
                      mode === "edit" ? (
                        // 按天 / 一次性计划：下一执行日就是排期游标（day 无锚点、once 只有这一次），
                        // 编辑时放开为可改，服务端 updateRegularInvest 直接采纳。
                        <DateStepper
                          value={formData.nextRunDate}
                          min={nextRunDateMin}
                          onChange={(value) => setFormData((d) => ({ ...d, nextRunDate: value }))}
                          className={REQUIRED_FIELD_CLASS}
                        />
                      ) : (
                        // 新建时首次执行日 = 开始日期，无需单独指定。
                        <input
                          type="text"
                          value={t("regularInvest.noDayRequired")}
                          disabled
                          className="h-9 w-full rounded-md border border-slate-200 bg-slate-50 px-3 text-sm text-slate-500 cursor-not-allowed"
                        />
                      )
                    ) : displayedIntervalUnit === "week" ? (
                      (() => {
                        const weeklyBounds = executionDayBounds(formData.startDate, nextRunDateMin);
                        return (
                          <DateStepper
                            value={mode === "edit" ? formData.nextRunDate : formData.weeklyExecutionDate}
                            min={weeklyBounds.min}
                            max={weeklyBounds.max}
                            onChange={(value) => setFormData(d => mode === "edit"
                              ? { ...d, nextRunDate: value, executionDay: weekdayFromDateInput(value) }
                              : {
                                  ...d,
                                  weeklyExecutionDate: value,
                                  executionDay: weekdayFromDateInput(value),
                                })}
                            className={REQUIRED_FIELD_CLASS}
                          />
                        );
                      })()
                    ) : displayedIntervalUnit === "month" ? (
                      (() => {
                        const monthlyBounds = executionDayBounds(formData.startDate, nextRunDateMin);
                        return (
                          <div className="space-y-1">
                            <DateStepper
                              value={mode === "edit" ? formData.nextRunDate : formData.monthlyExecutionDate}
                              min={monthlyBounds.min}
                              max={monthlyBounds.max}
                              // 还贷款的执行日由所选还款表期次决定，新增态不允许另行自定义。
                              disabled={loanIntervalLocked && mode !== "edit"}
                              onChange={(value) => setFormData(d => mode === "edit"
                                ? { ...d, nextRunDate: value, executionDay: parseDateInput(value)?.getUTCDate().toString() ?? d.executionDay }
                                : {
                                    ...d,
                                    monthlyExecutionDate: value,
                                    executionDay: parseDateInput(value)?.getUTCDate().toString() ?? d.executionDay,
                                  })}
                              className={REQUIRED_FIELD_CLASS}
                            />
                            <div className="text-[11px] text-slate-400">{t("regularInvest.primaryExecutionDay")}</div>
                          </div>
                        );
                      })()
                    ) : displayedIntervalUnit === "year" ? (
                      (() => {
                        const yearlyBounds = executionDayBounds(formData.startDate, nextRunDateMin);
                        return (
                          <div className="space-y-1">
                            <DateStepper
                              value={mode === "edit" ? formData.nextRunDate : formData.yearlyExecutionDate}
                              min={yearlyBounds.min}
                              max={yearlyBounds.max}
                              onChange={(value) => setFormData(d => mode === "edit"
                                ? { ...d, nextRunDate: value, executionDay: encodeYearlyExecutionDay(value)?.toString() ?? d.executionDay }
                                : {
                                    ...d,
                                    yearlyExecutionDate: value,
                                    executionDay: encodeYearlyExecutionDay(value)?.toString() ?? d.executionDay,
                                  })}
                              className={REQUIRED_FIELD_CLASS}
                            />
                            <div className="text-[11px] text-slate-400">{t("regularInvest.primaryExecutionDay")}</div>
                          </div>
                        );
                      })()
                    ) : (
                      <select
                        value={formData.executionDay}
                        onChange={(e) => setFormData(d => ({ ...d, executionDay: e.target.value }))}
                        className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none ring-1 ring-rose-200/80"
                      >
                        <option value="">{t("regularInvest.notSpecified")}</option>
                        {Array.from({ length: 31 }, (_, i) => i + 1).map((day) => (
                          <option key={day} value={day}>{t("regularInvest.daySuffix", { day })}</option>
                        ))}
                      </select>
                    )}
                  </div>
                  {showSecondaryExecutionDay && (
                    <div className="space-y-1">
                      <div className="text-xs font-medium text-slate-600">{t("regularInvest.secondaryExecutionDayOptional")}</div>
                      <DateStepper
                        value={displayedIntervalUnit === "week"
                          ? formData.secondaryWeeklyExecutionDate
                          : displayedIntervalUnit === "month"
                          ? formData.secondaryMonthlyExecutionDate
                          : formData.secondaryYearlyExecutionDate}
                        min={secondaryExecutionDayBounds(
                          displayedIntervalUnit === "week"
                            ? formData.weeklyExecutionDate
                            : displayedIntervalUnit === "month"
                              ? formData.monthlyExecutionDate
                              : formData.yearlyExecutionDate,
                          displayedIntervalUnit,
                        ).min}
                        max={secondaryExecutionDayBounds(
                          displayedIntervalUnit === "week"
                            ? formData.weeklyExecutionDate
                            : displayedIntervalUnit === "month"
                              ? formData.monthlyExecutionDate
                              : formData.yearlyExecutionDate,
                          displayedIntervalUnit,
                        ).max}
                        onChange={(value) => setFormData(d => (displayedIntervalUnit === "week"
                          ? { ...d, secondaryWeeklyExecutionDate: value }
                          : displayedIntervalUnit === "month"
                            ? { ...d, secondaryMonthlyExecutionDate: value }
                          : { ...d, secondaryYearlyExecutionDate: value }))}
                      />
                    </div>
                  )}
                </div>
              </div>

              {isFundTask && (
                <label className="flex items-center gap-2 text-xs text-slate-600 cursor-pointer">
                  <input type="checkbox" checked={formData.skipPendingPreceding}
                    onChange={(e) => setFormData(d => ({ ...d, skipPendingPreceding: e.target.checked }))}
                    className="w-3.5 h-3.5 accent-blue-600" />
                  {t("regularInvest.skipPendingPreceding")}
                </label>
              )}

              {isLoanTask && (
                hideLoanDerivedInputs ? (
                  // 还款方式、利率、还款周期都由还款表决定，一律不再让用户填；
                  // 这里只把周期信息只读交代清楚，表单里唯一可调的是开始日期。
                  <div className="space-y-1 rounded-lg border border-slate-100 bg-slate-50/60 p-3">
                    <div className="text-xs text-slate-600">
                      {t("regularInvest.loanCycleSummary", {
                        months: displayedIntervalValue,
                        day: formData.executionDay || "-",
                      })}
                    </div>
                    {showGuideHints ? (
                      <div className="text-[11px] text-slate-400">
                        {mode === "edit" ? t("regularInvest.loanFieldsLockedHint") : t("regularInvest.loanIntervalFromSchedule")}
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <div className="space-y-1">
                    <div className="grid grid-cols-3 gap-3 rounded-lg border border-slate-100 bg-slate-50/60 p-3">
                      <div className="space-y-1">
                        <div className="text-xs font-medium text-slate-600">{t("regularInvest.repaymentMethod")}</div>
                        <select
                          value={formData.repaymentMethod}
                          onChange={(e) => setFormData(d => {
                            const method = normalizeLoanRepaymentMethod(e.target.value);
                            return {
                              ...d,
                              repaymentMethod: method,
                              annualRate: allowsZeroAnnualRateRepaymentMethod(method) && parseLoanAnnualRateInput(d.annualRate, true) == null ? "0" : d.annualRate,
                            };
                          })}
                          disabled={loanDerivedFieldsLocked}
                          className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-500"
                        >
                          {LOAN_REPAYMENT_METHOD_OPTIONS.map((method) => (
                            <option key={method} value={method}>{t(LOAN_REPAYMENT_METHOD_LABEL_KEYS.get(method) ?? method)}</option>
                          ))}
                        </select>
                      </div>
                      <div className="space-y-1">
                        <div className="text-xs font-medium text-slate-600">{t("txForm.annualRatePercent")}</div>
                        <input
                          inputMode="decimal"
                          step="0.001"
                          value={formData.annualRate}
                          onChange={(e) => setFormData(d => ({ ...d, annualRate: e.target.value }))}
                          disabled={loanDerivedFieldsLocked}
                          placeholder={allowsZeroAnnualRateRepaymentMethod(formData.repaymentMethod) ? "0" : FIXED_LOAN_REPAYMENT_METHODS.has(formData.repaymentMethod) ? t("batchImport.required") : t("stockFee.optional")}
                          className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-500"
                        />
                      </div>
                      <div className="space-y-1">
                        <div className="text-xs font-medium text-slate-600">{t("regularInvest.repaymentIntervalMonths")}</div>
                        <input
                          inputMode="numeric"
                          min="1"
                          value={formData.repaymentIntervalMonths}
                          onChange={(e) => setFormData(d => ({ ...d, repaymentIntervalMonths: e.target.value }))}
                          disabled={loanIntervalLocked}
                          placeholder="1"
                          className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-500"
                        />
                        {showGuideHints && loanIntervalLocked ? (
                          <div className="text-[11px] text-slate-400">{t("regularInvest.loanIntervalFromSchedule")}</div>
                        ) : null}
                      </div>
                    </div>
                    {showGuideHints && loanDerivedFieldsLocked ? (
                      <div className="text-[11px] text-slate-400">{t("regularInvest.loanFieldsLockedHint")}</div>
                    ) : null}
                  </div>
                )
              )}

              {isFundTask ? (
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <div className="text-xs font-medium text-slate-600">{t("regularInvest.feeRatePercent")}</div>
                    <input
                      inputMode="decimal"
                      step="0.001"
                      value={formData.feeRate}
                      onChange={(e) => setFormData(d => ({ ...d, feeRate: e.target.value }))}
                      placeholder={t("regularInvest.defaultFeeRatePlaceholder")}
                      className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none"
                    />
                  </div>
                  <div className="space-y-1">
                    <div className="text-xs font-medium text-slate-600">{t("regularInvest.fundInvestAmount")}</div>
                    <div className={REQUIRED_FIELD_CLASS}>
                      <CalcInput
                        value={formData.amount}
                        onChange={(value) => setFormData(d => ({ ...d, amount: value }))}
                        placeholder="0.00"
                        label={t("regularInvest.fundInvestAmount")}
                        precision={2}
                      />
                    </div>
                  </div>
                </div>
              ) : isLoanTask ? null : (
                <div className="space-y-1">
                  <div className="text-xs font-medium text-slate-600">{t("regularInvest.planAmount")}</div>
                  <div className={REQUIRED_FIELD_CLASS}>
                      <CalcInput
                        value={formData.amount}
                        onChange={(value) => setFormData(d => ({ ...d, amount: value }))}
                        placeholder="0.00"
                        label={t("regularInvest.planAmount")}
                        precision={2}
                      />
                  </div>
                </div>
              )}

              {isOrdinaryTask && (
                <div className="space-y-1">
                  <div className="text-xs font-medium text-slate-600">{t("regularInvest.noteOptional")}</div>
                  <ClearableNoteField
                    multiline
                    value={formData.note}
                    onValueChange={(value) => setFormData(d => ({ ...d, note: value }))}
                    placeholder={t("regularInvest.placeholder.note")}
                    rows={2}
                    className="w-full resize-none rounded-md border border-slate-200 bg-white px-3 py-2 text-sm outline-none"
                  />
                </div>
              )}

      </EntryModalShell>
  );
}
