"use client";

import { useMemo, useState } from "react";
import { Link2, Plus, Search, Unlink } from "lucide-react";
import { AdvancedDataTable, type AdvancedDataTableColumn } from "@/components/AdvancedDataTable";
import { SmartSelect, type SmartSelectOption } from "@/components/SmartSelect";
import type { ReimbursementActions } from "./ReimbursementModal";
import { isSettlementCounterpartyType } from "@/lib/account-kinds";
import { formatMoneyYuan } from "@/lib/format";
import { useI18n } from "@/lib/i18n";
import { filterReimbursementCandidates } from "@/lib/reimbursement-candidates";
import { buildReimbursementLedger, reimbursementContent, reimbursementSelection } from "@/lib/reimbursement-ledger";
import type { ReimbursementCandidateData, ReimbursementData, ReimbursementOverviewData } from "@/lib/server/sidebar-actions/reimbursement-actions";

type LedgerRow = ReimbursementCandidateData & { document: ReimbursementData | null };

type EntryActions = Pick<ReimbursementActions, "getEntryOptions" | "createTransaction">;

async function loadEntryForm(actions: EntryActions, advanceAccountId: string) {
  const [data, { TransactionFormModal, settingsAccountToOption, buildCategoryOptionsFromSettings }] = await Promise.all([
    actions.getEntryOptions(advanceAccountId), import("./TransactionFormModal"),
  ]);
  const owners = data.counterparties.filter(owner => isSettlementCounterpartyType(owner.type));
  const accounts = data.accounts.map(settingsAccountToOption);
  const accountIds = accounts.filter(account => account.kind === "settlement").map(account => account.id);
  if (!owners.length || !accountIds.length) return null;
  return {
    Modal: TransactionFormModal,
    props: {
      accounts, baseCurrency: data.baseCurrency, allTags: data.tags,
      initialAdvance: { counterpartyId: owners.length === 1 ? owners[0].id : "", accountIds },
      nestedFieldData: { counterpartyId: owners },
      advanceCategories: buildCategoryOptionsFromSettings(data.categories, "advance"),
      transferAccounts: [], expenseCategories: [], incomeCategories: [],
    },
  };
}

