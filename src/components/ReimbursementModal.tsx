"use client";
import { FOLDER_TAB_STRIP, FolderTabRuler, folderTabClass, folderTabNeighbors } from "@/app/login/FolderTabs";
import { ResizableVerticalSplit } from "@/components/ResizableVerticalSplit";
import { ModalLayer } from "@/components/ModalLayer";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowLeft, Banknote, Check, Link2, Pencil, Plus, Printer, ReceiptText, Trash2, X } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { formatAmountDraft, formatMoney, formatMoneyYuan } from "@/lib/format";
import { todayDateLocalYmd } from "@/lib/date-utils";
import { compactFinanceAccountIds, dispatchFinanceDataChanged } from "@/lib/client/refresh";
import { DateStepper } from "./DateStepper";
import { AdvancedDataTable, ROW_ACTION_BUTTON_BOX_CLASS, type AdvancedDataTableColumn } from "@/components/AdvancedDataTable";
import { reimbursementErrorMessage } from "@/lib/reimbursement-error";
import { filterReimbursementCandidates } from "@/lib/reimbursement-candidates";
import { reimbursementContent, replaceReimbursementAccount } from "@/lib/reimbursement-ledger";
import { ReimbursementLedger } from "@/components/ReimbursementLedger";
import { accountNumberTail, buildAccountDisplayOption, type AccountDisplaySource } from "@/lib/account-display";
import { useAccountDisplaySettings } from "@/lib/client/account-display-settings";
import { ReimbursementDocumentModal } from "@/components/ReimbursementDocumentModal";
import type { ReimbursementFormEntry, ReimbursementObjectOption } from "@/components/ReimbursementFormModal";
import { ReimbursementPreview, ReimbursementBatchPrintPortal } from "@/components/ReimbursementPreview";
import { BatchReplacePopoverButton, type BatchReplaceFieldConfig } from "@/components/BatchReplacePopoverButton";
import { CalcInput } from "@/components/CalcInput";
import type {
  ReimbursementActionResult,
  ReimbursementBatchData,
  ReimbursementCandidateData,
  ReimbursementData,
  ReimbursementOverviewData,
} from "@/lib/server/sidebar-actions/reimbursement-actions";

export type ReimbursementAdvanceAccount = AccountDisplaySource & { isActive: boolean; counterpartyId: string | null };

export type ReimbursementCashAccountOption = {
  id: string;
  label: string;
  institutionName?: string | null;
  numberMasked?: string | null;
  kind?: string | null;
  currency?: string | null;
};

const reimbursementActionButtonClass = `${ROW_ACTION_BUTTON_BOX_CLASS} border-slate-200 bg-white disabled:cursor-not-allowed disabled:opacity-50`;

/** 单据的「发生日期」＝ 明细行日期的最早～最晚，单日时只有一天。 */
function reimbursementOccurredRange(reimbursement: ReimbursementData) {
  let start = "";
  let end = "";
  for (const item of reimbursement.items) {
    const date = item.entryDate;
    if (!date) continue;
    if (!start || date < start) start = date;
    if (!end || date > end) end = date;
  }
  return start ? { start, end } : null;
}

function reimbursementOccurredLabel(reimbursement: ReimbursementData) {
  const range = reimbursementOccurredRange(reimbursement);
  if (!range) return "";
  return range.start === range.end ? range.start : `${range.start} – ${range.end}`;
}

// Fields that can be batch-replaced across selected pending documents (document header level).
type ReimbursementBatchEditField = "kind" | "travelStartDate" | "travelEndDate" | "travelReason" | "note";

export type ReimbursementActions = {
  getEntryOptions: typeof import("@/lib/server/sidebar-actions/reimbursement-actions").getReimbursementEntryOptions;
  createTransaction: typeof import("@/lib/server/sidebar-actions/transaction-actions").createTransaction;
  getData: (objectId: string, objectType: "counterparty" | "institution", advanceAccountId: string) => Promise<ReimbursementOverviewData>;
  createBatch: (formData: FormData) => Promise<ReimbursementActionResult & { batchId?: string }>;
  updateBatch: (formData: FormData) => Promise<ReimbursementActionResult>;
  deleteBatch: (formData: FormData) => Promise<ReimbursementActionResult>;
  create: (formData: FormData) => Promise<ReimbursementActionResult>;
  reimburse: (formData: FormData) => Promise<ReimbursementActionResult>;
  reimburseBatch: (formData: FormData) => Promise<ReimbursementActionResult>;
  updateSettlement: (formData: FormData) => Promise<ReimbursementActionResult>;
  deleteSettlement: (formData: FormData) => Promise<ReimbursementActionResult>;
  approve: (formData: FormData) => Promise<ReimbursementActionResult>;
  cancelApproval: (formData: FormData) => Promise<ReimbursementActionResult>;
  delete: (formData: FormData) => Promise<ReimbursementActionResult>;
  updateInvoice: (formData: FormData) => Promise<ReimbursementActionResult>;
  /** 编辑窗保存：抬头 + 全部明细行一次事务写入。 */
  saveDocument: (formData: FormData) => Promise<ReimbursementActionResult>;
  update: (formData: FormData) => Promise<ReimbursementActionResult>;
  updateItem: (formData: FormData) => Promise<ReimbursementActionResult>;
  createItem: (formData: FormData) => Promise<ReimbursementActionResult>;
  deleteItem: (formData: FormData) => Promise<ReimbursementActionResult>;
  linkTransaction: (formData: FormData) => Promise<ReimbursementActionResult>;
  linkTransactions: (formData: FormData) => Promise<ReimbursementActionResult>;
  unlinkTransaction: (formData: FormData) => Promise<ReimbursementActionResult>;
};

