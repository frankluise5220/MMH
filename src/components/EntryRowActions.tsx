"use client";

import { useState } from "react";
import { Pencil, Trash2 } from "lucide-react";
import { ROW_ACTION_BUTTON_BOX_CLASS } from "@/components/AdvancedDataTable";
import { TABLE_HINT_MAX_SHOWS, useHint } from "@/components/HintLayer";
import { BasicDetailReconcileLockButton } from "@/components/BasicDetailSelection";
import { deleteEntriesWithLinkedPrompt, getDeleteRefreshAccountIds, getDeleteRefreshEntryIds } from "@/lib/api/entries-delete";
import { setEntryModalReconciledReadOnly } from "@/lib/client/entryModalLock";
import { dispatchFinanceDataChanged } from "@/lib/client/refresh";
import { recordRecentAccounts } from "@/lib/client/recentAccounts";
import { useI18n } from "@/lib/i18n";
import type { InsuranceAction } from "@/lib/insurance/transaction";

export type EditPayload = {
  requestId?: string;
  entryId: string;
  /** 该记录已「对账」锁定：编辑窗只读（可查看，不可改）。 */
  reconciledReadOnly?: boolean;
  transactionId?: string;
  cashEntryId?: string | null;
  businessTransactionId?: string | null;
  targetEntryId?: string;
  type: "expense" | "income" | "advance" | "transfer" | "combined_repay" | "fx" | "investment";
  date: string;
  confirmDate?: string;
  postedAt?: string | null;
  amount: number;
  note: string;
  businessNote?: string | null;
  toNote?: string;
  accountId?: string;
  accountName?: string;
  accountLabel?: string;
  categoryId?: string;
  categoryName?: string;
  counterpartyInstitutionId?: string;
  /** Advance (代付) settlement account picked in the dialog; empty = auto resolve/create. */
  advanceAccountId?: string;
  fromAccountId?: string;
  fromAccountName?: string;
  toAccountId?: string;
  toAccountName?: string;
  hasFundDetail?: boolean;
  cashAccountId?: string;
  fundCode?: string;
  fundName?: string;
  wealthProductId?: string | null;
  depositProductId?: string | null;
  metalTypeId?: string | null;
  metalTypeName?: string | null;
  metalUnitId?: string | null;
  metalUnitName?: string | null;
  metalQuantity?: number | null;
  metalUnitPrice?: number | null;
  metalFee?: number | null;
  insuranceProductId?: string | null;
  insuranceAction?: InsuranceAction;
  insuranceProductName?: string;
  fundSubtype?: string;
  fundUnits?: number;
  fundNav?: number;
  depositAnnualRate?: number;
  depositInterest?: number;
  depositSourceEntryId?: string | null;
  depositMaturityAction?: string | null;
  depositInterestPayoutFrequency?: string | null;
  depositInterestCalcBasis?: string | null;
  /** 关联固定资产的支出：编辑窗回填开关、资产账户与资产。 */
  fixedAssetLinked?: boolean;
  fixedAssetAccountId?: string;
  fixedAssetAssetId?: string;
  fundFee?: number;
  fundConfirmDate?: string;
  fundArrivalDate?: string | null;
  fundSourceEntryId?: string | null;
  fundArrivalAmount?: number | null;
  fundProductType?: string;
  /** 债券存单归属：子行（付息/赎回/核销）指回所属存单，编辑时据此预选存单。 */
  sourceBondTransactionId?: string | null;
  /** 债券侧品种：`repo` = 逆回购借出行，编辑走逆回购窗口而不是债券窗。 */
  bondTransactionId?: string | null;
  bondRedeemed?: boolean;
  bondInstrumentKind?: string | null;
  bondTermDays?: number | null;
  bondMaturityDate?: string | null;
  /** 债券/逆回购存单的买入口径本金（逆回购借出腿现金金额含手续费，编辑用本金）。 */
  bondPrincipalAmount?: number | null;
  /** 逆回购编辑落点：回款行指回原存单的借出腿，保存仍改那张存单。 */
  bondEditEntryId?: string | null;
  /** 逆回购两侧账户：回款行的收/付账户是现金侧，不能拿行上的账户推股票账户。 */
  bondStockAccountId?: string | null;
  bondCashAccountId?: string | null;
  source?: string | null;
  linkedCandidateEntries?: Array<{
    id?: string;
    date: string;
    createdAt?: string | null;
    fundConfirmDate?: string | null;
    fundArrivalDate?: string | null;
    fundCode: string;
    fundSubtype: string;
    fundUnits: number | null;
    source: string | null;
    accountId?: string | null;
    toAccountId?: string | null;
    fundSourceEntryId?: string | null;
    amount?: number;
  }>;
  tagIds?: string[];
  /** 合并还款汇总行：本次编辑对应的一整组转账（同一 `transferGroupId`）。 */
  repayGroupId?: string | null;
  repayGroupRows?: Array<{ accountId: string; amount: number; voucher: number }>;
  currency?: string | null;
  /** 转入卡侧的入账币种（目标子户币种）：跨币种还款行编辑回填用。 */
  arrivalCurrency?: string | null;
  originalCurrency?: string | null;
  originalAmount?: number | null;
  voucherAmount?: number | null;
  /** 原消费自带的消费分期方案；非空表示已分期，编辑窗里分期开关只读。 */
  installmentPlan?: {
    id: string;
    status: string;
    principal: number;
    totalRuns: number;
    rateType: string;
    rate: number;
    originalAmount: number;
  } | null;
  locationId?: string;
  locationName?: string;
  tags?: Array<{
    id?: string;
    tagId?: string;
    name?: string | null;
    label?: string | null;
    color?: string | null;
    Tag?: { name?: string | null; color?: string | null } | null;
  }>;
};

