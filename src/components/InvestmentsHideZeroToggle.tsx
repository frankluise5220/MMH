"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

import {
  APP_PREFS_EVENT,
  getInvestmentsHideZeroPreference,
  setInvestmentsHideZeroPreference,
} from "@/lib/client/appPreferences";
import { useI18n } from "@/lib/i18n";

/**
 * 投资账户页的「隐藏零余额账户」开关。
 *
 * 过滤在服务端完成（cookie 镜像），这里只负责改偏好并 refresh，
 * 桌面与手机共用同一份列表口径。
 */
export function InvestmentsHideZeroToggle({
  initialChecked,
  variant = "compact",
}: {
  initialChecked: boolean;
  /** card = 手机端整行卡片，compact = 桌面页头小勾选。 */
  variant?: "compact" | "card";
}) {
  const { t } = useI18n();
  const router = useRouter();
  const [checked, setChecked] = useState(initialChecked);

  useEffect(() => {
    const sync = () => setChecked(getInvestmentsHideZeroPreference());
    window.addEventListener(APP_PREFS_EVENT, sync);
    return () => window.removeEventListener(APP_PREFS_EVENT, sync);
  }, []);

  const handleChange = (next: boolean) => {
    setChecked(next);
    setInvestmentsHideZeroPreference(next);
    router.refresh();
  };

  const checkbox = (
    <input
      type="checkbox"
      checked={checked}
      onChange={(event) => handleChange(event.target.checked)}
      className="h-4 w-4 shrink-0 accent-indigo-600"
    />
  );

  if (variant === "card") {
    return (
      <label className="flex min-h-14 items-center gap-3 rounded-lg border border-slate-200 bg-white px-3 py-2 shadow-sm">
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-semibold text-slate-900">{t("settings.display.hideZero")}</span>
          <span className="mt-0.5 block text-xs text-slate-500">{t("investments.hideZeroHint")}</span>
        </span>
        {checkbox}
      </label>
    );
  }

  return (
    <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-600">
      <span>{t("settings.display.hideZero")}</span>
      {checkbox}
    </label>
  );
}
