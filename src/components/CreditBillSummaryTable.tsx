"use client";

import { canRefreshCurrentRoute, replaceCurrentRouteUrl } from "@/lib/client/route-url-sync";
import { ModalLayer } from "@/components/ModalLayer";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { CalendarClock, CalendarDays, ChevronDown, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, ChevronUp, RefreshCw, X } from "lucide-react";
import { AdvancedDataTable, type AdvancedDataTableColumn } from "@/components/AdvancedDataTable";
import { CalcInput } from "@/components/CalcInput";
import { DateStepper } from "@/components/DateStepper";
import { useIsMobileDevice } from "@/components/DeviceKindProvider";
import { MobileRecordCards } from "@/components/mobile/MobileRecordCards";
import { CreditCardBillingDaySettingsDialog } from "@/components/CreditCardBillingDaySettingsDialog";
import { SimpleModal } from "@/components/SimpleModal";
import { currentBillingDayFromRules, type CreditBillingDayRuleView } from "@/lib/credit/billing-day-rules";
import EditBillAmount from "@/components/EditBillAmount";
import { HANDSET_HIDDEN_CLASS, ViewExcelImportMenuButton, exportRowsToXlsx } from "@/components/ViewExcelImportMenuButton";
import { formatCurrencyMoney, formatMoney, formatMoneyYuan } from "@/lib/format";
import {
  buildCreditCardInstallmentSchedule,
  summarizeCreditCardInstallments,
  type CreditCardInstallmentRateType,
} from "@/lib/credit/installment";
import { creditBillUnpaidAmount, isCreditBillSettled, type BillingDayTxPeriod } from "@/lib/credit/billing";
import { detailExportHeader } from "@/lib/detail-export-rows";
import {
  setCreditBillHideSettledPreference,
  setCreditBillHideZeroPreference,
} from "@/lib/client/appPreferences";
import { CREDIT_BILL_DETAIL_SELECTION_EVENT } from "@/lib/client/creditBillDetailSelection";
import { dispatchFinanceDataChanged, FINANCE_DATA_CHANGED_EVENT } from "@/lib/client/refresh";
import { useI18n } from "@/lib/i18n";

export type { CreditBillingDayRuleView } from "@/lib/credit/billing-day-rules";

export type CreditBillCurrencyPart = {
  currency: string;
  /** 原币本期应还金额。 */
  amount: number;
  /** 该币种本账期的流出/流入（无 override 时按流水聚合；对账单导入的覆盖记录无此明细）。 */
  outflow?: number | null;
  inflow?: number | null;
  /** 下一期同币种流入（原币）：用于判断本期外币账单是否已还。 */
  nextCycleInflow?: number | null;
  /**
   * 本期流出/流入对应的**实际人民币金额**：跨币种还款行记的是用户实付的转出币种
   * 数字（如 9840 付 ¥209.10 换 $30.33 入账），不是「原币 × 展示汇率」。缺省时
   * 前端回退到 inflow × exchangeRate。
   */
  outflowCny?: number | null;
  inflowCny?: number | null;
  exchangeRate: number | null;
  rateDate: string | null;
  /** 折人民币金额（缺汇率时为 0）。 */
  convertedAmount: number;
  previousBalance: number | null;
  paidAmount: number | null;
  newCharges: number | null;
  adjustments: number | null;
  interest: number | null;
  hasOverride: boolean;
};

export type CreditBillForeignBill = {
  parts: CreditBillCurrencyPart[];
  totalConverted: number;
};

export type CreditBillSummaryRow = {
  month: string;
  periodStart: string;
  periodEnd: string;
  dueDate: string;
  periodLabel: string;
  dueLabel: string;
  expenseAbs: number;
  income: number;
  paid: number;
  /** 人民币账单金额（不含外币折算）。 */
  cnyEffectiveBill?: number;
  /** 总账单金额：人民币账单 + 外币账单折人民币。 */
  effectiveBill: number;
  /** 该期外币账单明细；没有外币账单时为 null。 */
  foreignBill?: CreditBillForeignBill | null;
  /** 人民币账单覆盖记录里的账务摘要数字（导入时写入）。 */
  cnySummary?: {
    previousBalance: number | null;
    paidAmount: number | null;
    newCharges: number | null;
    adjustments: number | null;
    interest: number | null;
  } | null;
  isCurrentCycle: boolean;
  hasOverride: boolean;
  statementInstallmentPrincipal: number | null;
};

/** 展开账单行后插入表格的子行：每币种一行，账单列显示币种名而不是月份。 */
export type CreditBillBreakdownRow = {
  __breakdown: true;
  key: string;
  parentMonth: string;
  currency: string;
  currencyLabel: string;
  isBaseCurrency: boolean;
  /** 该币种本期账单金额（与 CreditCardCycle.effectiveBill 同号，欠款为正）。 */
  amount: number;
  /** 该币种本期流出/流入（原币金额）；未知时为 null。 */
  outflow: number | null;
  inflow: number | null;
  /** 下一期同币种流入（原币）：用于逐币种判断本期账单是否已还。 */
  nextCycleInflow?: number | null;
  hasOverride: boolean;
  exchangeRate: number | null;
  rateDate: string | null;
  convertedAmount: number | null;
  summary: {
    previousBalance: number | null;
    paidAmount: number | null;
    newCharges: number | null;
    adjustments: number | null;
    interest: number | null;
  } | null;
  /** 展开时挂靠的汇总行：周期/流出/流入/本期金额/还款日/状态与它一致。 */
  parentRow: CreditBillSummaryRow;
  isCurrentCycle: boolean;
};

type CreditBillTableRow = CreditBillSummaryRow | CreditBillBreakdownRow;

function isCreditBillBreakdownRow(row: CreditBillTableRow): row is CreditBillBreakdownRow {
  return "__breakdown" in row && row.__breakdown === true;
}

function currencyShortLabel(currency: string, t: (key: string, params?: Record<string, string | number>) => string) {
  const code = currency.toUpperCase();
  const key = `entityForm.currency.${code.toLowerCase()}`;
  const label = t(key);
  const text = label === key ? code : label;
  return text.replace(new RegExp(`\\s*${code}$`, "i"), "").trim() || code;
}

type CreditBillSummaryTableProps = {
  accountId: string;
  accountName: string;
  /** 导出/导入模板里的账户写法（所有人·机构·尾号/名称·类型）。 */
  accountExportLabel?: string;
  billingDayTxPeriod?: BillingDayTxPeriod | null;
  billingDayRules?: CreditBillingDayRuleView[];
  rows: CreditBillSummaryRow[];
  initialPage: number;
  pageSize: number;
  selectedBillMonth: string;
  activeStatementMonth: string;
  settledBillMonth: string;
  hideZeroBills: boolean;
  hideSettledBills: boolean;
  className?: string;
  fillHeight?: boolean;
};

function clampPage(page: number, totalPages: number) {
  return Math.min(Math.max(1, Math.floor(page) || 1), totalPages);
}

function pageButtonClass(enabled: boolean, tone: "muted" | "normal" = "normal") {
  if (!enabled) {
    return "h-6 px-1 rounded border border-slate-100 bg-slate-50 text-slate-300 text-xs cursor-not-allowed inline-flex items-center justify-center";
  }
  const color = tone === "muted" ? "text-slate-500" : "text-slate-600";
  return `h-6 px-1 rounded border border-slate-200 bg-white ${color} text-xs hover:bg-slate-50 inline-flex items-center justify-center`;
}

function statementMonthFromDateText(dateText: string, rows: CreditBillSummaryRow[]) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateText)) return "";
  return rows.find((row) => row.periodStart <= dateText && dateText <= row.periodEnd)?.month ?? "";
}

// 分期预览表固定占位 6 行（不足补空行），避免输入金额/改期数时表格频繁出现、消失导致布局跳动。
const INSTALLMENT_PREVIEW_ROW_TARGET = 6;

function installmentAvailableAmount(row: CreditBillSummaryRow | null | undefined) {
  return row ? creditBillUnpaidAmount(row) : 0;
}

