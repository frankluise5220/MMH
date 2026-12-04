"use client";

import { canRefreshCurrentRoute, replaceCurrentRouteUrl } from "@/lib/client/route-url-sync";
import { ModalLayer } from "@/components/ModalLayer";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { CalendarClock, CalendarDays, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, RefreshCw, X } from "lucide-react";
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
import { formatMoney } from "@/lib/format";
import {
  buildCreditCardInstallmentSchedule,
  summarizeCreditCardInstallments,
  type CreditCardInstallmentRateType,
} from "@/lib/credit/installment";
import { creditBillUnpaidAmount, isCreditBillSettled, type BillingDayTxPeriod } from "@/lib/credit/billing";
import {
  setCreditBillHideSettledPreference,
  setCreditBillHideZeroPreference,
} from "@/lib/client/appPreferences";
import { CREDIT_BILL_DETAIL_SELECTION_EVENT } from "@/lib/client/creditBillDetailSelection";
import { dispatchFinanceDataChanged, FINANCE_DATA_CHANGED_EVENT } from "@/lib/client/refresh";
import { useI18n } from "@/lib/i18n";

export type { CreditBillingDayRuleView } from "@/lib/credit/billing-day-rules";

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
  effectiveBill: number;
  isCurrentCycle: boolean;
  hasOverride: boolean;
  statementInstallmentPrincipal: number | null;
};