export function ReimbursementWorkspace({
  objectId,
  objectType,
  objectName,
  accountName,
  advanceAccountId,
  advanceAccounts,
  cashAccountOptions,
  objectOptions = [],
  actions,
  initialShowCreate = false,
  initialCreateEntries,
}: {
  /** Empty objectId switches the workspace to the global (all-objects) view. */
  objectId: string;
  objectType: "counterparty" | "institution";
  objectName: string;
  accountName: string;
  /** Empty in global mode; the server aggregates every reimbursable account. */
  advanceAccountId: string;
  advanceAccounts: ReimbursementAdvanceAccount[];
  cashAccountOptions: ReimbursementCashAccountOption[];
  /** Reimbursable objects with their advance account ids; used in global mode. */
  objectOptions?: ReimbursementObjectOption[];
  actions: ReimbursementActions;
  /** Detail-selection entry point: pop the create-form modal on mount, seeded with the picked rows. */
  initialShowCreate?: boolean;
  initialCreateEntries?: ReimbursementFormEntry[];
}) {
  const globalMode = !objectId;
  const { t } = useI18n();
  const router = useRouter();
  const [data, setData] = useState<ReimbursementOverviewData | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<{ accountId?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [ledgerMode, setLedgerMode] = useState<boolean | null>(null);
  const tabs = [{ id: "claims", label: t("reimburse.entry") }, { id: "ledger", label: t("txForm.record") }];
  const activeTab = ledgerMode ? "ledger" : "claims";
  const [createSources, setCreateSources] = useState<ReimbursementCandidateData[]>([]);
  const [showCreate, setShowCreate] = useState(initialShowCreate);
  const [showCreateBatch, setShowCreateBatch] = useState(false);
  const [batchAccountId, setBatchAccountId] = useState("");
  const [ledgerAccountOverride, setLedgerAccountOverride] = useState<string | null>(null);
  const [batchTitle, setBatchTitle] = useState("");
  const [batchNote, setBatchNote] = useState("");
  const [batchStartDate, setBatchStartDate] = useState("");
  const [batchEndDate, setBatchEndDate] = useState("");
  const [editingBatchId, setEditingBatchId] = useState<string | null>(null);
  const [approvalTarget, setApprovalTarget] = useState<ReimbursementData | null>(null);
  const [approvedAmount, setApprovedAmount] = useState("");
  const [approvalDate, setApprovalDate] = useState(todayDateLocalYmd());
  const [approvalNote, setApprovalNote] = useState("");
  const [paymentBatch, setPaymentBatch] = useState<ReimbursementBatchData | null>(null);
  const [paymentApprovedAmounts, setPaymentApprovedAmounts] = useState<Record<string, string>>({});
  const [paymentFees, setPaymentFees] = useState<Record<string, string>>({});
  const [reimburseDate, setReimburseDate] = useState(todayDateLocalYmd());
  const [reimburseCashAccountId, setReimburseCashAccountId] = useState(cashAccountOptions[0]?.id ?? "");
  const [reimburseNote, setReimburseNote] = useState("");
  const [balanceDiffMode, setBalanceDiffMode] = useState<"loss" | "remain">("loss");
  const [printTarget, setPrintTarget] = useState<ReimbursementData | null>(null);
  const [linkingReimbursementId, setLinkingReimbursementId] = useState<string | null>(null);
  const [linkTransactionIds, setLinkTransactionIds] = useState<string[]>([]);
  /** 候选列表关键字：单账户可能有上百条候选，靠它定位（日期 / 分类 / 备注 / 金额）。 */
  const [linkCandidateQuery, setLinkCandidateQuery] = useState("");
  // ADT state: which reimbursement is selected to show items
  const [selectedBatchId, setSelectedBatchId] = useState<string | null>(null);
  // Editor state: which reimbursement is being edited
  const [editingReimbId, setEditingReimbId] = useState<string | null>(null);
  // Document table row selection (checkbox column); drives the batch action buttons.
  const [selectedDocumentIds, setSelectedDocumentIds] = useState<Set<string>>(new Set());
  // Batch actions over the selected documents.
  const [batchPrintDocs, setBatchPrintDocs] = useState<ReimbursementData[] | null>(null);
  const [batchApproveOpen, setBatchApproveOpen] = useState(false);
  const [batchApproveDate, setBatchApproveDate] = useState(todayDateLocalYmd());
  const [batchApproveNote, setBatchApproveNote] = useState("");
  const [batchApproveAmounts, setBatchApproveAmounts] = useState<Record<string, string>>({});

  /**
   * 返回 = 回到这笔报销所属的往来款视图，而不是浏览器后退、也不是关掉工作区。
   * history.back() 依赖历史栈：新标签页/直接输入地址进入时会把用户退出应用，
   * 页内换过对象时也只是退回上一个报销 URL。
   */
  const backToSettlements = () => {
    if (busy) return;
    // 从往来款行的「报销」进入：带 accountId，回到这只往来款账户的页面。
    const target = advanceAccountId
      ? `/?view=liability&liabilityPerson=${encodeURIComponent(`account:${advanceAccountId}`)}`
      : // 侧边栏「费用报销」汇总视角：没有单一关联账户，回到往来款总览。
        "/?view=liability";
    router.replace(target);
  };

  const load = async (affectedAccountId?: string) => {
    setLoading(true);
    setLoadError(null);
    try {
      const ownerId = globalMode && affectedAccountId
        ? advanceAccounts.find(account => account.id === affectedAccountId)?.counterpartyId
        : null;
      if (globalMode && affectedAccountId && !ownerId) throw new Error("REIMBURSEMENT_ACCOUNT_NOT_FOUND");
      const next = await actions.getData(ownerId ?? objectId, objectType, affectedAccountId || advanceAccountId);
      setData(current => current && affectedAccountId && globalMode
        ? replaceReimbursementAccount(current, affectedAccountId, next)
        : next);
    } catch (error) {
      console.error("Failed to load reimbursement overview", {
        objectId,
        objectType,
        advanceAccountId,
        errorMessage: error instanceof Error ? error.message : String(error),
        errorStack: error instanceof Error ? error.stack : undefined,
      });
      setLoadError({ accountId: affectedAccountId });
    } finally {
      setLoading(false);
    }
  };

  /**
   * 结算 / 删除单据会真实写 txRecord（结算生成付款流水，删除软删关联流水）。
   * server action 只 revalidatePath，客户端分页的明细与余额缓存不会自己更新，
   * 必须补一次事件；结算按点名账户收窄，删除影响域未知则保守按全局处理。
   */
  const notifyReimbursementLedgerChanged = (extraAccountIds?: string[]) => {
    dispatchFinanceDataChanged({
      reason: "reimbursement-ledger",
      // 结算能点名账户就按域刷新；删除可能软删挂在任意账户的关联流水，影响域未知，
      // 不传 accountIds 让下游按全局保守处理（见 financeChangeAffectsAccount）。
      accountIds: extraAccountIds
        ? compactFinanceAccountIds([advanceAccountId, ...extraAccountIds])
        : undefined,
    });
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [objectId, objectType, advanceAccountId]);

  // Reimbursement being edited
  const editingReimb = useMemo(
    () => (data?.reimbursements ?? []).find((r) => r.id === editingReimbId) ?? null,
    [data, editingReimbId],
  );
  const linkingReimbursement = useMemo(
    () => (data?.reimbursements ?? []).find((reimbursement) => reimbursement.id === linkingReimbursementId) ?? null,
    [data, linkingReimbursementId],
  );
  /** 关联窗的候选：同往来款账户、未被本单关联，再按关键字过滤。 */
  const linkCandidateOptions = useMemo(
    () => filterReimbursementCandidates(
      (data?.candidates ?? []).filter(
        (candidate) => candidate.advanceAccountId === linkingReimbursement?.advanceAccountId,
      ),
      linkCandidateQuery,
    ),
    [data, linkingReimbursement, linkCandidateQuery],
  );
  const selectedBatch = useMemo(
    () => (data?.batches ?? []).find((batch) => batch.id === selectedBatchId) ?? data?.batches[0] ?? null,
    [data, selectedBatchId],
  );
  const accountDisplaySettings = useAccountDisplaySettings();
  const { accountOptions, accountLabels, accountLabel } = useMemo(() => {
    const options = advanceAccounts.map(account => ({
      ...buildAccountDisplayOption(account, undefined, accountDisplaySettings), isActive: account.isActive,
    }));
    const labels = new Map(options.map(option => [option.id, option.listLabel]));
    return {
      accountOptions: options.filter(option => option.isActive),
      accountLabels: labels,
      accountLabel: (row: ReimbursementBatchData | ReimbursementData) => labels.get(row.advanceAccountId ?? "") ?? row.advanceAccountName ?? "",
    };
  }, [advanceAccounts, accountDisplaySettings]);
  const activeAccount = accountOptions.find(option => option.id === advanceAccountId);
  const ledgerAccountId = advanceAccountId || (ledgerAccountOverride ?? selectedBatch?.advanceAccountId ?? "");
  const batchReimbursements = useMemo(
    () => (data?.reimbursements ?? []).filter((reimbursement) => reimbursement.batchId === selectedBatch?.id),
    [data, selectedBatch],
  );
  const batchDeleteTargets = useMemo(
    () => batchReimbursements.filter((reimbursement) => reimbursement.status === "pending" && selectedDocumentIds.has(reimbursement.id)),
    [batchReimbursements, selectedDocumentIds],
  );
  const selectedDocuments = useMemo(
    () => batchReimbursements.filter((reimbursement) => selectedDocumentIds.has(reimbursement.id)),
    [batchReimbursements, selectedDocumentIds],
  );
  const selectedPendingDocuments = useMemo(
    () => selectedDocuments.filter((reimbursement) => reimbursement.status === "pending"),
    [selectedDocuments],
  );
  const editorReimb = approvalTarget ?? editingReimb;
  const pendingList = batchReimbursements.filter((reimbursement) => reimbursement.approvalStatus === "pending");
  const reimbursedList = batchReimbursements.filter((reimbursement) => reimbursement.status === "reimbursed");
  const pendingTotal = pendingList.reduce((sum, reimbursement) => sum + reimbursement.totalAmount, 0);
  const reimbursedTotal = reimbursedList.reduce((sum, reimbursement) => sum + reimbursement.totalAmount, 0);
  const batchPayableCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const reimbursement of data?.reimbursements ?? []) {
      if (reimbursement.status !== "pending" || !reimbursement.batchId) continue;
      counts.set(reimbursement.batchId, (counts.get(reimbursement.batchId) ?? 0) + 1);
    }
    return counts;
  }, [data]);
  const paymentBatchPayableCount = paymentBatch
    ? batchPayableCounts.get(paymentBatch.id) ?? 0
    : 0;
  const paymentDocuments = useMemo(
    () => paymentBatch
      ? (data?.reimbursements ?? []).filter((reimbursement) => reimbursement.batchId === paymentBatch.id && reimbursement.status === "pending")
      : [],
    [data, paymentBatch],
  );
  const paymentClaimedTotal = paymentDocuments.reduce((sum, reimbursement) => sum + reimbursement.totalAmount, 0);
  const paymentApprovedTotal = paymentDocuments.reduce((sum, reimbursement) => {
    const draft = paymentApprovedAmounts[reimbursement.id];
    const amount = draft == null || draft.trim() === "" ? reimbursement.approvedAmount ?? reimbursement.totalAmount : Number(draft);
    return sum + (Number.isFinite(amount) ? amount : 0);
  }, 0);
  const paymentLinkedTransactionTotal = paymentDocuments.reduce((sum, reimbursement) => sum + reimbursement.linkedTransactionTotal, 0);
  const paymentFeeTotal = paymentDocuments.reduce((sum, reimbursement) => {
    const draft = paymentFees[reimbursement.id];
    const amount = draft == null || draft.trim() === "" ? 0 : Number(draft);
    return sum + (Number.isFinite(amount) ? amount : 0);
  }, 0);
  const paymentActualTotal = paymentApprovedTotal + paymentFeeTotal;
  const paymentTransferTotal = paymentDocuments.reduce((sum, reimbursement) => {
    const draft = paymentApprovedAmounts[reimbursement.id];
    const approved = draft == null || draft.trim() === "" ? reimbursement.approvedAmount ?? reimbursement.totalAmount : Number(draft);
    const feeDraft = paymentFees[reimbursement.id];
    const fee = feeDraft == null || feeDraft.trim() === "" ? 0 : Number(feeDraft);
    const amount = approved + (Number.isFinite(fee) ? fee : 0);
    if (!Number.isFinite(amount)) return sum;
    return sum + (balanceDiffMode === "loss"
      ? reimbursement.linkedTransactionTotal
      : Math.min(amount, reimbursement.linkedTransactionTotal));
  }, 0);

  // The detail-selection entry seeds the form with picked rows; once the user closes
  // that form (or saves it), fall back to the full candidate list.
  const [seedsConsumed, setSeedsConsumed] = useState(!initialShowCreate);
  const createSource = createSources[0];
  const createSeedEntries = createSource ? createSources : seedsConsumed ? [] : (initialCreateEntries ?? []);
  const createBatches = createSource
    ? data?.batches.filter(batch => batch.advanceAccountId === createSource.advanceAccountId && batch.status !== "reimbursed") ?? []
    : data?.batches ?? [];
  const batchColumns = useMemo<AdvancedDataTableColumn<ReimbursementBatchData>[]>(() => [
    {
      key: "title",
      label: t("reimburse.table.batch"),
      width: 220,
      minWidth: 140,
      filterText: (batch) => batch.title,
      sortValue: (batch) => batch.title,
      render: (batch) => <span className="font-medium text-slate-800">{batch.title}</span>,
    },
    ...(globalMode ? [{
      key: "advanceAccountName",
      label: t("txForm.advanceAccount"),
      width: 140,
      minWidth: 100,
      hideable: true,
      filterText: accountLabel,
      sortValue: accountLabel,
      truncate: true,
      render: (batch: ReimbursementBatchData) => <span className="text-slate-500">{accountLabel(batch) || "-"}</span>,
    } satisfies AdvancedDataTableColumn<ReimbursementBatchData>] : []),
    {
      key: "note",
      label: t("reimburse.batch.note"),
      width: 220,
      minWidth: 120,
      hideable: true,
      filterText: (batch) => batch.note,
      sortValue: (batch) => batch.note ?? "",
      truncate: true,
      cellTitle: (batch) => batch.note,
      render: (batch) => <span className="text-slate-500">{batch.note || "-"}</span>,
    },
    {
      key: "dateRange",
      label: t("reimburse.batch.dateRange"),
      width: 190,
      minWidth: 140,
      hideable: true,
      filterKind: "dateRange",
      filterText: (batch) => batch.startDate ?? batch.endDate ?? "",
      sortValue: (batch) => batch.startDate ?? "",
      render: (batch) => <span className="tabular-nums text-slate-600">{batch.startDate || batch.endDate ? `${batch.startDate ?? "…"} – ${batch.endDate ?? "…"}` : "-"}</span>,
    },
    {
      key: "documentCount",
      label: t("reimburse.batch.documentCount"),
      width: 100,
      minWidth: 76,
      align: "center",
      hideable: true,
      filterKind: "numberRange",
      filterText: (batch) => String(batch.documentCount),
      filterNumber: (batch) => batch.documentCount,
      sortValue: (batch) => batch.documentCount,
      render: (batch) => <span className="tabular-nums text-slate-600">{batch.documentCount}</span>,
    },
    {
      key: "totalAmount",
      label: t("reimburse.batch.declaredAmount"),
      width: 130,
      minWidth: 100,
      align: "right",
      filterKind: "numberRange",
      filterText: (batch) => String(batch.totalAmount),
      filterNumber: (batch) => batch.totalAmount,
      sortValue: (batch) => batch.totalAmount,
      render: (batch) => <span className="font-semibold tabular-nums">{formatMoneyYuan(batch.totalAmount)}</span>,
    },
    {
      key: "batchActualAmount",
      label: t("reimburse.batch.actualReceived"),
      width: 130,
      minWidth: 100,
      align: "right",
      hideable: true,
      filterKind: "numberRange",
      filterText: (batch) => String(batch.actualAmount),
      filterNumber: (batch) => batch.actualAmount,
      sortValue: (batch) => batch.actualAmount,
      render: (batch) => <span className="tabular-nums text-slate-600">{formatMoneyYuan(batch.actualAmount)}</span>,
    },
    {
      key: "status",
      label: t("reimburse.batch.status"),
      width: 110,
      minWidth: 90,
      align: "center",
      hideable: true,
      filterText: (batch) => t(`reimburse.batch.status.${batch.status}`),
      sortValue: (batch) => batch.status,
      render: (batch) => <span className="text-slate-600">{t(`reimburse.batch.status.${batch.status}`)}</span>,
    },
  ], [t, globalMode, accountLabel]);

  const documentColumns = useMemo<AdvancedDataTableColumn<ReimbursementData>[]>(() => [
    {
      key: "documentNumber",
      label: t("reimburse.document.number"),
      width: 150,
      minWidth: 110,
      filterText: (reimbursement) => reimbursement.documentNumber || reimbursement.title,
      sortValue: (reimbursement) => reimbursement.documentNumber || reimbursement.title,
      render: (reimbursement) => <span className="font-medium text-slate-700">{reimbursement.documentNumber || reimbursement.title || "-"}</span>,
    },
    {
      key: "content",
      label: t("reimburse.document.content"),
      width: 240,
      minWidth: 150,
      truncate: true,
      filterText: doc => reimbursementContent(doc, t),
      render: doc => {
        const content = reimbursementContent(doc, t);
        return (
          <button type="button" className="block max-w-full truncate text-left text-blue-700 hover:underline" disabled={busy}
            title={content} onDoubleClick={event => event.stopPropagation()}
            onClick={event => { event.stopPropagation(); setEditingReimbId(doc.id); }}>
            {content || t("reimburse.itemCount", { count: doc.items.length })}
          </button>
        );
      },
    },
    ...(globalMode ? [{
      key: "advanceAccountName",
      label: t("txForm.advanceAccount"),
      width: 140,
      minWidth: 100,
      hideable: true,
      filterText: accountLabel,
      sortValue: accountLabel,
      truncate: true,
      render: (reimbursement: ReimbursementData) => <span className="text-slate-500">{accountLabel(reimbursement) || "-"}</span>,
    } satisfies AdvancedDataTableColumn<ReimbursementData>] : []),
    {
      key: "occurredDate",
      label: t("reimburse.document.occurredDate"),
      width: 190,
      minWidth: 140,
      filterText: (reimbursement) => reimbursementOccurredLabel(reimbursement),
      sortValue: (reimbursement) => reimbursementOccurredRange(reimbursement)?.start ?? "",
      render: (reimbursement) => {
        const range = reimbursementOccurredRange(reimbursement);
        if (!range) return <span className="text-slate-600">-</span>;
        return (
          <span className="tabular-nums text-slate-600">
            <span className="whitespace-nowrap">{range.start}</span>
            {range.start === range.end ? null : (
              <>
                <span className="px-0.5">–</span>
                <span className="whitespace-nowrap">{range.end}</span>
              </>
            )}
          </span>
        );
      },
    },
    {
      key: "createdAt",
      label: t("reimburse.document.submittedDate"),
      width: 115,
      minWidth: 105,
      filterText: (reimbursement) => reimbursement.createdAt.slice(0, 10),
      sortValue: (reimbursement) => reimbursement.createdAt,
      render: (reimbursement) => <span className="tabular-nums text-slate-600">{reimbursement.createdAt.slice(0, 10)}</span>,
    },
    {
      key: "kind",
      label: t("reimburse.document.type"),
      width: 120,
      minWidth: 100,
      filterText: (reimbursement) => t(reimbursement.kind === "travel" ? "reimburse.form.kindTravel" : reimbursement.kind === "general" ? "reimburse.form.kindGeneral" : "reimburse.form.kindAdvance"),
      sortValue: (reimbursement) => reimbursement.kind,
      render: (reimbursement) => <span className="text-slate-700">{t(reimbursement.kind === "travel" ? "reimburse.form.kindTravel" : reimbursement.kind === "general" ? "reimburse.form.kindGeneral" : "reimburse.form.kindAdvance")}</span>,
    },
    {
      key: "totalAmount",
      label: t("reimburse.document.claimedAmount"),
      width: 130,
      minWidth: 100,
      align: "right",
      filterKind: "numberRange",
      filterText: (reimbursement) => String(reimbursement.totalAmount),
      filterNumber: (reimbursement) => reimbursement.totalAmount,
      sortValue: (reimbursement) => reimbursement.totalAmount,
      render: (reimbursement) => <span className="font-semibold tabular-nums">{formatMoneyYuan(reimbursement.totalAmount)}</span>,
    },
    {
      key: "approvedAmount",
      label: t("reimburse.document.approvedAmount"),
      width: 130,
      minWidth: 100,
      align: "right",
      hideable: true,
      filterKind: "numberRange",
      filterText: (reimbursement) => reimbursement.approvedAmount == null ? "" : String(reimbursement.approvedAmount),
      filterNumber: (reimbursement) => reimbursement.approvedAmount,
      sortValue: (reimbursement) => reimbursement.approvedAmount ?? -1,
      render: (reimbursement) => <span className="tabular-nums text-slate-600">{reimbursement.approvedAmount == null ? "-" : formatMoneyYuan(reimbursement.approvedAmount)}</span>,
    },
    {
      key: "documentActualAmount",
      label: t("reimburse.document.receivedAmount"),
      width: 130,
      minWidth: 100,
      align: "right",
      hideable: true,
      filterKind: "numberRange",
      filterText: (reimbursement) => reimbursement.actualAmount == null ? "" : String(reimbursement.actualAmount),
      filterNumber: (reimbursement) => reimbursement.actualAmount,
      sortValue: (reimbursement) => reimbursement.actualAmount ?? -1,
      render: (reimbursement) => <span className="tabular-nums text-slate-600">{reimbursement.actualAmount == null ? "-" : formatMoneyYuan(reimbursement.actualAmount)}</span>,
    },
    {
      key: "status",
      label: t("reimburse.batch.status"),
      width: 110,
      minWidth: 90,
      align: "center",
      filterText: (reimbursement) => t(`reimburse.document.status.${reimbursement.approvalStatus}`),
      sortValue: (reimbursement) => reimbursement.approvalStatus,
      render: (reimbursement) => <span className="text-slate-500">{t(`reimburse.document.status.${reimbursement.approvalStatus}`)}</span>,
    },
  ], [t, globalMode, busy, accountLabel]);

  const openCreate = () => {
    setShowCreate(true);
  };

  const openCreateBatch = () => {
    setBatchTitle("");
    setBatchNote("");
    setBatchStartDate("");
    setBatchEndDate("");
    setEditingBatchId(null);
    setBatchAccountId(accountOptions.find(option => option.id === ledgerAccountId)?.id ?? (accountOptions.length === 1 ? accountOptions[0].id : ""));
    setShowCreateBatch(true);
  };

  const submitCreateBatch = async () => {
    const title = batchTitle.trim();
    if (!title || busy) return;
    const resolvedAdvanceAccountId = advanceAccountId || batchAccountId;
    if (!resolvedAdvanceAccountId) {
      window.alert(t("reimburse.alert.advanceAccountRequired"));
      return;
    }
    const formData = new FormData();
    formData.set("advanceAccountId", resolvedAdvanceAccountId);
    formData.set("title", title);
    formData.set("note", batchNote);
    formData.set("startDate", batchStartDate);
    formData.set("endDate", batchEndDate);
    setBusy(true);
    try {
      const result = await actions.createBatch(formData);
      if (!result.ok || !result.batchId) {
        window.alert(reimbursementErrorMessage(result.ok ? "REIMBURSEMENT_BATCH_CREATE_FAILED" : result.error, t));
        return;
      }
      setBatchTitle("");
      setBatchNote("");
      setBatchStartDate("");
      setBatchEndDate("");
      setBatchAccountId("");
      setShowCreateBatch(false);
      await load(resolvedAdvanceAccountId);
      setLedgerAccountOverride(null);
      setSelectedBatchId(result.batchId);
    } finally {
      setBusy(false);
    }
  };

  const openEditBatch = (batch: NonNullable<typeof selectedBatch>) => {
    setBatchTitle(batch.title);
    setBatchNote(batch.note ?? "");
    setBatchStartDate(batch.startDate ?? "");
    setBatchEndDate(batch.endDate ?? "");
    setEditingBatchId(batch.id);
  };

  const submitEditBatch = async () => {
    if (!editingBatchId || busy || !batchTitle.trim()) return;
    const editingBatchAdvanceAccountId = (data?.batches ?? []).find((batch) => batch.id === editingBatchId)?.advanceAccountId ?? advanceAccountId;
    const formData = new FormData();
    formData.set("batchId", editingBatchId);
    formData.set("advanceAccountId", editingBatchAdvanceAccountId);
    formData.set("title", batchTitle.trim());
    formData.set("note", batchNote);
    formData.set("startDate", batchStartDate);
    formData.set("endDate", batchEndDate);
    setBusy(true);
    try {
      const result = await actions.updateBatch(formData);
      if (!result.ok) {
        window.alert(reimbursementErrorMessage(result.error, t));
        return;
      }
      setEditingBatchId(null);
      setBatchTitle("");
      setBatchNote("");
      setBatchStartDate("");
      setBatchEndDate("");
      await load();
    } finally {
      setBusy(false);
    }
  };

  const submitDeleteBatch = async (batch: ReimbursementBatchData) => {
    if (busy) return;
    if (batch.documentCount > 0) {
      window.alert(t("reimburse.batch.deleteHasDocuments", { count: String(batch.documentCount) }));
      return;
    }
    if (!window.confirm(t("reimburse.batch.deleteConfirm", { title: batch.title }))) return;
    const formData = new FormData();
    formData.set("batchId", batch.id);
    formData.set("advanceAccountId", batch.advanceAccountId || advanceAccountId);
    setBusy(true);
    try {
      const result = await actions.deleteBatch(formData);
      if (!result.ok) {
        if (result.error.startsWith("REIMBURSEMENT_BATCH_HAS_DOCUMENTS:")) {
          const count = result.error.split(":")[1] ?? "0";
          window.alert(t("reimburse.batch.deleteHasDocuments", { count }));
        } else {
          window.alert(reimbursementErrorMessage(result.error, t));
        }
        return;
      }
      if (selectedBatch?.id === batch.id) {
        setSelectedBatchId(null);
        setLedgerAccountOverride(null);
      }
      await load(batch.advanceAccountId);
    } finally {
      setBusy(false);
    }
  };

  const openBatchPayment = (batch: ReimbursementBatchData) => {
    setPaymentBatch(batch);
    setPaymentApprovedAmounts(
      Object.fromEntries(
        (data?.reimbursements ?? [])
          .filter((reimbursement) => reimbursement.batchId === batch.id && reimbursement.status === "pending")
          .map((reimbursement) => [reimbursement.id, String(reimbursement.approvedAmount ?? reimbursement.totalAmount)]),
      ),
    );
    setPaymentFees(
      Object.fromEntries(
        (data?.reimbursements ?? [])
          .filter((reimbursement) => reimbursement.batchId === batch.id && reimbursement.status === "pending")
          .map((reimbursement) => [reimbursement.id, "0"]),
      ),
    );
    setReimburseDate(todayDateLocalYmd());
    setReimburseCashAccountId(cashAccountOptions[0]?.id ?? "");
    setReimburseNote("");
    setBalanceDiffMode("loss");
  };

  const submitApproval = async () => {
    if (!approvalTarget || busy) return;
    const formData = new FormData();
    formData.set("reimbursementId", approvalTarget.id);
    formData.set("approvedAmount", approvedAmount);
    formData.set("approvalDate", approvalDate);
    formData.set("approvalNote", approvalNote);
    setBusy(true);
    try {
      const res = await actions.approve(formData);
      if (!res.ok) {
        window.alert(reimbursementErrorMessage(res.error, t));
        return;
      }
      setApprovalTarget(null);
      await load();
    } finally {
      setBusy(false);
    }
  };

  const submitCancelApproval = async () => {
    if (!approvalTarget || busy) return;
    if (!window.confirm(t("reimburse.document.cancelApprovalConfirm"))) return;
    const formData = new FormData();
    formData.set("reimbursementId", approvalTarget.id);
    setBusy(true);
    try {
      const result = await actions.cancelApproval(formData);
      if (!result.ok) {
        window.alert(reimbursementErrorMessage(result.error, t));
        return;
      }
      setApprovalTarget(null);
      await load();
    } finally {
      setBusy(false);
    }
  };

  const submitBatchPayment = async () => {
    if (!paymentBatch || busy) return;
    const formData = new FormData();
    formData.set("batchId", paymentBatch.id);
    formData.set("cashAccountId", reimburseCashAccountId);
    formData.set("date", reimburseDate);
    formData.set("note", reimburseNote);
    formData.set("balanceDiffMode", balanceDiffMode);
    formData.set("approvedAmounts", JSON.stringify(paymentApprovedAmounts));
    formData.set("feeAmounts", JSON.stringify(paymentFees));
    setBusy(true);
    try {
      const result = await actions.reimburseBatch(formData);
      if (!result.ok) {
        window.alert(reimbursementErrorMessage(result.error, t));
        return;
      }
      setPaymentBatch(null);
      await load();
      notifyReimbursementLedgerChanged([reimburseCashAccountId]);
    } finally {
      setBusy(false);
    }
  };

  const submitDelete = async (reimbursement: ReimbursementData) => {
    if (busy || !window.confirm(t("reimburse.deleteConfirm"))) return;
    const formData = new FormData();
    formData.set("reimbursementId", reimbursement.id);
    setBusy(true);
    try {
      const res = await actions.delete(formData);
      if (!res.ok) {
        window.alert(reimbursementErrorMessage(res.error, t));
        return;
      }
      await load();
      // 删除单据会软删它关联的流水，明细与余额必须跟着刷新。
      notifyReimbursementLedgerChanged();
    } finally {
      setBusy(false);
    }
  };

  const submitBatchDeleteDocuments = async () => {
    if (busy || batchDeleteTargets.length === 0) return;
    if (!window.confirm(t("reimburse.document.batchDeleteConfirm", { count: String(batchDeleteTargets.length) }))) return;
    setBusy(true);
    try {
      let failed = 0;
      for (const reimbursement of batchDeleteTargets) {
        const formData = new FormData();
        formData.set("reimbursementId", reimbursement.id);
        const res = await actions.delete(formData);
        if (!res.ok) failed += 1;
      }
      if (failed > 0) window.alert(t("reimburse.document.batchDeleteFailed", { count: String(failed) }));
      setSelectedDocumentIds(new Set());
      await load();
      notifyReimbursementLedgerChanged();
    } finally {
      setBusy(false);
    }
  };

  const openBatchApprove = () => {
    setBatchApproveDate(todayDateLocalYmd());
    setBatchApproveNote("");
    setBatchApproveAmounts(Object.fromEntries(
      selectedPendingDocuments.map((reimbursement) => [reimbursement.id, String(reimbursement.approvedAmount ?? reimbursement.totalAmount)]),
    ));
    setBatchApproveOpen(true);
  };

  // Field-level batch replace over the selected pending documents: each document keeps its
  // own header values except for the one chosen field, which is overwritten with the input.
  const batchEditFields = useMemo<BatchReplaceFieldConfig<ReimbursementBatchEditField>[]>(() => [
    {
      value: "kind",
      label: t("reimburse.form.kindLabel"),
      kind: "select",
      options: [
        { value: "travel", label: t("reimburse.form.kindTravel") },
        { value: "general", label: t("reimburse.form.kindGeneral") },
        { value: "advance", label: t("reimburse.form.kindAdvance") },
      ],
    },
    { value: "travelStartDate", label: t("reimburse.form.travelStart"), kind: "date" },
    { value: "travelEndDate", label: t("reimburse.form.travelEnd"), kind: "date" },
    { value: "travelReason", label: t("reimburse.form.travelReason"), kind: "text" },
    { value: "note", label: t("reimburse.noteLabel"), kind: "text" },
  ], [t]);

  const submitBatchEdit = async (field: ReimbursementBatchEditField, value: string): Promise<string> => {
    const targets = selectedPendingDocuments;
    if (targets.length === 0) throw new Error(t("reimburse.document.batchEditFailed", { count: "0" }));
    let failed = 0;
    for (const reimbursement of targets) {
      const documentNumber = reimbursement.documentNumber ?? reimbursement.title;
      const formData = new FormData();
      formData.set("reimbursementId", reimbursement.id);
      formData.set("kind", field === "kind" ? value : reimbursement.kind);
      formData.set("batchId", reimbursement.batchId ?? "");
      formData.set("documentNumber", documentNumber);
      formData.set("title", documentNumber);
      formData.set("travelStartDate", field === "travelStartDate" ? value : reimbursement.travelStartDate ?? "");
      formData.set("travelEndDate", field === "travelEndDate" ? value : reimbursement.travelEndDate ?? "");
      formData.set("travelReason", field === "travelReason" ? value : reimbursement.travelReason ?? "");
      formData.set("note", field === "note" ? value : reimbursement.note ?? "");
      formData.set("attachmentCount", reimbursement.attachmentCount != null ? String(reimbursement.attachmentCount) : "");
      const res = await actions.update(formData);
      if (!res.ok) failed += 1;
    }
    await load();
    if (failed === targets.length) throw new Error(t("reimburse.document.batchEditFailed", { count: String(failed) }));
    return failed > 0
      ? t("reimburse.document.batchEditPartial", { updated: String(targets.length - failed), failed: String(failed) })
      : t("reimburse.document.batchEditUpdated", { count: String(targets.length) });
  };

  const submitBatchApprove = async () => {
    if (busy || selectedPendingDocuments.length === 0) return;
    setBusy(true);
    try {
      let failed = 0;
      for (const reimbursement of selectedPendingDocuments) {
        const formData = new FormData();
        formData.set("reimbursementId", reimbursement.id);
        formData.set("approvedAmount", batchApproveAmounts[reimbursement.id] ?? String(reimbursement.totalAmount));
        formData.set("approvalDate", batchApproveDate);
        formData.set("approvalNote", batchApproveNote);
        const res = await actions.approve(formData);
        if (!res.ok) failed += 1;
      }
      setBatchApproveOpen(false);
      if (failed > 0) window.alert(t("reimburse.document.batchApproveFailed", { count: String(failed) }));
      setSelectedDocumentIds(new Set());
      await load();
    } finally {
      setBusy(false);
    }
  };

  const linkTransactions = async (reimbursement: ReimbursementData, txRecordIds: string[]) => {
    if (busy || !reimbursement.advanceAccountId || !txRecordIds.length) return;
    const formData = new FormData();
    formData.set("reimbursementId", reimbursement.id);
    formData.set("txRecordIds", JSON.stringify(txRecordIds));
    setBusy(true);
    try {
      const result = await actions.linkTransactions(formData);
      if (!result.ok) {
        window.alert(reimbursementErrorMessage(result.error, t));
        return;
      }
      await load(reimbursement.advanceAccountId);
      setLinkingReimbursementId(null);
      setLinkTransactionIds([]);
    } catch (error) {
      console.error("Failed to link reimbursement transactions", error);
      window.alert(t("reimburse.alert.unknown"));
    } finally {
      setBusy(false);
    }
  };

  const changeAssignment = async (accountId: string, documentId: string, itemId: string, link: boolean) => {
    if (busy) return;
    const formData = new FormData();
    formData.set("reimbursementId", documentId);
    formData.set("txRecordId", itemId);
    setBusy(true);
    try {
      const result = await (link ? actions.linkTransaction : actions.unlinkTransaction)(formData);
      if (!result.ok) {
        window.alert(reimbursementErrorMessage(result.error, t));
        return;
      }
      await load(accountId);
    } catch (error) {
      console.error("Failed to change reimbursement assignment", error);
      window.alert(t("reimburse.alert.unknown"));
    } finally {
      setBusy(false);
    }
  };

  const unlinkTransaction = (doc: ReimbursementData, itemId: string) => {
    if (doc.advanceAccountId) void changeAssignment(doc.advanceAccountId, doc.id, itemId, false);
  };

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-transparent">
      {/* 与其它视图同一套页面表头（page-header）：标题在左，右上角是「返回至往来款」，
          不再用工作区自带的标题栏 + 关闭按钮 —— 其它视图都没有「关闭」这种说法。 */}
      <header className="page-header">
        <div className="flex min-h-14 flex-wrap items-center justify-between gap-2 px-4 py-2 md:px-5">
          <div className="flex min-w-0 flex-wrap items-center gap-3 text-sm">
            <span className="page-title">{t("reimburse.workspaceTitle")}</span>
            {accountName ? (
              <span className="inline-flex min-w-0 items-center gap-1 text-xs text-slate-500">
                <ReceiptText className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate" title={activeAccount?.tableHoverTitle ?? accountName}>{activeAccount?.listLabel ?? accountName}</span>
              </span>
            ) : null}
          </div>
          <button
            type="button"
            onClick={backToSettlements}
            className="secondary-button flex h-8 shrink-0 items-center gap-1.5 px-3 text-xs"
            disabled={busy}
            title={t("reimburse.backToLiability")}
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            {t("reimburse.backToLiability")}
          </button>
        </div>
      </header>

      <div className="relative mx-4 mb-4 mt-2 flex min-h-0 flex-1 flex-col md:mx-5 md:mb-5">
        <div className={FOLDER_TAB_STRIP} role="tablist" aria-label={t("reimburse.workspaceTitle")}>
          {tabs.map(({ id, label }, index) => (
            <button type="button" key={id} id={`reimbursement-tab-${id}`} role="tab" aria-selected={id === activeTab}
              aria-controls={`reimbursement-panel-${id}`} tabIndex={id === activeTab ? 0 : -1}
              className={folderTabClass(id === activeTab, index === tabs.length - 1, "auto", index === 0,
                folderTabNeighbors(tabs.map(tab => tab.id), id, activeTab))}
              onClick={() => setLedgerMode(id === "ledger")}
              onKeyDown={event => {
                if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                event.preventDefault();
                const next = index === 0 ? event.currentTarget.nextElementSibling : event.currentTarget.previousElementSibling;
                if (next instanceof HTMLButtonElement) { next.focus(); next.click(); }
              }}>
              <span className="relative block overflow-hidden whitespace-nowrap">
                <FolderTabRuler labels={tabs.map(tab => tab.label)} />{label}
              </span>
            </button>
          ))}
        </div>
        <div className="ft-card-surface ft-card-surface-fill">
          {loadError ? (
            <div className="flex shrink-0 items-center justify-between gap-3 rounded border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs text-rose-700">
              <span className="min-w-0 break-all">{t("reimburse.loadFailed")}</span>
              <button type="button" onClick={() => void load(loadError.accountId)} className="secondary-button h-7 shrink-0 px-2 text-xs" disabled={loading}>
                {t("reimburse.retryLoad")}
              </button>
            </div>
          ) : null}
          {loading && !data ? (
            <div className="flex h-full items-center justify-center text-sm text-slate-400">
              {t("liabilityShell.saving")}
            </div>
          ) : data ? (
            <div className="relative min-h-0 flex-1">
              {/* Keep both split containers measurable when switching tabs. */}
              <div id="reimbursement-panel-ledger" role="tabpanel" aria-labelledby="reimbursement-tab-ledger" inert={!ledgerMode}
                className={`absolute inset-0 flex min-h-0 flex-col ${ledgerMode ? "" : "invisible"}`}>
                {ledgerMode !== null && <ReimbursementLedger data={data} busy={busy || loading || !!loadError} globalMode={globalMode}
                  actions={actions} advanceAccountId={ledgerAccountId} onRecorded={load}
                  accountLabels={accountLabels} onAccountChange={setLedgerAccountOverride}
                  onAssign={(row, id) => void changeAssignment(row.advanceAccountId, id, row.id, true)}
                  onLinkSelected={linkTransactions}
                  onUnlink={unlinkTransaction} onOpen={setEditingReimbId}
                  onCreate={rows => { setCreateSources(rows); openCreate(); }} />}
              </div>
              <div id="reimbursement-panel-claims" role="tabpanel" aria-labelledby="reimbursement-tab-claims" inert={!!ledgerMode}
                className={`absolute inset-0 flex min-h-0 flex-col ${ledgerMode ? "invisible" : ""}`}>
                <ResizableVerticalSplit storageKey="mmh:reimbursement:claims-split-height" hasLowerPane defaultUpperHeight={300} minPaneHeight={168}>
                  {/* Upper pane: batches */}
                  <section className="flex h-full min-h-0 flex-col overflow-hidden">
                    <div className="min-h-0 flex-1">
                      <AdvancedDataTable
                        storageKey="mmh_reimbursement_batches_table_v1"
                        columns={batchColumns}
                        rows={data?.batches ?? []}
                        rowKey={(batch) => batch.id}
                        minTableWidth={920}
                        emptyText={t("reimburse.noReimbursements")}
                        showFilters
                        fillHeight
                        compactRows
                        toolbarLeftContent={(
                          <>
                            <span className="text-xs font-medium text-slate-700">{t("reimburse.table.batchCount", { count: data.batches.length })}</span>
                            <span className="text-xs tabular-nums text-amber-700">{t("reimburse.summaryPending", { count: pendingList.length, amount: formatMoney(pendingTotal) })}</span>
                            <span className="text-xs tabular-nums text-emerald-700">{t("reimburse.summaryReimbursed", { count: reimbursedList.length, amount: formatMoney(reimbursedTotal) })}</span>
                          </>
                        )}
                        toolbarRightContent={(
                          <button type="button" onClick={openCreateBatch} className="primary-button flex h-7 items-center gap-1 px-2 text-xs" disabled={busy}>
                            <Plus className="h-3.5 w-3.5" />{t("reimburse.batchCreate")}
                          </button>
                        )}
                        rowActionsWidth={104}
                        rowActionsMinWidth={96}
                        onRowClick={(batch) => { setSelectedBatchId(batch.id); setLedgerAccountOverride(null); }}
                        rowClassName={(batch) => `cursor-pointer ${batch.id === selectedBatch?.id ? "bg-blue-50 hover:bg-blue-50" : "hover:bg-slate-50"}`}
                        rowActions={(batch) => (
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              className={`${reimbursementActionButtonClass} text-emerald-600 hover:border-emerald-200 hover:bg-emerald-50`}
                              onClick={(event) => { event.stopPropagation(); openBatchPayment(batch); }}
                              disabled={busy || (batchPayableCounts.get(batch.id) ?? 0) === 0}
                              title={t("reimburse.batch.reimburse")}
                              aria-label={t("reimburse.batch.reimburse")}
                            >
                              <Banknote className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              className={`${reimbursementActionButtonClass} text-slate-700 hover:bg-slate-50 hover:text-blue-600`}
                              onClick={(event) => { event.stopPropagation(); openEditBatch(batch); }}
                              title={t("reimburse.edit")}
                              aria-label={t("reimburse.edit")}
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              className={`${reimbursementActionButtonClass} text-rose-600 hover:border-rose-200 hover:bg-rose-50`}
                              title={t("reimburse.batch.delete")}
                              aria-label={t("reimburse.batch.delete")}
                              onClick={(event) => { event.stopPropagation(); void submitDeleteBatch(batch); }}
                              disabled={busy}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        )}
                      />
                    </div>

                  </section>

                  {/* Lower pane: documents in selected batch */}
                  <section className="flex h-full min-h-0 flex-col overflow-hidden">
                    {selectedBatch ? (
                      <AdvancedDataTable
                        storageKey="mmh_reimbursement_documents_table_v1"
                        toolbarLeftContent={(
                          <span className="max-w-64 truncate text-xs font-medium text-blue-700">{t("reimburse.table.batchTitle", { title: selectedBatch.title })}</span>
                        )}
                        toolbarRightContent={selectedBatch.status === "reimbursed" ? (
                          <button type="button" onClick={openCreateBatch} className="primary-button h-7 px-2 text-xs" disabled={busy}>
                            <Plus className="mr-1 inline h-3 w-3" />{t("reimburse.batchCreate")}
                          </button>
                        ) : (
                          <button type="button" onClick={openCreate} className="primary-button h-7 px-2 text-xs" disabled={busy}>{t("reimburse.create")}</button>
                        )}
                        columns={documentColumns}
                        rows={batchReimbursements}
                        rowKey={(reimbursement) => reimbursement.id}
                        minTableWidth={820}
                        emptyText={t("reimburse.noReimbursements")}
                        showFilters
                        fillHeight
                        compactRows
                        selectable
                        selectOnRowClick
                        selectAllScope="renderedRows"
                        selectedKeys={selectedDocumentIds}
                        onSelectionChange={setSelectedDocumentIds}
                        onRowDoubleClick={(reimbursement) => setEditingReimbId(reimbursement.id)}
                        batchActionSlot={(
                          <>
                            {selectedDocuments.length > 0 ? (
                              <button
                                type="button"
                                onClick={() => setBatchPrintDocs(selectedDocuments)}
                                className="secondary-button h-7 px-2 text-xs"
                                disabled={busy}
                              >
                                {t("reimburse.document.batchPrint")}
                              </button>
                            ) : null}
                            {selectedPendingDocuments.length > 0 ? (
                              <>
                                <BatchReplacePopoverButton
                                  fields={batchEditFields}
                                  targetCount={selectedPendingDocuments.length}
                                  targetLabel={t("reimburse.documentTitle")}
                                  buttonTitle={t("reimburse.document.batchEdit")}
                                  buttonClassName="flex h-6 w-6 items-center justify-center rounded border border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100 disabled:cursor-not-allowed disabled:opacity-50"
                                  panelAlign="left"
                                  onApply={submitBatchEdit}
                                />
                                <button
                                  type="button"
                                  onClick={openBatchApprove}
                                  className="secondary-button h-7 px-2 text-xs"
                                  disabled={busy}
                                >
                                  {t("reimburse.document.batchApprove")}
                                </button>
                              </>
                            ) : null}
                            {batchDeleteTargets.length > 0 ? (
                              <button
                                type="button"
                                onClick={() => void submitBatchDeleteDocuments()}
                                className="flex h-6 w-6 items-center justify-center rounded border border-red-200 bg-red-50 text-red-700 hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-50"
                                disabled={busy}
                                title={t("reimburse.document.batchDelete")}
                                aria-label={t("reimburse.document.batchDelete")}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            ) : null}
                          </>
                        )}
                        rowActionsWidth={156}
                        rowActionsMinWidth={144}
                        rowClassName={() => "hover:bg-slate-50"}
                        rowActions={(reimbursement) => (
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              className={`${reimbursementActionButtonClass} text-slate-600 hover:bg-slate-50 hover:text-blue-600`}
                              title={t("reimburse.print")}
                              aria-label={t("reimburse.print")}
                              onClick={(event) => { event.stopPropagation(); setPrintTarget(reimbursement); }}
                            >
                              <Printer className="h-3.5 w-3.5" />
                            </button>
                            {reimbursement.status === "pending" ? (
                              <button
                                type="button"
                                className={`${reimbursementActionButtonClass} text-emerald-600 hover:border-emerald-200 hover:bg-emerald-50`}
                                title={t("reimburse.document.audit")}
                                aria-label={t("reimburse.document.audit")}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  setApprovalTarget(reimbursement);
                                  setApprovedAmount(formatAmountDraft(reimbursement.approvedAmount ?? reimbursement.totalAmount));
                                  setApprovalDate(reimbursement.approvalDate ?? todayDateLocalYmd());
                                  setApprovalNote(reimbursement.approvalNote ?? "");
                                }}
                                disabled={busy}
                              >
                                <Check className="h-3 w-3" />
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className={`${reimbursementActionButtonClass} text-rose-600 hover:border-rose-200 hover:bg-rose-50`}
                              title={t("reimburse.document.delete")}
                              aria-label={t("reimburse.document.delete")}
                              onClick={(event) => { event.stopPropagation(); void submitDelete(reimbursement); }}
                              disabled={busy || reimbursement.status !== "pending"}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              className={`${reimbursementActionButtonClass} text-slate-700 hover:bg-slate-50 hover:text-blue-600`}
                              title={t("reimburse.edit")}
                              aria-label={t("reimburse.edit")}
                              onClick={(event) => { event.stopPropagation(); setEditingReimbId(reimbursement.id); }}
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              className={`${reimbursementActionButtonClass} text-slate-600 hover:bg-slate-50 hover:text-blue-600`}
                              title={t("reimburse.source.add")}
                              aria-label={t("reimburse.source.add")}
                            onClick={(event) => { event.stopPropagation(); setLinkTransactionIds([]); setLinkCandidateQuery(""); setLinkingReimbursementId(reimbursement.id); }}
                            >
                              <Link2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        )}
                      />
                    ) : (
                      <div className="flex h-full items-center justify-center text-sm text-slate-400">
                        {t("reimburse.editor.selectHint")}
                      </div>
                    )}
                  </section>
                </ResizableVerticalSplit>
              </div>
            </div>
          ) : null}
        </div>
      </div>

      {showCreate ? (
        <ReimbursementDocumentModal
          mode="create"
          defaultKind={createSource ? "general" : undefined}
          objectId={objectId || undefined}
          objectName={objectName || undefined}
          advanceAccountId={createSource?.advanceAccountId ?? advanceAccountId}
          objectType={objectType}
          objectOptions={objectOptions}
          entries={createSeedEntries}
          candidates={data?.candidates ?? []}
          batchId={createBatches.find(batch => batch.id === selectedBatch?.id)?.id}
          batches={createBatches}
          actions={actions}
          onClose={() => {
            setCreateSources([]);
            setSeedsConsumed(true);
            setShowCreate(false);
          }}
          onCreated={() => {
            setSeedsConsumed(true);
            void load(createSource?.advanceAccountId);
          }}
        />
      ) : null}

      {showCreateBatch || editingBatchId ? (
        <ModalLayer className="app-modal-backdrop">
          <div className="app-modal-panel max-w-lg">
            <div className="modal-header shrink-0">
              <div className="text-sm font-semibold text-slate-800">{t(editingBatchId ? "reimburse.batch.edit" : "reimburse.batchCreate")}</div>
              <button
                type="button"
                onClick={() => { setShowCreateBatch(false); setEditingBatchId(null); setBatchTitle(""); setBatchNote(""); setBatchStartDate(""); setBatchEndDate(""); }}
                className="secondary-button inline-flex h-8 w-8 shrink-0 items-center justify-center px-0"
                disabled={busy}
                title={t("table.close")}
                aria-label={t("table.close")}
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
              {globalMode && !editingBatchId ? (
                <div>
                  <label htmlFor="batch-account" className="mb-1 block text-xs font-medium text-slate-600">{t("txForm.advanceAccount")}</label>
                  <select
                    id="batch-account"
                    value={batchAccountId}
                    onChange={(event) => setBatchAccountId(event.target.value)}
                    className="form-input h-9 w-full"
                  >
                    <option value="">{t("reimburse.alert.advanceAccountRequired")}</option>
                    {accountOptions.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.listLabel}
                      </option>
                    ))}
                  </select>
                </div>
              ) : null}
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-600">{t("reimburse.batchTitle")}</label>
                <input autoFocus value={batchTitle} onChange={(event) => setBatchTitle(event.target.value)} className="form-input h-9 w-full" onKeyDown={(event) => { if (event.key === "Enter") void (editingBatchId ? submitEditBatch() : submitCreateBatch()); }} />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-600">{t("reimburse.batch.note")}</label>
                <input value={batchNote} onChange={(event) => setBatchNote(event.target.value)} className="form-input h-9 w-full" />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-600">{t("reimburse.batch.dateRange")}</label>
                {/* 日期范围整行占满：窄屏两个日期各占一行，避免半宽输入框里日期文字压到日历/步进图标上。 */}
                <div className="grid grid-cols-1 items-center gap-2 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]">
                  <DateStepper value={batchStartDate} onChange={setBatchStartDate} className="h-9 w-full" />
                  <span className="hidden text-slate-400 sm:block">~</span>
                  <DateStepper value={batchEndDate} onChange={setBatchEndDate} className="h-9 w-full" />
                </div>
              </div>
            </div>
            {/* 退出只走右上角关闭：底部不再重复「取消」，只留主操作靠右。 */}
            <div className="flex shrink-0 justify-end gap-2 border-t border-slate-100 p-3">
              <button type="button" onClick={() => void (editingBatchId ? submitEditBatch() : submitCreateBatch())} className="primary-button h-9 px-3" disabled={busy || !batchTitle.trim()}>{busy ? t("liabilityShell.saving") : t("common.save")}</button>
            </div>
          </div>
        </ModalLayer>
      ) : null}

      {paymentBatch ? (
        <ModalLayer className="app-modal-backdrop">
          <div className="app-modal-panel max-w-md">
            <div className="modal-header shrink-0">
              <div>
                <div className="text-sm font-semibold text-slate-800">{t("reimburse.batch.reimburse")}</div>
                <div className="mt-0.5 text-xs text-slate-500">{paymentBatch.title}</div>
              </div>
              <button title={t("table.close")} aria-label={t("table.close")} type="button" onClick={() => setPaymentBatch(null)} className="secondary-button inline-flex h-8 w-8 shrink-0 items-center justify-center px-0" disabled={busy}>
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-6">
                <div className="rounded border border-slate-200 bg-slate-50 px-3 py-2">
                  <div className="text-[11px] text-slate-500">{t("reimburse.batch.paymentDocuments")}</div>
                  <div className="mt-0.5 text-sm font-semibold tabular-nums text-slate-800">{paymentBatchPayableCount}</div>
                </div>
                <div className="rounded border border-slate-200 bg-slate-50 px-3 py-2">
                  <div className="text-[11px] text-slate-500">{t("reimburse.batch.paymentClaimedTotal")}</div>
                  <div className="mt-0.5 text-sm font-semibold tabular-nums text-slate-800">{formatMoneyYuan(paymentClaimedTotal)}</div>
                </div>
                <div className="rounded border border-blue-200 bg-blue-50 px-3 py-2">
                  <div className="text-[11px] text-blue-600">{t("reimburse.batch.paymentApprovedTotal")}</div>
                  <div className="mt-0.5 text-sm font-semibold tabular-nums text-blue-800">{formatMoneyYuan(paymentApprovedTotal)}</div>
                </div>
                <div className="rounded border border-slate-200 bg-slate-50 px-3 py-2">
                  <div className="text-[11px] text-slate-500">{t("reimburse.batch.paymentLinkedTotal")}</div>
                  <div className="mt-0.5 text-sm font-semibold tabular-nums text-slate-800">{formatMoneyYuan(paymentLinkedTransactionTotal)}</div>
                </div>
                <div className="rounded border border-emerald-200 bg-emerald-50 px-3 py-2">
                  <div className="text-[11px] text-emerald-700">{t("reimburse.batch.paymentTransferTotal")}</div>
                  <div className="mt-0.5 text-sm font-semibold tabular-nums text-emerald-800">{formatMoneyYuan(paymentTransferTotal)}</div>
                </div>
                <div className="rounded border border-amber-200 bg-amber-50 px-3 py-2">
                  <div className="text-[11px] text-amber-700">{t("reimburse.batch.paymentFeeTotal")}</div>
                  <div className="mt-0.5 text-sm font-semibold tabular-nums text-amber-800">{formatMoneyYuan(paymentFeeTotal)}</div>
                </div>
                <div className="rounded border border-emerald-200 bg-emerald-50 px-3 py-2">
                  <div className="text-[11px] text-emerald-700">{t("reimburse.batch.paymentActualTotal")}</div>
                  <div className="mt-0.5 text-sm font-semibold tabular-nums text-emerald-800">{formatMoneyYuan(paymentActualTotal)}</div>
                </div>
              </div>
              <div className="overflow-hidden rounded border border-slate-200">
                <div className="grid grid-cols-[minmax(0,1fr)_7rem_7rem_8rem] gap-2 border-b border-slate-200 bg-slate-50 px-3 py-2 text-[11px] font-medium text-slate-500">
                  <span>{t("reimburse.batch.paymentDocument")}</span>
                  <span className="text-right">{t("reimburse.document.claimedAmount")}</span>
                  <span className="text-right">{t("reimburse.document.approvedAmount")}</span>
                  <span className="text-right">{t("reimburse.batch.paymentFeeTotal")}</span>
                </div>
                <div className="max-h-52 overflow-y-auto">
                  {paymentDocuments.map((reimbursement) => (
                    <div key={reimbursement.id} className="grid grid-cols-[minmax(0,1fr)_7rem_7rem_8rem] items-center gap-2 border-b border-slate-100 px-3 py-2 last:border-b-0">
                      <div className="min-w-0">
                        <div className="truncate text-xs font-medium text-slate-700" title={reimbursement.title}>{reimbursement.title}</div>
                        <div className="mt-0.5 text-[11px] text-slate-400">{reimbursement.createdAt.slice(0, 10)}</div>
                      </div>
                      <div className="text-right text-xs tabular-nums text-slate-600">{formatMoneyYuan(reimbursement.totalAmount)}</div>
                      <CalcInput
                        value={paymentApprovedAmounts[reimbursement.id] ?? String(reimbursement.approvedAmount ?? reimbursement.totalAmount)}
                        onChange={(value) => setPaymentApprovedAmounts((current) => ({ ...current, [reimbursement.id]: value }))}
                        hideCalculator
                        inputClassName="h-7 w-full px-1.5 text-right text-xs tabular-nums"
                        ariaLabel={`${t("reimburse.document.approvedAmount")} ${reimbursement.title}`}
                      />
                      <CalcInput
                        value={paymentFees[reimbursement.id] ?? "0"}
                        onChange={(value) => setPaymentFees((current) => ({ ...current, [reimbursement.id]: value }))}
                        hideCalculator
                        inputClassName="h-7 w-full px-1.5 text-right text-xs tabular-nums"
                        ariaLabel={`${t("reimburse.batch.paymentFeeTotal")} ${reimbursement.title}`}
                      />
                    </div>
                  ))}
                </div>
              </div>
              <fieldset>
                <legend className="mb-1 block text-xs font-medium text-slate-600">{t("reimburse.reimburseBalanceDiffMode")}</legend>
                <div className="flex flex-col gap-2 text-xs text-slate-700">
                  <label className="flex items-center gap-2"><input type="radio" name="reimbursement-balance-diff" checked={balanceDiffMode === "loss"} onChange={() => setBalanceDiffMode("loss")} />{t("reimburse.reimburseBalanceDiffLoss")}</label>
                  <label className="flex items-center gap-2"><input type="radio" name="reimbursement-balance-diff" checked={balanceDiffMode === "remain"} onChange={() => setBalanceDiffMode("remain")} />{t("reimburse.reimburseBalanceDiffRemain")}</label>
                </div>
              </fieldset>
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-600">{t("reimburse.reimburseDate")}</label>
                <DateStepper value={reimburseDate} onChange={setReimburseDate} className="h-9 w-full" />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-600">{t("reimburse.cashAccount")}</label>
                <select
                  value={reimburseCashAccountId}
                  onChange={(event) => setReimburseCashAccountId(event.target.value)}
                  className="form-input h-9 w-full"
                >
                  {cashAccountOptions.map((option) => {
                    // 卡号只显示后四位；标签里已经写着的（账户显示格式含尾号）不重复。
                    const tail = accountNumberTail(option.numberMasked);
                    return (
                      <option key={option.id} value={option.id}>
                        {[option.label, option.institutionName, tail && !option.label.includes(tail) ? tail : null, option.kind ? t(`account.kind.${option.kind}`) : null, option.currency].filter(Boolean).join(" · ")}
                      </option>
                    );
                  })}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-600">{t("reimburse.batch.paymentNote")}</label>
                <textarea
                  value={reimburseNote}
                  onChange={(event) => setReimburseNote(event.target.value)}
                  className="form-textarea min-h-[4.5rem] resize-y"
                />
              </div>
            </div>
            <div className="flex shrink-0 items-center justify-end gap-2 border-t border-slate-100 p-3">
              <button type="button" onClick={() => { void submitBatchPayment(); }} className="primary-button h-9 px-3" disabled={busy || !reimburseCashAccountId || paymentBatchPayableCount === 0}>
                {busy ? t("liabilityShell.saving") : t("reimburse.batch.reimburseConfirm")}
              </button>
            </div>
          </div>
        </ModalLayer>
      ) : null}

      {printTarget ? (
        <ReimbursementPreview
          reimbursement={printTarget}
          counterpartyName={objectName}
          onClose={() => setPrintTarget(null)}
        />
      ) : null}

      {linkingReimbursement ? (
        <ModalLayer className="app-modal-backdrop">
          <div className="app-modal-panel max-w-3xl">
            <div className="modal-header shrink-0">
              <div>
                <div className="text-sm font-semibold text-slate-800">{t("reimburse.source.add")}</div>
                <div className="mt-0.5 text-xs text-slate-500">{linkingReimbursement.title}</div>
              </div>
              <button
                type="button"
                onClick={() => { setLinkingReimbursementId(null); setLinkTransactionIds([]); }}
                className="secondary-button inline-flex h-8 w-8 shrink-0 items-center justify-center px-0"
                disabled={busy}
                title={t("table.close")}
                aria-label={t("table.close")}
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
              <section>
                <div className="mb-1 text-xs font-medium text-slate-600">{t("reimburse.source.linkedTransactions")}</div>
                {linkingReimbursement.linkedTransactions.length ? (
                  <div className="divide-y divide-slate-100 rounded border border-slate-200">
                    {linkingReimbursement.linkedTransactions.map((item) => (
                      <div key={item.txRecordId} className="flex items-center justify-between gap-3 px-2 py-1.5 text-xs">
                        <span className="min-w-0 truncate text-slate-600">{item.date} · {item.categoryName ?? "-"} · {formatMoneyYuan(item.amount)}{item.note ? ` · ${item.note}` : ""}</span>
                        <button
                          type="button"
                          className="secondary-button h-6 shrink-0 px-2 text-xs"
                          disabled={busy || linkingReimbursement.status !== "pending"}
                          onClick={() => {
                            if (window.confirm(t("reimburse.source.unlinkConfirm"))) void unlinkTransaction(linkingReimbursement, item.txRecordId);
                          }}
                        >
                          {t("reimburse.source.unlink")}
                        </button>
                      </div>
                    ))}
                  </div>
                ) : <div className="rounded border border-dashed border-slate-200 px-3 py-4 text-center text-xs text-slate-400">{t("reimburse.source.noLinkedTransactions")}</div>}
              </section>
              <section>
                <div className="mb-1 flex items-center gap-2">
                  <div className="text-xs font-medium text-slate-600">{t("reimburse.source.selectTransaction")}</div>
                  <input
                    type="search"
                    value={linkCandidateQuery}
                    onChange={(event) => setLinkCandidateQuery(event.target.value)}
                    placeholder={t("reimburse.source.searchPlaceholder")}
                    className="ml-auto h-6 w-44 rounded border border-slate-200 bg-white px-2 text-xs text-slate-700 placeholder:text-slate-400 focus:border-slate-400 focus:outline-none"
                  />
                </div>
                <div className="max-h-64 overflow-y-auto rounded border border-slate-200">
                  {linkCandidateOptions.map((candidate) => (
                    <label key={candidate.id} className="flex cursor-pointer items-start gap-2 border-b border-slate-100 px-2 py-1.5 text-xs last:border-b-0 hover:bg-slate-50">
                      <input
                        type="checkbox"
                        checked={linkTransactionIds.includes(candidate.id)}
                        onChange={(event) => setLinkTransactionIds((current) => event.target.checked ? [...current, candidate.id] : current.filter((id) => id !== candidate.id))}
                        disabled={busy || linkingReimbursement.status !== "pending"}
                        className="mt-0.5"
                      />
                      <span className="min-w-0 text-slate-600">{candidate.date} · {candidate.categoryName ?? "-"} · <span className="tabular-nums">{formatMoneyYuan(candidate.amount)}</span>{candidate.note ? ` · ${candidate.note}` : ""}</span>
                    </label>
                  ))}
                  {linkCandidateOptions.length === 0 ? (
                    <div className="px-3 py-4 text-center text-xs text-slate-400">{t("reimburse.source.noCandidates")}</div>
                  ) : null}
                </div>
              </section>
            </div>
            <div className="flex justify-end gap-2 border-t border-slate-100 p-3">
              <button
                type="button"
                onClick={() => { if (linkTransactionIds.length > 0) void linkTransactions(linkingReimbursement, linkTransactionIds); }}
                className="primary-button h-9 px-3"
                disabled={busy || linkingReimbursement.status !== "pending" || linkTransactionIds.length === 0}
              >
                {busy ? t("liabilityShell.saving") : t("reimburse.source.link")}
              </button>
            </div>
          </div>
        </ModalLayer>
      ) : null}

      {editorReimb ? (
        <ReimbursementDocumentModal
          reimbursement={editorReimb}
          batches={data?.batches ?? []}
          candidates={data?.candidates ?? []}
          mode={approvalTarget ? "audit" : "edit"}
          auditAmount={approvedAmount}
          onAuditAmountChange={setApprovedAmount}
          auditDate={approvalDate}
          onAuditDateChange={setApprovalDate}
          auditNote={approvalNote}
          onAuditNoteChange={setApprovalNote}
          onAuditSubmit={() => void submitApproval()}
          onCancelApproval={() => void submitCancelApproval()}
          canCancelApproval={approvalTarget?.approvedAmount != null && approvalTarget.status !== "reimbursed"}
          auditBusy={busy}
          actions={{
            saveDocument: actions.saveDocument,
            update: actions.update,
            updateItem: actions.updateItem,
            createItem: actions.createItem,
            deleteItem: actions.deleteItem,
            linkTransaction: actions.linkTransaction,
            linkTransactions: actions.linkTransactions,
            unlinkTransaction: actions.unlinkTransaction,
          }}
          onClose={() => {
            setApprovalTarget(null);
            setEditingReimbId(null);
          }}
          onSaved={async () => { await load(editorReimb.advanceAccountId ?? undefined); }}
        />
      ) : null}

      {batchPrintDocs ? (
        <ReimbursementBatchPrintPortal
          reimbursements={batchPrintDocs}
          counterpartyNameFallback={objectName}
          onDone={() => setBatchPrintDocs(null)}
        />
      ) : null}

      {batchApproveOpen ? (
        <ModalLayer className="app-modal-backdrop">
          <div className="app-modal-panel max-w-xl">
            <div className="modal-header shrink-0">
              <div>
                <div className="text-sm font-semibold text-slate-800">{t("reimburse.document.batchApprove")}</div>
                <div className="mt-0.5 text-xs text-slate-500">{t("reimburse.table.batchTitle", { title: selectedBatch?.title ?? "" })}</div>
              </div>
              <button
                type="button"
                onClick={() => setBatchApproveOpen(false)}
                className="secondary-button inline-flex h-8 w-8 shrink-0 items-center justify-center px-0"
                disabled={busy}
                title={t("table.close")}
                aria-label={t("table.close")}
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-xs font-medium text-slate-600">{t("reimburse.document.approvalDate")}</label>
                  <DateStepper value={batchApproveDate} onChange={setBatchApproveDate} className="h-9 w-full" />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-slate-600">{t("reimburse.document.approvalNote")}</label>
                  <input value={batchApproveNote} onChange={(event) => setBatchApproveNote(event.target.value)} className="form-input h-9 w-full" />
                </div>
              </div>
              <div className="overflow-hidden rounded border border-slate-200">
                <div className="grid grid-cols-[minmax(0,1fr)_7rem_7rem] gap-2 border-b border-slate-200 bg-slate-50 px-3 py-2 text-[11px] font-medium text-slate-500">
                  <span>{t("reimburse.document.number")}</span>
                  <span className="text-right">{t("reimburse.document.claimedAmount")}</span>
                  <span className="text-right">{t("reimburse.document.approvedAmount")}</span>
                </div>
                {selectedPendingDocuments.map((reimbursement) => (
                  <div key={reimbursement.id} className="grid grid-cols-[minmax(0,1fr)_7rem_7rem] items-center gap-2 border-b border-slate-100 px-3 py-2 last:border-b-0">
                    <div className="min-w-0 truncate text-xs font-medium text-slate-700" title={reimbursement.title}>{reimbursement.documentNumber || reimbursement.title || "-"}</div>
                    <div className="text-right text-xs tabular-nums text-slate-600">{formatMoneyYuan(reimbursement.totalAmount)}</div>
                    <CalcInput
                      value={batchApproveAmounts[reimbursement.id] ?? String(reimbursement.totalAmount)}
                      onChange={(value) => setBatchApproveAmounts((current) => ({ ...current, [reimbursement.id]: value }))}
                      placeholder="0.00"
                      label={t("reimburse.document.approvedAmount")}
                      precision={2}
                      inputClassName="text-right text-xs"
                    />
                  </div>
                ))}
              </div>
            </div>
            <div className="flex justify-end gap-2 border-t border-slate-100 p-3">
              <button type="button" onClick={() => void submitBatchApprove()} className="primary-button h-9 px-3" disabled={busy || selectedPendingDocuments.length === 0}>
                {busy ? t("liabilityShell.saving") : t("reimburse.document.audit")}
              </button>
            </div>
          </div>
        </ModalLayer>
      ) : null}
    </div>
  );
}
