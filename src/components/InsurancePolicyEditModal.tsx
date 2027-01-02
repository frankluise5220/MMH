"use client";
import { X } from "lucide-react";
import { ModalLayer } from "@/components/ModalLayer";

import { useEffect, useState } from "react";
import { DateStepper } from "./DateStepper";
import { CalcInput } from "./CalcInput";
import { useI18n } from "@/lib/i18n";

type InsurancePolicyEditValue = {
  id: string;
  /** active / matured / surrendered / lapsed；失效保单在「失效保单」页签里查看。 */
  status: string;
  policyNo: string;
  effectiveDate: string;
  policyholderPersonId: string;
  insuredPersonId: string;
  paymentTermYears: string;
  coverageAmount: string;
};

type InsurancePolicyEditMeta = {
  name?: string | null;
  institutionName?: string | null;
  ownerName?: string | null;
};

export function InsurancePolicyEditModal({
  open,
  saving,
  value,
  meta,
  familyMemberOptions,
  onClose,
  onChange,
  onSaved,
}: {
  open: boolean;
  saving: boolean;
  value: InsurancePolicyEditValue | null;
  meta: InsurancePolicyEditMeta | null;
  familyMemberOptions?: Array<{ id: string; label: string }>;
  onClose: () => void;
  onChange?: (next: InsurancePolicyEditValue | null) => void;
  onSaved: (next: InsurancePolicyEditValue) => Promise<void>;
}) {
  const [draft, setDraft] = useState<InsurancePolicyEditValue | null>(value);
  const { t } = useI18n();

  useEffect(() => {
    setDraft(value);
  }, [value]);

  if (!open || !draft || !meta) return null;

  return (
    <ModalLayer className="app-modal-backdrop">
      <div className="app-modal-panel modal-width-form">
        <div className="modal-header">
          <div className="text-sm font-semibold text-slate-800">{t("insurancePolicy.editTitle")}</div>
          <button title={t("table.close")} aria-label={t("table.close")} type="button" onClick={onClose} className="secondary-button inline-flex h-8 w-8 shrink-0 items-center justify-center px-0">
            <X className="h-4 w-4" />
          </button>
        </div>

        <form
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void onSaved(draft);
          }}
        >
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
            <div className="rounded-lg bg-slate-50/70 px-3 py-2 text-[11px] leading-5 text-slate-500">
              {[
                meta.name ? t("insurancePolicy.policyLine", { name: meta.name }) : "",
                meta.institutionName ? t("insurancePolicy.institutionLine", { name: meta.institutionName }) : "",
                meta.ownerName ? t("insurancePolicy.currentOwnerLine", { name: meta.ownerName }) : "",
              ]
                .filter(Boolean)
                .join("  ")}
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <div className="form-label">{t("insurancePolicy.effectiveDate")}</div>
                <DateStepper
                  value={draft.effectiveDate}
                  onChange={(value) => {
                    const next = { ...draft, effectiveDate: value };
                    setDraft(next);
                    onChange?.(next);
                  }}
                  className="form-input"
                />
              </div>
              <div className="space-y-1">
                <div className="form-label">{t("insuranceShell.colPolicyNo")}</div>
                <input
                  value={draft.policyNo}
                  onChange={(event) => {
                    const next = { ...draft, policyNo: event.target.value };
                    setDraft(next);
                    onChange?.(next);
                  }}
                  className="form-input"
                  placeholder={t("insurancePolicy.optional")}
                />
              </div>
              <div className="space-y-1">
                <div className="form-label">{t("insuranceShell.colPolicyholder")}</div>
                <select
                  value={draft.policyholderPersonId}
                  onChange={(event) => {
                    const next = { ...draft, policyholderPersonId: event.target.value };
                    setDraft(next);
                    onChange?.(next);
                  }}
                  className="form-input"
                >
                  <option value="">{t("txForm.selectPlaceholder")}</option>
                  {(familyMemberOptions ?? []).map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1">
                <div className="form-label">{t("insuranceShell.colInsured")}</div>
                <select
                  value={draft.insuredPersonId}
                  onChange={(event) => {
                    const next = { ...draft, insuredPersonId: event.target.value };
                    setDraft(next);
                    onChange?.(next);
                  }}
                  className="form-input"
                >
                  <option value="">{t("txForm.selectPlaceholder")}</option>
                  {(familyMemberOptions ?? []).map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1">
                <div className="form-label">{t("insuranceShell.colPaymentTerm")}</div>
                <input
                  value={draft.paymentTermYears}
                  onChange={(event) => {
                    const next = { ...draft, paymentTermYears: event.target.value };
                    setDraft(next);
                    onChange?.(next);
                  }}
                  className="form-input"
                  placeholder={t("insurancePolicy.termYearsPlaceholder")}
                />
              </div>
              <div className="space-y-1">
                <div className="form-label">{t("insuranceOverview.totalCoverage")}</div>
                <CalcInput
                  value={draft.coverageAmount}
                  onChange={(value) => {
                    const next = { ...draft, coverageAmount: value };
                    setDraft(next);
                    onChange?.(next);
                  }}
                  label={t("insuranceOverview.totalCoverage")}
                  placeholder={t("insurancePolicy.coveragePlaceholder")}
                  precision={2}
                />
              </div>
              <div className="space-y-1">
                <div className="form-label">{t("insuranceShell.colStatus")}</div>
                <select
                  value={draft.status}
                  onChange={(event) => {
                    const next = { ...draft, status: event.target.value };
                    setDraft(next);
                    onChange?.(next);
                  }}
                  className="form-input"
                >
                  <option value="active">{t("insuranceShell.status.active")}</option>
                  <option value="matured">{t("insuranceShell.status.matured")}</option>
                  <option value="surrendered">{t("insuranceShell.status.surrendered")}</option>
                  <option value="lapsed">{t("insuranceShell.status.lapsed")}</option>
                </select>
              </div>
            </div>
          </div>

          <div className="shrink-0 border-t border-slate-100 bg-white/95 px-4 py-3">
            <div className="flex items-center justify-end gap-2">
              <button
                type="submit"
                disabled={saving}
                className="primary-button h-9 px-4 text-white disabled:opacity-50"
              >
                {saving ? t("insurancePolicy.saving") : t("common.save")}
              </button>
            </div>
          </div>
        </form>
      </div>
    </ModalLayer>
  );
}

export type { InsurancePolicyEditMeta, InsurancePolicyEditValue };
