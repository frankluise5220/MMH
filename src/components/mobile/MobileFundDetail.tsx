"use client";

import Link from "next/link";
import dynamic from "next/dynamic";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ChevronDown } from "lucide-react";

import { formatMoneyYuan, formatPercent } from "@/lib/format";
import { pnlClassFromRedUp } from "@/lib/client/colors";
import { useI18n } from "@/lib/i18n";

// 手机端一屏要同时装下曲线和交易明细（用户要求点进基金即见效果），图表高度
// 从桌面口径的 h-52 收到 h-40；占位块共用同一个类名，避免图表到位时页面跳动。
const CHART_HEIGHT_CLASS = "h-36";

// recharts 一个库 ~350 KB（gzip ~105 KB），手机端放进首屏 chunk 会明显拖慢基金详情页。
// 与 OverviewDashboard 里 MonthlyCashFlowChart 同一做法：按需加载 + 关掉 SSR
// （ResponsiveContainer 依赖浏览器测宽，服务端只能渲出空容器）。
const MobileFundNavChart = dynamic(() => import("@/components/mobile/MobileFundNavChart"), {
  ssr: false,
  loading: () => <div className={CHART_HEIGHT_CLASS} aria-hidden />,
});

type TFunc = (key: string, params?: Record<string, string | number>) => string;

export type MobileFundDetailData = {
  accountId: string;
  accountName: string;
  institutionName: string;
  fundCode: string;
  fundName: string;
  isCleared: boolean;
  nav: number | null;
  units: number;
  avgCost: number;
  cost: number;
  pendingCost: number;
  marketValue: number;
  floatingPnL: number;
  floatingRate: number;
  buyAmount: number;
  redeemAmount: number;
  historicalProfit: number;
  returnRate: number;
  firstDate: string;
  clearedDate: string;
  entries: Array<{
    id: string;
    date: string;
    subtype: string;
    source: string;
    amount: number;
    nav: number | null;
    units: number | null;
    fee: number;
    realizedProfit: number | null;
  }>;
  initialChart: Array<{ date: string; nav: number; cumNav: number | null }>;
  isRedUp: boolean;
};

const RANGES = [
  { key: "1m", labelKey: "mobileFundDetail.range1m", days: 31 },
  { key: "3m", labelKey: "mobileFundDetail.range3m", days: 92 },
  { key: "6m", labelKey: "mobileFundDetail.range6m", days: 183 },
  { key: "1y", labelKey: "mobileFundDetail.range1y", days: 366 },
  { key: "3y", labelKey: "mobileFundDetail.range3y", days: 1096 },
] as const;

type RangeKey = typeof RANGES[number]["key"];

type ChartPoint = { date: string; nav: number; cumNav: number | null };

