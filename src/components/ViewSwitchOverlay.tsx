"use client";

import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { Loader2 } from "lucide-react";
import { useI18n } from "@/lib/i18n";

/**
 * 同路径、只换 query 的软导航（切账户 / 切明细视图）没有 `loading.tsx` 兜底：
 * Next 会一直把旧页面留在屏幕上，直到新页面的 RSC 数据回来。这段时间里旧视图的
 * 表头还在跑「正在加载全部 35804 条记录（已加载 500 条）」，用户会把它当成新视图
 * 的数字（随后又看到新视图自己的 6931）。
 *
 * 这里在内容区盖一层「正在切换视图」：点击起 150ms 后仍没提交才显示（预取命中的
 * 秒开导航不闪），URL 一旦变成新的就收起；导航被取消 / 失败由 30s 兜底（全账簿
 * 「全部」那种新页面光渲染就要十几秒，兜底必须比它长，否则遮罩先没了、旧文案又露出来）。
 */
const SHOW_DELAY_MS = 150;
const SAFETY_TIMEOUT_MS = 30_000;

function ViewSwitchOverlayInner() {
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const { t } = useI18n();
  const [visible, setVisible] = useState(false);
  const [allCash, setAllCash] = useState(false);
  // 当前（已提交）的 pathname + search：点击时记下来，变了就说明新视图已经到货。
  const currentKey = `${pathname}?${search}`;
  const currentKeyRef = useRef(currentKey);
  currentKeyRef.current = currentKey;
  const startKeyRef = useRef<string | null>(null);
  const showTimerRef = useRef<number | null>(null);
  const safetyTimerRef = useRef<number | null>(null);

  const stop = useCallback(() => {
    startKeyRef.current = null;
    if (showTimerRef.current !== null) window.clearTimeout(showTimerRef.current);
    if (safetyTimerRef.current !== null) window.clearTimeout(safetyTimerRef.current);
    showTimerRef.current = null;
    safetyTimerRef.current = null;
    setVisible(false);
  }, []);

  useEffect(() => {
    if (startKeyRef.current !== null && currentKey !== startKeyRef.current) stop();
  }, [currentKey, stop]);

  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      // 只认左键纯点击：新窗口 / 新标签 / 下载都不该盖遮罩。
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target as Element | null;
      const anchor = target?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!anchor) return;
      if (anchor.target && anchor.target !== "_self") return;
      if (anchor.hasAttribute("download")) return;
      const url = new URL(anchor.href, window.location.href);
      if (url.origin !== window.location.origin) return;
      const toAllCash = url.searchParams.get("view") === "allcash" && !url.searchParams.has("accountId")
        && new URL(window.location.href).searchParams.get("view") !== "allcash";
      if (!toAllCash && url.pathname !== window.location.pathname) return;
      if (`${url.pathname}${url.search}` === `${window.location.pathname}${window.location.search}`) return;
      startKeyRef.current = currentKeyRef.current;
      if (showTimerRef.current !== null) window.clearTimeout(showTimerRef.current);
      setAllCash(toAllCash);
      if (toAllCash) setVisible(true);
      else showTimerRef.current = window.setTimeout(() => {
        showTimerRef.current = null;
        setVisible(true);
      }, SHOW_DELAY_MS);
      if (safetyTimerRef.current !== null) window.clearTimeout(safetyTimerRef.current);
      safetyTimerRef.current = window.setTimeout(stop, SAFETY_TIMEOUT_MS);
    };
    const onPopState = () => stop();
    document.addEventListener("click", onClick, true);
    window.addEventListener("popstate", onPopState);
    return () => {
      document.removeEventListener("click", onClick, true);
      window.removeEventListener("popstate", onPopState);
      if (showTimerRef.current !== null) window.clearTimeout(showTimerRef.current);
      if (safetyTimerRef.current !== null) window.clearTimeout(safetyTimerRef.current);
    };
  }, [stop]);

  if (!visible || currentKey !== startKeyRef.current) return null;
  if (allCash) return (
    <div role="status" aria-live="polite" data-all-cash-pending="" className="absolute inset-0 z-50 flex flex-col gap-4 bg-background p-5">
      <div className="flex h-12 items-center gap-3">
        <span className="font-semibold">{t("nav.allCashEntries")}</span>
        <Loader2 className="size-4 animate-spin text-amber-500" />
        <span className="text-sm text-foreground/60">{t("common.loading")}</span>
      </div>
      <div aria-hidden="true" className="min-h-0 flex-1 overflow-hidden rounded-xl border border-foreground/10">
        <div className="h-10 bg-foreground/5" />
        {Array.from({ length: 24 }, (_, i) => (
          <div key={i} className="flex h-10 items-center gap-6 border-b border-foreground/5 px-4 motion-safe:animate-pulse">
            <span className="h-3 w-20 rounded bg-foreground/10" />
            <span className="h-3 w-1/4 rounded bg-foreground/5" />
            <span className="ml-auto h-3 w-24 rounded bg-foreground/10" />
          </div>
        ))}
      </div>
    </div>
  );
  return (
    <div
      role="status"
      aria-live="polite"
      className="absolute inset-0 z-50 flex items-center justify-center bg-background/90 backdrop-blur-sm"
    >
      <span className="inline-flex items-center gap-2 rounded-full border border-foreground/10 bg-background px-4 py-2 text-sm font-medium text-foreground/70 shadow-sm">
        <Loader2 className="h-4 w-4 animate-spin text-amber-500" />
        {t("common.switchingView")}
      </span>
    </div>
  );
}

/** 挂在 `(sidebar)` 的内容区（`<main>` 内）使用：遮罩只盖内容，不挡侧边栏。 */
export function ViewSwitchOverlay() {
  return (
    <Suspense fallback={null}>
      <ViewSwitchOverlayInner />
    </Suspense>
  );
}
