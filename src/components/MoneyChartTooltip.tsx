import { formatMoney } from "@/lib/format";

type MoneyChartTooltipProps = {
  active?: boolean;
  label?: string | number;
  payload?: readonly {
    name?: string | number;
    color?: string;
    value?: number | string | null;
  }[];
};

export function MoneyChartTooltip({ active, payload, label }: MoneyChartTooltipProps) {
  if (!active || !payload?.length) return null;
  return (
    <div className="rounded-lg border border-slate-200 bg-white p-3 text-xs shadow-lg">
      <div className="mb-1 font-medium text-slate-700">{label}</div>
      {payload.map((item, index) => (
        <div key={`${item.name}-${index}`} className="flex items-center gap-2">
          <span className="h-2 w-2 rounded-full" style={{ background: item.color }} />
          <span className="text-slate-500">{item.name}:</span>
          <span className="font-medium tabular-nums">{formatMoney(Number(item.value ?? 0))}</span>
        </div>
      ))}
    </div>
  );
}