type CreditBillSummaryTableProps = {
  accountId: string;
  accountName: string;
  billingDay: number | null;
  billingDayTxPeriod?: BillingDayTxPeriod | null;
  repaymentDay?: number | null;
  repaymentOffsetDays?: number | null;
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
  billingDay,
  billingDayTxPeriod,
  repaymentDay,
  repaymentOffsetDays,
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
    () => currentBillingDayFromRules(billingDayRulesLocal, billingDay),
    [billingDay, billingDayRulesLocal],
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
  }, [selectedBillMonth]);

  useEffect(() => {
    function handleBillOverrideChanged(event: Event) {
      const detail = (event as CustomEvent<{
        accountId?: string;
        statementMonth?: string;
        amount?: number;
        hasOverride?: boolean;
      }>).detail;
      if (!detail?.accountId || detail.accountId !== accountId || !detail.statementMonth) return;
      if (typeof detail.amount !== "number") return;
      const nextAmount = detail.amount;
      setLocalRows((prev) =>
        prev.map((row) =>
          row.month === detail.statementMonth
            ? {
                ...row,
                effectiveBill: nextAmount,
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
                  amount: refreshedRow.effectiveBill,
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
  const exportBillOptions = useMemo(
    () => [...localRows].sort((a, b) => a.periodStart.localeCompare(b.periodStart)),
    [localRows],
  );

  const selectedBillRow = useMemo(
    () => localRows.find((row) => row.month === localSelectedBillMonth && !row.isCurrentCycle) ?? null,
    [localRows, localSelectedBillMonth],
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

  function selectBillMonth(month: string) {
    if (localSelectedBillMonth === month) return;
    const href = buildHref((q) => {
      q.set("billMonth", month);
      q.set("billPage", String(safePage));
    });
    setLocalSelectedBillMonth(month);
    replaceCurrentRouteUrl(href);
    window.dispatchEvent(
      new CustomEvent(CREDIT_BILL_DETAIL_SELECTION_EVENT, {
        detail: { accountId, billMonth: month, href },
      }),
    );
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
        row.expenseAbs - row.income,
        row.effectiveBill,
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
  const canNext = safePage < totalPages;
  const billColumns: AdvancedDataTableColumn<CreditBillSummaryRow>[] = [
    {
      key: "month",
      label: t("creditBill.bill"),
      width: 118,
      minWidth: 104,
      hideable: false,
      render: (row) => {
        return (
          <button type="button" onClick={(event) => { event.stopPropagation(); selectBillMonth(row.month); }} className="block text-left">
            <span className={`whitespace-nowrap font-semibold ${row.isCurrentCycle ? "text-amber-600" : "text-blue-700"}`}>
              {row.month}{row.isCurrentCycle ? `（${t("creditBill.currentCycle")}）` : row.month === settledBillMonth ? `（${t("creditBill.currentBill")}）` : ""}
            </span>
          </button>
        );
      },
    },
    {
      key: "period",
      label: t("creditBill.period"),
      width: 150,
      minWidth: 128,
      hideable: true,
      render: (row) => (
        <button
          type="button"
          onClick={(event) => { event.stopPropagation(); selectBillMonth(row.month); }}
          className="block whitespace-nowrap text-left tabular-nums text-slate-700"
        >
          {row.periodLabel}
        </button>
      ),
    },
    {
      key: "expense",
      label: t("creditBill.outflow"),
      width: 104,
      minWidth: 88,
      align: "right",
      hideable: true,
      render: (row) => <span className="tabular-nums text-emerald-700">{formatMoney(row.expenseAbs)}</span>,
    },
    {
      key: "income",
      label: t("creditBill.inflow"),
      width: 104,
      minWidth: 88,
      align: "right",
      hideable: true,
      render: (row) => <span className="tabular-nums text-red-600">{formatMoney(row.income)}</span>,
    },
    {
      key: "netAmount",
      label: t("creditBillSummary.colNetAmount"),
      width: 112,
      minWidth: 96,
      align: "right",
      hideable: true,
      render: (row) => {
        const net = row.expenseAbs - row.income;
        const tone = net > 0 ? "text-emerald-700" : net < 0 ? "text-red-600" : "text-slate-500";
        return <span className={`tabular-nums ${tone}`}>{formatMoney(net)}</span>;
      },
    },
    {
      key: "billAmount",
      label: t("creditBill.billAmount"),
      width: 122,
      minWidth: 96,
      align: "right",
      hideable: true,
      render: (row) => row.isCurrentCycle ? (
        <span className="tabular-nums text-slate-400">-</span>
      ) : (
        <EditBillAmount
          accountId={accountId}
          statementMonth={row.month}
          currentAmount={row.effectiveBill}
          hasOverride={row.hasOverride}
          displayMultiplier={-1}
          postOverrideAdjustment={0}
        />
      ),
    },
    {
      key: "dueDate",
      label: t("creditBill.dueDate"),
      width: 112,
      minWidth: 96,
      hideable: true,
      render: (row) => <span className="whitespace-nowrap tabular-nums text-slate-700">{row.dueLabel}</span>,
    },
    {
      key: "status",
      label: t("depositShell.colStatus"),
      width: 92,
      minWidth: 76,
      hideable: true,
      render: (row) => {
        const settled = isCreditBillSettled(row);
        if (settled) {
          return <span className="whitespace-nowrap rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700">{t("creditBill.settled")}</span>;
        }
        if (row.isCurrentCycle) {
          return <span className="whitespace-nowrap text-amber-600">{t("creditBill.currentCycle")}</span>;
        }
        if (row.effectiveBill < 0) {
          return <span className="whitespace-nowrap rounded bg-blue-50 px-1.5 py-0.5 text-[10px] font-medium text-blue-700">{t("creditBillSummary.status.overpaid")}</span>;
        }
        if (row.effectiveBill > 0) {
          return <span className="whitespace-nowrap text-slate-500">{t("creditBillSummary.status.pending")}</span>;
        }
        return <span className="text-slate-300">-</span>;
      },
    },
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

  if (isMobileDevice) {
    return (
      <div className={["panel-surface overflow-hidden", fillHeight ? "flex h-full min-h-0 flex-col" : "", className ?? ""].filter(Boolean).join(" ")}>
        <div className={fillHeight ? "min-h-0 flex-1" : "min-h-0"}>
          <MobileRecordCards
            layout="flow"
            columns={billColumns}
            rows={pagedRows}
            rowKey={(row) => row.month}
            titleKey="month"
            emptyText={t("creditBillSummary.empty")}
            onRowClick={(row) => selectBillMonth(row.month)}
            isRowSelected={(row) => (localSelectedBillMonth ? localSelectedBillMonth === row.month : activeStatementMonth === row.month)}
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
          billingDay={billingDay}
          billingDayTxPeriod={billingDayTxPeriod}
          repaymentDay={repaymentDay}
          repaymentOffsetDays={repaymentOffsetDays}
          rules={billingDayRulesLocal}
          onRulesChanged={setBillingDayRulesLocal}
        />
        {exportDialog}
      </div>
    );
  }

  return (
    <div className={["panel-surface overflow-hidden", fillHeight ? "flex h-full min-h-0 flex-col" : "", className ?? ""].filter(Boolean).join(" ")}>
      <div className={fillHeight ? "min-h-0 flex-1" : "min-h-0"}>
        <AdvancedDataTable
          storageKey="mmh_credit_bill_summary_table_v1"          columns={billColumns}
          rows={pagedRows}
          rowKey={(row) => row.month}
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
                accountName={accountName}
                mailImport={{
                  accountId,
                  accountName,
                }}
                exportItems={[{
                  label: t("viewImport.exportExcel"),
                  onClick: openExportDialog,
                }]}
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
          onRowClick={(row) => selectBillMonth(row.month)}
          rowClassName={(row) => {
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
        billingDay={billingDay}
        billingDayTxPeriod={billingDayTxPeriod}
        repaymentDay={repaymentDay}
        repaymentOffsetDays={repaymentOffsetDays}
        rules={billingDayRulesLocal}
        onRulesChanged={setBillingDayRulesLocal}
      />
      {exportDialog}
      {installmentOpen ? (
        <ModalLayer className="fixed inset-0 flex items-center justify-center bg-slate-900/25 px-4">
          <div className="w-full max-w-lg overflow-hidden rounded-lg border border-slate-200 bg-white shadow-xl">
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
