"use client";

import {
  beginOptimisticDetailRowPatch,
  finishOptimisticDetailRowPatch,
} from "@/lib/client/detail-all-store";
import { dispatchOptimisticDetailRowPatch } from "@/lib/client/refresh";

type DetailMutationResult = { ok?: boolean };

/**
 * The client entry point for a detail-row mutation.
 *
 * Cache/display changes are applied synchronously before persistence starts.
 * The server action remains the only database write path; a rejected result or
 * thrown error restores the exact cached row snapshots and visible row fields.
 */
export async function runDetailMutation<T extends DetailMutationResult>(input: {
  entryId: string;
  optimisticPatch?: Record<string, unknown> | null;
  balanceContext?: { accountId: string; accountKind?: string | null; todayKey?: string };
  persist: () => Promise<T>;
}): Promise<T> {
  const patch = input.optimisticPatch;
  const transactionId = patch && Object.keys(patch).length > 0
    ? beginOptimisticDetailRowPatch(input.entryId, patch, input.balanceContext)
    : null;

  if (transactionId && patch) {
    dispatchOptimisticDetailRowPatch({
      transactionId,
      entryId: input.entryId,
      patch,
      recalculateBalance: input.balanceContext,
      phase: "apply",
    });
  }

  const settle = (rollback: boolean) => {
    if (!transactionId) return;
    finishOptimisticDetailRowPatch(transactionId, rollback);
    dispatchOptimisticDetailRowPatch({
      transactionId,
      entryId: input.entryId,
      phase: rollback ? "rollback" : "commit",
    });
  };

  try {
    const result = await input.persist();
    settle(result?.ok === false);
    return result;
  } catch (error) {
    settle(true);
    throw error;
  }
}
