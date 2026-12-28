"use client";

import { replaceCurrentRouteUrl } from "@/lib/client/route-url-sync";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pencil, RefreshCcw, SlidersHorizontal, Trash2 } from "lucide-react";

import { formatCurrencyMoney, formatPercent } from "@/lib/format";
import { formatStockQuantity, stockQuantityExportValue } from "@/lib/stock/market";
import { pnlClassFromRedUp } from "@/lib/client/colors";
import { showBlockingLoading } from "@/lib/client/blocking-loading";
import { showConfirmDialog } from "@/lib/client/confirm-dialog";
import { setSelectedStock } from "@/lib/client/stock-selection";
import {
  dispatchFinanceDataChanged,
  FINANCE_DATA_CHANGED_EVENT,
  financeChangeAffectsAccount,
  financeChangeTouchesEntries,
  type FinanceDataChangedDetail,
} from "@/lib/client/refresh";
import {
  getRepoOccupiedDaysModePreference,
  setRepoOccupiedDaysModePreference,
  type RepoOccupiedDaysMode,
} from "@/lib/client/appPreferences";
import { recordRecentAccounts } from "@/lib/client/recentAccounts";
import { callDeleteEntries, getDeleteRefreshAccountIds, getDeleteRefreshEntryIds } from "@/lib/api/entries-delete";
import { useI18n } from "@/lib/i18n";
import { useDetailPagination } from "@/lib/client/use-detail-pagination";
import { useEntryReconcileState } from "@/lib/client/use-entry-reconcile-state";
import { FOLDER_TAB_STRIP, FolderTabRuler, folderTabClass, folderTabNeighbors } from "@/app/login/FolderTabs";
import { ResizableVerticalSplit } from "@/components/ResizableVerticalSplit";
import { StockFeeRuleSettingsButton } from "@/components/StockFeeRuleSettingsButton";
import { OpeningSetupButton } from "@/components/OpeningSetupButton";
import {
  AdvancedDataTable,
  AdvancedDataTableSelectionBadge,
  ROW_ACTION_BUTTON_BOX_CLASS,
  TRANSACTION_TRADE_DATE_DESC_SORT,
  type AdvancedDataTableColumn,
} from "@/components/AdvancedDataTable";
import { BatchReplacePopoverButton, type BatchReplaceFieldConfig } from "@/components/BatchReplacePopoverButton";
import { BusinessLinkActionButton } from "@/components/BusinessLinkActionButton";
import { DetailTablePaginationControls } from "@/components/DetailTablePaginationControls";
import { useIsMobileDevice } from "@/components/DeviceKindProvider";
import { MobileRecordCards, MobileSummaryGrid } from "@/components/mobile/MobileRecordCards";
import { StockHoldingRowActions } from "@/components/StockHoldingRowActions";
import {
  RepoLotsTable,
  type RepoBatchField,
  type RepoLotRow,
  type StockRepoPanelData,
} from "@/components/repo-entry/RepoLotsTable";
import { HANDSET_HIDDEN_CLASS, ViewExcelImportMenuButton, exportRowsToXlsx } from "@/components/ViewExcelImportMenuButton";
import { todayDateLocalYmd } from "@/lib/date-utils";

type StockPosition = {
  stockCode: string;
  market?: string | null;
  securityId?: string | null;
  name: string;
  units: number;
  avgCost: number;
  cost: number;
  nav: number | null;
  navDate?: string | null;
  /** Last date the position was fully sold (cleared). Supplied only by stock holdings responses that compute it. */
  clearedDate?: string | null;
  marketValue: number;
  floatingPnL: number;
  floatingPnLRate: number;
  historicalProfit?: number;
};

const STOCK_DETAIL_COLUMN_SETTINGS_EVENT = "mmh:stock-detail:column-settings";

/** 股票交易批量编辑字段（与 /api/v1/stocks/transactions/batch-update 对应）。 */
type StockBatchField = "note" | "quantity" | "price" | "netAmount" | "fee";
const STOCK_POSITION_EPSILON = 0.000001;

/**
 * 本面板自己派发、并且已经就地刷过列表的 stock reason。
 * 其余 `stock-*` 事件（手工记账 stock-transaction-save、编辑 stock-transaction-update、
 * Excel 导入 stock-excel-import）必须在这里重取一次，否则刚记的交易不会出现在
 * 持仓与交易明细里。
 */
const SELF_STOCK_REFRESH_REASONS = new Set([
  "stock-transaction-delete",
  "stock-transaction-batch-delete",
  "stock-transaction-batch-update",
]);

type StockTransaction = {
  id: string;
  linkId?: string | null;
  linkIds?: string[] | null;
  cashEntryId?: string | null;
  stockAccountId?: string;
  stockAccountName?: string | null;
  cashAccountId?: string | null;
  cashAccountName?: string | null;
  securityId?: string | null;
  market?: string | null;
  stockCode: string;
  stockName?: string | null;
  tradeDate: string;
  settleDate?: string | null;
  action: string;
  source?: string | null;
  quantity?: number | null;
  price?: number | null;
  grossAmount?: number | null;
  netAmount?: number | null;
  fee?: number | null;
  commission?: number | null;
  stampTax?: number | null;
  transferFee?: number | null;
  exchangeFee?: number | null;
  regulatoryFee?: number | null;
  otherFee?: number | null;
  realizedProfit?: number | null;
  note?: string | null;
};

type RefreshPriceHolding = {
  securityId?: string | null;
  market: string;
  stockCode: string;
  stockName?: string | null;
  quantity: number;
  avgCost: number;
  cost: number;
  latestPrice?: number | null;
  latestPriceDate?: string | null;
  clearedDate?: string | null;
  marketValue: number;
  floatingPnL: number;
  floatingPnLRate: number;
  historicalProfit?: number;
};

type RefreshPriceResponse = {
  ok?: boolean;
  error?: string;
  data?: {
    refreshed?: number;
    failed?: Array<{ stockCode?: string; error?: string }>;
    holdings?: RefreshPriceHolding[];
    totalMarketValue?: number;
    totalCost?: number;
  };
};

type StockTransactionsResponse = {
  ok?: boolean;
  error?: string;
  data?: { transactions?: StockTransaction[] };
};

type StockHoldingsResponse = {
  ok?: boolean;
  error?: string;
  data?: {
    holdings?: RefreshPriceHolding[];
    totalMarketValue?: number;
    totalCost?: number;
  };
};

function pnlClass(value: number, isRedUp: boolean) {
  return pnlClassFromRedUp(value, isRedUp, "soft");
}

function positionKey(position: StockPosition) {
  return position.securityId || `${position.market ?? ""}:${position.stockCode}`;
}

function compactNavDate(value: string | null | undefined) {
  const date = String(value ?? "").slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? `${date.slice(5, 7)}.${date.slice(8, 10)}` : String(value ?? "");
}

const ACTION_LABEL_KEYS: Record<string, string> = {
  buy: "stockPanel.action.buy",
  sell: "stockPanel.action.sell",
  dividend: "stockPanel.action.dividend",
  bonus_share: "stockPanel.action.bonus_share",
  split_share: "stockPanel.action.split_share",
  merge_share: "stockPanel.action.merge_share",
  fee_adjustment: "stockPanel.action.fee_adjustment",
  tax_adjustment: "stockPanel.action.tax_adjustment",
  tax_refund: "stockPanel.action.tax_refund",
};

function actionLabel(t: (key: string) => string, action: string) {
  const key = ACTION_LABEL_KEYS[action];
  return key ? t(key) : action || "-";
}

function renderStockNameCode(name: string | null | undefined, stockCode: string | null | undefined, active = false) {
  const displayName = String(name || stockCode || "-").trim() || "-";
  const code = String(stockCode ?? "").trim();
  return (
    <div className="flex min-w-0 items-center gap-1.5" title={[displayName, code].filter(Boolean).join(" ")}>
      <span className={`min-w-0 truncate font-medium ${active ? "text-blue-700" : "text-slate-700"}`}>
        {displayName}
      </span>
      {code ? (
        <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] leading-none text-slate-500">
          {code}
        </span>
      ) : null}
    </div>
  );
}

function totalFee(tx: StockTransaction) {
  return (
    Number(tx.fee ?? 0) +
    Number(tx.commission ?? 0) +
    Number(tx.stampTax ?? 0) +
    Number(tx.transferFee ?? 0) +
    Number(tx.exchangeFee ?? 0) +
    Number(tx.regulatoryFee ?? 0) +
    Number(tx.otherFee ?? 0)
  );
}

function cashAmount(tx: StockTransaction) {
  const gross = Math.abs(Number(tx.grossAmount ?? 0));
  const net = tx.netAmount == null ? null : Math.abs(Number(tx.netAmount));
  const fees = totalFee(tx);
  if (tx.action === "buy") return -(gross + fees);
  if (tx.action === "sell" || tx.action === "dividend") return net ?? Math.max(0, gross - fees);
  if (tx.action === "fee_adjustment" || tx.action === "tax_adjustment") return -(net ?? gross);
  if (tx.action === "tax_refund") return net ?? gross;
  return 0;
}

function mapApiHolding(item: RefreshPriceHolding): StockPosition {
  return {
    stockCode: item.stockCode,
    market: item.market,
    securityId: item.securityId ?? undefined,
    name: item.stockName || item.stockCode,
    units: Number(item.quantity ?? 0),
    avgCost: Number(item.avgCost ?? 0),
    cost: Number(item.cost ?? 0),
    nav: item.latestPrice == null ? null : Number(item.latestPrice),
    navDate: item.latestPriceDate ?? null,
    clearedDate: item.clearedDate ?? null,
    marketValue: Number(item.marketValue ?? 0),
    floatingPnL: Number(item.floatingPnL ?? 0),
    floatingPnLRate: Number(item.floatingPnLRate ?? 0),
    historicalProfit: Number(item.historicalProfit ?? 0),
  };
}