export function dispatchEntryEdit({
  entryId,
  edit,
  customEditEvent,
}: {
  entryId: string;
  edit?: Omit<EditPayload, "entryId">;
  customEditEvent?: { name: string; detail: Record<string, unknown> };
}) {
  // 已「对账」锁定的记录：编辑窗只读（可查看，不可改）。服务端另有硬守卫。
  setEntryModalReconciledReadOnly(Boolean(
    edit?.reconciledReadOnly || customEditEvent?.detail?.reconciledReadOnly,
  ));
  if (customEditEvent) {
    window.dispatchEvent(new CustomEvent(customEditEvent.name, { detail: customEditEvent.detail }));
    return;
  }
  if (!edit) return;
  const editEntryId = edit.targetEntryId || entryId;
  const requestId = `edit-${editEntryId}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const detail = { requestId, entryId: editEntryId, ...edit } satisfies EditPayload;

  const pt = edit.fundProductType;
  if (edit.type === "investment" && (edit.source === "insurance" || edit.insuranceProductId)) {
    window.dispatchEvent(new CustomEvent("mmh:insurance:edit", { detail }));
  } else if (edit.type === "investment" && pt === "bond" && edit.bondInstrumentKind === "repo") {
    // 逆回购借出行：没有债券产品，走债券编辑窗会卡在「年化/到期日必填」上，
    // 直接交给逆回购窗口回填存单条款。回款行仍走债券窗（它不改条款）。
    const codeMatch = String(edit.fundName ?? edit.note ?? "").match(/(\d{6}|[A-Z]{2}\d{3})/);
    window.dispatchEvent(new CustomEvent("mmh:repo:edit", {
      detail: {
        entryId: editEntryId,
        lotId: edit.bondTransactionId ?? edit.businessTransactionId ?? null,
        stockAccountId: edit.bondStockAccountId ?? edit.toAccountId ?? edit.accountId ?? null,
        cashAccountId: edit.bondCashAccountId ?? edit.cashAccountId ?? edit.accountId ?? null,
        code: codeMatch?.[1] ?? null,
        principal: edit.bondPrincipalAmount ?? Math.abs(Number(edit.amount) || 0),
        tradeDate: edit.date,
        termDays: edit.bondTermDays ?? null,
        maturityDate: edit.bondMaturityDate ?? null,
        settled: Boolean(edit.bondRedeemed),
        note: edit.note ?? "",
        reconciledReadOnly: edit.reconciledReadOnly,
      },
    }));
  } else if (edit.type === "investment" && pt === "bond") {
    window.dispatchEvent(new CustomEvent("mmh:bond:edit", { detail }));
  } else if (edit.type === "investment" && (pt === "wealth" || pt === "advisor")) {
    // 投顾渠道已收口（2026-11-03）：advisor 行走理财编辑窗（数据层同链路）。
    window.dispatchEvent(new CustomEvent("mmh:wealth:edit", { detail }));
  } else if (edit.type === "investment" && pt === "deposit") {
    window.dispatchEvent(new CustomEvent("mmh:deposit:edit", { detail }));
  } else if (edit.type === "investment") {
    window.dispatchEvent(new CustomEvent("mmh:investment:edit", { detail }));
  } else {
    window.dispatchEvent(new CustomEvent("mmh:transaction:edit", { detail }));
  }
}

export function EntryRowActions({
  entryId,
  edit,
  customEditEvent,
  onEditRequest,
  reconciled = false,
  contextAccountId,
  deleteEntryIds,
  deleteConfirmTitle,
  deleteConfirmMessage,
}: {
  entryId: string;
  edit?: Omit<EditPayload, "entryId">;
  customEditEvent?: { name: string; detail: Record<string, unknown> };
  /**
   * 明细列表返回的是瘦身行（不含编辑态字段），点编辑时由调用方先按 id 取完整记录、
   * 再构造 payload。传了这个回调就完全交给它，不再用行上的 `edit` 直接开窗。
   */
  onEditRequest?: (options: { reconciledReadOnly: boolean }) => void | Promise<void>;
  /**
   * 该记录背后的现金流水已「对账」锁定。
   *
   * 投资/资产类视图（基金、理财、债券、存款、房产、保险、负债）的明细行就是背后的
   * 现金流水，锁定状态不一定在 `edit.reconciledReadOnly` 里，由调用方用
   * `useEntryReconcileState` 查出来传进来；行内锁标记就是在这些视图里就地解锁的入口。
   */
  reconciled?: boolean;
  contextAccountId?: string | null;
  /**
   * 删除时要带上的全部流水 id。合并还款汇总行没有自己的 TxRecord：删一行等于删整组，
   * 传这一组的各腿 id（券包收入腿由服务端按 voucherSourceEntryId 一并带走）。
   */
  deleteEntryIds?: string[];
  /** 合并还款汇总行删除时的确认框标题 / 正文：要说明整组一起删、两边同时消失。 */
  deleteConfirmTitle?: string;
  deleteConfirmMessage?: string;
}) {
  const [deleting, setDeleting] = useState(false);
  const { t } = useI18n();
  // 已「对账」锁定：编辑窗仍可打开（只读查看），但删除按钮禁用。
  const locked = Boolean(edit?.reconciledReadOnly || reconciled);
  // 行内操作按钮：尺寸跟随 ADT 行高档位（20/22/24），始终正方形且不许被压窄。
  const actionButtonClass = `${ROW_ACTION_BUTTON_BOX_CLASS} bg-white disabled:opacity-50`;
  const editLabel = locked ? t("reconcile.readOnlyNotice") : t("insuranceShell.editButton");
  const deleteLabel = locked ? t("reconcile.lockedError") : deleting ? t("ledgerSwitch.deleting") : t("depositShell.deleteButton");
  // 编辑 / 删除是纯操作说明提示：统一走 HintLayer 深色药丸，累计展示两次后不再弹出。
  const editHint = useHint("row-action:entry-edit", [{ id: "edit", label: editLabel }], { maxShows: TABLE_HINT_MAX_SHOWS });
  const deleteHint = useHint("row-action:entry-delete", [{ id: "delete", label: deleteLabel }], { maxShows: TABLE_HINT_MAX_SHOWS });

  function onEdit() {
    if (onEditRequest) {
      void Promise.resolve(onEditRequest({ reconciledReadOnly: locked })).catch((error) => {
        console.error("Load entry detail for edit failed:", error);
      });
      return;
    }
    // 锁定状态可能是调用方查出来的（投资/资产视图），一并带进编辑事件，让弹窗只读。
    dispatchEntryEdit({
      entryId,
      edit: edit ? { ...edit, reconciledReadOnly: locked } : edit,
      customEditEvent: customEditEvent
        ? {
            name: customEditEvent.name,
            detail: { ...customEditEvent.detail, reconciledReadOnly: Boolean(customEditEvent.detail?.reconciledReadOnly || locked) },
          }
        : undefined,
    });
  }

  async function onDelete() {
    if (deleting) return;

    const targetEntryIds = deleteEntryIds && deleteEntryIds.length > 0 ? deleteEntryIds : [entryId];
    setDeleting(true);
    try {
      const data = await deleteEntriesWithLinkedPrompt({
        entryIds: targetEntryIds,
        confirmMessage: deleteConfirmMessage ?? t("entryRowActions.deleteConfirm"),
        confirmTitle: deleteConfirmTitle,
        t,
      });
      if (!data?.ok) {
        if (data?.code === "DELETE_CANCELLED" || data?.error === "已取消删除") return;
        throw new Error(data?.error ?? t("entryRowActions.deleteFailed"));
      }
      const refreshEntryIds = getDeleteRefreshEntryIds(data, targetEntryIds);
      const deleteAccountIds = getDeleteRefreshAccountIds(data);
      recordRecentAccounts(deleteAccountIds);
      dispatchFinanceDataChanged({ reason: "entry-delete", accountIds: deleteAccountIds, deletedEntryIds: refreshEntryIds, entryIds: refreshEntryIds });

    } catch (e) {
      const msg =
        e instanceof Error
          ? e.name === "AbortError"
            ? t("entryRowActions.timeout")
            : e.message
          : t("entryRowActions.deleteFailed");
      window.alert(msg);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="flex shrink-0 items-center gap-1">
      {/*
        只有调用方明确声明「已锁定」时才渲染锁标记：现金明细页（DetailViewClient）自己会渲染
        行内锁，这里再渲染就会重复。`edit.reconciledReadOnly` 只用来禁用删除 / 只读编辑。
      */}
      {reconciled ? (
        <BasicDetailReconcileLockButton entryId={entryId} reconciled contextAccountId={contextAccountId} />
      ) : null}
      {edit || customEditEvent ? (
        <button
          className={`${actionButtonClass} border-slate-200 text-slate-700 hover:bg-slate-50`}
          type="button"
          onClick={onEdit}
          {...editHint}
          aria-label={editLabel}
        >
          <Pencil />
        </button>
      ) : null}
      <button
        className={`${actionButtonClass} border-red-200 text-red-700 hover:bg-red-50`}
        disabled={deleting || locked}
        type="button"
        onClick={onDelete}
        {...deleteHint}
        aria-label={deleteLabel}
      >
        <Trash2 />
      </button>
    </div>
  );
}
