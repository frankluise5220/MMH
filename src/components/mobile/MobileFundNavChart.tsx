"use client";

import {
  Area,
  AreaChart,
  CartesianGrid,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

export type MobileFundNavChartPoint = { date: string; nav: number; cumNav: number | null };

/**
 * 净值曲线本体。单独成文件是为了让 MobileFundDetail 用 next/dynamic 把它（含 recharts
 * ~350 KB / gzip ~105 KB）拆出首屏 chunk —— 与 OverviewDashboard 里 MonthlyCashFlowChart
 * 的既有做法一致。
 *
 * recharts 的 ResponsiveContainer 依赖浏览器测宽，服务端只会渲出空容器，所以调用方
 * 必须用 { ssr: false } 加载；这里不自带 dynamic，避免双重包裹。
 */
export default function MobileFundNavChart({
  points,
  baselineNav,
  navLabel,
}: {
  points: MobileFundNavChartPoint[];
  baselineNav: number;
  navLabel: string;
}) {
  return (
    <ResponsiveContainer width="100%" height="100%">
      <AreaChart data={points} margin={{ top: 6, right: 6, bottom: 0, left: 0 }}>
        <defs>
          <linearGradient id="mobileFundNavFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#4f46e5" stopOpacity={0.22} />
            <stop offset="100%" stopColor="#4f46e5" stopOpacity={0.01} />
          </linearGradient>
        </defs>
        <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" vertical={false} />
        <XAxis
          dataKey="date"
          tickFormatter={(value: string) => value.slice(5)}
          interval="preserveStartEnd"
          minTickGap={24}
          tick={{ fontSize: 10, fill: "#94a3b8" }}
          axisLine={false}
          tickLine={false}
        />
        <YAxis
          domain={["dataMin", "dataMax"]}
          tickFormatter={(value: number) => value.toFixed(4)}
          width={52}
          tick={{ fontSize: 10, fill: "#94a3b8" }}
          axisLine={false}
          tickLine={false}
        />
        <Tooltip
          formatter={(value) => [Number(value).toFixed(4), navLabel]}
          labelFormatter={(label) => String(label)}
          contentStyle={{ fontSize: 12, borderRadius: 8, borderColor: "#e2e8f0" }}
        />
        {/* 区间首日净值作基准线：曲线在它上方就是涨，下方就是跌 */}
        <ReferenceLine y={baselineNav} stroke="#cbd5e1" strokeDasharray="4 4" />
        <Area
          type="monotone"
          dataKey="nav"
          stroke="#4f46e5"
          strokeWidth={2}
          fill="url(#mobileFundNavFill)"
          isAnimationActive={false}
        />
      </AreaChart>
    </ResponsiveContainer>
  );
}
