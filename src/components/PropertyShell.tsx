"use client";

import { Boxes, Paperclip, Pencil, RefreshCcw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { FOLDER_TAB_STRIP, FolderTabRuler, folderTabClass, folderTabNeighbors } from "@/app/login/FolderTabs";
import { AdvancedDataTable, ROW_ACTION_BUTTON_BOX_CLASS, TRANSACTION_DATE_DESC_SORT, type AdvancedDataTableColumn } from "@/components/AdvancedDataTable";
import { FixedAssetEditModal, type FixedAssetEditMeta, type FixedAssetEditValue } from "@/components/FixedAssetEditModal";
import { ResizableVerticalSplit } from "@/components/ResizableVerticalSplit";
import { EntryAttachmentWindow } from "@/components/EntryAttachmentWindow";
import { EntryRowActions } from "@/components/EntryRowActions";
import { DetailTablePaginationControls } from "@/components/DetailTablePaginationControls";
import { useIsMobileDevice } from "@/components/DeviceKindProvider";
import { MobileRecordCards } from "@/components/mobile/MobileRecordCards";
import {
  BasicDetailBatchDeleteButton,
  BasicDetailBatchDeleteMessage,
  BasicDetailBatchReplaceButton,
  BasicDetailSelectionProvider,
  type BasicDetailBatchCategoryOption,
  useBasicDetailSelection,
  usePruneBasicDetailSelection,
} from "@/components/BasicDetailSelection";
import { dispatchFinanceDataChanged } from "@/lib/client/refresh";
import type { BatchReplaceField } from "@/lib/client/batchReplaceEntries";
import { replaceCurrentRouteUrl } from "@/lib/client/route-url-sync";
import { useEntryReconcileState } from "@/lib/client/use-entry-reconcile-state";
import { useDetailPagination, type DetailPagination } from "@/lib/client/use-detail-pagination";
import { formatDateDisplay } from "@/lib/date-utils";
import { formatCurrencyMoney, formatPercent } from "@/lib/format";
import { pnlClassFromRedUp } from "@/lib/client/colors";
import { useI18n } from "@/lib/i18n";
import {
  FIXED_ASSET_ATTRIBUTE_FIELDS,
  fixedAssetSupportsWeight,
  normalizeFixedAssetType,
  type FixedAssetType,
} from "@/lib/fixed-asset";
import { normalizeDepreciationMethod, normalizeWeightUnit } from "@/lib/fixed-asset-depreciation";
import { buildLiabilityActivityEditEvent } from "@/lib/liability-entry-edit";
import { formatAccountTableLabel, formatAccountTableTitle, type AccountTableDisplaySource } from "@/lib/account-display";
import { systemCategoryLabel } from "@/lib/system-category-labels";
import { readAccountDisplaySettings } from "@/lib/client/account-display-settings";

// 固定资产明细显示的是「金额」一列（正负即成本增减），批量修改沿用「金额」，
// 不按普通明细的「流入 / 流出」口径。
const PROPERTY_BATCH_REPLACE_FIELDS: BatchReplaceField[] = [
  "date",
  "postedAt",
  "type",
  "amount",
  "viewAccount",
  "toAccount",
  "categoryId",
  "institution",
  "tagId",
  "appendTagId",
  "remark",
];

/**
 * `/api/v1/properties?assetId=...` 返回的整行资产（编辑窗用）。
 * 持仓列表走白名单 select，拿不到生产日期 / 重量 / 折旧这些列，所以编辑前要单独拉整行。
 */
type FixedAssetDetail = {
  id: string;
  name: string;
  assetType?: string | null;
  propertyType?: string | null;
  address?: string | null;
  attributes?: unknown;
  purchaseDate?: string | null;
  productionDate?: string | null;
  weight?: number | null;
  weightUnit?: string | null;
  purchasePrice?: number | null;
  depreciationMethod?: string | null;
  usefulLifeMonths?: number | null;
  salvageValue?: number | null;
  accumulatedDepreciation?: number | null;
  /** 折旧台账摘要：服务端按月自动落账后已计提的期数与累计。 */
  depreciation?: { periods: number; recorded: number; lastPeriod: string | null } | null;
  note?: string | null;
  status?: string | null;
};

type PropertyPosition = {
  fundCode: string;
  accountId?: string | null;
  propertyAssetId?: string | null;
  mortgageLoanAccountId?: string | null;
  assetType?: string | null;
  propertyType?: string | null;
  address?: string | null;
  attributes?: Record<string, unknown> | null;
  status?: string | null;
  purchasePrice?: number | null;
  note?: string | null;
  name: string;
  holdingDate: string;
  cost: number;
  marketValue: number;
  navDate: string;
  floatingPnL: number;
  floatingPnLRate: number;
};

/** 已出售 / 已处置资产：由 `buildPropertyPositionDisplay` 的 clearedPositions 生成。 */
type PropertyClearedPosition = {
  fundCode: string;
  propertyAssetId?: string | null;
  name: string;
  assetType?: string | null;
  status?: string | null;
  historicalProfit: number;
  totalInvested: number;
  returnRate: number;
  firstBuyDate: string;
  clearedDate: string;
  totalBuyAmount: number;
  totalRedeemAmount: number;
};

type FixedAssetTransaction = {
  id: string;
  cashEntryId?: string | null;
  accountId?: string | null;
  toAccountId?: string | null;
  date: string;
  amount?: number | null;
  accountName?: string | null;
  cashAccountId?: string | null;
  toAccountName?: string | null;
  propertyAssetId?: string | null;
  assetType?: string | null;
  type?: string | null;
  categoryId?: string | null;
  categoryName?: string | null;
  postedAt?: string | null;
  currency?: string | null;
  counterpartyInstitutionId?: string | null;
  counterpartyInstitutionName?: string | null;
  entryTags?: Array<{ tagId: string; Tag?: { name?: string | null; color?: string | null } | null }>;
  propertyAction?: string | null;
  /** 记录来源；期初建账为 opening。 */
  source?: string | null;
  propertySettlementDate?: string | null;
  settlementDate?: string | null;
  propertyTax?: number | null;
  tax?: number | null;
  fundFee?: number | null;
  fee?: number | null;
  realizedProfit?: number | null;
  note?: string | null;
  attachments?: Array<{ id: string; name: string; mimeType?: string | null; url?: string | null }>;
  /** Underlying TxRecord facts (null when the row has no linked cash entry). */
  cashEntryType?: string | null;
  cashEntrySource?: string | null;
  cashEntryAccountId?: string | null;
  cashEntryToAccountId?: string | null;
  cashEntryAmount?: number | null;
  principalAmount?: number | null;
  interestAmount?: number | null;
  feeAmount?: number | null;
};

type Props = {
  accountId: string;
  currency: string;
  baseCurrency: string;
  positions: PropertyPosition[];
  clearedPositions?: PropertyClearedPosition[];
  initialShowCleared?: boolean;
  entries: FixedAssetTransaction[];
  totalMarketValue: number;
  totalCost: number;
  isRedUp: boolean;
  assetType?: string | null;
  accountOptions?: Array<AccountTableDisplaySource & {
    id: string;
    kind?: string | null;
    liabilityDirection?: string | null;
    isSettlementAccount?: boolean | null;
  }>;
  categoryOptions?: BasicDetailBatchCategoryOption[];
  tagOptions?: BasicDetailBatchCategoryOption[];
};

function rate(value: number) {
  return formatPercent(value);
}

function transactionCategoryLabel(
  t: (key: string) => string,
  categoryName: string | null | undefined,
  propertyAction?: string | null,
  source?: string | null,
) {
  if (source === "opening") return t("openingSetup.button");
  const fromCashEntry = systemCategoryLabel(categoryName, t);
  if (fromCashEntry) return fromCashEntry;
  // 无回款的处置（遗弃 / 赠送 / 报废）不产生现金流，明细行没有资金流水的分类，
  // 用动作兜底成「资产处置」，否则会显示成「未分类」。
  if (propertyAction === "disposal") return t("propertyForm.action.disposal");
  return t("txForm.uncategorized");
}

function assetTypeLabel(t: (key: string) => string, assetType: string | null | undefined) {
  const type = assetType || "property";
  return t(`fixedAsset.type.${type}`);
}

/** 持仓行与历史持有行都用资产 id 作为选中键（历史行的 fundCode 就是资产 id）。 */
function propertyAssetKey(row: { propertyAssetId?: string | null; fundCode: string }) {
  return row.propertyAssetId ?? row.fundCode;
}

function propertyStatusText(t: (key: string) => string, status: string | null | undefined) {
  if (status === "mortgaged") return t("fixedAssetEdit.status.mortgaged");
  if (status === "sold") return t("fixedAssetEdit.status.sold");
  if (status === "disposed") return t("fixedAssetEdit.status.disposed");
  return t("fixedAssetEdit.status.normal");
}

function assetDetailText(position: PropertyPosition) {
  const type = position.assetType || "property";
  const attrs = (position.attributes ?? {}) as Record<string, unknown>;
  if (type === "property") {
    const parts = [position.address, position.propertyType].filter((v) => v && String(v).trim());
    return parts.join(" · ") || "-";
  }
  // 合成明细列与类型专属列共用同一份属性清单（`FIXED_ASSET_ATTRIBUTE_FIELDS`）。
  const fields = FIXED_ASSET_ATTRIBUTE_FIELDS[type as FixedAssetType] ?? [];
  const parts = fields.map((field) => attrs[field.key]).filter((v) => v != null && String(v).trim());
  return parts.length > 0 ? parts.join(" · ") : "-";
}

function attrText(attrs: Record<string, unknown> | null | undefined, key: string) {
  const value = attrs?.[key];
  return value != null && String(value).trim() ? String(value).trim() : "-";
}

// Data columns that are specific to each fixed-asset subtype. The first entry is
// the sortable/filterable "detail" column, followed by any extra typed columns.
type TypedDetailColumns = Array<{
  key: string;
  labelKey: string;
  text: (position: PropertyPosition) => string;
}>;

function typedDetailColumnsFor(assetType: string | null | undefined): TypedDetailColumns {
  const raw = String(assetType ?? "").trim();
  // 房产的两列是资产行上的独立字段，其余类型的属性都在 attributes JSON 里，
  // 清单与编辑窗共用 `FIXED_ASSET_ATTRIBUTE_FIELDS`，别在这里再抄一份键名。
  if (raw === "property") {
    return [
      { key: "address", labelKey: "propertyForm.address", text: (p) => p.address && String(p.address).trim() ? String(p.address) : "-" },
      { key: "propertyType", labelKey: "fixedAssetEdit.attr.propertyType", text: (p) => p.propertyType && String(p.propertyType).trim() ? String(p.propertyType) : "-" },
    ];
  }
  const fields = FIXED_ASSET_ATTRIBUTE_FIELDS[raw as FixedAssetType];
  if (fields && fields.length > 0) {
    return fields.map((field) => ({
      key: field.key,
      labelKey: field.labelKey,
      text: (p: PropertyPosition) => attrText(p.attributes as Record<string, unknown>, field.key),
    }));
  }
  return [{ key: "assetDetail", labelKey: "propertyShell.column.detail", text: (p) => assetDetailText(p) }];
}

type FixedAssetTransactionTableProps = {
  accountId: string;
  selectedAssetId: string;
  selectedPosition: PropertyPosition;
  selectedEntries: FixedAssetTransaction[];
  transactionColumns: AdvancedDataTableColumn<FixedAssetTransaction>[];
  accountOptions: Array<AccountTableDisplaySource & { id: string }>;
  categoryOptions: BasicDetailBatchCategoryOption[];
  tagOptions: BasicDetailBatchCategoryOption[];
  /** 页码 / 每页行数 / 全部 / 自适应：父层持有的唯一状态点，子层只读。 */
  transactionPager: DetailPagination;
  setTransactionRowCount: (count: number) => void;
  onAttachmentView: (entryId: string) => void;
  buildPropertyEditEvent: (entry: FixedAssetTransaction) => { name: string; detail: Record<string, unknown> };
};

function FixedAssetTransactionTable({
  accountId,
  selectedAssetId,
  selectedPosition,
  selectedEntries,
  transactionColumns,
  accountOptions,
  categoryOptions,
  tagOptions,
  transactionPager,
  setTransactionRowCount,
  onAttachmentView,
  buildPropertyEditEvent,
}: FixedAssetTransactionTableProps) {
  const { t } = useI18n();
  const { selectedIds, setSelection } = useBasicDetailSelection();
  const currentEntryIds = useMemo(() => selectedEntries.map((entry) => entry.id), [selectedEntries]);
  usePruneBasicDetailSelection(currentEntryIds);
  // 房产明细行就是背后的现金流水：现金明细页锁定的记录，这里同样要显示锁并能就地解锁。
  const { isReconciled } = useEntryReconcileState(currentEntryIds);
  const normalizedAccountOptions = useMemo(
    () => accountOptions.map((account) => {
      const label = formatAccountTableLabel(account, account.name ?? "", readAccountDisplaySettings());
      return {
        id: account.id,
        label: label || account.name?.trim() || account.id,
        title: formatAccountTableTitle(account, label, readAccountDisplaySettings()),
      };
    }),
    [accountOptions],
  );
  const categoryTypes = useMemo(() => {
    const types = new Set<string>();
    for (const entry of selectedEntries) {
      if (entry.type === "income" || entry.type === "expense") {
        types.add(entry.type);
      } else {
        types.add(Number(entry.amount ?? 0) >= 0 ? "income" : "expense");
      }
    }
    return Array.from(types);
  }, [selectedEntries]);
  const isMobileDevice = useIsMobileDevice();
  const toggleEntrySelection = (key: string, next: boolean) => {
    const nextKeys = new Set(selectedIds);
    if (next) nextKeys.add(key);
    else nextKeys.delete(key);
    setSelection(nextKeys);
  };
  const renderTransactionActions = (entry: FixedAssetTransaction) => (
    <>
      {entry.attachments && entry.attachments.length > 0 ? (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onAttachmentView(entry.id);
          }}
          title={entry.attachments.map((attachment) => attachment.name).join(", ") || t("attachments.title")}
          aria-label={t("attachments.title")}
          className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-amber-200 bg-white text-amber-600 hover:border-amber-300 hover:bg-amber-50`}
        >
          <Paperclip />
        </button>
      ) : null}
      {/* 房产行的 id 就是它背后的 TxRecord（编辑/删除都按它走），所以 cashEntryId
          缺失时也要给操作入口 —— 旧数据没写这个标记，之前整行操作被藏掉了。 */}
      <EntryRowActions
        entryId={entry.id}
        customEditEvent={buildPropertyEditEvent(entry)}
        reconciled={isReconciled(entry.id)}
      />
    </>
  );

  if (isMobileDevice) {
    return (
      <MobileRecordCards
        layout="flow"
        columns={transactionColumns}
        rows={selectedEntries}
        rowKey={(entry) => entry.id}
        titleKey="date"
        headlineKey="amount"
        hideKeys={["postedAt", "currency"]}
        emptyText={t("propertyShell.emptyTransactions")}
        toolbar={(
          <div className="space-y-2">
            <div className="flex min-w-0 items-center gap-2 text-sm font-semibold text-slate-800">
              <span className="shrink-0">{t("propertyShell.transactionDetails")}</span>
              <span className="truncate text-xs font-normal text-slate-500">{selectedPosition.name}</span>
              <span className="shrink-0 text-xs font-normal text-slate-400">
                {t("propertyShell.transactionCount", { count: selectedEntries.length })}
              </span>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <BasicDetailBatchReplaceButton
                  accountOptions={normalizedAccountOptions}
                  categoryOptions={categoryOptions}
                  tagOptions={tagOptions}
                  categoryTypes={categoryTypes}
                  fields={PROPERTY_BATCH_REPLACE_FIELDS}
                  targetLabel={t("propertyShell.transactionDetails")}
                  contextAccountId={accountId}
                  referenceColumns={transactionColumns}
                  referenceRows={selectedEntries}
                  getRowId={(entry) => entry.id}
                />
                <BasicDetailBatchDeleteButton />
              </div>
            </div>
          </div>
        )}
        selectable
        rowSelectable={(entry) => Boolean(entry.cashEntryId)}
        selectedKeys={selectedIds}
        onToggleRow={toggleEntrySelection}
        rowActions={renderTransactionActions}
        onRowClick={(entry) => {
          if (!entry.cashEntryId) return;
          const event = buildPropertyEditEvent(entry);
          window.dispatchEvent(new CustomEvent(event.name, { detail: event.detail }));
        }}
        onRowDoubleClick={(entry) => {
          if (!entry.cashEntryId) return;
          const event = buildPropertyEditEvent(entry);
          window.dispatchEvent(new CustomEvent(event.name, { detail: event.detail }));
        }}
      />
    );
  }

  return (
    <AdvancedDataTable
      storageKey="mmh_fixed_asset_transaction_details_v1"
      defaultSort={TRANSACTION_DATE_DESC_SORT}
      resetKey={`${accountId}:${selectedAssetId}`}
      columns={transactionColumns}
      rows={selectedEntries}
      rowKey={(entry) => entry.id}
      selectable
      selectOnRowClick
      selectAllScope="renderedRows"
      // Generic batch edit/delete APIs operate on TxRecord ids. Keep legacy
      // business-only property rows visible and editable by double-click, but
      // do not let them enter a batch operation that cannot address them.
      rowSelectable={(entry) => Boolean(entry.cashEntryId)}
      selectedKeys={selectedIds}
      onSelectionChange={setSelection}
      emptyText={t("propertyShell.emptyTransactions")}
      minTableWidth={980}
      fillHeight
      toolbarMode="default"
      toolbarTitle={(
        <div className="flex min-w-0 items-center gap-2">
          <span>{t("propertyShell.transactionDetails")}</span>
          <span className="truncate text-xs font-normal text-slate-500">{selectedPosition.name}</span>
          <span className="text-xs font-normal text-slate-400">{t("propertyShell.transactionCount", { count: selectedEntries.length })}</span>
        </div>
      )}
      toolbarRightContent={(
        <DetailTablePaginationControls pager={transactionPager} />
      )}
      batchActionSlot={(
        <>
          <BasicDetailBatchReplaceButton
            accountOptions={normalizedAccountOptions}
            categoryOptions={categoryOptions}
            tagOptions={tagOptions}
            categoryTypes={categoryTypes}
            fields={PROPERTY_BATCH_REPLACE_FIELDS}
            targetLabel={t("propertyShell.transactionDetails")}
            contextAccountId={accountId}
            referenceColumns={transactionColumns}
            referenceRows={selectedEntries}
            getRowId={(entry) => entry.id}
          />
          <BasicDetailBatchDeleteButton />
        </>
      )}
      showFilters
      onRowDoubleClick={(entry) => {
        if (!entry.cashEntryId) return;
        const event = buildPropertyEditEvent(entry);
        window.dispatchEvent(new CustomEvent(event.name, { detail: event.detail }));
      }}
      rowActions={renderTransactionActions}
      rowActionsWidth={140}
      rowActionsMinWidth={116}
      pagination={{
        page: transactionPager.safePage,
        pageSize: transactionPager.rows,
        all: transactionPager.all,
        onPageChange: transactionPager.goPage,
        onRowCountChange: setTransactionRowCount,
      }}
      onRowsFitChange={transactionPager.autoFit ? transactionPager.fit : undefined}
      sortable
    />
  );
}

export function PropertyShell({
  accountId,
  currency,
  baseCurrency,
  positions,
  clearedPositions = [],
  initialShowCleared = false,
  entries,
  totalMarketValue,
  totalCost,
  isRedUp,
  assetType,
  accountOptions = [],
  categoryOptions = [],
  tagOptions = [],
}: Props) {
  const { t } = useI18n();
  const displayCurrency = currency || baseCurrency || "CNY";
  const floatingPnL = totalMarketValue - totalCost;
  const floatingRate = totalCost > 0 ? floatingPnL / totalCost : 0;
  const pnlCls = useCallback((value: number) => pnlClassFromRedUp(value, isRedUp), [isRedUp]);
  // 两个页签共用下半窗格的交易明细；初始页签来自 URL 的 showCleared。
  const [showCleared, setShowCleared] = useState(initialShowCleared);
  // Default to the first asset (server-sorted by market value) so details show on open.
  const [selectedAssetId, setSelectedAssetId] = useState(() => {
    const first = (initialShowCleared ? clearedPositions : positions)[0];
    return first ? propertyAssetKey(first) : "";
  });
  // 服务端刷新换回另一个页签时，选中项也要跟着换，否则下窗格会指向另一个页签的资产。
  const initialTabRef = useRef(initialShowCleared);
  useEffect(() => {
    if (initialTabRef.current === initialShowCleared) return;
    initialTabRef.current = initialShowCleared;
    setShowCleared(initialShowCleared);
    const first = (initialShowCleared ? clearedPositions : positions)[0];
    setSelectedAssetId(first ? propertyAssetKey(first) : "");
  }, [clearedPositions, initialShowCleared, positions]);
  const [editValue, setEditValue] = useState<FixedAssetEditValue | null>(null);
  const [editMeta, setEditMeta] = useState<FixedAssetEditMeta | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);
  const [attachmentViewEntryId, setAttachmentViewEntryId] = useState<string | null>(null);
  const [transactionRowCount, setTransactionRowCount] = useState(entries.length);
  const isMobileDevice = useIsMobileDevice();
  const accountOptionById = useMemo(
    () => new Map((accountOptions ?? []).map((account) => [account.id, account])),
    [accountOptions],
  );

  const typedDetailColumns = useMemo(
    () => typedDetailColumnsFor(assetType),
    [assetType],
  );

  const selectedPosition = useMemo<PropertyPosition | null>(() => {
    if (!selectedAssetId) return null;
    if (showCleared) {
      // 历史持有行转成持仓形状，下窗格只用它做标题/明细，仍可查看出售、处置交易。
      const row = clearedPositions.find((item) => propertyAssetKey(item) === selectedAssetId);
      if (!row) return null;
      return {
        fundCode: row.fundCode,
        propertyAssetId: row.propertyAssetId ?? row.fundCode,
        assetType: row.assetType ?? null,
        status: row.status ?? null,
        name: row.name,
        holdingDate: row.firstBuyDate,
        cost: row.totalBuyAmount,
        marketValue: row.totalRedeemAmount,
        navDate: row.clearedDate,
        floatingPnL: row.historicalProfit,
        floatingPnLRate: row.returnRate,
      };
    }
    return positions.find((position) => propertyAssetKey(position) === selectedAssetId) ?? null;
  }, [clearedPositions, positions, selectedAssetId, showCleared]);
  const selectedEntries = useMemo(
    () => selectedAssetId
      ? entries.filter((entry) => (entry.propertyAssetId ?? "") === selectedAssetId)
      : [],
    [entries, selectedAssetId],
  );

  // 分页状态点（页码 / 每页行数 / 全部 / 自适应）：与存款、债券视图同一实现。
  const transactionPager = useDetailPagination({
    scopeKey: selectedAssetId ?? "",
    rowCount: transactionRowCount,
    // 这张表自己记住行数（按账户），刷新 / 编辑保存后不被默认值覆盖。
    persistScope: `${accountId}:property:transactions`,
  });

  // 换资产：回到第一页，并同步行数（表格的 onRowCountChange 要等一次渲染才回报）。
  // 原来这里还会强制退出「全部」，现在用户的选择优先——切资产不动来源。
  const goTransactionPage = transactionPager.goPage;
  useEffect(() => {
    goTransactionPage(1);
    setTransactionRowCount(selectedEntries.length);
  }, [selectedAssetId, selectedEntries.length, goTransactionPage]);

  function toggleAssetSelection(assetId: string) {
    setSelectedAssetId((current) => (current === assetId ? "" : assetId));
  }

  function selectPosition(position: PropertyPosition) {
    toggleAssetSelection(propertyAssetKey(position));
  }

  // FT 卡片两个页签：持有中 / 历史持有（已出售、已处置）。
  const positionTabItems = [
    { id: "held", label: t("propertyShell.tab.held") },
    { id: "history", label: t("propertyShell.tab.history") },
  ];
  const activePositionTabId = showCleared ? "history" : "held";

  /** 与基金/股票视图一致：页签同步回 URL，刷新后仍落在同一页签。 */
  function switchPositionTab(tabId: string) {
    const nextShowCleared = tabId === "history";
    setShowCleared(nextShowCleared);
    const first = (nextShowCleared ? clearedPositions : positions)[0];
    setSelectedAssetId(first ? propertyAssetKey(first) : "");
    const url = new URL(window.location.href);
    if (nextShowCleared) url.searchParams.set("showCleared", "1");
    else url.searchParams.delete("showCleared");
    replaceCurrentRouteUrl(`${url.pathname}${url.search}${url.hash}`);
  }

  function buildPropertyEditEvent(entry: FixedAssetTransaction) {
    // Loan-funded purchases (贷款买房等关联的贷款借入记录) must not open the
    // generic expense form: route them to the loan/settlement dialog, same as the
    // liability view and the account detail view edit the same TxRecord.
    if (entry.cashEntryId) {
      const liabilityEditEvent = buildLiabilityActivityEditEvent({
        id: entry.id,
        type: entry.cashEntryType ?? "",
        source: entry.cashEntrySource ?? null,
        accountId: entry.cashEntryAccountId ?? null,
        toAccountId: entry.cashEntryToAccountId ?? null,
        date: entry.date?.slice(0, 10) ?? "",
        amount: Number(entry.cashEntryAmount ?? entry.amount ?? 0),
        categoryId: entry.categoryId ?? null,
        principalAmount: entry.principalAmount,
        interestAmount: entry.interestAmount,
        feeAmount: entry.feeAmount,
        note: entry.note ?? "",
      }, accountOptionById);
      if (liabilityEditEvent) return liabilityEditEvent;
    }
    const amount = Number(entry.amount ?? 0);
    const isCashIn = entry.type ? entry.type === "income" : amount >= 0;
    const accountId = entry.accountId ?? "";
    const accountName = entry.accountName ?? "";
    return {
      name: "mmh:transaction:edit",
      detail: {
        requestId: "property-edit-" + Date.now(),
        entryId: entry.id,
        type: isCashIn ? "income" : "expense",
        date: entry.date?.slice(0, 10) ?? "",
        postedAt: entry.postedAt ?? entry.date ?? "",
        amount,
        note: entry.note ?? "",
        accountId,
        accountName,
        accountLabel: accountName,
        categoryId: entry.categoryId ?? "",
        categoryName: entry.categoryName ?? "",
        counterpartyInstitutionId: entry.counterpartyInstitutionId ?? "",
        tagIds: entry.entryTags?.map((tag) => tag.tagId) ?? [],
        tags: entry.entryTags?.map((tag) => ({
          id: tag.tagId,
          name: tag.Tag?.name ?? "",
          color: tag.Tag?.color ?? null,
        })) ?? [],
        hasFundDetail: false,
        fixedAssetLinked: !isCashIn,
        fixedAssetAccountId: isCashIn ? "" : (entry.toAccountId ?? ""),
        fixedAssetAssetId: isCashIn ? "" : (entry.propertyAssetId ?? ""),
      },
    };
  }

  /**
   * 打开资产编辑窗。持仓列表走的是白名单 select（生产日期 / 重量 / 折旧这些新列不在里面），
   * 所以这里必须按 id 再拉一次整行，否则保存时没带上的字段会被写空。
   * 拉不到就不开窗（宁可提示一次，也不要用半份数据覆盖资产）。
   */
  async function openFixedAssetEdit(position: PropertyPosition) {
    const assetId = position.propertyAssetId ?? position.fundCode;
    let detail: FixedAssetDetail | null = null;
    try {
      const response = await fetch(`/api/v1/properties?transactions=0&assetId=${encodeURIComponent(assetId)}`, { cache: "no-store" });
      const body = (await response.json().catch(() => null)) as { ok?: boolean; data?: { assets?: FixedAssetDetail[] } } | null;
      detail = body?.data?.assets?.[0] ?? null;
    } catch {
      detail = null;
    }
    if (!detail) {
      window.alert(t("fixedAssetEdit.loadFailed"));
      return;
    }
    const months = detail.usefulLifeMonths ?? 0;
    const years = months > 0 ? Math.round((months / 12) * 10) / 10 : 0;
    setEditValue({
      id: detail.id,
      name: detail.name,
      assetType: normalizeFixedAssetType(detail.assetType),
      propertyType: detail.propertyType ?? "",
      address: detail.address ?? "",
      attributes: (detail.attributes ?? {}) as Record<string, unknown>,
      purchaseDate: detail.purchaseDate ?? "",
      productionDate: detail.productionDate ?? "",
      weight: detail.weight != null ? String(detail.weight) : "",
      weightUnit: normalizeWeightUnit(detail.weightUnit),
      purchasePrice: detail.purchasePrice != null ? String(detail.purchasePrice) : "",
      depreciationMethod: normalizeDepreciationMethod(detail.depreciationMethod),
      usefulLifeYears: years > 0 ? String(years) : "",
      salvageValue: detail.salvageValue != null ? String(detail.salvageValue) : "",
      accumulatedDepreciation: detail.accumulatedDepreciation != null ? String(detail.accumulatedDepreciation) : "",
      note: detail.note ?? "",
      status: detail.status ?? "active",
    });
    setEditMeta({
      accountName: position.name,
      marketValue: position.marketValue,
      cost: position.cost,
      depreciation: detail.depreciation ?? null,
    });
  }

  async function saveFixedAssetEdit(next: FixedAssetEditValue) {
    setSavingEdit(true);
    // 重量只对按量计价的资产有意义：房产、车辆一律不写（老数据里残留的重量也顺手清掉）。
    const keepsWeight = fixedAssetSupportsWeight(next.assetType);
    try {
      const response = await fetch("/api/v1/properties", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          propertyAssetId: next.id,
          name: next.name.trim(),
          assetType: next.assetType,
          propertyType: next.propertyType.trim() || undefined,
          address: next.address.trim() || undefined,
          attributes: next.attributes ?? undefined,
          purchaseDate: next.purchaseDate.trim() || null,
          productionDate: next.productionDate.trim() || null,
          // 重量留空就清掉（连带单位），别留一个没有数字的单位。
          weight: keepsWeight && next.weight.trim() ? next.weight : null,
          weightUnit: keepsWeight && next.weight.trim() ? next.weightUnit : null,
          purchasePrice: next.purchasePrice.trim() || null,
          depreciationMethod: next.depreciationMethod,
          usefulLifeMonths: (() => {
            const years = Number(next.usefulLifeYears);
            return Number.isFinite(years) && years > 0 ? Math.round(years * 12) : null;
          })(),
          salvageValue: next.salvageValue.trim() || "0",
          accumulatedDepreciation: next.accumulatedDepreciation.trim() || "0",
          note: next.note.trim() || undefined,
          status: next.status || "active",
        }),
      });
      const data = (await response.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (!response.ok || !data?.ok) {
        throw new Error(data?.error || t("fixedAssetEdit.saveFailed"));
      }
      setEditValue(null);
      setEditMeta(null);
      dispatchFinanceDataChanged({ reason: "fixed-asset-save", accountIds: [accountId] });
    } catch (error) {
      window.alert(error instanceof Error ? error.message : t("fixedAssetEdit.saveFailed"));
    } finally {
      setSavingEdit(false);
    }
  }

  const positionColumns = useMemo<AdvancedDataTableColumn<PropertyPosition>[]>(() => [
    {
      key: "asset",
      label: t("settings.accounts.name"),
      width: 240,
      minWidth: 160,
      headerClassName: "text-left",
      className: "px-4",
      sortValue: (position) => position.name,
      filterText: (position) => position.name,
      render: (position) => {
        const assetId = position.propertyAssetId ?? position.fundCode;
        const selected = assetId === selectedAssetId;
        return (
          <div className="flex min-w-0 items-center gap-2">
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-500">
              <Boxes className="h-3.5 w-3.5" />
            </span>
            <div className="min-w-0">
              <div className={`truncate font-medium ${selected ? "text-blue-700" : "text-slate-700"}`} title={position.name}>
                {position.name}
              </div>
            </div>
          </div>
        );
      },
    },
    {
      key: "status",
      label: t("propertyShell.column.status"),
      width: 92,
      minWidth: 72,
      sortValue: (position) => propertyStatusText(t, position.status),
      filterText: (position) => propertyStatusText(t, position.status),
      render: (position) => {
        const text = propertyStatusText(t, position.status);
        if (position.status === "mortgaged") {
          return <span className="inline-flex items-center rounded-full bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-700">{text}</span>;
        }
        if (position.status === "sold" || position.status === "disposed") {
          return <span className="inline-flex items-center rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-700">{text}</span>;
        }
        return <span className="inline-flex items-center rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600">{text}</span>;
      },
    },
    ...(assetType
      ? []
      : [{
          key: "assetType",
          label: t("fixedAssetEdit.assetType"),
          width: 96,
          minWidth: 80,
          sortValue: (position) => assetTypeLabel(t, position.assetType),
          filterText: (position) => assetTypeLabel(t, position.assetType),
          render: (position) => <span className="text-slate-600">{assetTypeLabel(t, position.assetType)}</span>,
        }]),
    ...typedDetailColumns.map((column): AdvancedDataTableColumn<PropertyPosition> => ({
      key: column.key,
      label: t(column.labelKey),
      width: 160,
      minWidth: 120,
      sortValue: (position) => column.text(position),
      filterText: (position) => column.text(position),
      truncate: true,
      cellTitle: (position) => column.text(position),
      render: (position) => <span className="text-slate-600">{column.text(position)}</span>,
    })),
    {
      key: "holdingDate",
      label: t("propertyShell.column.purchaseDate"),
      width: 112,
      minWidth: 88,
      className: "tabular-nums text-slate-600",
      sortValue: (position) => position.holdingDate,
      filterKind: "dateRange",
      filterText: (position) => position.holdingDate,
      render: (position) => position.holdingDate || "-",
    },
    {
      key: "cost",
      label: t("propertyShell.column.cost"),
      width: 124,
      minWidth: 92,
      align: "right",
      className: "tabular-nums",
      filterKind: "numberRange",
      filterText: (position) => String(position.cost),
      filterNumber: (position) => position.cost,
      sortValue: (position) => position.cost,
      render: (position) => formatCurrencyMoney(position.cost, displayCurrency),
    },
    {
      key: "marketValue",
      label: t("propertyShell.column.marketValue"),
      width: 124,
      minWidth: 92,
      align: "right",
      className: "tabular-nums",
      filterKind: "numberRange",
      filterText: (position) => String(position.marketValue),
      filterNumber: (position) => position.marketValue,
      sortValue: (position) => position.marketValue,
      render: (position) => <span className={pnlCls(position.marketValue)}>{formatCurrencyMoney(position.marketValue, displayCurrency)}</span>,
    },
    {
      key: "valuationDate",
      label: t("propertyShell.column.valuationDate"),
      width: 112,
      minWidth: 88,
      className: "tabular-nums text-slate-600",
      sortValue: (position) => position.navDate,
      filterKind: "dateRange",
      filterText: (position) => position.navDate,
      render: (position) => position.navDate || "-",
    },
    {
      key: "floatingPnL",
      label: t("propertyShell.floatingPnL"),
      width: 124,
      minWidth: 92,
      align: "right",
      className: "tabular-nums",
      filterKind: "numberRange",
      filterText: (position) => String(position.floatingPnL),
      filterNumber: (position) => position.floatingPnL,
      sortValue: (position) => position.floatingPnL,
      render: (position) => <span className={pnlCls(position.floatingPnL)}>{formatCurrencyMoney(position.floatingPnL, displayCurrency)}</span>,
    },
    {
      key: "floatingRate",
      label: t("stockHoldingReport.colFloatingPnLRate"),
      width: 96,
      minWidth: 76,
      align: "right",
      className: "tabular-nums",
      filterKind: "numberRange",
      filterText: (position) => String(position.floatingPnLRate),
      filterNumber: (position) => position.floatingPnLRate,
      sortValue: (position) => position.floatingPnLRate,
      render: (position) => <span className={pnlCls(position.floatingPnLRate)}>{rate(position.floatingPnLRate)}</span>,
    },
    {
      key: "actions",
      label: t("detail.column.actions"),
      width: 76,
      minWidth: 64,
      align: "right",
      render: (position) => {
        const assetId = position.propertyAssetId ?? position.fundCode;
        return (
          <div className="flex shrink-0 items-center justify-end gap-1">
            <button
              type="button"
              data-fixed-asset-edit={assetId}
              onClick={(event) => {
                event.stopPropagation();
                openFixedAssetEdit(position);
              }}
              title={t("fixedAssetEdit.editButton")}
              aria-label={t("fixedAssetEdit.editButton")}
              className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-slate-200 bg-white text-slate-700 hover:bg-slate-50 hover:text-blue-600`}
            >
              <Pencil />
            </button>
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                window.dispatchEvent(new CustomEvent("mmh:property:valuation", {
                  detail: {
                    defaultPropertyAccountId: position.accountId ?? accountId,
                    propertyAssetId: assetId,
                    propertyName: position.name,
                    currentMarketValue: position.marketValue,
                  },
                }));
              }}
              className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-slate-200 bg-white text-slate-700 hover:bg-slate-50 hover:text-blue-600`}
              title={t("propertyShell.updateValuation")}
              aria-label={t("propertyShell.updateValuation")}
            >
              <RefreshCcw />
            </button>
          </div>
        );
      },
    },
  ], [accountId, displayCurrency, pnlCls, selectedAssetId, t, typedDetailColumns, assetType]);

  const positionSummaryRow = useMemo(() => {
    if (positions.length === 0) return undefined;
    return {
      cells: {
        asset: t("liabilityShell.summaryRow"),
        cost: <span className="tabular-nums text-slate-800">{formatCurrencyMoney(totalCost, displayCurrency)}</span>,
        marketValue: <span className={`tabular-nums ${pnlCls(totalMarketValue)}`}>{formatCurrencyMoney(totalMarketValue, displayCurrency)}</span>,
        floatingPnL: <span className={`tabular-nums ${pnlCls(floatingPnL)}`}>{formatCurrencyMoney(floatingPnL, displayCurrency)}</span>,
        floatingRate: <span className={`tabular-nums ${pnlCls(floatingRate)}`}>{rate(floatingRate)}</span>,
      },
    };
  }, [displayCurrency, floatingPnL, floatingRate, pnlCls, positions.length, t, totalCost, totalMarketValue]);

  const historyTotals = useMemo(() => {
    const cost = clearedPositions.reduce((sum, row) => sum + Number(row.totalBuyAmount ?? 0), 0);
    const proceeds = clearedPositions.reduce((sum, row) => sum + Number(row.totalRedeemAmount ?? 0), 0);
    const profit = clearedPositions.reduce((sum, row) => sum + Number(row.historicalProfit ?? 0), 0);
    return { cost, proceeds, profit, returnRate: cost > 0 ? profit / cost : 0 };
  }, [clearedPositions]);

  const historyColumns = useMemo<AdvancedDataTableColumn<PropertyClearedPosition>[]>(() => [
    {
      key: "asset",
      label: t("settings.accounts.name"),
      width: 240,
      minWidth: 160,
      headerClassName: "text-left",
      className: "px-4",
      sortValue: (row) => row.name,
      filterText: (row) => row.name,
      render: (row) => {
        const selected = propertyAssetKey(row) === selectedAssetId;
        return (
          <div className="flex min-w-0 items-center gap-2">
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-500">
              <Boxes className="h-3.5 w-3.5" />
            </span>
            <div className="min-w-0">
              <div className={`truncate font-medium ${selected ? "text-blue-700" : "text-slate-700"}`} title={row.name}>{row.name}</div>
            </div>
          </div>
        );
      },
    },
    {
      key: "status",
      label: t("propertyShell.column.status"),
      width: 92,
      minWidth: 72,
      sortValue: (row) => propertyStatusText(t, row.status),
      filterText: (row) => propertyStatusText(t, row.status),
      render: (row) => (
        <span className="inline-flex items-center rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-700">
          {propertyStatusText(t, row.status)}
        </span>
      ),
    },
    ...(assetType
      ? []
      : [{
          key: "assetType",
          label: t("fixedAssetEdit.assetType"),
          width: 96,
          minWidth: 80,
          sortValue: (row) => assetTypeLabel(t, row.assetType),
          filterText: (row) => assetTypeLabel(t, row.assetType),
          render: (row) => <span className="text-slate-600">{assetTypeLabel(t, row.assetType)}</span>,
        }]),
    {
      key: "firstBuyDate",
      label: t("propertyShell.column.purchaseDate"),
      width: 112,
      minWidth: 88,
      className: "tabular-nums text-slate-600",
      sortValue: (row) => row.firstBuyDate,
      filterKind: "dateRange",
      filterText: (row) => row.firstBuyDate,
      render: (row) => row.firstBuyDate || "-",
    },
    {
      key: "clearedDate",
      label: t("propertyShell.column.clearedDate"),
      width: 112,
      minWidth: 88,
      className: "tabular-nums text-slate-600",
      sortValue: (row) => row.clearedDate,
      filterKind: "dateRange",
      filterText: (row) => row.clearedDate,
      render: (row) => row.clearedDate || "-",
    },
    {
      key: "cost",
      label: t("propertyShell.column.cost"),
      width: 124,
      minWidth: 92,
      align: "right",
      className: "tabular-nums",
      filterKind: "numberRange",
      filterText: (row) => String(row.totalBuyAmount),
      filterNumber: (row) => row.totalBuyAmount,
      sortValue: (row) => row.totalBuyAmount,
      render: (row) => formatCurrencyMoney(row.totalBuyAmount, displayCurrency),
    },
    {
      key: "proceeds",
      label: t("propertyShell.column.proceeds"),
      width: 124,
      minWidth: 92,
      align: "right",
      className: "tabular-nums",
      filterKind: "numberRange",
      filterText: (row) => String(row.totalRedeemAmount),
      filterNumber: (row) => row.totalRedeemAmount,
      sortValue: (row) => row.totalRedeemAmount,
      render: (row) => formatCurrencyMoney(row.totalRedeemAmount, displayCurrency),
    },
    {
      key: "realizedPnL",
      label: t("propertyShell.column.realizedPnL"),
      width: 124,
      minWidth: 92,
      align: "right",
      className: "tabular-nums",
      filterKind: "numberRange",
      filterText: (row) => String(row.historicalProfit),
      filterNumber: (row) => row.historicalProfit,
      sortValue: (row) => row.historicalProfit,
      render: (row) => <span className={pnlCls(row.historicalProfit)}>{formatCurrencyMoney(row.historicalProfit, displayCurrency)}</span>,
    },
    {
      key: "returnRate",
      label: t("propertyShell.column.returnRate"),
      width: 96,
      minWidth: 76,
      align: "right",
      className: "tabular-nums",
      filterKind: "numberRange",
      filterText: (row) => String(row.returnRate),
      filterNumber: (row) => row.returnRate,
      sortValue: (row) => row.returnRate,
      render: (row) => <span className={pnlCls(row.returnRate)}>{rate(row.returnRate)}</span>,
    },
  ], [assetType, displayCurrency, pnlCls, selectedAssetId, t]);

  const historySummaryRow = useMemo(() => {
    if (clearedPositions.length === 0) return undefined;
    return {
      cells: {
        asset: t("liabilityShell.summaryRow"),
        cost: <span className="tabular-nums text-slate-800">{formatCurrencyMoney(historyTotals.cost, displayCurrency)}</span>,
        proceeds: <span className="tabular-nums text-slate-800">{formatCurrencyMoney(historyTotals.proceeds, displayCurrency)}</span>,
        realizedPnL: <span className={`tabular-nums ${pnlCls(historyTotals.profit)}`}>{formatCurrencyMoney(historyTotals.profit, displayCurrency)}</span>,
        returnRate: <span className={`tabular-nums ${pnlCls(historyTotals.returnRate)}`}>{rate(historyTotals.returnRate)}</span>,
      },
    };
  }, [clearedPositions.length, displayCurrency, historyTotals, pnlCls, t]);

  const transactionColumns = useMemo<AdvancedDataTableColumn<FixedAssetTransaction>[]>(() => {
    const accountDisplay = (id: string | null | undefined, fallback: string | null | undefined) => {
      const source = id ? accountOptionById.get(id) : undefined;
      const label = source ? formatAccountTableLabel(source, fallback ?? "", readAccountDisplaySettings()) : (fallback ?? "").trim();
      return { label: label || "-", title: source ? formatAccountTableTitle(source, label, readAccountDisplaySettings()) : label };
    };
    const currencyFor = (entry: FixedAssetTransaction) => entry.currency || displayCurrency;
    /**
     * 固定资产口径的金额：正 = 成本增加（购车、改装、税费、保险…），负 = 成本减少（卖出、国补/退费）。
     * 底层 entry.amount 用的是资金侧符号（钱出账户为负、钱回账户为正），两者正好相反，
     * 所以这里取反只为展示；排序/筛选/编辑弹窗仍沿用 entry.amount 的资金侧符号。
     */
    const assetDelta = (entry: FixedAssetTransaction) => -Number(entry.amount ?? 0);
    return [
      {
        key: "date",
        label: t("detail.column.date"),
        // 与「入账日期」列同宽，避免同格式日期列宽不一致、被压缩后换行。
        width: 132,
        minWidth: 110,
        filterKind: "dateRange",
        filterText: (entry) => entry.date,
        sortValue: (entry) => entry.date,
        render: (entry) => <span className="whitespace-nowrap tabular-nums text-slate-600">{formatDateDisplay(entry.date)}</span>,
      },
      {
        key: "postedAt",
        label: t("detail.column.postedAt"),
        width: 132,
        minWidth: 110,
        hideable: true,
        filterKind: "dateRange",
        filterText: (entry) => (entry.postedAt ?? "").slice(0, 10),
        sortValue: (entry) => (entry.postedAt ?? "").slice(0, 10),
        render: (entry) => <span className="whitespace-nowrap tabular-nums text-slate-500">{entry.postedAt ? formatDateDisplay(entry.postedAt) : ""}</span>,
      },
      {
        key: "account",
        label: t("detail.column.account"),
        width: 190,
        minWidth: 110,
        filterText: (entry) => accountDisplay(entry.accountId, entry.accountName).label,
        filterTitle: (entry) => accountDisplay(entry.accountId, entry.accountName).title,
        filterSearchText: (entry) => {
          const display = accountDisplay(entry.accountId, entry.accountName);
          return [display.label, display.title, entry.accountName].filter(Boolean).join(" ");
        },
        truncate: true,
        cellTitle: (entry) => accountDisplay(entry.accountId, entry.accountName).title,
        render: (entry) => {
          const display = accountDisplay(entry.accountId, entry.accountName);
          return <span className="block truncate text-slate-600" title={display.title || undefined}>{display.label}</span>;
        },
      },
      {
        // 固定资产明细只给一列「金额」，正负即成本变动方向（与资金侧符号相反）：正=成本增加
        // （购车、改装、税费），负=成本减少（卖出、国补/退费）。固定资产不走普通账户的
        // 「流入/流出」两列格式，否则退款类记录会被塞进流出列，看起来像又花了一笔。
        key: "amount",
        label: t("propertyShell.column.amount"),
        width: 120,
        minWidth: 92,
        align: "right",
        filterKind: "numberRange",
        filterText: (entry) => String(assetDelta(entry)),
        filterNumber: (entry) => assetDelta(entry),
        sortValue: (entry) => assetDelta(entry),
        render: (entry) => {
          const delta = assetDelta(entry);
          const money = formatCurrencyMoney(delta, currencyFor(entry));
          return (
            <span className={`whitespace-nowrap text-xs tabular-nums ${delta === 0 ? "text-slate-700" : pnlCls(delta > 0 ? 1 : -1)}`}>
              {delta > 0 ? `+${money}` : money}
            </span>
          );
        },
      },
      {
        key: "currency",
        label: t("detail.column.currency"),
        width: 68,
        minWidth: 54,
        hideable: true,
        filterText: (entry) => currencyFor(entry),
        render: (entry) => <span className="block truncate text-center font-medium tabular-nums text-slate-500">{currencyFor(entry)}</span>,
      },
      {
        // 固定资产明细不显示「活动类型」（支出/收入那套是资金侧语义，和上面的增减方向会打架），
        // 只显示活动分类。
        key: "category",
        label: t("detail.column.category"),
        width: 160,
        minWidth: 100,
        filterText: (entry) => transactionCategoryLabel(t, entry.categoryName, entry.propertyAction, entry.source),
        sortValue: (entry) => transactionCategoryLabel(t, entry.categoryName, entry.propertyAction, entry.source),
        truncate: true,
        cellTitle: (entry) => transactionCategoryLabel(t, entry.categoryName, entry.propertyAction, entry.source),
        render: (entry) => <span className="block truncate text-slate-600" title={transactionCategoryLabel(t, entry.categoryName, entry.propertyAction, entry.source)}>{transactionCategoryLabel(t, entry.categoryName, entry.propertyAction, entry.source)}</span>,
      },
      {
        key: "counterpartyInstitution",
        label: t("detail.column.counterparty"),
        width: 140,
        minWidth: 96,
        hideable: true,
        defaultHidden: true,
        filterText: (entry) => entry.counterpartyInstitutionName ?? "",
        render: (entry) => <span className="block truncate text-slate-500" title={entry.counterpartyInstitutionName ?? ""}>{entry.counterpartyInstitutionName || <span className="text-slate-300">-</span>}</span>,
      },
      {
        key: "related",
        label: t("detail.column.relatedAccount"),
        width: 190,
        minWidth: 110,
        hideable: true,
        filterText: (entry) => accountDisplay(entry.toAccountId, entry.toAccountName).label,
        filterTitle: (entry) => accountDisplay(entry.toAccountId, entry.toAccountName).title,
        filterSearchText: (entry) => {
          const display = accountDisplay(entry.toAccountId, entry.toAccountName);
          return [display.label, display.title, entry.toAccountName].filter(Boolean).join(" ");
        },
        truncate: true,
        cellTitle: (entry) => accountDisplay(entry.toAccountId, entry.toAccountName).title,
        render: (entry) => {
          const display = accountDisplay(entry.toAccountId, entry.toAccountName);
          return <span className="block truncate text-slate-500" title={display.title || undefined}>{display.label}</span>;
        },
      },
      {
        key: "tags",
        label: t("detail.column.tags"),
        width: 150,
        minWidth: 90,
        hideable: true,
        filterText: (entry) => entry.entryTags?.map((tag) => tag.Tag?.name ?? "").join(" ") ?? "",
        render: (entry) => entry.entryTags && entry.entryTags.length > 0 ? (
          <span className="inline-flex flex-wrap gap-0.5">
            {entry.entryTags.map((tag) => {
              const color = tag.Tag?.color || "#3B82F6";
              return <span key={tag.tagId} className="rounded-full border px-1 py-0.5 text-[10px] leading-none" style={{ backgroundColor: color + "18", color, borderColor: color + "60" }}>{tag.Tag?.name}</span>;
            })}
          </span>
        ) : null,
      },
      {
        key: "remark",
        label: t("detail.column.remark"),
        width: 220,
        minWidth: 120,
        hideable: true,
        filterText: (entry) => entry.note ?? "",
        render: (entry) => <span className="block truncate text-slate-500" title={entry.note ?? ""}>{entry.note || ""}</span>,
      },
    ];
  }, [accountOptionById, displayCurrency, pnlCls, t]);

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-transparent p-4 md:p-5">
      <ResizableVerticalSplit
        storageKey={`mmh:fixed-asset-shell:${accountId || "all"}:split-height`}
        hasLowerPane={Boolean(selectedPosition)}
        defaultUpperHeight={360}
        separatorLabel={t("propertyShell.resizeLabel")}
        separatorTitle={t("propertyShell.resizeTitle")}
        stackOnMobile
      >
        {/* FT 卡片：持有中 / 历史持有共用一张卡片，切换只换上窗格的表格。
            页签条是流内元素，垂直几何全部由 `--ft-tab-*` 令牌推导，不要写死高度。 */}
        <div className="relative flex h-full min-h-0 flex-col">
          <div className={FOLDER_TAB_STRIP}>
            <div className="flex h-full max-w-[calc(100%-9rem)] items-start gap-1.5">
              {positionTabItems.map((tab, index) => {
                const active = tab.id === activePositionTabId;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => switchPositionTab(tab.id)}
                    className={folderTabClass(
                      active,
                      index === positionTabItems.length - 1,
                      "stretch",
                      index === 0,
                      folderTabNeighbors(positionTabItems.map((item) => item.id), tab.id, activePositionTabId),
                    )}
                  >
                    <span className="relative block overflow-hidden whitespace-nowrap">
                      <FolderTabRuler labels={positionTabItems.map((item) => item.label)} />
                      {tab.label}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="ft-card-surface ft-card-surface-fill">
            {/* 汇总只在表格最下面那条 summaryRow 里出现，卡片顶部不再重复一遍。 */}
            <div className={isMobileDevice ? "min-h-0 flex-1 overflow-visible" : "min-h-0 flex-1 overflow-auto"}>
              {isMobileDevice ? (
                showCleared ? (
                  <MobileRecordCards
                    layout="flow"
                    columns={historyColumns}
                    rows={clearedPositions}
                    rowKey={(row, index) => propertyAssetKey(row) || String(index)}
                    emptyText={t("propertyShell.emptyHistory")}
                    isRowSelected={(row) => propertyAssetKey(row) === selectedAssetId}
                    onRowClick={(row) => toggleAssetSelection(propertyAssetKey(row))}
                    summary={historySummaryRow ? (
                      <div className="grid grid-cols-2 gap-x-3 gap-y-1.5">
                        {historyColumns.filter((column) => historySummaryRow.cells[column.key] && column.key !== "asset").map((column) => (
                          <div key={column.key} className="min-w-0">
                            <div className="text-[10px] text-slate-400">{column.label}</div>
                            <div className="mt-0.5 truncate text-xs text-slate-700">{historySummaryRow.cells[column.key]}</div>
                          </div>
                        ))}
                      </div>
                    ) : undefined}
                  />
                ) : (
                  <MobileRecordCards
                    layout="flow"
                    columns={positionColumns}
                    rows={positions}
                    rowKey={(position, index) => propertyAssetKey(position) || String(index)}
                    headlineKey="marketValue"
                    emptyText={t("propertyShell.emptyTitle")}
                    isRowSelected={(position) => propertyAssetKey(position) === selectedAssetId}
                    onRowClick={selectPosition}
                    onRowDoubleClick={openFixedAssetEdit}
                    rowActions={(position) => positionColumns.find((column) => column.key === "actions")?.render?.(position, 0)}
                    summary={positionSummaryRow ? (
                      <div className="grid grid-cols-2 gap-x-3 gap-y-1.5">
                        {positionColumns.filter((column) => positionSummaryRow.cells[column.key] && column.key !== "asset").map((column) => (
                          <div key={column.key} className="min-w-0">
                            <div className="text-[10px] text-slate-400">{column.label}</div>
                            <div className="mt-0.5 truncate text-xs text-slate-700">{positionSummaryRow.cells[column.key]}</div>
                          </div>
                        ))}
                      </div>
                    ) : undefined}
                  />
                )
              ) : showCleared ? (
                <AdvancedDataTable
                  storageKey="mmh_fixed_asset_history_advanced_v1"
                  columns={historyColumns}
                  rows={clearedPositions}
                  rowKey={(row, index) => propertyAssetKey(row) || String(index)}
                  emptyText={t("propertyShell.emptyHistory")}
                  minTableWidth={1120}
                  rowClassName={(row) => {
                    const selected = propertyAssetKey(row) === selectedAssetId;
                    return `cursor-pointer ${selected ? "bg-blue-50 hover:bg-blue-50" : "hover:bg-blue-50/40"}`;
                  }}
                  onRowClick={(row) => toggleAssetSelection(propertyAssetKey(row))}
                  showFilters={false}
                  fillHeight
                  toolbarMode="none"
                  draggableRows={false}
                  sortable
                  summaryRow={historySummaryRow}
                />
              ) : (
                <AdvancedDataTable
                  storageKey="mmh_fixed_asset_positions_advanced_v1"
                  columns={positionColumns}
                  rows={positions}
                  rowKey={(position, index) => propertyAssetKey(position) || String(index)}
                  emptyText={t("propertyShell.emptyTitle")}
                  minTableWidth={1332}
                  rowClassName={(position) => {
                    const selected = propertyAssetKey(position) === selectedAssetId;
                    return `cursor-pointer ${selected ? "bg-blue-50 hover:bg-blue-50" : "hover:bg-blue-50/40"}`;
                  }}
                  onRowClick={selectPosition}
                  onRowDoubleClick={openFixedAssetEdit}
                  showFilters={false}
                  fillHeight
                  toolbarMode="none"
                  draggableRows={false}
                  sortable
                  summaryRow={positionSummaryRow}
                />
              )}
            </div>
          </div>
        </div>

        {selectedPosition ? (
          <BasicDetailSelectionProvider resetKey={`${accountId}:${selectedAssetId}`}>
            <div className="panel-surface flex h-full min-h-0 flex-col overflow-hidden">
              <BasicDetailBatchDeleteMessage />
              <div className="min-h-0 flex-1">
                <FixedAssetTransactionTable
                  accountId={accountId}
                  selectedAssetId={selectedAssetId}
                  selectedPosition={selectedPosition}
                  selectedEntries={selectedEntries}
                  transactionColumns={transactionColumns}
                  accountOptions={accountOptions}
                  categoryOptions={categoryOptions}
                  tagOptions={tagOptions}
                  transactionPager={transactionPager}
                  setTransactionRowCount={setTransactionRowCount}
                  onAttachmentView={setAttachmentViewEntryId}
                  buildPropertyEditEvent={buildPropertyEditEvent}
                />
              </div>
            </div>
          </BasicDetailSelectionProvider>
        ) : null}
      </ResizableVerticalSplit>

      <FixedAssetEditModal
        open={!!editValue}
        saving={savingEdit}
        value={editValue}
        meta={editMeta}
        onClose={() => {
          if (savingEdit) return;
          setEditValue(null);
          setEditMeta(null);
        }}
        onChange={setEditValue}
        onSaved={saveFixedAssetEdit}
      />

      <EntryAttachmentWindow
        open={attachmentViewEntryId != null}
        entryId={attachmentViewEntryId}
        onClose={() => setAttachmentViewEntryId(null)}
      />
    </div>
  );
}
