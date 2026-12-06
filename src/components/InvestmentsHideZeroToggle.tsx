"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Eye, EyeOff } from "lucide-react";

import {
  APP_PREFS_EVENT,
  getInvestmentsHideZeroPreference,
  setInvestmentsHideZeroPreference,
} from "@/lib/client/appPreferences";
import { useI18n } from "@/lib/i18n";

/**
 * 投资账户页的「隐藏零余额账户」开关。
 *
 * 过滤在服务端完成（cookie 镜像），这里只负责改偏好并 refresh。
 * 按首页的习惯做成固定栏里的图标按钮：不额外占一行，桌面页头与手机顶栏同一位。
 */
export function InvestmentsHideZeroToggle({ initialChecked }: { initialChecked: boolean }) {
  const { t } = useI18n();
  const router = useRouter();
  const [checked, setChecked] = useState(initialChecked);

  useEffect(() => {
    const sync = () => setChecked(getInvestmentsHideZeroPreference());
    window.addEventListener(APP_PREFS_EVENT, sync);
    return () => window.removeEventListener(APP_PREFS_EVENT, sync);
  }, []);

  const handleToggle = () => {
    const next = !checked;
    setChecked(next);
    setInvestmentsHideZeroPreference(next);
    router.refresh();
  };

  return (
    <button
      type="button"
      onClick={handleToggle}
      aria-pressed={checked}
      aria-label={t("settings.display.hideZero")}
      title={`${t("settings.display.hideZero")} · ${t("investments.hideZeroHint")}`}
      className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border transition-colors ${
        checked
          ? "border-indigo-200 bg-indigo-50 text-indigo-600"
          : "border-slate-200 bg-white text-slate-400 hover:text-slate-600"
      }`}
    >
      {checked ? <EyeOff size={16} /> : <Eye size={16} />}
    </button>
  );
}
