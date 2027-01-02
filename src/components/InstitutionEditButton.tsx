"use client";
import { ModalLayer } from "@/components/ModalLayer";

import { X } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";
import { SettingsActionButton } from "@/components/settings/SettingsPageScaffold";
import { notifySettingsDataChanged } from "@/lib/client/settingsCache";
import { INSTITUTION_TYPE_VALUES, institutionTypeLabel } from "@/lib/account-kinds";
import { useI18n } from "@/lib/i18n";

// Derive institution types from the complete account-kinds table so new types
// appear in the edit dropdown automatically; do not duplicate the union here.
type InstitutionType = (typeof INSTITUTION_TYPE_VALUES)[number];


export function InstitutionEditButton({
  institution,
  action,
  title,
  nameLabel,
  allowedTypes,
  showReimbursementToggle = false,
  onSaved,
  trigger,
}: {
  institution: { id: string; name: string; shortName?: string | null; type: string | null; isReimbursable?: boolean | null };
  action: (formData: FormData) => void | { ok?: boolean; error?: string } | Promise<void | { ok?: boolean; error?: string }>;
  title?: string;
  nameLabel?: string;
  allowedTypes?: string[];
  /** Counterparty-only: render the reimbursable switch that gates reimbursement entry points. */
  showReimbursementToggle?: boolean;
  onSaved?: () => void;
  /** 自定义触发元素（如表格里的名称链接）；不传时仍渲染原来的编辑图标按钮。 */
  trigger?: (open: () => void) => ReactNode;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(institution.name);
  const [shortName, setShortName] = useState(institution.shortName ?? "");
  const [type, setType] = useState<InstitutionType>((institution.type as InstitutionType) ?? "other");
  const [reimbursable, setReimbursable] = useState<boolean>(institution.isReimbursable === true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (saving || !name.trim()) return;
    setSaving(true);
    const fd = new FormData();
    fd.set("institutionId", institution.id);
    fd.set("name", name.trim());
    fd.set("shortName", shortName.trim());
    fd.set("type", type);
    if (showReimbursementToggle) fd.set("isReimbursable", reimbursable ? "1" : "0");
    try {
      setError("");
      const result = await action(fd);
      if (typeof result === "object" && result && result.ok === false) {
        setError(result.error ?? t("institutionEdit.saveFailed"));
        return;
      }
      setOpen(false);
      onSaved?.();
      void notifySettingsDataChanged({ scope: "accounts", reason: "institution:save", prefetch: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : t("institutionEdit.saveFailed"));
    } finally {
      setSaving(false);
    }
  }

  const openEdit = () => {
    setName(institution.name);
    setShortName(institution.shortName ?? "");
    const initialType = (institution.type as InstitutionType) ?? "other";
    setType((allowedTypes?.includes(initialType) ? initialType : allowedTypes?.[0] ?? "other") as InstitutionType);
    setReimbursable(institution.isReimbursable === true);
    setError("");
    setOpen(true);
  };

  return (
    <>
      {trigger ? trigger(openEdit) : (
        <SettingsActionButton
          label={title ?? t("settings.counterparties.editTitle")}
          variant="edit"
          onClick={openEdit}
        />
      )}

      {open && (
        <ModalLayer className="fixed inset-0 flex items-center justify-center bg-black/35 p-4">
          <div className="flex max-h-[calc(100dvh-2rem)] modal-width-compact flex-col rounded-xl border border-slate-200 bg-white shadow-lg overflow-hidden">
            <div className="flex shrink-0 items-center justify-between border-b border-slate-200 bg-slate-50 px-4 py-3">
              <div className="text-sm font-semibold text-slate-800">{title ?? t("settings.counterparties.editTitle")}</div>
              <button type="button" onClick={() => setOpen(false)}
                className="secondary-button inline-flex h-8 w-8 shrink-0 items-center justify-center px-0"
                title={t("table.close")}
                aria-label={t("table.close")}>
                <X className="h-4 w-4" />
              </button>
            </div>
            <form className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4" onSubmit={onSubmit}>
              <div className="space-y-1">
                <div className="text-xs font-medium text-slate-600">{nameLabel ?? t("liabilitiesGuide.nameLabel")}</div>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none"
                  required
                />
              </div>
              <div className="space-y-1">
                <div className="text-xs font-medium text-slate-600">{t("institutionEdit.shortName")}</div>
                <input
                  value={shortName}
                  onChange={(e) => setShortName(e.target.value)}
                  placeholder={t("institutionEdit.shortNamePlaceholder")}
                  className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none"
                />
              </div>
              <div className="space-y-1">
                <div className="text-xs font-medium text-slate-600">{t("institutionEdit.type")}</div>
                <select
                  value={type}
                  onChange={(e) => setType(e.target.value as InstitutionType)}
                  className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none"
                >
                  {(INSTITUTION_TYPE_VALUES as readonly InstitutionType[])
                    .filter((typeKey) => !allowedTypes?.length || allowedTypes.includes(typeKey))
                    .map((typeKey) => (
                    <option key={typeKey} value={typeKey}>{institutionTypeLabel(typeKey, t)}</option>
                  ))}
                </select>
              </div>
              {showReimbursementToggle ? (
                <div className="space-y-1">
                  <div className="text-xs font-medium text-slate-600">{t("institutionEdit.reimbursable")}</div>
                  <select
                    value={reimbursable ? "1" : "0"}
                    onChange={(e) => setReimbursable(e.target.value === "1")}
                    className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none"
                  >
                    <option value="1">{t("settings.counterparties.reimbursableYes")}</option>
                    <option value="0">{t("settings.counterparties.reimbursableNo")}</option>
                  </select>
                  <div className="text-xs text-slate-500">{t("institutionEdit.reimbursableHint")}</div>
                </div>
              ) : null}
              {error && <div className="text-xs text-red-600">{error}</div>}
              <div className="flex justify-end">
                <button type="submit" disabled={saving}
                  className="h-9 px-4 rounded-md bg-blue-600 text-white text-sm hover:bg-blue-700 disabled:opacity-50">
                  {saving ? t("institutionEdit.saving") : t("common.save")}
                </button>
              </div>
            </form>
          </div>
        </ModalLayer>
      )}
    </>
  );
}
