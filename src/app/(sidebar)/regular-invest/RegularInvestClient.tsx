"use client";

import { replaceCurrentRouteUrl } from "@/lib/client/route-url-sync";
import { ModalLayer } from "@/components/ModalLayer";
import { FOLDER_TAB_STRIP, FolderTabRuler, folderTabClass, folderTabNeighbors } from "@/app/login/FolderTabs";

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { ChevronRight, Pause, Pencil, Play, RefreshCw, Square, Trash2, X } from "lucide-react";
import { AdvancedDataTable, ROW_ACTION_BUTTON_BOX_CLASS, type AdvancedDataTableColumn, type AdvancedDataTableSortState } from "@/components/AdvancedDataTable";
import { ResizableVerticalSplit } from "@/components/ResizableVerticalSplit";
import { DateStepper } from "@/components/DateStepper";
import {
  MultiSelectFilterDropdown,
  type MultiSelectFilterGroup,
} from "@/components/MultiSelectFilterDropdown";
import { RegularInvestForm } from "@/components/RegularInvestForm";
import { TransactionFormModal } from "@/components/TransactionFormModal";
import { UnifiedEntryLauncher } from "@/components/UnifiedEntryLauncher";
import { DepositEntryHost } from "@/components/DepositEntryHost";
import { BondEntryHost } from "@/components/BondEntryHost";
import { createTransaction, editInvestment } from "@/lib/server/sidebar-actions/transaction-actions";
import type { SmartSelectOption } from "@/components/SmartSelect";
import type { CategorySmartSelectOption } from "@/components/categorySmartSelect";
import { formatDateUtc, todayDateLocalYmd } from "@/lib/date-utils";
import { fundConfirmDate } from "@/lib/fund/fund-dates";
import type { AccountDisplayOption } from "@/lib/account-display";
import { accountFilterGroupKey, accountFilterGroupLabel } from "@/lib/account-kinds";
import { scheduledTaskTypeLabel, type LoanScheduledPlanRole, type ScheduledTaskType } from "@/lib/scheduled-task";
import { showBlockingLoading } from "@/lib/client/blocking-loading";
import { showChoiceDialog, showConfirmDialog } from "@/lib/client/confirm-dialog";
import { dispatchFinanceDataChanged } from "@/lib/client/refresh";
import { clearBackgroundTaskProgress, dispatchBackgroundTaskProgress } from "@/lib/client/background-tasks";
import { useI18n } from "@/lib/i18n";
import { recordMatchesRegularInvestPlan } from "@/lib/transaction-semantics";
import { publishExecutionReceipt } from "@/lib/client/notification-receipts";
import { summarizeAutoExecute, type AutoExecuteSummary } from "@/lib/notifications";

type CategoryOption = {
  id: string;
  label: string;
  parentId: string | null;
  type: string;
  sortOrder?: number;
  isSystem?: boolean;
};

const WEEKDAY_LABELS: Record<number, string> = {
  1: "regularInvest.client.weekdayShort.1",
  2: "regularInvest.client.weekdayShort.2",
  3: "regularInvest.client.weekdayShort.3",
  4: "regularInvest.client.weekdayShort.4",
  5: "regularInvest.client.weekdayShort.5",
  6: "regularInvest.client.weekdayShort.6",
  7: "regularInvest.client.weekdayShort.7",
};

const STATUS_MAP: Record<string, { labelKey: string; cls: string }> = {
  active: { labelKey: "regularInvest.client.status.active", cls: "text-green-600" },
  paused: { labelKey: "regularInvest.client.status.paused", cls: "text-yellow-600" },
  stopped: { labelKey: "regularInvest.client.status.stopped", cls: "text-red-600" },
  completed: { labelKey: "regularInvest.client.status.completed", cls: "text-blue-600" },
};

/**
 * 计划任务来源 FT 页签：用户计划任务 / 系统计划任务两组互斥，不再提供「全部」。
 * 系统计划由存单/债单/贷款模块自动生成维护（存款/债券三动作可调周期与金额，账单制贷款只读），
 * 混在用户计划里会让人分不清「这条是我建的还是系统建的」。
 */
type PlanSourceTab = "user" | "system" | "installment";
const PLAN_SOURCE_TABS: Array<{ id: PlanSourceTab; labelKey: string }> = [
  { id: "user", labelKey: "regularInvest.client.sourceFilter.user" },
  { id: "system", labelKey: "regularInvest.client.sourceFilter.system" },
  // 信用卡分期不是 RegularInvestPlan：它有自己的计划表（CreditCardInstallmentPlan），
  // 期供行到期才落库。单独一页只读展示，避免伪装成计划行后点进错误的详情/操作。
  { id: "installment", labelKey: "regularInvest.client.sourceFilter.installment" },
];
const PLAN_SOURCE_TAB_ORDER = PLAN_SOURCE_TABS.map((tab) => tab.id);

/**
 * 是否系统计划任务。判定唯一来源是 scheduled-task.ts 的 isSystemManagedScheduledTask
 * （服务端已把结果下发成 isSystemTask），这里只做兜底，避免旧接口回包没带该字段时两组都空。
 */
function isSystemScheduledPlan(plan: RegularInvestPlanView): boolean {
  const taskType = getPlanTaskType(plan);
  // 以服务端下发的 isSystemTask 为准：贷款里只有「账单制（bill）」才是系统计划，
  // 用户在计划任务页自建的「自动扣款（auto_debit）」属于用户计划。
  if (typeof plan.isSystemTask === "boolean") return plan.isSystemTask;
  // 旧回包兜底：贷款按角色判定，存款/债券三动作整类归系统。
  if (taskType === "loan_repayment") return plan.taskLoanPlanRole === "bill";
  return taskType === "deposit_maturity"
    || taskType === "deposit_interest_accrual"
    || taskType === "deposit_interest_payout"
    || taskType === "bond_maturity"
    || taskType === "bond_interest_accrual"
    || taskType === "bond_interest_payout";
}

/** 存款/债券三动作系统计划：仍允许手动改金额/执行日，其余只读系统计划（如房贷账单）不行。 */
function isLotSystemPlanTaskType(taskType: ScheduledTaskType): boolean {
  return taskType === "deposit_maturity"
    || taskType === "deposit_interest_accrual"
    || taskType === "deposit_interest_payout"
    || taskType === "bond_maturity"
    || taskType === "bond_interest_accrual"
    || taskType === "bond_interest_payout";
}

type AccountFilterOption = {
  id: string;
  label: string;
  kind: string;
  investProductType: string | null;
};

const SCHEDULED_TASK_TYPES: ScheduledTaskType[] = [
  "fund_regular_invest",
  "loan_repayment",
  "transfer",
  "insurance_premium",
  "income",
  "expense",
];

function getStatusLabel(status: string, t: (key: string, params?: Record<string, string | number>) => string) {
  return STATUS_MAP[status] ? t(STATUS_MAP[status].labelKey) : status;
}

type GroupByMode = "fundGroup" | "fundAccount" | "cashGroup" | "cashAccount" | "none";
type RegularInvestColumnKey =
  | "taskContent"
  | "taskType"
  | "startDate"
  | "nextRunDate"
  | "targetAccount"
  | "cashAccount"
  | "amount"
  | "interval"
  | "status"
  | "executedCount";

/** 贷款计划「还款表」的一行：与负债视图 buildLiabilityRepaymentScheduleRows 的输出同形。 */
type LoanRepaymentScheduleRowView = {
  rowType: "payment" | "rate_adjustment";
  status?: "paid" | "planned";
  eventType?: "repayment" | "prepayment" | "rate_adjustment";
  period: number;
  date: string;
  payment: number;
  principal: number;
  interest: number;
  remainingPrincipal: number;
  annualRate: number | null;
};

/**
 * 贷款计划的「还款表」预览：服务端按「贷款余额 + 利率调整 + 提前还款」逐期推演，
 * 与负债视图共用同一套算法，不落库。计划任务页用它把自动扣款/账单制的每期金额
 * 和进度直接展示出来，避免"任务到底执行了什么"变成黑箱。
 */
type LoanRepaymentScheduleView = {
  /** bill = 账单制（只生成应还账单）；auto_debit = 自动扣款（资金账户 → 贷款账户）。 */
  planRole: string | null;
  rows: LoanRepaymentScheduleRowView[];
  executedRuns: number;
  totalRuns: number | null;
  remainingRuns: number | null;
  remainingPrincipal: number;
  nextRunDate: string | null;
  finalDate: string | null;
  /** 推演上限（期数），达到上限说明后面还有期次未展开。 */
  maxRuns: number;
};

type RegularInvestPlanView = {
  id: string;
  taskType?: ScheduledTaskType;
  taskTypeLabel?: string | null;
  taskTitle?: string | null;
  planName?: string | null;
  taskFromAccountId?: string | null;
  taskToAccountId?: string | null;
  taskCategoryId?: string | null;
  taskCategoryName?: string | null;
  taskInsuranceProductId?: string | null;
  taskMetalTypeId?: string | null;
  taskMetalTypeName?: string | null;
  taskMetalUnitId?: string | null;
  taskMetalUnitName?: string | null;
  taskNote?: string | null;
  taskAnnualRate?: number | null;
  taskRepaymentMethod?: string | null;
  taskRepaymentIntervalMonths?: number | null;
  taskLoanPlanRole?: LoanScheduledPlanRole | null;
  /** Loan plans only: whether a live (non-settled) loan is still linked. Null for non-loan plans. */
  taskLoanLinked?: boolean | null;
  /** 贷款计划：逐期还款表预览（服务端推演）；非贷款计划为 null。 */
  repaymentSchedule?: LoanRepaymentScheduleView | null;
  /**
   * 系统计划（存款到期/取息、债券到期/付息）的关联真源快照。linked=true 表示
   * 真源仍在（存单/债单），删除会一并删除它；linked=false 表示真源已失效，
   * 删除只是清理残留的计划行。
   */
  taskSystemSource?: { kind: "deposit" | "bond"; name: string; linked: boolean } | null;
  /** System-level plans (e.g. loan repayment) are shown but read-only. */
  isSystemTask?: boolean;
  targetName?: string | null;
  insuranceProductName?: string | null;
  accountId: string;
  accountName?: string | null;
  accountLabel?: string | null;
  accountFullLabel?: string | null;
  accountHoverTitle?: string | null;
  accountGroupName?: string | null;
  cashAccountId?: string | null;
  cashAccountName?: string | null;
  cashAccountLabel?: string | null;
  cashAccountFullLabel?: string | null;
  cashAccountHoverTitle?: string | null;
  cashAccountGroupName?: string | null;
  fundCode: string;
  fundName?: string | null;
  amount: number;
  intervalUnit: string;
  intervalValue: number;
  executionDay?: number | null;
  secondaryExecutionDay?: number | null;
  startDate?: string | null;
  endDate?: string | null;
  nextRunDate?: string | null;
  lastRunDate?: string | null;
  totalRuns?: number | null;
  executedRuns?: number | null;
  feeRate?: number | null;
  confirmDays?: number | null;
  arrivalDays?: number | null;
  skipPendingPreceding?: boolean;
  status: string;
  /**
   * Withheld by the balance guard (settings → scheduled tasks): due, but the funding
   * account is short, so automatic execution **booked nothing** and the plan stayed put
   * — that state is "this scheduled task failed". Derived by the server page (switch +
   * due date + balance), never stored. The escape hatch is manual execution (this page's
   * "run now" button), which never checks the balance.
   */
  balanceBlocked?: boolean;
  executedCount?: number;
  executedAmount?: number;
  confirmedCount?: number;
  confirmedAmount?: number;
  planGroupId?: string | null;
  planAction?: string | null;
};

type RegularInvestDisplayRow =
  /**
   * 分组标题行。`collapseKey` 是**稳定**的收起标识（组名 + 悬浮标题，不含下标），
   * 表里的 `key`（`group:${index}:…`）会随排序/筛选变，用它记收起状态会串组。
   */
  | { kind: "group"; key: string; collapseKey: string; label: string; title: string; count: number; collapsed: boolean }
  // grouped：该计划行挂在某个分组标题下面，首列要左缩进一级，跟分组行区分开层级。
  | { kind: "plan"; plan: RegularInvestPlanView; grouped?: boolean };

/**
 * 「信用卡分期」页签的一行 = 一个 active 的 CreditCardInstallmentPlan。
 *
 * 它与 RegularInvestPlan 是两套模型（冲抵行 + 到期才落库的期供行），所以不复用
 * RegularInvestPlanView：硬套会让行点击落到错误的详情面板和"立即执行/暂停"动作上。
 * 服务端已算好 paidRuns / 下一期 / 剩余应还（与 materialize 同口径），客户端只渲染。
 */
export type CreditInstallmentPlanView = {
  id: string;
  accountId: string;
  accountLabel: string;
  accountHoverTitle: string | null;
  sourceType: "statement" | "transaction";
  sourceStatementMonth: string | null;
  sourceDate: string | null;
  principal: number;
  totalRuns: number;
  /** 已落库的期供本金行数（= 已出账期次）。 */
  paidRuns: number;
  nextRunDate: string | null;
  nextPayment: number | null;
  remainingPrincipal: number;
  remainingPayment: number;
  rateType: "period_fee" | "annual_interest";
  rate: number;
  /** 年化（百分数）：period_fee 按实际现金流折算 IRR×12，annual_interest 等于 rate。 */
  annualizedRate: number | null;
  billingDay: number | null;
  createdAt: string;
  /** 期供行已全部落库（计划状态可能仍是 active，materialize 不改状态）。 */
  completed: boolean;
};

type CreditInstallmentColumnKey =
  | "account"
  | "kind"
  | "source"
  | "principal"
  | "progress"
  | "nextRunDate"
  | "nextPayment"
  | "remainingPayment"
  | "rate"
  | "annualized";

const INSTALLMENT_COLUMNS: ReadonlyArray<{ key: CreditInstallmentColumnKey; labelKey: string; width: number; minWidth: number; align?: "right" }> = [
  { key: "account", labelKey: "reports.account", width: 200, minWidth: 140 },
  { key: "kind", labelKey: "batchImport.field.type", width: 110, minWidth: 88 },
  { key: "source", labelKey: "regularInvest.client.installment.column.source", width: 130, minWidth: 96 },
  { key: "principal", labelKey: "regularInvest.client.installment.column.principal", width: 110, minWidth: 90, align: "right" },
  { key: "progress", labelKey: "regularInvest.client.installment.column.progress", width: 96, minWidth: 80, align: "right" },
  { key: "nextRunDate", labelKey: "regularInvest.client.installment.column.nextRun", width: 112, minWidth: 96 },
  { key: "nextPayment", labelKey: "regularInvest.client.installment.column.nextPayment", width: 110, minWidth: 90, align: "right" },
  { key: "remainingPayment", labelKey: "regularInvest.client.installment.column.remaining", width: 116, minWidth: 96, align: "right" },
  { key: "rate", labelKey: "regularInvest.client.installment.column.rate", width: 108, minWidth: 88 },
  { key: "annualized", labelKey: "regularInvest.client.installment.column.annualized", width: 104, minWidth: 88, align: "right" },
];

const INSTALLMENT_TABLE_MIN_WIDTH = INSTALLMENT_COLUMNS.reduce((total, column) => total + column.width, 0);

/** 费率显示：18 位小数入库（Decimal(10,6)），去掉无意义的尾零。 */
function formatInstallmentRate(
  plan: CreditInstallmentPlanView,
  t: (key: string, params?: Record<string, string | number>) => string,
) {
  const rate = Number(plan.rate.toFixed(6)).toString();
  return plan.rateType === "annual_interest"
    ? t("regularInvest.client.installment.rateAnnual", { rate })
    : t("regularInvest.client.installment.ratePeriod", { rate });
}

/** 年化显示（百分数，两位小数）；服务端算不出来时给占位符，不猜。 */
function formatInstallmentAnnualized(plan: CreditInstallmentPlanView) {
  return plan.annualizedRate == null ? "-" : `${Number(plan.annualizedRate.toFixed(2))}%`;
}

