"use client";

import { useCallback, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { ChevronDown, ChevronRight } from "lucide-react";

import { renderAccountLabel } from "@/lib/account-display";
import { formatCompactDate, formatCurrencyMoney, formatMoney, formatPercent, formatSignedCurrencyMoney } from "@/lib/format";
import { pnlClassFromRedUp } from "@/lib/client/colors";
import {
  AdvancedDataTable,
  type AdvancedDataTableColumn,
  type AdvancedDataTableSortState,
  type AdvancedDataTableSummaryRow,
} from "@/components/AdvancedDataTable";
import type {
  FundHoldingReportRow,
  FundClearedReportRow,
  FundHoldingReportTotals,
} from "@/lib/server/fund-holding-report";
import { useI18n } from "@/lib/i18n";

/** How the summary list is aggregated: one row per account, or one row per fund company. */
export type FundGroupMode = "account" | "company";

type Props = {
  rows: FundHoldingReportRow[];
  clearedRows: FundClearedReportRow[];
  totals: FundHoldingReportTotals;
  isRedUp: boolean;
  groupMode: FundGroupMode;
};

/**
 * One rendered table row. `isGroup` rows are the aggregated summary lines; the
 * rows that follow with the same `groupId` are their per-fund detail lines.
 * Per-fund attributes (NAV, average cost) only exist on detail rows.
 */
type GroupedRow = {
  id: string;
  groupId: string;
  /** 0 for the group header, 1..n for its detail rows. */
  order: number;
  isGroup: boolean;
};

type HoldingRow = GroupedRow & {
  label: string;
  subLabel: string;
  title: string;
  /** 明细行的基金身份，用于跳到该基金的持仓/交易明细；分组行没有。 */
  accountId?: string;
  fundCode?: string;
  accountLabel: string;
  accountTitle: string;
  units: number;
  avgCost: number | null;
  nav: number | null;
  navDate: string;
  cost: number;
  marketValue: number;
  floatingPnL: number;
  floatingPnLRate: number;
  historicalProfit: number;
  totalProfit: number;
  currency: string;
};

type ClearedRow = GroupedRow & {
  label: string;
  subLabel: string;
  title: string;
  accountId?: string;
  fundCode?: string;
  accountLabel: string;
  accountTitle: string;
  firstBuyDate: string;
  clearedDate: string;
  totalInvested: number;
  totalBuyAmount: number;
  totalRedeemAmount: number;
  historicalProfit: number;
  returnRate: number;
  currency: string;
};

type GroupBucket<T> = { key: string; label: string; accountLabel: string; items: T[] };
type RowGroup<T> = { header: T; details: T[] };

function valueClass(value: number, isRedUp: boolean) {
  return pnlClassFromRedUp(value, isRedUp, "muted");
}

type AccountNameRow = {
  institutionName: string;
  accountName: string;
  /** 服务端按当前请求设置渲染好的标签；有它就不用再猜。 */
  accountLabel?: string;
  accountHoverTitle?: string;
};

// 分组标题也按「账户显示格式」渲染，手拼 `机构·名称` 会忽略用户设置。
function accountText(row: AccountNameRow) {
  const provided = row.accountLabel?.trim();
  if (provided) return provided;
  return renderAccountLabel({
    accountName: row.accountName,
    institution: row.institutionName ? { name: row.institutionName } : null,
  });
}

/** 列 hover：补出行内看不到的机构/卡号/非本位币。 */
function accountHover(row: AccountNameRow) {
  return row.accountHoverTitle?.trim() || accountText(row);
}

function sumBy<T>(items: T[], read: (item: T) => number) {
  return items.reduce((sum, item) => sum + read(item), 0);
}

/** 移动端卡片里的小指标格：label 一行 + 数值一行。 */
function MobileMetric({ label, value, className }: { label: string; value: string; className?: string }) {
  return (
    <div className="min-w-0">
      <div className="text-[11px] leading-4 text-slate-500">{label}</div>
      <div className={`truncate text-xs font-medium leading-5 tabular-nums ${className ?? "text-slate-700"}`}>{value}</div>
    </div>
  );
}

/**
 * Sorting for a grouped (tree) table: detail rows always stay attached to their
 * group, and groups are ordered by the group header's own value for the column.
 */
function makeGroupedSort<T extends GroupedRow>() {
  return (
    rows: T[],
    sortState: AdvancedDataTableSortState | null,
    columns: AdvancedDataTableColumn<T>[],
  ): T[] => {
    if (!sortState) return rows;
    const readValue = columns.find((column) => column.key === sortState.key)?.sortValue;
    if (!readValue) return rows;
    const direction = sortState.direction === "asc" ? 1 : -1;
    const groupValue = new Map<string, string | number | null | undefined>();
    const groupIndex = new Map<string, number>();
    rows.forEach((row, index) => {
      if (row.isGroup) {
        groupValue.set(row.groupId, readValue(row));
        groupIndex.set(row.groupId, index);
      }
    });
    return [...rows].sort((left, right) => {
      if (left.groupId === right.groupId) return left.order - right.order;
      const leftValue = groupValue.get(left.groupId);
      const rightValue = groupValue.get(right.groupId);
      const leftEmpty = leftValue == null || leftValue === "";
      const rightEmpty = rightValue == null || rightValue === "";
      if (leftEmpty || rightEmpty) {
        if (leftEmpty && rightEmpty) return (groupIndex.get(left.groupId) ?? 0) - (groupIndex.get(right.groupId) ?? 0);
        return leftEmpty ? 1 : -1;
      }
      const compared = typeof leftValue === "number" && typeof rightValue === "number"
        ? leftValue - rightValue
        : String(leftValue).localeCompare(String(rightValue), "zh-CN", { numeric: true });
      if (compared !== 0) return compared * direction;
      return (groupIndex.get(left.groupId) ?? 0) - (groupIndex.get(right.groupId) ?? 0);
    });
  };
}

function groupRows<T>(rows: T[], readKey: (row: T) => string, readLabel: (row: T) => string, readAccount: (row: T) => string) {
  const buckets = new Map<string, GroupBucket<T>>();
  for (const row of rows) {
    const key = readKey(row);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { key, label: readLabel(row), accountLabel: readAccount(row), items: [] };
      buckets.set(key, bucket);
    }
    bucket.items.push(row);
  }
  return Array.from(buckets.values());
}