export function MobileFundDetail({ data }: { data: MobileFundDetailData }) {
  const { t } = useI18n();
  const [range, setRange] = useState<RangeKey>("6m");
  const [chartByRange, setChartByRange] = useState<Partial<Record<RangeKey, ChartPoint[]>>>({
    "6m": data.initialChart,
  });
  const [loadingRange, setLoadingRange] = useState<RangeKey | null>(null);
  const [chartError, setChartError] = useState(false);
  // 交易明细默认展开并紧跟曲线：移动端点进基金就要看到曲线和明细，不沿用桌面「明细沉底」的布局。
  const [showTransactions, setShowTransactions] = useState(true);
  const inFlightRef = useRef<Set<RangeKey>>(new Set());
  // 顶栏高度：交易明细可能有几百条，收起按钮要吸在顶栏下沿，滚到多深都能点。
  const pageHeaderRef = useRef<HTMLElement | null>(null);
  const [headerHeight, setHeaderHeight] = useState(0);
  useEffect(() => {
    const header = pageHeaderRef.current;
    if (!header) return;
    const update = () => setHeaderHeight(Math.ceil(header.getBoundingClientRect().height));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(header);
    return () => observer.disconnect();
  }, []);

  const points = useMemo(() => chartByRange[range] ?? [], [chartByRange, range]);

  // 两拍加载：先只读缓存（cacheOnly）立刻出图，再在后台补齐外部净值。
  // 这样点「3 年」不会卡在 loading 上等东财翻几十页 —— 有多少先画多少。
  const loadRange = useCallback(async (key: RangeKey) => {
    if (inFlightRef.current.has(key)) return;
    inFlightRef.current.add(key);
    setLoadingRange(key);
    setChartError(false);
    try {
      const query = new URLSearchParams({
        accountId: data.accountId,
        fundCode: data.fundCode,
        range: key,
      });
      const readPoints = async (cacheOnly: boolean) => {
        const q = new URLSearchParams(query);
        if (cacheOnly) q.set("cacheOnly", "1");
        const res = await fetch(`/api/v1/fund/nav-series?${q.toString()}`);
        const body = await res.json().catch(() => null) as
          | { ok?: boolean; points?: ChartPoint[]; backfillPending?: boolean }
          | null;
        if (!res.ok || !body?.ok || !Array.isArray(body.points)) return null;
        return body;
      };

      // 第一拍：只读缓存，绝不等外部源。
      const cached = await readPoints(true);
      if (cached) {
        setChartByRange((prev) => ({ ...prev, [key]: cached.points ?? [] }));
        // 故意不清 loadingRange：缓存够画图时渲染条件 `loadingRange === range && !chartStats`
        // 会直接出图；缓存为空时则继续显示「加载中」而不是误报「无数据」，直到第二拍结束。
      }

      // 第二拍：补齐（服务端 8s 预算，超时降级）。失败不覆盖已有的图。
      const full = await readPoints(false);
      if (full) {
        setChartByRange((prev) => ({ ...prev, [key]: full.points ?? [] }));
      } else if (!cached) {
        setChartError(true);
      }
    } catch {
      setChartError(true);
    } finally {
      inFlightRef.current.delete(key);
      setLoadingRange((current) => (current === key ? null : current));
    }
  }, [data.accountId, data.fundCode]);

  // 切区间时按需拉一次；已加载过的区间直接用缓存，切回来不再请求。
  useEffect(() => {
    if (chartByRange[range]) return;
    void loadRange(range);
  }, [chartByRange, loadRange, range]);

  const valueClass = (value: number) => pnlClassFromRedUp(value, data.isRedUp, "softDark");

  const chartStats = useMemo(() => {
    const valid = points.filter((point) => Number.isFinite(point.nav));
    if (valid.length < 2) return null;
    const first = valid[0]!;
    const latest = valid[valid.length - 1]!;
    const min = Math.min(...valid.map((point) => point.nav));
    const max = Math.max(...valid.map((point) => point.nav));
    const change = latest.nav - first.nav;
    return {
      first,
      latest,
      min,
      max,
      change,
      changeRate: first.nav > 0 ? change / first.nav : 0,
    };
  }, [points]);

  const profit = data.isCleared ? data.historicalProfit : data.floatingPnL;
  const profitRate = data.isCleared ? data.returnRate : data.floatingRate;

  return (
    <div className="h-full overflow-y-auto bg-slate-100 pb-6">
      {/* 顶栏：返回 + 基金名/代码，与支付宝基金页一致的信息层级 */}
      <header ref={pageHeaderRef} className="sticky top-0 z-20 flex items-center gap-2 border-b border-slate-200 bg-white/96 px-2 py-2 backdrop-blur">
        <Link
          href="/investments"
          aria-label={t("mobileFundDetail.back")}
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-slate-600 active:bg-slate-100"
        >
          <ArrowLeft size={19} />
        </Link>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-sm font-semibold text-slate-900">{data.fundName || data.fundCode}</h1>
          <p className="mt-0.5 truncate text-[11px] text-slate-400">
            {data.fundCode}
            {data.institutionName ? ` · ${data.institutionName}` : ""}
          </p>
        </div>
      </header>

      <div className="space-y-1.5 px-3 pt-2">
        {/* 持有收益卡：金额是主角，收益率紧随其后；其余字段标签与数值同行，两列铺开 */}
        <section className="rounded-lg bg-white px-3 pb-2.5 pt-2 shadow-sm">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="text-[11px] text-slate-500">
              {data.isCleared ? t("mobileFundDetail.clearedProfit") : t("mobileFundDetail.holdingProfit")}
            </span>
            <span className={`text-xl font-bold tabular-nums ${valueClass(profit)}`}>
              {formatMoneyYuan(profit)}
            </span>
            <span className={`text-xs font-semibold tabular-nums ${valueClass(profitRate)}`}>
              {formatPercent(profitRate)}
            </span>
          </div>
          <div className="mt-1.5 grid grid-cols-2 gap-x-3 gap-y-1 border-t border-slate-100 pt-1.5">
            {data.isCleared ? (
              <>
                <Metric label={t("mobileFundDetail.buyAmount")} value={formatMoneyYuan(data.buyAmount)} />
                <Metric label={t("mobileFundDetail.redeemAmount")} value={formatMoneyYuan(data.redeemAmount)} />
                <Metric label={t("mobileFundDetail.clearedDate")} value={data.clearedDate || "—"} />
                <Metric label={t("mobileFundDetail.firstDate")} value={data.firstDate || "—"} />
              </>
            ) : (
              <>
                <Metric label={t("investments.marketValue")} value={formatMoneyYuan(data.marketValue)} />
                <Metric label={t("mobileInvestments.cost")} value={formatMoneyYuan(data.cost)} />
                <Metric label={t("mobileFundDetail.latestNav")} value={data.nav != null ? data.nav.toFixed(4) : "—"} />
                <Metric label={t("mobileFundDetail.units")} value={data.units.toFixed(2)} />
                <Metric label={t("mobileFundDetail.avgCost")} value={data.avgCost.toFixed(4)} />
                {data.pendingCost > 0 ? (
                  <Metric label={t("mobileFundDetail.pendingCost")} value={formatMoneyYuan(data.pendingCost)} />
                ) : null}
              </>
            )}
          </div>
        </section>

        {/* 净值曲线 + 区间切换 */}
        <section className="rounded-lg bg-white px-3 py-2 shadow-sm">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-900">{t("mobileFundDetail.navTrend")}</h2>
            {chartStats ? (
              <span className={`text-xs font-semibold tabular-nums ${valueClass(chartStats.change)}`}>
                {formatPercent(chartStats.changeRate)}
              </span>
            ) : null}
          </div>

          <div className="mt-1.5 flex gap-1 rounded-lg bg-slate-100 p-0.5">
            {RANGES.map((item) => {
              const active = item.key === range;
              return (
                <button
                  key={item.key}
                  type="button"
                  onClick={() => setRange(item.key)}
                  aria-pressed={active}
                  className={`flex-1 rounded-md py-1 text-xs font-medium transition-colors ${
                    active ? "bg-white text-indigo-700 shadow-sm" : "text-slate-500"
                  }`}
                >
                  {t(item.labelKey)}
                </button>
              );
            })}
          </div>

          <div className="mt-2">
            {loadingRange === range && !chartStats ? (
              <div className={`flex ${CHART_HEIGHT_CLASS} items-center justify-center rounded-lg bg-slate-50 text-xs text-slate-400`}>
                {t("mobileFundDetail.loading")}
              </div>
            ) : chartStats ? (
              <div className={`${CHART_HEIGHT_CLASS} w-full`}>
                <MobileFundNavChart
                  points={points}
                  baselineNav={chartStats.first.nav}
                  navLabel={t("mobileFundDetail.nav")}
                />
              </div>
            ) : (
              <div className={`flex ${CHART_HEIGHT_CLASS} items-center justify-center rounded-lg bg-slate-50 px-4 text-center text-xs text-slate-400`}>
                {chartError ? t("mobileFundDetail.chartError") : t("mobileInvestments.noChartData")}
              </div>
            )}
          </div>
          {chartError && chartStats ? (
            <p className="mt-1 text-[11px] text-amber-600">{t("mobileFundDetail.chartError")}</p>
          ) : null}
        </section>

        {/* 交易明细：紧跟曲线，默认展开。收起条吸在顶栏下沿 —— 几百条明细也不用滑回顶部 */}
        <section className="rounded-lg bg-white shadow-sm">
          <button
            type="button"
            onClick={() => setShowTransactions((value) => !value)}
            aria-expanded={showTransactions}
            className="sticky z-10 flex min-h-11 w-full items-center justify-between gap-2 rounded-t-lg border-b border-slate-100 bg-white px-3 py-2 text-left"
            style={{ top: headerHeight }}
          >
            <span className="text-sm font-semibold text-slate-900">
              {t("mobileInvestments.transactions")}
              <span className="ml-1.5 text-xs font-normal text-slate-400">{data.entries.length}</span>
            </span>
            <span className="flex items-center gap-1 text-xs text-slate-500">
              {showTransactions ? t("mobileInvestments.collapse") : t("mobileInvestments.expand")}
              <ChevronDown size={16} className={`transition-transform ${showTransactions ? "rotate-180" : ""}`} />
            </span>
          </button>
          {showTransactions ? (
            <div className="divide-y divide-slate-100 overflow-hidden rounded-b-lg border-t border-slate-100">
              {data.entries.length === 0 ? (
                <div className="px-3 py-6 text-center text-xs text-slate-400">{t("mobileInvestments.noTransactions")}</div>
              ) : data.entries.map((entry) => (
                <div key={entry.id} className="grid grid-cols-[80px_minmax(0,1fr)_88px] gap-2 px-3 py-2 text-xs">
                  <div className="whitespace-nowrap tabular-nums text-slate-400">{entry.date}</div>
                  <div className="min-w-0">
                    <div className="truncate font-medium text-slate-700">{subtypeText(t, entry.subtype, entry.source)}</div>
                    <div className="mt-0.5 truncate tabular-nums text-[11px] text-slate-400">
                      {entry.nav != null ? t("mobileInvestments.navWithValue", { value: entry.nav.toFixed(4) }) : ""}
                      {entry.units != null ? ` · ${t("mobileInvestments.unitsWithValue", { value: entry.units.toFixed(2) })}` : ""}
                    </div>
                  </div>
                  <div className={`text-right font-semibold tabular-nums ${entry.source === "money_fund_income" ? "text-slate-300" : valueClass(entry.amount)}`}>
                    {entry.source === "money_fund_income" ? "-" : formatMoneyYuan(entry.amount)}
                  </div>
                </div>
              ))}
            </div>
          ) : null}
        </section>

        <div className="px-1 pt-1 text-center text-[11px] text-slate-400">
          {t("mobileFundDetail.accountLine", { account: data.accountName })}
        </div>
      </div>
    </div>
  );
}

function Metric({
  label,
  value,
  valueClassName = "text-slate-700",
}: {
  label: string;
  value: string;
  valueClassName?: string;
}) {
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-1.5">
      <span className="shrink-0 text-[11px] text-slate-400">{label}</span>
      <span className={`truncate text-xs font-semibold tabular-nums ${valueClassName}`}>{value}</span>
    </div>
  );
}

function subtypeText(t: TFunc, subtype: string, source: string) {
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
  return t("fundShell.subtype.unknown");
}