export function ReimbursementLedger({ data, busy, globalMode, actions, advanceAccountId, accountLabels, onAccountChange, onRecorded, onAssign, onLinkSelected, onUnlink, onOpen, onCreate }: {
  data: ReimbursementOverviewData;
  actions: EntryActions;
  advanceAccountId: string;
  accountLabels: ReadonlyMap<string, string>;
  onAccountChange: (id: string) => void;
  onRecorded: (accountId: string) => Promise<void>;
  busy: boolean;
  globalMode: boolean;
  onAssign: (row: ReimbursementCandidateData, documentId: string) => void;
  onLinkSelected: (doc: ReimbursementData, ids: string[]) => Promise<void>;
  onUnlink: (doc: ReimbursementData, id: string) => void;
  onOpen: (documentId: string) => void;
  onCreate: (rows: ReimbursementCandidateData[]) => void;
}) {
  const { t } = useI18n();
  const [filter, setFilter] = useState<"all" | "unassigned" | "assigned">("all");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [documentId, setDocumentId] = useState("");
  const [opening, setOpening] = useState(false);
  const [entry, setEntry] = useState<Awaited<ReturnType<typeof loadEntryForm>>>(null);
  async function recordAdvance() {
    setOpening(true);
    setEntry(null);
    try {
      const form = await loadEntryForm(actions, advanceAccountId);
      if (!form) window.alert(t("reimburse.alert.advanceAccountMissing"));
      setEntry(form);
    } catch (error) {
      console.error("Failed to load advance entry options", error);
      window.alert(t("reimburse.loadFailed"));
    } finally {
      setOpening(false);
    }
  }
  const { rows, targets, unassignedCount } = useMemo(() => buildReimbursementLedger(data, advanceAccountId), [data, advanceAccountId]);
  const accountLabel = (row: LedgerRow) => accountLabels.get(row.advanceAccountId) ?? row.advanceAccountName ?? "";
  const visible = useMemo(() => filterReimbursementCandidates(rows, query).filter(row =>
    filter === "all" || Boolean(row.document) === (filter === "assigned"),
  ), [filter, rows, query]);
  const selection = useMemo(() => reimbursementSelection(visible, selected), [visible, selected]);
  const target = selection && targets.get(selection.accountId)?.find(doc => doc.id === documentId);
  const options = useMemo(() => {
    const batches = new Map(data.batches.map(batch => [batch.id, batch.title]));
    const result = new Map<string, SmartSelectOption[]>();
    for (const [accountId, docs] of targets) {
      result.set(accountId, docs.map(doc => ({
        id: doc.id,
        label: [doc.documentNumber || doc.title, reimbursementContent(doc, t)].filter(Boolean).join(" \u00b7 "),
        subLabel: [batches.get(doc.batchId ?? ""), formatMoneyYuan(doc.totalAmount)].filter(Boolean).join(" / "),
      })));
    }
    return result;
  }, [data, targets, t]);
  const columns: AdvancedDataTableColumn<LedgerRow>[] = [
    {
      key: "date", label: t("reimburse.colDate"), width: 118, filterKind: "dateRange",
      filterText: row => row.date, render: row => <span className="tabular-nums">{row.date}</span>,
    },
    ...(globalMode ? [{
      key: "account", label: t("txForm.advanceAccount"), width: 140, truncate: true,
      filterText: accountLabel, render: row => accountLabel(row) || "-",
    } satisfies AdvancedDataTableColumn<LedgerRow>] : []),
    {
      key: "category", label: t("reimburse.colCategory"), width: 110, truncate: true,
      filterText: row => row.categoryName ?? "", render: row => row.categoryName || "-",
    },
    {
      key: "note", label: t("reimburse.colNote"), width: 180, truncate: true,
      filterText: row => row.note ?? "", render: row => row.note || "-",
    },
    {
      key: "amount", label: t("reimburse.colAmount"), width: 120, align: "right", filterKind: "numberRange",
      filterText: row => String(row.amount), filterNumber: row => row.amount, sortValue: row => row.amount,
      render: row => <span className="font-medium tabular-nums">{formatMoneyYuan(row.amount)}</span>,
    },
    {
      key: "document", label: t("reimburse.ledger.document"), width: 260, minWidth: 210,
      filterText: ({ document: doc }) => doc ? doc.documentNumber || doc.title : t("reimburse.ledger.unassigned"),
      render: row => {
        const doc = row.document;
        if (!doc) return (
          <div inert={busy} className="py-0.5">
            <SmartSelect mode="single" value="" searchable options={options.get(row.advanceAccountId) ?? []}
              placeholder={t("reimburse.ledger.assign")}
              behavior={{
                density: "dense", minDropdownWidth: 340, clearable: false,
                footerAction: { label: t("reimburse.create"), icon: <Plus className="h-4 w-4" />, tone: "accent", onClick: () => onCreate([row]) },
              }}
              onChange={id => { if (id) onAssign(row, id); }} />
          </div>
        );
        return (
          <div className="flex items-center gap-2">
            <button type="button" disabled={busy} className="min-w-0 flex-1 truncate text-left font-medium text-blue-700 hover:underline"
              title={reimbursementContent(doc, t)} onClick={() => onOpen(doc.id)}>{doc.documentNumber || doc.title}</button>
            <span className="shrink-0 text-xs text-slate-500">{t(`reimburse.document.status.${doc.approvalStatus}`)}</span>
            {doc.status === "pending" ? (
              <button type="button" disabled={busy} className="shrink-0 rounded p-1 text-slate-500 hover:bg-rose-50 hover:text-rose-600"
                aria-label={t("reimburse.source.unlink")} title={t("reimburse.source.unlink")}
                onClick={() => { if (window.confirm(t("reimburse.source.unlinkConfirm"))) onUnlink(doc, row.id); }}>
                <Unlink className="h-3.5 w-3.5" />
              </button>
            ) : null}
          </div>
        );
      },
    },
  ];
  return (
    <section className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1">
          {globalMode && (
            <select className="form-input mr-1 h-8 w-44 max-w-full text-xs" aria-label={t("txForm.advanceAccount")}
              value={advanceAccountId} disabled={busy || opening} onChange={event => onAccountChange(event.target.value)}>
              <option value="">{t("reports.allAccounts")}</option>
              {Array.from(accountLabels, ([id, label]) => <option key={id} value={id}>{label}</option>)}
            </select>
          )}
          {(["all", "unassigned", "assigned"] as const).map(key => (
            <button type="button" key={key} aria-pressed={filter === key} onClick={() => setFilter(key)}
              className="rounded px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50 aria-pressed:bg-blue-50 aria-pressed:font-medium aria-pressed:text-blue-700">
              {t(key === "all" ? "common.all" : `reimburse.ledger.${key}`)}
              <span className="ml-1.5 tabular-nums">{key === "all" ? rows.length : key === "unassigned" ? unassignedCount : rows.length - unassignedCount}</span>
            </button>
          ))}
        </div>
        <div className="flex w-full min-w-0 flex-wrap items-center justify-end gap-2 sm:w-auto">
          <label className="flex h-8 w-full min-w-0 items-center gap-2 rounded border border-slate-200 px-2 focus-within:border-blue-400 sm:w-64">
            <Search className="h-4 w-4 shrink-0 text-slate-400" />
            <input type="search" className="min-w-0 flex-1 bg-transparent text-xs outline-none" value={query}
              placeholder={t("reimburse.source.searchPlaceholder")} aria-label={t("reimburse.source.searchPlaceholder")} onChange={event => setQuery(event.target.value)} />
          </label>
          <button type="button" className="primary-button flex h-8 shrink-0 items-center gap-1 px-3 text-xs"
            disabled={busy || opening} onClick={() => void recordAdvance()}>
            <Plus className="h-4 w-4" />{t("reimburse.ledger.recordAdvance")}
          </button>
        </div>
      </div>
      {entry && <entry.Modal {...entry.props} hideTrigger action={async form => {
        const result = await actions.createTransaction(form);
        if (result.ok) {
          setFilter("unassigned");
          setQuery("");
          await onRecorded(String(form.get("advanceAccountId")));
        }
        return result;
      }} />}
      <div className="min-h-0 flex-1" inert={busy}>
        <AdvancedDataTable storageKey="mmh_reimbursement_ledger_v1" columns={columns} rows={visible} rowKey={row => row.id}
          selectable selectAllScope="renderedRows" rowSelectable={row => !row.document}
          selectedKeys={selected} onSelectionChange={keys => {
            setSelected(keys);
            if (!keys.size) setDocumentId("");
          }}
          batchActionSlot={selection ? (
            <>
              <div className="w-64">
                <SmartSelect mode="single" searchable value={target?.id ?? ""} onChange={setDocumentId}
                  placeholder={t("reimburse.ledger.assign")} options={options.get(selection.accountId) ?? []}
                  behavior={{ density: "dense", minDropdownWidth: 340 }} />
              </div>
              <button type="button" className="primary-button flex h-7 items-center gap-1 px-2 text-xs"
                disabled={!target || busy} onClick={() => {
                  if (target) void onLinkSelected(target, selection.entries.map(row => row.id));
                }}>
                <Link2 className="h-3.5 w-3.5" />{t("reimburse.ledger.linkSelected", { count: selection.entries.length })}
              </button>
              <button type="button" className="secondary-button flex h-7 items-center gap-1 px-2 text-xs"
                disabled={busy} onClick={() => onCreate(selection.entries)}>
                <Plus className="h-3.5 w-3.5" />{t("reimburse.create")}
              </button>
            </>
          ) : <span className="text-amber-700">{t("reimburse.entryMultipleAccounts")}</span>}
          minTableWidth={globalMode ? 900 : 770} showFilters fillHeight compactRows emptyText={t("reimburse.ledger.empty")} />
      </div>
    </section>
  );
}