function safeFileNamePart(value: string, t: (key: string, params?: Record<string, string | number>) => string) {
  return value.replace(/[\\/:*?"<>|]+/g, "_").trim() || t("creditBillSummary.defaultFileAccount");
}

function creditBillStatusLabel(row: CreditBillSummaryRow, t: (key: string, params?: Record<string, string | number>) => string) {
  if (isCreditBillSettled(row)) return t("creditBill.settled");
  if (row.isCurrentCycle) return t("creditBill.currentCycle");
  if (row.effectiveBill < 0) return t("creditBillSummary.status.overpaid");
  if (row.effectiveBill > 0) return t("creditBillSummary.status.pending");
  return "-";
}

export function CreditBillSummaryTable({
  accountId,
  accountName,
  accountExportLabel,
  billingDayTxPeriod,
  billingDayRules,
  rows,
  initialPage,
  pageSize,
  selectedBillMonth,
  activeStatementMonth,
  settledBillMonth,
  hideZeroBills,
  hideSettledBills,
  className,
  fillHeight = false,
}: CreditBillSummaryTableProps) {
  const router = useRouter();
  const { t } = useI18n();
  const [localRows, setLocalRows] = useState(rows);
  const [localSelectedBillMonth, setLocalSelectedBillMonth] = useState(selectedBillMonth);
  const [localSelectedBillCurrency, setLocalSelectedBillCurrency] = useState("");
  const [expandedMonth, setExpandedMonth] = useState("");
  const lastExpandedMonthRef = useRef("");
  const [billingDaySettingsOpen, setBillingDaySettingsOpen] = useState(false);
  const [billingDayRulesLocal, setBillingDayRulesLocal] = useState<CreditBillingDayRuleView[]>(billingDayRules ?? []);
  const [installmentOpen, setInstallmentOpen] = useState(false);
  const [installmentForm, setInstallmentForm] = useState({
    amount: "",
    date: "",
    firstPaymentDate: "",
    totalRuns: "12",
    rateType: "period_fee" as CreditCardInstallmentRateType,
    rate: "0",
  });
  const [installmentSaving, setInstallmentSaving] = useState(false);
  const [installmentError, setInstallmentError] = useState("");
  const [exportOpen, setExportOpen] = useState(false);
  const [fxModal, setFxModal] = useState<{
    month: string;
    items: Array<{
      currency: string;
      currencyLabel: string;
      exchangeRate: number | null;
      rateDate: string | null;
      convertedAmount: number;
    }>;
  } | null>(null);
  const [exportStartMonth, setExportStartMonth] = useState("");
  const [exportEndMonth, setExportEndMonth] = useState("");
  const [exportError, setExportError] = useState("");
  const [exportBusy, setExportBusy] = useState(false);
  const [recalcBusy, setRecalcBusy] = useState(false);
  const [recalcError, setRecalcError] = useState("");
  // 「隐藏已还 / 隐藏空账单」是纯表格展示开关：本地先落状态，再单独重取汇总行，
  // 不走 router.replace（那会重跑整个服务端页面，看起来就是整页刷新）。
  const [hideZeroBillsLocal, setHideZeroBillsLocal] = useState(hideZeroBills);
  const [hideSettledBillsLocal, setHideSettledBillsLocal] = useState(hideSettledBills);
  const [displayFilterBusy, setDisplayFilterBusy] = useState<"zero" | "settled" | null>(null);
  const summaryRefreshSeqRef = useRef(0);
  const totalPages = Math.max(1, Math.ceil(localRows.length / pageSize));
  const [page, setPage] = useState(() => clampPage(initialPage, totalPages));
  const safePage = clampPage(page, totalPages);
  const effectiveBillingDay = useMemo(
    () => currentBillingDayFromRules(billingDayRulesLocal, null),
    [billingDayRulesLocal],
  );

  useEffect(() => {
    setLocalRows(rows);
  }, [rows]);

  useEffect(() => {
    setHideZeroBillsLocal(hideZeroBills);
  }, [hideZeroBills]);

  useEffect(() => {
    setHideSettledBillsLocal(hideSettledBills);
  }, [hideSettledBills]);

  useEffect(() => {
    setBillingDayRulesLocal(billingDayRules ?? []);
  }, [billingDayRules]);

  useEffect(() => {
    setLocalSelectedBillMonth(selectedBillMonth);
    setLocalSelectedBillCurrency("");
  }, [selectedBillMonth]);

  useEffect(() => {
    function handleBillOverrideChanged(event: Event) {
      const detail = (event as CustomEvent<{
        accountId?: string;
        statementMonth?: string;
        currency?: string;
        amount?: number;
        hasOverride?: boolean;
      }>).detail;
      if (!detail?.accountId || detail.accountId !== accountId || !detail.statementMonth) return;
      if (typeof detail.amount !== "number") return;
      // 外币覆盖的折算金额依赖汇率，交给 /api/v1/bill/summary 重取后统一刷新。
      if ((detail.currency ?? "CNY").toUpperCase() !== "CNY") return;
      const nextAmount = detail.amount;
      setLocalRows((prev) =>
        prev.map((row) =>
          row.month === detail.statementMonth
            ? {
                ...row,
                cnyEffectiveBill: nextAmount,
                effectiveBill: nextAmount + (row.foreignBill?.totalConverted ?? 0),
                hasOverride: detail.hasOverride ?? row.hasOverride,
              }
            : row,
        ),
      );
    }

    window.addEventListener("mmh:bill-override:changed", handleBillOverrideChanged as EventListener);
    return () => window.removeEventListener("mmh:bill-override:changed", handleBillOverrideChanged as EventListener);
  }, [accountId]);

  // 只跟随服务端页码重置；本地重取汇总行（表头显隐开关）不回到旧页码。
  // 行数变少导致页码越界由下面的 safePage 兜底。
  useEffect(() => {
    setPage(Math.max(1, Math.floor(initialPage) || 1));
  }, [initialPage]);

  useEffect(() => {
    const handleFinanceChange = (event: Event) => {
      const detail = (event as CustomEvent<{ reason?: string; accountIds?: string[] }>).detail;
      if (detail?.reason !== "account-credit-cycle-settings") return;
      if (detail.accountIds?.length && !detail.accountIds.includes(accountId)) return;
      if (canRefreshCurrentRoute()) router.refresh();
    };
    window.addEventListener(FINANCE_DATA_CHANGED_EVENT, handleFinanceChange);
    return () => window.removeEventListener(FINANCE_DATA_CHANGED_EVENT, handleFinanceChange);
  }, [accountId, router]);

  useEffect(() => {
    const handleBillOverrideChange = (event: Event) => {
      const detail = (event as CustomEvent<{ reason?: string; accountIds?: string[]; statementMonth?: string }>).detail;
      if (detail?.reason !== "bill-override" && detail?.reason !== "bill-override-reset") return;
      if (!detail.statementMonth) return;
      if (detail.accountIds?.length && !detail.accountIds.includes(accountId)) return;

      const url = new URL(window.location.href);
      const params = new URLSearchParams({
        accountId,
        billMonth: url.searchParams.get("billMonth") || "all",
        hideZeroBills: hideZeroBillsLocal ? "1" : "0",
        hideSettledBills: hideSettledBillsLocal ? "1" : "0",
      });
      const seq = ++summaryRefreshSeqRef.current;
      fetch(`/api/v1/bill/summary?${params.toString()}`, { cache: "no-store" })
        .then(async (response) => {
          const payload = await response.json().catch(() => null) as {
            ok?: boolean;
            error?: string;
            data?: { rows?: CreditBillSummaryRow[] };
          } | null;
          if (!response.ok || !payload?.ok) throw new Error(payload?.error ?? t("creditBill.readFailed"));
          if (seq !== summaryRefreshSeqRef.current || !Array.isArray(payload.data?.rows)) return;
          setLocalRows(payload.data.rows);
          const refreshedRow = payload.data.rows.find((row) => row.month === detail.statementMonth);
          if (refreshedRow) {
            window.dispatchEvent(
              new CustomEvent("mmh:bill-override:changed", {
                detail: {
                  accountId,
                  statementMonth: refreshedRow.month,
                  currency: "CNY",
                  amount: refreshedRow.cnyEffectiveBill ?? refreshedRow.effectiveBill,
                  hasOverride: refreshedRow.hasOverride,
                },
              }),
            );
          }
        })
        .catch((error) => {
          console.error("Refresh credit bill summary failed:", error);
        });
    };
    window.addEventListener(FINANCE_DATA_CHANGED_EVENT, handleBillOverrideChange as EventListener);
    return () => window.removeEventListener(FINANCE_DATA_CHANGED_EVENT, handleBillOverrideChange as EventListener);
  }, [accountId, hideSettledBillsLocal, hideZeroBillsLocal, t]);

  useEffect(() => {
    if (page === safePage) return;
    setPage(safePage);
  }, [page, safePage]);

  useEffect(() => {
    const url = new URL(window.location.href);
    url.searchParams.set("view", "bill");
    url.searchParams.set("billPage", String(safePage));
    replaceCurrentRouteUrl(`${url.pathname}${url.search}${url.hash}`);
  }, [safePage]);

  const pagedRows = useMemo(
    () => localRows.slice((safePage - 1) * pageSize, safePage * pageSize),
    [localRows, pageSize, safePage],
  );
  // 展开某期后，紧跟在父行下面插入各币种子行（人民币 + 每个外币各一行）；
  // 子行的「账单」列显示币种名，不再重复月份。
  const tableRows = useMemo<CreditBillTableRow[]>(() => {
    if (!expandedMonth) return pagedRows;
    const out: CreditBillTableRow[] = [];
    for (const row of pagedRows) {
      out.push(row);
      if (row.month !== expandedMonth) continue;
      const parts = row.foreignBill?.parts ?? [];
      if (parts.length === 0 && row.cnySummary == null) continue;
      out.push({
        __breakdown: true,
        key: `${row.month}:CNY`,
        parentMonth: row.month,
        parentRow: row,
        currency: "CNY",
        currencyLabel: currencyShortLabel("CNY", t),
        isBaseCurrency: true,
        amount: row.cnyEffectiveBill ?? row.effectiveBill,
        outflow: row.expenseAbs,
        inflow: row.income,
        hasOverride: row.hasOverride,
        exchangeRate: null,
        rateDate: null,
        convertedAmount: null,
        summary: row.cnySummary ?? null,
        isCurrentCycle: row.isCurrentCycle,
      });
      for (const part of parts) {
        out.push({
          __breakdown: true,
          key: `${row.month}:${part.currency}`,
          parentMonth: row.month,
          parentRow: row,
          currency: part.currency,
          currencyLabel: currencyShortLabel(part.currency, t),
          isBaseCurrency: false,
          amount: part.amount,
          outflow: part.outflow ?? null,
          inflow: part.inflow ?? null,
          nextCycleInflow: part.nextCycleInflow ?? null,
          hasOverride: part.hasOverride,
          exchangeRate: part.exchangeRate,
          rateDate: part.rateDate,
          convertedAmount: part.convertedAmount,
          summary: {
            previousBalance: part.previousBalance,
            paidAmount: part.paidAmount,
            newCharges: part.newCharges,
            adjustments: part.adjustments,
            interest: part.interest,
          },
          isCurrentCycle: row.isCurrentCycle,
        });
      }
    }
    return out;
  }, [expandedMonth, pagedRows, t]);
  const exportBillOptions = useMemo(
    () => [...localRows].sort((a, b) => a.periodStart.localeCompare(b.periodStart)),
    [localRows],
  );

  const selectedBillRow = useMemo(
    () => localRows.find((row) => row.month === localSelectedBillMonth && !row.isCurrentCycle) ?? null,
    [localRows, localSelectedBillMonth],
  );
  /** 明细导出「当前账单」作用域：取光标选中（或当前默认）的那一期账单。 */
  const detailExportBillRow = useMemo(
    () => localRows.find((row) => row.month === (localSelectedBillMonth || activeStatementMonth)) ?? selectedBillRow ?? null,
    [activeStatementMonth, localRows, localSelectedBillMonth, selectedBillRow],
  );
  const defaultInstallmentRow = useMemo(
    () => selectedBillRow
      ?? localRows.find((row) => !row.isCurrentCycle && creditBillUnpaidAmount(row) > 0)
      ?? localRows.find((row) => !row.isCurrentCycle)
      ?? localRows[0]
      ?? null,
    [localRows, selectedBillRow],
  );
  const installmentSourceMonth = useMemo(() => {
    return statementMonthFromDateText(installmentForm.date, localRows);
  }, [installmentForm.date, localRows]);
  const installmentSourceRow = useMemo(
    () => installmentSourceMonth ? localRows.find((row) => row.month === installmentSourceMonth) ?? null : null,
    [installmentSourceMonth, localRows],
  );
  const installmentAvailable = installmentAvailableAmount(installmentSourceRow);
  const installmentBlocked = Boolean(installmentSourceRow && (installmentSourceRow.isCurrentCycle || installmentSourceRow.statementInstallmentPrincipal != null));

  function openStatementInstallment() {
    const seedRow = defaultInstallmentRow;
    setInstallmentForm({
      amount: seedRow ? installmentAvailableAmount(seedRow).toFixed(2) : "",
      date: seedRow?.periodEnd ?? "",
      firstPaymentDate: seedRow?.periodEnd ?? "",
      totalRuns: "12",
      rateType: "period_fee",
      rate: "0",
    });
    setInstallmentOpen(true);
    setInstallmentError("");
  }

  const installmentPreview = useMemo(() => {
    if (!installmentOpen || !effectiveBillingDay || !installmentSourceMonth) return null;
    try {
      const firstDate = new Date(`${installmentForm.firstPaymentDate || installmentForm.date}T00:00:00.000Z`);
      if (Number.isNaN(firstDate.getTime())) return null;
      const rows = buildCreditCardInstallmentSchedule({
        principal: Number(installmentForm.amount),
        totalRuns: Number(installmentForm.totalRuns),
        rateType: installmentForm.rateType,
        rate: Number(installmentForm.rate),
        billingDay: effectiveBillingDay,
        firstDate,
      });
      return {
        rows,
        summary: summarizeCreditCardInstallments(rows),
      };
    } catch {
      return null;
    }
  }, [effectiveBillingDay, installmentForm, installmentOpen, installmentSourceMonth]);
  const installmentPreviewRows = installmentPreview?.rows ?? [];
  const installmentPlaceholderRowCount = Math.max(0, INSTALLMENT_PREVIEW_ROW_TARGET - installmentPreviewRows.length);

  async function saveStatementInstallment() {
    if (!installmentOpen || installmentSaving) return;
    setInstallmentSaving(true);
    setInstallmentError("");
    try {
      const res = await fetch("/api/v1/bill/installment", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accountId,
          amount: Number(installmentForm.amount),
          totalRuns: Number(installmentForm.totalRuns),
          rateType: installmentForm.rateType,
          rate: Number(installmentForm.rate),
          date: installmentForm.date,
          firstPaymentDate: installmentForm.firstPaymentDate || installmentForm.date,
        }),
      });
      const data = await res.json().catch(() => null) as { ok?: boolean; error?: string } | null;
      if (!data?.ok) throw new Error(data?.error ?? t("creditBillSummary.alert.createInstallmentFailed"));
      setInstallmentOpen(false);
      dispatchFinanceDataChanged({
        reason: "statement-installment",
        accountIds: [accountId],
        statementMonth: installmentSourceMonth || undefined,
      });
    } catch (error) {
      setInstallmentError(error instanceof Error ? error.message : t("creditBillSummary.alert.createInstallmentFailed"));
    } finally {
      setInstallmentSaving(false);
    }
  }

  // 以地址栏现值打底，避免把明细面板的 pageSize/detailPage/表头筛选等参数洗掉。
  const buildHref = (mutate?: (q: URLSearchParams) => void) => {
    const q = new URLSearchParams(typeof window === "undefined" ? "" : window.location.search);
    q.set("view", "bill");
    if (accountId) q.set("accountId", accountId);
    q.set("billMonth", localSelectedBillMonth || "all");
    q.set("billPage", String(safePage));
    if (hideZeroBillsLocal) q.set("hideZeroBills", "1");
    else q.delete("hideZeroBills");
    if (hideSettledBillsLocal) q.set("hideSettledBills", "1");
    else q.delete("hideSettledBills");
    mutate?.(q);
    return `/?${q.toString()}`;
  };

  // 表头「隐藏已还 / 隐藏空账单」只改账单汇总表：URL 用 history.replaceState 记录，
  // 再单独重取 /api/v1/bill/summary 换掉表格行。不能用 router.replace —— 那是 RSC
  // 导航，会把整个页面（明细面板、统计、侧栏）重跑一遍，看起来就是整页刷新。
  async function toggleDisplayFilter(key: "zero" | "settled") {
    if (displayFilterBusy) return;
    const nextZero = key === "zero" ? !hideZeroBillsLocal : hideZeroBillsLocal;
    const nextSettled = key === "settled" ? !hideSettledBillsLocal : hideSettledBillsLocal;
    const previousHref = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    const href = buildHref((q) => {
      q.set("billPage", "1");
      if (nextZero) q.set("hideZeroBills", "1");
      else q.delete("hideZeroBills");
      if (nextSettled) q.set("hideSettledBills", "1");
      else q.delete("hideSettledBills");
    });
    if (key === "zero") setCreditBillHideZeroPreference(nextZero);
    else setCreditBillHideSettledPreference(nextSettled);
    setHideZeroBillsLocal(nextZero);
    setHideSettledBillsLocal(nextSettled);
    setPage(1);
    replaceCurrentRouteUrl(href);
    setDisplayFilterBusy(key);
    const seq = ++summaryRefreshSeqRef.current;
    const params = new URLSearchParams({
      accountId,
      billMonth: localSelectedBillMonth || "all",
      hideZeroBills: nextZero ? "1" : "0",
      hideSettledBills: nextSettled ? "1" : "0",
    });
    try {
      const response = await fetch(`/api/v1/bill/summary?${params.toString()}`, { cache: "no-store" });
      const payload = await response.json().catch(() => null) as {
        ok?: boolean;
        error?: string;
        data?: { rows?: CreditBillSummaryRow[] };
      } | null;
      if (!response.ok || !payload?.ok) throw new Error(payload?.error ?? t("creditBill.readFailed"));
      if (seq !== summaryRefreshSeqRef.current || !Array.isArray(payload.data?.rows)) return;
      setLocalRows(payload.data.rows);
    } catch (error) {
      console.error("Reload credit bill summary failed:", error);
      // 取数失败就退回上一次成功的开关状态与 URL，避免按钮和表格内容不一致。
      setHideZeroBillsLocal(hideZeroBills);
      setHideSettledBillsLocal(hideSettledBills);
      replaceCurrentRouteUrl(previousHref);
    } finally {
      setDisplayFilterBusy(null);
    }
  }

  // 账单月列表与下方明细面板的联动：光标/点击落在哪一行，明细就显示哪一行的口径——
  // 汇总折算行显示该期全部流水，人民币行只显示 CNY 流水，外币行只显示该币种流水。
  const selectBillScope = (month: string, currency?: string) => {
    const href = buildHref((q) => {
      q.set("billMonth", month);
      q.set("billPage", String(safePage));
    });
    if (localSelectedBillMonth !== month) setLocalSelectedBillMonth(month);
    setLocalSelectedBillCurrency((currency ?? "").toUpperCase());
    replaceCurrentRouteUrl(href);
    window.dispatchEvent(
      new CustomEvent(CREDIT_BILL_DETAIL_SELECTION_EVENT, {
        detail: { accountId, billMonth: month, href, currency },
      }),
    );
  };

  function selectBillMonth(month: string) {
    selectBillScope(month, undefined);
  }

  // 手动强制重算：账单页平时只读 CreditCardCycle 缓存（记账写入时已经会重建），
  // 这里给「导入对账单 / 批量改历史流水 / 怀疑缓存不对」兜底。重算后只重取账单
  // 汇总行，不整页刷新，也不广播 finance:changed（明细行没有任何变化）。
  async function recalcBillCycles() {
    if (recalcBusy) return;
    setRecalcBusy(true);
    setRecalcError("");
    try {
      const response = await fetch("/api/v1/bill/recalc", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accountId }),
      });
      const payload = await response.json().catch(() => null) as { ok?: boolean; error?: string } | null;
      if (!response.ok || !payload?.ok) throw new Error(payload?.error ?? t("creditBill.recalcFailed"));

      const url = new URL(window.location.href);
      const params = new URLSearchParams({
        accountId,
        billMonth: url.searchParams.get("billMonth") || "all",
        hideZeroBills: hideZeroBillsLocal ? "1" : "0",
        hideSettledBills: hideSettledBillsLocal ? "1" : "0",
      });
      const seq = ++summaryRefreshSeqRef.current;
      const summaryResponse = await fetch(`/api/v1/bill/summary?${params.toString()}`, { cache: "no-store" });
      const summaryPayload = await summaryResponse.json().catch(() => null) as {
        ok?: boolean;
        error?: string;
        data?: { rows?: CreditBillSummaryRow[] };
      } | null;
      if (!summaryResponse.ok || !summaryPayload?.ok) {
        throw new Error(summaryPayload?.error ?? t("creditBill.recalcFailed"));
      }
      if (seq === summaryRefreshSeqRef.current && Array.isArray(summaryPayload.data?.rows)) {
        setLocalRows(summaryPayload.data.rows);
      }
    } catch (error) {
      setRecalcError(error instanceof Error ? error.message : t("creditBill.recalcFailed"));
    } finally {
      setRecalcBusy(false);
    }
  }

  function openExportDialog() {
    const options = exportBillOptions;
    const selectedExists = localSelectedBillMonth && options.some((row) => row.month === localSelectedBillMonth);
    const defaultStart = selectedExists ? localSelectedBillMonth : options[0]?.month ?? "";
    const defaultEnd = selectedExists ? localSelectedBillMonth : options[options.length - 1]?.month ?? "";
    setExportStartMonth(defaultStart);
    setExportEndMonth(defaultEnd);
    setExportError("");
    setExportOpen(true);
  }

  async function exportBillExcel() {
    if (exportBusy) return;
    const options = exportBillOptions;
    const startIndex = options.findIndex((row) => row.month === exportStartMonth);
    const endIndex = options.findIndex((row) => row.month === exportEndMonth);
    if (startIndex < 0 || endIndex < 0) {
      setExportError(t("creditBillSummary.alert.selectRange"));
      return;
    }
    const fromIndex = Math.min(startIndex, endIndex);
    const toIndex = Math.max(startIndex, endIndex);
    const selectedRows = options.slice(fromIndex, toIndex + 1);
    if (selectedRows.length === 0) {
      setExportError(t("creditBillSummary.alert.noExportRows"));
      return;
    }

    const exportRows: Array<Array<string | number>> = [[
      t("creditBillSummary.exportPeriod"),
      t("creditBill.periodStart"),
      t("creditBillSummary.exportPeriodEnd"),
      t("creditBill.dueDate"),
      t("creditBill.outflow"),
      t("creditBill.inflow"),
      t("creditBillSummary.colNetAmount"),
      t("creditBill.billAmount"),
      t("creditBillSummary.cnyBill"),
      t("creditBillSummary.foreignBill"),
      t("creditBillSummary.exportPaid"),
      t("creditBillSummary.exportUnpaid"),
      t("depositShell.colStatus"),
      t("creditBillSummary.exportOverride"),
    ]];
    for (const row of selectedRows) {
      exportRows.push([
        row.month,
        row.periodStart,
        row.periodEnd,
        row.dueDate || "",
        row.expenseAbs,
        row.income,
        row.income - row.expenseAbs,
        row.effectiveBill,
        row.cnyEffectiveBill ?? row.effectiveBill,
        row.foreignBill?.totalConverted ?? 0,
        row.paid,
        creditBillUnpaidAmount(row),
        creditBillStatusLabel(row, t),
        row.hasOverride ? t("creditBillSummary.exportYes") : "",
      ]);
    }

    setExportBusy(true);
    setExportError("");
    try {
      const start = selectedRows[0]?.month ?? t("creditBillSummary.fileStart");
      const end = selectedRows[selectedRows.length - 1]?.month ?? t("creditBillSummary.fileEnd");
      await exportRowsToXlsx(
        exportRows,
        `${safeFileNamePart(accountName, t)}-${t("creditBillSummary.billSheetName")}-${start}_${end}.xlsx`,
        t("creditBillSummary.billSheetName"),
      );
      setExportOpen(false);
    } catch (error) {
      setExportError(error instanceof Error ? error.message : String(error));
    } finally {
      setExportBusy(false);
    }
  }

  const canPrev = safePage > 1;
  const isMobileDevice = useIsMobileDevice();
  // 移动端展开的币种子行紧跟在卡片后面：展开时滚进视野，收起时带回触发的月份行。
  useEffect(() => {
    if (!isMobileDevice) return;
    if (!expandedMonth) {
      const previous = lastExpandedMonthRef.current;
      if (previous) {
        const trigger = document.querySelector<HTMLElement>(`[data-bill-month-toggle="${previous}"]`);
        trigger?.scrollIntoView({ block: "nearest" });
      }
      lastExpandedMonthRef.current = "";
      return;
    }
    lastExpandedMonthRef.current = expandedMonth;
    document.querySelector<HTMLElement>(`[data-bill-part-month="${expandedMonth}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [expandedMonth, isMobileDevice]);
  const canNext = safePage < totalPages;
  // 汇总行的流出/流入 = 人民币流水 + 外币按「实际发生」折算：跨币种还款行记的是
  // 用户实付的转出币种数字（如 9840 付 ¥209.10 换 $30.33），part.inflowCny/outflowCny
  // 有值时优先用，缺省回退「原币 × 展示汇率」。子行仍显示各自原币数字。
  const convertedTotalsForRow = (row: CreditBillTableRow): { outflow: number; inflow: number } | null => {
    if (isCreditBillBreakdownRow(row)) return null;
    const parts = row.foreignBill?.parts ?? [];
    if (parts.length === 0) return null;
    let outflow = row.expenseAbs;
    let inflow = row.income;
    for (const part of parts) {
      const partOutflow = part.outflowCny ?? (part.outflow != null && part.exchangeRate != null ? part.outflow * part.exchangeRate : null);
      const partInflow = part.inflowCny ?? (part.inflow != null && part.exchangeRate != null ? part.inflow * part.exchangeRate : null);
      if (partOutflow != null) outflow = Math.round((outflow + partOutflow) * 100) / 100;
      if (partInflow != null) inflow = Math.round((inflow + partInflow) * 100) / 100;
    }
    return { outflow, inflow };
  };

  const fxItemsForRow = (row: CreditBillTableRow) => {
    if (isCreditBillBreakdownRow(row)) {
      if (row.isBaseCurrency) return [];
      return [{
        currency: row.currency,
        currencyLabel: row.currencyLabel,
        exchangeRate: row.exchangeRate,
        rateDate: row.rateDate,
        convertedAmount: row.convertedAmount ?? 0,
      }];
    }
    return (row.foreignBill?.parts ?? []).map((part) => ({
      currency: part.currency,
      currencyLabel: currencyShortLabel(part.currency, t),
      exchangeRate: part.exchangeRate,
      rateDate: part.rateDate,
      convertedAmount: part.convertedAmount,
    }));
  };

  const openFxModal = (row: CreditBillTableRow) => {
    const items = fxItemsForRow(row);
    if (items.length === 0) return;
    const month = isCreditBillBreakdownRow(row) ? row.parentRow.month : row.month;
    setFxModal({ month, items });
  };

  const renderFxAction = (row: CreditBillTableRow) => {
    if (fxItemsForRow(row).length === 0) return null;
    return (
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          openFxModal(row);
        }}
        className="h-6 whitespace-nowrap rounded-md border border-slate-200 bg-white px-2 text-[11px] text-slate-600 hover:bg-blue-50 hover:text-blue-700"
      >
        {t("creditBillSummary.showFxRate")}
      </button>
    );
  };

  // 展开的非本币账单子行：金额是原币（USD/HKD…），加币种标识与明细页原币徽标同源
  // （formatCurrencyMoney：USD→$、未知币种→代码前缀）；人民币子行保持裸数字。
  const breakdownFlowMoney = (row: CreditBillBreakdownRow, value: number) =>
    row.isBaseCurrency ? formatMoney(value) : formatCurrencyMoney(value, row.currency);

  const renderBreakdownAmountCell = (row: CreditBillBreakdownRow) => {
    if (row.isBaseCurrency && row.isCurrentCycle) {
      return <span className="flex w-full justify-end pr-4 tabular-nums text-slate-400">-</span>;
    }
    return (
      <span className="flex w-full justify-end pr-4">
        <EditBillAmount
          accountId={accountId}
          statementMonth={row.parentMonth}
          currency={row.currency}
          currentAmount={row.amount}
          hasOverride={row.hasOverride}
          displayMultiplier={-1}
          postOverrideAdjustment={0}
          italic
        />
      </span>
    );
  };

  // 行点击的明细口径：汇总行=整期全部（含外币折算），人民币行=CNY 流水，
  // 外币行=该币种流水。月份 / 期间列的按钮仍按整期切（保持原行为）。
  const rowDetailCurrency = (row: CreditBillTableRow): string | undefined => {
    if (isCreditBillBreakdownRow(row)) return row.isBaseCurrency ? "CNY" : row.currency;
    return undefined;
  };

  const billColumns: AdvancedDataTableColumn<CreditBillTableRow>[] = [
    {
      key: "month",
      label: t("creditBill.bill"),
      width: 96,
      minWidth: 88,
      hideable: false,
      render: (row) => {
        if (isCreditBillBreakdownRow(row)) {
          return (
            <span className="flex items-center gap-1 pl-4" data-bill-part-month={row.parentMonth}>
              <span className="font-medium text-slate-600">{row.currencyLabel}</span>
            </span>
          );
        }
        const hasBreakdown = (row.foreignBill?.parts.length ?? 0) > 0 || row.cnySummary != null;
        const expanded = expandedMonth === row.month;
        return (
          <span className="flex items-center gap-1">
            <button type="button" onClick={(event) => { event.stopPropagation(); selectBillMonth(row.month); }} className="block text-left">
              <span className={`whitespace-nowrap font-semibold ${row.isCurrentCycle ? "text-amber-600" : "text-blue-700"}`}>
                {row.month}{row.isCurrentCycle ? `（${t("creditBill.currentCycle")}）` : row.month === settledBillMonth ? `（${t("creditBill.currentBill")}）` : ""}
              </span>
            </button>
            {hasBreakdown ? (
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  setExpandedMonth((prev) => (prev === row.month ? "" : row.month));
                }}
                data-bill-month-toggle={row.month}
                className={`${isMobileDevice ? "h-8 w-8" : "h-5 w-5"} inline-flex shrink-0 items-center justify-center rounded text-slate-400 hover:bg-slate-100 hover:text-slate-700`}
                title={expanded ? t("creditBillSummary.collapseBreakdown") : t("creditBillSummary.expandBreakdown")}
                aria-label={expanded ? t("creditBillSummary.collapseBreakdown") : t("creditBillSummary.expandBreakdown")}
                aria-expanded={expanded}
              >
                {expanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
              </button>
            ) : null}
          </span>
        );
      },
    },
    {
      key: "period",
      label: t("creditBill.period"),
      width: 116,
      minWidth: 102,
      hideable: true,
      render: (row) => {
        const periodLabel = isCreditBillBreakdownRow(row) ? row.parentRow.periodLabel : row.periodLabel;
        const month = isCreditBillBreakdownRow(row) ? row.parentRow.month : row.month;
        return (
          <button
            type="button"
            onClick={(event) => { event.stopPropagation(); selectBillMonth(month); }}
            className="block whitespace-nowrap text-left tabular-nums text-slate-700"
          >
            {periodLabel}
          </button>
        );
      },
    },
    {
      key: "expense",
      label: t("creditBill.outflow"),
      width: 86,
      minWidth: 72,
      align: "right",
      hideable: true,
      render: (row) => {
        if (isCreditBillBreakdownRow(row)) {
          if (row.outflow == null) return <span className="tabular-nums text-slate-400">-</span>;
          return <span className="block pr-4 tabular-nums text-emerald-700">{breakdownFlowMoney(row, row.outflow)}</span>;
        }
        const totals = convertedTotalsForRow(row);
        const value = totals ? totals.outflow : row.expenseAbs;
        return <span className="tabular-nums text-emerald-700">{formatMoney(value)}</span>;
      },
    },
    {
      key: "income",
      label: t("creditBill.inflow"),
      width: 86,
      minWidth: 72,
      align: "right",
      hideable: true,
      render: (row) => {
        if (isCreditBillBreakdownRow(row)) {
          if (row.inflow == null) return <span className="tabular-nums text-slate-400">-</span>;
          return <span className="block pr-4 tabular-nums text-red-600">{breakdownFlowMoney(row, row.inflow)}</span>;
        }
        const totals = convertedTotalsForRow(row);
        const value = totals ? totals.inflow : row.income;
        return <span className="tabular-nums text-red-600">{formatMoney(value)}</span>;
      },
    },
    {
      key: "netAmount",
      label: t("creditBillSummary.colNetAmount"),
      width: 92,
      minWidth: 80,
      align: "right",
      hideable: true,
      render: (row) => {
        let net: number | null;
        if (isCreditBillBreakdownRow(row)) {
          net = row.outflow != null && row.inflow != null ? row.inflow - row.outflow : null;
        } else {
          const totals = convertedTotalsForRow(row);
          net = totals ? totals.inflow - totals.outflow : row.income - row.expenseAbs;
        }
        if (net == null) return <span className="tabular-nums text-slate-400">-</span>;
        const tone = net > 0 ? "text-emerald-700" : net < 0 ? "text-red-600" : "text-slate-500";
        if (isCreditBillBreakdownRow(row)) {
          return <span className={`block pr-4 tabular-nums ${tone}`}>{breakdownFlowMoney(row, net)}</span>;
        }
        return <span className={`tabular-nums ${tone}`}>{formatMoney(net)}</span>;
      },
    },
    {
      key: "billAmount",
      label: t("creditBill.billAmount"),
      width: 104,
      minWidth: 86,
      align: "right",
      hideable: true,
      render: (row) => {
        if (isCreditBillBreakdownRow(row)) return renderBreakdownAmountCell(row);
        return row.isCurrentCycle ? (
          <span className="flex w-full justify-end tabular-nums text-slate-400">-</span>
        ) : (row.foreignBill?.parts.length ?? 0) > 0 ? (
          <span className="flex w-full justify-end tabular-nums font-medium text-slate-800">{formatMoneyYuan(-row.effectiveBill)}</span>
        ) : (
          <span className="flex w-full justify-end">
            <EditBillAmount
              accountId={accountId}
              statementMonth={row.month}
              currentAmount={row.effectiveBill}
              hasOverride={row.hasOverride}
              displayMultiplier={-1}
              postOverrideAdjustment={0}
            />
          </span>
        );
      },
    },
    {
      key: "dueDate",
      label: t("creditBill.dueDate"),
      width: 92,
      minWidth: 80,
      hideable: true,
      render: (row) => {
        const source = isCreditBillBreakdownRow(row) ? row.parentRow : row;
        return <span className="whitespace-nowrap tabular-nums text-slate-700">{source.dueLabel}</span>;
      },
    },
    {
      key: "status",
      label: t("depositShell.colStatus"),
      width: 80,
      minWidth: 68,
      hideable: true,
      render: (row) => {
        if (isCreditBillBreakdownRow(row)) {
          if (row.isCurrentCycle) {
            return <span className="whitespace-nowrap text-amber-600">{t("creditBill.currentCycle")}</span>;
          }
          if (row.amount < 0) {
            return <span className="whitespace-nowrap rounded bg-blue-50 px-1.5 py-0.5 text-[10px] font-medium text-blue-700">{t("creditBillSummary.status.overpaid")}</span>;
          }
          if (row.amount > 0) {
            // 逐币种比较：人民币看下一期人民币流入，外币看下一期同币种流入（原币）。
            const paidOriginal = row.isBaseCurrency
              ? row.parentRow.paid
              : row.hasOverride
                ? row.summary?.paidAmount ?? 0
                : row.nextCycleInflow ?? 0;
            if (paidOriginal + 0.005 >= row.amount) {
              return <span className="whitespace-nowrap rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700">{t("creditBill.settled")}</span>;
            }
            return <span className="whitespace-nowrap text-slate-500">{t("creditBillSummary.status.pending")}</span>;
          }
          // 该币种账单为 0 但本期有交易（已还清）→ 已还款；完全空白才显示「-」。
          if (Math.abs(Number(row.outflow ?? 0)) > 0.005 || Math.abs(Number(row.inflow ?? 0)) > 0.005) {
            return <span className="whitespace-nowrap rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700">{t("creditBill.settled")}</span>;
          }
          return <span className="text-slate-300">-</span>;
        }
        const source = row;
        const settled = isCreditBillSettled(source);
        if (settled) {
          return <span className="whitespace-nowrap rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700">{t("creditBill.settled")}</span>;
        }
        if (source.isCurrentCycle) {
          return <span className="whitespace-nowrap text-amber-600">{t("creditBill.currentCycle")}</span>;
        }
        if (source.effectiveBill < 0) {
          return <span className="whitespace-nowrap rounded bg-blue-50 px-1.5 py-0.5 text-[10px] font-medium text-blue-700">{t("creditBillSummary.status.overpaid")}</span>;
        }
        if (source.effectiveBill > 0) {
          return <span className="whitespace-nowrap text-slate-500">{t("creditBillSummary.status.pending")}</span>;
        }
        return <span className="text-slate-300">-</span>;
      },
    },
    // 操作列（「显示汇率」）暂时不显示（2026-12-22 用户裁定）；要恢复时把下面
    // 的列定义放回数组即可（renderFxAction / openFxModal / fxDialog 都还在）。
    // {
    //   key: "actions",
    //   label: t("creditBillSummary.colActions"),
    //   width: 84,
    //   minWidth: 72,
    //   align: "center",
    //   hideable: false,
    //   render: (row) => renderFxAction(row),
    // },
  ];

  // 导出弹层桌面 / 手机共用一份：两套卡片分支都要能打开同一个弹层。
  const exportDialog = exportOpen ? (
    <SimpleModal
      open={exportOpen}
      onClose={() => setExportOpen(false)}
      closeDisabled={exportBusy}
      title={t("creditBillSummary.exportTitle")}
      description={t("creditBillSummary.exportDesc")}
      footer={
        <button type="button" onClick={() => void exportBillExcel()} className="primary-button h-8 px-3 text-xs" disabled={exportBusy || exportBillOptions.length === 0}>
          {exportBusy ? t("creditBillSummary.exporting") : t("creditBillSummary.export")}
        </button>
      }
    >
      <div className="space-y-3">
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-slate-600">{t("creditBillSummary.exportStartLabel")}</span>
          <select
            value={exportStartMonth}
            onChange={(event) => setExportStartMonth(event.target.value)}
            className="form-input"
          >
            {exportBillOptions.map((row) => (
              <option key={row.month} value={row.month}>
                {t("creditBillSummary.exportOption", { month: row.month, start: row.periodStart, end: row.periodEnd })}
              </option>
            ))}
          </select>
        </label>
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-slate-600">{t("creditBillSummary.exportEndLabel")}</span>
          <select
            value={exportEndMonth}
            onChange={(event) => setExportEndMonth(event.target.value)}
            className="form-input"
          >
            {exportBillOptions.map((row) => (
              <option key={row.month} value={row.month}>
                {t("creditBillSummary.exportOption", { month: row.month, start: row.periodStart, end: row.periodEnd })}
              </option>
            ))}
          </select>
        </label>
        {exportError ? <div className="rounded bg-red-50 px-3 py-2 text-xs text-red-700">{exportError}</div> : null}
      </div>
    </SimpleModal>
  ) : null;

  const fxDialog = fxModal ? (
    <SimpleModal
      open={!!fxModal}
      onClose={() => setFxModal(null)}
      title={`${t("creditBillSummary.fxRate")} · ${fxModal.month}`}
    >
      <div className="space-y-2 text-xs">
        {fxModal.items.map((item) => (
          <div key={item.currency} className="rounded-md border border-slate-200 bg-slate-50/60 px-3 py-2">
            <div className="mb-1 font-medium text-slate-700">{item.currencyLabel}</div>
            <div className="flex items-center justify-between gap-2 text-slate-600">
              <span>{t("creditBillSummary.fxRate")}</span>
              <span className="tabular-nums">
                {item.exchangeRate != null ? item.exchangeRate : t("creditBillSummary.rateMissing")}
              </span>
            </div>
            {item.rateDate ? (
              <div className="flex items-center justify-between gap-2 text-slate-500">
                <span>{t("creditBillSummary.rateDate")}</span>
                <span className="tabular-nums">{item.rateDate}</span>
              </div>
            ) : null}
            <div className="flex items-center justify-between gap-2 text-slate-600">
              <span>{t("creditBillSummary.convertedAmount")}</span>
              <span className="tabular-nums font-medium text-slate-800">{formatMoney(item.convertedAmount)}</span>
            </div>
          </div>
        ))}
      </div>
    </SimpleModal>
  ) : null;

  if (isMobileDevice) {
    return (
      <div className={["panel-surface overflow-hidden", fillHeight ? "flex h-full min-h-0 flex-col" : "", className ?? ""].filter(Boolean).join(" ")}>
        <div className={fillHeight ? "min-h-0 flex-1" : "min-h-0"}>
          <MobileRecordCards
            layout="flow"
            columns={billColumns}
            rows={tableRows}
            rowKey={(row) => (isCreditBillBreakdownRow(row) ? row.key : row.month)}
            titleKey="month"
            rowActions={undefined}
            emptyText={t("creditBillSummary.empty")}
            onRowClick={(row) => {
              selectBillScope(isCreditBillBreakdownRow(row) ? row.parentMonth : row.month, rowDetailCurrency(row));
            }}
            isRowSelected={(row) => {
              if (isCreditBillBreakdownRow(row)) return false;
              return localSelectedBillMonth ? localSelectedBillMonth === row.month : activeStatementMonth === row.month;
            }}
            toolbar={(
              <div className="space-y-2">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 text-sm font-semibold text-slate-800">{t("creditBill.listTitle")}</span>
                  <span className="truncate whitespace-nowrap text-xs text-slate-500">
                    {t("creditBillSummary.cycleCount", { count: localRows.length })}
                  </span>
                  {totalPages > 1 ? (
                    <div className="ml-auto flex shrink-0 items-center gap-0.5">
                      <button type="button" onClick={() => setPage(1)} disabled={!canPrev} className={pageButtonClass(canPrev, "muted")} title={t("creditBill.firstPage")}>
                        <ChevronsLeft className="h-3.5 w-3.5" />
                      </button>
                      <button type="button" onClick={() => setPage(safePage - 1)} disabled={!canPrev} className={pageButtonClass(canPrev)} title={t("creditBill.prevPage")}>
                        <ChevronLeft className="h-3 w-3" />
                      </button>
                      <span className="px-1 text-xs text-slate-500">{safePage}/{totalPages}</span>
                      <button type="button" onClick={() => setPage(safePage + 1)} disabled={!canNext} className={pageButtonClass(canNext)} title={t("creditBill.nextPage")}>
                        <ChevronRight className="h-3 w-3" />
                      </button>
                      <button type="button" onClick={() => setPage(totalPages)} disabled={!canNext} className={pageButtonClass(canNext, "muted")} title={t("creditBill.lastPage")}>
                        <ChevronsRight className="h-3 w-3" />
                      </button>
                    </div>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => { void recalcBillCycles(); }}
                    disabled={recalcBusy}
                    className="flex h-7 items-center gap-1 rounded-md border border-slate-200 bg-white px-2 text-xs text-slate-700 hover:bg-blue-50 hover:text-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${recalcBusy ? "animate-spin" : ""}`} />
                    {t("creditBill.recalc")}
                  </button>
                  <button
                    type="button"
                    onClick={() => setBillingDaySettingsOpen(true)}
                    disabled={!effectiveBillingDay}
                    className="flex h-7 items-center gap-1 rounded-md border border-slate-200 bg-white px-2 text-xs text-slate-700 hover:bg-blue-50 hover:text-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <CalendarDays className="h-3.5 w-3.5" />
                    {t("creditBill.billingDaySettings")}
                  </button>
                  <button
                    type="button"
                    onClick={openStatementInstallment}
                    disabled={!effectiveBillingDay || localRows.length === 0}
                    className="flex h-7 items-center gap-1 rounded-md border border-slate-200 bg-white px-2 text-xs text-slate-700 hover:bg-blue-50 hover:text-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <CalendarClock className="h-3.5 w-3.5" />
                    {t("creditBillSummary.installment")}
                  </button>
                  <button
                    type="button"
                    onClick={() => { void toggleDisplayFilter("zero"); }}
                    disabled={displayFilterBusy !== null}
                    className={`flex h-7 items-center rounded-md border px-2 text-xs disabled:cursor-not-allowed disabled:opacity-60 ${
                      hideZeroBillsLocal ? "border-blue-300 bg-blue-50 text-blue-700" : "border-slate-200 bg-white text-slate-700"
                    }`}
                  >
                    {t("creditBill.hideZero")}
                  </button>
                  <button
                    type="button"
                    onClick={() => { void toggleDisplayFilter("settled"); }}
                    disabled={displayFilterBusy !== null}
                    className={`flex h-7 items-center gap-1 rounded-md border px-2 text-xs disabled:cursor-not-allowed disabled:opacity-60 ${
                      hideSettledBillsLocal ? "border-blue-300 bg-blue-50 text-blue-700" : "border-slate-200 bg-white text-slate-700"
                    }`}
                  >
                    {displayFilterBusy === "settled" ? <RefreshCw className="h-3 w-3 animate-spin" /> : null}
                    {t("creditBill.hideSettled")}
                  </button>
                  {recalcError ? (
                    <span className="max-w-[14rem] truncate text-xs text-rose-600" title={recalcError}>{recalcError}</span>
                  ) : null}
                </div>
              </div>
            )}
          />
        </div>
        <CreditCardBillingDaySettingsDialog
          open={billingDaySettingsOpen}
          onClose={() => setBillingDaySettingsOpen(false)}
          accountId={accountId}
          billingDayTxPeriod={billingDayTxPeriod}
          rules={billingDayRulesLocal}
          onRulesChanged={setBillingDayRulesLocal}
        />
        {exportDialog}
        {fxDialog}
      </div>
    );
  }

  return (
    <div className={["panel-surface overflow-hidden", fillHeight ? "flex h-full min-h-0 flex-col" : "", className ?? ""].filter(Boolean).join(" ")}>
      <div className={fillHeight ? "min-h-0 flex-1" : "min-h-0"}>
        <AdvancedDataTable
          storageKey="mmh_credit_bill_summary_table_v1"
          columns={billColumns}
          rows={tableRows}
          rowKey={(row) => (isCreditBillBreakdownRow(row) ? row.key : row.month)}
          showFilters={false}
          fillHeight={fillHeight}
          minTableWidth={760}
          toolbarMode="custom"
          toolbarLeftContent={(
            <div className="flex min-w-0 items-center gap-2">
              <span className="text-sm font-semibold text-slate-800">{t("creditBill.listTitle")}</span>
              <span className="whitespace-nowrap text-xs text-slate-500">{t("creditBillSummary.cycleCount", { count: localRows.length })}</span>
              {totalPages > 1 ? (
                <div className="ml-1 flex items-center gap-0.5">
                  <button type="button" onClick={() => setPage(1)} disabled={!canPrev} className={pageButtonClass(canPrev, "muted")} title={t("creditBill.firstPage")}>
                    <ChevronsLeft className="h-3.5 w-3.5" />
                  </button>
                  <button type="button" onClick={() => setPage(safePage - 1)} disabled={!canPrev} className={pageButtonClass(canPrev)} title={t("creditBill.prevPage")}>
                    <ChevronLeft className="h-3 w-3" />
                  </button>
                  <span className="px-1 text-xs text-slate-500">{safePage}/{totalPages}</span>
                  <button type="button" onClick={() => setPage(safePage + 1)} disabled={!canNext} className={pageButtonClass(canNext)} title={t("creditBill.nextPage")}>
                    <ChevronRight className="h-3 w-3" />
                  </button>
                  <button type="button" onClick={() => setPage(totalPages)} disabled={!canNext} className={pageButtonClass(canNext, "muted")} title={t("creditBill.lastPage")}>
                    <ChevronsRight className="h-3 w-3" />
                  </button>
                </div>
              ) : null}
            </div>
          )}
          toolbarRightContent={(
            <div className="flex min-w-0 items-center gap-2">
              <button
                type="button"
                onClick={() => { void recalcBillCycles(); }}
                disabled={recalcBusy}
                className="flex h-7 items-center gap-1 rounded-md border border-slate-200 bg-white px-2 text-xs text-slate-700 hover:bg-blue-50 hover:text-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
                title={t("creditBill.recalcTitle")}
              >
                <RefreshCw className={`h-3.5 w-3.5 ${recalcBusy ? "animate-spin" : ""}`} />
                {t("creditBill.recalc")}
              </button>
              {recalcError ? (
                <span className="max-w-[14rem] truncate text-xs text-rose-600" title={recalcError}>{recalcError}</span>
              ) : null}
              <button
                type="button"
                onClick={() => setBillingDaySettingsOpen(true)}
                disabled={!effectiveBillingDay}
                className="flex h-7 items-center gap-1 rounded-md border border-slate-200 bg-white px-2 text-xs text-slate-700 hover:bg-blue-50 hover:text-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
                title={effectiveBillingDay ? t("creditBill.billingDaySettingsTitle") : t("creditBillSummary.installmentDisabledTitle")}
              >
                <CalendarDays className="h-3.5 w-3.5" />
                {t("creditBill.billingDaySettings")}
              </button>
              <button
                type="button"
                onClick={openStatementInstallment}
                disabled={!effectiveBillingDay || localRows.length === 0}
                className="flex h-7 items-center gap-1 rounded-md border border-slate-200 bg-white px-2 text-xs text-slate-700 hover:bg-blue-50 hover:text-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
                title={effectiveBillingDay ? t("creditBillSummary.installmentTitle") : t("creditBillSummary.installmentDisabledTitle")}
              >
                <CalendarClock className="h-3.5 w-3.5" />
                {t("creditBillSummary.installment")}
              </button>
              <ViewExcelImportMenuButton
                className={HANDSET_HIDDEN_CLASS}
                kind="normal"
                accountId={accountId}
                accountKind="bank_credit"
                accountName={accountName}
                accountExportLabel={accountExportLabel}
                mailImport={{
                  accountId,
                  accountName,
                }}
                exportItems={[{
                  label: t("creditBillSummary.exportList"),
                  onClick: openExportDialog,
                }]}
                excelExport={{
                  label: t("creditBillSummary.exportDetailExcel"),
                  rows: [detailExportHeader(t)],
                  filename: t("sidebar.export.filename", {
                    name: accountName || t("creditBillSummary.defaultFileAccount"),
                  }),
                  sheetName: t("basicDetail.entriesTitle"),
                  title: t("creditBillSummary.exportDetailTitle"),
                  description: t("basicDetail.exportCreditDesc"),
                  dateColumnIndex: 0,
                  defaultScope: detailExportBillRow ? "current" : "all",
                  scopeOptions: [
                    ...(detailExportBillRow ? [{
                      key: "current",
                      label: t("creditBillSummary.exportScopeCurrentBill", { month: detailExportBillRow.month }),
                      fixedDateRange: { start: detailExportBillRow.periodStart, end: detailExportBillRow.periodEnd },
                      rows: [detailExportHeader(t)],
                      loadRows: async () => {
                        const params = new URLSearchParams({ accountId, billMonth: detailExportBillRow.month, export: "1" });
                        if (localSelectedBillCurrency) params.set("currency", localSelectedBillCurrency);
                        const response = await fetch(`/api/v1/bill/details?${params.toString()}`, { cache: "no-store" });
                        const payload = await response.json().catch(() => null);
                        if (!response.ok || !payload?.ok) {
                          throw new Error(payload?.error ?? t("basicDetail.loadFailed"));
                        }
                        return Array.isArray(payload.data?.rows) ? (payload.data.rows as string[][]) : [];
                      },
                    }] : []),
                    {
                      key: "all",
                      label: t("creditBillSummary.exportScopeAll"),
                      rows: [detailExportHeader(t)],
                      loadDefaultDateRange: async () => {
                        const params = new URLSearchParams({ accountId, bounds: "1" });
                        const response = await fetch(`/api/v1/transactions/detail?${params.toString()}`, { cache: "no-store" });
                        const payload = await response.json().catch(() => null);
                        const bounds = payload?.data?.dateBounds;
                        if (!response.ok || !payload?.ok || typeof bounds?.min !== "string" || typeof bounds?.max !== "string") {
                          return null;
                        }
                        return { start: bounds.min, end: bounds.max };
                      },
                      loadRows: async ({ start, end }) => {
                        const params = new URLSearchParams({ accountId, export: "1" });
                        if (start || end) params.set("range", `${start}~${end}`);
                        const response = await fetch(`/api/v1/transactions/detail?${params.toString()}`, { cache: "no-store" });
                        const payload = await response.json().catch(() => null);
                        if (!response.ok || !payload?.ok) {
                          throw new Error(payload?.error ?? t("basicDetail.loadFailed"));
                        }
                        return Array.isArray(payload.data?.rows) ? (payload.data.rows as string[][]) : [];
                      },
                    },
                  ],
                }}
              />
              <button
                type="button"
                onClick={() => {
                  void toggleDisplayFilter("zero");
                }}
                disabled={displayFilterBusy !== null}
                className={`flex h-7 items-center rounded-md border px-2 text-xs disabled:cursor-not-allowed disabled:opacity-60 ${
                  hideZeroBillsLocal
                    ? "border-blue-300 bg-blue-50 text-blue-700"
                    : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
                }`}
              >
                {t("creditBill.hideZero")}
              </button>
              <button
                type="button"
                onClick={() => {
                  void toggleDisplayFilter("settled");
                }}
                disabled={displayFilterBusy !== null}
                className={`flex h-7 items-center gap-1 rounded-md border px-2 text-xs disabled:cursor-not-allowed disabled:opacity-60 ${
                  hideSettledBillsLocal
                    ? "border-blue-300 bg-blue-50 text-blue-700"
                    : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
                }`}
              >
                {displayFilterBusy === "settled" ? <RefreshCw className="h-3 w-3 animate-spin" /> : null}
                {t("creditBill.hideSettled")}
              </button>
            </div>
          )}
          onRowClick={(row) => {
            selectBillScope(isCreditBillBreakdownRow(row) ? row.parentMonth : row.month, rowDetailCurrency(row));
          }}
          rowClassName={(row) => {
            if (isCreditBillBreakdownRow(row)) return "bg-slate-50/70";
            const active = localSelectedBillMonth ? localSelectedBillMonth === row.month : activeStatementMonth === row.month;
            return `cursor-pointer hover:bg-blue-50/40 ${active ? "bg-blue-50" : ""}`;
          }}
          emptyText={t("creditBillSummary.empty")}
        />
      </div>
      <CreditCardBillingDaySettingsDialog
        open={billingDaySettingsOpen}
        onClose={() => setBillingDaySettingsOpen(false)}
        accountId={accountId}
        billingDayTxPeriod={billingDayTxPeriod}
        rules={billingDayRulesLocal}
        onRulesChanged={setBillingDayRulesLocal}
      />
      {exportDialog}
      {fxDialog}
      {installmentOpen ? (
        <ModalLayer className="fixed inset-0 flex items-center justify-center bg-slate-900/25 px-4">
          <div className="modal-width-compact overflow-hidden rounded-lg border border-slate-200 bg-white shadow-xl">
            <div className="flex items-start justify-between border-b border-slate-100 px-4 py-3">
              <div>
                <div className="text-sm font-semibold text-slate-800">{t("creditBillSummary.installment")}</div>
                <div className="mt-1 text-xs tabular-nums text-slate-500">
                  {t("creditBillSummary.belongMonth", { month: installmentSourceMonth || "-" })}
                  {installmentSourceRow ? t("creditBillSummary.referenceUnpaid", { amount: formatMoney(installmentAvailable) }) : ""}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setInstallmentOpen(false)}
                className="inline-flex h-7 w-7 items-center justify-center rounded text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                title={t("creditBill.close")}
                disabled={installmentSaving}
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-4 px-4 py-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_72px_minmax(92px,0.75fr)]">
                <label className="space-y-1">
                  <span className="form-label">{t("txForm.installmentAmount")}</span>
                  <CalcInput
                    value={installmentForm.amount}
                    onChange={(value) => setInstallmentForm((prev) => ({ ...prev, amount: value }))}
                    placeholder={t("creditBillSummary.installmentAmountPlaceholder")}
                    label={t("txForm.installmentAmount")}
                    precision={2}
                  />
                </label>
                <label className="space-y-1">
                  <span className="form-label">{t("txForm.periods")}</span>
                  <input
                    type="number"
                    min={2}
                    max={120}
                    step={1}
                    value={installmentForm.totalRuns}
                    onChange={(event) => setInstallmentForm((prev) => ({ ...prev, totalRuns: event.target.value }))}
                    className="form-input tabular-nums"
                  />
                </label>
                <label className="space-y-1">
                  <span className="form-label">{installmentForm.rateType === "annual_interest" ? t("txForm.annualRatePercent") : t("txForm.periodRatePercent")}</span>
                  <input
                    type="number"
                    min={0}
                    max={100}
                    step="0.0001"
                    value={installmentForm.rate}
                    onChange={(event) => setInstallmentForm((prev) => ({ ...prev, rate: event.target.value }))}
                    className="form-input tabular-nums"
                  />
                </label>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="space-y-1">
                  <span className="form-label">{t("creditBillSummary.installmentDate")}</span>
                  <DateStepper
                    value={installmentForm.date}
                    onChange={(value) => {
                      setInstallmentForm((prev) => {
                        const next = { ...prev, date: value };
                        const prevMonth = statementMonthFromDateText(prev.date, localRows);
                        const nextMonth = statementMonthFromDateText(value, localRows);
                        const prevRow = prevMonth ? localRows.find((row) => row.month === prevMonth) : null;
                        const nextRow = nextMonth ? localRows.find((row) => row.month === nextMonth) : null;
                        const prevDefaultAmount = prevRow ? installmentAvailableAmount(prevRow).toFixed(2) : "";
                        if (!prev.amount || prev.amount === prevDefaultAmount) {
                          next.amount = nextRow ? installmentAvailableAmount(nextRow).toFixed(2) : prev.amount;
                        }
                        if (!prev.firstPaymentDate || prev.firstPaymentDate === prev.date) {
                          next.firstPaymentDate = value;
                        }
                        return next;
                      });
                    }}
                  />
                </label>
                <label className="space-y-1">
                  <span className="form-label">{t("creditBillSummary.firstPaymentDate")}</span>
                  <DateStepper
                    value={installmentForm.firstPaymentDate}
                    onChange={(value) => setInstallmentForm((prev) => ({ ...prev, firstPaymentDate: value }))}
                  />
                </label>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="inline-flex h-8 overflow-hidden rounded border border-slate-200 bg-white">
                  <button
                    type="button"
                    onClick={() => setInstallmentForm((prev) => ({ ...prev, rateType: "period_fee" }))}
                    className={`px-3 text-xs ${installmentForm.rateType === "period_fee" ? "bg-slate-800 text-white" : "text-slate-600 hover:bg-slate-50"}`}
                  >
                    {t("txForm.periodFee")}
                  </button>
                  <button
                    type="button"
                    onClick={() => setInstallmentForm((prev) => ({ ...prev, rateType: "annual_interest" }))}
                    className={`border-l border-slate-200 px-3 text-xs ${installmentForm.rateType === "annual_interest" ? "bg-slate-800 text-white" : "text-slate-600 hover:bg-slate-50"}`}
                  >
                    {t("txForm.annualRate")}
                  </button>
                </div>
                {installmentPreview ? (
                  <div className="text-xs tabular-nums text-slate-500">
                    {t("creditBillSummary.firstPrincipal", { amount: formatMoney(installmentPreview.rows[0]?.principal ?? 0) })}
                    {" · "}
                    {installmentForm.rateType === "annual_interest"
                      ? t("creditBillSummary.firstInterest", { amount: formatMoney(installmentPreview.rows[0]?.interest ?? 0) })
                      : t("creditBillSummary.firstFee", { amount: formatMoney(installmentPreview.rows[0]?.interest ?? 0) })}
                    {" · "}
                    {t("creditBillSummary.firstTotal", { amount: formatMoney(installmentPreview.summary.firstPayment) })}
                  </div>
                ) : null}
              </div>
              {installmentSourceRow && installmentSourceRow.isCurrentCycle ? (
                <div className="rounded bg-amber-50 px-3 py-2 text-xs text-amber-700">
                  {t("creditBillSummary.alert.billNotSettled")}
                </div>
              ) : null}
              <div className="max-h-44 overflow-auto rounded-md border border-slate-200">
                <table className="min-w-full text-xs tabular-nums">
                  <thead className="sticky top-0 bg-slate-50 text-slate-500">
                    <tr>
                      <th className="px-2 py-1 text-left font-medium">{t("txForm.periods")}</th>
                      <th className="px-2 py-1 text-left font-medium">{t("detail.column.date")}</th>
                      <th className="px-2 py-1 text-right font-medium">{t("txForm.principal")}</th>
                      <th className="px-2 py-1 text-right font-medium">{installmentForm.rateType === "annual_interest" ? t("txForm.interest") : t("txForm.fee")}</th>
                      <th className="px-2 py-1 text-right font-medium">{t("txForm.dueAmount")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {installmentPreviewRows.map((row) => (
                      <tr key={row.installmentNo} className="border-t border-slate-100">
                        <td className="px-2 py-1 text-slate-600">{row.installmentNo}/{installmentForm.totalRuns}</td>
                        <td className="px-2 py-1 text-slate-600">{row.date.toISOString().slice(0, 10)}</td>
                        <td className="px-2 py-1 text-right text-slate-700">{formatMoney(row.principal)}</td>
                        <td className="px-2 py-1 text-right text-slate-700">{formatMoney(row.interest)}</td>
                        <td className="px-2 py-1 text-right font-medium text-slate-800">{formatMoney(row.payment)}</td>
                      </tr>
                    ))}
                    {Array.from({ length: installmentPlaceholderRowCount }, (_, index) => (
                      <tr key={`installment-preview-placeholder-${index}`} className="border-t border-slate-100" aria-hidden="true">
                        <td className="px-2 py-1">&nbsp;</td>
                        <td className="px-2 py-1">&nbsp;</td>
                        <td className="px-2 py-1">&nbsp;</td>
                        <td className="px-2 py-1">&nbsp;</td>
                        <td className="px-2 py-1">&nbsp;</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {installmentError ? <div className="rounded bg-red-50 px-3 py-2 text-xs text-red-700">{installmentError}</div> : null}
            </div>
            <div className="flex justify-end gap-2 border-t border-slate-100 px-4 py-3">
              <button
                type="button"
                onClick={saveStatementInstallment}
                className="primary-button h-8 px-3 text-xs"
                disabled={installmentSaving || !installmentPreview || installmentBlocked}
              >
                {installmentSaving ? t("creditBill.saving") : t("creditBillSummary.createInstallment")}
              </button>
            </div>
          </div>
        </ModalLayer>
      ) : null}
    </div>
  );
}