export function StockHoldingsPanel({
  accountId,
  accountLabel,
  accountExportLabel,
  currency,
  positions: initialPositions,
  clearedPositions: initialClearedPositions = [],
  initialShowCleared = false,
  /** 首屏直接落在「逆回购」页签：胶囊菜单的「股票」是进逆回购界面的入口，URL 用 `stockTab=repo` 表达。 */
  initialRepoOpen = false,
  cashBalance,
  totalMarketValue,
  totalCost,
  isRedUp,
  stockCashAccountId,
  stockCashAccountName,
  stockCashAccountHoverTitle,
  accountOptions = [],
  repo = null,
}: {
  accountId: string;
  accountLabel: string;
  /** 导出/导入模板里的账户写法（所有人·机构·尾号/名称·类型）。 */
  accountExportLabel?: string;
  currency: string;
  positions: StockPosition[];
  clearedPositions?: StockPosition[];
  initialShowCleared?: boolean;
  initialRepoOpen?: boolean;
  cashBalance: number;
  totalMarketValue: number;
  totalCost: number;
  isRedUp: boolean;
  stockCashAccountId?: string;
  stockCashAccountName?: string | null;
  /** 账户显示格式省略的字段（所有人/种类/币种）靠悬浮补全。 */
  stockCashAccountHoverTitle?: string | null;
  /** 逆回购存单（首屏由服务端 `loadRepoShellData` 给出，之后按需自取）。 */
  repo?: StockRepoPanelData | null;
  /** 账户下拉/明细列统一走「账户显示格式」：这里只用来把交易行的账户 id 翻成标签。 */
  accountOptions?: Array<{
    id: string;
    label: string;
    listLabel?: string | null;
    title?: string | null;
    hoverTitle?: string | null;
    tableHoverTitle?: string | null;
  }>;
}) {
  const { t } = useI18n();
  const isMobileDevice = useIsMobileDevice();
  const accountOptionById = useMemo(
    () => new Map(accountOptions.map((option) => [option.id, option])),
    [accountOptions],
  );
  // 交易明细里的「股票账户 / 资金账户」列：标签按设置渲染，hover 补出省略的信息（机构/卡号/非本位币）。
  const accountColumnText = (id?: string | null, fallback?: string | null) => {
    const option = id ? accountOptionById.get(id) : undefined;
    return option?.listLabel || option?.label || fallback || "";
  };
  const accountColumnTitle = (id?: string | null, fallback?: string | null) => {
    const option = id ? accountOptionById.get(id) : undefined;
    return option?.tableHoverTitle || option?.hoverTitle || option?.title || accountColumnText(id, fallback);
  };
  const [positions, setPositions] = useState<StockPosition[]>(initialPositions);
  const [clearedPositions, setClearedPositions] = useState<StockPosition[]>(initialClearedPositions);
  const [showCleared, setShowCleared] = useState(initialShowCleared);
  // 逆回购页签：与「持仓/已清仓」并列的第三种视图。逆回购只有一个动作（借出），
  // 到期自动回款，所以这里只展示存单，不提供任何「回款」操作。
  // 首屏是否直接落在逆回购由 URL `stockTab=repo` 决定（胶囊菜单的「股票」带这个参数进来）。
  const [repoOpen, setRepoOpen] = useState(initialRepoOpen);
  const [repoData, setRepoData] = useState<StockRepoPanelData | null>(repo ?? null);
  /** 正在删除的逆回购存单 id（行内删除按钮置灰）。 */
  const [repoDeletingIds, setRepoDeletingIds] = useState<Set<string>>(new Set());
  // 逆回购存单背后的现金流水若已「对账」锁定，行内编辑只读、删除置灰 —— 与其它资产视图同口径。
  const repoEntryIds = useMemo(
    () => (repoData?.lots ?? []).map((lot) => lot.relatedEntryIds?.[0]),
    [repoData],
  );
  const { isReconciled: isRepoEntryReconciled } = useEntryReconcileState(repoEntryIds);
  const repoLockedIds = useMemo(() => {
    const locked = new Set<string>();
    for (const lot of repoData?.lots ?? []) {
      if (isRepoEntryReconciled(lot.relatedEntryIds?.[0])) locked.add(lot.id);
    }
    return locked;
  }, [isRepoEntryReconciled, repoData]);
  // 占款口径：账本里「预计利息」要对得上对账单还是只看合约期限，由用户自己选
  // （三种算法的差别见 RepoOccupiedDaysMode）。cookie 是 DB 的镜像，服务端落账读 DB。
  const [repoOccupiedMode, setRepoOccupiedMode] = useState<RepoOccupiedDaysMode>("actual");
  const [marketValue, setMarketValue] = useState(totalMarketValue);
  const [cost, setCost] = useState(totalCost);
  const [selectedKey, setSelectedKey] = useState("");
  const [transactions, setTransactions] = useState<StockTransaction[]>([]);
  const [transactionsLoading, setTransactionsLoading] = useState(false);
  const [transactionsError, setTransactionsError] = useState("");
  const [refreshingPrice, setRefreshingPrice] = useState(false);
  const [refreshMessage, setRefreshMessage] = useState("");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [deletingIds, setDeletingIds] = useState<Set<string>>(new Set());
  const [batchDeleting, setBatchDeleting] = useState(false);
  const [deleteMessage, setDeleteMessage] = useState("");
  const [detailTableRowCount, setDetailTableRowCount] = useState(0);
  const transactionCacheRef = useRef(new Map<string, StockTransaction[]>());
  // detailPager 在下方声明，稳定方法走 ref 转发，避免 useCallback 依赖抖动。
  const goDetailPageRef = useRef<(page: number) => void>(() => {});

  useEffect(() => {
    setPositions(initialPositions);
    setClearedPositions(initialClearedPositions);
    setShowCleared((current) => initialShowCleared || (current && initialClearedPositions.length > 0));
    setMarketValue(totalMarketValue);
    setCost(totalCost);
  }, [initialClearedPositions, initialPositions, initialShowCleared, totalCost, totalMarketValue]);

  const displayPositions = showCleared ? clearedPositions : positions;
  const allPositionRows = useMemo(() => [...positions, ...clearedPositions], [clearedPositions, positions]);

  const selectedPosition = useMemo(
    () => allPositionRows.find((position) => positionKey(position) === selectedKey) ?? null,
    [allPositionRows, selectedKey],
  );

  useEffect(() => {
    if (selectedKey && !selectedPosition) {
      setSelectedKey("");
      setTransactions([]);
      setSelectedIds(new Set());
    }
  }, [selectedKey, selectedPosition]);

  /**
   * 把「这里选中的那只股票」交给记账入口（胶囊菜单的卖出/分红）。
   * 选中状态是本组件的 state，出不了组件树；页面是 RSC，没有 props 通路能把
   * 它送到 UnifiedEntryLauncher，所以用一个模块级快照中转，弹窗打开时默认选中它。
   */
  useEffect(() => {
    setSelectedStock(selectedPosition
      ? {
          accountId,
          securityId: selectedPosition.securityId ?? "",
          market: selectedPosition.market ?? "CN",
          stockCode: selectedPosition.stockCode,
          stockName: selectedPosition.name?.trim() || selectedPosition.stockCode,
          quantity: selectedPosition.units,
        }
      : null);
  }, [accountId, selectedPosition]);

  // 离开持仓页（切换账户/视图）就别再带着上一页的选择。
  useEffect(() => () => setSelectedStock(null), []);

  const loadTransactions = useCallback(async (position: StockPosition, force = false) => {
    const market = position.market ?? "";
    const stockCode = position.stockCode;
    if (!stockCode) return;
    const cacheKey = `${accountId}:${position.securityId ?? `${market}:${stockCode}`}`;
    setSelectedKey(positionKey(position));
    const cached = force ? null : transactionCacheRef.current.get(cacheKey);
    if (cached) {
      setTransactions(cached);
      setTransactionsLoading(false);
      setTransactionsError("");
      setSelectedIds(new Set());
      goDetailPageRef.current(1);
      return;
    }
    setTransactionsLoading(true);
    setTransactionsError("");
    setSelectedIds(new Set());
    goDetailPageRef.current(1);
    try {
      const params = new URLSearchParams({
        accountId,
        stockCode,
        limit: "200",
      });
      if (market) params.set("market", market);
      if (position.securityId) params.set("securityId", position.securityId);
      const res = await fetch(`/api/v1/stocks/transactions?${params.toString()}`, { cache: "no-store" });
      const data = await res.json().catch(() => null) as StockTransactionsResponse | null;
      if (!res.ok || !data?.ok) throw new Error(data?.error ?? t("stockPanel.error.transactionsLoadFailed"));
      const nextTransactions = data.data?.transactions ?? [];
      transactionCacheRef.current.set(cacheKey, nextTransactions);
      setTransactions(nextTransactions);
    } catch (error) {
      setTransactions([]);
      setTransactionsError(error instanceof Error ? error.message : t("stockPanel.error.transactionsLoadFailed"));
    } finally {
      setTransactionsLoading(false);
    }
  }, [accountId, t]);

  const reloadHoldings = useCallback(async () => {
    const params = new URLSearchParams({ accountId, includeZero: "1" });
    const res = await fetch(`/api/v1/stocks/holdings?${params.toString()}`, { cache: "no-store" });
    const data = await res.json().catch(() => null) as StockHoldingsResponse | null;
    if (!res.ok || !data?.ok) throw new Error(data?.error ?? t("stockPanel.error.refreshPriceFailed"));
    const holdings = (data.data?.holdings ?? []).map(mapApiHolding);
    const nextPositions = holdings.filter((item) => item.units > STOCK_POSITION_EPSILON);
    const nextClearedPositions = holdings.filter((item) => item.units <= STOCK_POSITION_EPSILON);
    setPositions(nextPositions);
    setClearedPositions(nextClearedPositions);
    setMarketValue(nextPositions.reduce((sum, item) => sum + item.marketValue, 0));
    setCost(nextPositions.reduce((sum, item) => sum + item.cost, 0));
    if (showCleared && nextClearedPositions.length === 0 && nextPositions.length > 0) {
      setShowCleared(false);
    }
  }, [accountId, showCleared, t]);

  /**
   * 手工记账 / Excel 导入 / 明细页编辑保存都会派发 FINANCE_DATA_CHANGED_EVENT，
   * 本面板必须自己刷一次持仓与交易明细：此前只监听 `mmh:stock:edit:success`，
   * 手工新增（reason = stock-transaction-save）没有任何监听者，页面上的持仓和
   * 明细就停在保存前的快照 —— 用户看到的正是「刚输的两条页面上不显示，数据表里有」。
   * 列表客户端还有一层 per-position 缓存（transactionCacheRef），必须一起清掉，
   * 否则强制刷新之外的路径仍会读到旧列表。
   */
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const refreshList = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        transactionCacheRef.current.clear();
        void reloadHoldings().catch(() => undefined);
        if (selectedPosition) void loadTransactions(selectedPosition, true);
      }, 120);
    };
    const onFinanceChanged = (event: Event) => {
      const detail = (event as CustomEvent<FinanceDataChangedDetail>).detail;
      if (!detail) return;
      const reason = String(detail.reason ?? "");
      if (!reason.startsWith("stock")) return;
      if (SELF_STOCK_REFRESH_REASONS.has(reason)) return;
      // 行情 / 净值类事件不动交易行集合（持仓市值由本面板自己的刷新就地更新）。
      if (!financeChangeTouchesEntries(detail)) return;
      if (!financeChangeAffectsAccount(detail, accountId)) return;
      refreshList();
    };
    window.addEventListener("mmh:stock:edit:success", refreshList);
    window.addEventListener(FINANCE_DATA_CHANGED_EVENT, onFinanceChanged);
    return () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener("mmh:stock:edit:success", refreshList);
      window.removeEventListener(FINANCE_DATA_CHANGED_EVENT, onFinanceChanged);
    };
  }, [accountId, loadTransactions, reloadHoldings, selectedPosition]);

  // Default to the largest holding, matching the list's market-value order.
  const initialStockSelectionRef = useRef(false);
  useEffect(() => {
    if (initialStockSelectionRef.current || selectedKey || showCleared || positions.length === 0) return;
    const first = [...positions].sort((a, b) => b.marketValue - a.marketValue)[0];
    if (!first) return;
    initialStockSelectionRef.current = true;
    void loadTransactions(first);
  }, [loadTransactions, positions, selectedKey, showCleared]);

  async function refreshClosingPrices() {
    if (positions.length === 0 || refreshingPrice) return;
    setRefreshingPrice(true);
    setRefreshMessage("");
    try {
      const res = await fetch("/api/v1/stocks/prices/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId }),
      });
      const data = await res.json().catch(() => null) as RefreshPriceResponse | null;
      if (!res.ok || !data?.ok) throw new Error(data?.error ?? t("stockPanel.error.refreshPriceFailed"));
      if (Array.isArray(data.data?.holdings)) {
        setPositions(data.data.holdings.map(mapApiHolding).filter((item) => item.units > STOCK_POSITION_EPSILON));
        setMarketValue(Number(data.data.totalMarketValue ?? 0));
        setCost(Number(data.data.totalCost ?? 0));
      }
      const refreshed = Number(data.data?.refreshed ?? 0);
      const failedCount = data.data?.failed?.length ?? 0;
      if (refreshed > 0) {
        dispatchFinanceDataChanged({ reason: "stock-price-refresh", accountIds: [accountId] });
      }
      setRefreshMessage(failedCount > 0 ? t("stockPanel.refreshedWithFailures", { success: refreshed, failed: failedCount }) : t("stockPanel.refreshedCount", { count: refreshed }));
    } catch (error) {
      setRefreshMessage(error instanceof Error ? error.message : t("stockPanel.error.refreshPriceFailed"));
    } finally {
      setRefreshingPrice(false);
    }
  }

  const deleteTransaction = useCallback(async (id: string) => {
    if (!id || deletingIds.has(id)) return;
    setDeletingIds((prev) => new Set(prev).add(id));
    setDeleteMessage("");
    try {
      const res = await fetch(`/api/v1/stocks/transactions?id=${encodeURIComponent(id)}`, {
        method: "DELETE",
        cache: "no-store",
      });
      const data = await res.json().catch(() => null) as { ok?: boolean; error?: string } | null;
      if (!res.ok || !data?.ok) throw new Error(data?.error ?? t("stockPanel.error.deleteFailed"));
      setTransactions((prev) => prev.filter((tx) => tx.id !== id));
      setDeleteMessage(t("stockPanel.deletedSingle"));
      recordRecentAccounts([accountId]);
      dispatchFinanceDataChanged({ reason: "stock-transaction-delete", accountIds: [accountId] });
      void reloadHoldings().catch(() => undefined);
      if (selectedPosition) void loadTransactions(selectedPosition, true);
    } catch (error) {
      setDeleteMessage(error instanceof Error ? error.message : t("stockPanel.error.deleteFailed"));
    } finally {
      setDeletingIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  }, [accountId, deletingIds, loadTransactions, reloadHoldings, selectedPosition, t]);

  async function applyBatchDelete() {
    const ids = batchTargetIds;
    if (ids.length === 0 || batchDeleting) return;
    const ok = await showConfirmDialog({
      title: t("stockPanel.batchDeleteTitle"),
      message: t("stockPanel.batchDeleteConfirm", { count: ids.length }),
      tone: "danger",
    });
    if (!ok) return;
    setBatchDeleting(true);
    setDeleteMessage(t("stockPanel.deleting"));
    const closeBlocking = showBlockingLoading(t("common.batchDeleting"));
    try {
      const res = await fetch(`/api/v1/stocks/transactions?${new URLSearchParams({ ids: ids.join(",") }).toString()}`, {
        method: "DELETE",
        cache: "no-store",
      });
      const data = await res.json().catch(() => null) as { ok?: boolean; error?: string; data?: { deletedIds?: string[]; count?: number } } | null;
      if (!res.ok || !data?.ok) throw new Error(data?.error ?? t("stockPanel.error.batchDeleteFailed"));
      const deletedIds = data.data?.deletedIds ?? ids;
      const deletedIdSet = new Set(deletedIds);
      setTransactions((prev) => prev.filter((tx) => !deletedIdSet.has(tx.id)));
      setSelectedIds((prev) => {
        const next = new Set(prev);
        deletedIdSet.forEach((id) => next.delete(id));
        return next;
      });
      const deletedCount = data.data?.count ?? deletedIds.length;
      setDeleteMessage(t("stockPanel.deletedCount", { count: deletedCount }));
      recordRecentAccounts([accountId]);
      dispatchFinanceDataChanged({ reason: "stock-transaction-batch-delete", accountIds: [accountId] });
      void reloadHoldings().catch(() => undefined);
      if (selectedPosition) void loadTransactions(selectedPosition, true);
    } catch {
      setDeleteMessage(t("stockPanel.error.batchDeleteFailed"));
    } finally {
      closeBlocking();
      setBatchDeleting(false);
    }
  }

  const batchTargetIds = useMemo(
    () => Array.from(selectedIds).filter((id) => transactions.some((tx) => tx.id === id)),
    [selectedIds, transactions],
  );

  const batchFields = useMemo<BatchReplaceFieldConfig<StockBatchField>[]>(() => [
    { value: "note", label: t("detail.column.remark"), kind: "text", placeholder: t("stockPanel.batchNotePlaceholder"), allowEmpty: true },
    // 股票交易批量编辑（2026-12-24 用户要求）：基金之外，股票也要能批量改数字字段，
    // 并在金额框里点选表格数字列（{数量}/{价格}/{毛额}/{净额}/{总费用}/...）插入引用。
    { value: "quantity", label: t("stockHoldingReport.colQuantity"), kind: "number", precision: 4 },
    { value: "price", label: t("stockPanel.colPrice"), kind: "number", precision: 4 },
    { value: "netAmount", label: t("stockTx.netAmountLabel"), kind: "number", precision: 2 },
    // 「总费用」= 表格那一列的合计口径：写多少就是多少，各费用分项归零。
    { value: "fee", label: t("stockPanel.colFee"), kind: "number", precision: 2 },
  ], [t]);

  async function applyBatch(field: StockBatchField, value: string, perRowValues?: Array<{ id: string; value: string }>) {
    const ids = perRowValues ? perRowValues.map((item) => item.id) : batchTargetIds;
    if (ids.length === 0) throw new Error(t("stockPanel.error.selectRowsFirst"));
    const valueById = perRowValues
      ? Object.fromEntries(perRowValues.map((item) => [item.id, item.value] as const))
      : undefined;
    const updates = ids.map((id) => ({ id, [field]: valueById?.[id] ?? value }));
    const res = await fetch("/api/v1/stocks/transactions/batch-update", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ updates }),
    });
    const data = await res.json().catch(() => ({ ok: false, error: t("stockPanel.error.batchUpdateFailed") })) as { ok?: boolean; error?: string; data?: { updatedCount?: number } } | null;
    if (!res.ok || !data?.ok) throw new Error(data?.error ?? t("stockPanel.error.batchUpdateFailed"));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      ids.forEach((id) => next.delete(id));
      return next;
    });
    dispatchFinanceDataChanged({ reason: "stock-transaction-batch-update", accountIds: [accountId] });
    void reloadHoldings().catch(() => undefined);
    if (selectedPosition) void loadTransactions(selectedPosition, true);
    return t("stockPanel.updatedCount", { count: data.data?.updatedCount ?? ids.length });
  }

  async function fetchStockTransactionsForExport(scope: "current" | "all") {
    const params = new URLSearchParams({ accountId, limit: "500" });
    if (scope === "current" && selectedPosition) {
      if (selectedPosition.securityId) {
        params.set("securityId", selectedPosition.securityId);
      } else {
        params.set("stockCode", selectedPosition.stockCode);
        if (selectedPosition.market) params.set("market", selectedPosition.market);
      }
    }
    const res = await fetch(`/api/v1/stocks/transactions?${params.toString()}`, { cache: "no-store" });
    const data = await res.json().catch(() => null) as StockTransactionsResponse | null;
    if (!res.ok || !data?.ok) throw new Error(data?.error ?? t("stockPanel.error.transactionsLoadFailed"));
    return data.data?.transactions ?? [];
  }

  async function buildStockTransactionExportRows(scope: "current" | "all") {
    const rows = await fetchStockTransactionsForExport(scope);
    if (rows.length === 0) throw new Error(t("viewImport.noRowsInRange"));
    return [
      [
        t("detail.column.date"),
        t("stockTx.settleDateLabel"),
        t("depositShell.colAction"),
        t("viewImport.stockAccount"),
        t("viewImport.cashAccount"),
        t("reports.stock.market"),
        t("stockTx.stockCodeLabel"),
        t("stockTx.stockNameLabel"),
        t("stockHoldingReport.colQuantity"),
        t("stockPanel.colPrice"),
        t("stockPanel.colGrossAmount"),
        t("stockTx.netAmountLabel"),
        t("stockPanel.colFee"),
        t("stockFee.feeType.commission"),
        t("stockFee.feeType.stamp_tax"),
        t("stockFee.feeType.transfer_fee"),
        t("stockFee.feeType.exchange_fee"),
        t("stockFee.feeType.regulatory_fee"),
        t("stockFee.feeType.other"),
        t("detail.column.remark"),
      ],
      ...rows.map((tx) => [
        tx.tradeDate,
        tx.settleDate ?? "",
        actionLabel(t, tx.action),
        tx.stockAccountName ?? accountLabel,
        tx.cashAccountName ?? "",
        tx.market ?? "",
        tx.stockCode,
        tx.stockName ?? "",
        stockQuantityExportValue(tx.quantity, tx.market, tx.stockCode),
        tx.price ?? "",
        tx.grossAmount ?? "",
        tx.netAmount ?? "",
        totalFee(tx),
        tx.commission ?? "",
        tx.stampTax ?? "",
        tx.transferFee ?? "",
        tx.exchangeFee ?? "",
        tx.regulatoryFee ?? "",
        tx.otherFee ?? "",
        tx.note ?? "",
      ]),
    ];
  }

  async function loadStockExportDateBounds(scope: "current" | "all") {
    const rows = await fetchStockTransactionsForExport(scope).catch(() => [] as StockTransaction[]);
    const dates = rows.map((tx) => tx.tradeDate).filter(Boolean).sort();
    return dates.length > 0 ? { start: dates[0], end: dates[dates.length - 1] } : null;
  }

  async function exportHoldings() {
    const rows = displayPositions as any[];
    if (rows.length === 0) return;
    const header = showCleared
      ? [
          t("stockTx.stockCodeLabel"),
          t("stockTx.stockNameLabel"),
          t("reports.stock.market"),
          t("stockPanel.colFirstBuy"),
          t("stockPanel.colClearedDate"),
          t("stockPanel.colBuyAmount"),
          t("stockPanel.colRedeemAmount"),
          t("stockPanel.colHistoricalProfit"),
          t("stockPanel.colReturnRate"),
        ]
      : [
          t("stockTx.stockCodeLabel"),
          t("stockTx.stockNameLabel"),
          t("reports.stock.market"),
          t("stockHoldingReport.colQuantity"),
          t("stockHoldingReport.colAvgCost"),
          t("stockHoldingReport.colCost"),
          t("stockHoldingReport.colClosePrice"),
          t("stockHoldingReport.colMarketValue"),
          t("stockHoldingReport.colFloatingPnL"),
          t("stockHoldingReport.colFloatingPnLRate"),
          t("stockPanel.colHistoricalProfit"),
        ];
    const body: Array<Array<string | number>> = showCleared
      ? rows.map((p: any) => [
          p.stockCode ?? "",
          p.name ?? "",
          p.market ?? "",
          p.firstBuyDate ?? "",
          p.clearedDate ?? "",
          Number(p.totalBuyAmount ?? 0),
          Number(p.totalRedeemAmount ?? 0),
          Number(p.historicalProfit ?? 0),
          Number((Number(p.returnRate ?? 0) * 100).toFixed(2)),
        ])
      : rows.map((p) => [
          p.stockCode,
          p.name,
          p.market ?? "",
          stockQuantityExportValue(p.units, p.market, p.stockCode),
          p.avgCost,
          p.cost,
          p.nav ?? "",
          p.marketValue,
          p.floatingPnL,
          Number((p.floatingPnLRate * 100).toFixed(2)),
          p.historicalProfit ?? 0,
        ]);
    const sheetName = showCleared ? t("stockPanel.sheetCleared") : t("stockPanel.sheetHoldings");
    const safeAccount = accountLabel.replace(/[\\/:*?"<>|]/g, "_");
    await exportRowsToXlsx([header, ...body], `${sheetName}_${safeAccount}_${todayDateLocalYmd()}.xlsx`, sheetName);
  }

  // 页码 / 每页行数 / 全部只有这一个状态点。「全部」以前用
  // 「pageSize >= 总行数」隐式表达，现在改成显式的来源，与存款 / 债券视图一致。
  const detailPager = useDetailPagination({
    scopeKey: selectedPosition?.stockCode ?? "",
    // 手机端没有表格回报容量，直接按明细条数给页码上限。
    rowCount: isMobileDevice ? transactions.length : detailTableRowCount,
    // 这张表自己记住行数（按账户），刷新 / 编辑保存后不被默认值覆盖。
    persistScope: `${accountId}:stock:transactions`,
  });
  goDetailPageRef.current = detailPager.goPage;

  function switchPositionTab(nextShowCleared: boolean) {
    setShowCleared(nextShowCleared);
    setSelectedKey("");
    setTransactions([]);
    setTransactionsError("");
    setSelectedIds(new Set());
    detailPager.goPage(1);
    const url = new URL(window.location.href);
    if (nextShowCleared) url.searchParams.set("showCleared", "1");
    else url.searchParams.delete("showCleared");
    replaceCurrentRouteUrl(`${url.pathname}${url.search}${url.hash}`);
  }

  const loadRepoOverview = useCallback(async () => {
    if (!accountId) return;
    try {
      const res = await fetch(`/api/v1/repo/overview?accountId=${encodeURIComponent(accountId)}`, { cache: "no-store" });
      const data = (await res.json().catch(() => null)) as
        | { ok?: boolean; data?: StockRepoPanelData }
        | null;
      if (data?.ok && data.data) setRepoData(data.data);
    } catch {
      /* 网络失败就保留上一次的数据，不把表清空 */
    }
  }, [accountId]);

  /**
   * 编辑一笔逆回购：与明细页那行「编辑」派发同一个事件（`mmh:repo:edit`），由逆回购窗口按条款回填。
   * 逆回购的条款（品种/本金/成交日/期限/到期日）只存在存单上，这里直接带上，窗口再按 lotId 校准一次。
   */
  const editRepoLot = useCallback((lot: RepoLotRow) => {
    // 一行 = 一张存单（2026-12-14）：编辑按借出腿的现金分录定位整张存单，
    // 本金用借出时的 lentPrincipal（回款后未回款余额已归零）。
    const lotId = lot.lotId ?? lot.id;
    const entryId = lot.lendEntryId ?? lot.relatedEntryIds?.[0];
    if (!entryId) return;
    window.dispatchEvent(
      new CustomEvent("mmh:repo:edit", {
        detail: {
          entryId,
          lotId,
          stockAccountId: accountId || null,
          cashAccountId: lot.cashAccountId ?? null,
          code: lot.code,
          principal: lot.lentPrincipal ?? lot.principal,
          tradeDate: lot.startDate,
          termDays: lot.termDays,
          maturityDate: lot.maturityDate,
          settled: lot.status === "closed",
          note: lot.note ?? "",
          reconciledReadOnly: repoLockedIds.has(lotId),
        },
      }),
    );
  }, [accountId, repoLockedIds]);

  /**
   * 删除一笔逆回购。删的是「借出」那条资金流水，服务端会连带软删存单和已回款子行，
   * 并把本金/利息回补到资金账户 —— 与明细页删除走同一条链路（`entries/delete`）。
   *
   * 这里固定传 `linkedAction: "deleteBusiness"`：逆回购的资金腿和存单是一体的，
   * 只删资金流水会留下「账上钱回来了、存单还挂在在借」的幽灵记录，所以不给这个选项，
   * 而是在确认框里写清「存单和回款一起删、余额回补」。
   */
  const deleteRepoLot = useCallback(async (lot: RepoLotRow) => {
    // 一行 = 一张存单：删除按整张存单处理，入口用借出流水；确认框按借出时的本金显示。
    const lotId = lot.lotId ?? lot.id;
    const entryId = lot.lendEntryId ?? lot.relatedEntryIds?.[0];
    if (!entryId || repoDeletingIds.has(lotId)) return;
    if (repoLockedIds.has(lotId)) {
      window.alert(t("reconcile.lockedError"));
      return;
    }
    const confirmed = await showConfirmDialog({
      title: t("repoShell.deleteConfirmTitle"),
      message: t("repoShell.deleteConfirm", {
        name: lot.name,
        principal: formatCurrencyMoney(lot.lentPrincipal ?? lot.principal, currency),
        startDate: lot.startDate ?? "-",
      }),
      confirmLabel: t("common.delete"),
      cancelLabel: t("common.cancel"),
      tone: "danger",
    });
    if (!confirmed) return;
    setRepoDeletingIds((prev) => new Set(prev).add(lotId));
    const closeBlocking = showBlockingLoading(t("common.batchDeleting"));
    try {
      const result = await callDeleteEntries({ entryIds: [entryId], linkedAction: "deleteBusiness" });
      if (!result.ok) {
        window.alert(result.error);
        return;
      }
      dispatchFinanceDataChanged({
        reason: "repo-lot-delete",
        accountIds: getDeleteRefreshAccountIds(result),
        entryIds: getDeleteRefreshEntryIds(result, [entryId]),
      });
      await loadRepoOverview();
    } catch (error) {
      window.alert(error instanceof Error ? error.message : String(error));
    } finally {
      closeBlocking();
      setRepoDeletingIds((prev) => {
        const next = new Set(prev);
        next.delete(lotId);
        return next;
      });
    }
  }, [currency, loadRepoOverview, repoDeletingIds, repoLockedIds, t]);

  /** 批量改存单条款：勾选存单后按存单提交，服务端重算借出腿、已回款的连回款腿一起重算。 */
  const repoBatchFields = useMemo<BatchReplaceFieldConfig<RepoBatchField>[]>(() => [
    {
      value: "amount",
      label: t("repoShell.colPrincipal"),
      kind: "number",
      placeholder: t("fundShell.batch.amountPlaceholder"),
      hint: t("repoShell.batchPrincipalHint"),
    },
    {
      value: "annualRate",
      label: t("repoShell.colAnnualRate"),
      kind: "number",
      precision: 3,
      placeholder: "0.000",
      hint: t("repoShell.batchAnnualRateHint"),
    },
    {
      value: "tradeDate",
      label: t("repoShell.colTradeDate"),
      kind: "date",
      hint: t("repoShell.batchTradeDateHint"),
    },
    {
      value: "maturityDate",
      label: t("repoShell.colMaturityDate"),
      kind: "date",
      hint: t("repoShell.batchMaturityDateHint"),
    },
    {
      value: "feeRatePercent",
      label: t("repoShell.colFeeRate"),
      kind: "number",
      placeholder: "0.001",
      precision: 5,
      hint: t("repoShell.batchFeeRateHint"),
    },
    {
      value: "fee",
      label: t("txForm.fee"),
      kind: "number",
      placeholder: t("fundShell.batch.amountPlaceholder"),
      hint: t("repoShell.batchFeeHint"),
    },
    {
      value: "note",
      label: t("repoForm.note"),
      kind: "text",
      allowEmpty: true,
      hint: t("repoShell.batchNoteHint"),
    },
  ], [t]);

  /** 单个字段的入参键：数字字段校验后转数字，日期 / 备注原样交服务端。 */
  const repoBatchUpdate = useCallback((field: RepoBatchField, lotId: string, raw: string) => {
    const text = String(raw ?? "").trim();
    if (field === "note") return { lotId, note: text };
    if (field === "tradeDate" || field === "maturityDate") return { lotId, [field]: text };
    const numeric = Number(text.replace(/,/g, ""));
    if (!Number.isFinite(numeric) || numeric < 0 || (field === "amount" && !(numeric > 0))) {
      throw new Error(t("repoShell.batchInvalidValue"));
    }
    return { lotId, [field === "feeRatePercent" ? "ratePercent" : field]: numeric };
  }, [t]);

  const postRepoBatch = useCallback(async (updates: Array<Record<string, unknown>>) => {
    const res = await fetch("/api/v1/repo/lots/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ updates }),
    });
    const data = (await res.json().catch(() => null)) as
      | { ok?: boolean; error?: string; updatedCount?: number }
      | null;
    if (!res.ok || !data?.ok) throw new Error(data?.error ?? t("stockPanel.error.batchUpdateFailed"));
    dispatchFinanceDataChanged({
      reason: "repo-batch-terms",
      accountIds: accountId ? [accountId] : undefined,
    });
    await loadRepoOverview();
    return t("repoShell.batchUpdated", { count: data.updatedCount ?? 0 });
  }, [accountId, loadRepoOverview, t]);

  const applyRepoBatch = useCallback(async (field: RepoBatchField, value: string, lotIds: string[]) => {
    if (lotIds.length === 0) throw new Error(t("stockPanel.error.selectRowsFirst"));
    return postRepoBatch(lotIds.map((lotId) => repoBatchUpdate(field, lotId, value)));
  }, [postRepoBatch, repoBatchUpdate, t]);

  /**
   * 批量改字段的逐行落值（{列名} 公式各行算出的数不同时走它）：
   * 与 applyRepoBatch 同一个端点，服务端的联动（条款 → 借出腿 / 回款腿 / 余额重折）不变。
   */
  const applyRepoBatchRows = useCallback(async (field: RepoBatchField, values: Array<{ id: string; value: string }>) => {
    if (values.length === 0) throw new Error(t("stockPanel.error.selectRowsFirst"));
    return postRepoBatch(values.map((item) => repoBatchUpdate(field, item.id, item.value)));
  }, [postRepoBatch, repoBatchUpdate, t]);

  // cookie 在服务端渲染时读不到，挂载后再校准一次，避免选择框停在默认值。
  useEffect(() => {
    setRepoOccupiedMode(getRepoOccupiedDaysModePreference());
  }, []);

  // 切换占款口径：先更新本机镜像（录入预览立即跟上），再落库并刷新列表里的利息。
  const changeRepoOccupiedMode = useCallback(
    async (next: RepoOccupiedDaysMode) => {
      const prev = repoOccupiedMode;
      setRepoOccupiedMode(next);
      setRepoOccupiedDaysModePreference(next);
      try {
        const res = await fetch("/api/v1/settings/app-preferences", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ repoOccupiedDaysMode: next }),
        });
        const data = (await res.json().catch(() => null)) as { ok?: boolean } | null;
        if (!data?.ok) throw new Error("save failed");
        await loadRepoOverview();
      } catch {
        setRepoOccupiedMode(prev);
        setRepoOccupiedDaysModePreference(prev);
      }
    },
    [loadRepoOverview, repoOccupiedMode],
  );

  /**
   * 进页签先补一次到期回款：「第二天自动回购」不能依赖用户手动点。
   * 回款是幂等的，多刷几次不会重复入账。
   */
  const settleDueRepos = useCallback(async () => {
    try {
      await fetch("/api/v1/repo/auto-redeem", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId }),
      });
    } catch {
      /* 忽略：下一轮打开还会再试 */
    }
  }, [accountId]);

  // 首屏直接落在逆回购（URL `stockTab=repo`）时也要跑一次「到期自动回款 + 重取存单」，
  // 与点页签进入走同一条路径；否则刷新后表里还是服务端快照，已到期的存单仍显示未回款。
  useEffect(() => {
    if (!initialRepoOpen) return;
    void (async () => {
      await settleDueRepos();
      await loadRepoOverview();
    })();
  }, [initialRepoOpen, loadRepoOverview, settleDueRepos]);

  function switchToRepo() {
    setRepoOpen(true);
    setShowCleared(false);
    setSelectedKey("");
    setTransactions([]);
    setTransactionsError("");
    setSelectedIds(new Set());
    detailPager.goPage(1);
    // URL 同步：`stockTab=repo` 让刷新、以及从胶囊菜单「股票」进来时都直接落在逆回购页签。
    const url = new URL(window.location.href);
    let urlChanged = false;
    if (url.searchParams.get("showCleared") === "1") {
      url.searchParams.delete("showCleared");
      urlChanged = true;
    }
    if (url.searchParams.get("stockTab") !== "repo") {
      url.searchParams.set("stockTab", "repo");
      urlChanged = true;
    }
    if (urlChanged) replaceCurrentRouteUrl(`${url.pathname}${url.search}${url.hash}`);
    void (async () => {
      await settleDueRepos();
      await loadRepoOverview();
    })();
  }

  /**
   * 三个 FT 页签的唯一入口（持仓 / 清仓 / 逆回购）。
   * 逆回购是独立数据源（`bondTransaction` 的 repo 行），切出时只需收起；
   * 持仓↔清仓仍走 `switchPositionTab`，由它负责清空选中、翻页与 URL 同步。
   */
  function selectPositionTab(id: string) {
    if (id === "repo") {
      if (!repoOpen) switchToRepo();
      return;
    }
    if (repoOpen) {
      setRepoOpen(false);
      // 切出逆回购时把 URL 标记一起清掉，否则刷新会又弹回逆回购页签。
      const url = new URL(window.location.href);
      if (url.searchParams.get("stockTab") === "repo") {
        url.searchParams.delete("stockTab");
        replaceCurrentRouteUrl(`${url.pathname}${url.search}${url.hash}`);
      }
    }
    if (id === "cleared") {
      if (!showCleared) switchPositionTab(true);
      return;
    }
    if (showCleared) switchPositionTab(false);
  }

  // 服务端首屏数据变化（换账户 / 重新渲染）时同步过来。
  useEffect(() => {
    setRepoData(repo ?? null);
  }, [repo]);

  // 记完一笔逆回购、或从别处删掉存单：页签在显示时才需要立刻重取。
  useEffect(() => {
    if (!repoOpen) return;
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<FinanceDataChangedDetail>).detail ?? {};
      if (!financeChangeAffectsAccount(detail, accountId)) return;
      void loadRepoOverview();
    };
    window.addEventListener(FINANCE_DATA_CHANGED_EVENT, handler as EventListener);
    return () => window.removeEventListener(FINANCE_DATA_CHANGED_EVENT, handler as EventListener);
  }, [accountId, loadRepoOverview, repoOpen]);

  const handleHoldingRowUpdated = useCallback(() => {
    dispatchFinanceDataChanged({ reason: "stock-holding-row-update", accountIds: [accountId] });
    void reloadHoldings().catch(() => undefined);
    if (selectedPosition) void loadTransactions(selectedPosition, true);
  }, [accountId, loadTransactions, reloadHoldings, selectedPosition]);

  const positionColumns = useMemo<AdvancedDataTableColumn<StockPosition>[]>(() => {
    const all: AdvancedDataTableColumn<StockPosition>[] = [
    {
      key: "stock",
      label: t("stockHoldingReport.colStock"),
      width: 220,
      minWidth: 140,
      headerClassName: "text-left",
      className: "px-4",
      sortValue: (p) => `${p.stockCode} ${p.name}`,
      render: (p) => {
        const active = positionKey(p) === selectedKey;
        return renderStockNameCode(p.name, p.stockCode, active);
      },
    },
    {
      key: "units",
      label: t("stockHoldingReport.colQuantity"),
      width: 100,
      minWidth: 72,
      align: "right",
      className: "tabular-nums",
      filterKind: "numberRange",
      filterText: (p) => String(p.units),
      filterNumber: (p) => p.units,
      sortValue: (p) => p.units,
      render: (p) => <span className="text-slate-700">{formatStockQuantity(p.units, p.market, p.stockCode)}</span>,
    },
    {
      key: "avgCost",
      label: t("stockHoldingReport.colAvgCost"),
      width: 100,
      minWidth: 72,
      align: "right",
      className: "tabular-nums",
      filterKind: "numberRange",
      filterText: (p) => String(p.avgCost),
      filterNumber: (p) => p.avgCost,
      sortValue: (p) => p.avgCost,
      render: (p) => <span className="text-slate-700">{p.avgCost.toFixed(4)}</span>,
    },
    {
      key: "cost",
      label: t("stockHoldingReport.colCost"),
      width: 120,
      minWidth: 88,
      align: "right",
      className: "tabular-nums",
      filterKind: "numberRange",
      filterText: (p) => String(p.cost),
      filterNumber: (p) => p.cost,
      sortValue: (p) => p.cost,
      render: (p) => <span className={pnlClass(p.cost, isRedUp)}>{formatCurrencyMoney(p.cost, currency)}</span>,
    },
    {
      key: "nav",
      label: t("stockHoldingReport.colClosePrice"),
      width: 160,
      minWidth: 140,
      align: "right",
      className: "tabular-nums",
      filterKind: "numberRange",
      filterText: (p) => (p.nav == null ? null : String(p.nav)),
      filterNumber: (p) => p.nav ?? null,
      sortValue: (p) => p.nav ?? null,
      render: (p) => (
        <span className="text-slate-700">
          {p.nav == null ? <span className="text-slate-300">-</span> : p.nav.toFixed(4)}
          {p.navDate ? <span className="ml-0.5 whitespace-nowrap text-slate-400">({compactNavDate(p.navDate)})</span> : null}
        </span>
      ),
    },
    {
      key: "marketValue",
      label: t("stockHoldingReport.colMarketValue"),
      width: 120,
      minWidth: 88,
      align: "right",
      className: "tabular-nums",
      filterKind: "numberRange",
      filterText: (p) => String(p.marketValue),
      filterNumber: (p) => p.marketValue,
      sortValue: (p) => p.marketValue,
      render: (p) => <span className={pnlClass(p.marketValue, isRedUp)}>{formatCurrencyMoney(p.marketValue, currency)}</span>,
    },
    {
      key: "floatingPnL",
      label: t("stockHoldingReport.colFloatingPnL"),
      width: 120,
      minWidth: 88,
      align: "right",
      className: "tabular-nums",
      filterKind: "numberRange",
      filterText: (p) => String(p.floatingPnL),
      filterNumber: (p) => p.floatingPnL,
      sortValue: (p) => p.floatingPnL,
      render: (p) => <span className={pnlClass(p.floatingPnL, isRedUp)}>{formatCurrencyMoney(p.floatingPnL, currency)}</span>,
    },
    {
      key: "floatingRate",
      label: t("stockHoldingReport.colFloatingPnLRate"),
      width: 88,
      minWidth: 64,
      align: "right",
      className: "tabular-nums",
      filterKind: "numberRange",
      filterText: (p) => String(p.floatingPnLRate),
      filterNumber: (p) => p.floatingPnLRate,
      sortValue: (p) => p.floatingPnLRate,
      render: (p) => <span className={pnlClass(p.floatingPnLRate, isRedUp)}>{(p.floatingPnLRate * 100).toFixed(2)}%</span>,
    },
    {
      key: "historical",
      label: t("stockPanel.colHistoricalProfit"),
      width: 120,
      minWidth: 88,
      align: "right",
      className: "tabular-nums",
      filterKind: "numberRange",
      filterText: (p) => String(p.historicalProfit ?? 0),
      filterNumber: (p) => p.historicalProfit ?? 0,
      sortValue: (p) => p.historicalProfit ?? 0,
      render: (p) => (
        <span className={pnlClass(p.historicalProfit ?? 0, isRedUp)}>
          {formatCurrencyMoney(p.historicalProfit ?? 0, currency)}
        </span>
      ),
    },
    {
      key: "actions",
      label: "",
      width: 76,
      minWidth: 64,
      align: "right",
      render: (p) => (
        <StockHoldingRowActions
          accountId={accountId}
          position={{
            securityId: p.securityId ?? null,
            market: p.market ?? null,
            stockCode: p.stockCode,
            name: p.name,
            nav: p.nav,
            navDate: p.navDate ?? null,
          }}
          onUpdated={handleHoldingRowUpdated}
        />
      ),
    },
    ];

    /**
     * 清仓行没有持仓数量/成本/市值，展示的是「这一轮投了多少、收回多少、赚了多少」。
     * 同一只股票可以清仓多次，首买日与清仓日就是用来区分这几条记录的。
     */
    if (!showCleared) return all;
    const clearedOnly: AdvancedDataTableColumn<StockPosition>[] = [
      {
        key: "firstBuy",
        label: t("stockPanel.colFirstBuy"),
        width: 108,
        minWidth: 84,
        headerClassName: "text-left",
        className: "tabular-nums text-slate-600",
        filterText: (p: any) => String(p.firstBuyDate ?? ""),
        sortValue: (p: any) => String(p.firstBuyDate ?? ""),
        render: (p: any) => p.firstBuyDate || "-",
      },
      {
        key: "clearedDate",
        label: t("stockPanel.colClearedDate"),
        width: 108,
        minWidth: 84,
        headerClassName: "text-left",
        className: "tabular-nums text-slate-600",
        filterText: (p: any) => String(p.clearedDate ?? ""),
        sortValue: (p: any) => String(p.clearedDate ?? ""),
        render: (p: any) => p.clearedDate || "-",
      },
      {
        key: "buyAmount",
        label: t("stockPanel.colBuyAmount"),
        width: 120,
        minWidth: 88,
        align: "right",
        className: "tabular-nums",
        filterKind: "numberRange",
        filterText: (p: any) => String(p.totalBuyAmount ?? 0),
        filterNumber: (p: any) => p.totalBuyAmount ?? 0,
        sortValue: (p: any) => p.totalBuyAmount ?? 0,
        render: (p: any) => <span className="text-slate-700">{formatCurrencyMoney(p.totalBuyAmount ?? 0, currency)}</span>,
      },
      {
        key: "redeemAmount",
        label: t("stockPanel.colRedeemAmount"),
        width: 120,
        minWidth: 88,
        align: "right",
        className: "tabular-nums",
        filterKind: "numberRange",
        filterText: (p: any) => String(p.totalRedeemAmount ?? 0),
        filterNumber: (p: any) => p.totalRedeemAmount ?? 0,
        sortValue: (p: any) => p.totalRedeemAmount ?? 0,
        render: (p: any) => <span className="text-slate-700">{formatCurrencyMoney(p.totalRedeemAmount ?? 0, currency)}</span>,
      },
      {
        key: "returnRate",
        label: t("stockPanel.colReturnRate"),
        width: 88,
        minWidth: 64,
        align: "right",
        className: "tabular-nums",
        filterKind: "numberRange",
        filterText: (p: any) => String(p.returnRate ?? 0),
        filterNumber: (p: any) => p.returnRate ?? 0,
        sortValue: (p: any) => p.returnRate ?? 0,
        render: (p: any) => <span className={pnlClass(p.returnRate ?? 0, isRedUp)}>{((p.returnRate ?? 0) * 100).toFixed(2)}%</span>,
      },
    ];
    const stockColumn = all.find((column) => column.key === "stock");
    const historicalColumn = all.find((column) => column.key === "historical");
    return [stockColumn!, ...clearedOnly, historicalColumn!];
  }, [accountId, currency, handleHoldingRowUpdated, isRedUp, selectedKey, showCleared, t]);

  const positionSummaryRow = useMemo(() => {
    if (displayPositions.length === 0) return undefined;
    const displayMarketValue = showCleared ? 0 : marketValue;
    const displayCost = showCleared ? 0 : cost;
    const totalFloating = displayMarketValue - displayCost;
    const totalHistorical = displayPositions.reduce((sum, p) => sum + (p.historicalProfit ?? 0), 0);
    return {
      cells: {
        stock: t("liabilityShell.summaryRow"),
        units: <span className="tabular-nums text-slate-800">{t(showCleared ? "stockPanel.clearedCount" : "stockPanel.holdingCount", { count: displayPositions.length })}</span>,
        cost: <span className={`tabular-nums ${pnlClass(displayCost, isRedUp)}`}>{formatCurrencyMoney(displayCost, currency)}</span>,
        marketValue: <span className={`tabular-nums ${pnlClass(displayMarketValue, isRedUp)}`}>{formatCurrencyMoney(displayMarketValue, currency)}</span>,
        floatingPnL: <span className={`tabular-nums ${pnlClass(totalFloating, isRedUp)}`}>{formatCurrencyMoney(totalFloating, currency)}</span>,
        floatingRate: <span className={`tabular-nums ${pnlClass(displayCost !== 0 ? totalFloating / displayCost : 0, isRedUp)}`}>{displayCost !== 0 ? formatPercent(totalFloating / displayCost) : "-"}</span>,
        historical: <span className={`tabular-nums ${pnlClass(totalHistorical, isRedUp)}`}>{formatCurrencyMoney(totalHistorical, currency)}</span>,
      },
    };
  }, [cost, currency, displayPositions, isRedUp, marketValue, showCleared, t]);

  const transactionColumns = useMemo<AdvancedDataTableColumn<StockTransaction>[]>(() => {
    const numberFilterText = (value: number | null | undefined) =>
      value == null || !Number.isFinite(value) ? null : String(value);
    const optionalNumber = (value: number | null | undefined) =>
      value == null || !Number.isFinite(Number(value)) ? null : Number(value);
    const renderOptionalCurrency = (value: number | null | undefined) => {
      const amount = optionalNumber(value);
      return (
        <span className="tabular-nums text-xs text-slate-600">
          {amount == null ? <span className="text-slate-300">-</span> : formatCurrencyMoney(amount, currency)}
        </span>
      );
    };
    const feeComponentColumn = (
      key: keyof Pick<StockTransaction, "commission" | "stampTax" | "transferFee" | "exchangeFee" | "regulatoryFee" | "otherFee">,
      label: string,
    ): AdvancedDataTableColumn<StockTransaction> => ({
      key,
      label,
      width: 96,
      minWidth: 76,
      hideable: true,
      defaultHidden: true,
      align: "right",
      className: "tabular-nums",
      filterKind: "numberRange",
      filterText: (tx) => numberFilterText(optionalNumber(tx[key])),
      filterNumber: (tx) => optionalNumber(tx[key]),
      // 公式引用口径：未填的分项按 0 参与计算，点选 `{佣金}` 这类列不会因某行空值整批报错。
      referenceNumber: (tx) => optionalNumber(tx[key]) ?? 0,
      sortValue: (tx) => optionalNumber(tx[key]),
      render: (tx) => renderOptionalCurrency(tx[key]),
    });
    return [
      {
        key: "stock",
        label: t("stockHoldingReport.colStock"),
        width: 200,
        minWidth: 140,
        hideable: true,
        defaultHidden: true,
        filterText: (tx) => [tx.stockName, tx.stockCode].filter(Boolean).join(" "),
        sortValue: (tx) => `${tx.stockName ?? ""} ${tx.stockCode}`,
        render: (tx) => renderStockNameCode(tx.stockName, tx.stockCode),
      },
      {
        key: "tradeDate",
        label: t("detail.column.date"),
        width: 112,
        minWidth: 96,
        filterKind: "dateRange",
        filterText: (tx) => tx.tradeDate || "",
        sortValue: (tx) => tx.tradeDate || null,
        render: (tx) => <span className="tabular-nums text-slate-600">{tx.tradeDate}</span>,
      },
      {
        key: "settleDate",
        label: t("stockTx.settleDateLabel"),
        width: 112,
        minWidth: 96,
        hideable: true,
        defaultHidden: true,
        filterKind: "dateRange",
        filterText: (tx) => tx.settleDate || "",
        sortValue: (tx) => tx.settleDate || null,
        render: (tx) => <span className="tabular-nums text-slate-600">{tx.settleDate || <span className="text-slate-300">-</span>}</span>,
      },
      {
        key: "stockAccount",
        label: t("viewImport.stockAccount"),
        width: 160,
        minWidth: 118,
        hideable: true,
        defaultHidden: true,
        filterText: (tx) => accountColumnText(tx.stockAccountId, tx.stockAccountName),
        sortValue: (tx) => accountColumnText(tx.stockAccountId, tx.stockAccountName) || null,
        truncate: true,
        cellTitle: (tx) => accountColumnTitle(tx.stockAccountId, tx.stockAccountName),
        render: (tx) => accountColumnText(tx.stockAccountId, tx.stockAccountName)
          ? <span className="text-slate-600">{accountColumnText(tx.stockAccountId, tx.stockAccountName)}</span>
          : <span className="text-slate-300">-</span>,
      },
      {
        key: "cashAccount",
        label: t("viewImport.cashAccount"),
        width: 160,
        minWidth: 118,
        hideable: true,
        defaultHidden: true,
        filterText: (tx) => accountColumnText(tx.cashAccountId, tx.cashAccountName),
        sortValue: (tx) => accountColumnText(tx.cashAccountId, tx.cashAccountName) || null,
        truncate: true,
        cellTitle: (tx) => accountColumnTitle(tx.cashAccountId, tx.cashAccountName),
        render: (tx) => accountColumnText(tx.cashAccountId, tx.cashAccountName)
          ? <span className="text-slate-600">{accountColumnText(tx.cashAccountId, tx.cashAccountName)}</span>
          : <span className="text-slate-300">-</span>,
      },
      {
        key: "action",
        label: t("depositShell.colAction"),
        width: 88,
        minWidth: 72,
        filterText: (tx) => actionLabel(t, tx.action),
        sortValue: (tx) => actionLabel(t, tx.action),
        render: (tx) => <span className="text-slate-700">{actionLabel(t, tx.action)}</span>,
      },
      {
        key: "market",
        label: t("reports.stock.market"),
        width: 76,
        minWidth: 64,
        hideable: true,
        defaultHidden: true,
        filterText: (tx) => tx.market || "",
        sortValue: (tx) => tx.market || null,
        render: (tx) => tx.market ? <span className="text-slate-600">{tx.market}</span> : <span className="text-slate-300">-</span>,
      },
      {
        key: "quantity",
        label: t("stockHoldingReport.colQuantity"),
        width: 104,
        minWidth: 84,
        align: "right",
        className: "tabular-nums",
        filterKind: "numberRange",
        filterText: (tx) => numberFilterText(tx.quantity == null ? null : Number(tx.quantity)),
        filterNumber: (tx) => (tx.quantity == null ? null : Number(tx.quantity)),
        sortValue: (tx) => (tx.quantity == null ? null : Number(tx.quantity)),
        render: (tx) => (
          <span className="whitespace-nowrap tabular-nums text-slate-700">
            {tx.quantity == null ? <span className="text-slate-300">-</span> : formatStockQuantity(Number(tx.quantity), tx.market, tx.stockCode)}
          </span>
        ),
      },
      {
        key: "price",
        label: t("stockPanel.colPrice"),
        width: 100,
        minWidth: 80,
        align: "right",
        className: "tabular-nums",
        filterKind: "numberRange",
        filterText: (tx) => numberFilterText(tx.price == null ? null : Number(tx.price)),
        filterNumber: (tx) => (tx.price == null ? null : Number(tx.price)),
        sortValue: (tx) => (tx.price == null ? null : Number(tx.price)),
        render: (tx) => (
          <span className="whitespace-nowrap tabular-nums text-slate-700">
            {tx.price == null ? <span className="text-slate-300">-</span> : Number(tx.price).toFixed(4)}
          </span>
        ),
      },
      {
        key: "grossAmount",
        label: t("stockPanel.colGrossAmount"),
        width: 120,
        minWidth: 92,
        align: "right",
        className: "tabular-nums",
        filterKind: "numberRange",
        filterText: (tx) => numberFilterText(Math.abs(Number(tx.grossAmount ?? 0))),
        filterNumber: (tx) => Math.abs(Number(tx.grossAmount ?? 0)),
        sortValue: (tx) => Math.abs(Number(tx.grossAmount ?? 0)),
        render: (tx) => <span className="tabular-nums text-slate-700">{formatCurrencyMoney(Number(tx.grossAmount ?? 0), currency)}</span>,
      },
      {
        key: "netAmount",
        label: t("stockTx.netAmountLabel"),
        width: 120,
        minWidth: 92,
        hideable: true,
        defaultHidden: true,
        align: "right",
        className: "tabular-nums",
        filterKind: "numberRange",
        filterText: (tx) => numberFilterText(optionalNumber(tx.netAmount)),
        filterNumber: (tx) => optionalNumber(tx.netAmount),
        // 公式引用口径：未填净金额的行按 0 参与计算。
        referenceNumber: (tx) => optionalNumber(tx.netAmount) ?? 0,
        sortValue: (tx) => optionalNumber(tx.netAmount),
        render: (tx) => renderOptionalCurrency(tx.netAmount),
      },
      {
        key: "fee",
        label: t("stockPanel.colFee"),
        width: 96,
        minWidth: 76,
        align: "right",
        className: "tabular-nums",
        filterKind: "numberRange",
        filterText: (tx) => numberFilterText(totalFee(tx)),
        filterNumber: (tx) => totalFee(tx),
        sortValue: (tx) => totalFee(tx),
        render: (tx) => <span className="tabular-nums text-slate-600">{formatCurrencyMoney(totalFee(tx), currency)}</span>,
      },
      feeComponentColumn("commission", t("stockFee.feeType.commission")),
      feeComponentColumn("stampTax", t("stockFee.feeType.stamp_tax")),
      feeComponentColumn("transferFee", t("stockFee.feeType.transfer_fee")),
      feeComponentColumn("exchangeFee", t("stockFee.feeType.exchange_fee")),
      feeComponentColumn("regulatoryFee", t("stockFee.feeType.regulatory_fee")),
      feeComponentColumn("otherFee", t("stockFee.feeType.other")),
      {
        key: "cash",
        label: t("stockPanel.colCashFlow"),
        width: 120,
        minWidth: 92,
        align: "right",
        className: "tabular-nums",
        filterKind: "numberRange",
        filterText: (tx) => numberFilterText(cashAmount(tx)),
        filterNumber: (tx) => cashAmount(tx),
        sortValue: (tx) => cashAmount(tx),
        render: (tx) => (
          <span className={`tabular-nums ${pnlClass(cashAmount(tx), isRedUp)}`}>{formatCurrencyMoney(cashAmount(tx), currency)}</span>
        ),
      },
      {
        key: "realized",
        label: t("stockHoldingReport.colRealized"),
        width: 110,
        minWidth: 84,
        align: "right",
        className: "tabular-nums",
        filterKind: "numberRange",
        filterText: (tx) => numberFilterText(tx.realizedProfit == null ? null : Number(tx.realizedProfit)),
        filterNumber: (tx) => (tx.realizedProfit == null ? null : Number(tx.realizedProfit)),
        // 公式引用口径：没有已实现收益的行按 0 参与计算。
        referenceNumber: (tx) => (tx.realizedProfit == null ? 0 : Number(tx.realizedProfit)),
        sortValue: (tx) => (tx.realizedProfit == null ? null : Number(tx.realizedProfit)),
        render: (tx) => (
          <span className={`tabular-nums ${pnlClass(Number(tx.realizedProfit ?? 0), isRedUp)}`}>
            {tx.realizedProfit == null ? <span className="text-slate-300">-</span> : formatCurrencyMoney(Number(tx.realizedProfit), currency)}
          </span>
        ),
      },
      {
        key: "note",
        label: t("detail.column.remark"),
        width: 180,
        minWidth: 110,
        hideable: true,
        filterText: (tx) => String(tx.note ?? "").trim(),
        sortValue: (tx) => String(tx.note ?? "").trim() || null,
        truncate: true,
        cellTitle: (tx) => String(tx.note ?? "").trim(),
        render: (tx) => {
          const note = String(tx.note ?? "").trim();
          return note ? <span className="text-slate-600">{note}</span> : <span className="text-slate-300">-</span>;
        },
      },
    ];
  }, [currency, isRedUp, t]);

  const openEditTransaction = useCallback((tx: StockTransaction) => {
    window.dispatchEvent(new CustomEvent("mmh:stock:edit", {
      detail: {
        requestId: `edit-${tx.id}`,
        transaction: {
          id: tx.id,
          stockAccountId: tx.stockAccountId ?? accountId,
          cashAccountId: tx.cashAccountId ?? null,
          securityId: tx.securityId ?? null,
          market: tx.market ?? "",
          stockCode: tx.stockCode,
          stockName: tx.stockName ?? null,
          action: tx.action,
          source: tx.source ?? null,
          tradeDate: tx.tradeDate,
          settleDate: tx.settleDate ?? null,
          grossAmount: tx.grossAmount == null ? null : Number(tx.grossAmount),
          netAmount: tx.netAmount == null ? null : Number(tx.netAmount),
          quantity: tx.quantity == null ? null : Number(tx.quantity),
          price: tx.price == null ? null : Number(tx.price),
          note: tx.note ?? null,
        },
      },
    }));
  }, [accountId]);

  const transactionRowActions = useCallback((tx: StockTransaction) => {
    const deleting = deletingIds.has(tx.id);
    const hasBusinessLink = (tx.linkIds?.length ?? 0) > 0;
    const linkLabels = hasBusinessLink ? (tx.cashAccountName ? [tx.cashAccountName] : []) : [];
    const linkTitle = hasBusinessLink
      ? t("stockPanel.linkedTitle", { labels: linkLabels.join("、") || t("stockPanel.businessCashFlow") })
      : t("stockPanel.unlinkedTitle");
    return (
      <div className="flex shrink-0 items-center justify-end gap-1">
        <BusinessLinkActionButton
          active={hasBusinessLink}
          title={linkTitle}
          onClick={() => undefined}
        />
        <button
          type="button"
          onClick={() => openEditTransaction(tx)}
          className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-slate-200 bg-white text-slate-600 hover:bg-slate-50`}
          title={t("stockPanel.editTransaction")}
          aria-label={t("stockPanel.editTransaction")}
        >
          <Pencil />
        </button>
        <button
          type="button"
          onClick={() => { void deleteTransaction(tx.id); }}
          disabled={deleting}
          className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-red-200 bg-white text-red-600 hover:bg-red-50 disabled:opacity-50`}
          title={deleting ? t("stockPanel.deleting") : t("stockPanel.deleteTransaction")}
          aria-label={deleting ? t("stockPanel.deleting") : t("stockPanel.deleteTransaction")}
        >
          <Trash2 />
        </button>
      </div>
    );
  }, [deleteTransaction, deletingIds, openEditTransaction, t]);

  // 三个 FT 页签（「股票持仓、清仓、逆回购用三个 FT 页签」）：逆回购与持仓/清仓同属
  // 「这个股票账户里的东西」，因此共用一条页签条 + 一张卡片，切换只换卡片里的表格。
  const positionTabItems = [
    { id: "holding", label: t("invest.filterHolding") },
    { id: "cleared", label: t("invest.filterCleared") },
    { id: "repo", label: t("repoForm.title") },
  ];
  const activePositionTab = repoOpen ? "repo" : showCleared ? "cleared" : "holding";

  const toggleTransactionSelection = (key: string, next: boolean) => {
    setSelectedIds((prev) => {
      const result = new Set(prev);
      if (next) result.add(key);
      else result.delete(key);
      return result;
    });
  };

  const transactionBatchToolbar = batchTargetIds.length > 0 ? (
    <div className="flex shrink-0 items-center gap-1">
      <BatchReplacePopoverButton
        fields={batchFields}
        targetCount={batchTargetIds.length}
        targetLabel={t("stockPanel.selected")}
        buttonTitle={t("common.edit")}
        buttonClassName="h-6 w-6 rounded border border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100 disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center [&_svg]:h-3.5 [&_svg]:w-3.5"
        onApply={applyBatch}
        referenceColumns={transactionColumns}
        referenceRows={transactions.filter((tx) => batchTargetIds.includes(tx.id))}
        getRowId={(tx) => tx.id}
        onApplyRows={(field, values) => applyBatch(field, "", values)}
      />
      <button
        type="button"
        onClick={() => void applyBatchDelete()}
        disabled={batchDeleting}
        className="flex h-6 w-6 items-center justify-center rounded border border-red-200 bg-red-50 text-red-700 hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-40"
        title={t("stockPanel.deleteSelected")}
        aria-label={t("stockPanel.deleteSelected")}
      >
        <Trash2 className="h-3.5 w-3.5" />
      </button>
      <AdvancedDataTableSelectionBadge
        count={batchTargetIds.length}
        onClear={() => setSelectedIds(new Set())}
      />
    </div>
  ) : null;

  /** 持仓卡片右上角的「编辑 / 刷新行情」动作，取自列表定义的 actions 列。 */
  const renderPositionActions = (position: StockPosition, index: number) =>
    positionColumns.find((column) => column.key === "actions")?.render?.(position, index) ?? null;

  // 占款口径就地切换：改完列表的「占款/预计利息」立刻按新口径重算。
  const repoOccupiedModeControl = (
    <label
      className="flex h-7 shrink-0 items-center gap-1.5 rounded border border-slate-200 bg-white px-2 text-xs text-slate-500"
      title={t("repoForm.occupiedMode.hint")}
    >
      <span className="whitespace-nowrap">{t("repoForm.occupiedMode.label")}</span>
      <select
        value={repoOccupiedMode}
        onChange={(event) => void changeRepoOccupiedMode(event.target.value as RepoOccupiedDaysMode)}
        className="h-5 cursor-pointer rounded border-0 bg-transparent pr-1 text-xs text-slate-700 outline-none"
      >
        <option value="actual">{t("repoForm.occupiedMode.actual")}</option>
        <option value="term">{t("repoForm.occupiedMode.term")}</option>
        <option value="arrival_gap">{t("repoForm.occupiedMode.arrival_gap")}</option>
      </select>
    </label>
  );

  const positionToolbar = (
    <div data-advanced-table-toolbar className="flex shrink-0 items-center justify-end gap-2">
      {/* 逆回购页签不显示这条信息（2026-12-14 用户：「这个不用显示，只要显示右边的占款口径
          与表头设置按钮在同一行」）：桌面端占款口径进表格工具栏，手机端留在这条工具条上。 */}
      {repoOpen ? null : (
        <div className="advanced-table-toolbar-scroll flex min-w-0 flex-1 items-center gap-x-3 overflow-x-auto text-left text-xs text-slate-500 [&>*]:shrink-0">
          {/* 余额后面带上实际资金账户名：多只资金账户并存时，用户才知道这个数字是谁的。 */}
          <span className="flex h-6 min-w-0 shrink items-center" title={stockCashAccountHoverTitle ?? stockCashAccountName ?? undefined}>
            <span className="shrink-0">{t("stockPanel.cashBalanceLabel")}</span>
            {stockCashAccountName ? (
              <span className="ml-1 max-w-[12rem] truncate text-slate-400">{stockCashAccountName}</span>
            ) : null}
            <span className={`ml-2 shrink-0 font-semibold tabular-nums ${pnlClass(cashBalance, isRedUp)}`}>{formatCurrencyMoney(cashBalance, currency)}</span>
          </span>
        </div>
      )}
      <div className="advanced-table-toolbar-scroll flex min-w-0 max-w-full shrink-0 items-center gap-1 overflow-x-auto whitespace-nowrap text-xs md:overflow-visible [&>*]:shrink-0">
        {/* 逆回购页签**不放**卡片内记账按钮（2026-11-12 用户：「逆回购卡片不要显示『记一笔』」）：
            记账入口统一收敛到右上角胶囊菜单「股票 › 逆回购」，卡片只负责展示存单，
            同一动作不再有两个入口。 */}
        {repoOpen ? (
          repoOccupiedModeControl
        ) : (
          <>
            <OpeningSetupButton view="investstock" accountId={accountId} />
            <ViewExcelImportMenuButton
              className={HANDSET_HIDDEN_CLASS}
              kind="stock"
              accountId={accountId}
              stockAccountName={accountLabel}
              stockAccountExportLabel={accountExportLabel}
              exportItems={[{
                label: showCleared ? t("stockPanel.export.cleared") : t("stockPanel.export.holdings"),
                disabled: displayPositions.length === 0,
                onClick: () => void exportHoldings(),
              }]}
              excelExport={{
                label: t("stockPanel.export.detail"),
                rows: [],
                filename: `${t("viewImport.sheetStockTransactions")}_${accountLabel.replace(/[\\/:*?"<>|]/g, "_")}.xlsx`,
                sheetName: t("viewImport.sheetStockTransactions"),
                title: t("stockPanel.export.detailTitle"),
                description: t("viewImport.exportDescription"),
                defaultScope: selectedPosition ? "current" : "all",
                scopeOptions: [
                  ...(selectedPosition ? [{
                    key: "current",
                    label: t("stockPanel.export.scopeCurrent", { name: selectedPosition.name }),
                    loadDefaultDateRange: async () => loadStockExportDateBounds("current"),
                    loadRows: async () => buildStockTransactionExportRows("current"),
                  }] : []),
                  {
                    key: "all",
                    label: t("stockPanel.export.scopeAll"),
                    loadDefaultDateRange: async () => loadStockExportDateBounds("all"),
                    loadRows: async () => buildStockTransactionExportRows("all"),
                  },
                ],
              }}
            />
            <StockFeeRuleSettingsButton accountId={accountId} accountLabel={accountLabel} currency={currency} />
            <button
              type="button"
              onClick={() => void refreshClosingPrices()}
              disabled={refreshingPrice || positions.length === 0}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-slate-50 text-slate-500 transition-colors hover:bg-blue-50 hover:text-blue-600 disabled:cursor-not-allowed disabled:opacity-50"
              title={t("stockPanel.refreshPriceTitle")}
              aria-label={t("stockPanel.refreshPriceTitle")}
            >
              <RefreshCcw className={`h-3.5 w-3.5 ${refreshingPrice ? "animate-spin" : ""}`} />
            </button>
            <button
              type="button"
              onClick={() => {
                window.dispatchEvent(new CustomEvent("mmh:create-transaction:open", {
                  detail: {
                    requestId: `stock-transfer-${Date.now()}-${Math.random().toString(16).slice(2)}`,
                    source: "launcher",
                    item: { type: "transfer", remark: t("stockPanel.transfer") },
                    lockedType: "transfer",
                    stockTransferMode: true,
                    stockCashAccountId: stockCashAccountId ?? "",
                    stockCashAccountName: stockCashAccountName || "",
                    defaultFromAccountId: "",
                    defaultToAccountId: stockCashAccountId ?? "",
                  },
                }));
              }}
              className="h-7 rounded border border-slate-200 bg-white px-2.5 text-xs text-slate-500 hover:bg-blue-50 hover:text-blue-600"
              title={t("stockPanel.transferTitle")}
            >
              {t("stockPanel.transfer")}
            </button>
            {refreshMessage ? <span className="px-1 text-[10px] text-slate-500">{refreshMessage}</span> : null}
          </>
        )}
      </div>
    </div>
  );

  return (
    <div className={`flex min-h-0 flex-1 flex-col bg-transparent ${isMobileDevice ? "p-0" : "p-4 md:p-5"}`}>
      {isMobileDevice ? (
        /* 手机：持仓/清仓/逆回购卡片在上、明细卡片在下，不分栏、不出现表格。 */
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain bg-slate-100 px-3 pb-28 pt-3">
          <section className="overflow-hidden rounded-lg border border-slate-200 bg-white">
            <div className="flex items-center gap-1 border-b border-slate-100 px-3 py-2">
              {positionTabItems.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => selectPositionTab(tab.id)}
                  className={`h-6 rounded px-2 text-xs font-medium ${tab.id === activePositionTab ? "bg-blue-50 text-blue-700" : "text-slate-500 hover:text-slate-700"}`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
            <div className="border-b border-slate-100 px-3 py-2">{positionToolbar}</div>
            {repoOpen ? (
              <RepoLotsTable
                rows={repoData?.lots ?? []}
                currency={currency}
                onEdit={editRepoLot}
                onDelete={(lot) => void deleteRepoLot(lot)}
                deletingIds={repoDeletingIds}
                lockedIds={repoLockedIds}
                batchFields={repoBatchFields}
                onBatchApply={applyRepoBatch}
                onBatchApplyRows={applyRepoBatchRows}
                isRedUp={isRedUp}
              />
            ) : (
              <MobileRecordCards
                layout="flow"
                className="bg-white"
                columns={positionColumns}
                rows={displayPositions}
                rowKey={(p) => `${positionKey(p)}#${p.clearedDate ?? ""}`}
                titleKey="stock"
                headlineKey={showCleared ? "historical" : "marketValue"}
                emptyText={showCleared ? t("stockPanel.noCleared") : t("stockHoldingReport.empty")}
                onRowClick={(p) => void loadTransactions(p)}
                isRowSelected={(p) => positionKey(p) === selectedKey}
                rowActions={renderPositionActions}
                summary={positionSummaryRow ? <MobileSummaryGrid summary={positionSummaryRow} columns={positionColumns} /> : undefined}
              />
            )}
          </section>

          {selectedPosition && !repoOpen ? (
            <section className="rounded-lg border border-slate-200 bg-white">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-3 py-2">
                <div className="flex min-w-0 flex-wrap items-center gap-1">
                  {transactionBatchToolbar}
                  <span className="ml-1 text-sm font-semibold text-slate-800">{t("liabilityShell.tabEntries")}</span>
                  <span className="min-w-0 truncate text-[11px] text-slate-500">{selectedPosition.name}</span>
                  <span className="shrink-0 text-[11px] text-slate-400">{t("stockPanel.entryCount", { count: transactions.length })}</span>
                </div>
              </div>
              {transactionsLoading ? (
                <div className="flex min-h-[120px] items-center justify-center px-3 py-6 text-xs text-slate-500">{t("stockPanel.detailLoading")}</div>
              ) : transactionsError ? (
                <div className="flex min-h-[120px] items-center justify-center px-3 py-6 text-xs text-rose-600">{transactionsError}</div>
              ) : (
                <MobileRecordCards
                  layout="flow"
                  className="bg-white"
                  columns={transactionColumns}
                  rows={transactions}
                  rowKey={(tx) => tx.id}
                  titleKey="tradeDate"
                  headlineKey="cash"
                  emptyText={t("stockPanel.noTransactions")}
                  selectable
                  selectedKeys={selectedIds}
                  onToggleRow={toggleTransactionSelection}
                  onRowDoubleClick={(tx) => openEditTransaction(tx)}
                  rowActions={transactionRowActions}
                />
              )}
            </section>
          ) : null}
        </div>
      ) : (
      <ResizableVerticalSplit
        storageKey={`mmh:stock-shell:${accountId}:split-height`}
        hasLowerPane={!repoOpen && Boolean(selectedPosition)}
        defaultUpperHeight={360}
        separatorLabel={t("stockPanel.resizeLabel")}
        separatorTitle={t("stockPanel.resizeTitle")}
        stackOnMobile
      >
      {/* FT 卡片：页签条是**流内**元素（高 = 页签内容，底边 = 卡片上缘、不随窗格伸缩），
          页签组靠左、等宽（隐形量尺按最长标签定宽），几何见 `@/app/login/FolderTabs` 文件头。 */}
      <div className="relative flex h-full min-h-0 flex-col">
        <div className={FOLDER_TAB_STRIP}>
          <div className="flex h-full max-w-[calc(100%-9rem)] items-start gap-1.5">
            {positionTabItems.map((tab, index) => {
              const active = tab.id === activePositionTab;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => selectPositionTab(tab.id)}
                  className={folderTabClass(
                    active,
                    index === positionTabItems.length - 1,
                    "stretch",
                    index === 0,
                    folderTabNeighbors(positionTabItems.map((item) => item.id), tab.id, activePositionTab),
                  )}
                >
                  {/* 活动页签不能 overflow-hidden（下缘凹角画在按钮盒外），裁切交给内层 span。 */}
                  <span className="relative block overflow-hidden whitespace-nowrap">
                    <FolderTabRuler labels={positionTabItems.map((item) => item.label)} />
                    {tab.label}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* 内容板：`ft-card-surface-fill` 撑满窗格（窗格高度由拖拽决定）。
            卡片里只有表格，上下 12px / 左右贴边由 `.ft-card-surface:has(table)` 接管；
            信息条与按钮挂 `data-advanced-table-toolbar`：顶部 12px 留白归零、底色取卡片色，
            于是「页签条 → 信息条 → 表头灰带」是同一块底色，不出现第二块背景。 */}
        <div className="ft-card-surface ft-card-surface-fill">
          {/* 逆回购页签不再单起一条信息条：占款口径交给表格工具栏，与「表头设置」同一行。 */}
          {repoOpen ? null : positionToolbar}

          <div className="min-h-0 flex-1">
            {repoOpen ? (
              <RepoLotsTable
                rows={repoData?.lots ?? []}
                currency={currency}
                onEdit={editRepoLot}
                onDelete={(lot) => void deleteRepoLot(lot)}
                deletingIds={repoDeletingIds}
                lockedIds={repoLockedIds}
                batchFields={repoBatchFields}
                onBatchApply={applyRepoBatch}
                onBatchApplyRows={applyRepoBatchRows}
                occupiedModeControl={repoOccupiedModeControl}
                isRedUp={isRedUp}
              />
            ) : (
              <AdvancedDataTable
                storageKey="mmh_stock_shell_positions_advanced_v1"
                columns={positionColumns}
                resetKey={showCleared ? "cleared" : "holding"}
                rows={displayPositions}
                // 同一只股票可能清仓过多次（一次清仓一条记录），行 key 要带上周期才唯一。
                rowKey={(p) => `${positionKey(p)}#${p.clearedDate ?? ""}`}
                emptyText={showCleared ? t("stockPanel.noCleared") : t("stockHoldingReport.empty")}
                minTableWidth={976}
                rowClassName={(p) => {
                  const active = positionKey(p) === selectedKey;
                  return `cursor-pointer ${active ? "bg-blue-50 hover:bg-blue-50" : "hover:bg-blue-50/40"}`;
                }}
                onRowClick={(p) => void loadTransactions(p)}
                showFilters={false}
                fillHeight
                toolbarMode="none"
                draggableRows={false}
                summaryRow={positionSummaryRow}
                summaryRowPlacement="footer"
              />
            )}
            </div>
        </div>
      </div>

      {selectedPosition ? (
        <div className="panel-surface flex h-full min-h-0 flex-col overflow-hidden">
            <div className="panel-header h-12 shrink-0">
              <div className="flex min-w-0 items-center gap-1 text-sm font-semibold text-slate-800">
                {batchTargetIds.length > 0 ? (
                  <div className="flex shrink-0 items-center gap-1">
                    {transactionBatchToolbar}
                    <span className="mx-1 h-4 w-px bg-slate-200" />
                  </div>
                ) : null}
                <span className="shrink-0">{t("liabilityShell.tabEntries")}</span>
                <div className="ml-2 min-w-0 max-w-[16rem]">{renderStockNameCode(selectedPosition.name, selectedPosition.stockCode)}</div>
                <span className="ml-2 text-xs font-normal text-slate-400">{t("stockPanel.entryCount", { count: transactions.length })}</span>
              </div>
              <div className="flex shrink-0 items-center gap-2 text-xs text-slate-400">
                {deleteMessage ? <span className="text-[11px] text-slate-500">{deleteMessage}</span> : null}
                <div className="flex items-center gap-1">
                  <span className="text-slate-300">|</span>
                  <DetailTablePaginationControls pager={detailPager} />
                  <span className="text-slate-300">|</span>
                  <button
                    type="button"
                    data-advanced-table-column-settings
                    onClick={(event) => {
                      const rect = event.currentTarget.getBoundingClientRect();
                      window.dispatchEvent(new CustomEvent(STOCK_DETAIL_COLUMN_SETTINGS_EVENT, {
                        detail: { anchorRect: { right: rect.right, bottom: rect.bottom } },
                      }));
                    }}
                    className="h-6 w-6 rounded border border-slate-200 bg-white inline-flex items-center justify-center text-slate-500 hover:bg-slate-50"
                    title={t("table.columnSettings")}
                    aria-label={t("table.columnSettings")}
                  >
                    <SlidersHorizontal className="h-3 w-3" />
                  </button>
                </div>
              </div>
            </div>
            <div className="min-h-0 flex-1">
              {transactionsLoading ? (
                <div className="flex h-full min-h-[160px] items-center justify-center text-xs text-slate-500">{t("stockPanel.detailLoading")}</div>
              ) : transactionsError ? (
                <div className="flex h-full min-h-[160px] items-center justify-center text-xs text-rose-600">{transactionsError}</div>
              ) : (
                <AdvancedDataTable
                  storageKey="mmh_stock_shell_detail_advanced_table_v2"
                  defaultSort={TRANSACTION_TRADE_DATE_DESC_SORT}
                  resetKey={`${accountId}:${selectedPosition.stockCode}`}
                  columns={transactionColumns}
                  rows={transactions}
                  rowKey={(tx) => tx.id}
                  minTableWidth={1120}
                  emptyText={t("stockPanel.noTransactions")}
                  selectable
                  selectOnRowClick
                  selectAllScope="renderedRows"
                  selectedKeys={selectedIds}
                  onSelectionChange={setSelectedIds}
                  onRowDoubleClick={(tx) => openEditTransaction(tx)}
                  rowActions={transactionRowActions}
                  rowActionsWidth={116}
                  rowActionsMinWidth={100}
                  rowClassName={(tx) => (selectedIds.has(tx.id) ? "bg-blue-50/70 hover:bg-blue-50/70" : "hover:bg-blue-50/40")}
                  fillHeight
                  toolbarMode="none"
                  showFilters
                  showColumnVisibilityButton={false}
                  columnVisibilityTriggerId={STOCK_DETAIL_COLUMN_SETTINGS_EVENT}
                  sortable
                  pagination={{
                    page: detailPager.safePage,
                    pageSize: detailPager.rows,
                    all: detailPager.all,
                    onPageChange: detailPager.goPage,
                    onRowCountChange: setDetailTableRowCount,
                  }}
                  onRowsFitChange={detailPager.autoFit ? detailPager.fit : undefined}
                />
              )}
            </div>
        </div>
      ) : null}
      </ResizableVerticalSplit>
      )}
    </div>
  );
}