type ExecutionProgressState = {
  title: string;
  status: "running" | "done" | "error";
  current: number;
  total: number;
  currentLabel: string;
  ok: number;
  fail: number;
  messages: string[];
};

type InsuranceProductOption = {
  id: string;
  label: string;
  accountId: string;
  accountLabel?: string | null;
  subLabel?: string | null;
  ownerGroupId?: string | null;
  ownerGroupName?: string | null;
  premiumAmount?: number | null;
  premiumFrequencyMonths?: number | null;
};

const REGULAR_INVEST_COLUMNS: ReadonlyArray<{ key: RegularInvestColumnKey; labelKey: string }> = [
  { key: "taskContent", labelKey: "regularInvest.client.column.taskContent" },
  { key: "taskType", labelKey: "batchImport.field.type" },
  { key: "startDate", labelKey: "viewImport.exportStartDate" },
  { key: "nextRunDate", labelKey: "regularInvest.client.column.nextRun" },
  { key: "targetAccount", labelKey: "reports.account" },
  { key: "cashAccount", labelKey: "batchImport.template.fund.label.cashAccount" },
  { key: "amount", labelKey: "stats.amount" },
  { key: "interval", labelKey: "creditBill.period" },
  { key: "status", labelKey: "depositShell.colStatus" },
  { key: "executedCount", labelKey: "regularInvest.client.column.executedCount" },
];

const REGULAR_INVEST_COLUMN_WIDTHS: Record<RegularInvestColumnKey, number> = {
  taskContent: 260,
  taskType: 120,
  startDate: 110,
  nextRunDate: 110,
  targetAccount: 180,
  cashAccount: 180,
  amount: 104,
  interval: 126,
  status: 168,
  executedCount: 140,
};

const REGULAR_INVEST_ACTION_COLUMN_WIDTH = 152;
const REGULAR_INVEST_ACTION_COLUMN_MIN_WIDTH = 132;
const SCHEDULED_TASK_PROGRESS_ID = "scheduled-task-execute";
const REGULAR_INVEST_COLUMN_MIN_WIDTHS: Record<RegularInvestColumnKey, number> = {
  taskContent: 160,
  taskType: 88,
  startDate: 92,
  nextRunDate: 92,
  targetAccount: 132,
  cashAccount: 132,
  amount: 86,
  interval: 92,
  status: 132,
  executedCount: 120,
};
const REGULAR_INVEST_MAIN_TABLE_MIN_WIDTH = REGULAR_INVEST_COLUMNS.reduce(
  (total, column) => total + REGULAR_INVEST_COLUMN_WIDTHS[column.key],
  REGULAR_INVEST_ACTION_COLUMN_WIDTH,
);

function formatInterval(p: RegularInvestPlanView, t: (key: string, params?: Record<string, string | number>) => string): string {
  if (p.totalRuns === 1) return t("regularInvest.interval.once");
  const intervalUnit = p.intervalUnit === "biweek" ? "week" : p.intervalUnit;
  const intervalValue = p.intervalUnit === "biweek" ? Math.max(1, p.intervalValue || 1) * 2 : p.intervalValue;
  if (intervalUnit === "week") {
    if (intervalValue === 1 && p.executionDay && p.secondaryExecutionDay != null) {
      const primary = t(WEEKDAY_LABELS[p.executionDay] ?? "");
      const secondary = t(WEEKDAY_LABELS[p.secondaryExecutionDay] ?? "");
      if (primary && secondary) return `${primary} / ${secondary}`;
    }
    const weekday = p.executionDay ? t(WEEKDAY_LABELS[p.executionDay] ?? "") : "";
    if (weekday) {
      return intervalValue > 1
        ? t("regularInvest.client.weekLabelN", { count: intervalValue, weekday })
        : t("regularInvest.client.weekLabel", { weekday });
    }
    return intervalValue > 1 ? t("regularInvest.client.everyNWeek", { count: intervalValue }) : t("regularInvest.interval.week");
  }
  if (
    intervalValue === 1 &&
    (intervalUnit === "month" || intervalUnit === "year") &&
    p.executionDay &&
    p.secondaryExecutionDay != null
  ) {
    const primary = intervalUnit === "month"
      ? t("regularInvest.daySuffix", { day: p.executionDay })
      : t("regularInvest.client.everyYearDate", {
          month: Math.floor(p.executionDay / 100),
          day: p.executionDay % 100,
        });
    const secondary = intervalUnit === "month"
      ? t("regularInvest.daySuffix", { day: p.secondaryExecutionDay })
      : t("regularInvest.client.everyYearDate", {
          month: Math.floor(p.secondaryExecutionDay / 100),
          day: p.secondaryExecutionDay % 100,
        });
    return `${primary} / ${secondary}`;
  }
  if (intervalUnit === "month" && p.executionDay) {
    return intervalValue > 1
      ? t("regularInvest.client.everyNMonthDay", { count: intervalValue, day: p.executionDay })
      : t("regularInvest.client.everyMonthDay", { day: p.executionDay });
  }
  if (intervalUnit === "year" && p.executionDay) {
    const month = Math.floor(p.executionDay / 100);
    const day = p.executionDay % 100;
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return intervalValue > 1
        ? t("regularInvest.client.everyNYearDate", { count: intervalValue, month, day })
        : t("regularInvest.client.everyYearDate", { month, day });
    }
  }
  const base = t(`regularInvest.interval.${intervalUnit}`);
  if (intervalValue > 1) {
    if (intervalUnit === "day") return t("regularInvest.client.everyNDay", { count: intervalValue });
    if (intervalUnit === "month") return t("regularInvest.client.everyNMonth", { count: intervalValue });
    if (intervalUnit === "year") return t("regularInvest.client.everyNYear", { count: intervalValue });
    return t("regularInvest.client.multi", { base, count: intervalValue });
  }
  return base;
}

function formatDate(value?: string | null): string {
  const date = value ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? formatDateUtc(date) : "-";
}

function toDateInput(value?: string | Date | null): string {
  if (!value) return "";
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : "";
}

function todayInput(): string {
  return todayDateLocalYmd();
}

function formatScheduleRate(rate: number | null): string {
  if (rate == null || !Number.isFinite(rate)) return "-";
  return `${rate.toFixed(3).replace(/\.?0+$/, "")}%`;
}

/**
 * 贷款计划的「还款表」：只读展示服务端推演出来的逐期还款节奏。
 * 与负债视图共用 buildLiabilityRepaymentScheduleRows，所以同一个数字不会在两个页面打架；
 * 这里不发起请求，数据随计划列表由服务端算好下发。
 */
function LoanRepaymentSchedulePanel({ schedule }: { schedule: LoanRepaymentScheduleView | null }) {
  const { t } = useI18n();
  if (!schedule) {
    return <div className="px-4 py-6 text-center text-xs text-slate-400">{t("regularInvest.client.schedule.empty")}</div>;
  }
  const paymentRows = schedule.rows.filter((row) => row.rowType === "payment");
  // 只有真正被上限截断时才提示：自由还款（无总期数）推 24 期、或有总期数但撞到 360 期硬上限。
  const truncated = paymentRows.length > 0
    && paymentRows.length >= schedule.maxRuns
    && (schedule.remainingRuns == null || schedule.maxRuns >= 360);
  const today = todayInput();
  const runsLabel = schedule.totalRuns != null
    ? t("regularInvest.client.schedule.summaryRunsTotal", { done: String(schedule.executedRuns), total: String(schedule.totalRuns) })
    : t("regularInvest.client.schedule.summaryRuns", { done: String(schedule.executedRuns) });
  return (
    <div className="flex min-h-full flex-col">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-slate-100 bg-white px-4 py-2 text-[11px] text-slate-500">
        <span className="font-medium text-slate-700">{runsLabel}</span>
        <span>{t("regularInvest.client.schedule.summaryRemaining", { amount: schedule.remainingPrincipal.toFixed(2) })}</span>
        {schedule.nextRunDate && <span>{t("regularInvest.client.schedule.summaryNext", { date: formatDate(schedule.nextRunDate) })}</span>}
        {schedule.finalDate && <span>{t("regularInvest.client.schedule.summaryFinal", { date: formatDate(schedule.finalDate) })}</span>}
        <span className="text-slate-400">
          {schedule.planRole === "auto_debit"
            ? t("regularInvest.client.schedule.role.autoDebit")
            : schedule.planRole === "bill"
              ? t("regularInvest.client.schedule.role.bill")
              : null}
        </span>
      </div>
      {schedule.rows.length === 0 ? (
        <div className="px-4 py-6 text-center text-xs text-slate-400">{t("regularInvest.client.schedule.empty")}</div>
      ) : (
        <table className="min-w-full text-xs">
          <thead className="sticky top-0 bg-slate-100">
            <tr>
              <th className="px-3 py-1.5 text-left font-medium text-slate-600">{t("liabilityShell.colPeriod")}</th>
              <th className="px-3 py-1.5 text-left font-medium text-slate-600">{t("detail.column.date")}</th>
              <th className="px-3 py-1.5 text-right font-medium text-slate-600">{t("liabilityShell.colPayment")}</th>
              <th className="px-3 py-1.5 text-right font-medium text-slate-600">{t("liabilityShell.colPrincipal")}</th>
              <th className="px-3 py-1.5 text-right font-medium text-slate-600">{t("liabilityShell.colInterest")}</th>
              <th className="px-3 py-1.5 text-right font-medium text-slate-600">{t("liabilityShell.colRemainingPrincipal")}</th>
              <th className="px-3 py-1.5 text-right font-medium text-slate-600">{t("liabilityShell.colAnnualRate")}</th>
              <th className="px-3 py-1.5 text-center font-medium text-slate-600">{t("depositShell.colStatus")}</th>
            </tr>
          </thead>
          <tbody>
            {schedule.rows.map((row, index) => (row.rowType === "rate_adjustment" ? (
              <tr key={`rate-${index}-${row.date}`} className="border-b border-amber-100 bg-amber-50/60">
                <td colSpan={8} className="px-3 py-1.5 text-[11px] text-amber-700">
                  {t("liabilityShell.rateAdjustment")} · {formatDate(row.date)} · {formatScheduleRate(row.annualRate)}
                </td>
              </tr>
            ) : (
              <tr key={`payment-${row.period}-${row.date}`} className="border-b border-slate-100 bg-white">
                <td className="px-3 py-1.5 tabular-nums text-slate-500">{row.period > 0 ? row.period : "-"}</td>
                <td className="px-3 py-1.5 tabular-nums text-slate-700">{formatDate(row.date)}</td>
                <td className="px-3 py-1.5 text-right tabular-nums text-slate-700">{row.payment.toFixed(2)}</td>
                <td className="px-3 py-1.5 text-right tabular-nums text-slate-600">{row.principal.toFixed(2)}</td>
                <td className="px-3 py-1.5 text-right tabular-nums text-slate-600">{row.interest.toFixed(2)}</td>
                <td className="px-3 py-1.5 text-right tabular-nums text-slate-600">{row.remainingPrincipal.toFixed(2)}</td>
                <td className="px-3 py-1.5 text-right tabular-nums text-slate-500">{formatScheduleRate(row.annualRate)}</td>
                <td className="px-3 py-1.5 text-center">
                  {row.date <= today
                    ? <span className="text-amber-600">{t("regularInvest.client.schedule.status.due")}</span>
                    : <span className="text-slate-400">{t("regularInvest.client.schedule.status.planned")}</span>}
                </td>
              </tr>
            )))}
          </tbody>
        </table>
      )}
      {truncated && (
        <div className="px-4 py-2 text-[11px] text-amber-600">{t("regularInvest.client.schedule.truncated", { count: String(paymentRows.length) })}</div>
      )}
      <div className="px-4 py-2 text-[11px] text-slate-400">{t("regularInvest.client.schedule.hint")}</div>
    </div>
  );
}

function planAccountLabel(p: RegularInvestPlanView): string {
  return p.accountLabel || p.accountName || p.accountId || "-";
}

function isOrdinaryPlan(plan: RegularInvestPlanView): boolean {
  const taskType = getPlanTaskType(plan);
  return taskType === "income" || taskType === "expense";
}

function planCashAccountLabel(p: RegularInvestPlanView): string {
  if (isOrdinaryPlan(p)) return "-";
  return p.cashAccountLabel || p.cashAccountName || "-";
}

function getPlanTaskType(plan: RegularInvestPlanView): ScheduledTaskType {
  return plan.taskType ?? "fund_regular_invest";
}

/**
 * 存款/债券三动作计划在「计划任务」里按普通模板表达（2026-09-30 用户裁定）：
 * - 利息生成（deposit_interest_accrual / bond_interest_accrual）→ 收入
 * - 利息取出（deposit_interest_payout / bond_interest_payout）→ 转账
 * - 本金取出（deposit_maturity / bond_maturity）→ 转账（存款账户→资金账户）
 * 底层 memo.type 仍保留特殊枚举用于执行器路由与存单关联，这里只做展示层映射。
 */
