import type { Prisma } from "@prisma/client";

export type ReimbursementBatchStatus = "empty" | "pending_approval" | "pending" | "reimbursed" | "mixed";

export function reimbursementBatchProgress(
  documents: readonly { paymentTxRecordId: string | null; approvedAmount: Prisma.Decimal | number | null }[],
  isReimbursed: (paymentTxRecordId: string | null) => boolean,
): { status: ReimbursementBatchStatus; pendingApprovalCount: number } {
  if (documents.length === 0) return { status: "empty", pendingApprovalCount: 0 };
  let paidCount = 0;
  let pendingApprovalCount = 0;
  for (const doc of documents) {
    if (isReimbursed(doc.paymentTxRecordId)) paidCount++;
    else if (doc.approvedAmount == null) pendingApprovalCount++;
  }
  if (paidCount === documents.length) return { status: "reimbursed", pendingApprovalCount };
  if (paidCount > 0) return { status: "mixed", pendingApprovalCount };
  return { status: pendingApprovalCount > 0 ? "pending_approval" : "pending", pendingApprovalCount };
}
