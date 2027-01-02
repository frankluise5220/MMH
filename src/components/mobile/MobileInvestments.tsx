"use client";

import { toggleSelection } from "@/lib/filter-selection";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ChevronDown, ChevronRight, ChevronUp, Loader2 } from "lucide-react";

import { formatMoneyYuan, formatPercent } from "@/lib/format";
import { formatStockQuantity } from "@/lib/stock/market";
import { pnlClassFromRedUp } from "@/lib/client/colors";
import { useI18n } from "@/lib/i18n";
import { InvestmentsHideZeroToggle } from "@/components/InvestmentsHideZeroToggle";
import { MobileInvestmentsTabs, type MobileInvestmentsTabKey } from "@/components/mobile/MobileInvestmentsTabs";
import { mobileCardClass } from "@/components/mobile/MobileCard";

type MobileInvestmentFundEntry = {
  id: string;
  date: string;
  subtype: string;
  source: string;
  market?: string | null;
  amount: number;
  nav: number | null;
  units: number | null;
  fee: number;
  realizedProfit: number | null;
};

type MobileInvestmentFundChartPoint = {
  date: string;
  nav: number;
  cumNav: number | null;
};

type MobileInvestmentFundPosition = {
  fundCode: string;
  fundName: string;
  units: number;
  hasUnits?: boolean;
  avgCost: number;
  cost: number;
  pendingCost: number;
  nav: number | null;
  marketValue: number;
  floatingPnL: number;
  floatingRate: number;
  historicalProfit: number;
  annualRate?: number | null;
  /** 非基金账户用来把交易流水归到具体产品上的标识。 */
  wealthProductId?: string | null;
  propertyAssetId?: string | null;
  metalUnitId?: string | null;
  securityId?: string | null;
  stockCode?: string | null;
  market?: string | null;
  productKey?: string;
  entries: MobileInvestmentFundEntry[];
  chart: MobileInvestmentFundChartPoint[];
};

type MobileInvestmentClearedPosition = {
  fundCode: string;
  fundName: string;
  buyAmount: number;
  redeemAmount: number;
  historicalProfit: number;
  returnRate: number;
  firstDate: string;
  clearedDate: string;
  securityId?: string | null;
  entries: MobileInvestmentFundEntry[];
  chart: MobileInvestmentFundChartPoint[];
};

export type MobileInvestmentAccountDetail = {
  accountId: string;
  holdings: MobileInvestmentFundPosition[];
  cleared: MobileInvestmentClearedPosition[];
};

