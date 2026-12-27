"use client";

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { ArrowDownLeft, ArrowUpRight, LineChart, Pencil, RefreshCw, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";

import {
  AdvancedDataTable,
  TRANSACTION_TRADE_DATE_DESC_SORT,
  type AdvancedDataTableColumn,
  type AdvancedDataTableSummaryRow,
} from "./AdvancedDataTable";
import { DetailTablePaginationControls } from "./DetailTablePaginationControls";
import { useIsMobileDevice } from "./DeviceKindProvider";
import { MobileRecordCards, MobileSummaryGrid } from "./mobile/MobileRecordCards";
import { ResizableVerticalSplit } from "./ResizableVerticalSplit";
import { FOLDER_TAB_STRIP, FolderTabRuler, folderTabClass, folderTabNeighbors } from "@/app/login/FolderTabs";
import type { ExchangeFundActionValue } from "./ExchangeFundTransactionFormModal";import { amountToneClass as amountClass } from "@/lib/client/colors";
import {
  dispatchFinanceDataChanged,
  financeChangeAffectsAccount,
  financeChangeNeedsRowRefresh,
  FINANCE_DATA_CHANGED_EVENT,
  type FinanceDataChangedDetail,
} from "@/lib/client/refresh";
import { formatMoney } from "@/lib/format";
import { useI18n } from "@/lib/i18n";
import { useDetailPagination } from "@/lib/client/use-detail-pagination";
import type {
  ExchangeFundShellEntry,
  ExchangeFundShellHolding,
  ExchangeFundShellTotals,
} from "@/lib/server/exchange-fund-shell";

type HoldingTab = "held" | "cleared";

const ACTION_LABEL_KEYS: Record<string, string> = {
  buy: "exchangeFund.action.buy",
  sell: "exchangeFund.action.sell",
  dividend: "exchangeFund.action.dividend",
  split_share: "exchangeFund.action.split",
  merge_share: "exchangeFund.action.merge",
};

const ACTION_TONE: Record<string, string> = {
  buy: "bg-blue-50 text-blue-600",
  sell: "bg-orange-50 text-orange-600",
  dividend: "bg-emerald-50 text-emerald-600",
  split_share: "bg-violet-50 text-violet-600",
  merge_share: "bg-violet-50 text-violet-600",
};

function openEntryForm(detail: Record<string, unknown>) {
  window.dispatchEvent(new CustomEvent("mmh:exchange-fund:create", { detail }));
}

/**
 * 场内基金视图：持仓（含已清仓）+ 交易明细。
 *
 * 与股票视图的分工：股票用 `StockHoldingsPanel`，这里用独立的
 * `exchange_fund_*` 表与一套更窄的动作集合（买入/卖出/分红/份额折算），
 * 不出现逆回购、银证转账这类股票专有概念。
 */
export function ExchangeFundShell({
  accountId,
  accountLabel,
  currency,
  holdings,
  entries,
  totals,
  defaultCashAccountId,
}: {
  accountId: string;
  accountLabel: string;
  currency: string;
  holdings: ExchangeFundShellHolding[];
  entries: ExchangeFundShellEntry[];
  totals: ExchangeFundShellTotals;
  defaultCashAccountId: string;
}) {
  const { t } = useI18n();
  const router = useRouter();
  const isMobileDevice = useIsMobileDevice();

  const [tab, setTab] = useState<HoldingTab>("held");
  const [selectedSecurityId, setSelectedSecurityId] = useState<string | null>(null);
  const [selectedEntryIds, setSelectedEntryIds] = useState<Set<string>>(new Set());
  const [entryRowCount, setEntryRowCount] = useState(0);
  const [refreshing, setRefreshing] = useState(false);

  const heldHoldings = useMemo(() => holdings.filter((row) => row.quantity > 0), [holdings]);
  const clearedHoldings = useMemo(() => holdings.filter((row) => row.quantity <= 0), [holdings]);
  const visibleHoldings = tab === "held" ? heldHoldings : clearedHoldings;
  const selectedHolding = useMemo(
    () => holdings.find((row) => row.securityId === selectedSecurityId) ?? null,
    [holdings, selectedSecurityId],
  );

  useEffect(() => {
    setSelectedSecurityId(null);
    setSelectedEntryIds(new Set());
  }, [accountId]);

  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<FinanceDataChangedDetail>).detail ?? {};
      if (!financeChangeNeedsRowRefresh(detail)) return;
      if (!financeChangeAffectsAccount(detail, accountId)) return;
      router.refresh();
    };
    window.addEventListener(FINANCE_DATA_CHANGED_EVENT, handler);
    return () => window.removeEventListener(FINANCE_DATA_CHANGED_EVENT, handler);
  }, [accountId, router]);

  const visibleEntries = useMemo(() => {
    if (!selectedHolding) return entries;
    return entries.filter((entry) => entry.fundCode === selectedHolding.fundCode);
  }, [entries, selectedHolding]);

  const entryPager = useDetailPagination({
    scopeKey: "exchange_fund",
    rowCount: isMobileDevice ? visibleEntries.length : entryRowCount,
    // 这张表自己记住行数（按账户），刷新 / 编辑保存后不被默认值覆盖。
    persistScope: `${accountId}:exchange-fund:entries`,
  });
  const goEntryPage = entryPager.goPage;
  useEffect(() => {
    goEntryPage(1);
  }, [selectedSecurityId, goEntryPage]);

  const moneyCell = useCallback((value: number | null, tone?: string) => (
    value == null
      ? <span className="tabular-nums text-slate-400">-</span>
      : <span className={`font-semibold tabular-nums ${tone ?? "text-slate-700"}`}>{formatMoney(value)}</span>
  ), []);

  const qtyCell = useCallback((value: number | null) => (
    value == null
      ? <span className="tabular-nums text-slate-400">-</span>
      : <span className="tabular-nums text-slate-600">{value.toLocaleString(undefined, { maximumFractionDigits: 4 })}</span>
  ), []);

  async function refreshPrices() {
    if (refreshing || !accountId) return;
    setRefreshing(true);
    try {
      await fetch("/api/v1/exchange-funds/prices/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId }),
      });
      dispatchFinanceDataChanged({ reason: "exchange-fund-price-refresh", accountIds: [accountId], balanceChanged: true });
      router.refresh();
    } finally {
      setRefreshing(false);
    }
  }

  async function deleteEntries(ids: string[]) {
    if (ids.length === 0) return;
    if (!window.confirm(t("exchangeFund.confirmDelete", { count: ids.length }))) return;
    const res = await fetch(`/api/v1/exchange-funds/transactions?id=${encodeURIComponent(ids.join(","))}`, { method: "DELETE" });
    const json = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
    if (!res.ok || !json?.ok) {
      window.alert(json?.error ?? t("exchangeFund.error.deleteFailed"));
      return;
    }
    setSelectedEntryIds(new Set());
    dispatchFinanceDataChanged({
      reason: "exchange-fund-delete",
      accountIds: [accountId],
      deletedEntryIds: ids,
      balanceChanged: true,
    });
    router.refresh();
  }

  async function deleteEntry(id: string) {
    await deleteEntries([id]);
  }

  const holdingColumns = useMemo<AdvancedDataTableColumn<ExchangeFundShellHolding>[]>(() => [
    {
      key: "fund",
      label: t("exchangeFund.col.fund"),
      width: 230,
      minWidth: 150,
      filterText: (row) => `${row.fundCode} ${row.fundName}`,
      filterSearchText: (row) => `${row.fundCode} ${row.fundName}`,
      sortValue: (row) => row.fundCode,
      render: (row) => (
        <div className="flex min-w-0 flex-col">
          <span className="truncate font-medium text-slate-700" title={row.fundName}>{row.fundName || row.fundCode}</span>
          <span className="truncate text-[11px] text-slate-400">{row.fundCode} · {row.variantLabel}</span>
        </div>
      ),
    },
    { key: "variant", label: t("exchangeFund.col.variant"), width: 104, minWidth: 76, hideable: true, filterText: (row) => row.variantLabel, sortValue: (row) => row.variantLabel, render: (row) => <span className="text-slate-600">{row.variantLabel}</span> },
    { key: "quantity", label: t("exchangeFund.col.quantity"), width: 120, minWidth: 90, align: "right", hideable: true, filterKind: "numberRange", filterText: (row) => String(row.quantity), filterNumber: (row) => row.quantity, sortValue: (row) => row.quantity, render: (row) => qtyCell(row.quantity) },
    { key: "avgCost", label: t("exchangeFund.col.avgCost"), width: 110, minWidth: 84, align: "right", hideable: true, filterKind: "numberRange", filterText: (row) => String(row.avgCost), filterNumber: (row) => row.avgCost, sortValue: (row) => row.avgCost, render: (row) => <span className="tabular-nums text-slate-600">{row.avgCost.toFixed(4)}</span> },
    { key: "latestPrice", label: t("exchangeFund.col.price"), width: 116, minWidth: 88, align: "right", hideable: true, filterKind: "numberRange", filterText: (row) => (row.latestPrice == null ? null : String(row.latestPrice)), filterNumber: (row) => row.latestPrice ?? null, sortValue: (row) => row.latestPrice ?? 0, render: (row) => <span className="tabular-nums text-slate-700">{row.latestPrice == null ? "-" : row.latestPrice.toFixed(4)}</span> },
    { key: "marketValue", label: t("exchangeFund.col.marketValue"), width: 130, minWidth: 96, align: "right", filterKind: "numberRange", filterText: (row) => String(row.marketValue), filterNumber: (row) => row.marketValue, sortValue: (row) => row.marketValue, render: (row) => moneyCell(row.marketValue) },
    { key: "floatingProfit", label: t("exchangeFund.col.floatingPnL"), width: 124, minWidth: 90, align: "right", hideable: true, filterKind: "numberRange", filterText: (row) => String(row.floatingProfit), filterNumber: (row) => Math.abs(row.floatingProfit), sortValue: (row) => row.floatingProfit, render: (row) => moneyCell(row.floatingProfit, amountClass(row.floatingProfit)) },
    { key: "historicalProfit", label: t("exchangeFund.col.realizedPnL"), width: 124, minWidth: 90, align: "right", hideable: true, filterKind: "numberRange", filterText: (row) => String(row.historicalProfit), filterNumber: (row) => Math.abs(row.historicalProfit), sortValue: (row) => row.historicalProfit, render: (row) => moneyCell(row.historicalProfit, amountClass(row.historicalProfit)) },
    { key: "totalProfit", label: t("exchangeFund.col.totalPnL"), width: 124, minWidth: 90, align: "right", hideable: true, filterKind: "numberRange", filterText: (row) => String(row.totalProfit), filterNumber: (row) => Math.abs(row.totalProfit), sortValue: (row) => row.totalProfit, render: (row) => moneyCell(row.totalProfit, amountClass(row.totalProfit)) },
  ], [moneyCell, qtyCell, t]);

  const holdingsSummaryRow = useMemo<AdvancedDataTableSummaryRow | undefined>(() => {
    if (visibleHoldings.length === 0) return undefined;
    const cells: Record<string, ReactNode> = {
      fund: <span className="font-semibold text-slate-800">{t("liabilityShell.summaryRow")}</span>,
    };
    if (tab === "held") {
      cells.marketValue = <span className="font-semibold tabular-nums text-slate-800">{formatMoney(totals.marketValue)}</span>;
      cells.floatingProfit = <span className={`font-semibold tabular-nums ${amountClass(totals.floatingProfit)}`}>{formatMoney(totals.floatingProfit)}</span>;
      cells.historicalProfit = <span className={`font-semibold tabular-nums ${amountClass(totals.historicalProfit)}`}>{formatMoney(totals.historicalProfit)}</span>;
      cells.totalProfit = <span className={`font-semibold tabular-nums ${amountClass(totals.totalProfit)}`}>{formatMoney(totals.totalProfit)}</span>;
    }
    return { cells, rowClassName: "bg-slate-50/80" };
  }, [tab, t, totals.floatingProfit, totals.historicalProfit, totals.marketValue, totals.totalProfit, visibleHoldings.length]);

  const selectedEntryCount = selectedEntryIds.size;

  const entryColumns = useMemo<AdvancedDataTableColumn<ExchangeFundShellEntry>[]>(() => [
    { key: "tradeDate", label: t("detail.column.date"), width: 100, minWidth: 80, filterKind: "dateRange", filterText: (row) => row.tradeDate, sortValue: (row) => row.tradeDate, render: (row) => <span className="tabular-nums text-slate-700">{row.tradeDate}</span> },
    {
      key: "action",
      label: t("exchangeFund.col.action"),
      width: 92,
      minWidth: 72,
      filterText: (row) => t(ACTION_LABEL_KEYS[row.action] ?? "exchangeFund.action.buy"),
      sortValue: (row) => row.action,
      render: (row) => (
        <span className={`inline-flex rounded px-1.5 py-0.5 text-[11px] font-medium ${ACTION_TONE[row.action] ?? "bg-slate-50 text-slate-600"}`}>
          {t(ACTION_LABEL_KEYS[row.action] ?? "exchangeFund.action.buy")}
        </span>
      ),
    },
    {
      key: "fund",
      label: t("exchangeFund.col.fund"),
      width: 200,
      minWidth: 120,
      filterText: (row) => `${row.fundCode} ${row.fundName}`,
      filterSearchText: (row) => `${row.fundCode} ${row.fundName}`,
      sortValue: (row) => row.fundCode,
      render: (row) => (
        <div className="flex min-w-0 flex-col">
          <span className="truncate text-slate-700" title={row.fundName}>{row.fundName || row.fundCode}</span>
          <span className="truncate text-[11px] text-slate-400">{row.fundCode} · {row.variantLabel}</span>
        </div>
      ),
    },
    { key: "quantity", label: t("exchangeFund.col.quantity"), width: 110, minWidth: 84, align: "right", hideable: true, filterKind: "numberRange", filterText: (row) => (row.quantity == null ? null : String(row.quantity)), filterNumber: (row) => (row.quantity == null ? null : Math.abs(row.quantity)), sortValue: (row) => row.quantity ?? 0, render: (row) => qtyCell(row.quantity) },
    { key: "price", label: t("exchangeFund.col.price"), width: 110, minWidth: 84, align: "right", hideable: true, filterKind: "numberRange", filterText: (row) => (row.price == null ? null : String(row.price)), filterNumber: (row) => row.price ?? null, sortValue: (row) => row.price ?? 0, render: (row) => <span className="tabular-nums text-slate-600">{row.price == null ? "-" : row.price.toFixed(4)}</span> },
    {
      key: "netAmount",
      label: t("exchangeFund.col.cashAmount"),
      width: 124,
      minWidth: 90,
      align: "right",
      filterKind: "numberRange",
      filterText: (row) => (row.netAmount == null ? null : String(row.netAmount)),
      filterNumber: (row) => (row.netAmount == null ? null : Math.abs(row.netAmount)),
      sortValue: (row) => row.netAmount ?? row.grossAmount,
      render: (row) => {
        // 资金金额必须与资金腿一致：买入 = 成交额 + 费用，卖出/分红 = 成交额 − 费用。
        // 份额折算/合并没有现金流动，显示「-」而不是 0。
        const inflow = row.action === "sell" || row.action === "dividend";
        if (!inflow && row.action !== "buy") return <span className="tabular-nums text-slate-400">-</span>;
        const amount = row.netAmount ?? (inflow ? row.grossAmount - row.fee : row.grossAmount + row.fee);
        return (
          <span className={`inline-flex items-center justify-end gap-1 font-semibold tabular-nums ${amountClass(inflow ? amount : -amount)}`}>
            {inflow ? <ArrowDownLeft className="h-3 w-3" /> : <ArrowUpRight className="h-3 w-3" />}
            {formatMoney(amount)}
          </span>
        );
      },
    },
    { key: "fee", label: t("exchangeFund.field.fee"), width: 96, minWidth: 72, align: "right", hideable: true, filterKind: "numberRange", filterText: (row) => String(row.fee), filterNumber: (row) => row.fee, sortValue: (row) => row.fee, render: (row) => (row.fee > 0 ? moneyCell(row.fee, "text-orange-600") : moneyCell(null)) },
    { key: "realizedProfit", label: t("exchangeFund.col.realizedPnL"), width: 124, minWidth: 90, align: "right", hideable: true, filterKind: "numberRange", filterText: (row) => (row.realizedProfit == null ? null : String(row.realizedProfit)), filterNumber: (row) => (row.realizedProfit == null ? null : Math.abs(row.realizedProfit)), sortValue: (row) => row.realizedProfit ?? 0, render: (row) => moneyCell(row.realizedProfit, row.realizedProfit == null ? undefined : amountClass(row.realizedProfit)) },
    { key: "cashAccount", label: t("exchangeFund.field.cashAccount"), width: 150, minWidth: 100, hideable: true, filterText: (row) => row.cashAccountName ?? "", filterSearchText: (row) => row.cashAccountName ?? "", sortValue: (row) => row.cashAccountName ?? "", render: (row) => <span className="truncate text-slate-600">{row.cashAccountName ?? "-"}</span> },
    { key: "note", label: t("detail.column.remark"), width: 200, minWidth: 110, hideable: true, filterText: (row) => row.note, filterSearchText: (row) => row.note, sortValue: (row) => row.note, render: (row) => <span className="block truncate text-slate-600" title={row.note}>{row.note || "-"}</span> },
  ], [moneyCell, qtyCell, t]);

  const rowActions = (entry: ExchangeFundShellEntry) => (
    <div className="flex items-center justify-end gap-1">
      <button
        type="button"
        onClick={() => window.dispatchEvent(new CustomEvent("mmh:exchange-fund:edit", {
          detail: {
            id: entry.id,
            fundAccountId: accountId,
            action: entry.action,
            tradeDate: entry.tradeDate,
            settleDate: entry.settleDate,
            fundCode: entry.fundCode,
            fundName: entry.fundName,
            variant: entry.variant,
            securityId: entry.securityId,
            cashAccountId: entry.cashAccountId,
            quantity: entry.quantity,
            price: entry.price,
            grossAmount: entry.grossAmount,
            netAmount: entry.netAmount,
            fee: entry.fee,
            note: entry.note,
          },
        }))}
        className="flex h-6 w-6 items-center justify-center rounded border border-slate-200 bg-white text-slate-500 hover:bg-slate-50"
        title={t("common.edit")}
        aria-label={t("common.edit")}
      >
        <Pencil className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        onClick={() => void deleteEntry(entry.id)}
        className="flex h-6 w-6 items-center justify-center rounded border border-red-200 bg-red-50 text-red-700 hover:bg-red-100"
        title={t("common.delete")}
        aria-label={t("common.delete")}
      >
        <Trash2 className="h-3.5 w-3.5" />
      </button>
    </div>
  );

  const actionButtons = (
    <div className="flex flex-wrap items-center gap-1.5">
      {(["buy", "sell", "dividend", "split_share", "merge_share"] as ExchangeFundActionValue[]).map((value) => (
        <button
          key={value}
          type="button"
          onClick={() => openEntryForm({
            defaultAction: value,
            defaultAccountId: accountId,
            defaultCashAccountId,
            defaultFundCode: selectedHolding?.fundCode ?? "",
            defaultFundName: selectedHolding?.fundName ?? "",
          })}
          className="secondary-button h-7 px-2 text-xs"
        >
          {t(ACTION_LABEL_KEYS[value])}
        </button>
      ))}
    </div>
  );

  const tabItems = [
    { id: "held" as const, label: t("exchangeFund.holdingsTitle") },
    { id: "cleared" as const, label: t("exchangeFund.clearedTitle") },
  ];

  const summaryStrip = (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-500">
      <span className="flex items-center gap-1 font-medium text-slate-700">
        <LineChart className="h-3.5 w-3.5 text-purple-600" />
        {accountLabel}
      </span>
      <span>{t("exchangeFund.summary.marketValue")} <b className="tabular-nums text-slate-800">{formatMoney(totals.marketValue)}</b></span>
      <span>{t("exchangeFund.summary.cost")} <b className="tabular-nums text-slate-800">{formatMoney(totals.cost)}</b></span>
      <span>{t("exchangeFund.summary.floating")} <b className={`tabular-nums ${amountClass(totals.floatingProfit)}`}>{formatMoney(totals.floatingProfit)}</b></span>
      <span>{t("exchangeFund.summary.realized")} <b className={`tabular-nums ${amountClass(totals.historicalProfit)}`}>{formatMoney(totals.historicalProfit)}</b></span>
      <span className="text-slate-400">{currency}</span>
    </div>
  );

  const entryToolbar = (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="text-sm font-semibold text-slate-800">{t("exchangeFund.entriesTitle")}</span>
        <span className="text-[11px] font-normal text-slate-400">
          {selectedHolding
            ? t("exchangeFund.entryCountHint", { count: visibleEntries.length })
            : t("exchangeFund.allEntryCountHint", { count: visibleEntries.length })}
        </span>
        {selectedEntryCount > 0 ? (
          <button
            type="button"
            onClick={() => void deleteEntries(Array.from(selectedEntryIds))}
            className="flex h-6 items-center gap-1 rounded border border-red-200 bg-red-50 px-1.5 text-[11px] text-red-700 hover:bg-red-100"
          >
            <Trash2 className="h-3 w-3" />
            {t("common.delete")} ({selectedEntryCount})
          </button>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-1 text-xs text-slate-400">
        <button
          type="button"
          onClick={() => void refreshPrices()}
          disabled={refreshing}
          className="secondary-button flex h-6 items-center gap-1 px-1.5 text-[11px] disabled:opacity-60"
          title={t("exchangeFund.refreshPrices")}
        >
          <RefreshCw className={`h-3 w-3 ${refreshing ? "animate-spin" : ""}`} />
          {t("exchangeFund.refreshPrices")}
        </button>
        <span className="mx-1 h-4 w-px bg-slate-200" />
        <DetailTablePaginationControls pager={entryPager} />
      </div>
    </div>
  );

  return (
    <div className={`flex min-h-0 flex-1 flex-col overflow-hidden bg-transparent ${isMobileDevice ? "p-0" : "p-4 md:p-5"}`}>
      {isMobileDevice ? (
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain bg-slate-100 px-3 pb-28 pt-3">
          <section className="overflow-hidden rounded-lg border border-slate-200 bg-white">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-3 py-2">
              <div className="flex min-w-0 items-center gap-1">
                {tabItems.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => { setTab(item.id); setSelectedSecurityId(null); }}
                    className={`h-6 rounded px-2 text-xs font-medium ${item.id === tab ? "bg-blue-50 text-blue-700" : "text-slate-500 hover:text-slate-700"}`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="px-3 pt-2">{summaryStrip}</div>
            <div className="px-3 pb-2 pt-2">{actionButtons}</div>
            {selectedHolding ? (
              <div className="px-3 pb-2 text-[11px] text-slate-500">
                {t("exchangeFund.selectedHint", { name: selectedHolding.fundName || selectedHolding.fundCode })}
              </div>
            ) : null}
            <MobileRecordCards
              layout="flow"
              className="bg-white"
              columns={holdingColumns}
              rows={visibleHoldings}
              rowKey={(row) => row.securityId}
              titleKey="fund"
              headlineKey={tab === "held" ? "marketValue" : "historicalProfit"}
              emptyText={tab === "held" ? t("exchangeFund.emptyHoldings") : t("exchangeFund.emptyCleared")}
              onRowClick={(row) => setSelectedSecurityId((current) => current === row.securityId ? null : row.securityId)}
              isRowSelected={(row) => selectedSecurityId === row.securityId}
              summary={holdingsSummaryRow ? <MobileSummaryGrid summary={holdingsSummaryRow} columns={holdingColumns} /> : undefined}
            />
          </section>

          <section className="rounded-lg border border-slate-200 bg-white">
            <div className="border-b border-slate-100 px-3 py-2">{entryToolbar}</div>
            <MobileRecordCards
              layout="flow"
              className="bg-white"
              columns={entryColumns}
              rows={visibleEntries}
              rowKey={(row) => row.id}
              titleKey="tradeDate"
              headlineKey="netAmount"
              emptyText={selectedHolding ? t("exchangeFund.emptyRelatedEntries") : t("exchangeFund.emptyEntries")}
              rowActions={rowActions}
            />
          </section>
        </div>
      ) : (
        <ResizableVerticalSplit
          storageKey="mmh:exchange-fund:split-height"
          hasLowerPane
          defaultUpperHeight={340}
          separatorLabel={t("exchangeFund.resizeLabel")}
          separatorTitle={t("exchangeFund.resizeTitle")}
        >
          <div className="relative flex h-full min-h-0 flex-col">
            <div className={FOLDER_TAB_STRIP}>
              <div className="flex h-full max-w-[calc(100%-9rem)] items-start gap-1.5">
                {tabItems.map((item, index) => {
                  const active = item.id === tab;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => { setTab(item.id); setSelectedSecurityId(null); }}
                      className={folderTabClass(
                        active,
                        index === tabItems.length - 1,
                        "stretch",
                        index === 0,
                        folderTabNeighbors(tabItems.map((tabItem) => tabItem.id), item.id, tab),
                      )}
                    >
                      <span className="relative block overflow-hidden whitespace-nowrap">
                        <FolderTabRuler labels={tabItems.map((tabItem) => tabItem.label)} />
                        {item.label}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="ft-card-surface ft-card-surface-fill">
              {/* 2026-12-14 用户：所有 ADT 表格的表头最多一行。汇总条与右侧动作按钮并到同一行：
                  汇总条自己横向滚动，按钮钉在右边不跟着滚走。 */}
              <div data-advanced-table-toolbar className="flex shrink-0 items-center justify-between gap-2 text-xs">
                <div className="advanced-table-toolbar-scroll flex min-w-0 flex-1 items-center overflow-x-auto [&>div]:flex-nowrap [&>div]:whitespace-nowrap">
                  {summaryStrip}
                </div>
                {selectedHolding ? (
                  /* 选中提示始终可见（它决定下方明细收窄到哪只），宽度封顶后就地省略，
                     不再为了它整体折到第二行。 */
                  <span className="min-w-0 max-w-[14rem] shrink truncate text-xs text-slate-500">
                    {t("exchangeFund.selectedHint", { name: selectedHolding.fundName || selectedHolding.fundCode })}
                  </span>
                ) : null}
                <div className="shrink-0">{actionButtons}</div>
              </div>
              <div className="min-h-0 flex-1">
                <AdvancedDataTable
                  key={tab}
                  storageKey="mmh_exchange_fund_holdings_table_v1"
                  columns={holdingColumns}
                  rows={visibleHoldings}
                  rowKey={(row) => row.securityId}
                  minTableWidth={1080}
                  emptyText={tab === "held" ? t("exchangeFund.emptyHoldings") : t("exchangeFund.emptyCleared")}
                  showFilters
                  fillHeight
                  toolbarMode="none"
                  summaryRow={holdingsSummaryRow}
                  summaryRowPlacement="footer"
                  onRowClick={(row) => setSelectedSecurityId((current) => current === row.securityId ? null : row.securityId)}
                  rowClassName={(row) => `cursor-pointer ${selectedSecurityId === row.securityId ? "bg-blue-50 hover:bg-blue-50" : "hover:bg-slate-50"}`}
                />
              </div>
            </div>
          </div>

          <section className="panel-surface flex h-full min-h-0 flex-col overflow-hidden">
            <div className="panel-header">{entryToolbar}</div>
            <div className="min-h-0 flex-1">
              <AdvancedDataTable
                storageKey="mmh_exchange_fund_entries_table_v1"
                defaultSort={TRANSACTION_TRADE_DATE_DESC_SORT}
                columns={entryColumns}
                rows={visibleEntries}
                rowKey={(row) => row.id}
                minTableWidth={1220}
                emptyText={selectedHolding ? t("exchangeFund.emptyRelatedEntries") : t("exchangeFund.emptyEntries")}
                fillHeight
                toolbarMode="none"
                showFilters
                selectable
                selectOnRowClick
                selectAllScope="renderedRows"
                selectedKeys={selectedEntryIds}
                onSelectionChange={setSelectedEntryIds}
                rowActions={rowActions}
                rowActionsWidth={72}
                rowActionsMinWidth={68}
                rowClassName={(row) => (selectedEntryIds.has(row.id) ? "bg-blue-50/70 hover:bg-blue-50/70" : "hover:bg-blue-50/40")}
                pagination={{
                  page: entryPager.safePage,
                  pageSize: entryPager.rows,
                  all: entryPager.all,
                  onPageChange: entryPager.goPage,
                  onRowCountChange: setEntryRowCount,
                }}
                onRowsFitChange={entryPager.autoFit ? entryPager.fit : undefined}
              />
            </div>
          </section>
        </ResizableVerticalSplit>
      )}
    </div>
  );
}
