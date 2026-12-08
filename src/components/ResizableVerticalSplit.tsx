"use client";

import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { useI18n } from "@/lib/i18n";

const DEFAULT_UPPER_HEIGHT = 440;
const DEFAULT_MIN_PANE_HEIGHT = 104;

function heightBounds(availableHeight: number, minPaneHeight: number) {
  const boundedHeight = Math.max(minPaneHeight, availableHeight);
  const minHeight = Math.min(minPaneHeight, boundedHeight);
  const maxHeight = Math.max(minHeight, boundedHeight - minPaneHeight);
  return { minHeight, maxHeight };
}

function clampHeight(value: number, availableHeight: number, minPaneHeight: number) {
  const { minHeight, maxHeight } = heightBounds(availableHeight, minPaneHeight);
  return Math.min(maxHeight, Math.max(minHeight, Math.round(value)));
}

export function ResizableVerticalSplit({
  storageKey,
  hasLowerPane,
  children,
  defaultUpperHeight = DEFAULT_UPPER_HEIGHT,
  minPaneHeight = DEFAULT_MIN_PANE_HEIGHT,
  separatorLabel,
  separatorTitle,
  stackOnMobile = false,
  stackLowerFirstOnMobile = false,
}: {
  storageKey: string;
  hasLowerPane: boolean;
  children: ReactNode;
  defaultUpperHeight?: number;
  minPaneHeight?: number;
  separatorLabel?: string;
  separatorTitle?: string;
  stackOnMobile?: boolean;
  stackLowerFirstOnMobile?: boolean;
}) {
  const { t } = useI18n();
  const effectiveSeparatorLabel = separatorLabel ?? t("resizableSplit.separatorLabel");
  const effectiveSeparatorTitle = separatorTitle ?? t("resizableSplit.separatorTitle");
  const containerRef = useRef<HTMLDivElement | null>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const [upperHeight, setUpperHeight] = useState(defaultUpperHeight);
  const [minimumUpperHeight, setMinimumUpperHeight] = useState(minPaneHeight);
  const [isMobileStacked, setIsMobileStacked] = useState(false);
  // 上下格按「调用方传的第 1 / 最后 1 个子元素」定位，不能用 Children.toArray：
  // 它会把 fragment 摊平，而 next/dynamic 的组件会被 Next 在旁边塞一个渲染为空
  // 的 PreloadChunks 兄弟——2 个子元素摊平成 4 个 section 后位置全部错位
  // （2026-12-07：信用卡账单视图上格空白、账单表掉到分栏外、明细高度 0 即此因）。
  // 只剔掉布尔 / 空值（`{cond && <X/>}` 这类写法），fragment 保持整格。
  const sections = (Array.isArray(children) ? children : [children]).filter(
    (child) => child !== null && child !== undefined && child !== false && child !== true,
  );
  const upper = sections[0] ?? null;
  const lower = sections.length > 1 ? sections[sections.length - 1] : null;
  const floatingChildren = sections.length > 2 ? sections.slice(1, -1) : [];

  useEffect(() => {
    if (!stackOnMobile) {
      setIsMobileStacked(false);
      return;
    }
    const media = window.matchMedia("(max-width: 767px)");
    const update = () => setIsMobileStacked(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [stackOnMobile]);

  useEffect(() => {
    const stored = Number(window.localStorage.getItem(storageKey));
    const container = containerRef.current;
    if (!container) return;

    function applyBounds(availableHeight: number) {
      setMinimumUpperHeight(heightBounds(availableHeight, minPaneHeight).minHeight);
      setUpperHeight((current) => clampHeight(current, availableHeight, minPaneHeight));
    }

    const initialHeight = container.clientHeight;
    setMinimumUpperHeight(heightBounds(initialHeight, minPaneHeight).minHeight);
    setUpperHeight(clampHeight(Number.isFinite(stored) && stored > 0 ? stored : defaultUpperHeight, initialHeight, minPaneHeight));

    const resizeObserver = new ResizeObserver((entries) => {
      applyBounds(entries[0]?.contentRect.height ?? container.clientHeight);
    });
    resizeObserver.observe(container);
    return () => {
      resizeObserver.disconnect();
      document.body.style.userSelect = "";
    };
  }, [defaultUpperHeight, minPaneHeight, storageKey]);

  function getHeightAt(clientY: number) {
    const container = containerRef.current;
    if (!container) return null;
    const containerTop = container.getBoundingClientRect().top;
    return clampHeight(clientY - containerTop, container.clientHeight, minPaneHeight);
  }

  function handlePointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    activePointerIdRef.current = event.pointerId;
    event.currentTarget.setPointerCapture(event.pointerId);
    document.body.style.userSelect = "none";
    const nextHeight = getHeightAt(event.clientY);
    if (nextHeight !== null) setUpperHeight(nextHeight);
  }

  function handlePointerMove(event: PointerEvent<HTMLDivElement>) {
    if (activePointerIdRef.current !== event.pointerId) return;
    const nextHeight = getHeightAt(event.clientY);
    if (nextHeight !== null) setUpperHeight(nextHeight);
  }

  function finishResize(event: PointerEvent<HTMLDivElement>) {
    if (activePointerIdRef.current !== event.pointerId) return;
    const nextHeight = getHeightAt(event.clientY);
    if (nextHeight !== null) {
      setUpperHeight(nextHeight);
      window.localStorage.setItem(storageKey, String(nextHeight));
    }
    activePointerIdRef.current = null;
    document.body.style.userSelect = "";
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }

  function adjustByKeyboard(delta: number) {
    const availableHeight = containerRef.current?.clientHeight ?? minPaneHeight;
    setUpperHeight((current) => {
      const next = clampHeight(current + delta, availableHeight, minPaneHeight);
      window.localStorage.setItem(storageKey, String(next));
      return next;
    });
  }

  if (stackOnMobile && isMobileStacked) {
    const first = stackLowerFirstOnMobile && hasLowerPane ? lower : upper;
    const second = stackLowerFirstOnMobile && hasLowerPane ? upper : lower;
    return (
      <div ref={containerRef} className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain pb-28 md:pb-4">
        <div className="shrink-0 overflow-visible">{first}</div>
        {hasLowerPane && second ? <div className="shrink-0 overflow-visible">{second}</div> : null}
        {floatingChildren}
      </div>
    );
  }

  return (
    <div ref={containerRef} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <div
        className="min-h-0 shrink-0 overflow-hidden"
        style={{ height: hasLowerPane ? upperHeight : "100%" }}
      >
        {upper}
      </div>
      {hasLowerPane && lower ? (
        <>
          <div
            role="separator"
            aria-label={effectiveSeparatorLabel}
            aria-orientation="horizontal"
            aria-valuemin={minimumUpperHeight}
            aria-valuenow={upperHeight}
            tabIndex={0}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={finishResize}
            onPointerCancel={finishResize}
            onKeyDown={(event) => {
              if (event.key === "ArrowUp") {
                event.preventDefault();
                adjustByKeyboard(-24);
              } else if (event.key === "ArrowDown") {
                event.preventDefault();
                adjustByKeyboard(24);
              }
            }}
            className="group flex h-4 shrink-0 cursor-row-resize touch-none items-center justify-center outline-none"
            title={effectiveSeparatorTitle}
          >
            <span className="h-1 w-16 rounded-full bg-slate-300 transition group-hover:bg-blue-400 group-focus:bg-blue-500" />
          </div>
          <div className="min-h-0 min-w-0 flex-1 overflow-hidden">{lower}</div>
        </>
      ) : null}
      {floatingChildren}
    </div>
  );
}
