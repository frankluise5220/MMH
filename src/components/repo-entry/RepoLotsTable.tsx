"use client";

import { useCallback, useMemo, useState, type ReactNode } from "react";
import { Pencil, Trash2 } from "lucide-react";

import {
  AdvancedDataTable,
  AdvancedDataTableSelectionBadge,
  ROW_ACTION_BUTTON_BOX_CLASS,
  type AdvancedDataTableColumn,
} from "@/components/AdvancedDataTable";
import { BatchReplacePopoverButton, type BatchReplaceFieldConfig } from "@/components/BatchReplacePopoverButton";
import { BusinessLinkActionButton } from "@/components/BusinessLinkActionButton";
import { useIsMobileDevice } from "@/components/DeviceKindProvider";
import { MobileRecordCards, MobileSummaryGrid } from "@/components/mobile/MobileRecordCards";
import { pnlClassFromRedUp } from "@/lib/client/colors";
import { formatCurrencyMoney, formatMoney } from "@/lib/format";
import { useI18n } from "@/lib/i18n";

/**
 * 股票视图 › 逆回购 页签的存单表。
 *
 * 一行 = 一张存单（2026-12-14 用户裁定）：拆成借出/回款两条腿时，两行会重复显示
 * 同一个「已回款」状态、逻辑不通；合回一行后状态只有一份，手续费、利息、本金、
 * 手续费率、年化、到期日、回款日都在同一行里读全。回款那笔现金流的时间由
 * 「回款日」列单独给出。
 *
 * 数据结构与 `loadRepoShellData().lots` 同构（字段名一致，可直接透传）；
 * 行内编辑 / 删除按借出腿的现金分录（lendEntryId）定位整张存单。
 */
export type RepoLotRow = {
  /** 存单 id（借出腿的 bond_transactions 行 id）。 */
  id: string;
  /** 现金腿数据仍保留的腿级字段：lotId / side / date 在存单行上不填。 */
  lotId?: string;
  side?: "lend" | "return";
  name: string;
  code: string | null;
  termDays: number | null;
  annualRate: number | null;
  principal: number;
  /** 借出时的本金（回款后不变：本金列 / 编辑 / 删除确认按它显示）。 */
  lentPrincipal?: number;
  /** 现金腿自己的日期（存单行不填，用 startDate 交易日期）。 */
  date?: string | null;
  /** 交易日期（借出日）。 */
  startDate: string | null;
  /** 到期日。 */
  maturityDate: string | null;
  /** 回款日（已回款才有）。 */
  clearedDate: string | null;
  occupiedDays: number | null;
  remainingDays: number | null;
  fee: number | null;
  /** 手续费率 %（= 手续费 ÷ 借出本金 × 100）。 */
  feeRatePercent?: number | null;
  expectedInterest: number | null;
  actualInterest: number | null;
  realizedProfit: number;
  status: "open" | "closed";
  /** 这条腿对应的明细分录 id。 */
  entryId?: string | null;
  /** 借出腿的分录 id：编辑 / 删除始终指向整张存单的借出流水。 */
  lendEntryId?: string | null;
  /** 旧字段（存单聚合时的分录 id 列表），保留兼容。 */
  relatedEntryIds?: string[];
  /** 借出的资金账户：行内编辑回填逆回购窗口的「现金账户」。 */
  cashAccountId?: string | null;
  /** 这张存单的资金侧关联条数（> 0 点亮关联图标）。 */
  businessLinkCount?: number;
  /** 关联业务类型标签（悬停提示用）。 */
  businessLinkLabels?: string[];
  /** 借出腿的用户备注（已去掉系统前缀），行内编辑回填用。 */
  note?: string | null;
};

/** 股票视图「逆回购」页签的数据包（`loadRepoShellData` 去掉明细行后的部分）。 */
export type StockRepoPanelData = {
  /** 存单（表格直接读它：一行 = 一张存单）。 */
  lots: RepoLotRow[];
  /** 现金流腿投影（合计口径用：本金/利息按腿汇总），表格不再直接展示。 */
  legs: RepoLotRow[];
  totalPrincipal: number;
  totalExpectedInterest: number;
  totalRealizedProfit: number;
  openCount: number;
};

/** 选中存单后可批量改的字段（落在借出腿上；已回款的连回款腿一起重算）。 */
export type RepoBatchField =
  | "amount"
  | "annualRate"
  | "tradeDate"
  | "maturityDate"
  | "feeRatePercent"
  | "fee"
  | "note";

