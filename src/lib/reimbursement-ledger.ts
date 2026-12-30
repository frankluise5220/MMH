import type { ReimbursementCandidateData, ReimbursementData } from "@/lib/server/sidebar-actions/reimbursement-actions";

type Detail = Pick<ReimbursementCandidateData, "categoryName" | "note">;
type Content = Pick<ReimbursementData, "travelReason" | "note"> & {
  items: (Detail & { fromPlace: string | null; toPlace: string | null; expenseItem?: string | null })[];
  linkedTransactions: Detail[];
};

export function reimbursementContent(doc: Content, t: (key: string) => string) {
  const describe = (item: Detail) => [item.categoryName, item.note].filter(Boolean).join(" / ");
  const parts = [doc.travelReason, doc.note];
  for (const item of doc.items) {
    const categoryName = item.expenseItem ? t(`reimburse.expenseItem.${item.expenseItem}`) : item.categoryName;
    parts.push([item.fromPlace, item.toPlace].filter(Boolean).join(" \u2192 "), describe({ categoryName, note: item.note }));
  }
  for (const item of doc.linkedTransactions) parts.push(describe(item));
  return [...new Set(parts.filter(Boolean))].join(" \u00b7 ");
}

type LedgerDocument = Pick<ReimbursementData, "id" | "status" | "advanceAccountId" | "linkedTransactions"> & { advanceAccountName?: string | null };

export function reimbursementAccountRows(data: {
  candidates: ReimbursementCandidateData[]; reimbursements: LedgerDocument[];
}, labels: ReadonlyMap<string, string>) {
  const rows = Array.from(labels, ([id, label]) => ({ id, label, unassigned: 0, assigned: 0 }));
  const byId = new Map(rows.map(row => [row.id, row]));
  for (const candidate of data.candidates) {
    const row = byId.get(candidate.advanceAccountId);
    if (row) row.unassigned++;
  }
  for (const doc of data.reimbursements) {
    const row = doc.advanceAccountId && byId.get(doc.advanceAccountId);
    if (row) row.assigned += doc.linkedTransactions.length;
  }
  return rows.map(row => ({ ...row, total: row.unassigned + row.assigned }));
}

export function buildReimbursementLedger<D extends LedgerDocument>(data: {
  candidates: ReimbursementCandidateData[]; reimbursements: D[];
}, accountId = "") {
  const targets = new Map<string, D[]>();
  const rows: (ReimbursementCandidateData & { document: D | null })[] = data.candidates
    .filter(row => !accountId || row.advanceAccountId === accountId)
    .map(row => ({ ...row, document: null }));
  const unassignedCount = rows.length;
  for (const document of data.reimbursements) {
    const { advanceAccountId } = document;
    if (!advanceAccountId || (accountId && advanceAccountId !== accountId)) continue;
    if (document.status === "pending") {
      const options = targets.get(advanceAccountId) ?? [];
      options.push(document);
      targets.set(advanceAccountId, options);
    }
    for (const { txRecordId, ...detail } of document.linkedTransactions) {
      rows.push({ ...detail, id: txRecordId, advanceAccountId, advanceAccountName: document.advanceAccountName, document });
    }
  }
  rows.sort((a, b) => b.date.localeCompare(a.date));
  return { rows, targets, unassignedCount };
}

export function reimbursementSelection(
  visible: (ReimbursementCandidateData & { document: LedgerDocument | null })[], selected: ReadonlySet<string>,
) {
  if (!selected.size) return null;
  const entries = visible.filter(row => !row.document && selected.has(row.id));
  const accountId = entries[0]?.advanceAccountId;
  if (!accountId || entries.length !== selected.size || entries.some(row => row.advanceAccountId !== accountId)) return null;
  return { accountId, entries };
}

type Scoped = { advanceAccountId: string | null };
type Overview<C, D, B> = { candidates: C[]; reimbursements: D[]; batches: B[] };

// Keep the position and identity of unrelated rows in the all-accounts view.
export function replaceReimbursementAccount<C extends Scoped & { id: string }, D extends Scoped & { id: string }, B extends Scoped & { id: string }>(
  current: Overview<C, D, B>, accountId: string, next: Overview<C, D, B>,
) {
  function merge<T extends Scoped & { id: string }>(rows: T[], updates: T[]) {
    const byId = new Map(updates.map(row => [row.id, row]));
    const kept = rows.flatMap(row => {
      if (row.advanceAccountId !== accountId) return [row];
      const replacement = byId.get(row.id);
      byId.delete(row.id);
      return replacement ? [replacement] : [];
    });
    return [...byId.values(), ...kept];
  }
  return {
    candidates: merge(current.candidates, next.candidates),
    reimbursements: merge(current.reimbursements, next.reimbursements),
    batches: merge(current.batches, next.batches),
  };
}
