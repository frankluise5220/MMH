"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

import { HideZeroIconButton } from "@/components/HideZeroIconButton";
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
 * 手机端放在总市值卡右上角（onColor），桌面放在页头（plain），都不额外占一行。
 */
export function InvestmentsHideZeroToggle({
  initialChecked,
  tone = "plain",
}: {
  initialChecked: boolean;
  tone?: "plain" | "onColor";
}) {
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
    <HideZeroIconButton
      active={checked}
      onToggle={handleToggle}
      tone={tone}
      label={t("settings.display.hideZero")}
      title={`${t("settings.display.hideZero")} · ${t("investments.hideZeroHint")}`}
    />
  );
}
