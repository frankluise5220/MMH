"use client";

import { useState, type CSSProperties } from "react";
import { useI18n } from "@/lib/i18n";

// Coordinates are relative to the viewport or the supplied panel bounds.
export type GuideRect = { left: number; top: number; right: number; bottom: number; width: number; height: number };
export type GuideBoxStyle = CSSProperties & { left: number; top: number; width: number; height: number };

export const GUIDE_TOOLTIP_WIDTH = 268;
export const GUIDE_TOOLTIP_GAP = 8;

type GuideBounds = { width: number; height: number; left?: number; top?: number };

export function visibleGuideRect(element: Element | null, bounds: GuideBounds): GuideRect | null {
  if (!(element instanceof HTMLElement)) return null;
  const rect = element.getBoundingClientRect();
  const { left: originX = 0, top: originY = 0 } = bounds;
  const left = Math.max(0, rect.left - originX);
  const top = Math.max(0, rect.top - originY);
  const right = Math.min(bounds.width, rect.right - originX);
  const bottom = Math.min(bounds.height, rect.bottom - originY);
  const width = right - left;
  const height = bottom - top;
  if (width < 3 || height < 3) return null;
  return { left, top, right, bottom, width, height };
}

export function firstVisibleGuideRect(root: ParentNode, bounds: GuideBounds, selector: string): GuideRect | null {
  for (const element of Array.from(root.querySelectorAll(selector))) {
    const rect = visibleGuideRect(element, bounds);
    if (rect) return rect;
  }
  return null;
}

export function expandedGuideRectStyle(rect: GuideRect, padding = 4): GuideBoxStyle {
  const left = Math.max(0, rect.left - padding);
  const top = Math.max(0, rect.top - padding);
  return {
    left,
    top,
    width: rect.width + (rect.left - left) + padding,
    height: rect.height + (rect.top - top) + padding,
  };
}

export function guideRectFromBoxStyle(style: GuideBoxStyle): GuideRect {
  return {
    left: style.left,
    top: style.top,
    right: style.left + style.width,
    bottom: style.top + style.height,
    width: style.width,
    height: style.height,
  };
}

function clampGuidePosition(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

export function guideTooltipOffsetStyle(hotspotRect: GuideRect, guideWidth: number, guideHeight: number): CSSProperties {
  const width = Math.min(GUIDE_TOOLTIP_WIDTH, Math.max(180, guideWidth - 24));
  const absoluteLeft = clampGuidePosition(hotspotRect.left + hotspotRect.width / 2 - width / 2, 12, guideWidth - width - 12);
  const openAbove = hotspotRect.bottom + 120 > guideHeight && hotspotRect.top > 120;
  return openAbove
    ? { left: absoluteLeft - hotspotRect.left, bottom: hotspotRect.height + GUIDE_TOOLTIP_GAP, width }
    : { left: absoluteLeft - hotspotRect.left, top: hotspotRect.height + GUIDE_TOOLTIP_GAP, width };
}

/**
 * 操作部位上的彩色提示框 + 问号徽标：框本身不拦截点击（pointer-events-none），
 * 只有右上角问号可点/可悬浮，鼠标移上或点一下显示该处功能说明。
 */
export function GuideHotspot({
  rect,
  guideWidth,
  guideHeight,
  tone = "blue",
  title,
  text,
  position = "absolute",
  zIndex,
  desktopOnly = false,
}: {
  rect: GuideRect | null;
  guideWidth: number;
  guideHeight: number;
  tone?: "blue" | "emerald";
  title: string;
  text: string;
  /**
   * `absolute` = 放在一个 `fixed inset-0` 的覆盖层里（默认）；
   * `fixed` = 自己就是一个 portal 到 body 的固定元素（不占满视口，避免被 ModalLayer 的
   * 「已打开的最上层」探测误当成一层窗口，把随后打开的新窗口抬到下拉层级之上）。
   */
  position?: "absolute" | "fixed";
  zIndex?: number;
  desktopOnly?: boolean;
}) {
  const { t } = useI18n();
  const [pinned, setPinned] = useState(false);
  if (!rect) return null;
  const hotspotStyle = expandedGuideRectStyle(rect);
  const hotspotRect = guideRectFromBoxStyle(hotspotStyle);
  const tooltipStyle = guideTooltipOffsetStyle(hotspotRect, guideWidth, guideHeight);
  const toneClass = tone === "emerald"
    ? "border-emerald-500/55 bg-emerald-200/25 shadow-[0_0_0_1px_rgba(16,185,129,0.24)]"
    : "border-blue-500/55 bg-blue-200/25 shadow-[0_0_0_1px_rgba(59,130,246,0.24)]";
  const badgeClass = tone === "emerald"
    ? "border-emerald-300 bg-white text-emerald-700 hover:bg-emerald-50"
    : "border-blue-300 bg-white text-blue-700 hover:bg-blue-50";
  const tooltipToneClass = tone === "emerald" ? "border-emerald-500/45 text-emerald-950" : "border-blue-500/45 text-blue-950";

  return (
    <div
      data-guide-hotspot={title}
      className={`group pointer-events-none ${position} z-20 rounded-md border transition-colors ${desktopOnly ? "hidden desktop:block" : ""} ${toneClass}`}
      style={{ ...hotspotStyle, ...(zIndex != null ? { zIndex } : null) }}
    >
      <button
        type="button"
        aria-label={`${title}：${text}`}
        title={t("basicDetail.guideHoverHint")}
        onClick={() => setPinned((value) => !value)}
        className={`pointer-events-auto absolute -right-2 -top-2 flex h-4 min-w-4 cursor-help items-center justify-center rounded border px-1 text-[10px] font-semibold leading-none shadow-sm ${badgeClass}`}
      >
        ?
      </button>
      <div
        className={`pointer-events-none absolute z-30 box-border rounded-lg border bg-white/95 px-3 py-2 text-xs shadow-lg shadow-slate-900/10 backdrop-blur-sm transition-opacity duration-150 ${tooltipToneClass} ${
          pinned
            ? "visible opacity-100"
            : "invisible opacity-0 group-hover:visible group-hover:opacity-100 group-focus-within:visible group-focus-within:opacity-100"
        }`}
        style={tooltipStyle}
      >
        <div className="font-semibold">{title}</div>
        <div className="mt-0.5 whitespace-normal break-words leading-5 text-slate-700">{text}</div>
      </div>
    </div>
  );
}