type Props = {
  rows: RepoLotRow[];
  currency: string;
  minTableWidth?: number;
  /** 编辑一笔逆回购（打开逆回购窗口回填条款）。不传则不显示编辑按钮。 */
  onEdit?: (row: RepoLotRow) => void;
  /** 删除一笔逆回购（连带存单与回款流水）。不传则不显示删除按钮。 */
  onDelete?: (row: RepoLotRow) => void;
  /** 正在删除的存单 id（按钮置灰）。 */
  deletingIds?: ReadonlySet<string>;
  /** 该存单的现金流水已「对账」锁定：编辑只读、删除置灰。 */
  lockedIds?: ReadonlySet<string>;
  /** 批量改字段的可选项（勾选存单后出现）。 */
  batchFields?: BatchReplaceFieldConfig<RepoBatchField>[];
  /** 批量改字段：lotIds 已按存单去重（同一张存单只改一次）。 */
  onBatchApply?: (field: RepoBatchField, value: string, lotIds: string[]) => Promise<string | void>;
  /** 批量改字段（逐行值）：{列名} 公式按行算出的结果不一致时走它，仍落同一批量端点。 */
  onBatchApplyRows?: (field: RepoBatchField, values: Array<{ id: string; value: string }>) => Promise<string | void>;
  /** 工具栏右侧的外挂控件（占款口径切换）：与「表头设置」渲染在同一行。 */
  occupiedModeControl?: ReactNode;
  /** 涨跌配色：true = 红涨绿跌（默认，跟随设置）。已实现收益按它上色。 */
  isRedUp?: boolean;
};

function dash(value: string | null | undefined) {
  return value ? <span className="text-slate-700">{value}</span> : <span className="text-slate-300">-</span>;
}

/** 品种简称（`R-001` / `GC001`）：存单名 `R-001 · 1天期` 的第一段，取不到时退回交易代码。 */
function repoShortCode(row: RepoLotRow): string {
  const short = (row.name ?? "").split(" · ")[0]?.trim();
  return short || row.code || "-";
}

/** 品种名称（`1天期`）：存单名第二段；「（占款N天）」拆掉，占款有独立列。 */
function repoProductName(row: RepoLotRow, fallback = "-"): string {
  const part = (row.name ?? "").split(" · ")[1] ?? "";
  const cleaned = part.replace(/（占款\d+天）/g, "").trim();
  return cleaned || fallback;
}

/** 费率是「百分数本身」（0.001 表示 0.001%），最多保留 5 位有效小数。 */
function ratePercentText(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "-";
  return `${Number(value.toFixed(5))}%`;
}

