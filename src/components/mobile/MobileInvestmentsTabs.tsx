"use client";

import Link from "next/link";

import { useI18n } from "@/lib/i18n";

/**
 * 移动端投资区三个页签的唯一来源：投资总览 / 其他 / 定投计划。
 *
 * 三个页面（/investments、/other、/regular-invest）必须显示同一组页签，
 * 否则从某一页切走之后就没有入口再回到第三页（用户反馈：切到「其他」后
 * 「定投计划」不见了）。所以这里写死三页，只用 active 标记当前页。
 */
export type MobileInvestmentsTabKey = "overview" | "other" | "regular";

const TAB_ITEMS: Array<{ key: MobileInvestmentsTabKey; href: string; labelKey: string }> = [
  { key: "overview", href: "/investments", labelKey: "overview.investmentOverview" },
  { key: "other", href: "/other", labelKey: "investments.otherTitle" },
  { key: "regular", href: "/regular-invest", labelKey: "mobileInvestments.regularInvest" },
];

export function MobileInvestmentsTabs({ active }: { active: MobileInvestmentsTabKey }) {
  const { t } = useI18n();
  return (
    <div
      className="grid border-b border-slate-200 bg-slate-50/96 px-2"
      style={{ gridTemplateColumns: `repeat(${TAB_ITEMS.length}, minmax(0, 1fr))` }}
    >
      {TAB_ITEMS.map((item) => {
        const isActive = item.key === active;
        return (
          <Link
            key={item.key}
            href={item.href}
            aria-current={isActive ? "page" : undefined}
            className={`flex h-11 items-center justify-center border-b-2 text-xs font-semibold ${isActive ? "border-indigo-600 text-indigo-700" : "border-transparent text-slate-500"}`}
          >
            {t(item.labelKey)}
          </Link>
        );
      })}
    </div>
  );
}
