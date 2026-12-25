"use client";

import { useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import dynamic from "next/dynamic";
import { ChevronRight, LineChart, PieChart, TrendingUp } from "lucide-react";

import { pnlClassFromRedUp } from "@/lib/client/colors";
import { formatMoneyYuan } from "@/lib/format";
import { useI18n } from "@/lib/i18n";

// 与 OverviewDashboard 同款按需加载：手机/桌面首屏都不背 recharts。
const MonthlyCashFlowChart = dynamic(
  () => import("@/components/MonthlyCashFlowChart").then((m) => m.MonthlyCashFlowChart),
  { ssr: false, loading: () => <div style={{ height: 220 }} aria-hidden /> },
);
const AssetFlowStatisticsTable = dynamic(
  () => import("@/components/AssetFlowStatisticsTable").then((m) => m.default),
  { ssr: false, loading: () => <div style={{ height: 320 }} aria-hidden /> },
);

export type OverviewAssetLevelRow = {
  month: string;
  netAssetCost: number;
  netAssetMarketValue: number;
  insurance: number;
  propertyCost: number;
  propertyMarket: number;
  settlement: number;
};

export type OverviewInvestPnLRow = {
  month: string;
  totalProfit: number;
};

/** 收支 + 资产快照合并成 AssetFlowStatisticsTable 的 points。 */
function buildAssetFlowPoints(
  monthlyCashFlow: Array<{ month: string; income: number; expense: number }>,
  assetLevels: OverviewAssetLevelRow[],
) {
  const flowByMonth = new Map(monthlyCashFlow.map((row) => [row.month, row]));
  return assetLevels.map((level) => ({
    month: level.month,
    netAssetCost: level.netAssetCost,
    netAssetMarketValue: level.netAssetMarketValue,
    insurance: level.insurance,
    propertyCost: level.propertyCost,
    propertyMarket: level.propertyMarket,
    settlement: level.settlement,
    income: flowByMonth.get(level.month)?.income ?? 0,
    expense: flowByMonth.get(level.month)?.expense ?? 0,
    netTotal: 0,
  }));
}

type PanelFace = "investPnL" | "cashFlow" | "assets";

/**
 * 概览三面统计卡（共用同一套默认日期范围：滚动 12 个月）：
 * - 左：投资盈亏表（逐月投资盈亏）
 * - 中：收支统计表（近 12 个月收支柱形图，默认面）
 * - 右：资产统计表（月末净资产快照）
 * 点击左/右箭头或水平滑动即可切换。
 */
export function OverviewCashFlowAssetPanel({
  monthlyCashFlow,
  assetLevels,
  investPnLRows = [],
  isRedUp,
  className,
}: {
  monthlyCashFlow: Array<{ month: string; income: number; expense: number }>;
  assetLevels: OverviewAssetLevelRow[];
  investPnLRows?: OverviewInvestPnLRow[];
  isRedUp: boolean;
  className?: string;
}) {
  const { t } = useI18n();
  const [face, setFace] = useState<PanelFace>("cashFlow");
  const touchStartX = useRef<number | null>(null);
  const assetFlowPoints = useMemo(
    () => buildAssetFlowPoints(monthlyCashFlow, assetLevels),
    [monthlyCashFlow, assetLevels],
  );

  const hasFlow = monthlyCashFlow.length > 0;
  const hasAssets = assetLevels.length > 0;
  const hasInvestPnL = investPnLRows.length > 0;

  // 空数据跟原行为一致：整块不画（调用方已兜底，这里再防一次）。
  if (!hasFlow && !hasAssets && !hasInvestPnL) return null;

  const faces: PanelFace[] = [
    ...(hasInvestPnL ? ["investPnL" as const] : []),
    ...(hasFlow ? ["cashFlow" as const] : []),
    ...(hasAssets ? ["assets" as const] : []),
  ];
  const faceIndex = faces.indexOf(face);
  const nextFace = faceIndex >= 0 && faceIndex < faces.length - 1 ? faces[faceIndex + 1]! : null;

  const faceMeta: Record<PanelFace, { label: string; icon: ReactNode }> = {
    investPnL: { label: t("overview.investPnlTable"), icon: <PieChart className="h-4 w-4 text-violet-500" /> },
    cashFlow: { label: t("overview.cashFlowTable"), icon: <LineChart className="h-4 w-4 text-sky-500" /> },
    assets: { label: t("overview.assetStatistics"), icon: <TrendingUp className="h-4 w-4 text-blue-500" /> },
  };

  const goto = (target: PanelFace | null) => {
    if (target) setFace(target);
  };

  return (
    <section
      className={className}
      onTouchStart={(event) => {
        touchStartX.current = event.touches[0]?.clientX ?? null;
      }}
      onTouchEnd={(event) => {
        const start = touchStartX.current;
        touchStartX.current = null;
        if (start == null) return;
        const delta = (event.changedTouches[0]?.clientX ?? start) - start;
        if (delta < -48) goto(nextFace);
        else if (delta > 48) goto(faces[Math.max(0, faceIndex - 1)]!);
      }}
    >
      <div className="flex items-center gap-2 pb-1 pt-3 text-sm font-semibold text-slate-800">
        {/* 左侧三个标签页：点击切换（滑动翻面仍然可用）。 */}
        <div className="inline-flex items-center rounded-lg bg-slate-100 p-0.5" role="tablist">
          {faces.map((f) => (
            <button
              key={f}
              type="button"
              role="tab"
              aria-selected={f === face}
              onClick={() => goto(f)}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                f === face
                  ? "bg-white text-slate-800 shadow-sm"
                  : "text-slate-500 hover:text-slate-700"
              }`}
            >
              {faceMeta[f].icon}
              {faceMeta[f].label}
            </button>
          ))}
        </div>
        <span className="ml-auto inline-flex items-center gap-1">
          {/* 完整报表入口：三个面共用，点击直接打开报表页。 */}
          <Link
            href="/reports"
            scroll={false}
            className="inline-flex h-7 items-center gap-0.5 rounded-full px-2 text-xs font-normal text-blue-600 hover:bg-slate-100"
          >
            {t("overview.fullReport")}
            <ChevronRight className="h-3.5 w-3.5" />
          </Link>
        </span>
      </div>

      {face === "cashFlow" && hasFlow ? (
        <MonthlyCashFlowChart rows={monthlyCashFlow} isRedUp={isRedUp} />
      ) : null}

      {face === "assets" && hasAssets ? (
        <AssetFlowStatisticsTable points={assetFlowPoints} isRedUp={isRedUp} showCashFlow={false} />
      ) : null}

      {face === "investPnL" && hasInvestPnL ? <InvestPnLTable rows={investPnLRows} isRedUp={isRedUp} /> : null}
    </section>
  );
}

/** 投资盈亏表：逐月投资总盈亏（与投资收益报表月视图同口径），底部合计。 */
function InvestPnLTable({ rows, isRedUp }: { rows: OverviewInvestPnLRow[]; isRedUp: boolean }) {
  const { t } = useI18n();
  const total = rows.reduce((sum, row) => sum + row.totalProfit, 0);
  return (
    <div className="overflow-hidden rounded-xl border border-slate-200">
      <table className="w-full">
        <thead className="bg-slate-50">
          <tr>
            <th className="px-4 py-2 text-left text-xs font-semibold text-slate-600">{t("overview.monthColumn")}</th>
            <th className="px-4 py-2 text-right text-xs font-semibold text-slate-600">{t("stats.investPnL")}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.month} className="border-t border-slate-100 hover:bg-slate-50">
              <td className="px-4 py-2 text-xs tabular-nums text-slate-600">{row.month}</td>
              <td className={`px-4 py-2 text-right text-xs font-medium tabular-nums ${pnlClassFromRedUp(row.totalProfit, isRedUp)}`}>
                {row.totalProfit >= 0 ? "+" : ""}{formatMoneyYuan(row.totalProfit)}
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="border-t border-slate-200 bg-slate-50">
            <td className="px-4 py-2 text-xs font-semibold text-slate-700">{t("common.total")}</td>
            <td className={`px-4 py-2 text-right text-xs font-semibold tabular-nums ${pnlClassFromRedUp(total, isRedUp)}`}>
              {total >= 0 ? "+" : ""}{formatMoneyYuan(total)}
            </td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}
