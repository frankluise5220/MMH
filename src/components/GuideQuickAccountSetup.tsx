"use client";

import { toggleSelection } from "@/lib/filter-selection";
import { useEffect, useMemo, useRef, useState } from "react";
import { Check, CheckCircle2, Loader2, Pencil, Trash2 } from "lucide-react";
import { AccountEditDialog } from "@/components/accounts/AccountEditDialog";
import { InstitutionEditButton } from "@/components/InstitutionEditButton";
import { accountInstitutionTypeIsAllowed } from "@/lib/account-institution-rules";
import { supplementalAccountTail } from "@/lib/account-display";
import { COUNTERPARTY_TYPE_VALUES, institutionTypeLabel, isSettlementCounterpartyType } from "@/lib/account-kinds";
import { dispatchFinanceDataChanged } from "@/lib/client/refresh";
import {
  notifySettingsDataChanged,
  type SettingsCounterparty,
  type SettingsInstitution,
} from "@/lib/client/settingsCache";
import { useI18n } from "@/lib/i18n";

export type GuideAccountRow = {
  id: string;
  name: string;
  kind: string;
  investProductType?: string | null;
  groupId?: string | null;
  institutionId?: string | null;
  counterpartyId?: string | null;
  numberMasked?: string | null;
  isPlaceholder?: boolean;
};

type MatrixKind = "cash" | "bank_debit" | "bank_credit" | "ewallet" | "settlement" | "insurance" | "stock";

const MATRIX_KINDS: MatrixKind[] = [
  "cash",
  "bank_debit",
  "bank_credit",
  "ewallet",
  "settlement",
  "insurance",
  "stock",
];

type CellDescriptor = {
  key: string;
  kind: MatrixKind;
  institution?: SettingsInstitution;
  counterparty?: SettingsCounterparty;
};

function accountKindOf(kind: MatrixKind) {
  return kind === "stock" ? "investment" : kind;
}

function investProductTypeOf(kind: MatrixKind) {
  return kind === "stock" ? "stock" : undefined;
}

function kindAllowedForInstitution(kind: MatrixKind, institutionType: string | null | undefined) {
  if (kind === "cash" || kind === "settlement") return false;
  return accountInstitutionTypeIsAllowed(accountKindOf(kind), investProductTypeOf(kind), institutionType ?? "");
}