function payloadNumber(value: unknown) {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/**
 * 非基金账户点卡时用 `/api/v1/fund/shell-data?entryScope=account` 取数据：
 * 持仓来自 `computePositionDisplay`，交易来自与桌面明细同一套 loader。
 * 这里按产品把交易归堆，供卡片下方展开查看「份额 / 成本 / 交易明细」。
 */
function mapAccountDetailPayload(accountId: string, payload: any): MobileInvestmentAccountDetail {
  const positions: any[] = Array.isArray(payload?.positions) ? payload.positions : [];
  const cleared: any[] = Array.isArray(payload?.clearedPositions) ? payload.clearedPositions : [];
  const rawEntries: any[] = Array.isArray(payload?.allEntries) ? payload.allEntries : [];

  /**
   * 每种产品的「同一件东西」在持仓行与交易行里字段名不同（理财用 wealthProductId、
   * 债券用 bondProductId、房产用 propertyAssetId、贵金属要连单位一起），归堆前先
   * 统一成同一个键；缺 id 的老数据退回名称，至少不会把交易全丢掉。
   */
  const metalKey = (type: unknown, unit: unknown) =>
    type && unit ? `${String(type)}::${String(unit)}` : null;
  const positionKey = (position: any) =>
    metalKey(position?.metalTypeId ?? position?.fundCode, position?.metalUnitId)
      ?? position?.wealthProductId
      ?? position?.bondProductId
      ?? position?.propertyAssetId
      ?? position?.securityId
      ?? position?.name
      ?? "";
  const entryKey = (entry: any) =>
    metalKey(entry?.metalTypeId ?? entry?.fundCode, entry?.metalUnitId)
      ?? entry?.wealthProductId
      ?? entry?.bondProductId
      ?? entry?.propertyAssetId
      ?? entry?.securityId
      ?? entry?.fundName
      ?? "";

  const entriesByKey = new Map<string, MobileInvestmentFundEntry[]>();
  for (const entry of rawEntries) {
    const key = String(entryKey(entry));
    if (!key) continue;
    const list = entriesByKey.get(key) ?? [];
    list.push({
      id: String(entry.id ?? ""),
      // 各 loader 的 date 有的已是 YYYY-MM-DD，有的还是 Date 序列化后的 ISO 串。
      date: String(entry.date ?? "").slice(0, 10),
      subtype: String(entry.fundSubtype ?? entry.action ?? ""),
      source: String(entry.source ?? ""),
      amount: payloadNumber(entry.amount),
      nav: entry.fundNav == null ? null : payloadNumber(entry.fundNav),
      units: entry.fundUnits == null ? null : payloadNumber(entry.fundUnits),
      fee: payloadNumber(entry.fundFee),
      realizedProfit: entry.realizedProfit == null ? null : payloadNumber(entry.realizedProfit),
    });
    entriesByKey.set(key, list);
  }
  const entriesOf = (key: string) =>
    [...(entriesByKey.get(key) ?? [])].sort((a, b) => b.date.localeCompare(a.date));

  return {
    accountId,
    holdings: positions.map((position) => {
      const key = String(positionKey(position));
      return {
        fundCode: String(position?.fundCode ?? ""),
        fundName: String(position?.name ?? ""),
        units: payloadNumber(position?.units),
        hasUnits: position?.hasUnits === true,
        avgCost: payloadNumber(position?.avgCost),
        cost: payloadNumber(position?.cost),
        pendingCost: payloadNumber(position?.pendingCost),
        nav: position?.nav == null ? null : payloadNumber(position.nav),
        marketValue: payloadNumber(position?.marketValue),
        floatingPnL: payloadNumber(position?.floatingPnL),
        floatingRate: payloadNumber(position?.floatingPnLRate),
        historicalProfit: payloadNumber(position?.historicalProfit),
        annualRate: position?.annualRate == null ? null : payloadNumber(position.annualRate),
        wealthProductId: position?.wealthProductId ?? null,
        propertyAssetId: position?.propertyAssetId ?? null,
        metalUnitId: position?.metalUnitId ?? null,
        securityId: position?.securityId ?? null,
        stockCode: position?.stockCode ?? null,
        market: position?.market ?? null,
        productKey: key,
        entries: entriesOf(key),
        chart: [],
      };
    }),
    cleared: cleared.map((position) => {
      const key = String(positionKey(position));
      return {
        fundCode: String(position?.fundCode ?? ""),
        fundName: String(position?.name ?? ""),
        buyAmount: payloadNumber(position?.totalBuyAmount),
        redeemAmount: payloadNumber(position?.totalRedeemAmount),
        historicalProfit: payloadNumber(position?.historicalProfit),
        returnRate: payloadNumber(position?.returnRate),
        firstDate: String(position?.firstBuyDate ?? ""),
        clearedDate: String(position?.clearedDate ?? ""),
        securityId: position?.securityId ?? null,
        entries: entriesOf(key),
        chart: [],
      };
    }),
  };
}

/**
 * 股票账户的流水不在 shell-data 里（那张表是基金/理财/债券/贵金属/房产的），
 * 单独读一次股票交易接口，再按证券归到持仓行上。
 */
async function attachStockEntries(
  accountId: string,
  detail: MobileInvestmentAccountDetail,
): Promise<MobileInvestmentAccountDetail> {
  let rows: any[] = [];
  try {
    const response = await fetch(
      `/api/v1/stocks/transactions?accountId=${encodeURIComponent(accountId)}&limit=500`,
      { cache: "no-store" },
    );
    const payload = await response.json().catch(() => null);
    rows = Array.isArray(payload?.data?.transactions) ? payload.data.transactions : [];
  } catch {
    rows = [];
  }
  if (rows.length === 0) return detail;

  const byKey = new Map<string, MobileInvestmentFundEntry[]>();
  const addEntry = (key: string, entry: MobileInvestmentFundEntry) => {
    const list = byKey.get(key) ?? [];
    list.push(entry);
    byKey.set(key, list);
  };
  for (const row of rows) {
    const cash = Math.abs(payloadNumber(row.netAmount ?? row.grossAmount));
    const inflow = row.action === "sell" || row.action === "dividend" || row.action === "tax_refund";
    const entry: MobileInvestmentFundEntry = {
      id: String(row.id ?? ""),
      date: String(row.tradeDate ?? ""),
      subtype: String(row.action ?? ""),
      source: String(row.source ?? ""),
      market: row.market == null ? null : String(row.market),
      amount: inflow ? cash : -cash,
      nav: row.price == null ? null : payloadNumber(row.price),
      units: row.quantity == null ? null : payloadNumber(row.quantity),
      fee: payloadNumber(row.fee),
      realizedProfit: row.realizedProfit == null ? null : payloadNumber(row.realizedProfit),
    };
    // 同一笔交易同时挂到 securityId 与「市场:代码」两个键上，老数据缺 securityId 也能对上。
    if (row.securityId) addEntry(String(row.securityId), entry);
    if (row.market && row.stockCode) addEntry(`${row.market}:${row.stockCode}`, entry);
  }
  const entriesOf = (position: { securityId?: string | null; fundCode: string }) => {
    const list = (position.securityId ? byKey.get(String(position.securityId)) : undefined)
      ?? byKey.get(position.fundCode)
      ?? [];
    return [...list].sort((a, b) => b.date.localeCompare(a.date));
  };

  return {
    ...detail,
    holdings: detail.holdings.map((position) => ({ ...position, entries: entriesOf(position) })),
    cleared: detail.cleared.map((position) => ({ ...position, entries: entriesOf(position) })),
  };
}

type InvestmentRow = {
  id: string;
  label: string;
  hoverTitle?: string;
  productType: string;
  /** 产品类型（fund / wealth / bond / stock / metal / property…），决定展开后拉哪套流水。 */
  investProductType?: string | null;
  institutionId?: string;
  institutionName: string;
  baseMarketValue: number;
  baseFloatingPnL: number;
  marketValue: number;
  totalCost: number;
  floatingPnL: number;
  floatingRate: number;
  /** 保险这类没有成本/浮盈口径的账户传 false，卡片只显示市值。 */
  showPerformance?: boolean;
  /**
   * 点卡片后在列表里就地展开持仓。基金/货基走首屏带下来的明细，其余投资账户
   * 按需拉一次账户级数据；保险这类没有持仓列表的账户传 false，点卡进各自视图。
   */
  expandable?: boolean;
  href: string;
};

type MobileGroupMode = "type" | "institution";

const GROUP_MODE_STORAGE_KEY = "mmh_investments_group_mode";
const COLLAPSED_STORAGE_KEYS: Record<MobileGroupMode, string> = {
  type: "mmh_investments_collapsed_type_ids",
  institution: "mmh_investments_collapsed_institution_ids",
};

export function MobileInvestments({
  rows,
  details,
  total,
  totalCost,
  totalFloatingPnL,
  hideZero,
  hiddenCount,
  isRedUp,
  activeTab = "overview",
}: {
  rows: InvestmentRow[];
  details: MobileInvestmentAccountDetail[];
  total: number;
  totalCost: number;
  totalFloatingPnL: number;
  hideZero: boolean;
  hiddenCount: number;
  isRedUp: boolean;
  activeTab?: MobileInvestmentsTabKey;
}) {
  const { t } = useI18n();
  const valueClass = (value: number) => pnlClassFromRedUp(value, isRedUp, "softDark");
  const [selectedAccountId, setSelectedAccountId] = useState("");
  // 账户卡片可按产品类型或机构分组；分组方式与各组的收起状态都记在本地。
  // null = 没有本地记录，按「默认全部收起」处理。
  const [groupMode, setGroupMode] = useState<MobileGroupMode>("type");
  const [collapsedGroups, setCollapsedGroups] = useState<Record<MobileGroupMode, string[] | null>>({ type: null, institution: null });
  useEffect(() => {
    try {
      const storedMode = window.localStorage.getItem(GROUP_MODE_STORAGE_KEY);
      if (storedMode === "type" || storedMode === "institution") setGroupMode(storedMode);
      const readList = (key: string) => {
        const parsed = JSON.parse(window.localStorage.getItem(key) ?? "null");
        return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : null;
      };
      setCollapsedGroups({
        type: readList(COLLAPSED_STORAGE_KEYS.type),
        institution: readList(COLLAPSED_STORAGE_KEYS.institution),
      });
    } catch {
      // 读不到就保持默认全部收起，不影响页面。
    }
  }, []);
  function changeGroupMode(mode: MobileGroupMode) {
    setGroupMode(mode);
    try {
      window.localStorage.setItem(GROUP_MODE_STORAGE_KEY, mode);
    } catch {
      // 隐私模式写不进去，忽略。
    }
  }
  function toggleGroup(id: string) {
    setCollapsedGroups((prev) => {
      // 首次操作时先把「默认全部收起」落成显式列表，再翻转这一组。
      const list = prev[groupMode] ?? groups.map((group) => group.id);
      const next = toggleSelection(list, id);
      try {
        window.localStorage.setItem(COLLAPSED_STORAGE_KEYS[groupMode], JSON.stringify(next));
      } catch {
        // 隐私模式写不进去，忽略。
      }
      return { ...prev, [groupMode]: next };
    });
  }

  const detailMap = useMemo(() => new Map(details.map((detail) => [detail.accountId, detail])), [details]);
  const router = useRouter();
  /**
   * 基金 / 货基账户的持仓首屏就带下来了；理财、债券、股票、贵金属、固定资产
   * 这些账户没有 `details`，点卡时按需拉一次账户级持仓 + 流水再就地展开，
   * 不再把人踢到另一个视图。
   */
  const isFundAccount = (accountId: string) => detailMap.has(accountId);
  const [extraDetails, setExtraDetails] = useState<Record<string, MobileInvestmentAccountDetail | "loading">>({});
  const extraRequestsRef = useRef(new Set<string>());
  async function ensurePositions(row: InvestmentRow) {
    const accountId = row.id;
    if (detailMap.has(accountId)) return;
    if (extraRequestsRef.current.has(accountId)) return;
    const cached = extraDetails[accountId];
    if (cached && cached !== "loading") return;
    extraRequestsRef.current.add(accountId);
    setExtraDetails((prev) => ({ ...prev, [accountId]: "loading" }));
    try {
      const response = await fetch(
        `/api/v1/fund/shell-data?accountId=${encodeURIComponent(accountId)}&entryScope=account`,
        { cache: "no-store" },
      );
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload?.ok) throw new Error("POSITIONS_FETCH_FAILED");
      const detail = mapAccountDetailPayload(accountId, payload);
      const withEntries = row.investProductType === "stock"
        ? await attachStockEntries(accountId, detail)
        : detail;
      setExtraDetails((prev) => ({ ...prev, [accountId]: withEntries }));
    } catch {
      // 拉不到持仓就退回原来的跳转，至少让用户看得到数据。
      setExtraDetails((prev) => {
        const next = { ...prev };
        delete next[accountId];
        return next;
      });
      router.push(row.href);
    } finally {
      extraRequestsRef.current.delete(accountId);
    }
  }
  const selectedAccount = rows.find((row) => row.id === selectedAccountId) ?? rows[0] ?? null;
  const selectedDetail = selectedAccount ? detailMap.get(selectedAccount.id) : undefined;
  const selectedExtra = selectedAccount ? extraDetails[selectedAccount.id] : undefined;
  const resolvedDetail = selectedDetail ?? (selectedExtra && selectedExtra !== "loading" ? selectedExtra : undefined);
  /**
   * 非基金账户的持仓行点开后就地展开「份额/成本/净值 + 交易明细」，
   * 展开的是哪一只记在这里；换账户时自动收回去，避免带着上一只的展开态。
   */
  const [expandedPositionKey, setExpandedPositionKey] = useState("");
  useEffect(() => {
    setExpandedPositionKey("");
  }, [selectedAccountId]);
  function togglePosition(key: string) {
    setExpandedPositionKey((prev) => (prev === key ? "" : key));
  }
  /** 基金详情页路由：点基金行整行进新页面，不再在列表下方内联展开。 */
  const fundDetailHref = (accountId: string, fundCode: string) =>
    `/investments/fund/${encodeURIComponent(accountId)}/${encodeURIComponent(fundCode)}`;

  /** 账户卡片按产品类型或机构做第二层分组，并给出每组小计。 */
  const groups = useMemo(() => {
    const labelOf = (row: InvestmentRow) => (groupMode === "type" ? row.productType : row.institutionName);
    const map = new Map<string, InvestmentRow[]>();
    for (const row of rows) {
      const id = groupMode === "type"
        ? (row.showPerformance === false ? "insurance" : row.investProductType ?? "other")
        : row.institutionId ?? "";
      const list = map.get(id) ?? [];
      list.push(row);
      map.set(id, list);
    }
    return [...map.entries()]
      .map(([id, groupRows]) => ({
        id,
        label: labelOf(groupRows[0]),
        rows: groupRows
          .slice()
          .sort((a, b) => Math.abs(b.marketValue) - Math.abs(a.marketValue) || a.label.localeCompare(b.label, "zh-Hans-CN")),
        marketValue: groupRows.reduce((sum, row) => sum + row.baseMarketValue, 0),
        floatingPnL: groupRows.reduce((sum, row) => sum + row.baseFloatingPnL, 0),
      }))
      .sort((a, b) => Math.abs(b.marketValue) - Math.abs(a.marketValue) || a.label.localeCompare(b.label, "zh-Hans-CN"));
  }, [rows, groupMode]);

  // 没有本地记录时默认全部收起，只先露出各组的汇总行。
  const collapsedList = collapsedGroups[groupMode] ?? groups.map((group) => group.id);

  function selectAccount(row: InvestmentRow) {
    // 保险这类没有持仓列表的账户仍进各自视图。
    if (row.expandable === false) {
      router.push(row.href);
      return;
    }
    // 再点一次同一张卡收起详情，保证每次点击都有可见反馈（与分组头的手风琴一致）。
    const expanding = selectedAccountId !== row.id;
    setSelectedAccountId(expanding ? row.id : "");
    if (expanding) void ensurePositions(row);
  }

  // 选中账户后把详情滚到吸顶头部下方，避免详情落在折叠线以下看起来「没反应」。
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const stickyHeaderRef = useRef<HTMLDivElement | null>(null);
  const accountDetailRef = useRef<HTMLElement | null>(null);
  // 吸顶头部（页签 + 汇总卡）的高度，持仓列表里的「收起」条据此吸附在它下面。
  const [stickyOffset, setStickyOffset] = useState(0);
  useEffect(() => {
    const header = stickyHeaderRef.current;
    if (!header) return;
    const update = () => setStickyOffset(Math.ceil(header.getBoundingClientRect().height));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(header);
    return () => observer.disconnect();
  }, []);
  /** 收起详情并把卡片滚回吸顶头部下方 —— 手指不用一路往回滑。 */
  function collapseDetail() {
    const container = scrollContainerRef.current;
    const card = selectedAccountId
      ? document.querySelector<HTMLElement>(`[data-account-card="${selectedAccountId}"]`)
      : null;
    const headerHeight = stickyHeaderRef.current?.getBoundingClientRect().height ?? 0;
    const cardTop = card && container
      ? card.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop - headerHeight - 8
      : null;
    setSelectedAccountId("");
    if (container && cardTop !== null) {
      container.scrollTo({ top: Math.max(0, cardTop), behavior: "smooth" });
    }
  }
  useEffect(() => {
    if (!selectedAccountId) return;
    const container = scrollContainerRef.current;
    const panel = accountDetailRef.current;
    if (!container || !panel) return;
    const headerHeight = stickyHeaderRef.current?.getBoundingClientRect().height ?? 0;
    const top = panel.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop - headerHeight - 8;
    container.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
  }, [selectedAccountId]);

  /** 账户详情紧贴所选卡片展开：点哪张卡，持仓/清仓列表就出现在它下面。 */
  function renderAccountDetail() {
    if (!selectedAccount) return null;
    const loading = selectedExtra === "loading" && !selectedDetail;
    // 基金/货基的持仓行点进基金详情页；其余账户没有详情页，就地展开交易与份额。
    const isFundRow = isFundAccount(selectedAccount.id);
    const detailHrefOf = (fundCode: string) =>
      isFundRow ? fundDetailHref(selectedAccount.id, fundCode) : null;
    const listProps = {
      valueClass,
      hrefOf: (fund: MobileInvestmentFundPosition | MobileInvestmentClearedPosition) => detailHrefOf(fund.fundCode),
      expandable: !isFundRow,
      investProductType: selectedAccount.investProductType,
      expandedKey: expandedPositionKey,
      onToggle: togglePosition,
    };
    return (
      <section ref={accountDetailRef} className="rounded-lg border border-indigo-200 bg-white p-3 shadow-sm">
        {/*
         * 列表多长都要能看到、点到「收起」：这条吸顶在账户汇总卡下方，
         * 滚动持仓时不会跑出屏幕，也不必滑回顶部再点一次账户卡。
         */}
        <button
          type="button"
          onClick={collapseDetail}
          aria-label={t("mobileInvestments.collapse")}
          className="sticky z-10 -mx-3 mb-2 flex min-h-11 w-[calc(100%+1.5rem)] items-center justify-between gap-2 rounded-lg border-b border-slate-100 bg-white px-3 text-left shadow-sm active:bg-slate-50"
          style={{ top: stickyOffset }}
        >
          <span className="truncate text-xs font-semibold text-slate-600">{selectedAccount.label}</span>
          <span className="flex shrink-0 items-center gap-0.5 text-[11px] font-semibold text-indigo-600">
            {t("mobileInvestments.collapse")}
            <ChevronUp size={14} />
          </span>
        </button>
        {loading ? (
          <div className="flex items-center justify-center gap-2 rounded-lg border border-dashed border-slate-200 px-3 py-6 text-xs text-slate-400">
            <Loader2 size={14} className="animate-spin" />
            {t("common.loading")}
          </div>
        ) : !resolvedDetail || (resolvedDetail.holdings.length === 0 && resolvedDetail.cleared.length === 0) ? (
          <div className="rounded-lg border border-dashed border-slate-200 px-3 py-6 text-center text-xs text-slate-400">
            {isFundRow ? t("mobileInvestments.noFundDetail") : t("mobileInvestments.noPositions")}
          </div>
        ) : (
          <div className="space-y-3">
            <FundList title={t("mobileInvestments.holdings")} funds={resolvedDetail.holdings} prefix="holding" {...listProps} />
            <FundList title={t("mobileInvestments.cleared")} funds={resolvedDetail.cleared} prefix="cleared" cleared {...listProps} />
          </div>
        )}
      </section>
    );
  }

  return (
    <div ref={scrollContainerRef} className="h-full overflow-y-auto bg-slate-100">
      <div ref={stickyHeaderRef} className="sticky top-0 z-20 bg-slate-100 shadow-sm">
        <MobileInvestmentsTabs active={activeTab} />
        <div className="px-3 pb-2 pt-2">
          <section className="rounded-lg bg-indigo-600 px-4 py-4 text-white shadow-sm">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="text-sm font-medium text-indigo-100">{t("mobileInvestments.totalMarketValue")}</div>
                <div className="mt-1 break-all text-[26px] font-bold text-white tabular-nums">{formatMoneyYuan(total)}</div>
              </div>
              <InvestmentsHideZeroToggle initialChecked={hideZero} tone="onColor" />
            </div>
            <div className="mt-4 grid grid-cols-2 gap-3 border-t border-white/15 pt-3">
              <div>
                <div className="text-[11px] text-indigo-200">{t("overview.holdingCost")}</div>
                <div className="mt-0.5 truncate text-sm font-semibold text-white tabular-nums">{formatMoneyYuan(totalCost)}</div>
              </div>
              <div className="text-right">
                <div className="text-[11px] text-indigo-200">{t("overview.floatingPnL")}</div>
                <div className="mt-0.5 truncate text-sm font-semibold text-white tabular-nums">{formatMoneyYuan(totalFloatingPnL)}</div>
              </div>
            </div>
          </section>
        </div>
      </div>

      <div className="space-y-2.5 px-3 pb-4 pt-2">
        {rows.length === 0 ? (
          <div className="rounded-lg border border-dashed border-slate-300 bg-white px-4 py-10 text-center text-sm text-slate-500">
            {hideZero && hiddenCount > 0
              ? t("investments.allHidden", { count: hiddenCount })
              : t("invest.noAccounts")}
          </div>
        ) : (
          <>
            <section className="space-y-2">
              <div className="flex items-center justify-between gap-2 px-1">
                <span className="text-xs font-semibold text-slate-500">{t("mobileInvestments.accountCards")}</span>
                <div className="flex shrink-0 rounded-md bg-slate-200/80 p-0.5 text-[11px]">
                  {(["type", "institution"] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      aria-pressed={groupMode === mode}
                      onClick={() => changeGroupMode(mode)}
                      className={`rounded px-2.5 py-1 font-medium transition-colors ${groupMode === mode ? "bg-white text-indigo-700 shadow-sm" : "text-slate-500"}`}
                    >
                      {t(mode === "type" ? "mobileInvestments.groupByType" : "mobileInvestments.groupByInstitution")}
                    </button>
                  ))}
                </div>
              </div>
              {groups.map((group) => {
                const collapsed = collapsedList.includes(group.id);
                return (
                <div key={group.id} className="space-y-2">
                  <button
                    type="button"
                    data-group={group.id}
                    onClick={() => toggleGroup(group.id)}
                    aria-expanded={!collapsed}
                    className="flex min-h-11 w-full items-end justify-between gap-2 px-1 pt-1 text-left"
                  >
                    <div className="flex min-w-0 items-baseline gap-1.5">
                      <ChevronDown
                        size={14}
                        className={`shrink-0 self-center text-slate-400 transition-transform ${collapsed ? "-rotate-90" : ""}`}
                      />
                      <span className="truncate text-xs font-semibold text-slate-600">{group.label}</span>
                      <span className="shrink-0 text-[11px] text-slate-400">{t("mobileAccounts.accountCount", { count: group.rows.length })}</span>
                    </div>
                    <div className="shrink-0 text-right leading-tight">
                      <div className="text-xs font-semibold tabular-nums text-slate-700">{formatMoneyYuan(group.marketValue)}</div>
                      <div className="text-[10px] text-slate-400">
                        {t("overview.floatingPnL")}{" "}
                        <span className={`font-semibold tabular-nums ${valueClass(group.floatingPnL)}`}>{formatMoneyYuan(group.floatingPnL)}</span>
                      </div>
                    </div>
                  </button>
                  {collapsed ? null : group.rows.map((row) => {
                    const active = row.id === selectedAccountId;
                    return (
                      <Fragment key={row.id}>
                      <button
                        type="button"
                        data-account-card={row.id}
                        title={row.hoverTitle}
                        onClick={() => selectAccount(row)}
                        className={mobileCardClass(active ? "indigo" : "default")}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <div className="truncate text-sm font-semibold text-slate-800">{row.label}</div>
                            <div className="mt-1 text-[11px] text-slate-400">{row.productType}</div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            <div className="text-right">
                              <div className="text-[11px] text-slate-400">{t("investments.marketValue")}</div>
                              <div className="text-sm font-semibold tabular-nums text-slate-800">{formatMoneyYuan(row.marketValue)}</div>
                            </div>
                            {/* 没有持仓列表的账户点卡片是跳转，用箭头区分「就地展开」 */}
                            {row.expandable === false ? <ChevronRight size={14} className="shrink-0 text-slate-300" /> : null}
                          </div>
                        </div>
                        {row.showPerformance === false ? (
                          <div className="mt-3 grid grid-cols-3 gap-2 border-t border-slate-100 pt-2 text-xs">
                            <Metric label={t("mobileInvestments.cost")} value="-" valueClassName="text-slate-300" />
                            <Metric label={t("overview.floatingPnL")} value="-" valueClassName="text-slate-300" />
                            <Metric label={t("invest.floatingRate")} value="-" valueClassName="text-slate-300" alignRight />
                          </div>
                        ) : (
                          <div className="mt-3 grid grid-cols-3 gap-2 border-t border-slate-100 pt-2 text-xs">
                            <Metric label={t("mobileInvestments.cost")} value={formatMoneyYuan(row.totalCost)} />
                            <Metric label={t("overview.floatingPnL")} value={formatMoneyYuan(row.floatingPnL)} valueClassName={valueClass(row.floatingPnL)} />
                            <Metric label={t("invest.floatingRate")} value={formatPercent(row.floatingRate)} valueClassName={valueClass(row.floatingRate)} alignRight />
                          </div>
                        )}
                      </button>
                      {active ? renderAccountDetail() : null}
                      </Fragment>
                    );
                  })}
                </div>
                );
              })}
            </section>
          </>
        )}
      </div>
    </div>
  );
}

