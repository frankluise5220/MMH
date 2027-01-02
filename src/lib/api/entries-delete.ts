import { showBlockingLoading } from "@/lib/client/blocking-loading";
import { showChoiceDialog, showConfirmDialog } from "@/lib/client/confirm-dialog";

type EntriesDeleteRequest = {
  entryIds: string[];
  linkedAction?: "deleteBusiness" | "keepBusiness";
  checkOnly?: boolean;
  action?: undefined;
} | {
  action: "restore";
  transactionIds: string[];
};

export type EntryBusinessDeleteImpact = {
  selectedEntryId?: string;
  selectedSide?: "cash" | "business" | "both";
  entryId: string;
  businessEntryId: string;
  counterpartEntryId?: string | null;
  counterpartLabel?: string;
  businessType: string;
  businessLabel: string;
  legacyCombinedRecord?: boolean;
  /** 业务侧另外显示的派生行数（基金买入/退回/分红等）：整笔删除提示要把它算进条数。 */
  businessDisplayRowCount?: number;
};

/** 删除分期计划的来源行时会被连坐软删的子行统计（与服务端 entry-delete.ts 同形）。 */
export type EntryInstallmentDeleteCascade = {
  planCount: number;
  extraCount: number;
  totalCount: number;
  adjustmentCount: number;
  paymentCount: number;
  feeCount: number;
};

type EntriesDeleteResponse =
  | {
      ok: true;
      message: string;
      count?: number;
      deletedCount?: number;
      keptBusinessCount?: number;
      deletedEntryIds?: string[];
      removedEntryIds?: string[];
      accountIds?: string[];
      needConfirm?: boolean;
      impacts?: EntryBusinessDeleteImpact[];
      depositGeneratedRecordCount?: number;
      installmentCascade?: EntryInstallmentDeleteCascade | null;
    }
  | {
      ok: false;
      error: string;
      code?: string;
      needConfirm?: boolean;
      impacts?: EntryBusinessDeleteImpact[];
      depositGeneratedRecordCount?: number;
      installmentCascade?: EntryInstallmentDeleteCascade | null;
    };

export type I18nT = (key: string, params?: Record<string, string | number>) => string;

/**
 * 分期连坐提示文案（带前导空行，便于直接拼在确认框正文后面）。
 * 无连坐时返回空串。
 */
export function formatInstallmentCascadeWarning(
  cascade: EntryInstallmentDeleteCascade | null | undefined,
  t: I18nT,
): string {
  if (!cascade || cascade.extraCount <= 0) return "";
  const join = t("entriesDelete.installmentCascadeJoin");
  const parts: string[] = [];
  if (cascade.adjustmentCount > 0) {
    parts.push(t("entriesDelete.impactCount", { label: t("entriesDelete.installmentCascadeAdjustment"), count: cascade.adjustmentCount }));
  }
  if (cascade.paymentCount > 0) {
    parts.push(t("entriesDelete.impactCount", { label: t("entriesDelete.installmentCascadePayment"), count: cascade.paymentCount }));
  }
  if (cascade.feeCount > 0) {
    parts.push(t("entriesDelete.impactCount", { label: t("entriesDelete.installmentCascadeFee"), count: cascade.feeCount }));
  }
  return `\n\n${t("entriesDelete.installmentCascadeWarning", { detail: parts.join(join), total: cascade.totalCount })}`;
}