function getPlanDisplayTaskType(plan: RegularInvestPlanView): ScheduledTaskType {
  const taskType = getPlanTaskType(plan);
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

function planTaskLabelKey(plan: RegularInvestPlanView): string | null {
  const taskType = getPlanDisplayTaskType(plan);
  if (taskType === "fund_regular_invest") return "detailView.fundRegularInvest";
  if (taskType === "transfer") return "transaction.type.transfer";
  if (taskType === "insurance_premium") return "regularInvest.taskType.insurancePremium";
  if (taskType === "loan_repayment") return "regularInvest.taskType.loanRepayment";
  if (taskType === "income") return "transaction.type.income";
  if (taskType === "expense") return "transaction.type.expense";
  return null;
}

function getPlanTaskLabel(plan: RegularInvestPlanView, t?: (key: string, params?: Record<string, string | number>) => string): string {
  const labelKey = planTaskLabelKey(plan);
  if (labelKey && t) return t(labelKey);
  return plan.taskTypeLabel || scheduledTaskTypeLabel(getPlanTaskType(plan));
}

function getTaskTypeLabel(taskType: ScheduledTaskType, t: (key: string, params?: Record<string, string | number>) => string): string {
  const labelKey = planTaskLabelKey({ taskType } as RegularInvestPlanView);
  if (labelKey) return t(labelKey);
  return scheduledTaskTypeLabel(taskType);
}

function getPlanTargetLabel(plan: RegularInvestPlanView): string {
  if (getPlanTaskType(plan) === "transfer") return `${planCashAccountLabel(plan)} → ${planAccountLabel(plan)}`;
  if (getPlanTaskType(plan) === "loan_repayment") {
    if (plan.taskLoanPlanRole === "bill") return plan.taskTitle || plan.fundName || planAccountLabel(plan);
    return `${planCashAccountLabel(plan)} → ${planAccountLabel(plan)}`;
  }
  if (getPlanTaskType(plan) === "insurance_premium") return plan.insuranceProductName || plan.targetName || plan.taskTitle || plan.fundName || planAccountLabel(plan);
  if (isOrdinaryPlan(plan)) return plan.taskTitle || plan.targetName || plan.taskCategoryName || plan.fundName || planAccountLabel(plan);
  if (plan.taskTitle) return plan.taskTitle;
  return [plan.fundCode, plan.fundName && plan.fundName !== plan.fundCode ? plan.fundName : ""].filter(Boolean).join(" ");
}

function getPlanDisplayName(plan: RegularInvestPlanView): string {
  return plan.planName?.trim() || getPlanTargetLabel(plan);
}

function recordMatchesPlan(plan: RegularInvestPlanView, record: { source?: string | null }) {
  return recordMatchesRegularInvestPlan(getPlanTaskType(plan), record);
}

function planActionLabel(plan: RegularInvestPlanView): string {
  if (plan.planAction === "principal_withdrawal") return "本金取出";
  if (plan.planAction === "interest_accrual") return "利息生成";
  if (plan.planAction === "interest_withdrawal") return "利息取出";
  return plan.taskTypeLabel || plan.taskType || "计划任务";
}

function groupLabel(p: RegularInvestPlanView, mode: GroupByMode, t: (key: string, params?: Record<string, string | number>) => string): string {
  if (p.planGroupId) return getPlanDisplayName(p);

  if (mode === "fundGroup") return p.accountGroupName || t("regularInvest.client.group.noTargetOwner");
  if (mode === "fundAccount") return planAccountLabel(p);
  if (mode === "cashGroup") return p.cashAccountGroupName || t("regularInvest.client.group.noCashOwner");
  if (mode === "cashAccount") return planCashAccountLabel(p);
  return "";
}

function groupTitle(p: RegularInvestPlanView, mode: GroupByMode, t: (key: string, params?: Record<string, string | number>) => string): string {
  if (p.planGroupId) return `${getPlanDisplayName(p)} · ${planActionLabel(p)}`;
  if (mode === "fundAccount") return p.accountHoverTitle || p.accountFullLabel || planAccountLabel(p);
  if (mode === "cashAccount") return p.cashAccountHoverTitle || p.cashAccountFullLabel || planCashAccountLabel(p);
  return groupLabel(p, mode, t);
}

function groupKey(p: RegularInvestPlanView, mode: GroupByMode, t: (key: string, params?: Record<string, string | number>) => string): string {
  if (p.planGroupId) return `planGroup:${p.planGroupId}`;
  if (mode === "fundAccount") return `fundAccount:${p.accountId || p.accountFullLabel || planAccountLabel(p)}`;
  if (mode === "cashAccount") return `cashAccount:${p.cashAccountId || p.cashAccountFullLabel || planCashAccountLabel(p)}`;
  return `${mode}:${groupLabel(p, mode, t)}`;
}

function groupPlans(plans: RegularInvestPlanView[], mode: GroupByMode, t: (key: string, params?: Record<string, string | number>) => string) {
  if (mode === "none") return [{ label: "", title: "", items: plans }];

  const grouped = new Map<string, { label: string; title: string; items: RegularInvestPlanView[] }>();
  for (const plan of plans) {
    const key = groupKey(plan, mode, t);
    const label = groupLabel(plan, mode, t);
    const title = groupTitle(plan, mode, t);
    if (!grouped.has(key)) grouped.set(key, { label, title, items: [] });
    grouped.get(key)!.items.push(plan);
  }

  return [...grouped.values()]
    .sort((a, b) => (a.label + a.title).localeCompare(b.label + b.title, "zh-Hans-CN"));
}

function dateSortValue(value?: string | null): number | null {
  const time = value ? new Date(value).getTime() : NaN;
  return Number.isFinite(time) ? time : null;
}

function compareText(a: string, b: string): number {
  return a.localeCompare(b, "zh-Hans-CN");
}

function getRegularInvestSortValue(plan: RegularInvestPlanView, key: string, t: (key: string, params?: Record<string, string | number>) => string): string | number | null {
  if (key === "taskContent") return getPlanDisplayName(plan);
  if (key === "taskType") return getPlanTaskLabel(plan, t);
  if (key === "startDate") return dateSortValue(plan.startDate);
  if (key === "nextRunDate") return dateSortValue(plan.nextRunDate);
  if (key === "targetAccount") return planAccountLabel(plan);
  if (key === "cashAccount") return planCashAccountLabel(plan);
  if (key === "amount") return Number(plan.amount || 0);
  if (key === "interval") return formatInterval(plan, t);
  if (key === "status") return getStatusLabel(plan.status, t);
  if (key === "executedCount") return Number(plan.executedCount || 0);
  return null;
}

function compareRegularInvestSortValue(
  a: { value: string | number | null | undefined; index: number },
  b: { value: string | number | null | undefined; index: number },
  direction: AdvancedDataTableSortState["direction"],
) {
  const aEmpty = a.value == null || a.value === "";
  const bEmpty = b.value == null || b.value === "";
  if (aEmpty || bEmpty) {
    if (aEmpty && bEmpty) return a.index - b.index;
    return aEmpty ? 1 : -1;
  }
  const compared = typeof a.value === "number" && typeof b.value === "number"
    ? a.value - b.value
    : String(a.value).localeCompare(String(b.value), "zh-Hans-CN", { numeric: true });
  return compared === 0
    ? a.index - b.index
    : direction === "asc" ? compared : -compared;
}

function sortRegularInvestDisplayRows(
  rows: RegularInvestDisplayRow[],
  sortState: AdvancedDataTableSortState | null,
  columns: AdvancedDataTableColumn<RegularInvestDisplayRow>[],
): RegularInvestDisplayRow[] {
  if (!sortState) return rows;
  const column = columns.find((item) => item.key === sortState.key);
  const readValue = column?.sortValue ?? column?.filterText;
  if (!readValue) return rows;

  const sortedRows: RegularInvestDisplayRow[] = [];
  let currentGroup: Extract<RegularInvestDisplayRow, { kind: "group" }> | null = null;
  let currentPlanRows: Array<{
    row: Extract<RegularInvestDisplayRow, { kind: "plan" }>;
    index: number;
    value: string | number | null | undefined;
  }> = [];

  const flushGroup = () => {
    if (currentGroup) sortedRows.push(currentGroup);
    sortedRows.push(...currentPlanRows
      .sort((a, b) => compareRegularInvestSortValue(a, b, sortState.direction))
      .map((item) => item.row));
    currentGroup = null;
    currentPlanRows = [];
  };

  rows.forEach((row, index) => {
    if (row.kind === "group") {
      flushGroup();
      currentGroup = row;
      return;
    }
    currentPlanRows.push({ row, index, value: readValue(row) });
  });
  flushGroup();

  return sortedRows;
}

function regularInvestRowMatchesFilters(
  row: RegularInvestDisplayRow,
  filters: Partial<Record<string, string[]>>,
  columns: AdvancedDataTableColumn<RegularInvestDisplayRow>[],
) {
  if (row.kind !== "plan") return false;
  for (const [key, values] of Object.entries(filters)) {
    if ((values?.length ?? 0) === 0) continue;
    const column = columns.find((item) => item.key === key);
    const rawValue = column?.filterText?.(row);
    const value = rawValue?.trim() || "-";
    if (!values?.includes(value)) return false;
  }
  return true;
}

function filterRegularInvestDisplayRows(
  rows: RegularInvestDisplayRow[],
  filters: Partial<Record<string, string[]>>,
  columns: AdvancedDataTableColumn<RegularInvestDisplayRow>[],
): RegularInvestDisplayRow[] {
  const filteredRows: RegularInvestDisplayRow[] = [];
  let currentGroup: Extract<RegularInvestDisplayRow, { kind: "group" }> | null = null;
  let currentPlanRows: Array<Extract<RegularInvestDisplayRow, { kind: "plan" }>> = [];

  const flushGroup = () => {
    // 收起的分组：组头照常输出（点一下就能展开），组内行不输出。count 仍按当前筛选
    // 结果算 —— 收起前后组头上那个数字不变；不这样做的话，「筛选 + 收起」会让整组
    // 从表里消失（组头没了，也没法再点开），或者数字忽然跳回未筛选的总数。
    const collapsed = currentGroup?.collapsed ?? false;
    if (currentPlanRows.length === 0 && !collapsed) {
      currentGroup = null;
      return;
    }
    if (currentGroup) filteredRows.push({ ...currentGroup, count: currentPlanRows.length });
    if (!collapsed) filteredRows.push(...currentPlanRows);
    currentGroup = null;
    currentPlanRows = [];
  };

  for (const row of rows) {
    if (row.kind === "group") {
      flushGroup();
      currentGroup = row;
      continue;
    }
    if (regularInvestRowMatchesFilters(row, filters, columns)) currentPlanRows.push(row);
  }
  flushGroup();

  return filteredRows;
}

function sortPlansByDefault(plans: readonly RegularInvestPlanView[], t: (key: string, params?: Record<string, string | number>) => string): RegularInvestPlanView[] {
  return [...plans].sort((left, right) => {
    const nextRunCompare = compareRegularInvestSortValue(
      { value: getRegularInvestSortValue(left, "nextRunDate", t), index: 0 },
      { value: getRegularInvestSortValue(right, "nextRunDate", t), index: 0 },
      "asc",
    );
    if (nextRunCompare !== 0) return nextRunCompare;
    return compareText(getPlanDisplayName(left), getPlanDisplayName(right));
  });
}

function AccountCell({ label, title }: { label: string; title?: string | null }) {
  return (
    <div className="min-w-0">
      <div className="truncate text-slate-700" title={title ?? label}>{label}</div>
    </div>
  );
}

async function readJsonSafe(res: Response): Promise<any> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

export function RegularInvestClient({
  initialPlans,
  installmentPlans,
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
  expenseCategories,
  incomeCategories,
  advanceCategories,
  nestedFieldData,
  allAccountSSOptions,
  filterAccounts,
  transactionCreateAction,
  transactionEditAction,
  baseCurrency,
}: {
  initialPlans: RegularInvestPlanView[];
  /** 正在执行的信用卡分期（服务端已算好进度与下一期），独立页签只读展示。 */
  installmentPlans: CreditInstallmentPlanView[];
  investmentAccounts: AccountDisplayOption[];
  /** 贵金属投资账户，供「贵金属积存」页签使用 */
  metalAccounts: AccountDisplayOption[];
  cashAccounts: AccountDisplayOption[];
  loanAccounts: AccountDisplayOption[];
  transferTargetAccounts: AccountDisplayOption[];
  ordinaryAccounts: AccountDisplayOption[];
  insuranceProductOptions: InsuranceProductOption[];
  investmentAccountSSOptions: SmartSelectOption[];
  cashAccountSSOptions: SmartSelectOption[];
  transferTargetAccountSSOptions: SmartSelectOption[];
  ordinaryAccountSSOptions: SmartSelectOption[];
  incomeCategoryOptions: CategorySmartSelectOption[];
  expenseCategoryOptions: CategorySmartSelectOption[];
  expenseCategories: CategoryOption[];
  incomeCategories: CategoryOption[];
  advanceCategories: CategoryOption[];
  allAccountSSOptions: SmartSelectOption[];
  /** Accounts with their kind, used to group the "all accounts" filter like the report page. */
  filterAccounts: AccountFilterOption[];
  nestedFieldData?: Record<string, Array<{ id: string; name: string; type?: string }>>;
  transactionCreateAction: (formData: FormData) => Promise<{ ok: true } | { ok: false; error: string }>;
  transactionEditAction: (formData: FormData) => Promise<{ ok: true } | { ok: false; error: string }>;
  baseCurrency?: string;
}) {
  const { t } = useI18n();
  const [plans, setPlans] = useState(initialPlans);
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [editPlan, setEditPlan] = useState<RegularInvestPlanView | null>(null);
  const [selectedPlan, setSelectedPlan] = useState<RegularInvestPlanView | null>(null);
  const [planRecords, setPlanRecords] = useState<any[]>([]);
  const [selectedRecordIds, setSelectedRecordIds] = useState<Set<string>>(new Set());
  const [recordsLoading, setRecordsLoading] = useState(false);
  // 详情区页签：执行记录 / 还款表（还款表仅贷款计划有）。
  const [detailTab, setDetailTab] = useState<"records" | "schedule">("records");
  const [deleteConfirm, setDeleteConfirm] = useState<{ planId: string; planName: string } | null>(null);
  const [editingRecord, setEditingRecord] = useState<any>(null);
  const [showEnded, setShowEnded] = useState(false);
  // 工具栏「待执行 N」徽标的快捷筛选：点一下只看待执行计划，再点恢复。
  const [onlyOverdue, setOnlyOverdue] = useState(false);
  const [selectedTypes, setSelectedTypes] = useState<string[]>([]);
  // 计划任务来源 FT 页签：user=用户计划任务（默认）/ system=系统计划任务。
  const [sourceTab, setSourceTab] = useState<PlanSourceTab>("user");
  const [selectedAccountIds, setSelectedAccountIds] = useState<string[]>([]);
  // 分组行点一下收起 / 再点展开：按 collapseKey（组名 + 悬浮标题）记，不跟行下标走。
  const [collapsedGroupKeys, setCollapsedGroupKeys] = useState<string[]>([]);
  const [executionProgress, setExecutionProgress] = useState<ExecutionProgressState | null>(null);
  const [runningExecution, setRunningExecution] = useState<{ mode: "single" | "all"; planId?: string } | null>(null);
  const executionBusy = executionProgress?.status === "running";
  const groupBy: GroupByMode = "fundGroup";

  useEffect(() => {
    if (!executionProgress) {
      clearBackgroundTaskProgress(SCHEDULED_TASK_PROGRESS_ID);
      return;
    }
    dispatchBackgroundTaskProgress({
      id: SCHEDULED_TASK_PROGRESS_ID,
      title: executionProgress.title,
      status: executionProgress.status,
      current: executionProgress.current,
      total: executionProgress.total,
      currentLabel: executionProgress.currentLabel,
      ok: executionProgress.ok,
      fail: executionProgress.fail,
      messages: executionProgress.messages,
    });
  }, [executionProgress]);

  useEffect(() => {
    setPlans(initialPlans);
  }, [initialPlans]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    if (params.get("create") !== "1") return;
    setShowCreateForm(true);
    params.delete("create");
    const query = params.toString();
    replaceCurrentRouteUrl(`${window.location.pathname}${query ? `?${query}` : ""}`);
  }, []);

  useEffect(() => {
    async function handleEditSuccess() {
      await refreshRecords();
    }
    window.addEventListener("mmh:transaction:edit:success", handleEditSuccess);
    return () => window.removeEventListener("mmh:transaction:edit:success", handleEditSuccess);
  });

  function enrichPlanFromApi(plan: any): RegularInvestPlanView {
    const taskType = plan.taskType ?? "fund_regular_invest";
    const accountCandidates =
      taskType === "fund_regular_invest"
        ? investmentAccounts
        : taskType === "metal_regular_invest"
          ? metalAccounts
          : taskType === "loan_repayment"
            ? loanAccounts
            : taskType === "income" || taskType === "expense"
              ? ordinaryAccounts
              : transferTargetAccounts;
    const fundAccount = accountCandidates.find((account) => account.id === plan.accountId);
    const cashAccount = cashAccounts.find((account) => account.id === plan.cashAccountId);
    return {
      ...plan,
      taskType: plan.taskType ?? "fund_regular_invest",
      taskTypeLabel: plan.taskTypeLabel ?? scheduledTaskTypeLabel(taskType),
      planName: plan.planName ?? null,
      amount: Number(plan.amount ?? 0),
      intervalValue: Number(plan.intervalValue ?? 1),
      executedRuns: plan.executedRuns == null ? null : Number(plan.executedRuns),
      totalRuns: plan.totalRuns == null ? null : Number(plan.totalRuns),
      executionDay: plan.executionDay == null ? null : Number(plan.executionDay),
      secondaryExecutionDay: plan.secondaryExecutionDay == null ? null : Number(plan.secondaryExecutionDay),
      feeRate: plan.feeRate == null ? null : Number(plan.feeRate),
      // 计划表不再保存 T+N；表单打开后从确认库读取。
      confirmDays: null,
      arrivalDays: null,
      executedCount: Number(plan.executedCount ?? 0),
      executedAmount: Number(plan.executedAmount ?? 0),
      confirmedCount: Number(plan.confirmedCount ?? 0),
      confirmedAmount: Number(plan.confirmedAmount ?? 0),
      // 还款表由服务端随列表下发；API 回包不带它，编辑/走完接口后沿用上一次的推演结果，
      // 下次进入页面（服务端重新渲染）自然刷新。
      repaymentSchedule: plan.repaymentSchedule ?? plans.find((item) => item.id === plan.id)?.repaymentSchedule ?? null,
      accountLabel: fundAccount?.label ?? plan.accountLabel ?? plan.accountName,
      accountFullLabel: fundAccount?.fullLabel ?? plan.accountFullLabel ?? plan.accountName,
      accountHoverTitle: fundAccount?.hoverTitle ?? plan.accountHoverTitle ?? null,
      accountGroupName: fundAccount?.groupName ?? plan.accountGroupName ?? "",
      cashAccountLabel: taskType === "income" || taskType === "expense" ? null : cashAccount?.label ?? plan.cashAccountLabel ?? plan.cashAccountName,
      cashAccountFullLabel: taskType === "income" || taskType === "expense" ? null : cashAccount?.fullLabel ?? plan.cashAccountFullLabel ?? plan.cashAccountName,
      cashAccountHoverTitle: taskType === "income" || taskType === "expense" ? null : cashAccount?.hoverTitle ?? plan.cashAccountHoverTitle ?? null,
      cashAccountGroupName: taskType === "income" || taskType === "expense" ? "" : cashAccount?.groupName ?? plan.cashAccountGroupName ?? "",
    };
  }

  async function apiCreateAction(payload: any) {
    const res = await fetch("/api/v1/regular-invest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (data.ok && data.plan?.id) {
      const createdPlan = enrichPlanFromApi(data.plan);
      setPlans((prev) => [createdPlan, ...prev.filter((plan) => plan.id !== createdPlan.id)]);
      setSelectedPlan(createdPlan);
      setPlanRecords([]);
      setSelectedRecordIds(new Set());
    }
    return data;
  }

  async function loadRecords(plan: RegularInvestPlanView) {
    setRecordsLoading(true);
    try {
      const res = await fetch(`/api/v1/regular-invest/records?planId=${encodeURIComponent(plan.id)}`);
      const data = await res.json();
      if (data.ok) {
        const records = (data.records || []).filter((record: any) => recordMatchesPlan(plan, record));
        records.sort((a: any, b: any) => new Date(b.date).getTime() - new Date(a.date).getTime());
        setPlanRecords(records);
        setSelectedRecordIds(new Set());
      } else {
        setPlanRecords([]);
        setSelectedRecordIds(new Set());
      }
    } catch {
      setPlanRecords([]);
      setSelectedRecordIds(new Set());
    } finally {
      setRecordsLoading(false);
    }
  }

  async function handleSelectPlan(plan: RegularInvestPlanView) {
    if (selectedPlan?.id === plan.id) {
      setSelectedPlan(null);
      setPlanRecords([]);
      setSelectedRecordIds(new Set());
      return;
    }
    setSelectedPlan(plan);
    // 非贷款计划没有还款表，切回执行记录；贷款计划保留用户上次选的页签。
    setDetailTab((current) => (getPlanTaskType(plan) === "loan_repayment" ? current : "records"));
    await loadRecords(plan);
  }

  /** 切换来源 FT 页签：两组计划不重叠，顺手收起上一组选中的计划与记录，避免详情对不上列表。 */
  function handleSourceTabChange(next: PlanSourceTab) {
    if (next === sourceTab) return;
    setSourceTab(next);
    setSelectedPlan(null);
    setPlanRecords([]);
    setSelectedRecordIds(new Set());
    setDetailTab("records");
  }

  async function refreshRecords() {
    if (!selectedPlan) return;
    await loadRecords(selectedPlan);
  }

  const visibleRecordIds = useMemo(() => planRecords.map((record) => String(record.id)).filter(Boolean), [planRecords]);
  const selectedVisibleRecordIds = useMemo(
    () => visibleRecordIds.filter((id) => selectedRecordIds.has(id)),
    [selectedRecordIds, visibleRecordIds],
  );
  const allVisibleRecordsSelected = visibleRecordIds.length > 0 && selectedVisibleRecordIds.length === visibleRecordIds.length;

  function toggleRecordSelection(recordId: string, checked: boolean) {
    setSelectedRecordIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(recordId);
      else next.delete(recordId);
      return next;
    });
  }

  function toggleAllRecordSelection(checked: boolean) {
    setSelectedRecordIds(checked ? new Set(visibleRecordIds) : new Set());
  }

  function removeDeletedRecordsFromSelection(recordIds: string[]) {
    setSelectedRecordIds((prev) => {
      const next = new Set(prev);
      for (const id of recordIds) next.delete(id);
      return next;
    });
  }

  async function updateAfterRecordDelete(recordIds: string[]) {
    removeDeletedRecordsFromSelection(recordIds);
    await refreshRecords();
    dispatchFinanceDataChanged({ reason: "regular-invest-record-delete", deletedEntryIds: recordIds, entryIds: recordIds });
  }

  function updatePlanFromExecutionResult(planId: string, data: any) {
    if (!data?.stats) return;
    setPlans((prev) => prev.map((plan) => {
      if (plan.id !== planId) return plan;
      return {
        ...plan,
        executedCount: data.stats.executedCount,
        executedAmount: data.stats.executedAmount,
        confirmedCount: data.stats.confirmedCount,
        confirmedAmount: data.stats.confirmedAmount,
        executedRuns: data.stats.plan?.executedRuns ?? plan.executedRuns,
        lastRunDate: data.stats.plan?.lastRunDate ?? plan.lastRunDate,
        nextRunDate: data.stats.plan?.nextRunDate ?? plan.nextRunDate,
        status: data.stats.plan?.status ?? plan.status,
      };
    }));
    setSelectedPlan((prev) => {
      if (!prev || prev.id !== planId) return prev;
      return {
        ...prev,
        executedCount: data.stats.executedCount,
        executedAmount: data.stats.executedAmount,
        confirmedCount: data.stats.confirmedCount,
        confirmedAmount: data.stats.confirmedAmount,
        executedRuns: data.stats.plan?.executedRuns ?? prev.executedRuns,
        lastRunDate: data.stats.plan?.lastRunDate ?? prev.lastRunDate,
        nextRunDate: data.stats.plan?.nextRunDate ?? prev.nextRunDate,
        status: data.stats.plan?.status ?? prev.status,
      };
    });
  }

  async function refreshAfterScheduledExecution(touchedPlans: RegularInvestPlanView[]) {
    const accountIds = Array.from(new Set(touchedPlans.flatMap((plan) => [
      plan.accountId,
      plan.cashAccountId,
      plan.taskFromAccountId,
      plan.taskToAccountId,
    ]).filter((id): id is string => Boolean(id))));
    dispatchFinanceDataChanged({ reason: "scheduled-task-execute", accountIds });
    if (selectedPlan) await refreshRecords();
  }

  async function handleAction(planId: string, action: "pause" | "resume" | "stop") {
    const res = await fetch("/api/v1/regular-invest", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: planId, action }),
    });
    const data = await res.json();
    if (data.ok) {
      setPlans((prev) => prev.map((plan) => {
        if (plan.id !== planId) return plan;
        const fallbackStatus = action === "pause" ? "paused" : action === "resume" ? "active" : "stopped";
        const updatedPlan = data.plan ?? {};
        return {
          ...plan,
          status: updatedPlan.status ?? fallbackStatus,
          nextRunDate: updatedPlan.nextRunDate ?? plan.nextRunDate,
          lastRunDate: updatedPlan.lastRunDate ?? plan.lastRunDate,
          executedRuns: updatedPlan.executedRuns ?? plan.executedRuns,
        };
      }));
    } else {
      window.alert(data.error || t("settings.fundApi.actionFailed"));
    }
  }

  /** 「重新开始」：把该计划的下次执行日改为今天（服务端按业务时区落 date-only）。 */
  const handleRestart = useCallback(async (planId: string) => {
    const res = await fetch("/api/v1/regular-invest", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: planId, action: "restart" }),
    });
    const data = await res.json();
    if (!data.ok) {
      window.alert(data.error || t("settings.fundApi.actionFailed"));
      return;
    }
    const updated = data.plan ?? {};
    setPlans((prev) => prev.map((plan) => plan.id === planId
      ? { ...plan, status: updated.status ?? plan.status, nextRunDate: updated.nextRunDate ?? plan.nextRunDate }
      : plan));
    setSelectedPlan((prev) => prev && prev.id === planId
      ? { ...prev, status: updated.status ?? prev.status, nextRunDate: updated.nextRunDate ?? prev.nextRunDate }
      : prev);
  }, [t]);

  async function handleBatchExecute(planId: string) {
    const plan = plans.find((item) => item.id === planId);
    if (!plan) return;
    const taskType = getPlanTaskType(plan);
    const confirmed = await showConfirmDialog({
      title: t("regularInvest.client.execute.title"),
      message: t("regularInvest.client.execute.confirm", { name: getPlanDisplayName(plan) }),
    });
    if (!confirmed) return;
    setRunningExecution({ mode: "single", planId });
    setExecutionProgress({
      title: t("regularInvest.client.execute.taskTitle"),
      status: "running",
      current: 0,
      total: 1,
      currentLabel: t("regularInvest.client.execute.preparing", { name: getPlanDisplayName(plan) }),
      ok: 0,
      fail: 0,
      messages: [],
    });
    try {
      // 这里**不做**净值预加载：batch-execute 会自己按「确认日缺净值」回源补齐，
      // 而且补的正是游标（下个执行日）之后到今天的这段确认日。
      // 以前客户端先调预加载接口取整段（东财每页只给 20 条，几年 = 几十页串行），
      // 再让 batch-execute 重取同一段：一次执行要跑两遍，第一遍超时被前端丢弃后
      // 服务端还在继续翻页（2026-12-04 用户报卡在「预加载净值」两分钟）。

      setExecutionProgress((prev) => prev ? { ...prev, currentLabel: t("regularInvest.client.execute.generating") } : prev);
      const res = await fetch(taskType === "fund_regular_invest" ? "/api/v1/regular-invest/batch-execute" : "/api/v1/regular-invest/execute", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ planId }),
      });
      const data = await readJsonSafe(res);
      if (!res.ok || !data?.ok) {
        setExecutionProgress((prev) => prev ? {
          ...prev,
          status: "error",
          current: 1,
          fail: 1,
          currentLabel: t("regularInvest.client.execute.failed"),
          messages: [data?.error || t("regularInvest.client.execute.failedStatus", { status: res.status })],
        } : prev);
        return;
      }
      updatePlanFromExecutionResult(planId, data);
      await refreshAfterScheduledExecution([plan]);
      setExecutionProgress((prev) => prev ? {
        ...prev,
        status: "done",
        current: 1,
        ok: 1,
        currentLabel: t("regularInvest.client.execute.doneRefreshed"),
        messages: [data.message || t("regularInvest.client.execute.done")],
      } : prev);
    } catch (e) {
      setExecutionProgress((prev) => prev ? {
        ...prev,
        status: "error",
        current: 1,
        fail: 1,
        currentLabel: t("regularInvest.client.execute.failed"),
        messages: [e instanceof Error ? e.message : t("regularInvest.client.execute.failed")],
      } : prev);
    } finally {
      setRunningExecution(null);
    }
  }

  async function handleBatchExecuteAll() {
    const activePlans = plans.filter((plan) => plan.status === "active");
    if (activePlans.length === 0) {
      window.alert(t("regularInvest.client.executeAll.noActive"));
      return;
    }
    const confirmed = await showConfirmDialog({
      title: t("regularInvest.client.executeAll.title"),
      message: t("regularInvest.client.executeAll.confirm", { count: activePlans.length }),
    });
    if (!confirmed) return;
    setRunningExecution({ mode: "all" });
    setExecutionProgress({
      title: t("regularInvest.client.executeAll.taskTitle"),
      status: "running",
      current: 0,
      total: activePlans.length,
      currentLabel: t("regularInvest.client.executeAll.preparing"),
      ok: 0,
      fail: 0,
      messages: [],
    });
    try {
      // 这里**不做**逐个计划的净值预加载：batch-execute 自己会按「确认日缺净值」回源补齐
      // （见其 nav-coverage 段），逐计划预加载只是把同一批外网请求提前重做一遍。
      // 生产实测（2026-11-26）：容器内单次外网请求约 4s，59 个计划串行预加载 = 4 分钟，
      // 而其中绝大多数计划的「下个执行日」还在未来、根本没有到期期次。
      let ok = 0;
      let fail = 0;
      const messages: string[] = [];
      // 真实落账计数。`ok++` 只代表 HTTP 成功，**不代表执行了**：
      // batch-execute 在"到期记录已存在"时同样返回 ok:true + executedCount:0，
      // 所以回执只能累加 executedCount，否则又会退化成"提示成功但界面毫无变化"。
      const receiptTotals: AutoExecuteSummary = {
        rounds: 0,
        executed: 0,
        completed: 0,
        skippedPaused: 0,
        skippedGap: 0,
        skippedTotal: 0,
        navFilled: 0,
      };
      for (let index = 0; index < activePlans.length; index += 1) {
        const plan = activePlans[index];
        setRunningExecution({ mode: "all", planId: plan.id });
        setExecutionProgress((prev) => prev ? {
          ...prev,
          current: index,
          currentLabel: t("regularInvest.client.executeAll.running", { current: index + 1, total: activePlans.length, name: getPlanDisplayName(plan) }),
          ok,
          fail,
        } : prev);
        try {
          const res = await fetch(getPlanTaskType(plan) === "fund_regular_invest" ? "/api/v1/regular-invest/batch-execute" : "/api/v1/regular-invest/execute", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ planId: plan.id }),
          });
          const data = await readJsonSafe(res);
          if (res.ok && data?.ok) {
            ok++;
            const summary = summarizeAutoExecute(data);
            if (summary) {
              receiptTotals.rounds += summary.rounds;
              receiptTotals.executed += summary.executed;
              receiptTotals.completed += summary.completed;
              receiptTotals.skippedPaused += summary.skippedPaused;
              receiptTotals.skippedGap += summary.skippedGap;
              receiptTotals.skippedTotal += summary.skippedTotal;
              receiptTotals.navFilled += summary.navFilled;
            }
            updatePlanFromExecutionResult(plan.id, data);
            messages.push(t("regularInvest.client.execute.message", { name: getPlanDisplayName(plan), message: data.message || t("regularInvest.client.execute.done") }));
          } else {
            fail++;
            messages.push(t("regularInvest.client.execute.message", { name: getPlanDisplayName(plan), message: data?.error || t("regularInvest.client.execute.failedStatus", { status: res.status }) }));
          }
        } catch (error) {
          fail++;
          messages.push(t("regularInvest.client.execute.message", { name: getPlanDisplayName(plan), message: error instanceof Error ? error.message : t("regularInvest.client.execute.failed") }));
        }
        setExecutionProgress((prev) => prev ? {
          ...prev,
          current: index + 1,
          currentLabel: t("regularInvest.client.executeAll.processed", { current: index + 1, total: activePlans.length }),
          ok,
          fail,
          messages: messages.slice(-6),
        } : prev);
      }
      publishExecutionReceipt({ source: "manual", summary: receiptTotals });
      await refreshAfterScheduledExecution(activePlans);
      setExecutionProgress((prev) => prev ? {
        ...prev,
        status: fail === 0 ? "done" : "error",
        current: activePlans.length,
        currentLabel: fail === 0 ? t("regularInvest.client.executeAll.done") : t("regularInvest.client.executeAll.partialFail"),
        ok,
        fail,
        messages: messages.slice(-8),
      } : prev);
    } catch (e) {
      setExecutionProgress((prev) => prev ? {
        ...prev,
        status: "error",
        currentLabel: t("regularInvest.client.executeAll.failed"),
        messages: [e instanceof Error ? e.message : t("regularInvest.client.executeAll.failed")],
      } : prev);
    } finally {
      setRunningExecution(null);
    }
  }

  async function executeDelete(planId: string, mode: "all" | "plan" | "records") {
    setDeleteConfirm(null);
    if (mode === "records") {
      const confirmed = await showConfirmDialog({
        title: t("regularInvest.client.deleteRecords.title"),
        message: t("regularInvest.client.deleteRecords.confirmAll"),
        tone: "danger",
      });
      if (!confirmed) return;
      const res = await fetch(`/api/v1/regular-invest?id=${planId}&deleteRecords=records`, { method: "DELETE" });
      const data = await res.json();
      if (data.ok) {
        setPlanRecords([]);
        setSelectedRecordIds(new Set());
        setSelectedPlan((prev) => prev?.id === planId ? { ...prev, ...data.plan, executedCount: 0, executedAmount: 0, confirmedCount: 0, confirmedAmount: 0 } : prev);
        setPlans((prev) => prev.map((plan) => plan.id === planId ? { ...plan, ...data.plan, executedCount: 0, executedAmount: 0, confirmedCount: 0, confirmedAmount: 0 } : plan));
        dispatchFinanceDataChanged({ reason: "regular-invest-records-delete" });
      } else {
        window.alert(data.error || t("settingsDelete.deleteFailed"));
      }
      return;
    }

    const deleteRecords = mode === "all";
    const res = await fetch(`/api/v1/regular-invest?id=${planId}&deleteRecords=${deleteRecords ? "1" : "0"}`, { method: "DELETE" });
    const data = await res.json();
    if (data.ok) {
      if (selectedPlan?.id === planId) {
        setSelectedPlan(null);
        setPlanRecords([]);
        setSelectedRecordIds(new Set());
      }
      setPlans((prev) => prev.filter((plan) => plan.id !== planId));
      dispatchFinanceDataChanged({ reason: "regular-invest-plan-delete" });
    } else {
      window.alert(data.error || t("settingsDelete.deleteFailed"));
    }
  }

  function removePlansFromState(affectedPlanIds: string[]) {
    const ids = new Set(affectedPlanIds);
    if (selectedPlan && ids.has(selectedPlan.id)) {
      setSelectedPlan(null);
      setPlanRecords([]);
      setSelectedRecordIds(new Set());
    }
    setPlans((prev) => prev.filter((plan) => !ids.has(plan.id)));
    dispatchFinanceDataChanged({ reason: "regular-invest-plan-delete" });
  }

  async function requestLoanPlanDelete(planId: string, cascadeLoan: boolean, keepSource = false) {
    const query = keepSource ? "&keepSource=1" : `&cascadeLoan=${cascadeLoan ? "1" : "0"}`;
    const res = await fetch(`/api/v1/regular-invest?id=${planId}${query}`, { method: "DELETE" });
    const data = await res.json();
    if (data.ok) {
      removePlansFromApi(data);
      return;
    }
    // Safety net: the page snapshot said the loan was gone but the server
    // found it alive — surface the cascade warning and retry on confirm.
    if (res.status === 409 && data.needLoanCascade) {
      const confirmed = await showConfirmDialog({
        title: t("regularInvest.client.deleteDialog.title"),
        message: t("regularInvest.client.loanDelete.confirmCascade", { loan: data.loanName || "-" }),
        tone: "danger",
      });
      if (confirmed) {
        await requestLoanPlanDelete(planId, true);
        return;
      }
    }
    window.alert(data.error || t("settingsDelete.deleteFailed"));
  }

  /**
   * 删除系统计划行（存款到期/取息、债券到期/付息）。
   * - keepSource=true「仅删除计划任务，保留业务记录」：只删计划行、不动真源。
   *   存款计划按 2026-09-30 用户裁定不会被开机/自动执行自愈补回；只有重新编辑并保存
   *   存款交易时才重新生成。债券仍按债券自愈口径处理。
   * - keepSource=false「一并删除」：cascadeSource=1 时服务端连存单/债单一起删；
   *   真源已失效时只清残留行。
   */
  async function requestSystemPlanDelete(planId: string, cascadeSource: boolean, keepSource = false, deleteGenerated = false) {
    const params = keepSource
      ? "&keepSource=1"
      : deleteGenerated
        ? "&deleteGenerated=1"
        : `&cascadeSource=${cascadeSource ? "1" : "0"}`;
    const res = await fetch(`/api/v1/regular-invest?id=${planId}${params}`, { method: "DELETE" });
    const data = await res.json();
    if (data.ok) {
      removePlansFromState(Array.isArray(data.affectedPlanIds) && data.affectedPlanIds.length > 0 ? data.affectedPlanIds : [planId]);
      return;
    }
    // 页面快照说真源已失效，但服务端发现它还在 → 补一次级联确认。
    if (res.status === 409 && data.needSourceCascade) {
      const message = data.sourceKind === "bond"
        ? t("regularInvest.client.systemDelete.confirmBond", { name: data.sourceName || t("regularInvest.client.systemDelete.sourceNameFallback") })
        : t("regularInvest.client.systemDelete.confirmDeposit", { name: data.sourceName || t("regularInvest.client.systemDelete.sourceNameFallback") });
      const confirmed = await showConfirmDialog({
        title: t("regularInvest.client.deleteDialog.title"),
        message,
        tone: "danger",
      });
      if (confirmed) {
        await requestSystemPlanDelete(planId, true);
        return;
      }
    }
    window.alert(data.error || t("settingsDelete.deleteFailed"));
  }

  function removePlansFromApi(data: { affectedPlanIds?: string[] }) {
    const ids = Array.isArray(data.affectedPlanIds) && data.affectedPlanIds.length > 0
      ? data.affectedPlanIds
      : [];
    if (ids.length > 0) {
      removePlansFromState(ids);
    } else if (selectedPlan) {
      removePlansFromState([selectedPlan.id]);
    }
  }

  async function handleLoanPlanDelete(plan: RegularInvestPlanView) {
    // 只有"仍在贷"（余额超过已结清阈值）才算有关联贷款；空壳/已结清视为
    // 无关联，此时没有"保留/删除"的选择余地，直接走只删计划行。
    const loanLinked = plan.taskLoanLinked === true;
    const loanLabel = planAccountLabel(plan);

    if (!loanLinked) {
      const confirmed = await showConfirmDialog({
        title: t("regularInvest.client.deleteDialog.title"),
        message: t("regularInvest.client.loanDelete.confirmNoLoan", { name: getPlanDisplayName(plan) }),
        tone: "danger",
      });
      if (!confirmed) return;
      await requestLoanPlanDelete(plan.id, false);
      return;
    }

    // 有关联贷款 → 让用户选「仅删计划任务」还是「两边都删」。
    const choice = await showChoiceDialog<"keep" | "cascade">({
      title: t("regularInvest.client.systemDelete.chooseTitle"),
      message: t("regularInvest.client.systemDelete.chooseMessage"),
      cancelLabel: t("regularInvest.client.systemDelete.chooseCancel"),
      tone: "danger",
      choices: [
        { value: "keep", label: t("regularInvest.client.systemDelete.chooseKeepSource") },
        { value: "cascade", label: t("regularInvest.client.systemDelete.chooseCascadeLoan"), tone: "danger" },
      ],
    });
    if (!choice) return;

    if (choice === "keep") {
      const confirmed = await showConfirmDialog({
        title: t("regularInvest.client.deleteDialog.title"),
        message: t("regularInvest.client.systemDelete.keepSourceLoan", { loan: loanLabel }),
        tone: "danger",
      });
      if (!confirmed) return;
      await requestLoanPlanDelete(plan.id, false, true);
      return;
    }

    const confirmed = await showConfirmDialog({
      title: t("regularInvest.client.deleteDialog.title"),
      message: t("regularInvest.client.loanDelete.confirmCascade", { loan: loanLabel }),
      tone: "danger",
    });
    if (!confirmed) return;
    await requestLoanPlanDelete(plan.id, true);
  }

  async function handleSystemPlanDelete(plan: RegularInvestPlanView) {
    const source = plan.taskSystemSource ?? null;
    const sourceLinked = source?.linked === true;
    const isBond = source?.kind === "bond";
    const sourceName = source?.name || t("regularInvest.client.systemDelete.sourceNameFallback");
    const generatedCount = Number(plan.executedCount ?? 0);

    if (!sourceLinked) {
      const confirmed = await showConfirmDialog({
        title: t("regularInvest.client.deleteDialog.title"),
        message: t("regularInvest.client.systemDelete.confirmOrphan", { name: getPlanDisplayName(plan) }),
        tone: "danger",
      });
      if (!confirmed) return;
      await requestSystemPlanDelete(plan.id, false);
      return;
    }

    // 有关联真源 → 按计划类型出选项（2026-09-18 七版口径）：
    // - 取息计划（depi_）：与存单无关，二选——仅删计划任务 / 删除计划任务和关联取息记录。
    // - 到期/取回计划（depm_）：涉及存单及存入、生息、取息记录，二选——仅删计划任务 /
    //   与存单一起删除。
    // - 债单计划：理财流水是手记业务本体、计划行只是提醒，二选（与存单一起删 / 仅删）。
    const isPayout = getPlanTaskType(plan) === "deposit_interest_payout";
    const choices: Array<{ value: "generated" | "keep" | "cascade"; label: string; tone?: "danger" }> = [
      { value: "keep", label: t("regularInvest.client.systemDelete.chooseKeepSource") },
    ];
    if (isPayout) {
      choices.push({
        value: "generated",
        label: t("regularInvest.client.systemDelete.chooseDeleteGenerated"),
        tone: "danger",
      });
    } else {
      choices.push({
        value: "cascade",
        label: isBond
          ? t("regularInvest.client.systemDelete.chooseCascadeBond")
          : t("regularInvest.client.systemDelete.chooseCascadeDeposit"),
        tone: "danger",
      });
    }
    const choice = await showChoiceDialog<"generated" | "keep" | "cascade">({
      title: t("regularInvest.client.systemDelete.chooseTitle"),
      message: isPayout && generatedCount > 0
        ? t("regularInvest.client.systemDelete.chooseMessageWithCount", { count: generatedCount })
        : t("regularInvest.client.systemDelete.chooseMessage"),
      cancelLabel: t("regularInvest.client.systemDelete.chooseCancel"),
      tone: "danger",
      choices,
    });
    if (!choice) return;

    if (choice === "generated") {
      // 「删除计划任务和关联取息记录」：存单不受影响。
      const confirmed = await showConfirmDialog({
        title: t("regularInvest.client.deleteDialog.title"),
        message: t("regularInvest.client.systemDelete.confirmDeleteGenerated", { count: generatedCount }),
        tone: "danger",
      });
      if (!confirmed) return;
      await requestSystemPlanDelete(plan.id, false, false, true);
      return;
    }

    if (choice === "keep") {
      const confirmed = await showConfirmDialog({
        title: t("regularInvest.client.deleteDialog.title"),
        message: isBond
          ? t("regularInvest.client.systemDelete.keepSourceBond", { name: sourceName })
          : t("regularInvest.client.systemDelete.keepSourceDeposit"),
        tone: "danger",
      });
      if (!confirmed) return;
      await requestSystemPlanDelete(plan.id, false, true);
      return;
    }

    const confirmed = await showConfirmDialog({
      title: t("regularInvest.client.deleteDialog.title"),
      message: isBond
        ? t("regularInvest.client.systemDelete.confirmBond", { name: sourceName })
        : t("regularInvest.client.systemDelete.confirmDeposit", { name: sourceName }),
      tone: "danger",
    });
    if (!confirmed) return;
    await requestSystemPlanDelete(plan.id, true);
  }

  function handleDelete(planId: string) {
    const plan = plans.find((item) => item.id === planId);
    if (plan && getPlanTaskType(plan) === "loan_repayment") {
      void handleLoanPlanDelete(plan);
      return;
    }
    // 其余系统计划（存款到期/取息、债券到期/付息）同样支持两种删除方式。
    if (plan && plan.isSystemTask) {
      void handleSystemPlanDelete(plan);
      return;
    }
    setDeleteConfirm({ planId, planName: plan ? getPlanDisplayName(plan) : t("nav.scheduledTasks") });
  }

  async function deleteRegularInvestRecordIds(recordIds: string[], plan: RegularInvestPlanView) {
    if (recordIds.length === 0) return;
    if (getPlanTaskType(plan) === "fund_regular_invest") {
      for (const recordId of recordIds) {
        const res = await fetch(`/api/v1/fund/entry?id=${recordId}`, { method: "DELETE" });
        const data = await res.json();
        if (!data.ok && data.code !== "FUND_ENTRY_NOT_FOUND") {
          throw new Error(data.error || t("settingsDelete.deleteFailed"));
        }
      }
      return;
    }

    const res = await fetch("/api/v1/entries/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entryIds: recordIds, linkedAction: "deleteBusiness" }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || t("settingsDelete.deleteFailed"));
  }

  async function handleDeleteSelectedRecords() {
    if (!selectedPlan || selectedVisibleRecordIds.length === 0) return;
    const recordIds = selectedVisibleRecordIds;
    const confirmed = await showConfirmDialog({
      title: t("regularInvest.client.deleteRecords.title"),
      message: t("regularInvest.client.deleteRecords.confirmSelected", { count: recordIds.length }),
      tone: "danger",
    });
    if (!confirmed) return;
    const closeBlocking = showBlockingLoading(t("common.batchDeleting"));
    try {
      await deleteRegularInvestRecordIds(recordIds, selectedPlan);
      await updateAfterRecordDelete(recordIds);
    } catch (error) {
      window.alert(error instanceof Error ? error.message : t("settingsDelete.deleteFailed"));
    } finally {
      closeBlocking();
    }
  }

  async function handleDeleteRecord(recordId: string) {
    if (!selectedPlan) return;
    const confirmed = await showConfirmDialog({
      title: t("regularInvest.client.deleteRecords.title"),
      message: t("regularInvest.client.deleteRecord.confirm"),
      tone: "danger",
    });
    if (!confirmed) return;
    try {
      await deleteRegularInvestRecordIds([recordId], selectedPlan);
      await updateAfterRecordDelete([recordId]);
    } catch (error) {
      window.alert(error instanceof Error ? error.message : t("settingsDelete.deleteFailed"));
    }
  }

  function openEditRecord(record: any) {
    if (selectedPlan && getPlanTaskType(selectedPlan) !== "fund_regular_invest") {
      if (record.type !== "transfer") {
        window.alert(t("regularInvest.client.editRecord.notSupported"));
        return;
      }
      window.dispatchEvent(new CustomEvent("mmh:transaction:edit", {
        detail: {
          requestId: `scheduled-edit-${record.id}-${Date.now()}`,
          entryId: record.id,
          type: "transfer",
          date: toDateInput(record.date),
          amount: Math.abs(Number(record.amount)) || 0,
          note: record.note ?? "",
          toNote: record.toNote ?? "",
          fromAccountId: record.accountId ?? "",
          toAccountId: record.toAccountId ?? "",
        },
      }));
      return;
    }

    setEditingRecord({
      id: record.id,
      date: toDateInput(record.date),
      fundConfirmDate: toDateInput(record.fundConfirmDate),
      confirmDays: selectedPlan?.confirmDays ?? 0,
      _originalDate: toDateInput(record.date),
      _originalConfirmDate: toDateInput(record.fundConfirmDate),
    });
  }

  async function handleSaveRecord() {
    if (!editingRecord) return;
    const payload: any = { id: editingRecord.id };
    if (editingRecord.date !== editingRecord._originalDate) {
      payload.date = editingRecord.date;
      payload.fundConfirmDate = `${fundConfirmDate(editingRecord.date, editingRecord.confirmDays)}T00:00:00.000Z`;
    } else if (editingRecord.fundConfirmDate !== editingRecord._originalConfirmDate) {
      payload.fundConfirmDate = `${editingRecord.fundConfirmDate}T00:00:00.000Z`;
    }
    const res = await fetch("/api/v1/fund/entry", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (data.ok) {
      setEditingRecord(null);
      await refreshRecords();
      dispatchFinanceDataChanged({ reason: "regular-invest-record-save", entryIds: [editingRecord.id] });
    } else {
      window.alert(data.error || t("regularInvest.alert.saveFailed"));
    }
  }

  // Only accounts that a plan actually touches are offered, so a selection can
  // never produce an empty list. They carry their kind so the dropdown can group
  // them exactly like the report page account picker (kind / investment product
  // category headers + whole-group checkboxes).
  const accountFilterOptions = useMemo(() => {
    const accountById = new Map(filterAccounts.map((account) => [account.id, account]));
    const map = new Map<string, { id: string; name: string; kind: string; investProductType: string | null }>();
    const addAccount = (accountId?: string | null, fallbackName?: string | null) => {
      if (!accountId) return;
      const account = accountById.get(accountId);
      const name = account?.label || fallbackName;
      if (!name) return;
      map.set(accountId, {
        id: accountId,
        name,
        kind: account?.kind ?? "other",
        investProductType: account?.investProductType ?? null,
      });
    };
    for (const plan of plans) {
      // Dropdown text follows the account display format setting
      // (institution + account name), same as table cells elsewhere.
      addAccount(plan.accountId, plan.accountLabel || plan.accountName);
      addAccount(plan.cashAccountId, plan.cashAccountLabel || plan.cashAccountName);
    }
    return Array.from(map.values()).sort((a, b) => compareText(a.name, b.name));
  }, [plans, filterAccounts]);

  const accountFilterGroups = useMemo<MultiSelectFilterGroup[]>(() => {
    const order: string[] = [];
    const valuesByKey = new Map<string, string[]>();
    for (const option of accountFilterOptions) {
      const key = accountFilterGroupKey(option);
      const values = valuesByKey.get(key);
      if (values) values.push(option.id);
      else {
        valuesByKey.set(key, [option.id]);
        order.push(key);
      }
    }
    return order.map((key) => ({
      key,
      label: accountFilterGroupLabel(key, t),
      values: valuesByKey.get(key) ?? [],
    }));
  }, [accountFilterOptions, t]);

  const baseFilteredPlans = plans.filter((plan) => {
    if (!showEnded && (plan.status === "stopped" || plan.status === "completed")) return false;
    if (selectedTypes.length > 0 && !selectedTypes.includes(getPlanDisplayTaskType(plan))) return false;
    if (selectedAccountIds.length > 0
      && !(plan.accountId && selectedAccountIds.includes(plan.accountId))
      && !(plan.cashAccountId && selectedAccountIds.includes(plan.cashAccountId))) return false;
    // 两组页签互斥：系统计划 = 存款到期/生息/取息、债券到期/生息/付息、账单制贷款（bill 角色）。
    if (sourceTab === "system" ? !isSystemScheduledPlan(plan) : isSystemScheduledPlan(plan)) return false;
    return true;
  });
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const isOverduePlan = (plan: RegularInvestPlanView) =>
    plan.status === "active" && !!plan.nextRunDate && new Date(plan.nextRunDate).getTime() <= todayStart.getTime();
  // 徽标计数按当前（类型/账户/页签/隐藏已结束）筛选口径算；点徽标后作为最后一道快捷筛选收窄列表。
  const overduePlans = baseFilteredPlans.filter(isOverduePlan);
  const filteredPlans = onlyOverdue ? overduePlans : baseFilteredPlans;
  const sortedPlans = sortPlansByDefault(filteredPlans, t);
  const groupedPlans = groupPlans(sortedPlans, groupBy, t);

  // 当前口径下已无待执行计划（例如切了页签/筛选）时自动撤销快捷筛选，
  // 否则徽标消失、列表却空着，用户无从恢复。
  useEffect(() => {
    if (onlyOverdue && overduePlans.length === 0) setOnlyOverdue(false);
  }, [onlyOverdue, overduePlans.length]);

  const toggleGroupCollapsed = (collapseKey: string) => {
    setCollapsedGroupKeys((prev) => prev.includes(collapseKey)
      ? prev.filter((key) => key !== collapseKey)
      : [...prev, collapseKey]);
  };

  /** 点「待执行 N」徽标过滤/恢复列表；被详情面板选中但不在结果里的计划顺手收起。 */
  const toggleOverdueFilter = () => {
    const next = !onlyOverdue;
    setOnlyOverdue(next);
    if (next && selectedPlan && !isOverduePlan(selectedPlan)) {
      setSelectedPlan(null);
      setPlanRecords([]);
      setSelectedRecordIds(new Set());
      setDetailTab("records");
    }
  };

  const tableRows: RegularInvestDisplayRow[] = groupedPlans.flatMap((group, index) => {
    // 有分组标题时，组内计划行标记 grouped，首列缩进一级。
    const grouped = Boolean(group.label);
    const planRows = group.items.map((plan) => ({ kind: "plan" as const, plan, grouped }));
    if (!group.label) return planRows;
    // 收起状态只挂在组头上：行照常交给表格，由 filterRegularInvestDisplayRows 在
    // 汇总处把收起组的行滤掉 —— 这样组头的 count 仍然按「当前筛选后的条数」算。
    const collapseKey = `${group.label}\u0000${group.title || group.label}`;
    const collapsed = collapsedGroupKeys.includes(collapseKey);
    return [
      {
        kind: "group" as const,
        key: `group:${index}:${group.label}:${group.title}`,
        collapseKey,
        label: group.label,
        title: group.title || group.label,
        count: group.items.length,
        collapsed,
      },
      ...planRows,
    ];
  });

  /**
   * 「信用卡分期」页签的只读表：不含任何操作列，行不可点（分期只能从账单视图或原消费撤销）。
   * 账户标签与悬浮提示都来自服务端 buildAccountDisplayOption 的结果，不在这里拼。
   */
  const installmentColumns = useMemo<AdvancedDataTableColumn<CreditInstallmentPlanView>[]>(
    () =>
      INSTALLMENT_COLUMNS.map((column) => ({
        key: column.key,
        label: t(column.labelKey),
        width: column.width,
        minWidth: column.minWidth,
        align: column.align,
        hideable: column.key !== "account",
        truncate: column.align !== "right",
        // 分期表只有 3 行也可能有几十行，排序/筛选仍按真实值而不是渲染文本。
        sortValue: (plan) => {
          if (column.key === "account") return plan.accountLabel;
          if (column.key === "kind") return plan.sourceType;
          if (column.key === "source") return plan.sourceStatementMonth ?? plan.sourceDate ?? "";
          if (column.key === "principal") return plan.principal;
          if (column.key === "progress") return plan.paidRuns;
          if (column.key === "nextRunDate") return plan.nextRunDate ? Date.parse(plan.nextRunDate) : null;
          if (column.key === "nextPayment") return plan.nextPayment;
          if (column.key === "remainingPayment") return plan.remainingPayment;
          if (column.key === "annualized") return plan.annualizedRate;
          return plan.rate;
        },
        filterText: column.key === "account"
          ? (plan) => plan.accountLabel
          : column.key === "kind"
            ? (plan) => plan.sourceType === "statement"
              ? t("regularInvest.client.installment.kind.statement")
              : t("regularInvest.client.installment.kind.transaction")
            : undefined,
        cellTitle: (plan) => {
          if (column.key === "account") return plan.accountHoverTitle || plan.accountLabel;
          if (column.key === "rate") return formatInstallmentRate(plan, t);
          if (column.key === "annualized") return t("regularInvest.client.installment.annualizedHint");
          return "";
        },
        render: (plan) => {
          if (column.key === "account") {
            return <AccountCell label={plan.accountLabel} title={plan.accountHoverTitle} />;
          }
          if (column.key === "kind") {
            return (
              <span className="text-slate-500">
                {plan.sourceType === "statement"
                  ? t("regularInvest.client.installment.kind.statement")
                  : t("regularInvest.client.installment.kind.transaction")}
              </span>
            );
          }
          if (column.key === "source") {
            return (
              <span className="tabular-nums text-slate-500">
                {plan.sourceType === "statement"
                  ? plan.sourceStatementMonth ?? "-"
                  : formatDate(plan.sourceDate)}
              </span>
            );
          }
          if (column.key === "principal") {
            return <span className="tabular-nums text-slate-700">{plan.principal.toFixed(2)}</span>;
          }
          if (column.key === "progress") {
            return (
              <span className="tabular-nums text-slate-600">
                {t("regularInvest.client.installment.progressValue", { paid: plan.paidRuns, total: plan.totalRuns })}
              </span>
            );
          }
          if (column.key === "nextRunDate") {
            return plan.completed
              ? null
              : <span className="tabular-nums text-slate-700">{formatDate(plan.nextRunDate)}</span>;
          }
          if (column.key === "nextPayment") {
            return plan.completed || plan.nextPayment == null
              ? <span className="text-slate-400">-</span>
              : <span className="tabular-nums text-slate-700">{plan.nextPayment.toFixed(2)}</span>;
          }
          if (column.key === "remainingPayment") {
            return <span className="tabular-nums text-slate-700">{plan.remainingPayment.toFixed(2)}</span>;
          }
          if (column.key === "rate") {
            return <span className="text-slate-500">{formatInstallmentRate(plan, t)}</span>;
          }
          if (column.key === "annualized") {
            return <span className="tabular-nums text-slate-700">{formatInstallmentAnnualized(plan)}</span>;
          }
          return null;
        },
      })),
    [t],
  );

  const mainTableColumns = useMemo<AdvancedDataTableColumn<RegularInvestDisplayRow>[]>(() => {
    // 组头本身就是「收起 / 展开」的开关：整行可点（见表格的 onRowClick），
    // chevron 朝右 = 已收起、朝下 = 已展开，与列表页常见的折叠树一致。
    const groupCell = (row: RegularInvestDisplayRow) =>
      row.kind === "group"
        ? (
          <span className="flex items-center gap-1.5 font-semibold text-slate-600" title={row.title}>
            <ChevronRight
              className={`h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform ${row.collapsed ? "" : "rotate-90"}`}
              aria-hidden="true"
            />
            <span className="min-w-0 truncate">{row.label} ({row.count})</span>
          </span>
        )
        : null;

    const planOnly = (
      row: RegularInvestDisplayRow,
      render: (plan: RegularInvestPlanView) => ReactNode,
    ) => row.kind === "plan" ? render(row.plan) : null;

    return (
      REGULAR_INVEST_COLUMNS.map((column) => ({
        key: column.key,
        label: t(column.labelKey),
        width: REGULAR_INVEST_COLUMN_WIDTHS[column.key],
        minWidth: REGULAR_INVEST_COLUMN_MIN_WIDTHS[column.key],
        hideable: column.key !== "taskContent",
        align: column.key === "amount" ? "right" : undefined,
        truncate: column.key !== "amount" && column.key !== "status",
        sortValue: (row) => row.kind === "plan" ? getRegularInvestSortValue(row.plan, column.key, t) : null,
        filterText: column.key === "taskType"
          ? (row) => row.kind === "plan" ? getPlanTaskLabel(row.plan, t) : null
          : column.key === "status"
            ? (row) => row.kind === "plan" ? getStatusLabel(row.plan.status, t) : null
            : undefined,
        cellTitle: (row) => {
          if (row.kind === "group") return column.key === "taskContent" ? row.title : "";
          if (column.key === "taskContent") return getPlanDisplayName(row.plan);
          if (column.key === "targetAccount") return row.plan.accountHoverTitle || planAccountLabel(row.plan);
          if (column.key === "cashAccount") return row.plan.cashAccountHoverTitle || planCashAccountLabel(row.plan);
          if (column.key === "taskType") return getPlanTaskLabel(row.plan, t);
          if (column.key === "interval") return formatInterval(row.plan, t);
          return "";
        },
        render: (row) => {
          if (row.kind === "group") return column.key === "taskContent" ? groupCell(row) : null;
          if (column.key === "taskContent") {
            // 组内计划行缩进一级，并在缩进处放一条浅色竖线，让「分组标题 → 下属计划」的层级一眼可见；
            // 未分组（groupBy = none）时 grouped 为 false，行为与之前完全一致。
            if (row.grouped) {
              return (
                <span className="flex items-center gap-2 pl-4 font-medium text-slate-800">
                  <span className="h-3.5 w-px shrink-0 bg-slate-200" aria-hidden="true" />
                  <span className="min-w-0 truncate">{getPlanDisplayName(row.plan)}</span>
                </span>
              );
            }
            return <span className="font-medium text-slate-800">{getPlanDisplayName(row.plan)}</span>;
          }
          if (column.key === "taskType") {
            return <span className="text-slate-500">{getPlanTaskLabel(row.plan, t)}</span>;
          }
          if (column.key === "startDate") {
            return <span className="tabular-nums text-slate-500">{formatDate(row.plan.startDate)}</span>;
          }
          if (column.key === "nextRunDate") {
            return row.plan.status === "paused"
              ? null
              : <span className="tabular-nums text-slate-700">{formatDate(row.plan.nextRunDate)}</span>;
          }
          if (column.key === "targetAccount") {
            return <AccountCell label={planAccountLabel(row.plan)} title={row.plan.accountHoverTitle} />;
          }
          if (column.key === "cashAccount") {
            return <AccountCell label={planCashAccountLabel(row.plan)} title={row.plan.cashAccountHoverTitle} />;
          }
          if (column.key === "amount") {
            return <span className="tabular-nums text-slate-700">{Number(row.plan.amount || 0).toFixed(2)}</span>;
          }
          if (column.key === "interval") {
            return <span className="text-slate-500">{formatInterval(row.plan, t)}</span>;
          }
          if (column.key === "status") {
            // Failure caused by an insufficient balance: the underlying status (running)
            // is not wrong — the plan is still active and will be caught up automatically
            // once the balance is topped up — so a failure badge is **added** to it rather
            // than rewriting the status.
            return (
              <span className="inline-flex items-center gap-1">
                <span className={STATUS_MAP[row.plan.status]?.cls || "text-slate-600"}>
                  {getStatusLabel(row.plan.status, t)}
                </span>
                {row.plan.balanceBlocked ? (
                  <span
                    className="inline-flex shrink-0 items-center rounded bg-rose-50 px-1 py-0.5 text-[10px] font-semibold text-rose-600"
                    title={t("regularInvest.client.status.balanceBlockedHint")}
                  >
                    {t("regularInvest.client.status.balanceBlocked")}
                  </span>
                ) : null}
                {row.plan.balanceBlocked && (!row.plan.isSystemTask || isLotSystemPlanTaskType(getPlanTaskType(row.plan))) ? (
                  <button
                    type="button"
                    onClick={() => handleRestart(row.plan.id)}
                    title={t("regularInvest.client.status.restartHint")}
                    className="shrink-0 rounded px-1 py-0.5 text-[10px] font-medium text-indigo-600 hover:bg-indigo-50"
                  >
                    {t("regularInvest.client.status.restart")}
                  </button>
                ) : null}
              </span>
            );
          }
          return planOnly(row, (plan) => (
            <span className="tabular-nums text-slate-500">
              {t("regularInvest.client.executedSummary", { count: plan.executedCount || 0, amount: (plan.executedAmount || 0).toFixed(2) })}
            </span>
          ));
        },
      }))
    );
  }, [t, handleRestart]);

  function renderPlanActions(plan: RegularInvestPlanView) {
    // 存款/债券三动作系统计划（deposit_* / bond_*）都放开编辑（周期/金额/下一执行日），
    // 编辑后写 manualOverride 使手动值永久生效；房贷账单仍只读。
    const planTaskType = getPlanTaskType(plan);
    const isLotSystemPlan = isLotSystemPlanTaskType(planTaskType);
    if (plan.isSystemTask && !isLotSystemPlan) {
      return (
        <>
          <span className="inline-flex h-6 items-center rounded border border-slate-200 bg-slate-50 px-1.5 text-[10px] text-slate-400" title={t("regularInvest.client.systemTask.title")}>
            {t("regularInvest.client.systemTask.short")}
          </span>
          <button onClick={() => handleDelete(plan.id)} title={t("common.delete")} className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-slate-200 bg-white hover:border-red-200 hover:bg-red-50`}>
            <Trash2 className="h-3 w-3 text-red-500" />
          </button>
        </>
      );
    }
    // 存款/债券三动作系统计划：可编辑（周期/金额/下一执行日）+ 删除，但不提供
    // 暂停/停止/立即执行（存单驱动，暂停会被存单条款自愈恢复）。
    if (plan.isSystemTask && isLotSystemPlan) {
      return (
        <>
          <span className="inline-flex h-6 items-center rounded border border-slate-200 bg-slate-50 px-1.5 text-[10px] text-slate-400" title={t("regularInvest.client.systemTask.title")}>
            {t("regularInvest.client.systemTask.short")}
          </span>
          <button onClick={() => { setEditPlan(plan); setEditOpen(true); }} title={t("regularInvest.client.action.edit")} className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-slate-200 bg-white hover:border-blue-200 hover:bg-blue-50`}>
            <Pencil className="h-3 w-3 text-blue-600" />
          </button>
          <button onClick={() => handleDelete(plan.id)} title={t("common.delete")} className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-slate-200 bg-white hover:border-red-200 hover:bg-red-50`}>
            <Trash2 className="h-3 w-3 text-red-500" />
          </button>
        </>
      );
    }
    // Auto-debit loan plans are user plans (auto_debit), editable and deletable;
    // the delete flow checks whether the loan still exists and warns that the
    // loan and its repayment schedule go away with the plan (records are kept).
    return (
      <>
        {plan.status === "active" && (
          <>
            <button
              onClick={() => handleBatchExecute(plan.id)}
              disabled={executionBusy}
              title={t("regularInvest.client.execute.title")}
              className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-slate-200 bg-white hover:border-purple-200 hover:bg-purple-50 disabled:cursor-not-allowed disabled:opacity-40`}
            >
              <RefreshCw className={`h-3 w-3 text-purple-600 ${executionBusy && runningExecution?.planId === plan.id ? "animate-spin" : ""}`} />
            </button>
            <button onClick={() => handleAction(plan.id, "pause")} title={t("fundShell.plan.pause")} className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-slate-200 bg-white hover:border-yellow-200 hover:bg-yellow-50`}>
              <Pause className="h-3 w-3 text-yellow-600" />
            </button>
            <button onClick={() => handleAction(plan.id, "stop")} title={t("regularInvest.client.action.stop")} className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-slate-200 bg-white hover:border-red-200 hover:bg-red-50`}>
              <Square className="h-3 w-3 text-red-600" />
            </button>
          </>
        )}
        {plan.status === "paused" && (
          <button onClick={() => handleAction(plan.id, "resume")} title={t("fundShell.plan.resume")} className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-slate-200 bg-white hover:border-green-200 hover:bg-green-50`}>
            <Play className="h-3 w-3 text-green-600" />
          </button>
        )}
        <button onClick={() => { setEditPlan(plan); setEditOpen(true); }} title={t("regularInvest.client.action.edit")} className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-slate-200 bg-white hover:border-blue-200 hover:bg-blue-50`}>
          <Pencil className="h-3 w-3 text-blue-600" />
        </button>
        <button onClick={() => handleDelete(plan.id)} title={t("common.delete")} className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-slate-200 bg-white hover:border-red-200 hover:bg-red-50`}>
          <Trash2 className="h-3 w-3 text-red-500" />
        </button>
      </>
    );
  }

  return (
    <>
      <div className="flex h-full w-full">
        <div className="flex min-w-0 flex-1 flex-col bg-slate-50">
          <header className="shrink-0 border-b border-slate-200 bg-gradient-to-b from-slate-100 to-slate-50">
            <div className="flex h-12 items-center justify-end gap-2 border-b border-slate-200 bg-white px-4">
              <RegularInvestForm
                accountId={investmentAccounts[0]?.id ?? ""}
                investmentAccounts={investmentAccounts}
                metalAccounts={metalAccounts}
                cashAccounts={cashAccounts}
                loanAccounts={loanAccounts}
                transferTargetAccounts={transferTargetAccounts}
                ordinaryAccounts={ordinaryAccounts}
                insuranceProductOptions={insuranceProductOptions}
                investmentAccountSSOptions={investmentAccountSSOptions}
                cashAccountSSOptions={cashAccountSSOptions}
                transferTargetAccountSSOptions={transferTargetAccountSSOptions}
                ordinaryAccountSSOptions={ordinaryAccountSSOptions}
                incomeCategoryOptions={incomeCategoryOptions}
                expenseCategoryOptions={expenseCategoryOptions}
                nestedFieldData={nestedFieldData}
                showTriggerButton={false}
                open={showCreateForm}
                onOpenChange={setShowCreateForm}
                apiAction={apiCreateAction}
              />
              <UnifiedEntryLauncher
                defaultAction="regular-task"
                context={{
                  defaultAccountId: investmentAccounts[0]?.id ?? "",
                  defaultCashAccountId: cashAccounts[0]?.id ?? "",
                  defaultScheduledTaskType: "fund_regular_invest",
                }}
                actions={[
                  {
                    key: "loan",
                    label: t("entry.kind.loan"),
                    children: [
                      { key: "loan", label: t("entry.kind.consumerLoan"), loanType: "consumer" },
                      { key: "loan", label: t("entry.kind.mortgageLoan"), loanType: "mortgage" },
                      { key: "loan", label: t("liabilityTx.loanMode.repayment"), mode: "repay_out" },
                    ],
                  },
                  { key: "regular-task", label: t("regularInvest.client.addPlan") },
                  { key: "transaction", label: t("entry.kind.transaction") },
                  { key: "advance", label: t("entry.kind.advance") },
                  { key: "transfer", label: t("entry.kind.transfer") },
                  {
                    key: "fx",
                    label: t("entry.kind.fxGroup"),
                    children: [
                      { key: "fx", label: t("entry.kind.fx") },
                      { key: "fx-sell", label: t("entry.kind.fxSell") },
                    ],
                  },
                  { key: "investment", label: t("entry.kind.investment") },
                  { key: "stock", label: t("entry.kind.stock") },
                  { key: "stock-transfer", label: t("entry.kind.stockTransfer") },
                  { key: "property", label: t("entry.kind.property") },
                  { key: "metal", label: t("entry.kind.metal") },
                  { key: "wealth", label: t("entry.kind.wealth") },
                  // 逆回购只在股票视图录入（本页没有逆回购窗口，避免出现点不动的菜单项）。
                  { key: "bond", label: t("bondForm.title.create") },
                  { key: "deposit", label: t("entry.kind.deposit") },
                  { key: "insurance", label: t("entry.kind.insurance") },
                  { key: "settlement", label: t("entry.kind.settlement"), disabled: cashAccounts.length === 0 },
                ]}
              />
              <DepositEntryHost createAction={createTransaction} editAction={editInvestment} />
              <BondEntryHost createAction={createTransaction} editAction={editInvestment} />
            </div>
          </header>

          {/* FT 结构：页签条是**流内**元素（`FOLDER_TAB_STRIP`，高 = 页签内容，底边 = 卡片上缘）；
              非活动页签（z-10）靠 `self-stretch` 撑到条底，底边直角、无下边框，由卡片那 1px
              上边框切断 —— 仍是「从卡片后面探出的标签」剪影，且任何卡片高度都不会伸出卡片
              （2026-10-25 用户要求「标签高度写死」；此前条是 `bottom-0` 铺满容器，靠卡片盖住
              往下的部分，容器比卡片高时就会露出灰底假页签）。容器这里**不给 `pt-10`**：
              流内页签条自己顶出卡片位置（见 FolderTabs 文件头第 1、2 条）。 */}
          {/* 列表与执行记录用可拖拽分隔条分成上下两格（与基金持仓/交易明细同款）：
              选中某条计划 → 下格出现该计划的执行记录；未选中 → 上格独占整块。 */}
          <ResizableVerticalSplit
            storageKey="mmh:regular-invest:split-height"
            hasLowerPane={sourceTab !== "installment" && !!selectedPlan}
            defaultUpperHeight={360}
            stackOnMobile
          >
          <div className="relative flex h-full min-h-0 flex-col overflow-hidden">
            {/* 页签组的 stretch 变体本身带 `flex-1 basis-0`，条撑满 left-0 right-0 后两个页签会各占半屏，
                所以逐个追加 `flex-none!` 把宽度收回到「文字 + px-4」（Tailwind v4 的 important 是后缀）。
                宽度下限由 `FolderTabRuler` 的四字探针托住。条上现在**只有页签**：
                筛选、汇总、隐藏已结束、执行全部都在卡片内的工具栏（见下方 `data-advanced-table-toolbar`）。 */}
            <div className={FOLDER_TAB_STRIP}>
              {PLAN_SOURCE_TABS.map((tab, index) => {
                const active = tab.id === sourceTab;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => handleSourceTabChange(tab.id)}
                    className={`${folderTabClass(
                      active,
                      index === PLAN_SOURCE_TABS.length - 1,
                      "stretch",
                      index === 0,
                      folderTabNeighbors(PLAN_SOURCE_TAB_ORDER, tab.id, sourceTab),
                    )} flex-none!`}
                  >
                    <span className="relative block overflow-hidden text-ellipsis whitespace-nowrap">
                      <FolderTabRuler labels={PLAN_SOURCE_TABS.map((item) => t(item.labelKey))} />
                      {t(tab.labelKey)}
                    </span>
                  </button>
                );
              })}
            </div>
            {/* 内容板沿用 FT 规范：外壳不再手写 rounded-xl / border-slate-300 / #fbfaf7 / 阴影，
                直接挂 `.ft-card-surface`（+ `-fill` 撑满窗格，里面是 fillHeight 表格 + 详情面板）。
                表格的留白与框线都由这一层给（globals.css 的 `.ft-card-surface:has(table)` 的
                `padding: 12px 0` + `.advanced-table-header` / `.advanced-table-viewport` 的上下横线，
                2026-10-31 用户：「卡片纸上画了个表格」→「表格外框呢」→「左右不留空，上下留」），
                即表格左右铺满卡片宽度、上下各留 12px；这里**不要**再包 `p-*` / `border`。
                卡片第一层是工具栏（筛选 + 标题/汇总/执行全部），第二层才是表头 —— 工具栏挂
                `data-advanced-table-toolbar`，按 globals.css 的 FT 规范取卡片底色、四边 10px、
                并让卡片 `:has(table)` 的 12px 顶留白失效，于是页签 ≡ 工具栏 ≡ 表头同色相连。 */}
            <div className="ft-card-surface ft-card-surface-fill">
              {/* 卡片内工具栏（2026-11-15 用户要求：把「全部类型 / 全部账户」两个筛选框和右侧的
                  「计划任务 共 N 个计划…」汇总、「待执行」「执行全部」从页签条那一行挪到卡片里、
                  表头上面）。页签条现在只承载页签，整行控件不再跟页签抢同一根横条。
                  2026-11-15 追加：「全部类型 / 全部账户」跟着靠右 —— 整条工具栏 `justify-end`，
                  筛选与汇总、按钮连成一串贴卡片右边缘（不再一左一右分居两端）。 */}
              {/* 单行：整条工具栏不换行，靠 `ml-auto` 贴右（不用 `justify-end`，溢出时
                  左侧内容会滚不到）；空间不够时由汇总文字就地省略，筛选与按钮始终可见。 */}
              <div data-advanced-table-toolbar className="flex shrink-0 items-center gap-x-3">
                {/* 分期页签的行不是 RegularInvestPlan，类型/账户筛选对它没有意义，整组隐藏。 */}
                {sourceTab !== "installment" && (
                  <div className="ml-auto flex shrink-0 items-center gap-1.5 [&>div>button]:h-7">
                    <MultiSelectFilterDropdown
                      options={SCHEDULED_TASK_TYPES}
                      selectedValues={selectedTypes}
                      onChange={setSelectedTypes}
                      labelFor={(value) => getTaskTypeLabel(value as ScheduledTaskType, t)}
                      allLabel={t("regularInvest.client.filter.allTypes")}
                      selectedSummaryLabel={(first, count) => t("regularInvest.client.filter.selectedSummary", { first, count })}
                      clearLabel={t("statistics.clearSelection")}
                      emptyLabel={t("table.empty")}
                    />
                    <MultiSelectFilterDropdown
                      options={accountFilterOptions.map((option) => option.id)}
                      selectedValues={selectedAccountIds}
                      onChange={setSelectedAccountIds}
                      labelFor={(id) => accountFilterOptions.find((option) => option.id === id)?.name ?? id}
                      allLabel={t("regularInvest.client.filter.allAccount")}
                      selectedSummaryLabel={(first, count) => t("regularInvest.client.filter.selectedSummary", { first, count })}
                      clearLabel={t("statistics.clearSelection")}
                      emptyLabel={t("table.empty")}
                      groups={accountFilterGroups}
                    />
                  </div>
                )}
                <div className="flex min-w-0 flex-wrap items-center gap-3">
                  <div className="flex min-w-0 items-center gap-2.5 text-sm">
                    <span className="whitespace-nowrap font-semibold text-slate-800">{t("nav.scheduledTasks")}</span>
                    {sourceTab === "installment" ? (
                      <span className="whitespace-nowrap text-xs text-slate-500">
                        {t("regularInvest.client.installment.summary", {
                          count: installmentPlans.filter((plan) => !plan.completed).length,
                          amount: installmentPlans
                            .filter((plan) => !plan.completed)
                            .reduce((sum, plan) => sum + plan.remainingPayment, 0)
                            .toFixed(2),
                        })}
                      </span>
                    ) : (
                      <>
                        <span className="whitespace-nowrap text-xs text-slate-500">
                          {t("regularInvest.client.toolbarSummary", { total: filteredPlans.length, active: filteredPlans.filter((plan) => plan.status === "active").length })}
                        </span>
                        {overduePlans.length > 0 ? (
                          <button
                            type="button"
                            onClick={toggleOverdueFilter}
                            aria-pressed={onlyOverdue}
                            title={t("regularInvest.client.overdueFilterHint")}
                            className={`cursor-pointer whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium transition-colors ${
                              onlyOverdue
                                ? "bg-orange-500 text-white hover:bg-orange-600"
                                : "bg-orange-50 text-orange-600 hover:bg-orange-100"
                            }`}
                          >
                            {t("regularInvest.client.overdue", { count: overduePlans.length })}
                          </button>
                        ) : null}
                        {sourceTab === "system" ? (
                          <span className="whitespace-nowrap rounded-full bg-slate-100 px-2 py-0.5 text-xs text-slate-500">
                            {t("regularInvest.client.sourceTab.systemHint")}
                          </span>
                        ) : null}
                      </>
                    )}
                  </div>
                  {sourceTab !== "installment" && (
                    <label className="flex shrink-0 cursor-pointer select-none items-center gap-1.5 whitespace-nowrap text-xs text-slate-500">
                      <input type="checkbox" checked={!showEnded} onChange={(e) => setShowEnded(!e.target.checked)} className="h-3.5 w-3.5 accent-blue-600" />
                      {t("regularInvest.client.hideEnded")}
                    </label>
                  )}
                  {sourceTab === "user" && (
                    <button
                      onClick={handleBatchExecuteAll}
                      disabled={executionBusy}
                      title={t("regularInvest.client.executeAll.title")}
                      className="flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-slate-200 bg-white px-2.5 text-xs text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${executionBusy && runningExecution?.mode === "all" ? "animate-spin" : ""}`} />{t("regularInvest.client.executeAll.short")}
                    </button>
                  )}
                </div>
              </div>
            <div className="min-h-0 flex-1 bg-[#fbfaf7]">
              {sourceTab === "installment" ? (
                // 只读：没有行点击、没有操作列 —— 分期的撤销与修改必须回到账单视图/原消费，
                // 否则会出现"在这里删掉一期，分期计划却还活着"的两头不一致。
                <AdvancedDataTable
                  storageKey="regular-invest:installment-table"
                  columns={installmentColumns}
                  rows={installmentPlans}
                  rowKey={(plan) => plan.id}
                  minTableWidth={INSTALLMENT_TABLE_MIN_WIDTH}
                  fillHeight
                  showFilters
                  sortable
                  emptyText={t("regularInvest.client.installment.empty")}
                  toolbarMode="none"
                />
              ) : (
                <AdvancedDataTable
                  storageKey="regular-invest:main-table"
                  columns={mainTableColumns}
                  rows={tableRows}
                  rowKey={(row) => row.kind === "group" ? row.key : row.plan.id}
                  minTableWidth={REGULAR_INVEST_MAIN_TABLE_MIN_WIDTH}
                  fillHeight
                  showFilters
                  sortable
                  filterRows={filterRegularInvestDisplayRows}
                  sortRows={sortRegularInvestDisplayRows}
                  emptyText={t("regularInvest.client.empty")}
                  onRowClick={(row) => {
                    if (row.kind === "plan") handleSelectPlan(row.plan);
                    else toggleGroupCollapsed(row.collapseKey);
                  }}
                  rowClassName={(row) => {
                    if (row.kind === "group") return "cursor-pointer bg-slate-50 hover:bg-slate-100";
                    return `cursor-pointer hover:bg-slate-50 ${selectedPlan?.id === row.plan.id ? "bg-blue-50" : ""}`;
                  }}
                  rowActions={(row) => row.kind === "plan" ? renderPlanActions(row.plan) : null}
                  rowActionsWidth={REGULAR_INVEST_ACTION_COLUMN_WIDTH}
                  rowActionsMinWidth={REGULAR_INVEST_ACTION_COLUMN_MIN_WIDTH}
                  toolbarMode="none"
                />
              )}
            </div>
            </div>
            </div>

            {sourceTab !== "installment" && selectedPlan && (
              <div className="panel-surface flex h-full min-h-0 flex-col overflow-hidden">
                <div className="flex h-10 shrink-0 items-center justify-between border-b border-slate-100 bg-white px-4">
                  <div className="flex min-w-0 items-center gap-3">
                    <div className="truncate text-xs font-semibold text-slate-700">
                      {getPlanTaskType(selectedPlan) === "loan_repayment"
                        ? getPlanDisplayName(selectedPlan)
                        : t("regularInvest.client.recordsTitle", { name: getPlanDisplayName(selectedPlan) })}
                    </div>
                    {getPlanTaskType(selectedPlan) === "loan_repayment" && (
                      <div className="flex shrink-0 items-center gap-0.5 rounded-md bg-slate-100 p-0.5 text-[11px]">
                        <button
                          onClick={() => setDetailTab("records")}
                          className={`rounded px-2 py-0.5 ${detailTab === "records" ? "bg-white font-medium text-slate-700 shadow-sm" : "text-slate-500 hover:text-slate-700"}`}
                        >
                          {t("regularInvest.client.detailTab.records")}
                        </button>
                        <button
                          onClick={() => setDetailTab("schedule")}
                          className={`rounded px-2 py-0.5 ${detailTab === "schedule" ? "bg-white font-medium text-slate-700 shadow-sm" : "text-slate-500 hover:text-slate-700"}`}
                        >
                          {t("regularInvest.client.detailTab.schedule")}
                        </button>
                      </div>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    {detailTab === "records" && selectedVisibleRecordIds.length > 0 && (
                      <>
                        <span className="text-xs text-slate-400">{t("table.selectedCount", { count: selectedVisibleRecordIds.length })}</span>
                        <button onClick={handleDeleteSelectedRecords} className="flex h-7 items-center gap-1 rounded border border-red-200 bg-red-50 px-2 text-xs text-red-600 hover:bg-red-100">
                          <Trash2 className="h-3.5 w-3.5" />{t("regularInvest.client.deleteRecords.deleteSelected")}
                        </button>
                      </>
                    )}
                    <button
                      onClick={() => { setSelectedPlan(null); setPlanRecords([]); setSelectedRecordIds(new Set()); }}
                      className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-slate-400 hover:bg-slate-100 hover:text-slate-600"
                      title={t("table.close")}
                      aria-label={t("table.close")}
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                </div>
                <div className="min-h-0 flex-1 overflow-auto">
                  {getPlanTaskType(selectedPlan) === "loan_repayment" && detailTab === "schedule" ? (
                    <LoanRepaymentSchedulePanel schedule={selectedPlan.repaymentSchedule ?? null} />
                  ) : recordsLoading ? (
                    <div className="px-4 py-6 text-center text-xs text-slate-400">{t("common.loading")}</div>
                  ) : planRecords.length === 0 ? (
                    <div className="px-4 py-6 text-center text-xs text-slate-400">{t("regularInvest.client.recordsEmpty")}</div>
                  ) : (
                    <table className="min-w-full text-xs">
                      <thead className="sticky top-0 bg-slate-100">
                        <tr>
                          <th className="w-8 px-3 py-1.5 text-left font-medium text-slate-600">
                            <input
                              type="checkbox"
                              checked={allVisibleRecordsSelected}
                              onChange={(event) => toggleAllRecordSelection(event.target.checked)}
                              className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600"
                            />
                          </th>
                          <th className="px-3 py-1.5 text-left font-medium text-slate-600">{t("regularInvest.client.recordsCol.execDate")}</th>
                          {getPlanTaskType(selectedPlan) === "fund_regular_invest" && (
                            <th className="px-3 py-1.5 text-left font-medium text-slate-600">{t("investForm.confirmDate")}</th>
                          )}
                          <th className="px-3 py-1.5 text-right font-medium text-slate-600">{t("stats.amount")}</th>
                          {getPlanTaskType(selectedPlan) === "fund_regular_invest" && (
                            <th className="px-3 py-1.5 text-right font-medium text-slate-600">{t("batchImport.template.fund.label.units")}</th>
                          )}
                          <th className="px-3 py-1.5 text-center font-medium text-slate-600">{t("depositShell.colStatus")}</th>
                          <th className="px-3 py-1.5 text-center font-medium text-slate-600">{t("detail.column.actions")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {planRecords.map((record) => {
                          const isConfirmed = record.fundUnits != null && Number(record.fundUnits) > 0;
                          return (
                            <tr key={record.id} className="border-b border-slate-100 bg-white">
                              <td className="px-3 py-1.5">
                                <input
                                  type="checkbox"
                                  checked={selectedRecordIds.has(String(record.id))}
                                  onChange={(event) => toggleRecordSelection(String(record.id), event.target.checked)}
                                  className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600"
                                />
                              </td>
                              <td className="px-3 py-1.5 tabular-nums text-slate-700">{formatDate(record.date)}</td>
                              {getPlanTaskType(selectedPlan) === "fund_regular_invest" && (
                                <td className="px-3 py-1.5 tabular-nums text-slate-500">{formatDate(record.fundConfirmDate)}</td>
                              )}
                              <td className="px-3 py-1.5 text-right tabular-nums text-slate-700">{(Math.abs(Number(record.amount)) || 0).toFixed(2)}</td>
                              {getPlanTaskType(selectedPlan) === "fund_regular_invest" && (
                                <td className="px-3 py-1.5 text-right tabular-nums text-slate-700">{isConfirmed ? Number(record.fundUnits).toFixed(2) : "-"}</td>
                              )}
                              <td className="px-3 py-1.5 text-center">
                                {getPlanTaskType(selectedPlan) === "fund_regular_invest"
                                  ? (isConfirmed ? <span className="text-emerald-600">{t("regularInvest.client.recordsCol.confirmed")}</span> : <span className="text-amber-600">{t("fundShell.status.pending")}</span>)
                                  : <span className="text-emerald-600">{t("regularInvest.client.recordsCol.executed")}</span>}
                              </td>
                              <td className="px-3 py-1.5 text-center">
                                <div className="flex items-center justify-center gap-1">
                                  <button onClick={(e) => { e.stopPropagation(); openEditRecord(record); }} title={t("regularInvest.client.recordsCol.editDate")} className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-slate-200 bg-white hover:border-blue-200 hover:bg-blue-50`}>
                                    <Pencil className="h-3 w-3 text-blue-600" />
                                  </button>
                                  <button onClick={(e) => { e.stopPropagation(); handleDeleteRecord(record.id); }} title={t("common.delete")} className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-slate-200 bg-white hover:border-red-200 hover:bg-red-50`}>
                                    <Trash2 className="h-3 w-3 text-red-500" />
                                  </button>
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  )}
                </div>
              </div>
            )}
          </ResizableVerticalSplit>
        </div>
      </div>

      <RegularInvestForm
        mode="edit"
        editData={editPlan ? {
          id: editPlan.id,
          taskType: getPlanTaskType(editPlan),
          taskInsuranceProductId: editPlan.taskInsuranceProductId ?? null,
          taskMetalTypeId: editPlan.taskMetalTypeId ?? null,
          taskMetalTypeName: editPlan.taskMetalTypeName ?? null,
          taskMetalUnitId: editPlan.taskMetalUnitId ?? null,
          taskMetalUnitName: editPlan.taskMetalUnitName ?? null,
          taskCategoryId: editPlan.taskCategoryId ?? null,
          taskCategoryName: editPlan.taskCategoryName ?? null,
          taskNote: editPlan.taskNote ?? null,
          accountId: editPlan.accountId || "",
          fundCode: editPlan.fundCode || "",
          fundName: editPlan.fundName || null,
          planName: editPlan.planName ?? null,
          taskTitle: editPlan.taskTitle ?? null,
          taskSystemSource: editPlan.taskSystemSource ?? null,
          amount: editPlan.amount,
          intervalUnit: editPlan.intervalUnit || "month",
          intervalValue: editPlan.intervalValue || 1,
          executionDay: editPlan.executionDay ?? null,
          secondaryExecutionDay: editPlan.secondaryExecutionDay ?? null,
          startDate: toDateInput(editPlan.startDate) || todayInput(),
          nextRunDate: toDateInput(editPlan.nextRunDate) || null,
          lastRunDate: toDateInput(editPlan.lastRunDate) || null,
          endDate: toDateInput(editPlan.endDate) || null,
          totalRuns: editPlan.totalRuns ?? null,
          executedRuns: editPlan.executedRuns ?? null,
          cashAccountId: editPlan.cashAccountId ?? null,
          feeRate: editPlan.feeRate ?? null,
          confirmDays: null,
          arrivalDays: null,
          annualRate: editPlan.taskAnnualRate ?? null,
          repaymentMethod: editPlan.taskRepaymentMethod ?? null,
          repaymentIntervalMonths: editPlan.taskRepaymentIntervalMonths ?? null,
          taskLoanPlanRole: editPlan.taskLoanPlanRole ?? null,
          skipPendingPreceding: editPlan.skipPendingPreceding ?? true,
        } : undefined}
        accountId={editPlan?.accountId ?? investmentAccounts[0]?.id ?? ""}
        editAccountLabel={editPlan ? (editPlan.accountLabel || editPlan.accountName || undefined) : undefined}
        repaymentSchedule={editPlan?.repaymentSchedule ?? null}
        investmentAccounts={investmentAccounts}
        metalAccounts={metalAccounts}
        cashAccounts={cashAccounts}
        loanAccounts={loanAccounts}
        transferTargetAccounts={transferTargetAccounts}
        ordinaryAccounts={ordinaryAccounts}
        insuranceProductOptions={insuranceProductOptions}
        investmentAccountSSOptions={investmentAccountSSOptions}
        cashAccountSSOptions={cashAccountSSOptions}
        transferTargetAccountSSOptions={transferTargetAccountSSOptions}
        ordinaryAccountSSOptions={ordinaryAccountSSOptions}
        incomeCategoryOptions={incomeCategoryOptions}
        expenseCategoryOptions={expenseCategoryOptions}
        nestedFieldData={nestedFieldData}
        showTriggerButton={false}
        open={editOpen}
        onOpenChange={(open) => { setEditOpen(open); if (!open) setEditPlan(null); }}
        submitMethod="api"
        onSuccess={(savedPlan) => {
          if (savedPlan && typeof savedPlan === "object" && "id" in savedPlan) {
            const updatedPlan = enrichPlanFromApi(savedPlan);
            setPlans((prev) => prev.map((plan) => plan.id === updatedPlan.id ? updatedPlan : plan));
            setSelectedPlan((prev) => prev?.id === updatedPlan.id ? updatedPlan : prev);
          }
          setEditPlan(null);
        }}
      />

      <div className="hidden">
        <TransactionFormModal
          accounts={cashAccounts}
          transferAccounts={transferTargetAccounts}
          accountSSOptions={cashAccountSSOptions}
          transferAccountSSOptions={allAccountSSOptions}
          nestedFieldData={nestedFieldData}
          expenseCategories={expenseCategories}
          incomeCategories={incomeCategories}
          advanceCategories={advanceCategories}
          defaultAccountId={cashAccounts[0]?.id}
          action={transactionCreateAction}
          editAction={transactionEditAction}
          baseCurrency={baseCurrency}
        />
      </div>

      {deleteConfirm && (
        <ModalLayer className="fixed inset-0 flex items-center justify-center bg-black/35 p-4">
          <div className="w-full max-w-sm overflow-hidden rounded-xl border border-slate-200 bg-white shadow-lg">
            <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-4 py-3">
              <div className="text-sm font-semibold text-slate-800">{t("regularInvest.client.deleteDialog.title")}</div>
              <button
                onClick={() => setDeleteConfirm(null)}
                className="secondary-button inline-flex h-8 w-8 shrink-0 items-center justify-center px-0"
                title={t("table.close")}
                aria-label={t("table.close")}
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3 p-4">
              <div className="text-sm text-slate-700">{t("regularInvest.client.deleteDialog.confirm", { name: deleteConfirm.planName })}</div>
              <div className="space-y-2">
                <button onClick={() => executeDelete(deleteConfirm.planId, "all")} className="h-9 w-full rounded-md bg-red-600 text-sm text-white hover:bg-red-700">
                  {t("regularInvest.client.deleteDialog.deletePlanAndRecords")}
                </button>
                <button onClick={() => executeDelete(deleteConfirm.planId, "plan")} className="h-9 w-full rounded-md border border-amber-200 bg-amber-50 text-sm text-amber-700 hover:bg-amber-100">
                  {t("regularInvest.client.deleteDialog.deletePlanOnly")}
                </button>
                <button onClick={() => executeDelete(deleteConfirm.planId, "records")} className="h-9 w-full rounded-md border border-red-200 bg-red-50 text-sm text-red-600 hover:bg-red-100">
                  {t("regularInvest.client.deleteDialog.deleteRecordsOnly")}
                </button>
              </div>
            </div>
          </div>
        </ModalLayer>
      )}

      {editingRecord && (
        <ModalLayer className="fixed inset-0 flex items-center justify-center bg-black/35 p-4">
          <div className="w-full max-w-sm overflow-hidden rounded-xl border border-slate-200 bg-white shadow-lg">
            <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-4 py-3">
              <div className="text-sm font-semibold text-slate-800">{t("regularInvest.client.editDateDialog.title")}</div>
              <button
                onClick={() => setEditingRecord(null)}
                className="secondary-button inline-flex h-8 w-8 shrink-0 items-center justify-center px-0"
                title={t("table.close")}
                aria-label={t("table.close")}
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3 p-4">
              <div className="space-y-1">
                <div className="text-xs font-medium text-slate-600">{t("investForm.applyDate")}</div>
                <DateStepper
                  value={editingRecord.date}
                  onChange={(newDate) => {
                    setEditingRecord((record: any) => ({ ...record, date: newDate, fundConfirmDate: fundConfirmDate(newDate, editingRecord.confirmDays) }));
                  }}
                  className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none"
                />
                <div className="text-xs text-slate-400">{t("regularInvest.client.editDateDialog.applyHint", { days: editingRecord.confirmDays })}</div>
              </div>
              <div className="space-y-1">
                <div className="text-xs font-medium text-slate-600">{t("investForm.confirmDate")}</div>
                <DateStepper
                  value={editingRecord.fundConfirmDate}
                  onChange={(value) => setEditingRecord((record: any) => ({ ...record, fundConfirmDate: value }))}
                  className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none"
                />
                <div className="text-xs text-slate-400">{t("regularInvest.client.editDateDialog.confirmHint")}</div>
              </div>
              <div className="flex justify-end gap-2 pt-1">
                <button onClick={handleSaveRecord} className="h-9 rounded-md bg-blue-600 px-4 text-sm text-white hover:bg-blue-700">{t("common.save")}</button>
              </div>
            </div>
          </div>
        </ModalLayer>
      )}
    </>
  );
}