function Metric({ label, value, valueClassName = "text-slate-700", alignRight = false }: { label: string; value: string; valueClassName?: string; alignRight?: boolean }) {
  return (
    <div className={alignRight ? "text-right" : ""}>
      <div className="text-[11px] text-slate-400">{label}</div>
      <div className={`mt-0.5 truncate font-semibold tabular-nums ${valueClassName}`}>{value}</div>
    </div>
  );
}

function FundList({
  title,
  funds,
  prefix,
  valueClass,
  hrefOf,
  cleared = false,
  expandable = false,
  investProductType,
  expandedKey,
  onToggle,
}: {
  title: string;
  funds: Array<MobileInvestmentFundPosition | MobileInvestmentClearedPosition>;
  prefix: "holding" | "cleared";
  valueClass: (value: number) => string;
  hrefOf: (fund: MobileInvestmentFundPosition | MobileInvestmentClearedPosition) => string | null;
  cleared?: boolean;
  /** 没有独立详情页的账户：点行就地展开份额/成本与交易明细。 */
  expandable?: boolean;
  investProductType?: string | null;
  expandedKey?: string;
  onToggle?: (key: string) => void;
}) {
  const { t } = useI18n();
  if (funds.length === 0) return null;
  return (
    <div className="space-y-1.5">
      <div className="text-xs font-semibold text-slate-500">{title}</div>
      <div className="space-y-1.5">
        {funds.map((fund, index) => {
          // 清仓行同一只产品可能有多轮，key 必须带下标，否则展开态会串行。
          const key = `${prefix}:${index}:${fund.fundCode}`;
          const href = hrefOf(fund);
          const expanded = expandable && expandedKey === key;
          const profit = cleared ? (fund as MobileInvestmentClearedPosition).historicalProfit : (fund as MobileInvestmentFundPosition).floatingPnL;
          const value = cleared ? (fund as MobileInvestmentClearedPosition).redeemAmount : (fund as MobileInvestmentFundPosition).marketValue;
          const subtitle = rowSubtitle(t, fund, cleared, !expandable);
          const rowClass = "block w-full rounded-lg border border-slate-100 bg-slate-50 px-3 py-2 text-left transition active:bg-slate-100";
          const body = (
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="truncate text-xs font-semibold text-slate-700">{fund.fundName || fund.fundCode}</div>
                {subtitle ? (
                  <div className="mt-0.5 truncate text-[11px] tabular-nums text-slate-400">{subtitle}</div>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <div className="text-right">
                  <div className="text-xs font-semibold tabular-nums text-slate-700">{formatMoneyYuan(value)}</div>
                  <div className={`mt-0.5 text-[11px] font-semibold tabular-nums ${valueClass(profit)}`}>
                    {cleared ? t("mobileInvestments.historicalProfitShort") : t("overview.floatingPnL")} {formatMoneyYuan(profit)}
                  </div>
                </div>
                {href ? (
                  <ChevronRight size={16} className="shrink-0 text-slate-400" />
                ) : expandable ? (
                  <ChevronDown size={16} className={`shrink-0 text-slate-400 transition-transform ${expanded ? "rotate-180" : ""}`} />
                ) : null}
              </div>
            </div>
          );
          // 基金/货基行整行进详情页（净值曲线 + 交易明细）；其余账户就地展开。
          if (href) {
            return (
              <Link key={key} href={href} className={rowClass}>
                {body}
              </Link>
            );
          }
          if (expandable) {
            return (
              <div key={key} className="rounded-lg border border-slate-100 bg-slate-50">
                <button
                  type="button"
                  aria-expanded={expanded}
                  data-position-row={key}
                  onClick={() => onToggle?.(key)}
                  className="block w-full rounded-lg px-3 py-2 text-left transition active:bg-slate-100"
                >
                  {body}
                </button>
                {expanded ? (
                  <PositionDetail
                    fund={fund}
                    cleared={cleared}
                    valueClass={valueClass}
                    investProductType={investProductType}
                  />
                ) : null}
              </div>
            );
          }
          return (
            <div key={key} className={rowClass}>
              {body}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * 持仓行第二行只放「看得懂」的东西：基金显示代码，清仓显示清仓日，
 * 其余账户显示年化 —— 不再把内部 id 直接摊在名字下面。
 */
function rowSubtitle(
  t: (key: string, params?: Record<string, string | number>) => string,
  fund: MobileInvestmentFundPosition | MobileInvestmentClearedPosition,
  cleared: boolean,
  isFundRow: boolean,
) {
  if (cleared) return (fund as MobileInvestmentClearedPosition).clearedDate || "";
  if (isFundRow) return fund.fundCode;
  const holding = fund as MobileInvestmentFundPosition;
  if (holding.annualRate != null && Number.isFinite(holding.annualRate)) {
    return t("wealthForm.annualRateShort", { rate: holding.annualRate.toFixed(2) });
  }
  return "";
}

/** 交易类型：基金/理财/债券/贵金属走 fund 子类型，股票与固定资产各有一套动作。 */
function entryLabel(
  t: (key: string, params?: Record<string, string | number>) => string,
  subtype: string,
  source: string,
  investProductType?: string | null,
) {
  if (investProductType === "stock") {
    switch (subtype) {
      case "buy": return t("stockPanel.action.buy");
      case "sell": return t("stockPanel.action.sell");
      case "dividend": return t("stockPanel.action.dividend");
      case "bonus_share": return t("stockPanel.action.bonus_share");
      case "split_share": return t("stockPanel.action.split_share");
      case "merge_share": return t("stockPanel.action.merge_share");
      case "fee_adjustment": return t("stockPanel.action.fee_adjustment");
      case "tax_adjustment": return t("stockPanel.action.tax_adjustment");
      case "tax_refund": return t("stockPanel.action.tax_refund");
      default: return t("fundShell.subtype.unknown");
    }
  }
  if (investProductType === "property") {
    switch (subtype) {
      case "purchase": return t("propertyForm.action.purchase");
      case "improvement": return t("propertyForm.action.improvement");
      case "sale": return t("propertyForm.action.sale");
      case "disposal": return t("propertyForm.action.disposal");
      case "expense": return t("propertyForm.action.expense");
      default: return t("fundShell.subtype.unknown");
    }
  }
  if (subtype === "buy_failed" && source === "regular_invest_refund") return t("fundShell.subtype.buyRefund");
  if (subtype === "buy_failed") return t("fundShell.subtype.buyFailed");
  if (source === "money_fund_income") return t("fund.subtype.moneyIncome");
  if (subtype === "buy" && source === "regular_invest") return t("fund.subtype.regular_invest");
  if (subtype === "buy" && source === "dividend") return t("fund.subtype.dividend_reinvest");
  if (subtype === "buy") return t("fund.subtype.buy");
  if (subtype === "redeem") return t("fund.subtype.redeem");
  if (subtype === "dividend_cash") return t("fundShell.subtype.dividendCash");
  if (subtype === "dividend_reinvest") return t("fundShell.subtype.dividendReinvest");
  if (subtype === "switch_in") return t("fund.subtype.switch");
  if (subtype === "switch_out") return t("fund.subtype.switch_out");
  if (subtype === "write_off") return t("fund.subtype.write_off");
  return t("fundShell.subtype.unknown");
}

/**
 * 就地展开的持仓明细：上半是这只产品的份额/成本/净值等口径，下半是它的交易流水。
 * 数据在账户展开时一次性取回，这里只做展示，不再发请求。
 */
function PositionDetail({
  fund,
  cleared,
  valueClass,
  investProductType,
}: {
  fund: MobileInvestmentFundPosition | MobileInvestmentClearedPosition;
  cleared: boolean;
  valueClass: (value: number) => string;
  investProductType?: string | null;
}) {
  const { t } = useI18n();
  const isStock = investProductType === "stock";
  const holding = cleared ? null : (fund as MobileInvestmentFundPosition);
  const closed = cleared ? (fund as MobileInvestmentClearedPosition) : null;
  const metrics: Array<{ label: string; value: string; className?: string }> = [];
  if (holding) {
    if (holding.units > 0) {
      metrics.push({
        label: isStock ? t("stockTx.quantity") : t("mobileFundDetail.units"),
        value: isStock
          ? formatStockQuantity(holding.units, holding.market, holding.stockCode)
          : holding.units.toFixed(2),
      });
    }
    metrics.push({ label: t("mobileInvestments.cost"), value: formatMoneyYuan(holding.cost) });
    if (holding.units > 0 && holding.avgCost > 0) {
      metrics.push({ label: t("mobileFundDetail.avgCost"), value: holding.avgCost.toFixed(4) });
    }
    if (holding.nav != null) {
      metrics.push({
        label: isStock ? t("stockPanel.colPrice") : t("mobileFundDetail.latestNav"),
        value: holding.nav.toFixed(4),
      });
    }
    if (holding.annualRate != null && Number.isFinite(holding.annualRate)) {
      metrics.push({ label: t("wealthForm.annualRate"), value: `${holding.annualRate.toFixed(2)}%` });
    }
    if (holding.historicalProfit !== 0) {
      metrics.push({
        label: t("mobileInvestments.historicalProfit"),
        value: formatMoneyYuan(holding.historicalProfit),
        className: valueClass(holding.historicalProfit),
      });
    }
  } else if (closed) {
    metrics.push({ label: t("mobileInvestments.buyAmount"), value: formatMoneyYuan(closed.buyAmount) });
    metrics.push({ label: t("mobileInvestments.redeemAmount"), value: formatMoneyYuan(closed.redeemAmount) });
    metrics.push({
      label: t("mobileInvestments.historicalProfit"),
      value: formatMoneyYuan(closed.historicalProfit),
      className: valueClass(closed.historicalProfit),
    });
  }

  return (
    <div data-position-detail className="border-t border-slate-200 bg-white px-3 py-2">
      {metrics.length > 0 ? (
        <div className="grid grid-cols-2 gap-x-3 gap-y-1">
          {metrics.map((metric) => (
            <div key={metric.label} className="flex min-w-0 items-baseline justify-between gap-1">
              <span className="shrink-0 text-[11px] text-slate-400">{metric.label}</span>
              <span className={`truncate text-[11px] font-semibold tabular-nums ${metric.className ?? "text-slate-700"}`}>
                {metric.value}
              </span>
            </div>
          ))}
        </div>
      ) : null}
      <div className={metrics.length > 0 ? "mt-2 border-t border-slate-100 pt-2" : ""}>
        <div className="flex items-center justify-between text-[11px] font-semibold text-slate-500">
          <span>{t("mobileInvestments.transactions")}</span>
          <span className="font-normal text-slate-400">{fund.entries.length}</span>
        </div>
        {fund.entries.length === 0 ? (
          <div className="py-3 text-center text-[11px] text-slate-400">{t("mobileInvestments.noTransactions")}</div>
        ) : (
          <div className="mt-1 divide-y divide-slate-100">
            {fund.entries.map((entry) => {
              const detail: string[] = [];
              if (entry.units != null) {
                detail.push(isStock
                  ? `${t("stockTx.quantity")} ${formatStockQuantity(entry.units, entry.market)}`
                  : t("mobileInvestments.unitsWithValue", { value: entry.units.toFixed(2) }));
              }
              if (entry.nav != null) {
                detail.push(isStock
                  ? `${t("stockPanel.colPrice")} ${entry.nav.toFixed(2)}`
                  : t("mobileInvestments.navWithValue", { value: entry.nav.toFixed(4) }));
              }
              if (entry.fee) detail.push(`${t("stockPanel.colFee")} ${formatMoneyYuan(entry.fee)}`);
              return (
                <div key={entry.id} className="grid grid-cols-[68px_minmax(0,1fr)_auto] items-center gap-2 py-1.5 text-[11px]">
                  <div className="whitespace-nowrap tabular-nums text-slate-400">{entry.date}</div>
                  <div className="min-w-0">
                    <div className="truncate font-medium text-slate-700">
                      {entryLabel(t, entry.subtype, entry.source, investProductType)}
                    </div>
                    {detail.length > 0 ? (
                      <div className="truncate text-[10px] tabular-nums text-slate-400">{detail.join(" · ")}</div>
                    ) : null}
                  </div>
                  <div className={`text-right font-semibold tabular-nums ${entry.source === "money_fund_income" ? "text-slate-300" : valueClass(entry.amount)}`}>
                    {entry.source === "money_fund_income" ? "-" : formatMoneyYuan(entry.amount)}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