export function GuideQuickAccountSetup({
  ownerGroupId,
  accounts,
  institutions,
  institutionDirectory,
  counterparties,
  groups,
  onCreated,
}: {
  ownerGroupId: string;
  accounts: GuideAccountRow[];
  institutions: SettingsInstitution[];
  institutionDirectory?: SettingsInstitution[];
  counterparties: SettingsCounterparty[];
  groups?: Array<{ id: string; name: string }>;
  onCreated?: () => void | Promise<void>;
}) {
  const { t } = useI18n();
  const [selectedCells, setSelectedCells] = useState<string[]>([]);
  const [rowNames, setRowNames] = useState<Record<string, string>>({});
  const [rowNumbers, setRowNumbers] = useState<Record<string, string>>({});
  const [editingAccountId, setEditingAccountId] = useState<string | null>(null);
  const [deletingAccountId, setDeletingAccountId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const defaultsInitializedRef = useRef(false);

  function matrixKindLabel(kind: MatrixKind) {
    return kind === "stock" ? t("firstUseGuide.page.kind.stock") : t(`account.kind.${kind}`);
  }

  function ewalletSpecialName(institution: SettingsInstitution) {
    const name = institution.name.trim();
    if (name === "支付宝") return t("firstUseGuide.quick.alipayBalance");
    if (name === "微信" || name === "微信支付") return t("firstUseGuide.quick.wechatChange");
    return "";
  }

  const cashCell = useMemo<CellDescriptor>(() => ({ key: "cash|cash", kind: "cash" }), []);

  const institutionCells = useMemo(() => {
    const map = new Map<string, CellDescriptor>();
    for (const institution of institutions) {
      for (const kind of MATRIX_KINDS) {
        if (!kindAllowedForInstitution(kind, institution.type)) continue;
        map.set(`inst:${institution.id}|${kind}`, {
          key: `inst:${institution.id}|${kind}`,
          kind,
          institution,
        });
      }
    }
    return map;
  }, [institutions]);

  useEffect(() => {
    if (defaultsInitializedRef.current) return;
    if (institutions.length === 0) return;
    defaultsInitializedRef.current = true;
    const defaults = [cashCell.key];
    for (const institution of institutions) {
      const name = institution.name.trim();
      if ((name === "支付宝" || name === "微信" || name === "微信支付") && kindAllowedForInstitution("ewallet", institution.type)) {
        defaults.push(`inst:${institution.id}|ewallet`);
      }
    }
    setSelectedCells((prev) => {
      const next = [...prev];
      for (const key of defaults) {
        if (!next.includes(key)) next.push(key);
      }
      return next;
    });
  }, [cashCell, institutions]);

  const settlementCounterparties = useMemo(
    () => counterparties.filter((item) => isSettlementCounterpartyType(item.type)),
    [counterparties],
  );

  const counterpartyCells = useMemo(() => {
    const map = new Map<string, CellDescriptor>();
    for (const counterparty of settlementCounterparties) {
      map.set(`cp:${counterparty.id}|settlement`, {
        key: `cp:${counterparty.id}|settlement`,
        kind: "settlement",
        counterparty,
      });
    }
    return map;
  }, [settlementCounterparties]);

  const previewRows = useMemo(() => {
    const rows: CellDescriptor[] = [];
    for (const key of selectedCells) {
      const descriptor = key === cashCell.key
        ? cashCell
        : institutionCells.get(key) ?? counterpartyCells.get(key);
      if (descriptor) rows.push(descriptor);
    }
    return rows;
  }, [cashCell, counterpartyCells, institutionCells, selectedCells]);

  const memberAccounts = useMemo(
    () => accounts.filter((account) => account.groupId === ownerGroupId && !account.isPlaceholder)
      .map(account => ({ ...account, displayTail: supplementalAccountTail(account.name, account.numberMasked) })),
    [accounts, ownerGroupId],
  );

  const essentialDeleteBlockedIds = useMemo(() => {
    const counts = new Map<string, number>();
    for (const account of accounts) {
      if (account.isPlaceholder) continue;
      counts.set(account.kind, (counts.get(account.kind) ?? 0) + 1);
    }
    const blocked = new Set<string>();
    for (const account of accounts) {
      if (account.isPlaceholder) continue;
      if ((account.kind === "cash" || account.kind === "bank_debit") && (counts.get(account.kind) ?? 0) <= 1) {
        blocked.add(account.id);
      }
    }
    return blocked;
  }, [accounts]);

  async function handleDeleteAccount(account: GuideAccountRow) {
    if (deletingAccountId) return;
    setMessage("");
    setError("");
    setDeletingAccountId(account.id);
    try {
      const res = await fetch(`/api/v1/accounts?id=${encodeURIComponent(account.id)}`, { method: "DELETE" }).catch(() => null);
      if (!res) throw new Error(t("firstUseGuide.quick.networkError"));
      const data = await res.json().catch(() => ({ ok: false })) as { ok?: boolean; code?: string; error?: string };
      if (!data.ok) {
        if (data.code === "LAST_CASH_ACCOUNT_DELETE_BLOCKED") throw new Error(t("settings.accounts.deleteLastCashBlocked"));
        if (data.code === "LAST_DEBIT_ACCOUNT_DELETE_BLOCKED") throw new Error(t("settings.accounts.deleteLastDebitBlocked"));
        if (data.code === "PASSWORD_REQUIRED_FOR_DELETE") throw new Error(t("firstUseGuide.page.accountHasRecords"));
        throw new Error(data.error || t("firstUseGuide.quick.deleteFailedGeneric"));
      }
      await notifySettingsDataChanged({ scope: "accounts", reason: "guide-delete-account" });
      dispatchFinanceDataChanged({ reason: "guide-delete-account", balanceChanged: true });
      setMessage(t("firstUseGuide.page.accountDeleted", { name: account.name }));
      await onCreated?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("firstUseGuide.quick.deleteFailedGeneric"));
    } finally {
      setDeletingAccountId(null);
    }
  }

  function toggleCell(key: string) {
    setSelectedCells((prev) => (toggleSelection(prev, key)));
  }

  function baseName(descriptor: CellDescriptor) {
    if (descriptor.counterparty) return `${descriptor.counterparty.name}${matrixKindLabel(descriptor.kind)}`;
    if (descriptor.institution) return `${descriptor.institution.name}${matrixKindLabel(descriptor.kind)}`;
    return matrixKindLabel(descriptor.kind);
  }

  function defaultName(descriptor: CellDescriptor) {
    if (descriptor.kind === "ewallet" && descriptor.institution) {
      const special = ewalletSpecialName(descriptor.institution);
      if (special) return special;
    }
    return baseName(descriptor);
  }

  function accountLabel(account: GuideAccountRow) {
    if (account.kind === "investment" && account.investProductType === "stock") return matrixKindLabel("stock");
    return t(`account.kind.${account.kind}`);
  }

  function accountOwnerName(account: GuideAccountRow) {
    if (account.groupId) {
      const matched = groups?.find((group) => group.id === account.groupId);
      if (matched?.name) return matched.name;
    }
    return groups?.find((group) => group.id === ownerGroupId)?.name ?? "";
  }

  function accountInstitutionName(account: GuideAccountRow) {
    if (account.kind === "cash") return "";
    if (account.counterpartyId) {
      const matched = counterparties.find((item) => item.id === account.counterpartyId);
      if (matched?.name) return matched.name;
    }
    if (account.institutionId) {
      const matched = (institutionDirectory ?? institutions).find((item) => item.id === account.institutionId);
      if (matched?.name) return matched.name;
    }
    return "";
  }

  const EDITABLE_INSTITUTION_TYPES = ["payment", "bank", "brokerage", "insurance", "fund_company", "other"];

  function ownerGroupFor(account: GuideAccountRow) {
    const gid = account.groupId ?? ownerGroupId;
    return groups?.find((group) => group.id === gid) ?? null;
  }

  function ownerMemberFor(group: { id: string; name: string }) {
    const linkedId = (group as { id: string; name: string; institutionId?: string | null }).institutionId;
    const list = institutionDirectory ?? institutions;
    if (linkedId) return list.find((item) => item.id === linkedId) ?? null;
    return list.find((item) => item.type === "family_member" && item.name.trim() === group.name.trim()) ?? null;
  }

  function institutionEntityFor(account: GuideAccountRow) {
    if (account.counterpartyId) {
      const matched = counterparties.find((item) => item.id === account.counterpartyId);
      if (matched) return { kind: "counterparty" as const, item: matched };
    }
    if (account.institutionId) {
      const matched = (institutionDirectory ?? institutions).find((item) => item.id === account.institutionId);
      if (matched) return { kind: "institution" as const, item: matched };
    }
    return null;
  }

  async function readSaveResult(res: Response | null) {
    if (!res) return { ok: false, error: t("firstUseGuide.quick.networkError") };
    const data = await res.json().catch(() => ({ ok: false })) as { ok?: boolean; error?: string };
    if (!data.ok) return { ok: false, error: data.error || t("firstUseGuide.page.saveFailed") };
    return { ok: true };
  }

  async function saveInstitution(fd: FormData) {
    const res = await fetch("/api/v1/institution", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: fd.get("institutionId"),
        name: fd.get("name"),
        shortName: fd.get("shortName"),
        type: fd.get("type"),
      }),
    }).catch(() => null);
    const result = await readSaveResult(res);
    if (result.ok) void onCreated?.();
    return result;
  }

  async function saveCounterparty(fd: FormData) {
    const res = await fetch("/api/v1/counterparty", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: fd.get("institutionId"),
        name: fd.get("name"),
        shortName: fd.get("shortName"),
        type: fd.get("type"),
        isReimbursable: fd.get("isReimbursable") === "1",
      }),
    }).catch(() => null);
    const result = await readSaveResult(res);
    if (result.ok) void onCreated?.();
    return result;
  }

  async function saveOwnerGroup(groupId: string, fd: FormData) {
    const res = await fetch("/api/v1/account-group", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: groupId,
        name: fd.get("name"),
        shortName: fd.get("shortName"),
      }),
    }).catch(() => null);
    const result = await readSaveResult(res);
    if (result.ok) void onCreated?.();
    return result;
  }

  function renderOwnerCell(account: GuideAccountRow) {
    const group = ownerGroupFor(account);
    if (!group) {
      return <span className="block max-w-[120px] truncate">{accountOwnerName(account) || "—"}</span>;
    }
    const member = ownerMemberFor(group);
    return (
      <InstitutionEditButton
        institution={member
          ? { id: member.id, name: member.name, shortName: member.shortName, type: "family_member" }
          : { id: group.id, name: group.name, type: "family_member" }}
        action={(fd) => saveOwnerGroup(group.id, fd)}
        title={t("settings.familyMembers.editTitle")}
        nameLabel={t("settings.familyMembers.nameLabel")}
        allowedTypes={["family_member"]}
        trigger={(open) => (
          <button
            type="button"
            onClick={open}
            className="block max-w-[120px] truncate text-left underline decoration-dashed decoration-slate-300 underline-offset-2 hover:text-blue-700 hover:decoration-slate-500"
          >
            {group.name || "—"}
          </button>
        )}
      />
    );
  }

  function renderInstitutionCell(account: GuideAccountRow) {
    const entity = institutionEntityFor(account);
    if (!entity) {
      return <span className="block max-w-[160px] truncate">{accountInstitutionName(account) || "—"}</span>;
    }
    if (entity.kind === "counterparty") {
      const cp = entity.item;
      return (
        <InstitutionEditButton
          institution={{ id: cp.id, name: cp.name, shortName: cp.shortName, type: cp.type ?? "person", isReimbursable: cp.isReimbursable }}
          action={saveCounterparty}
          title={t("settings.counterparties.editTitle")}
          nameLabel={t("settings.counterparties.nameLabel")}
          allowedTypes={[...COUNTERPARTY_TYPE_VALUES]}
          showReimbursementToggle
          trigger={(open) => (
            <button
              type="button"
              onClick={open}
              className="block max-w-[160px] truncate text-left underline decoration-dashed decoration-slate-300 underline-offset-2 hover:text-blue-700 hover:decoration-slate-500"
            >
              {cp.name || "—"}
            </button>
          )}
        />
      );
    }
    const inst = entity.item;
    return (
      <InstitutionEditButton
        institution={{ id: inst.id, name: inst.name, shortName: inst.shortName, type: inst.type ?? null }}
        action={saveInstitution}
        title={t("settings.institutions.editTitle")}
        nameLabel={t("settings.institutions.nameLabel")}
        allowedTypes={EDITABLE_INSTITUTION_TYPES}
        trigger={(open) => (
          <button
            type="button"
            onClick={open}
            className="block max-w-[160px] truncate text-left underline decoration-dashed decoration-slate-300 underline-offset-2 hover:text-blue-700 hover:decoration-slate-500"
          >
            {inst.name || "—"}
          </button>
        )}
      />
    );
  }

  async function handleCreate() {
    setMessage("");
    setError("");
    if (previewRows.length === 0) {
      setError(t("firstUseGuide.quick.selectKindRequired"));
      return;
    }
    if (!ownerGroupId) {
      setError(t("firstUseGuide.quick.selectOwnerRequired"));
      return;
    }

    setSubmitting(true);
    try {
      let created = 0;
      let skipped = 0;
      const createdRows: GuideAccountRow[] = [];
      for (const row of previewRows) {
        const kind = accountKindOf(row.kind);
        const investProductType = investProductTypeOf(row.kind) ?? null;
        const name = (rowNames[row.key] ?? "").trim() || defaultName(row);
        const institutionId = row.institution?.id ?? null;
        const counterpartyId = row.counterparty?.id ?? null;
        const supportsNumber = row.kind === "bank_debit" || row.kind === "bank_credit";
        const numberMasked = supportsNumber ? (rowNumbers[row.key] ?? "").trim() || null : null;
        const exists = [...accounts, ...createdRows].some((account) =>
          account.kind === kind
          && account.name.trim() === name
          && (institutionId ? account.institutionId === institutionId : !account.institutionId)
          && (counterpartyId ? account.counterpartyId === counterpartyId : !account.counterpartyId)
          && (investProductType ? account.investProductType === investProductType : true)
          && (numberMasked ? (account.numberMasked ?? "").trim() === numberMasked : true),
        );
        if (exists) {
          skipped += 1;
          continue;
        }
        const res = await fetch("/api/v1/accounts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name,
            kind,
            groupId: ownerGroupId,
            ...(institutionId ? { institutionId } : {}),
            ...(counterpartyId ? { counterpartyId } : {}),
            ...(investProductType ? { investProductType } : {}),
            ...(numberMasked ? { numberMasked } : {}),
          }),
        }).catch(() => null);
        if (!res) throw new Error(t("firstUseGuide.quick.networkError"));
        const data = await res.json().catch(() => ({ ok: false, error: t("firstUseGuide.quick.invalidResponse") }));
        if (!data.ok) throw new Error(data.error || t("firstUseGuide.quick.createFailedGeneric"));
        const createdAccount = data.account as GuideAccountRow;
        createdRows.push({
          ...createdAccount,
          kind,
          investProductType,
          groupId: ownerGroupId,
          institutionId,
          counterpartyId,
          numberMasked,
        });
        created += 1;
      }
      const notifyPromise = notifySettingsDataChanged({ scope: "accounts", reason: "guide-quick-add-accounts" }).catch(() => null);
      dispatchFinanceDataChanged({ reason: "guide-quick-add-accounts" });
      setMessage(
        skipped > 0
          ? t("firstUseGuide.quick.createdWithSkipped", { created, skipped })
          : t("firstUseGuide.quick.created", { created }),
      );
      if (createdRows.length > 0) {
        setSelectedCells([]);
        setRowNames({});
        setRowNumbers({});
        await onCreated?.();
      }
      await notifyPromise;
    } catch (err) {
      setError(err instanceof Error ? err.message : t("firstUseGuide.quick.createFailedGeneric"));
    } finally {
      setSubmitting(false);
    }
  }

  function renderCell(descriptor: CellDescriptor | null) {
    if (!descriptor) {
      return <span className="text-slate-300">—</span>;
    }
    const checked = selectedCells.includes(descriptor.key);
    return (
      <input
        type="checkbox"
        checked={checked}
        onChange={() => toggleCell(descriptor.key)}
        aria-label={baseName(descriptor)}
        className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600"
      />
    );
  }

  return (
    <div>
      <div className="text-sm font-semibold text-slate-900">{t("firstUseGuide.quick.title")}</div>
      <div className="mt-0.5 text-xs text-slate-500">{t("firstUseGuide.quick.intro")}</div>

      <div className="mt-3 overflow-x-auto">
        <table className="w-full min-w-[560px] border-separate border-spacing-0 text-xs">
          <thead>
            <tr>
              <th className="border-b border-slate-200 px-2 py-1.5 text-left font-medium text-slate-500">
                {t("firstUseGuide.page.matrixRowHeader")}
              </th>
              {MATRIX_KINDS.map((kind) => (
                <th key={kind} className="whitespace-nowrap border-b border-slate-200 px-1.5 py-1.5 text-center font-medium text-slate-500">
                  {matrixKindLabel(kind)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr>
              <td className="border-b border-slate-100 px-2 py-1.5 text-slate-700">{matrixKindLabel("cash")}</td>
              {MATRIX_KINDS.map((kind) => (
                <td key={kind} className="border-b border-slate-100 px-1.5 py-1.5 text-center align-middle">
                  {renderCell(kind === "cash" ? cashCell : null)}
                </td>
              ))}
            </tr>
            {institutions.map((institution) => (
              <tr key={institution.id}>
                <td className="border-b border-slate-100 px-2 py-1.5 text-slate-700">
                  <span className="mr-1">{institution.name}</span>
                  <span className="text-[11px] text-slate-400">{institutionTypeLabel(institution.type, t)}</span>
                </td>
                {MATRIX_KINDS.map((kind) => (
                  <td key={kind} className="border-b border-slate-100 px-1.5 py-1.5 text-center align-middle">
                    {renderCell(institutionCells.get(`inst:${institution.id}|${kind}`) ?? null)}
                  </td>
                ))}
              </tr>
            ))}
            {settlementCounterparties.map((counterparty) => (
              <tr key={counterparty.id}>
                <td className="border-b border-slate-100 px-2 py-1.5 text-slate-700">
                  <span className="mr-1">{counterparty.name}</span>
                  <span className="text-[11px] text-slate-400">
                    {counterparty.type === "organization"
                      ? t("firstUseGuide.page.counterpartyOrganization")
                      : t("firstUseGuide.page.counterpartyPerson")}
                  </span>
                </td>
                {MATRIX_KINDS.map((kind) => (
                  <td key={kind} className="border-b border-slate-100 px-1.5 py-1.5 text-center align-middle">
                    {renderCell(kind === "settlement" ? counterpartyCells.get(`cp:${counterparty.id}|settlement`) ?? null : null)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {previewRows.length > 0 ? (
        <div className="mt-3 rounded-md border border-slate-100 bg-slate-50 px-3 py-2">
          <div className="text-xs text-slate-600">{t("firstUseGuide.quick.preview", { count: previewRows.length })}</div>
          <div className="mt-1.5 space-y-1.5">
            {previewRows.map((row) => (
              <div key={row.key} className="flex items-center gap-2">
                <span className="w-24 shrink-0 truncate text-[11px] text-slate-500" title={baseName(row)}>
                  {row.institution?.name ?? row.counterparty?.name ?? matrixKindLabel(row.kind)}
                </span>
                <input
                  value={rowNames[row.key] ?? defaultName(row)}
                  onChange={(event) => setRowNames((prev) => ({ ...prev, [row.key]: event.target.value }))}
                  placeholder={t("firstUseGuide.page.accountNamePlaceholder")}
                  className="h-8 min-w-0 flex-1 rounded-md border border-slate-200 bg-white px-2.5 text-xs outline-none focus:border-blue-300"
                />
                {row.kind === "bank_debit" || row.kind === "bank_credit" ? (
                  <input
                    value={rowNumbers[row.key] ?? ""}
                    onChange={(event) => setRowNumbers((prev) => ({ ...prev, [row.key]: event.target.value }))}
                    placeholder={t("firstUseGuide.quick.last4Placeholder")}
                    aria-label={`${t("firstUseGuide.quick.last4")} ${baseName(row)}`}
                    title={t("firstUseGuide.quick.last4")}
                    inputMode="numeric"
                    className="h-8 w-24 shrink-0 rounded-md border border-slate-200 bg-white px-2 text-xs outline-none focus:border-blue-300"
                  />
                ) : null}
              </div>
            ))}
          </div>
          <button
            type="button"
            onClick={handleCreate}
            disabled={submitting}
            className="mt-2 inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-md bg-blue-600 px-3 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300"
          >
            {submitting ? <Loader2 size={14} className="animate-spin" /> : null}
            {submitting ? t("firstUseGuide.quick.creating") : t("firstUseGuide.quick.create")}
          </button>
        </div>
      ) : null}

      <div className="mt-3">
        <div className="text-xs font-medium text-slate-700">{t("firstUseGuide.page.memberAccounts")}</div>
        {memberAccounts.length > 0 ? (
          <div className="mt-1.5 overflow-x-auto">
            <table className="w-full min-w-[480px] border-separate border-spacing-0 text-xs">
              <thead>
                <tr>
                  <th className="border-b border-slate-200 px-2 py-1.5 text-left font-medium text-slate-500">
                    {t("firstUseGuide.page.accountTableName")}
                  </th>
                  <th className="border-b border-slate-200 px-2 py-1.5 text-left font-medium text-slate-500">
                    {t("firstUseGuide.page.accountTableOwner")}
                  </th>
                  <th className="border-b border-slate-200 px-2 py-1.5 text-left font-medium text-slate-500">
                    {t("firstUseGuide.page.accountTableInstitution")}
                  </th>
                  <th className="border-b border-slate-200 px-2 py-1.5 text-left font-medium text-slate-500">
                    {t("firstUseGuide.page.accountTableType")}
                  </th>
                  <th className="border-b border-slate-200 px-2 py-1.5 text-right font-medium text-slate-500">
                    {t("firstUseGuide.page.accountTableActions")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {memberAccounts.map((account) => (
                  <tr key={account.id}>
                    <td className="border-b border-slate-100 px-2 py-1.5 text-slate-700">
                      <button
                        type="button"
                        onClick={() => setEditingAccountId(account.id)}
                        className="flex min-w-0 items-center gap-1.5 text-left"
                      >
                        <Check size={12} strokeWidth={3} className="shrink-0 text-emerald-600" />
                        <span
                          className="block max-w-[180px] truncate underline decoration-dashed decoration-slate-300 underline-offset-2 hover:decoration-slate-500"
                          title={account.name}
                        >
                          {account.name}
                        </span>
                        {account.displayTail ? (
                          <span className="shrink-0 text-[11px] text-slate-400">{account.displayTail}</span>
                        ) : null}
                      </button>
                    </td>
                    <td className="border-b border-slate-100 px-2 py-1.5 text-slate-600">
                      {renderOwnerCell(account)}
                    </td>
                    <td className="border-b border-slate-100 px-2 py-1.5 text-slate-600">
                      {renderInstitutionCell(account)}
                    </td>
                    <td className="border-b border-slate-100 px-2 py-1.5 text-slate-400">
                      <span className="block max-w-[100px] truncate">{accountLabel(account)}</span>
                    </td>
                    <td className="border-b border-slate-100 px-2 py-1.5 text-right">
                      <span className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => setEditingAccountId(account.id)}
                          aria-label={`${t("common.edit")} ${account.name}`}
                          title={t("common.edit")}
                          className="inline-flex h-6 w-6 items-center justify-center rounded text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700"
                        >
                          <Pencil size={12} />
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDeleteAccount(account)}
                          disabled={essentialDeleteBlockedIds.has(account.id) || deletingAccountId === account.id}
                          aria-label={`${t("common.delete")} ${account.name}`}
                          title={essentialDeleteBlockedIds.has(account.id)
                            ? (account.kind === "cash" ? t("settings.accounts.deleteLastCashBlocked") : t("settings.accounts.deleteLastDebitBlocked"))
                            : t("common.delete")}
                          className="inline-flex h-6 w-6 items-center justify-center rounded text-slate-400 transition-colors hover:bg-red-50 hover:text-red-600 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          {deletingAccountId === account.id ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />}
                        </button>
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="mt-1 text-xs text-slate-400">{t("firstUseGuide.page.noAccounts")}</div>
        )}
      </div>

      {message ? (
        <div className="mt-2 flex items-center gap-1.5 text-xs text-emerald-700">
          <CheckCircle2 size={14} className="shrink-0" />
          <span>{message}</span>
        </div>
      ) : null}
      {error ? <div className="mt-2 text-xs text-red-600">{error}</div> : null}
      {editingAccountId ? (
        <AccountEditDialog
          accountId={editingAccountId}
          onClose={() => setEditingAccountId(null)}
          onSaved={() => { void onCreated?.(); }}
        />
      ) : null}
    </div>
  );
}
