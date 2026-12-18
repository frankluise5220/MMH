"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Check, Pencil, Plus, Trash2, X } from "lucide-react";
import { ROW_ACTION_BUTTON_BOX_CLASS } from "@/components/AdvancedDataTable";
import { DateStepper } from "@/components/DateStepper";
import {
  creditLimitRuleKey,
  currentCreditLimitRuleFromRules,
  type CreditLimitRuleView,
} from "@/lib/credit/credit-limit-rules";
import { dispatchFinanceDataChanged } from "@/lib/client/refresh";
import { useI18n } from "@/lib/i18n";
import { todayDateLocalYmd } from "@/lib/date-utils";
import { formatAmountDraft, formatMoneyYuan } from "@/lib/format";

type CreditCardCreditLimitRulesTableProps = {
  accountId: string;
  /** 额度变更记录（按生效日期的历史序列），由宿主持有；改动经 onRulesChanged 回传。 */
  rules: CreditLimitRuleView[];
  onRulesChanged: (rules: CreditLimitRuleView[]) => void;
  /** 首次加载中：显示加载行，避免先闪一下「暂无记录」。 */
  loading?: boolean;
};

/**
 * 信用卡额度变更历史（可内嵌）：银行调整额度时按生效日期记一条，
 * 增删改即存（/api/v1/bill/credit-limit-rules）。当前生效额度取生效日期
 * 不晚于当天的最新一条，账户编辑弹窗不再单独保留额度输入框。
 */
