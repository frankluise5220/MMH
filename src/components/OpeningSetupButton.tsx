"use client";

import { useEffect, useState } from "react";
import { useI18n } from "@/lib/i18n";
import {
  APP_PREFS_EVENT,
  getShowOpeningSetupButtonPreference,
} from "@/lib/client/appPreferences";

type Props = {
  /** 当前视图（investstock / investfund / investmoney / investwealth / insurance）。 */
  view: string;
  accountId: string;
  investProductType?: string | null;
  /** 服务端读到的偏好初值；客户端偏好随后接管。 */
  initialVisible?: boolean;
};

const OPENING_VIEWS = new Set(["investstock", "investfund", "investmoney", "investwealth", "insurance"]);

/**
 * 投资账户视图表头的「期初建账」入口。
 * 只负责派发带 `opening: true` 的建单事件，具体表单由对应资产弹窗接管（无资金来源、单边分录）。
 * 可在个性化里关闭显示（showOpeningSetupButton）。
 */
export function OpeningSetupButton({ view, accountId, investProductType, initialVisible = true }: Props) {
  const { t } = useI18n();
  const [visible, setVisible] = useState(initialVisible);

  useEffect(() => {
    const sync = () => setVisible(getShowOpeningSetupButtonPreference());
    sync();
    window.addEventListener(APP_PREFS_EVENT, sync);
    return () => window.removeEventListener(APP_PREFS_EVENT, sync);
  }, []);

  if (!visible || !accountId || !OPENING_VIEWS.has(view)) return null;

  function openOpeningForm() {
    const requestId = `opening-${Date.now()}`;
    if (view === "investstock") {
      window.dispatchEvent(
        new CustomEvent("mmh:stock:create", {
          detail: {
            requestId,
            opening: true,
            defaultAction: "buy",
            defaultStockAccountId: accountId,
          },
        }),
      );
      return;
    }
    if (view === "investfund" || view === "investmoney") {
      window.dispatchEvent(
        new CustomEvent("mmh:investment:create", {
          detail: {
            requestId,
            opening: true,
            defaultAccountId: accountId,
            defaultProductType: investProductType === "money" || view === "investmoney" ? "money" : "fund",
          },
        }),
      );
      return;
    }
    if (view === "investwealth") {
      window.dispatchEvent(
        new CustomEvent("mmh:wealth:create", {
          detail: {
            requestId,
            opening: true,
            defaultWealthAccountId: accountId,
          },
        }),
      );
      return;
    }
    if (view === "insurance") {
      window.dispatchEvent(
        new CustomEvent("mmh:insurance:create", {
          detail: {
            requestId,
            opening: true,
            defaultInsuranceAccountId: accountId,
          },
        }),
      );
    }
  }

  return (
    <button
      type="button"
      onClick={openOpeningForm}
      className="inline-flex h-7 shrink-0 items-center rounded-md border border-slate-200 bg-white px-2 text-xs text-slate-600 transition-colors hover:bg-blue-50 hover:text-blue-600"
    >
      {t("openingSetup.button")}
    </button>
  );
}