export function RepoLotsTable({
  rows,
  currency,
  minTableWidth = 1320,
  onEdit,
  onDelete,
  deletingIds,
  lockedIds,
  batchFields,
  onBatchApply,
  onBatchApplyRows,
  occupiedModeControl,
  isRedUp = true,
}: Props) {
  const { t } = useI18n();
  const isMobileDevice = useIsMobileDevice();
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  /** 勾选按「存单」计：一行就是一张存单，批量改条款按它去重。 */
  const selectedLotIds = useMemo(() => {
    const ids = new Set<string>();
    for (const row of rows) {
      if (selectedKeys.has(row.id)) ids.add(row.lotId ?? row.id);
    }
    return ids;
  }, [rows, selectedKeys]);

  const clearSelection = useCallback(() => setSelectedKeys(new Set()), []);

  /** 公式求值取数对象：勾选中的那些行（一行 = 一张存单，引用名来自本表数字列）。 */
  const selectedReferenceRows = useMemo(
    () => rows.filter((row) => selectedKeys.has(row.id)),
    [rows, selectedKeys],
  );

  const columns = useMemo<AdvancedDataTableColumn<RepoLotRow>[]>(() => [
    {
      // 交易日期（借出日）在最左，默认新日期在上（排序由服务端投影给出）。
      key: "date",
      label: t("repoShell.colTradeDate"),
      width: 112,
      minWidth: 96,
      align: "right",
      className: "tabular-nums",
      sortValue: (row) => row.date ?? row.startDate ?? "",
      filterText: (row) => row.date ?? row.startDate ?? null,
      render: (row) => dash(row.date ?? row.startDate ?? null),
    },
    {
      key: "code",
      label: t("repoShell.colCode"),
      width: 88,
      minWidth: 72,
      headerClassName: "text-left",
      className: "font-mono text-[11px] tracking-[0.02em]",
      sortValue: (row) => repoShortCode(row),
      filterText: (row) => repoShortCode(row),
      render: (row) => <span className="whitespace-nowrap text-slate-700">{repoShortCode(row)}</span>,
    },
    {
      key: "product",
      label: t("repoShell.colProductName"),
      width: 112,
      minWidth: 88,
      headerClassName: "text-left",
      className: "px-4",
      sortValue: (row) => repoProductName(row, row.termDays ? t("repoShell.termDays", { days: row.termDays }) : "-"),
      filterText: (row) => `${row.name}`,
      render: (row) => (
        <span className="whitespace-nowrap text-slate-800">
          {repoProductName(row, row.termDays ? t("repoShell.termDays", { days: row.termDays }) : "-")}
        </span>
      ),
    },
    {
      key: "status",
      label: t("stockPanel.repoColStatus"),
      width: 96,
      minWidth: 80,
      headerClassName: "text-left",
      sortValue: (row) => (row.status === "open" ? 0 : 1),
      filterText: (row) =>
        row.status === "closed"
          ? t("stockPanel.repoStatusClosed")
          : (row.remainingDays ?? 0) < 0
            ? t("repoShell.overdue")
            : t("stockPanel.repoStatusOpen"),
      render: (row) => {
        if (row.status === "closed") {
          return (
            <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-500">
              {t("stockPanel.repoStatusClosed")}
            </span>
          );
        }
        if ((row.remainingDays ?? 0) < 0) {
          return (
            <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[11px] text-amber-700">
              {t("repoShell.overdue")}
            </span>
          );
        }
        return (
          <span className="rounded bg-cyan-50 px-1.5 py-0.5 text-[11px] text-cyan-700">
            {t("stockPanel.repoStatusOpen")}
          </span>
        );
      },
    },
    {
      key: "maturityDate",
      label: t("repoShell.colMaturityDate"),
      width: 106,
      minWidth: 92,
      align: "right",
      className: "tabular-nums",
      sortValue: (row) => row.maturityDate ?? "",
      filterText: (row) => row.maturityDate,
      render: (row) => dash(row.maturityDate),
    },
    {
      // 回款日：整单一行时，回款那笔现金流的时间由这一列单独给出。
      key: "clearedDate",
      label: t("repoShell.colClearedDate"),
      width: 106,
      minWidth: 92,
      align: "right",
      className: "tabular-nums",
      sortValue: (row) => row.clearedDate ?? "",
      filterText: (row) => row.clearedDate,
      render: (row) => dash(row.clearedDate),
    },
    {
      key: "occupiedDays",
      label: t("repoShell.colOccupiedDays"),
      width: 96,
      minWidth: 80,
      align: "right",
      className: "tabular-nums",
      filterKind: "numberRange",
      filterText: (row) => (row.occupiedDays == null ? null : String(row.occupiedDays)),
      filterNumber: (row) => row.occupiedDays,
      sortValue: (row) => row.occupiedDays,
      render: (row) =>
        row.occupiedDays == null ? <span className="text-slate-300">-</span> : <span className="text-slate-700">{row.occupiedDays}</span>,
    },
    {
      key: "principal",
      label: t("repoShell.colPrincipal"),
      width: 128,
      minWidth: 96,
      align: "right",
      className: "tabular-nums",
      filterKind: "numberRange",
      // 本金列恒显示借出时的本金（lentPrincipal）：回款后未回款余额归零，但用户
      // 读这张表要的是「这笔当时借出多少」，不是「现在还剩多少没回」。
      filterText: (row) => String(row.lentPrincipal ?? row.principal),
      filterNumber: (row) => row.lentPrincipal ?? row.principal,
      sortValue: (row) => row.lentPrincipal ?? row.principal,
      render: (row) => <span className="text-slate-800">{formatCurrencyMoney(row.lentPrincipal ?? row.principal, currency)}</span>,
    },
    {
      // 借出金额后面依次是成交年化、手续费率（费率）、手续费：同一笔钱「借出多少、
      // 按多少年化、扣多少费率、实扣多少」连成一串，不再被预计利息隔开。
      key: "annualRate",
      label: t("repoShell.colAnnualRate"),
      width: 96,
      minWidth: 78,
      align: "right",
      className: "tabular-nums",
      filterKind: "numberRange",
      filterText: (row) => (row.annualRate == null ? null : String(row.annualRate)),
      filterNumber: (row) => row.annualRate,
      sortValue: (row) => row.annualRate,
      render: (row) =>
        row.annualRate == null ? <span className="text-slate-300">-</span> : <span className="text-slate-700">{row.annualRate.toFixed(3)}%</span>,
    },
    {
      key: "feeRatePercent",
      label: t("repoShell.colFeeRate"),
      width: 104,
      minWidth: 88,
      align: "right",
      className: "tabular-nums",
      filterKind: "numberRange",
      filterText: (row) => (row.feeRatePercent == null ? null : String(row.feeRatePercent)),
      filterNumber: (row) => row.feeRatePercent,
      sortValue: (row) => row.feeRatePercent,
      render: (row) =>
        row.feeRatePercent == null ? (
          <span className="text-slate-300">-</span>
        ) : (
          <span className="text-slate-500">{ratePercentText(row.feeRatePercent)}</span>
        ),
    },
    {
      key: "fee",
      label: t("repoShell.colFee"),
      width: 96,
      minWidth: 80,
      align: "right",
      className: "tabular-nums",
      filterKind: "numberRange",
      filterText: (row) => (row.fee == null ? null : String(row.fee)),
      filterNumber: (row) => row.fee,
      sortValue: (row) => row.fee,
      render: (row) => (row.fee == null ? <span className="text-slate-300">-</span> : <span className="text-slate-500">{formatMoney(row.fee)}</span>),
    },
    {
      key: "expectedInterest",
      label: t("repoShell.colExpectedInterest"),
      width: 120,
      minWidth: 92,
      align: "right",
      className: "tabular-nums",
      filterKind: "numberRange",
      filterText: (row) => (row.expectedInterest == null ? null : String(row.expectedInterest)),
      filterNumber: (row) => row.expectedInterest,
      sortValue: (row) => row.expectedInterest,
      render: (row) =>
        row.expectedInterest == null ? (
          <span className="text-slate-300">-</span>
        ) : (
          <span className="text-slate-600">{formatMoney(row.expectedInterest)}</span>
        ),
    },
    {
      key: "actualInterest",
      label: t("repoShell.colActualInterest"),
      width: 120,
      minWidth: 92,
      align: "right",
      className: "tabular-nums",
      filterKind: "numberRange",
      filterText: (row) => (row.actualInterest == null ? null : String(row.actualInterest)),
      filterNumber: (row) => row.actualInterest,
      sortValue: (row) => row.actualInterest,
      render: (row) =>
        row.actualInterest == null ? (
          <span className="text-slate-300">-</span>
        ) : (
          <span className="text-slate-600">{formatMoney(row.actualInterest)}</span>
        ),
    },
    {
      key: "realizedProfit",
      label: t("repoShell.colRealizedProfit"),
      width: 120,
      minWidth: 92,
      align: "right",
      className: "tabular-nums",
      filterKind: "numberRange",
      filterText: (row) => String(row.realizedProfit),
      filterNumber: (row) => row.realizedProfit,
      sortValue: (row) => row.realizedProfit,
      render: (row) => (
        <span className={`tabular-nums ${pnlClassFromRedUp(row.realizedProfit, isRedUp, "soft")}`}>
          {formatMoney(row.realizedProfit)}
        </span>
      ),
    },
  ], [currency, isRedUp, t]);

  const summaryRow = useMemo(() => {
    if (rows.length === 0) return undefined;
    // 一张存单一行：本金 / 预计利息只统计在借（回款后本金已收回）。
    const openRows = rows.filter((row) => row.status === "open");
    const principal = openRows.reduce((sum, row) => sum + row.principal, 0);
    const expected = openRows.reduce((sum, row) => sum + (row.expectedInterest ?? 0), 0);
    const realized = rows.reduce((sum, row) => sum + row.realizedProfit, 0);
    return {
      cells: {
        code: t("liabilityShell.summaryRow"),
        status: (
          <span className="tabular-nums text-slate-800">
            {t("stockPanel.repoCountSummary", { open: openRows.length, total: rows.length })}
          </span>
        ),
        principal: <span className="tabular-nums text-slate-800">{formatCurrencyMoney(principal, currency)}</span>,
        expectedInterest: <span className="tabular-nums text-slate-600">{formatMoney(expected)}</span>,
        realizedProfit: (
          <span className={`tabular-nums ${pnlClassFromRedUp(realized, isRedUp, "soft")}`}>
            {formatMoney(realized)}
          </span>
        ),
      },
    };
  }, [currency, isRedUp, rows, t]);

  const renderRowActions = (row: RepoLotRow) => {
    if (!onEdit && !onDelete) return null;
    const lotId = row.lotId ?? row.id;
    const entryId = row.lendEntryId ?? row.relatedEntryIds?.[0] ?? row.entryId ?? "";
    const busy = deletingIds?.has(lotId) ?? false;
    const locked = lockedIds?.has(lotId) ?? false;
    // 关联图标与股票明细行同一口径：只展示状态（active 时按钮禁用），不提供点击动作。
    const hasBusinessLink = (row.businessLinkCount ?? 0) > 0;
    const linkLabels = row.businessLinkLabels ?? [];
    const linkTitle = hasBusinessLink
      ? t("stockPanel.linkedTitle", { labels: linkLabels.join("、") || t("stockPanel.businessCashFlow") })
      : t("stockPanel.unlinkedTitle");
    return (
      <>
        <BusinessLinkActionButton
          active={hasBusinessLink}
          title={linkTitle}
          onClick={() => undefined}
        />
        {onEdit ? (
          <button
            type="button"
            disabled={!entryId}
            onClick={(event) => {
              event.stopPropagation();
              onEdit(row);
            }}
            className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-slate-200 bg-white text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40`}
            title={locked ? t("reconcile.readOnlyNotice") : t("repoShell.editLotTitle")}
            aria-label={locked ? t("reconcile.readOnlyNotice") : t("repoShell.editLotTitle")}
          >
            <Pencil />
          </button>
        ) : null}
        {onDelete ? (
          <button
            type="button"
            disabled={!entryId || busy || locked}
            onClick={(event) => {
              event.stopPropagation();
              onDelete(row);
            }}
            className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-rose-200 bg-rose-50 text-rose-600 hover:border-rose-300 hover:bg-rose-100 disabled:cursor-not-allowed disabled:opacity-40`}
            title={locked ? t("reconcile.lockedError") : t("repoShell.deleteLotTitle")}
            aria-label={locked ? t("reconcile.lockedError") : t("repoShell.deleteLotTitle")}
          >
            <Trash2 />
          </button>
        ) : null}
      </>
    );
  };

  if (isMobileDevice) {
    return (
      <MobileRecordCards
        layout="flow"
        className="bg-white"
        columns={columns}
        rows={rows}
        rowKey={(row) => row.id}
        // 卡片标题用品种代码（R-001）：名称一栏只剩「1天期」，单看它认不出是哪个品种。
        titleKey="code"
        headlineKey="principal"
        emptyText={t("stockPanel.repoEmpty")}
        rowActions={renderRowActions}
        summary={summaryRow ? <MobileSummaryGrid summary={summaryRow} columns={columns} /> : undefined}
      />
    );
  }

  const batchToolbar = batchFields && onBatchApply && selectedLotIds.size > 0 ? (
    <div className="flex min-w-0 items-center gap-1">
      <BatchReplacePopoverButton
        fields={batchFields}
        targetCount={selectedLotIds.size}
        targetLabel={t("repoShell.batchTargetLabel")}
        buttonTitle={t("repoShell.batchEditTitle")}
        referenceColumns={columns}
        referenceRows={selectedReferenceRows}
        getRowId={(row) => row.lotId ?? row.id}
        onApplyRows={onBatchApplyRows}
        onApply={async (field, value) => {
          // 只在失败时抛错（弹层里显示原因）；成功保留勾选，让「已更新 N 笔存单」
          // 留在工具栏上，同时方便连续调同一个费率。
          return onBatchApply(field, value, Array.from(selectedLotIds));
        }}
      />
      <AdvancedDataTableSelectionBadge
        count={selectedLotIds.size}
        onClear={clearSelection}
        title={t("repoShell.batchSelected", { count: selectedLotIds.size })}
      />
    </div>
  ) : null;

  return (
    <AdvancedDataTable
      // v2：一行改一张存单后列集重排（交易日期/品种代码/品种名称/手续费率），旧的
      // 拖拽顺序与列宽是按老列存的，沿用会让新列飘到最右边，故换键重新落默认顺序。
      storageKey="mmh_stock_shell_repo_lots_advanced_v2"
      columns={columns}
      rows={rows}
      rowKey={(row) => row.id}
      emptyText={t("stockPanel.repoEmpty")}
      minTableWidth={minTableWidth}
      showFilters={false}
      fillHeight
      // 勾选后才出现一条细工具栏（批量改手续费率 / 手续费），不勾选时不占高度。
      toolbarMode="custom"
      toolbarLeftContent={batchToolbar}
      toolbarRightContent={occupiedModeControl}
      showTableStateInCustomToolbar
      // 徽标由 batchToolbar 自己渲染（要排在批量按钮右侧），别再出一份。
      showSelectionBadgeInCustomToolbar={false}
      selectable={Boolean(batchFields && onBatchApply)}
      selectedKeys={selectedKeys}
      onSelectionChange={setSelectedKeys}
      draggableRows={false}
      rowActions={renderRowActions}
      rowActionsWidth={onEdit && onDelete ? 116 : 96}
      rowActionsMinWidth={onEdit && onDelete ? 100 : 80}
      summaryRow={summaryRow}
      summaryRowPlacement="footer"
    />
  );
}

