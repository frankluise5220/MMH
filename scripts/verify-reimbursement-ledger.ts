import assert from "node:assert/strict";
import { reimbursementBatchProgress } from "../src/lib/server/reimbursement-batch";
import { buildReimbursementLedger, reimbursementAccountRows, reimbursementContent, reimbursementSelection, replaceReimbursementAccount } from "../src/lib/reimbursement-ledger";

const unapproved = { approvedAmount: null, paymentTxRecordId: null };
const approved = { approvedAmount: 85, paymentTxRecordId: null };
const settled = { ...approved, paymentTxRecordId: "valid" };
const progress = (docs: Parameters<typeof reimbursementBatchProgress>[0]) =>
  reimbursementBatchProgress(docs, id => id === "valid");
assert.deepEqual(progress([]), { status: "empty", pendingApprovalCount: 0 });
assert.deepEqual(progress([unapproved, approved]), { status: "pending_approval", pendingApprovalCount: 1 });
assert.equal(progress([approved]).status, "pending");
assert.equal(progress([{ ...settled, paymentTxRecordId: "deleted" }]).status, "pending");
assert.deepEqual(progress([settled, unapproved]), { status: "mixed", pendingApprovalCount: 1 });
assert.equal(progress([settled]).status, "reimbursed");

const entry = { date: "2026-12-15", amount: 85, note: "Metro", categoryName: "Transit" };
const linked = { ...entry, txRecordId: "linked" };
const doc = {
  id: "open", advanceAccountId: "a", status: "pending" as const, batchId: "b1", documentNumber: "01", title: "01",
  travelReason: "Client visit", note: "Sales", items: [{ ...entry, fromPlace: "A", toPlace: "B" }], linkedTransactions: [linked],
};
const other = { ...doc, id: "other", advanceAccountId: "b", batchId: "b2", linkedTransactions: [] };
const paid = { ...doc, id: "paid", status: "reimbursed" as const, linkedTransactions: [{ ...linked, txRecordId: "settled" }] };
const candidate = { ...entry, id: "free", advanceAccountId: "a" };
const data = {
  candidates: [candidate, { ...candidate, id: "free-b", advanceAccountId: "b" }],
  reimbursements: [doc, other, paid],
  batches: [{ id: "b1", title: "First", advanceAccountId: "a" }, { id: "b2", title: "Second", advanceAccountId: "b" }],
};
const t = (key: string) => key === "reimburse.expenseItem.lodging" ? "Lodging" : key;
assert.match(reimbursementContent(doc, t), /Client visit.*Sales.*A.*B.*Transit.*Metro/);
assert.match(reimbursementContent({ ...doc, items: [{ ...doc.items[0], expenseItem: "lodging" }] }, t), /Lodging/);
assert.equal(reimbursementContent({ ...doc, items: [], travelReason: null, note: null }, t), "Transit / Metro");
const ledger = buildReimbursementLedger(data);
const labels = new Map([["a", "2026"], ["b", "2025"], ["c", "2024"]]);
const accounts = reimbursementAccountRows(data, labels);
assert.deepEqual(accounts.map(row => [row.id, row.label, row.unassigned, row.assigned]), [
  ["a", "2026", 1, 2], ["b", "2025", 1, 0], ["c", "2024", 0, 0],
]);
for (const row of accounts) {
  assert.equal(row.total, buildReimbursementLedger(data, row.id).rows.length);
}
assert.equal(ledger.rows.length, 4);
assert.equal(ledger.rows.find(row => row.id === "settled")?.document?.id, "paid");
assert.deepEqual(ledger.targets.get("a")?.map(item => item.id), ["open"]);
assert.deepEqual(ledger.targets.get("b")?.map(item => item.id), ["other"]);
const scoped = buildReimbursementLedger(data, "a");
assert.deepEqual(scoped.rows.map(row => row.id), ["free", "linked", "settled"]);
assert.equal(scoped.unassignedCount, 1);
assert.equal(scoped.targets.has("b"), false);
assert.deepEqual(buildReimbursementLedger(data, "b").rows.map(row => row.id), ["free-b"]);
assert.equal(buildReimbursementLedger(data, "missing").rows.length, 0);
assert.equal(buildReimbursementLedger(data, "").unassignedCount, 2);
const sameOwner = {
  candidates: [
    { ...candidate, advanceAccountName: "Sales", date: "2025-12-31" },
    { ...candidate, id: "other-year", advanceAccountName: "Sales", advanceAccountId: "b" },
  ],
  reimbursements: [doc, { ...other, linkedTransactions: [{ ...linked, txRecordId: "linked-b" }] }],
};
assert.deepEqual(buildReimbursementLedger(sameOwner, "a").rows.map(row => row.id), ["linked", "free"]);
const selectable = [...ledger.rows, { ...candidate, id: "free-2", document: null }];
const picked = reimbursementSelection(selectable, new Set(["free", "free-2"]));
assert.equal(picked?.accountId, "a");
assert.deepEqual(picked?.entries.map(row => row.id), ["free", "free-2"]);
for (const ids of [[], ["free", "free-b"], ["free", "linked"], ["free", "hidden"]]) {
  assert.equal(reimbursementSelection(selectable, new Set(ids)), null);
}
const updated = replaceReimbursementAccount(data, "a", {
  candidates: [], reimbursements: [{ ...doc, linkedTransactions: [linked, { ...linked, txRecordId: "free" }] }, paid], batches: [data.batches[0]],
});
assert.deepEqual(updated.candidates, [data.candidates[1]]);
assert.equal(reimbursementAccountRows(updated, labels)[0].assigned, 3);
assert.equal(updated.reimbursements.find(item => item.id === "other"), other);
assert.deepEqual(updated.batches, data.batches);
assert.equal(buildReimbursementLedger(updated).rows.find(row => row.id === "free")?.document?.id, "open");
console.log("Reimbursement ledger checks passed");