export async function callDeleteEntries(body: EntriesDeleteRequest): Promise<EntriesDeleteResponse> {
  const res = await fetch("/api/v1/entries/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

// Only a successful delete can invalidate rows. Linked removals take priority over requested IDs.
export function deleteRefreshScope(data: Extract<EntriesDeleteResponse, { ok: true }>, requested: string[]) {
  const removed = data.removedEntryIds?.length ? data.removedEntryIds
    : data.deletedEntryIds?.length ? data.deletedEntryIds : requested;
  const entryIds = Array.from(new Set(removed.filter(Boolean)));
  return { accountIds: Array.from(new Set((data.accountIds ?? []).filter(Boolean))), entryIds, deletedEntryIds: entryIds };
}

function describeBusinessImpacts(impacts: EntryBusinessDeleteImpact[] = [], t: I18nT, labelOverride?: string) {
  const counts = new Map<string, number>();
  // 整笔删除：资金侧的每条腿各占一行，业务侧派生的行（基金买入/退回/分红）也各占一行，
  // 提示里的「共 N 条」要把两边加起来。同一笔业务单的多条资金腿只加一次派生行数。
  const displayRowCounted = new Set<string>();
  for (const impact of impacts) {
    const label = labelOverride || impact.counterpartLabel || impact.businessLabel || t("entriesDelete.linkedRecord");
    counts.set(label, (counts.get(label) ?? 0) + 1);
    const businessKey = impact.businessEntryId;
    if (!businessKey || displayRowCounted.has(businessKey)) continue;
    displayRowCounted.add(businessKey);
    const derivedRows = impact.businessDisplayRowCount ?? 0;
    if (derivedRows > 0) counts.set(label, (counts.get(label) ?? 0) + derivedRows);
  }
  const parts = Array.from(counts.entries()).map(([label, count]) => t("entriesDelete.impactCount", { label, count }));
  return parts.join(", ") || t("entriesDelete.businessDetail");
}

export async function deleteEntriesWithLinkedPrompt({
  entryIds,
  confirmMessage,
  confirmTitle,
  selectedRecordLabel,
  counterpartRecordLabel,
  t,
}: {
  entryIds: string[];
  confirmMessage: string;
  /** 覆盖确认框标题（合并还款汇总行删除时用「删除合并还款」，而不是「删除选中记录」）。 */
  confirmTitle?: string;
  selectedRecordLabel?: string;
  counterpartRecordLabel?: string;
  t: I18nT;
}): Promise<EntriesDeleteResponse> {
  if (entryIds.length === 0) return { ok: false, error: t("entriesDelete.noDeletableRecord") };

  const precheck = await callDeleteEntries({ entryIds, checkOnly: true });
  if (!precheck.ok && !precheck.needConfirm) return precheck;

  const impacts = precheck.impacts ?? [];
  const installmentWarning = formatInstallmentCascadeWarning(precheck.installmentCascade, t);
  // 存单口径（2026-09-15）：删除存单（buy）时，其已生成的到期/取息记录不会连带
  // 删除——弹窗里要附上这个口径，让用户带着它做选择或确认。
  const depositGeneratedRecordCount = precheck.depositGeneratedRecordCount ?? 0;
  const depositGeneratedWarning = depositGeneratedRecordCount > 0
    ? `\n\n${t("entriesDelete.depositGeneratedWarning", { count: depositGeneratedRecordCount })}`
    : "";
  if (impacts.length > 0 || precheck.needConfirm) {
    const impactText = describeBusinessImpacts(impacts, t, counterpartRecordLabel);
    const selectedIdSet = new Set(entryIds);
    const linkedSelectedEntryIds = new Set(
      impacts
        .map((impact) => impact.selectedEntryId || impact.entryId)
        .filter((id): id is string => Boolean(id) && selectedIdSet.has(id)),
    );
    const linkedSelectedCount = linkedSelectedEntryIds.size;
    const unlinkedSelectedCount = Math.max(0, entryIds.length - linkedSelectedCount);
    const mixedSelection = linkedSelectedCount > 0 && unlinkedSelectedCount > 0;
    // 整笔删除把同业务单的其余资金腿也带进了 impacts，判断「选中的是业务侧」只能看选中项。
    const selectedImpacts = impacts.filter((impact) => selectedIdSet.has(impact.selectedEntryId || impact.entryId));
    const allBusinessSide = selectedImpacts.length > 0 && selectedImpacts.every((impact) => impact.selectedSide === "business");
    const businessRecordLabel = t("entriesDelete.businessRecord");
    const selectedLabel = allBusinessSide
      ? (Array.from(new Set(selectedImpacts.map((impact) => impact.businessLabel || businessRecordLabel))).join(", ") || businessRecordLabel)
      : t("entriesDelete.thisAccountRecord");
    const effectiveSelectedLabel = selectedRecordLabel || selectedLabel;
    const counterpartLabel = counterpartRecordLabel || (allBusinessSide ? t("entriesDelete.linkedCashTransaction") : t("entriesDelete.businessSideRecord"));
    const messageKey = mixedSelection ? "entriesDelete.rangeMessageMixed" : "entriesDelete.rangeMessage";
    const linkedAction = await showChoiceDialog<"keepBusiness" | "deleteBusiness">({
      title: entryIds.length > 1 ? t("entriesDelete.batchRangeTitle") : t("entriesDelete.rangeTitle"),
      message: t(messageKey, {
        impactText,
        selectedLabel: effectiveSelectedLabel,
        counterpartLabel,
        linkedCount: linkedSelectedCount,
        unlinkedCount: unlinkedSelectedCount,
      }) + depositGeneratedWarning + installmentWarning,
      choices: [
        {
          value: "keepBusiness",
          label: t(mixedSelection ? "entriesDelete.onlyDeleteMixedLabel" : "entriesDelete.onlyDeleteLabel", { label: effectiveSelectedLabel }),
        },
        {
          value: "deleteBusiness",
          label: t(mixedSelection ? "entriesDelete.deleteBothMixedLabel" : "entriesDelete.deleteBothLabel"),
          tone: "danger",
        },
      ],
      cancelLabel: t("common.cancel"),
      tone: "danger",
    });
    if (!linkedAction) return { ok: false, code: "DELETE_CANCELLED", error: t("entriesDelete.cancelled") };
    const closeBlocking = showBlockingLoading(t("common.batchDeleting"));
    try {
      return await callDeleteEntries({ entryIds, linkedAction });
    } finally {
      closeBlocking();
    }
  }

  const confirmed = await showConfirmDialog({
    title: confirmTitle ?? (entryIds.length > 1 ? t("entriesDelete.deleteSelectedTitle") : t("entriesDelete.deleteRecordTitle")),
    message: `${confirmMessage}${depositGeneratedWarning}${installmentWarning}`,
    confirmLabel: t("common.delete"),
    cancelLabel: t("common.cancel"),
    tone: "danger",
  });
  if (!confirmed) return { ok: false, code: "DELETE_CANCELLED", error: t("entriesDelete.cancelled") };

  const closeBlocking = showBlockingLoading(t("common.batchDeleting"));
  try {
    return await callDeleteEntries({ entryIds });
  } finally {
    closeBlocking();
  }
}
