"use client";
import { ModalLayer } from "@/components/ModalLayer";

import { useState } from "react";
import { Database, Plus, X } from "lucide-react";
import { ROW_ACTION_BUTTON_BOX_CLASS } from "@/components/AdvancedDataTable";
import { DateStepper } from "./DateStepper";
import { dispatchFinanceDataChanged } from "@/lib/client/refresh";
import { useI18n } from "@/lib/i18n";
import { todayDateLocalYmd } from "@/lib/date-utils";

type HoldingItem = {
  fundCode: string;
  name: string;
  navDate?: string;
  nav?: number;
  wealthProductId?: string;
};

export function ManualGrabMark() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className="h-2.5 w-2.5">
      <path
        d="M14 5.2H6.3M6.3 5.2 4.8 4.1M6.3 5.2 4.8 6.3M13.5 7.5H6.9M6.9 7.5 5.6 6.5M6.9 7.5 5.6 8.6M12.4 9.7H7.8M7.8 9.7 6.9 9"
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.35"
      />
      <path
        d="M3 4.6c-.8.7-1.1 1.6-.9 2.7.3 1.6 1.4 2.6 3.2 3.1l2 .5"
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.35"
      />
    </svg>
  );
}

export function AddNavButton({
  accountId,
  positions = [],
  defaultFundCode,
  trigger = "text",
  wealthMode = false,
}: {
  accountId: string;
  positions?: HoldingItem[];
  defaultFundCode?: string;
  trigger?: "text" | "icon";
  wealthMode?: boolean;
}) {
  const defaultHolding = positions.find((p) => p.fundCode === defaultFundCode) ?? (positions.length === 1 ? positions[0] : null);
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [fundCode, setFundCode] = useState(defaultHolding?.fundCode ?? "");
  // navDate may be "" for holdings without a NAV yet; fall back to today so the
  // date input is never empty.
  const [date, setDate] = useState(defaultHolding?.navDate || todayDateLocalYmd());
  const [nav, setNav] = useState(wealthMode && defaultHolding?.navDate ? String(defaultHolding.nav ?? "") : "");
  const [loading, setLoading] = useState(false);

  // Sort holdings by navDate ASC (oldest NAV first) so funds needing most updates appear first
  const sortedHoldings = [...positions].sort((a, b) => {
    const ad = a.navDate || "";
    const bd = b.navDate || "";
    if (ad && bd) return ad.localeCompare(bd);
    if (ad) return -1;
    if (bd) return 1;
    return a.fundCode.localeCompare(b.fundCode);
  });

  // When selecting a holding, pre-fill date to its navDate (if available)
  function selectHolding(code: string) {
    setFundCode(code);
    const h = positions.find(p => p.fundCode === code);
    if (h?.navDate) setDate(h.navDate);
    if (wealthMode && h?.navDate) setNav(String(h.nav ?? ""));
  }

  function openDialog() {
    if (defaultHolding) {
      setFundCode(defaultHolding.fundCode);
      setDate(defaultHolding.navDate || todayDateLocalYmd());
      setNav(wealthMode && defaultHolding.navDate ? String(defaultHolding.nav ?? "") : "");
    }
    setOpen(true);
  }

  const selectedHolding = positions.find((p) => p.fundCode === fundCode);

  async function onSubmit() {
    if (!fundCode.trim() || !nav.trim()) return;
    setLoading(true);
    try {
      const body = wealthMode
        ? JSON.stringify({
            accountId,
            wealthProductId: selectedHolding?.wealthProductId || null,
            productName: selectedHolding?.name ?? fundCode,
            date,
            nav: parseFloat(nav),
          })
        : JSON.stringify({ fundCode: fundCode.trim(), date, nav: parseFloat(nav) });
      const res = await fetch(wealthMode ? "/api/v1/wealth-products/nav" : "/api/v1/fund/nav", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body,
      });
      const data = await res.json();
      if (data.ok) {
        setOpen(false);
        setFundCode("");
        setNav("");
        // 带上账户，让同账本里别的账户视图不必跟着重取；本账户的持仓表
        // 会因 NAV_ONLY_REASONS 重新拉一次 shell-data 以显示新净值/市值。
        dispatchFinanceDataChanged({
          reason: wealthMode ? "wealth-nav-add" : "nav-add",
          accountIds: wealthMode ? [accountId] : undefined,
        });
      } else {
        window.alert(data.error ?? t("addNav.addFailed"));
      }
    } catch { window.alert(t("addNav.networkError")); }
    finally { setLoading(false); }
  }

  // Keep the trigger button mounted at all times so the table cell's content
  // (and therefore the row height) never changes when the dialog opens/closes.
  const triggerButton = trigger === "icon" ? (
    <button
      type="button"
      onClick={(event) => {
        event.stopPropagation();
        openDialog();
      }}
      className={`${ROW_ACTION_BUTTON_BOX_CLASS} relative border-amber-200 bg-amber-50 text-amber-700 hover:border-amber-300 hover:bg-amber-100`}
      title={t(wealthMode ? "addNav.wealthNavTitle" : "addNav.addNavTitle")}
    >
      <Database className="absolute left-1 top-1 h-3.5 w-3.5 opacity-80" />
      <span className="absolute bottom-1 right-1 text-amber-800">
        <ManualGrabMark />
      </span>
    </button>
  ) : (
    <button onClick={() => setOpen(true)}
      className="h-7 px-2 rounded-md border border-slate-200 bg-white text-xs text-slate-700 hover:bg-slate-50 flex items-center gap-1"
      title={t(wealthMode ? "addNav.wealthNavTitle" : "addNav.addNavShortTitle")}>
      <Plus className="w-3.5 h-3.5" />
      {t("addNav.addNav")}
    </button>
  );

  if (!open) return triggerButton;

  // Render the dialog through a portal so it never participates in the table
  // row's DOM: inheriting cell styles or affecting row layout is impossible.
  return (
    <>
      {triggerButton}
      <ModalLayer className="fixed inset-0 flex items-center justify-center bg-black/35 p-4 text-left">
          <div className="modal-width-compact rounded-xl bg-white border border-slate-200 shadow-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 bg-slate-50 flex items-center justify-between">
              <div className="text-sm font-semibold text-slate-800">{t("addNav.addNavShortTitle")}</div>
              <button onClick={() => setOpen(false)} className="secondary-button inline-flex h-8 w-8 shrink-0 items-center justify-center px-0" title={t("table.close")} aria-label={t("table.close")}>
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="p-4 space-y-3">
              {wealthMode ? (
                <div className="space-y-1">
                  <div className="text-xs font-medium text-slate-600">{t("fundShell.wealthProduct")}</div>
                  <div className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-700">
                    {selectedHolding?.name ?? fundCode}
                  </div>
                </div>
              ) : (
                <div className="space-y-1">
                  <div className="text-xs font-medium text-slate-600">{t("viewImport.fundCode")}</div>
                  {sortedHoldings.length > 0 ? (
                    <div className="relative max-h-48 overflow-y-auto rounded-md border border-slate-200 bg-white shadow-inner">
                      {sortedHoldings.map(h => (
                        <button key={h.fundCode} type="button"
                          onClick={() => selectHolding(h.fundCode)}
                          className={`w-full text-left px-3 py-1.5 text-sm hover:bg-blue-50 border-b border-slate-50 last:border-b-0 ${fundCode === h.fundCode ? "bg-blue-50 text-blue-700" : "text-slate-700"}`}>
                          <span className="font-medium">{h.fundCode}</span>{" "}
                          <span className="text-slate-600">{h.name}</span>
                          {h.navDate && <span className="ml-1 text-slate-400 text-xs">({h.navDate})</span>}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <input value={fundCode} onChange={e => setFundCode(e.target.value)} placeholder={t("regularInvest.codePlaceholder")}
                      className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none" />
                  )}
                </div>
              )}
              <div className="space-y-1">
                <div className="text-xs font-medium text-slate-600">{t("viewImport.navDate")}</div>
                <DateStepper value={date} onChange={setDate}
                  className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none" />
              </div>
              <div className="space-y-1">
                <div className="text-xs font-medium text-slate-600">{t(wealthMode ? "fundShell.nav.wealth" : "addNav.unitNav")}</div>
                <input inputMode="decimal" value={nav} onChange={e => setNav(e.target.value)} placeholder="1.2345"
                  className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none" />
              </div>
              <div className="flex justify-end pt-1">
                <button onClick={onSubmit} disabled={loading || !fundCode.trim() || !nav.trim()}
                  className="h-9 px-4 rounded-md bg-blue-600 text-white text-sm hover:bg-blue-700 disabled:opacity-50">
                  {loading ? t("addNav.saving") : t("addNav.add")}
                </button>
              </div>
            </div>
          </div>
        </ModalLayer>
    </>
  );
}
