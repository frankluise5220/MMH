"use client";
import { X } from "lucide-react";
import { ModalLayer } from "@/components/ModalLayer";

import { useEffect, useState } from "react";
import { CreditCardBillingDayRulesTable } from "@/components/CreditCardBillingDayRulesTable";
import { normalizeBillingDayTxPeriod, type BillingDayTxPeriod } from "@/lib/credit/billing";
import {
  billingDayDisplayValue,
  currentBillingDayFromRules,
  type CreditBillingDayRuleView,
} from "@/lib/credit/billing-day-rules";
import { dispatchFinanceDataChanged } from "@/lib/client/refresh";
import { notifySettingsDataChanged } from "@/lib/client/settingsCache";
import { useI18n } from "@/lib/i18n";

type CreditCardBillingDaySettingsDialogProps = {
  open: boolean;
  onClose: () => void;
  accountId: string;
  /** 基础账单日（规则表为空时的兜底）。 */
  billingDay: number | null;
  billingDayTxPeriod?: BillingDayTxPeriod | null;
  repaymentDay?: number | null;
  repaymentOffsetDays?: number | null;
  /** 账单日规则（按生效日期的历史序列），由宿主持有；改动经 onRulesChanged 回传。 */
  rules: CreditBillingDayRuleView[];
  onRulesChanged: (rules: CreditBillingDayRuleView[]) => void;
};

/**
 * 账单日设置（信用卡账单页与系统设置→账户共用）：
 * 账户级 = 交易归属期；
 * 规则级 = 按生效日期的账单日与还款日历史，改动即存（/api/v1/bill/billing-day-rules）。
 * 还款日只有记录级这一处入口，避免与账户级默认值两处并存时互相覆盖。
 */
export function CreditCardBillingDaySettingsDialog({
  open,
  onClose,
  accountId,
  billingDay,
  billingDayTxPeriod,
  repaymentDay,
  repaymentOffsetDays,
  rules,
  onRulesChanged,
}: CreditCardBillingDaySettingsDialogProps) {
  const { t } = useI18n();

  const [txPeriodDraft, setTxPeriodDraft] = useState<BillingDayTxPeriod>(normalizeBillingDayTxPeriod(billingDayTxPeriod));
  const [accountSettingsSaving, setAccountSettingsSaving] = useState(false);
  const [accountSettingsError, setAccountSettingsError] = useState("");

  const effectiveBillingDay = currentBillingDayFromRules(rules, billingDay);
  const effectiveBillingDayDisplay = effectiveBillingDay ? billingDayDisplayValue(effectiveBillingDay, t) : "";

  useEffect(() => {
    if (!open) return;
    setTxPeriodDraft(normalizeBillingDayTxPeriod(billingDayTxPeriod));
    setAccountSettingsError("");
  }, [open, billingDayTxPeriod]);

  const accountSettingsDirty = txPeriodDraft !== normalizeBillingDayTxPeriod(billingDayTxPeriod);

  async function saveBillingDayAccountSettings() {
    if (!accountId || accountSettingsSaving) return;
    setAccountSettingsSaving(true);
    setAccountSettingsError("");
    try {
      const response = await fetch("/api/v1/bill/billing-day-rules", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accountId,
          billingDayTxPeriod: txPeriodDraft,
        }),
      });
      const data = await response.json().catch(() => null) as {
        ok?: boolean;
        error?: string;
        data?: { accountIds?: string[] };
      } | null;
      if (!response.ok || !data?.ok) {
        setAccountSettingsError(data?.error || t("creditBill.billingDayAccountSaveFailed"));
        return;
      }
      void notifySettingsDataChanged({ scope: "accounts", reason: "billing-day-settings", prefetch: true });
      dispatchFinanceDataChanged({
        reason: "account-credit-cycle-settings",
        accountIds: Array.isArray(data.data?.accountIds) && data.data.accountIds.length > 0 ? data.data.accountIds : [accountId],
        balanceChanged: true,
      });
    } catch {
      setAccountSettingsError(t("creditBill.billingDayAccountSaveFailed"));
    } finally {
      setAccountSettingsSaving(false);
    }

  }

  return (
    <>
      {open ? (
        <ModalLayer className="app-modal-backdrop">
          <div className="app-modal-panel max-w-lg">
            <div className="modal-header shrink-0 gap-3">
              <div className="min-w-0">
                <div className="text-sm font-semibold text-slate-800">{t("creditBill.billingDaySettingsTitle")}</div>
                <div className="mt-0.5 text-xs text-slate-500">{t("creditBill.billingDaySettingsDesc", { day: effectiveBillingDayDisplay })}</div>
              </div>
              <button title={t("table.close")} aria-label={t("table.close")}
                type="button"
                onClick={onClose}
                className="secondary-button inline-flex h-8 w-8 shrink-0 items-center justify-center px-0"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
              <div className="rounded-lg border border-slate-200 bg-white p-3">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-xs font-medium text-slate-500">{t("creditBill.billingDayAccountSection")}</span>
                  <button
                    type="button"
                    onClick={() => void saveBillingDayAccountSettings()}
                    disabled={!accountSettingsDirty || accountSettingsSaving}
                    className="primary-button h-7 px-3 text-xs"
                  >
                    {accountSettingsSaving ? t("creditBill.saving") : t("common.save")}
                  </button>
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  <label className="block">
                    <span className="mb-1 block text-xs text-slate-500">{t("settings.accounts.billingDayTxPeriodLabel")}</span>
                    <select
                      value={txPeriodDraft}
                      onChange={(event) => setTxPeriodDraft(normalizeBillingDayTxPeriod(event.target.value))}
                      className="form-input w-full text-xs"
                    >
                      <option value="current">{t("creditBill.billingDayTxPeriod.current")}</option>
                      <option value="next">{t("creditBill.billingDayTxPeriod.next")}</option>
                    </select>
                  </label>
                </div>
                {accountSettingsError ? <div className="mt-2 text-xs text-red-600">{accountSettingsError}</div> : null}
              </div>
              <CreditCardBillingDayRulesTable
                accountId={accountId}
                rules={rules}
                onRulesChanged={onRulesChanged}
                billingDay={billingDay}
                repaymentDay={repaymentDay ?? null}
                repaymentOffsetDays={repaymentOffsetDays ?? null}
              />
            </div>
          </div>
        </ModalLayer>
      ) : null}
    </>
  );
}
