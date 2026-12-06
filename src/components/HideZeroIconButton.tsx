"use client";

import { Eye, EyeOff } from "lucide-react";

/**
 * 「隐藏零余额账户」图标按钮。放在汇总卡右上角（onColor）或浅色页头（plain），
 * 与首页的隐藏金额按钮同一位，不额外占一行。
 */
export function HideZeroIconButton({
  active,
  onToggle,
  label,
  title,
  tone = "plain",
}: {
  active: boolean;
  onToggle: () => void;
  label: string;
  title?: string;
  tone?: "plain" | "onColor";
}) {
  const className =
    tone === "onColor"
      ? `flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ring-1 backdrop-blur transition-colors ${
          active
            ? "bg-white/25 text-white ring-white/30"
            : "bg-white/12 text-indigo-100 ring-white/10 hover:bg-white/18"
        }`
      : `flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border transition-colors ${
          active
            ? "border-indigo-200 bg-indigo-50 text-indigo-600"
            : "border-slate-200 bg-white text-slate-400 hover:text-slate-600"
        }`;

  return (
    <button
      type="button"
      onClick={onToggle}
      aria-pressed={active}
      aria-label={label}
      title={title ?? label}
      className={className}
    >
      {active ? <EyeOff size={tone === "onColor" ? 18 : 16} /> : <Eye size={tone === "onColor" ? 18 : 16} />}
    </button>
  );
}
