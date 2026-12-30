"use client";

import { useMemo, useState } from "react";
import { Link2, Plus, Search, Unlink } from "lucide-react";
import { AdvancedDataTable, type AdvancedDataTableColumn } from "@/components/AdvancedDataTable";
import { ResizableVerticalSplit } from "@/components/ResizableVerticalSplit";
import { SmartSelect, type SmartSelectOption } from "@/components/SmartSelect";
import type { ReimbursementActions } from "./ReimbursementModal";
import { isSettlementCounterpartyType } from "@/lib/account-kinds";
import { formatMoneyYuan } from "@/lib/format";
import { useI18n } from "@/lib/i18n";
import { filterReimbursementCandidates } from "@/lib/reimbursement-candidates";
import { buildReimbursementLedger, reimbursementAccountRows, reimbursementContent, reimbursementSelection } from "@/lib/reimbursement-ledger";
import type { ReimbursementCandidateData, ReimbursementData, ReimbursementOverviewData } from "@/lib/server/sidebar-actions/reimbursement-actions";

type LedgerRow = ReimbursementCandidateData & { document: ReimbursementData | null };
type AccountRow = ReturnType<typeof reimbursementAccountRows>[number];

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
  const accounts = useMemo(() => reimbursementAccountRows(data, accountLabels), [data, accountLabels]);
  const accountColumns = useMemo<AdvancedDataTableColumn<AccountRow>[]>(() => [
    {
      key: "account", label: t("txForm.advanceAccount"), width: 280, truncate: true,
      filterText: row => row.label, render: row => <span className="font-medium">{row.label}</span>,
    },
    ...(["total", "unassigned", "assigned"] as const).map((key): AdvancedDataTableColumn<AccountRow> => ({
      key, label: t(`reimburse.ledger.${key}`), width: 130, align: "right", filterKind: "numberRange",
      filterNumber: row => row[key], filterText: row => String(row[key]), sortValue: row => row[key],
      render: row => <span className={key === "unassigned" && row[key] ? "font-medium tabular-nums text-amber-700" : "tabular-nums"}>{row[key]}</span>,
    })),
  ], [t]);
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
    <ResizableVerticalSplit storageKey="mmh:reimbursement:ledger-split-height" hasLowerPane defaultUpperHeight={212} minPaneHeight={168}>
      <section className="h-full min-h-0" aria-label={t("txForm.advanceAccount")} inert={busy || opening}>
        <AdvancedDataTable storageKey="mmh_reimbursement_accounts_v1" columns={accountColumns} rows={accounts}
          rowKey={row => row.id} scrollToRowKey={advanceAccountId || null} minTableWidth={580} showFilters fillHeight compactRows
          toolbarLeftContent={globalMode && (
            <button type="button" aria-pressed={!advanceAccountId} onClick={() => onAccountChange("")}
              className="secondary-button h-7 px-2 text-xs aria-pressed:border-blue-300 aria-pressed:text-blue-700">
              {t("reports.allAccounts")}
            </button>
          )}
          onRowClick={globalMode ? row => onAccountChange(row.id) : undefined}
          rowClassName={row => `${globalMode ? "cursor-pointer" : ""} ${row.id === advanceAccountId ? "bg-blue-50 hover:bg-blue-50" : "hover:bg-slate-50"}`} />
      </section>
      <section className="flex h-full min-h-0 flex-col overflow-hidden">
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
            toolbarLeftContent={!selected.size && (
              <span className="max-w-64 truncate text-xs font-medium text-blue-700">{accountLabels.get(advanceAccountId) ?? t("reports.allAccounts")}</span>
            )}
            toolbarRightContent={(
              <div className="flex items-center gap-2">
                <select className="h-7 max-w-48 shrink-0 rounded border border-slate-200 bg-white px-2 text-xs text-slate-700 outline-none focus:border-blue-400" aria-label={t("reimburse.ledger.status")} value={filter}
                  onChange={event => {
                    const value = event.target.value;
                    if (value === "all" || value === "assigned" || value === "unassigned") setFilter(value);
                  }}>
                  <option value="all">{t("common.all")} ({rows.length})</option>
                  <option value="unassigned">{t("reimburse.ledger.unassigned")} ({unassignedCount})</option>
                  <option value="assigned">{t("reimburse.ledger.assigned")} ({rows.length - unassignedCount})</option>
                </select>
                <label className="flex h-7 w-36 min-w-0 lg:w-52 items-center gap-2 rounded border border-slate-200 bg-white px-2 focus-within:border-blue-400">
                  <Search className="h-4 w-4 shrink-0 text-slate-400" />
                  <input type="search" className="min-w-0 flex-1 bg-transparent text-xs outline-none" value={query}
                    placeholder={t("reimburse.source.searchPlaceholder")} aria-label={t("reimburse.source.searchPlaceholder")} onChange={event => setQuery(event.target.value)} />
                </label>
                {!selected.size && <button type="button" className="primary-button flex h-7 shrink-0 items-center gap-1 px-3 text-xs"
                  disabled={busy || opening} onClick={() => void recordAdvance()}>
                  <Plus className="h-4 w-4" />{t("reimburse.ledger.recordAdvance")}
                </button>}
              </div>
            )}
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
    </ResizableVerticalSplit>
  );
}
