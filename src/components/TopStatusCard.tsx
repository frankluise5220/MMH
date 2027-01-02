"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, CheckCircle2, Loader2 } from "lucide-react";

/**
 * 顶部状态卡片的显隐：加载期间保持显示；加载结束后再停留一小会儿自动消失，
 * 状态内容变化（条数 / 进度）时重新显示并重新计时。与后台任务提示一样是短暂提示。
 */
export function useTopStatusVisibility(loading: boolean, key: string, delayMs = 4000) {
  const [visible, setVisible] = useState(true);
  const timerRef = useRef<number | null>(null);
  useEffect(() => {
    if (timerRef.current != null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setVisible(true);
    if (loading) return;
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setVisible(false);
    }, delayMs);
    return () => {
      if (timerRef.current != null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [loading, key, delayMs]);
  return visible;
}

/**
 * 顶部中央的状态卡片：与后台任务提示（BackgroundTaskStatusBar）同一套外观和位置，
 * 用于常驻状态（例如明细条数与加载进度），放在那个顶部槽位里与任务条上下排布。
 */
export function TopStatusCard({
  title,
  message,
  status,
  percent,
  action,
}: {
  title: ReactNode;
  message: ReactNode;
  status: "running" | "done" | "error";
  percent: number;
  action?: ReactNode;
}) {
  const statusClass = status === "error"
    ? "border-amber-200 bg-amber-50 text-amber-800"
    : status === "done"
      ? "border-emerald-200 bg-emerald-50 text-emerald-800"
      : "border-blue-200 bg-white text-slate-800";
  const barClass = status === "error"
    ? "bg-amber-500"
    : status === "done"
      ? "bg-emerald-500"
      : "bg-blue-600";

  return (
    <div role="status" className={`pointer-events-auto w-fit min-w-[18rem] max-w-full overflow-hidden rounded-xl border shadow-lg shadow-slate-900/10 backdrop-blur ${statusClass}`}>
      <div className="flex items-start gap-3 px-3 py-2.5">
        <div className="mt-0.5 shrink-0">
          {status === "running" ? (
            <Loader2 className="h-4 w-4 animate-spin text-blue-600" />
          ) : status === "done" ? (
            <CheckCircle2 className="h-4 w-4 text-emerald-600" />
          ) : (
            <AlertTriangle className="h-4 w-4 text-amber-600" />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <div className="truncate text-sm font-semibold">{title}</div>
            <span className="ml-auto shrink-0 text-xs tabular-nums opacity-70">{percent}%</span>
          </div>
          <div className="mt-1 flex items-center gap-2 text-xs opacity-80">
            <span className="min-w-0 truncate">{message}</span>
            {action}
          </div>
        </div>
      </div>
      <div className="h-1 bg-slate-100">
        <div className={`h-full transition-all duration-300 ${barClass}`} style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}