function useExpandableGroups<T extends GroupedRow>(groups: RowGroup<T>[]) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());

  const flatRows = useMemo(() => {
    const out: T[] = [];
    for (const group of groups) {
      out.push(group.header);
      if (expanded.has(group.header.groupId)) out.push(...group.details);
    }
    return out;
  }, [groups, expanded]);

  const toggle = useCallback((groupId: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  }, []);

  const allExpanded = groups.length > 0 && groups.every((group) => expanded.has(group.header.groupId));
  const toggleAll = useCallback(() => {
    setExpanded((current) => {
      if (groups.length > 0 && groups.every((group) => current.has(group.header.groupId))) return new Set();
      return new Set(groups.map((group) => group.header.groupId));
    });
  }, [groups]);

  return { flatRows, expanded, toggle, toggleAll, allExpanded };
}

export function FundHoldingReport({ rows, clearedRows, totals, isRedUp, groupMode }: Props) {
  const currency = rows[0]?.currency || clearedRows[0]?.currency || "CNY";
  const { t } = useI18n();
  const router = useRouter();

  const groupByCompany = groupMode === "company";
  const unclassified = t("fundHoldingReport.unclassifiedCompany");
  const fundCountLabel = useCallback(
    (count: number) => t("fundHoldingReport.fundCount", { count }),
    [t],
  );
  const accountCountLabel = useCallback(
    (count: number) => t("fundHoldingReport.accountCount", { count }),
    [t],
  );

  const holdingGroups = useMemo<RowGroup<HoldingRow>[]>(() => {
    const buckets = groupRows(
      rows,
      (row) => (groupByCompany ? (row.fundCompany || unclassified) : row.accountId),
      (row) => (groupByCompany ? (row.fundCompany || unclassified) : accountText(row)),
      (row) => accountText(row),
    );
    return buckets.map((bucket) => {
      const items = [...bucket.items].sort((left, right) => right.marketValue - left.marketValue);
      const groupId = `h::${bucket.key}`;
      const units = sumBy(items, (row) => row.units);
      const cost = sumBy(items, (row) => row.cost);
      const marketValue = sumBy(items, (row) => row.marketValue);
      const floatingPnL = sumBy(items, (row) => row.floatingPnL);
      const fundCount = new Set(items.map((row) => row.fundCode)).size;
      const accountCount = new Set(items.map((row) => row.accountId)).size;
      const header: HoldingRow = {
        id: groupId,
        groupId,
        order: 0,
        isGroup: true,
        label: groupByCompany ? bucket.label : fundCountLabel(fundCount),
        subLabel: groupByCompany ? fundCountLabel(fundCount) : "",
        title: groupByCompany ? `${bucket.label} · ${fundCountLabel(fundCount)}` : bucket.accountLabel,
        accountLabel: groupByCompany ? accountCountLabel(accountCount) : bucket.accountLabel,
        accountTitle: groupByCompany ? "" : items[0] ? accountHover(items[0]) : "",
        units,
        // Per-fund attributes are meaningless on an aggregated line.
        avgCost: null,
        nav: null,
        navDate: "",
        cost,
        marketValue,
        floatingPnL,
        floatingPnLRate: cost > 0 ? floatingPnL / cost : 0,
        historicalProfit: sumBy(items, (row) => row.historicalProfit),
        totalProfit: sumBy(items, (row) => row.totalProfit),
        currency: items[0]?.currency ?? "CNY",
      };
      const details: HoldingRow[] = items.map((row, index) => ({
        id: `${groupId}::${row.id}`,
        groupId,
        order: index + 1,
        isGroup: false,
        label: row.fundName,
        subLabel: row.fundCode && row.fundCode !== row.fundName ? row.fundCode : "",
        title: `${row.fundName}${row.fundCode ? ` ${row.fundCode}` : ""}`,
        accountId: row.accountId,
        fundCode: row.fundCode,
        accountLabel: groupByCompany ? accountText(row) : "",
        accountTitle: groupByCompany ? accountHover(row) : "",
        units: row.units,
        avgCost: row.avgCost,
        nav: row.nav,
        navDate: row.navDate,
        cost: row.cost,
        marketValue: row.marketValue,
        floatingPnL: row.floatingPnL,
        floatingPnLRate: row.floatingPnLRate,
        historicalProfit: row.historicalProfit,
        totalProfit: row.totalProfit,
        currency: row.currency,
      }));
      return { header, details };
    });
  }, [rows, groupByCompany, unclassified, fundCountLabel, accountCountLabel]);

  const clearedGroups = useMemo<RowGroup<ClearedRow>[]>(() => {
    const buckets = groupRows(
      clearedRows,
      (row) => (groupByCompany ? (row.fundCompany || unclassified) : row.accountId),
      (row) => (groupByCompany ? (row.fundCompany || unclassified) : accountText(row)),
      (row) => accountText(row),
    );
    return buckets.map((bucket) => {
      const items = [...bucket.items].sort((left, right) => right.historicalProfit - left.historicalProfit);
      const groupId = `c::${bucket.key}`;
      const totalInvested = sumBy(items, (row) => row.totalInvested);
      const historicalProfit = sumBy(items, (row) => row.historicalProfit);
      const fundCount = new Set(items.map((row) => row.fundCode)).size;
      const accountCount = new Set(items.map((row) => row.accountId)).size;
      const firstBuys = items.map((row) => row.firstBuyDate).filter(Boolean).sort();
      const clearedDates = items.map((row) => row.clearedDate).filter(Boolean).sort();
      const header: ClearedRow = {
        id: groupId,
        groupId,
        order: 0,
        isGroup: true,
        label: groupByCompany ? bucket.label : fundCountLabel(fundCount),
        subLabel: groupByCompany ? fundCountLabel(fundCount) : "",
        title: groupByCompany ? `${bucket.label} · ${fundCountLabel(fundCount)}` : bucket.accountLabel,
        accountLabel: groupByCompany ? accountCountLabel(accountCount) : bucket.accountLabel,
        accountTitle: groupByCompany ? "" : items[0] ? accountHover(items[0]) : "",
        firstBuyDate: firstBuys[0] ?? "",
        clearedDate: clearedDates[clearedDates.length - 1] ?? "",
        totalInvested,
        totalBuyAmount: sumBy(items, (row) => row.totalBuyAmount),
        totalRedeemAmount: sumBy(items, (row) => row.totalRedeemAmount),
        historicalProfit,
        returnRate: totalInvested > 0 ? historicalProfit / totalInvested : 0,
        currency: items[0]?.currency ?? "CNY",
      };
      const details: ClearedRow[] = items.map((row, index) => ({
        id: `${groupId}::${row.id}`,
        groupId,
        order: index + 1,
        isGroup: false,
        label: row.fundName,
        subLabel: row.fundCode && row.fundCode !== row.fundName ? row.fundCode : "",
        title: `${row.fundName}${row.fundCode ? ` ${row.fundCode}` : ""}`,
        accountId: row.accountId,
        fundCode: row.fundCode,
        accountLabel: groupByCompany ? accountText(row) : "",
        accountTitle: groupByCompany ? accountHover(row) : "",
        firstBuyDate: row.firstBuyDate,
        clearedDate: row.clearedDate,
        totalInvested: row.totalInvested,
        totalBuyAmount: row.totalBuyAmount,
        totalRedeemAmount: row.totalRedeemAmount,
        historicalProfit: row.historicalProfit,
        returnRate: row.returnRate,
        currency: row.currency,
      }));
      return { header, details };
    });
  }, [clearedRows, groupByCompany, unclassified, fundCountLabel, accountCountLabel]);

  const holdings = useExpandableGroups(holdingGroups);
  const cleared = useExpandableGroups(clearedGroups);

  // 基金统计表的明细行 = 某个账户里的某一只基金，点行直接进入该基金的持仓/交易明细。
  // 分组行（按账户或按基金公司汇总）没有单一基金身份，保持不可点。
  const detailHref = useCallback((row: HoldingRow | ClearedRow) => (
    row.accountId && row.fundCode
      ? `/funds/${encodeURIComponent(row.accountId)}/${encodeURIComponent(row.fundCode)}`
      : null
  ), []);
  const openFundDetail = useCallback((row: HoldingRow | ClearedRow) => {
    const href = detailHref(row);
    if (href) router.push(href);
  }, [detailHref, router]);

  const expandToggle = (isOpen: boolean, groupId: string, onToggle: (groupId: string) => void) => (
    <button
      type="button"
      className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-slate-400 hover:bg-slate-200 hover:text-slate-700"
      title={t(isOpen ? "fundHoldingReport.collapseAll" : "fundHoldingReport.expandAll")}
      aria-label={t(isOpen ? "fundHoldingReport.collapseAll" : "fundHoldingReport.expandAll")}
      aria-expanded={isOpen}
      onClick={() => onToggle(groupId)}
    >
      {isOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
    </button>
  );

  const holdingColumns = useMemo<AdvancedDataTableColumn<HoldingRow>[]>(() => [
    {
      key: "fund",
      label: groupByCompany ? t("fundHoldingReport.colFundCompany") : t("fundHoldingReport.colFund"),
      width: 216,
      align: "left",
      filterText: (row) => `${row.label} ${row.subLabel}`,
      sortValue: (row) => row.label,
      render: (row) => (row.isGroup ? (
        <span className="flex min-w-0 items-center gap-1">
          {expandToggle(holdings.expanded.has(row.groupId), row.groupId, holdings.toggle)}
          <span className="truncate font-medium text-slate-800">{row.label}</span>
          {row.subLabel ? <span className="shrink-0 text-[11px] text-slate-500">{row.subLabel}</span> : null}
        </span>
      ) : (
        <span className="block truncate pl-5 text-xs text-slate-700" title={row.title}>
          {row.label}
          {row.subLabel ? <span className="ml-1 text-[11px] text-slate-500">{row.subLabel}</span> : null}
        </span>
      )),
    },
    {
      key: "account",
      label: t("fundHoldingReport.colAccount"),
      width: 168,
      align: "left",
      filterText: (row) => row.accountLabel,
      sortValue: (row) => row.accountLabel,
      render: (row) => (
        <span className="block truncate text-slate-600" title={row.accountTitle || row.accountLabel}>{row.accountLabel}</span>
      ),
    },
    {
      key: "units",
      label: t("fundHoldingReport.colUnits"),
      width: 96,
      align: "right",
      filterText: (row) => String(row.units),
      sortValue: (row) => row.units,
      render: (row) => <span className="tabular-nums">{formatMoney(row.units)}</span>,
    },
    {
      key: "avgCost",
      label: t("fundHoldingReport.colAvgCost"),
      width: 88,
      align: "right",
      filterText: (row) => (row.avgCost == null ? "" : String(row.avgCost)),
      sortValue: (row) => row.avgCost,
      render: (row) => <span className="tabular-nums">{row.avgCost == null ? "-" : formatMoney(row.avgCost)}</span>,
    },
    {
      key: "nav",
      label: t("fundHoldingReport.colNav"),
      width: 104,
      align: "right",
      filterText: (row) => (row.nav == null ? "" : String(row.nav)),
      sortValue: (row) => row.nav,
      render: (row) => (
        <span className="tabular-nums">
          {row.nav == null ? "-" : formatMoney(row.nav)}
          {row.navDate ? <span className="ml-1 text-[11px] text-slate-400">({formatCompactDate(row.navDate)})</span> : null}
        </span>
      ),
    },
    {
      key: "cost",
      label: t("fundHoldingReport.colCost"),
      width: 104,
      align: "right",
      filterText: (row) => String(row.cost),
      sortValue: (row) => row.cost,
      render: (row) => <span className="tabular-nums">{formatCurrencyMoney(row.cost, row.currency)}</span>,
    },
    {
      key: "marketValue",
      label: t("fundHoldingReport.colMarketValue"),
      width: 104,
      align: "right",
      filterText: (row) => String(row.marketValue),
      sortValue: (row) => row.marketValue,
      render: (row) => <span className="tabular-nums">{formatCurrencyMoney(row.marketValue, row.currency)}</span>,
    },
    {
      key: "floatingPnL",
      label: t("fundHoldingReport.colFloatingPnL"),
      width: 104,
      align: "right",
      filterText: (row) => String(row.floatingPnL),
      sortValue: (row) => row.floatingPnL,
      render: (row) => (
        <span className={`tabular-nums ${valueClass(row.floatingPnL, isRedUp)}`}>{formatSignedCurrencyMoney(row.floatingPnL, row.currency)}</span>
      ),
    },
    {
      key: "floatingPnLRate",
      label: t("fundHoldingReport.colFloatingPnLRate"),
      width: 88,
      align: "right",
      filterText: (row) => String(row.floatingPnLRate),
      sortValue: (row) => row.floatingPnLRate,
      render: (row) => (
        <span className={`tabular-nums ${valueClass(row.floatingPnLRate, isRedUp)}`}>{formatPercent(row.floatingPnLRate)}</span>
      ),
    },
    {
      key: "historicalProfit",
      label: t("fundHoldingReport.colRealized"),
      width: 104,
      align: "right",
      filterText: (row) => String(row.historicalProfit),
      sortValue: (row) => row.historicalProfit,
      render: (row) => (
        <span className={`tabular-nums ${valueClass(row.historicalProfit, isRedUp)}`}>{formatSignedCurrencyMoney(row.historicalProfit, row.currency)}</span>
      ),
    },
    {
      key: "totalProfit",
      label: t("fundHoldingReport.colTotalPnL"),
      width: 104,
      align: "right",
      filterText: (row) => String(row.totalProfit),
      sortValue: (row) => row.totalProfit,
      render: (row) => (
        <span className={`tabular-nums ${valueClass(row.totalProfit, isRedUp)}`}>{formatSignedCurrencyMoney(row.totalProfit, row.currency)}</span>
      ),
    },
  ], [groupByCompany, isRedUp, t, holdings.expanded, holdings.toggle]);

  const clearedColumns = useMemo<AdvancedDataTableColumn<ClearedRow>[]>(() => [
    {
      key: "fund",
      label: groupByCompany ? t("fundHoldingReport.colFundCompany") : t("fundHoldingReport.colFund"),
      width: 216,
      align: "left",
      filterText: (row) => `${row.label} ${row.subLabel}`,
      sortValue: (row) => row.label,
      render: (row) => (row.isGroup ? (
        <span className="flex min-w-0 items-center gap-1">
          {expandToggle(cleared.expanded.has(row.groupId), row.groupId, cleared.toggle)}
          <span className="truncate font-medium text-slate-800">{row.label}</span>
          {row.subLabel ? <span className="shrink-0 text-[11px] text-slate-500">{row.subLabel}</span> : null}
        </span>
      ) : (
        <span className="block truncate pl-5 text-xs text-slate-700" title={row.title}>
          {row.label}
          {row.subLabel ? <span className="ml-1 text-[11px] text-slate-500">{row.subLabel}</span> : null}
        </span>
      )),
    },
    {
      key: "account",
      label: t("fundHoldingReport.colAccount"),
      width: 168,
      align: "left",
      filterText: (row) => row.accountLabel,
      sortValue: (row) => row.accountLabel,
      render: (row) => (
        <span className="block truncate text-slate-600" title={row.accountTitle || row.accountLabel}>{row.accountLabel}</span>
      ),
    },
    {
      key: "firstBuyDate",
      label: t("fundHoldingReport.colFirstBuy"),
      width: 96,
      align: "right",
      filterText: (row) => row.firstBuyDate,
      sortValue: (row) => row.firstBuyDate,
      render: (row) => <span className="tabular-nums text-slate-700">{formatCompactDate(row.firstBuyDate) || "-"}</span>,
    },
    {
      key: "clearedDate",
      label: t("fundHoldingReport.colClearedDate"),
      width: 96,
      align: "right",
      filterText: (row) => row.clearedDate,
      sortValue: (row) => row.clearedDate,
      render: (row) => <span className="tabular-nums text-slate-700">{formatCompactDate(row.clearedDate) || "-"}</span>,
    },
    {
      key: "totalInvested",
      label: t("fundHoldingReport.colTotalInvested"),
      width: 104,
      align: "right",
      filterText: (row) => String(row.totalInvested),
      sortValue: (row) => row.totalInvested,
      render: (row) => <span className="tabular-nums">{formatCurrencyMoney(row.totalInvested, row.currency)}</span>,
    },
    {
      key: "totalBuyAmount",
      label: t("fundHoldingReport.colBuyAmount"),
      width: 104,
      align: "right",
      filterText: (row) => String(row.totalBuyAmount),
      sortValue: (row) => row.totalBuyAmount,
      render: (row) => <span className="tabular-nums">{formatCurrencyMoney(row.totalBuyAmount, row.currency)}</span>,
    },
    {
      key: "totalRedeemAmount",
      label: t("fundHoldingReport.colRedeemAmount"),
      width: 104,
      align: "right",
      filterText: (row) => String(row.totalRedeemAmount),
      sortValue: (row) => row.totalRedeemAmount,
      render: (row) => <span className="tabular-nums">{formatCurrencyMoney(row.totalRedeemAmount, row.currency)}</span>,
    },
    {
      key: "historicalProfit",
      label: t("fundHoldingReport.colRealized"),
      width: 104,
      align: "right",
      filterText: (row) => String(row.historicalProfit),
      sortValue: (row) => row.historicalProfit,
      render: (row) => (
        <span className={`tabular-nums ${valueClass(row.historicalProfit, isRedUp)}`}>{formatSignedCurrencyMoney(row.historicalProfit, row.currency)}</span>
      ),
    },
    {
      key: "returnRate",
      label: t("fundHoldingReport.colReturnRate"),
      width: 88,
      align: "right",
      filterText: (row) => String(row.returnRate),
      sortValue: (row) => row.returnRate,
      render: (row) => (
        <span className={`tabular-nums ${valueClass(row.returnRate, isRedUp)}`}>{formatPercent(row.returnRate)}</span>
      ),
    },
  ], [groupByCompany, isRedUp, t, cleared.expanded, cleared.toggle]);

  const sortHoldings = useMemo(() => makeGroupedSort<HoldingRow>(), []);
  const sortCleared = useMemo(() => makeGroupedSort<ClearedRow>(), []);

  const holdingSummaryRow = useMemo<AdvancedDataTableSummaryRow | undefined>(() => {
    if (holdingGroups.length === 0) return undefined;
    return {
      cells: {
        fund: <span className="text-xs font-medium text-slate-700">{t("common.total")}</span>,
        cost: <span className="tabular-nums text-xs text-slate-700">{formatCurrencyMoney(totals.cost, currency)}</span>,
        marketValue: <span className="tabular-nums text-xs text-slate-700">{formatCurrencyMoney(totals.marketValue, currency)}</span>,
        floatingPnL: (
          <span className={`tabular-nums text-xs ${valueClass(totals.floatingPnL, isRedUp)}`}>{formatSignedCurrencyMoney(totals.floatingPnL, currency)}</span>
        ),
        floatingPnLRate: (
          <span className={`tabular-nums text-xs ${valueClass(totals.floatingPnLRate, isRedUp)}`}>{formatPercent(totals.floatingPnLRate)}</span>
        ),
        historicalProfit: (
          <span className={`tabular-nums text-xs ${valueClass(totals.historicalProfit, isRedUp)}`}>{formatSignedCurrencyMoney(totals.historicalProfit, currency)}</span>
        ),
        totalProfit: (
          <span className={`tabular-nums text-xs ${valueClass(totals.totalProfit, isRedUp)}`}>{formatSignedCurrencyMoney(totals.totalProfit, currency)}</span>
        ),
      },
      rowClassName: "bg-slate-50",
      cellClassName: "text-xs",
    };
  }, [holdingGroups.length, totals, currency, isRedUp, t]);

  const clearedSummaryRow = useMemo<AdvancedDataTableSummaryRow | undefined>(() => {
    if (clearedGroups.length === 0) return undefined;
    return {
      cells: {
        fund: <span className="text-xs font-medium text-slate-700">{t("common.total")}</span>,
        totalInvested: (
          <span className="tabular-nums text-xs text-slate-700">{formatCurrencyMoney(totals.clearedTotalInvested, currency)}</span>
        ),
        historicalProfit: (
          <span className={`tabular-nums text-xs ${valueClass(totals.clearedHistoricalProfit, isRedUp)}`}>{formatSignedCurrencyMoney(totals.clearedHistoricalProfit, currency)}</span>
        ),
      },
      rowClassName: "bg-slate-50",
      cellClassName: "text-xs",
    };
  }, [clearedGroups.length, totals, currency, isRedUp, t]);

  const best = [...rows].sort((a, b) => b.totalProfit - a.totalProfit)[0] ?? null;
  const worst = [...rows].sort((a, b) => a.totalProfit - b.totalProfit)[0] ?? null;

  const expandAllButton = (allExpanded: boolean, onToggle: () => void) => (
    <button
      type="button"
      className="shrink-0 rounded border border-slate-200 px-2 py-0.5 text-[11px] text-slate-500 hover:border-slate-300 hover:text-slate-700"
      onClick={onToggle}
    >
      {t(allExpanded ? "fundHoldingReport.collapseAll" : "fundHoldingReport.expandAll")}
    </button>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="grid shrink-0 grid-cols-2 gap-3 md:grid-cols-6">
        {[
          { key: "marketValue", labelKey: "fundHoldingReport.summary.marketValue", value: formatCurrencyMoney(totals.marketValue, currency), className: "text-slate-800" },
          { key: "cost", labelKey: "fundHoldingReport.summary.cost", value: formatCurrencyMoney(totals.cost, currency), className: "text-slate-800" },
          { key: "floatingPnL", labelKey: "fundHoldingReport.summary.floatingPnL", value: formatSignedCurrencyMoney(totals.floatingPnL, currency), className: valueClass(totals.floatingPnL, isRedUp) },
          { key: "historicalProfit", labelKey: "fundHoldingReport.summary.historicalProfit", value: formatSignedCurrencyMoney(totals.historicalProfit, currency), className: valueClass(totals.historicalProfit, isRedUp) },
          { key: "clearedHistoricalProfit", labelKey: "fundHoldingReport.summary.clearedHistoricalProfit", value: formatSignedCurrencyMoney(totals.clearedHistoricalProfit, currency), className: valueClass(totals.clearedHistoricalProfit, isRedUp) },
          { key: "holdingCount", labelKey: "fundHoldingReport.summary.holdingCount", value: `${totals.holdingCount} / ${totals.clearedCount}`, className: "text-slate-800" },
        ].map((item) => (
          <div key={item.key} className="rounded-lg border border-slate-200 bg-white p-3">
            <div className="text-[11px] text-slate-500">{t(item.labelKey)}</div>
            <div className={`mt-1 text-base font-semibold tabular-nums ${item.className}`}>{item.value}</div>
          </div>
        ))}
      </div>

      {/* 货基与开放式基金口径不同：前者市值 = 份额 × 1、收益靠份额结转，后者靠净值。 */}
      <div className="grid shrink-0 grid-cols-1 gap-3 md:grid-cols-2">
        {[
          { key: "open", labelKey: "fundHoldingReport.bucket.openFund", bucket: totals.openFund },
          { key: "money", labelKey: "fundHoldingReport.bucket.moneyFund", bucket: totals.moneyFund },
        ].map((item) => (
          <div key={item.key} className="rounded-lg border border-slate-200 bg-white px-3 py-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-medium text-slate-600">{t(item.labelKey)}</span>
              <span className="text-[10px] text-slate-400">
                {item.bucket.holdingCount} {t("fundHoldingReport.bucket.countUnit")}
              </span>
            </div>
            <div className="mt-1 flex items-center justify-between gap-3 text-xs tabular-nums">
              <span className="text-slate-500">
                {t("fundHoldingReport.bucket.marketValue")} {formatCurrencyMoney(item.bucket.marketValue, currency)}
              </span>
              <span className={valueClass(item.bucket.totalProfit, isRedUp)}>
                {t("fundHoldingReport.bucket.profit")} {formatSignedCurrencyMoney(item.bucket.totalProfit, currency)}
              </span>
            </div>
          </div>
        ))}
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-slate-200 bg-white">
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-slate-100 px-3 py-2">
          <div className="shrink-0 whitespace-nowrap text-sm font-medium text-slate-800">{t("fundHoldingReport.holdingsTitle")}</div>
          <div className="flex min-w-0 items-center gap-3">
            <div className="truncate text-xs text-slate-500">
              {best
                ? t("fundHoldingReport.bestHolding")
                    .replace("{name}", best.fundName)
                    .replace("{amount}", formatSignedCurrencyMoney(best.totalProfit, best.currency))
                : t("fundHoldingReport.noHoldings")}
              {worst && worst.id !== best?.id
                ? ` · ${t("fundHoldingReport.worstHolding")
                    .replace("{name}", worst.fundName)
                    .replace("{amount}", formatSignedCurrencyMoney(worst.totalProfit, worst.currency))}`
                : ""}
            </div>
            {holdingGroups.length > 0 ? expandAllButton(holdings.allExpanded, holdings.toggleAll) : null}
          </div>
        </div>
        {/* 移动端：分组卡片（11 列表格 minTableWidth=1280；展开状态与桌面表格共用同一 hook） */}
        <div className="min-h-0 flex-1 divide-y divide-slate-100 overflow-y-auto desktop:hidden">
          {holdingGroups.length === 0 ? (
            <div className="px-4 py-10 text-center text-sm text-slate-400">{t("fundHoldingReport.empty")}</div>
          ) : holdingGroups.map((group) => {
            const open = holdings.expanded.has(group.header.groupId);
            return (
              <div key={group.header.id}>
                <button
                  type="button"
                  onClick={() => holdings.toggle(group.header.groupId)}
                  className="flex w-full items-center gap-2 px-3 py-2.5 text-left active:bg-slate-50"
                >
                  {open ? <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-400" />}
                  <span className="min-w-0 flex-1" title={group.header.title}>
                    <span className="block truncate text-sm font-medium text-slate-800">
                      {groupByCompany ? group.header.label : group.header.accountLabel}
                    </span>
                    <span className="block truncate text-[11px] text-slate-500">
                      {groupByCompany
                        ? [group.header.subLabel, group.header.accountLabel].filter(Boolean).join(" · ")
                        : group.header.label}
                    </span>
                  </span>
                  <span className="shrink-0 text-right">
                    <span className="block text-sm font-semibold tabular-nums text-slate-900">
                      {formatCurrencyMoney(group.header.marketValue, group.header.currency)}
                    </span>
                    <span className={`block text-xs tabular-nums ${valueClass(group.header.floatingPnL, isRedUp)}`}>
                      {formatSignedCurrencyMoney(group.header.floatingPnL, group.header.currency)} · {formatPercent(group.header.floatingPnLRate)}
                    </span>
                  </span>
                </button>
                {open ? group.details.map((row) => (
                  <a
                    key={row.id}
                    href={detailHref(row) ?? undefined}
                    className="block bg-slate-50/60 px-3 pb-2.5 pl-9 pt-1 active:bg-blue-50/60"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="min-w-0 truncate text-sm text-slate-800" title={row.title}>
                        {row.label}
                        {row.subLabel ? <span className="ml-1 text-[11px] text-slate-500">{row.subLabel}</span> : null}
                      </span>
                      <span className="shrink-0 text-xs tabular-nums text-slate-700">{formatCurrencyMoney(row.marketValue, row.currency)}</span>
                    </div>
                    {row.accountLabel ? (
                      <div className="mt-0.5 truncate text-xs text-slate-500" title={row.accountTitle || row.accountLabel}>{row.accountLabel}</div>
                    ) : null}
                    <div className="mt-1.5 grid grid-cols-2 gap-x-3 gap-y-1">
                      <MobileMetric label={t("fundHoldingReport.colUnits")} value={`${formatMoney(row.units)}${row.avgCost == null ? "" : ` × ${formatMoney(row.avgCost)}`} `} />
                      <MobileMetric label={t("fundHoldingReport.colNav")} value={row.nav == null ? "-" : `${formatMoney(row.nav)}${row.navDate ? ` (${formatCompactDate(row.navDate)})` : ""}`} />
                      <MobileMetric label={t("fundHoldingReport.colCost")} value={formatCurrencyMoney(row.cost, row.currency)} />
                      <MobileMetric label={t("fundHoldingReport.colFloatingPnL")} value={`${formatSignedCurrencyMoney(row.floatingPnL, row.currency)} (${formatPercent(row.floatingPnLRate)})`} className={valueClass(row.floatingPnL, isRedUp)} />
                      <MobileMetric label={t("fundHoldingReport.colRealized")} value={formatSignedCurrencyMoney(row.historicalProfit, row.currency)} className={valueClass(row.historicalProfit, isRedUp)} />
                      <MobileMetric label={t("fundHoldingReport.colTotalPnL")} value={formatSignedCurrencyMoney(row.totalProfit, row.currency)} className={valueClass(row.totalProfit, isRedUp)} />
                    </div>
                  </a>
                )) : null}
              </div>
            );
          })}
          {holdingGroups.length > 0 ? (
            <div className="flex items-center justify-between bg-slate-50 px-3 py-2.5">
              <span className="text-xs font-semibold text-slate-700">{t("common.total")}</span>
              <span className="flex items-center gap-2">
                <span className="text-xs tabular-nums text-slate-700">{formatCurrencyMoney(totals.marketValue, currency)}</span>
                <span className={`text-sm font-semibold tabular-nums ${valueClass(totals.totalProfit, isRedUp)}`}>{formatSignedCurrencyMoney(totals.totalProfit, currency)}</span>
              </span>
            </div>
          ) : null}
        </div>
        <div className="hidden min-h-0 flex-1 desktop:block">
          <AdvancedDataTable
            storageKey={`mmh_fund_report_holdings_v2:${groupMode}`}
            columns={holdingColumns}
            rows={holdings.flatRows}
            rowKey={(row) => row.id}
            rowClassName={(row) => (row.isGroup ? "" : detailHref(row) ? "bg-slate-50/60 cursor-pointer hover:bg-blue-50/60" : "bg-slate-50/60")}
            onRowClick={(row) => { if (!row.isGroup) openFundDetail(row); }}
            emptyText={t("fundHoldingReport.empty")}
            minTableWidth={1280}
            showFilters={false}
            fillHeight
            toolbarMode="none"
            draggableRows={false}
            sortRows={sortHoldings}
            summaryRow={holdingSummaryRow}
            resetKey={groupMode}
          />
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-slate-200 bg-white">
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-slate-100 px-3 py-2">
          <div className="shrink-0 whitespace-nowrap text-sm font-medium text-slate-800">{t("fundHoldingReport.clearedTitle")}</div>
          <div className="flex min-w-0 items-center gap-3">
            <div className="text-xs text-slate-500">{t("fundHoldingReport.clearedCount", { count: totals.clearedCount })}</div>
            {clearedGroups.length > 0 ? expandAllButton(cleared.allExpanded, cleared.toggleAll) : null}
          </div>
        </div>
        {/* 移动端：已清仓分组卡片 */}
        <div className="min-h-0 flex-1 divide-y divide-slate-100 overflow-y-auto desktop:hidden">
          {clearedGroups.length === 0 ? (
            <div className="px-4 py-10 text-center text-sm text-slate-400">{t("fundHoldingReport.noCleared")}</div>
          ) : clearedGroups.map((group) => {
            const open = cleared.expanded.has(group.header.groupId);
            return (
              <div key={group.header.id}>
                <button
                  type="button"
                  onClick={() => cleared.toggle(group.header.groupId)}
                  className="flex w-full items-center gap-2 px-3 py-2.5 text-left active:bg-slate-50"
                >
                  {open ? <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-400" />}
                  <span className="min-w-0 flex-1" title={group.header.title}>
                    <span className="block truncate text-sm font-medium text-slate-800">
                      {groupByCompany ? group.header.label : group.header.accountLabel}
                    </span>
                    <span className="block truncate text-[11px] text-slate-500">
                      {groupByCompany
                        ? [group.header.subLabel, group.header.accountLabel].filter(Boolean).join(" · ")
                        : group.header.label}
                    </span>
                  </span>
                  <span className="shrink-0 text-right">
                    <span className="block text-sm font-semibold tabular-nums text-slate-900">
                      {formatCurrencyMoney(group.header.totalInvested, group.header.currency)}
                    </span>
                    <span className={`block text-xs tabular-nums ${valueClass(group.header.historicalProfit, isRedUp)}`}>
                      {formatSignedCurrencyMoney(group.header.historicalProfit, group.header.currency)} · {formatPercent(group.header.returnRate)}
                    </span>
                  </span>
                </button>
                {open ? group.details.map((row) => (
                  <a
                    key={row.id}
                    href={detailHref(row) ?? undefined}
                    className="block bg-slate-50/60 px-3 pb-2.5 pl-9 pt-1 active:bg-blue-50/60"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="min-w-0 truncate text-sm text-slate-800" title={row.title}>
                        {row.label}
                        {row.subLabel ? <span className="ml-1 text-[11px] text-slate-500">{row.subLabel}</span> : null}
                      </span>
                      <span className={`shrink-0 text-xs font-medium tabular-nums ${valueClass(row.historicalProfit, isRedUp)}`}>
                        {formatSignedCurrencyMoney(row.historicalProfit, row.currency)}
                      </span>
                    </div>
                    {row.accountLabel ? (
                      <div className="mt-0.5 truncate text-xs text-slate-500" title={row.accountTitle || row.accountLabel}>{row.accountLabel}</div>
                    ) : null}
                    <div className="mt-1.5 grid grid-cols-2 gap-x-3 gap-y-1">
                      <MobileMetric label={t("fundHoldingReport.colFirstBuy")} value={formatCompactDate(row.firstBuyDate) || "-"} />
                      <MobileMetric label={t("fundHoldingReport.colClearedDate")} value={formatCompactDate(row.clearedDate) || "-"} />
                      <MobileMetric label={t("fundHoldingReport.colTotalInvested")} value={formatCurrencyMoney(row.totalInvested, row.currency)} />
                      <MobileMetric label={t("fundHoldingReport.colRedeemAmount")} value={formatCurrencyMoney(row.totalRedeemAmount, row.currency)} />
                      <MobileMetric label={t("fundHoldingReport.colReturnRate")} value={formatPercent(row.returnRate)} className={valueClass(row.returnRate, isRedUp)} />
                    </div>
                  </a>
                )) : null}
              </div>
            );
          })}
          {clearedGroups.length > 0 ? (
            <div className="flex items-center justify-between bg-slate-50 px-3 py-2.5">
              <span className="text-xs font-semibold text-slate-700">{t("common.total")}</span>
              <span className={`text-sm font-semibold tabular-nums ${valueClass(totals.clearedHistoricalProfit, isRedUp)}`}>{formatSignedCurrencyMoney(totals.clearedHistoricalProfit, currency)}</span>
            </div>
          ) : null}
        </div>
        <div className="hidden min-h-0 flex-1 desktop:block">
          <AdvancedDataTable
            storageKey={`mmh_fund_report_cleared_v2:${groupMode}`}
            columns={clearedColumns}
            rows={cleared.flatRows}
            rowKey={(row) => row.id}
            rowClassName={(row) => (row.isGroup ? "" : detailHref(row) ? "bg-slate-50/60 cursor-pointer hover:bg-blue-50/60" : "bg-slate-50/60")}
            onRowClick={(row) => { if (!row.isGroup) openFundDetail(row); }}
            emptyText={t("fundHoldingReport.noCleared")}
            minTableWidth={1080}
            showFilters={false}
            fillHeight
            toolbarMode="none"
            draggableRows={false}
            sortRows={sortCleared}
            summaryRow={clearedSummaryRow}
            resetKey={groupMode}
          />
        </div>
      </div>
    </div>
  );
}
