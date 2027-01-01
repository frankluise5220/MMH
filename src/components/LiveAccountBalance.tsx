"use client";

import { useEffect, useRef, useState } from "react";
import { resolveAccountCurrencyDisplayValue } from "@/lib/account-currency-display";
import { formatCurrencyMoney } from "@/lib/format";
import { useI18n } from "@/lib/i18n";
import { syncDetailCashBalance, type DetailCashBalanceUpdate, balanceRefreshScope, FINANCE_DATA_CHANGED_EVENT, type FinanceDataChangedDetail } from "@/lib/client/refresh";
import {
  type ScopedAccountBalancesPayload,
  coversBalanceScope,
  fetchInternalAccountBalances,
  fetchScopedAccountBalances,
} from "@/lib/client/account-balances-fetch";

function pnlCls(value: number, isRedUp: boolean) {
  if (value > 0) return isRedUp ? "text-red-700" : "text-emerald-800";
  if (value < 0) return isRedUp ? "text-emerald-800" : "text-red-700";
  return "text-slate-800";
}

function liabilityCls(value: number, isRedUp: boolean) {
  if (value > 0) return isRedUp ? "text-emerald-800" : "text-red-700";
  if (value < 0) return isRedUp ? "text-red-700" : "text-emerald-800";
  return "text-slate-800";
}

export function LiveAccountBalance({
  accountId,
  creditBillStorageId,
  isAggregate,
  initialValue,
  cashUpdate,
  netWorthById,
  isRedUp,
  mode,
  semantic = "default",
  displayMultiplier = 1,
  baseCurrency = "CNY",
  accountDisplayMode = "converted",
}: {
  accountId?: string | null;
  creditBillStorageId?: string;
  isAggregate?: boolean | null;
  initialValue: number;
  cashUpdate?: DetailCashBalanceUpdate;
  netWorthById?: Record<string, number>;
  isRedUp: boolean;
  mode: "total" | "account";
  semantic?: "default" | "liability" | "inherit";
  displayMultiplier?: 1 | -1;
  baseCurrency?: string;
  accountDisplayMode?: "converted" | "original";
}) {
  const { t } = useI18n();
  const [value, setValue] = useState(initialValue);
  const contributions = useRef(netWorthById ?? {});
  const [displayCurrency, setDisplayCurrency] = useState(baseCurrency);
  const [missingFxRate, setMissingFxRate] = useState(false);
  const refreshTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const pendingScopedAccountIds = useRef<string[] | "full" | null>(null);

  useEffect(() => {
    contributions.current = netWorthById ?? {};
    setValue(initialValue);
    setDisplayCurrency(baseCurrency);
    setMissingFxRate(false);
  }, [accountId, baseCurrency, initialValue, mode, netWorthById]);

  useEffect(() => {
    let disposed = false;
    let busy = false;
    const applyScoped = (scoped: ScopedAccountBalancesPayload) => {
      if (mode === "total") {
        contributions.current = { ...contributions.current, ...scoped.netWorthById };
        setValue(Object.values(contributions.current).reduce((sum, amount) => sum + amount, 0));
        setDisplayCurrency(scoped.baseCurrency);
      } else {
        const matched = scoped.data.find(account => account.id === accountId)
          ?? (creditBillStorageId && scoped.data.find(account => account.creditBillStorageId === creditBillStorageId));
        if (!matched) return;
        const resolved = resolveAccountCurrencyDisplayValue(matched, scoped.baseCurrency, accountDisplayMode);
        setDisplayCurrency(resolved.currency);
        setMissingFxRate(resolved.value == null);
        setValue(resolved.value ?? 0);
      }
    };
    const debouncedRefresh = () => {
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
      refreshTimer.current = setTimeout(async () => {
        if (busy) return;
        const pendingIds = pendingScopedAccountIds.current;
        pendingScopedAccountIds.current = null;
        busy = true;
        try {
          const ids = Array.isArray(pendingIds) ? pendingIds : mode === "account" && accountId ? [accountId] : [];
          if (ids.length) {
            const scoped = await fetchScopedAccountBalances(ids);
            if (!scoped?.ok || disposed) return;
            applyScoped(scoped);
            return;
          }
          if (mode !== "total" || pendingIds !== "full") return;
          const data = await fetchInternalAccountBalances();
          if (disposed || !data?.ok || !data.netWorthById || data.totalConvertedBalance == null) return;
          contributions.current = data.netWorthById;
          setDisplayCurrency(data.baseCurrency ?? baseCurrency);
          setValue(data.totalConvertedBalance);
        } catch (error) {
          console.warn("Balance refresh failed", error);
        } finally {
          busy = false;
          if (!disposed && pendingScopedAccountIds.current) debouncedRefresh();
        }
      }, 80);
    };
    const refresh = (event: Event) => {
      const detail = (event as CustomEvent<FinanceDataChangedDetail>).detail;
      const scopedIds = balanceRefreshScope(detail);
      if (scopedIds !== "full") {
        if (!scopedIds.length) return;
        if (mode === "account" && accountId && !creditBillStorageId && !isAggregate && !scopedIds.includes(accountId)) return;
        if (!busy && pendingScopedAccountIds.current === null && coversBalanceScope(detail.balances, scopedIds)) {
          applyScoped(detail.balances);
          return;
        }
        if (pendingScopedAccountIds.current !== "full") {
          const current = pendingScopedAccountIds.current;
          pendingScopedAccountIds.current = Array.from(new Set([...(Array.isArray(current) ? current : []), ...scopedIds]));
        }
      } else {
        pendingScopedAccountIds.current = "full";
      }
      debouncedRefresh();
    };

    window.addEventListener(FINANCE_DATA_CHANGED_EVENT, refresh);
    return () => {
      window.removeEventListener(FINANCE_DATA_CHANGED_EVENT, refresh);
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
      disposed = true;
      pendingScopedAccountIds.current = null;
    };
  }, [accountDisplayMode, accountId, baseCurrency, creditBillStorageId, isAggregate, mode]);

  useEffect(() => {
    if (mode !== "account" || !accountId || !cashUpdate) return;
    // Let the layout sidebar subscribe before sharing the initial snapshot.
    const timer = setTimeout(() => void syncDetailCashBalance(accountId, cashUpdate), 0);
    return () => clearTimeout(timer);
  }, [accountId, mode, cashUpdate]);

  const displayValue = value * displayMultiplier;
  if (semantic === "inherit" && !missingFxRate) return <>{formatCurrencyMoney(displayValue, displayCurrency)}</>;
  const cls = missingFxRate ? "text-amber-700" : semantic === "liability" ? liabilityCls(displayValue, isRedUp) : pnlCls(displayValue, isRedUp);
  return <span className={`tabular-nums font-semibold ${cls}`}>{missingFxRate ? t("sidebar.balance.missingFxRate") : formatCurrencyMoney(displayValue, displayCurrency)}</span>;
}