export function CreditCardCreditLimitRulesTable({
  accountId,
  rules,
  onRulesChanged,
  loading = false,
}: CreditCardCreditLimitRulesTableProps) {
  const router = useRouter();
  const { t } = useI18n();
  const activeRule = currentCreditLimitRuleFromRules(rules);

  function amountText(value: number | null | undefined) {
    return value == null ? t("creditBill.creditLimitRuleNoLimit") : formatMoneyYuan(value);
  }

  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [form, setForm] = useState({ effectiveDate: "", creditLimit: "" });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const resetEditor = () => {
    setEditingKey(null);
    setForm({ effectiveDate: "", creditLimit: "" });
    setError("");
  };

  const applyResponse = (data: { rules?: CreditLimitRuleView[] } | null | undefined) => {
    if (Array.isArray(data?.rules)) {
      onRulesChanged(data.rules);
      dispatchFinanceDataChanged({ reason: "credit-limit-rule", accountIds: [accountId] });
      router.refresh();
      return true;
    }
    return false;
  };

  function parseFormAmount(): { ok: true; value: number | null } | { ok: false } {
    const raw = form.creditLimit.replace(/,/g, "").trim();
    if (!raw) return { ok: true, value: null };
    const amount = Number(raw);
    if (!Number.isFinite(amount) || amount < 0) return { ok: false };
    return { ok: true, value: Math.round((amount + Number.EPSILON) * 100) / 100 };
  }

  async function saveRule(mode: "create" | "edit") {
    if (!accountId || saving) return;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(form.effectiveDate.trim())) {
      setError(t("creditBill.creditLimitRuleInvalidDate"));
      return;
    }
    const parsed = parseFormAmount();
    if (!parsed.ok) {
      setError(t("creditBill.creditLimitRuleInvalidAmount"));
      return;
    }
    setSaving(true);
    setError("");
    try {
      const originalRule = mode === "edit" && editingKey
        ? rules.find((rule) => creditLimitRuleKey(rule) === editingKey)
        : undefined;
      const original = originalRule?.effectiveDate;
      const response = await fetch("/api/v1/bill/credit-limit-rules", {
        method: original ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accountId,
          effectiveDate: form.effectiveDate.trim(),
          creditLimit: parsed.value,
          ...(original ? { originalEffectiveDate: original } : {}),
        }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data?.ok) {
        setError(data?.error || t("creditBill.creditLimitRuleSaveFailed"));
        return;
      }
      if (applyResponse(data.data)) resetEditor();
    } catch {
      setError(t("creditBill.creditLimitRuleSaveFailed"));
    } finally {
      setSaving(false);
    }
  }

  async function deleteRule(rule: CreditLimitRuleView) {
    if (!accountId || saving) return;
    if (!window.confirm(t("creditBill.creditLimitRuleDeleteConfirm", {
      date: rule.effectiveDate,
      amount: amountText(rule.creditLimit),
    }))) return;
    setSaving(true);
    setError("");
    try {
      const response = await fetch("/api/v1/bill/credit-limit-rules", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId, ruleId: rule.id, effectiveDate: rule.effectiveDate }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data?.ok) {
        setError(data?.error || t("creditBill.creditLimitRuleDeleteFailed"));
        return;
      }
      applyResponse(data.data);
      if (editingKey === creditLimitRuleKey(rule)) resetEditor();
    } catch {
      setError(t("creditBill.creditLimitRuleDeleteFailed"));
    } finally {
      setSaving(false);
    }
  }

  const startEditingRule = (rule: CreditLimitRuleView) => {
    setEditingKey(creditLimitRuleKey(rule));
    setForm({
      effectiveDate: rule.effectiveDate,
      creditLimit: formatAmountDraft(rule.creditLimit),
    });
    setError("");
  };

  const amountInput = (
    <input
      value={form.creditLimit}
      onChange={(event) => setForm((current) => ({ ...current, creditLimit: event.target.value }))}
      inputMode="decimal"
      placeholder={t("creditBill.creditLimitRuleAmountPlaceholder")}
      className="form-input w-full text-right"
    />
  );

  const actionsCell = (mode: "create" | "edit") => (
    <div className="inline-flex items-center gap-1.5">
      <button
        type="button"
        onClick={() => void saveRule(mode)}
        disabled={saving}
        className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-slate-200 bg-white text-emerald-600 hover:bg-emerald-50 disabled:cursor-not-allowed disabled:opacity-50`}
        title={t("common.save")}
        aria-label={t("common.save")}
      >
        <Check className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        onClick={resetEditor}
        disabled={saving}
        className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-slate-200 bg-white text-slate-500 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50`}
        title={t("common.cancel")}
        aria-label={t("common.cancel")}
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );

  return (
    <>
      <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
        <div className="flex items-center justify-between gap-2 border-b border-slate-100 px-3 py-2">
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="shrink-0 text-xs font-medium text-slate-500">{t("creditBill.creditLimitRuleSectionTitle")}</span>
            {activeRule ? (
              <span className="truncate text-[11px] tabular-nums text-slate-400">
                {t("creditBill.creditLimitRuleCurrent", { amount: amountText(activeRule.creditLimit) })}
              </span>
            ) : null}
          </span>
          <button
            type="button"
            onClick={() => {
              setEditingKey("new");
              setForm({
                effectiveDate: todayDateLocalYmd(),
                creditLimit: formatAmountDraft(activeRule?.creditLimit ?? null),
              });
              setError("");
            }}
            disabled={saving || editingKey !== null}
            className="secondary-button inline-flex h-7 shrink-0 items-center gap-1 px-2 text-xs disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" />
            {t("creditBill.creditLimitRuleAdd")}
          </button>
        </div>
        <div className="max-h-[260px] overflow-auto">
          <table className="w-full min-w-[470px] table-fixed text-sm">
            <thead className="sticky top-0 bg-slate-50 text-xs font-medium text-slate-500 shadow-[0_1px_0_0_#e2e8f0]">
              <tr>
                <th className="w-[26%] px-3 py-2 text-left">{t("creditBill.creditLimitRuleDate")}</th>
                <th className="w-[56%] px-2 py-2 text-right">{t("creditBill.creditLimitRuleAmount")}</th>
                <th className="w-[18%] px-2 py-2 text-right">{t("creditBill.creditLimitRuleActions")}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading && rules.length === 0 ? (
                <tr>
                  <td colSpan={3} className="px-3 py-8 text-center text-sm text-slate-400">{t("common.loading")}</td>
                </tr>
              ) : rules.length === 0 && editingKey !== "new" ? (
                <tr>
                  <td colSpan={3} className="px-3 py-8 text-center text-sm text-slate-500">{t("creditBill.creditLimitRuleEmpty")}</td>
                </tr>
              ) : null}
              {rules.map((rule) => (
                editingKey === creditLimitRuleKey(rule) ? (
                  <tr key={creditLimitRuleKey(rule)} className="bg-amber-50/50">
                    <td className="px-3 py-2 align-middle">
                      <DateStepper
                        value={form.effectiveDate}
                        onChange={(value) => setForm((current) => ({ ...current, effectiveDate: value }))}
                        disabled={rule.isInitial}
                      />
                    </td>
                    <td className="px-2 py-2 text-right align-middle">{amountInput}</td>
                    <td className="px-2 py-2 text-right align-middle">{actionsCell("edit")}</td>
                  </tr>
                ) : (
                  <tr key={creditLimitRuleKey(rule)} className={rule.isInitial ? "bg-blue-50/50" : "bg-white"}>
                    <td className="px-3 py-2 align-middle">
                      <span className="tabular-nums text-slate-700">{rule.effectiveDate}</span>
                    </td>
                    <td className="px-2 py-2 text-right align-middle tabular-nums text-slate-700">
                      {rule.creditLimit == null ? (
                        <span className="text-slate-400">{amountText(null)}</span>
                      ) : (
                        <span>{amountText(rule.creditLimit)}</span>
                      )}
                    </td>
                    <td className="px-2 py-2 text-right align-middle">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => startEditingRule(rule)}
                          disabled={saving}
                          className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-slate-200 bg-white text-slate-600 hover:bg-slate-50 hover:text-blue-600 disabled:cursor-not-allowed disabled:opacity-50`}
                          title={t("common.edit")}
                          aria-label={t("creditBill.creditLimitRuleEdit")}
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => void deleteRule(rule)}
                          disabled={saving || rule.isInitial}
                          className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-slate-200 bg-white text-rose-600 hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-50`}
                          title={rule.isInitial ? t("creditBill.creditLimitRuleDeleteInitialHint") : t("common.delete")}
                          aria-label={t("creditBill.creditLimitRuleDelete")}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                )
              ))}
              {editingKey === "new" ? (
                <tr className="bg-amber-50/50">
                  <td className="px-3 py-2 align-middle">
                    <DateStepper
                      value={form.effectiveDate}
                      onChange={(value) => setForm((current) => ({ ...current, effectiveDate: value }))}
                    />
                  </td>
                  <td className="px-2 py-2 text-right align-middle">{amountInput}</td>
                  <td className="px-2 py-2 text-right align-middle">{actionsCell("create")}</td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </div>
      {error ? <div className="text-xs text-red-600">{error}</div> : null}
      <div className="text-xs leading-5 text-slate-500">{t("creditBill.creditLimitRuleHint")}</div>
    </>
  );
}
