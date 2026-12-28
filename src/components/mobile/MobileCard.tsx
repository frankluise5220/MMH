"use client";

import type { HTMLAttributes, ReactNode } from "react";

/**
 * 移动端列表卡片的统一外壳与固定槽位。
 *
 * 卡片高度一致的前提是「结构一致」，不是把高度写死：
 * - 同一列表里每张卡片的行数由列数决定，不随数据有无增删；
 * - 空值渲染占位符（`-`）而不是整格/整行不渲染；
 * - 数值一律单行截断，长数字换行会把卡片撑高。
 * 外壳（圆角/边框/底色/内边距/最小高度/阴影）只在这里定义，
 * 各 Shell 不再手写 `rounded-lg border ... shadow-sm`，由 scripts/check-mobile-card.cjs 校验。
 */

export const MOBILE_CARD_BASE_CLASS = "flex w-full flex-col rounded-lg border px-3 py-3 text-left shadow-sm transition-colors";
export const MOBILE_CARD_MIN_HEIGHT_CLASS = "min-h-[7.5rem]";

export type MobileCardTone = "default" | "selected" | "highlighted" | "muted" | "positive" | "indigo";

const MOBILE_CARD_TONE_CLASS: Record<MobileCardTone, string> = {
  default: "border-slate-200 bg-white",
  selected: "border-blue-300 bg-blue-50/70",
  highlighted: "border-blue-200 bg-blue-50/70",
  muted: "border-slate-200 bg-slate-50/70",
  positive: "border-emerald-100 bg-emerald-50/40",
  indigo: "border-indigo-300 bg-white ring-2 ring-indigo-100",
};

export function mobileCardClass(tone: MobileCardTone = "default", extra = "") {
  return `${MOBILE_CARD_BASE_CLASS} ${MOBILE_CARD_MIN_HEIGHT_CLASS} ${MOBILE_CARD_TONE_CLASS[tone]} ${extra}`.trim();
}

type MobileCardProps = Omit<HTMLAttributes<HTMLElement>, "className"> & {
  tone?: MobileCardTone;
  className?: string;
  children?: ReactNode;
} & { [key: `data-${string}`]: string | number | boolean | undefined };

export function MobileCard({ tone = "default", className = "", children, ...rest }: MobileCardProps) {
  return (
    <article className={mobileCardClass(tone, className)} {...rest}>
      {children}
    </article>
  );
}

/**
 * 卡片头部固定两行：左侧「标题 + 副标题」，右侧「主数值 + 副数值」。
 * 副标题/副数值缺省时渲染占位符，保证只有主数值的卡片不会比别的矮一截。
 */
export function MobileCardHeader({
  leading,
  badge,
  title,
  titleClassName = "text-slate-900",
  subtitle,
  subtitleClassName = "text-slate-400",
  value,
  valueClassName = "text-slate-900",
  subvalue,
  subvalueClassName = "text-slate-300",
  trailing,
}: {
  leading?: ReactNode;
  badge?: ReactNode;
  title: ReactNode;
  titleClassName?: string;
  subtitle?: ReactNode;
  subtitleClassName?: string;
  value?: ReactNode;
  valueClassName?: string;
  subvalue?: ReactNode;
  subvalueClassName?: string;
  trailing?: ReactNode;
}) {
  return (
    <div className="flex items-start justify-between gap-3">
      {leading ? <div className="shrink-0">{leading}</div> : null}
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          {badge ? <span className="shrink-0">{badge}</span> : null}
          <span className={`truncate text-sm font-semibold ${titleClassName}`}>{title}</span>
        </div>
        <div className={`mt-1 truncate text-[11px] tabular-nums ${subtitleClassName}`}>{subtitle ?? "-"}</div>
      </div>
      {trailing ? <div className="shrink-0">{trailing}</div> : null}
      {value != null ? (
        <div className="shrink-0 text-right">
          <div className={`text-base font-semibold tabular-nums ${valueClassName}`}>{value}</div>
          <div className={`mt-0.5 truncate text-[11px] tabular-nums ${subvalueClassName}`}>{subvalue ?? "-"}</div>
        </div>
      ) : null}
    </div>
  );
}

export type MobileCardField = {
  key: string;
  label: ReactNode;
  value?: ReactNode;
  alignRight?: boolean;
  wide?: boolean;
  valueClassName?: string;
};

/** 卡片字段网格：传进来的每一格都会渲染，空值显示 `-`，数值单行截断不换行。 */
export function MobileCardFields({
  fields,
  columns = 2,
  className = "mt-2",
}: {
  fields: MobileCardField[];
  columns?: 2 | 3 | 4;
  className?: string;
}) {
  const gridClass = columns === 4 ? "grid-cols-4" : columns === 3 ? "grid-cols-3" : "grid-cols-2";
  return (
    <div className={`${className} grid ${gridClass} gap-x-3 gap-y-1.5`}>
      {fields.map((field) => {
        const empty = field.value == null || field.value === "";
        return (
          <div key={field.key} className={`min-w-0 ${field.wide ? "col-span-2" : ""}`}>
            <div className="truncate text-[11px] text-slate-400">{field.label}</div>
            <div
              className={`mt-0.5 truncate text-xs tabular-nums ${field.alignRight ? "text-right" : ""} ${
                empty ? "text-slate-300" : field.valueClassName ?? "text-slate-700"
              }`}
            >
              {empty ? "-" : field.value}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** 卡片底部操作栏：与字段区之间一条分隔线，高度不随按钮数量变化（单行）。 */
export function MobileCardFooter({ children, className = "", ...rest }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={`mt-3 flex min-h-9 items-center justify-end gap-1.5 border-t border-slate-100 pt-2 ${className}`.trim()} {...rest}>
      {children}
    </div>
  );
}
