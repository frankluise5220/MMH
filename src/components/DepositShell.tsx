"use client";

import { useCallback, useEffect, useMemo,  useState, type ReactNode } from "react";
import { ArrowDownLeft, ArrowUpRight, Coins, Landmark, Library, Repeat, SlidersHorizontal, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";

import {
  ADVANCED_TABLE_HEAD_SURFACE_CLASS,
  AdvancedDataTable,
  AdvancedDataTableSelectionBadge,
  ROW_ACTION_BUTTON_BOX_CLASS,
  TRANSACTION_DATE_DESC_SORT,
  type AdvancedDataTableColumn,
  type AdvancedDataTableSummaryRow,
} from "./AdvancedDataTable";
import { BatchReplacePopoverButton, type BatchReplaceFieldConfig, type BatchReplaceOption } from "./BatchReplacePopoverButton";
import { BATCH_ACCOUNT_SELECT_BEHAVIOR, toBatchAccountOptions } from "@/lib/batch-account-options";
import { BusinessLinkActionButton } from "./BusinessLinkActionButton";
import { DetailTablePaginationControls } from "./DetailTablePaginationControls";
import { EntryRowActions } from "./EntryRowActions";
import { useIsMobileDevice } from "./DeviceKindProvider";
import { MobileRecordCards, MobileSummaryGrid } from "./mobile/MobileRecordCards";
import { ProductLibraryModal } from "./ProductLibraryModal";
import { ResizableVerticalSplit } from "./ResizableVerticalSplit";
import { deleteEntriesWithLinkedPrompt, getDeleteRefreshAccountIds, getDeleteRefreshEntryIds } from "@/lib/api/entries-delete";
import {
  dispatchFinanceDataChanged,
  dispatchBatchEntryChange,
  financeChangeAffectsAccount,
  financeChangeNeedsRowRefresh,
  FINANCE_DATA_CHANGED_EVENT,
  type FinanceDataChangedDetail,
} from "@/lib/client/refresh";
import { useEntryReconcileState } from "@/lib/client/use-entry-reconcile-state";
import { amountToneClass as amountClass } from "@/lib/client/colors";
import {
  parseDepositInterestPayout,
} from "@/lib/deposit-interest-payout";
import { formatMoney } from "@/lib/format";
import { useI18n } from "@/lib/i18n";
import { useDetailPagination } from "@/lib/client/use-detail-pagination";

type DepositEntry = {
  id: string;
  date: string;
  typeLabel: string;
  fundName: string;
  /**
   * 明细行的「入账日期」= 该笔流水的 fundArrivalDate：
   * 存入行是到期日（本息到账日）、取出行是实际到账日。
   * 明细表不展示「到期日」（那是存单表的列），避免同一列在两张表里含义漂移。
   */
  arrivalDate?: string | null;
  cashAccountLabel: string;
  /** 账户单元格的 hover：只含标签里没显示的字段（所有人 / 账户类型）。 */
  cashAccountTitle?: string | null;
  note: string;
  amount: number;
  balance?: number | null;
  depositSourceEntryId?: string | null;
  businessTransactionId?: string | null;
  businessLinkCount?: number;
  businessLinkLabels?: string[];
  edit?: {
    type: "investment" | "expense" | "income" | "transfer";
    date: string;
    amount: number;
    note: string;
    accountId?: string;
    cashAccountId?: string;
    fundName?: string;
    fundArrivalDate?: string | null;
    fundProductType?: string;
    fundSubtype?: string;
    categoryId?: string;
    categoryName?: string;
    toAccountId?: string;
    toAccountName?: string;
    /** 存款「利息收入/取出」腿的存单归属，编辑时据此预选存单、提交时保留绑定。 */
    depositSourceEntryId?: string | null;
    source?: string | null;
  };
};

type DepositLot = {
  id: string;
  label: string;
  fundName: string;
  subLabel?: string;
  depositProductId?: string | null;
  startDate?: string | null;
  maturityDate?: string | null;
  maturityAction?: string | null;
  interestPayoutFrequency?: string | null;
  interestCalcBasis?: string | null;
  originalAmount: number;
  remainingAmount: number;
  annualRate?: number | null;
  expectedInterest?: number | null;
  takenInterest?: number | null;
  status: "open" | "closed";
  depositAccountId?: string;
  depositAccountLabel?: string;
  relatedEntryIds?: string[];
};

type DepositBatchField = "date" | "cashAccountId" | "amount" | "remark";

type LotTab = "held" | "expired";

const DEPOSIT_ENTRY_COLUMN_SETTINGS_EVENT = "mmh:deposit-entries:column-settings";

export function DepositShell({
  accountId,
  accountLabel,
  institutionName,
  institutionId,
  entries,
  lots,
  cashAccounts = [],
  cashAccountSSOptions,
  renewAction,
  payInterestAction,
}: {
  accountId: string;
  accountLabel: string;
  institutionName?: string;
  /** 当前存款账户所属机构，用作产品库新建产品时的默认机构 */
  institutionId?: string | null;
  entries: DepositEntry[];
  lots: DepositLot[];
  cashAccounts?: Array<{ id: string; label: string; subLabel?: string; title?: string; hoverTitle?: string }>;
  /** 与表单同源的账户下拉选项（带副标题、悬浮全名与分组），批量修改账户时使用 */
  cashAccountSSOptions?: ReadonlyArray<any>;
  renewAction?: (formData: FormData) => Promise<{ ok: true } | { ok: false; error: string }>;
  payInterestAction?: (formData: FormData) => Promise<{ ok: true } | { ok: false; error: string }>;
}) {
  const [selectedLotId, setSelectedLotId] = useState<string | null>(null);
  const [productLibraryOpen, setProductLibraryOpen] = useState(false);
  const [lotTab, setLotTab] = useState<LotTab>("held");
  const [selectedEntryIds, setSelectedEntryIds] = useState<Set<string>>(new Set());
  const [linkingIds, setLinkingIds] = useState<Set<string>>(new Set());
  const [entryRowCount, setEntryRowCount] = useState(0);

  const { t } = useI18n();
  const router = useRouter();
  const isMobileDevice = useIsMobileDevice();
  const formatText = useCallback((key: string, values?: Record<string, string | number>) => {
    let text = t(key) as string;
    if (!values) return text;
    for (const [name, value] of Object.entries(values)) {
      text = text.split(`{${name}}`).join(String(value));
    }
    return text;
  }, [t]);

  const selectedLot = useMemo(
    () => lots.find((lot) => lot.id === selectedLotId) ?? null,
    [lots, selectedLotId],
  );

  const maturityActionLabel = useCallback(
    (action: string | null | undefined) => {
      if (action === "renew_principal") return t("deposit.maturityAction.renewPrincipal");
      if (action === "renew_principal_interest") return t("deposit.maturityAction.renewPrincipalInterest");
      return t("deposit.maturityAction.redeem");
    },
    [t],
  );

  const payoutFrequencyLabel = useCallback(
    (frequency: string | null | undefined) => {
      const parsed = parseDepositInterestPayout(frequency);
      if (parsed.kind !== "periodic") return t("deposit.payoutFrequency.maturity");
      const unitKey =
        parsed.unit === "day"
          ? "depositForm.termUnit.day"
          : parsed.unit === "week"
            ? "depositForm.termUnit.week"
            : parsed.unit === "year"
              ? "depositForm.termUnit.year"
              : "depositForm.termUnit.month";
      if (parsed.interval <= 1) {
        return parsed.unit === "day"
          ? t("deposit.payoutFrequency.daily")
          : parsed.unit === "week"
            ? t("deposit.payoutFrequency.weekly")
            : parsed.unit === "year"
              ? t("deposit.payoutFrequency.yearly")
              : t("deposit.payoutFrequency.monthly");
      }
      return t("deposit.payoutFrequency.everyN", {
        interval: String(parsed.interval),
        unit: t(unitKey),
      });
    },
    [t],
  );

  /**
   * 存单行「续存」：打开存款弹窗（存入表单），把新存单要素全部预填好 ——
   * 取出日取旧存单到期日、金额取本息、利率/期限/到期方式/付息方式/产品沿用旧存单。
   * 用户点确定后，旧存单在取出日结清（明细保留），同时建出一张新存单。
   *
   * 与「取回」一样走 `mmh:deposit:create` 事件链路（弹窗挂在记账页 /
   * DepositEntryHost 上），只是多带 defaultRenewLotId 一组续存字段。
   */
  const openRenewModal = useCallback(
    (lot: DepositLot) => {
      if (!renewAction) return;
      window.dispatchEvent(
        new CustomEvent("mmh:deposit:create", {
          detail: {
            requestId: `deposit-renew-${lot.id}-${Date.now()}`,
            defaultSubtype: "buy",
            defaultRenewLotId: lot.id,
            defaultRenewFundName: lot.fundName,
            defaultRenewProductId: lot.depositProductId ?? "",
            defaultRenewStartDate: lot.startDate ?? "",
            defaultRenewMaturityDate: lot.maturityDate ?? "",
            defaultRenewPrincipal: lot.remainingAmount > 0 ? lot.remainingAmount : lot.originalAmount,
            defaultRenewAnnualRate: lot.annualRate ?? 0,
            defaultRenewMaturityAction: lot.maturityAction ?? "",
            defaultRenewPayoutFrequency: lot.interestPayoutFrequency ?? "",
            defaultRenewCalcBasis: lot.interestCalcBasis ?? "",
            defaultDepositAccountId: lot.depositAccountId ?? "",
          },
        }),
      );
    },
    [renewAction],
  );

  const openPayInterestModal = useCallback(
    (lot: DepositLot) => {
      if (!payInterestAction) return;
      // 「记利息」已收进存款窗口的第三个 FT 页签（2026-12-23 用户裁定：操作收拢，
      // 一个入口全包含）。这里改为派发同一事件链路，预选这张存单。
      window.dispatchEvent(
        new CustomEvent("mmh:deposit:create", {
          detail: {
            requestId: `deposit-pay-interest-${lot.id}-${Date.now()}`,
            defaultSubtype: "payInterest",
            defaultRedeemLotId: lot.id,
            defaultDepositAccountId: lot.depositAccountId ?? "",
          },
        }),
      );
    },
    [payInterestAction],
  );

  /**
   * 存单行「取回」：直接打开存款弹窗的取出模式，并预选这张存单。
   *
   * 走的是与右上角入口相同的 `mmh:deposit:create` 事件链路（弹窗由记账页 /
   * DepositEntryHost 挂在同一页），只是多带一个 defaultRedeemLotId；
   * 弹窗收到后会把账户、金额（剩余本金）一并预填。
   */
  const openRedeemModal = useCallback((lot: DepositLot) => {
    window.dispatchEvent(
      new CustomEvent("mmh:deposit:create", {
        detail: {
          requestId: `deposit-redeem-${lot.id}-${Date.now()}`,
          defaultSubtype: "redeem",
          defaultRedeemLotId: lot.id,
          defaultDepositAccountId: lot.depositAccountId ?? "",
        },
      }),
    );
  }, []);

  const heldLots = useMemo(() => lots.filter((lot) => lot.status === "open"), [lots]);
  const expiredLots = useMemo(() => lots.filter((lot) => lot.status === "closed"), [lots]);
  const visibleLots = lotTab === "held" ? heldLots : expiredLots;

  function switchLotTab(tab: LotTab) {
    setLotTab(tab);
    setSelectedLotId(null);
  }

  const visibleEntries = useMemo(() => {
    if (!selectedLot) return entries;
    const relatedIds = new Set(selectedLot.relatedEntryIds ?? [selectedLot.id]);
    return entries.filter((entry) =>
      relatedIds.has(entry.id) || entry.depositSourceEntryId === selectedLot.id,
    );
  }, [entries, selectedLot]);
  const visibleEntryIds = useMemo(() => visibleEntries.map((entry) => entry.id), [visibleEntries]);
  // 存款明细行就是背后的现金流水：现金明细页锁定的记录，这里同样要显示锁并能就地解锁。
  const { isReconciled } = useEntryReconcileState(visibleEntryIds);

  // 换一张存单要回到第一页，effect 挪到分页状态点之后声明（见下方 entryPager）。

  // Prune selections that no longer exist after data refreshes.
  useEffect(() => {
    setSelectedEntryIds((prev) => {
      if (prev.size === 0) return prev;
      const validIds = new Set(visibleEntries.map((entry) => entry.id));
      const next = new Set(Array.from(prev).filter((id) => validIds.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [visibleEntries]);

  // Refresh the server-rendered deposit view after any finance data change
  // (edits via EntryRowActions, batch operations, deposits created elsewhere).
  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<FinanceDataChangedDetail>).detail ?? {};
      // 只排除明确不动行文本的事件（行情 / 净值、对账锁）。balanceChanged === false
      // 只说明余额字段没变，备注 / 分类 / 标签仍可能改了，不能整表跳过。
      if (!financeChangeNeedsRowRefresh(detail)) return;
      if (!financeChangeAffectsAccount(detail, accountId)) return;
      router.refresh();
    };
    window.addEventListener(FINANCE_DATA_CHANGED_EVENT, handler);
    return () => window.removeEventListener(FINANCE_DATA_CHANGED_EVENT, handler);
  }, [accountId, router]);

  // Pagination state is owned here for the header controls; the actual slicing
  // happens INSIDE AdvancedDataTable (rows must be the FULL set, exactly like
  // StockHoldingsPanel — slicing here too would collapse ADT's pageCount to 1).
  // 页码 / 每页行数 / 全部只有这一个状态点：自适应由表格回报的容量推动，
  // 手选与「全部」是用户事件，三者共用同一个写入口（见 useDetailPagination）。
  const entryPager = useDetailPagination({
    scopeKey: "deposit",
    // 手机端没有表格回报容量，直接按明细条数给页码上限。
    rowCount: isMobileDevice ? visibleEntries.length : entryRowCount,
    // 这张表自己记住行数（按账户），刷新 / 编辑保存后不被默认值覆盖。
    persistScope: `${accountId}:deposit:entries`,
  });

  // 换一张存单：回到第一页（每页行数保持用户或视口当前的选择）。
  const goEntryPage = entryPager.goPage;
  useEffect(() => {
    goEntryPage(1);
  }, [selectedLotId, goEntryPage]);

  const cashBatchAccountOptions = useMemo<BatchReplaceOption[]>(() => {
    const allowedIds = new Set(cashAccounts.map((account) => String(account.id)));
    return toBatchAccountOptions(cashAccountSSOptions, cashAccounts, allowedIds);
  }, [cashAccountSSOptions, cashAccounts]);

  const batchFields = useMemo<BatchReplaceFieldConfig<DepositBatchField>[]>(() => [
    { value: "date", label: t("detail.column.date"), kind: "date" },
    {
      value: "cashAccountId",
      label: t("txForm.cashAccount"),
      kind: "smartSelect",
      options: cashBatchAccountOptions,
      placeholder: t("fundShell.selectAccount"),
      smartSelectBehavior: BATCH_ACCOUNT_SELECT_BEHAVIOR,
    },
    { value: "amount", label: t("txForm.amount"), kind: "number", placeholder: t("fundShell.batch.amountPlaceholder") },
    {
      value: "remark",
      label: t("detail.column.remark"),
      kind: "text",
      placeholder: t("batchReplace.remarkPlaceholder"),
      hint: t("batchReplace.remarkHint"),
      allowEmpty: true,
    },
  ], [cashBatchAccountOptions, t]);

  async function applyBatch(field: DepositBatchField, value: string, perRowValues?: Array<{ id: string; value: string }>) {
    const ids = perRowValues ? perRowValues.map((item) => item.id) : Array.from(selectedEntryIds);
    if (ids.length === 0) throw new Error(t("stockPanel.error.selectRowsFirst"));
    const valueById = perRowValues
      ? Object.fromEntries(perRowValues.map((item) => [item.id, item.value] as const))
      : undefined;
    const entryById = new Map(visibleEntries.map((entry) => [entry.id, entry]));
    const updates = ids.map((id) => {
      const rowValue = valueById?.[id] ?? value;
      if (field === "remark") return { id, remark: rowValue };
      if (field === "cashAccountId") return { id, cashAccountId: rowValue };
      if (field === "amount") return { id, amount: rowValue };
      // date: the detail table renders income/expense rows as postedAt ?? date,
      // so sync postedAt as well or the visible date would not change.
      const rowType = entryById.get(id)?.edit?.type;
      return rowType === "income" || rowType === "expense" || rowType === "transfer"
        ? { id, date: rowValue, postedAt: rowValue }
        : { id, date: rowValue };
    });
    const res = await fetch("/api/v1/entries/batch-update", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ updates }),
    });
    const data = await res.json().catch(() => ({ ok: false, error: t("stockPanel.error.batchUpdateFailed") }));
    if (!res.ok || !data.ok) throw new Error(data.error ?? t("stockPanel.error.batchUpdateFailed"));
    setSelectedEntryIds(new Set());
    dispatchBatchEntryChange("deposit-batch-update", data);
    return t("stockPanel.updatedCount", { count: data.updatedCount ?? 0 });
  }

  async function batchDeleteEntries() {
    if (selectedEntryIds.size === 0) return;
    const entryIds = Array.from(selectedEntryIds);
    const data = await deleteEntriesWithLinkedPrompt({
      entryIds,
      confirmMessage: formatText("depositShell.batchDeleteConfirm", { count: selectedEntryIds.size }),
      t,
    });
    if (!data.ok) {
      if (data.code === "DELETE_CANCELLED" || data.error === "已取消删除") return;
      window.alert(data?.error || t("depositShell.error.batchDeleteFailed"));
      return;
    }
    setSelectedEntryIds(new Set());
    const refreshEntryIds = getDeleteRefreshEntryIds(data, entryIds);
    dispatchFinanceDataChanged({ reason: "entry-batch-delete", accountIds: getDeleteRefreshAccountIds(data), deletedEntryIds: refreshEntryIds, entryIds: refreshEntryIds });
  }

  async function linkDepositCashFlow(entry: DepositEntry) {
    const id = String(entry.id ?? "").trim();
    if (!id || linkingIds.has(id)) return;
    const businessTransactionId = String(entry.businessTransactionId ?? "").trim();
    if (!businessTransactionId) {
      window.alert(t("depositShell.error.missingBusinessId"));
      return;
    }
    setLinkingIds((prev) => new Set(prev).add(id));
    try {
      const res = await fetch("/api/v1/business-transactions/link-cash-flow", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ businessType: "deposit", businessTransactionId }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) throw new Error(data?.error ?? t("depositShell.error.linkFailed"));
      dispatchFinanceDataChanged({ reason: "deposit-link-cash-flow", accountIds: data.accountIds, entryIds: [data.data?.cashEntryId, id].filter(Boolean) });
    } catch (error) {
      window.alert(error instanceof Error ? error.message : t("depositShell.error.linkFailed"));
    } finally {
      setLinkingIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  }

  const heldLotColumns = useMemo<AdvancedDataTableColumn<DepositLot>[]>(() => [
    {
      key: "product",
      label: t("depositShell.colProduct"),
      width: 260,
      minWidth: 160,
      filterText: (lot) => `${lot.fundName} ${lot.label} ${lot.subLabel ?? ""}`,
      filterSearchText: (lot) => `${lot.fundName} ${lot.label} ${lot.subLabel ?? ""}`,
      sortValue: (lot) => lot.fundName,
      render: (lot) => (
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-medium text-slate-700" title={lot.fundName}>{lot.fundName}</span>
          <span className="shrink-0 text-[11px] text-slate-400">{t("investment.product.deposit")}</span>
        </div>
      ),
    },
    { key: "startDate", label: t("depositShell.colStartDate"), width: 110, minWidth: 84, hideable: true, filterKind: "dateRange", filterText: (lot) => lot.startDate ?? "", sortValue: (lot) => lot.startDate ?? "", render: (lot) => <span className="tabular-nums text-slate-600">{lot.startDate || "-"}</span> },
    { key: "maturityDate", label: t("depositShell.colMaturityDate"), width: 110, minWidth: 84, hideable: true, filterKind: "dateRange", filterText: (lot) => lot.maturityDate ?? "", sortValue: (lot) => lot.maturityDate ?? "", render: (lot) => <span className="tabular-nums text-slate-600">{lot.maturityDate || "-"}</span> },
    { key: "maturityAction", label: t("depositShell.colMaturityAction"), width: 130, minWidth: 96, hideable: true, filterText: (lot) => maturityActionLabel(lot.maturityAction), sortValue: (lot) => lot.maturityAction ?? "", render: (lot) => <span className="text-slate-600">{maturityActionLabel(lot.maturityAction)}</span> },
    { key: "interestPayoutFrequency", label: t("depositShell.colPayoutFrequency"), width: 110, minWidth: 88, hideable: true, filterText: (lot) => payoutFrequencyLabel(lot.interestPayoutFrequency), sortValue: (lot) => lot.interestPayoutFrequency ?? "", render: (lot) => <span className="text-slate-600">{payoutFrequencyLabel(lot.interestPayoutFrequency)}</span> },
    { key: "originalAmount", label: t("depositShell.colOriginalAmount"), width: 120, minWidth: 86, align: "right", hideable: true, filterKind: "numberRange", filterText: (lot) => String(lot.remainingAmount), filterNumber: (lot) => lot.remainingAmount, sortValue: (lot) => lot.remainingAmount, render: (lot) => <span className="font-semibold tabular-nums text-slate-700">{formatMoney(lot.remainingAmount)}</span> },
    { key: "expectedInterest", label: t("depositShell.colExpectedInterest"), width: 110, minWidth: 80, align: "right", hideable: true, filterKind: "numberRange", filterText: (lot) => lot.expectedInterest != null ? String(lot.expectedInterest) : null, filterNumber: (lot) => lot.expectedInterest ?? null, sortValue: (lot) => lot.expectedInterest ?? 0, render: (lot) => lot.expectedInterest != null ? <span className="font-semibold tabular-nums text-emerald-700">{formatMoney(lot.expectedInterest)}</span> : <span className="tabular-nums text-slate-400">-</span> },
    { key: "takenInterest", label: t("depositShell.colTakenInterest"), width: 110, minWidth: 80, align: "right", hideable: true, filterKind: "numberRange", filterText: (lot) => lot.takenInterest != null && lot.takenInterest > 0 ? String(lot.takenInterest) : null, filterNumber: (lot) => lot.takenInterest ?? null, sortValue: (lot) => lot.takenInterest ?? 0, render: (lot) => lot.takenInterest != null && lot.takenInterest > 0 ? <span className="tabular-nums text-emerald-600">{formatMoney(lot.takenInterest)}</span> : <span className="tabular-nums text-slate-400">-</span> },
    { key: "annualRate", label: t("depositShell.colAnnualRate"), width: 100, minWidth: 72, align: "right", hideable: true, filterKind: "numberRange", filterText: (lot) => lot.annualRate != null ? String(lot.annualRate) : null, filterNumber: (lot) => lot.annualRate ?? null, sortValue: (lot) => lot.annualRate ?? 0, render: (lot) => <span className="tabular-nums text-slate-600">{lot.annualRate != null ? `${lot.annualRate}%` : "-"}</span> },
  ], [maturityActionLabel, payoutFrequencyLabel, t]);

  const expiredLotColumns = useMemo<AdvancedDataTableColumn<DepositLot>[]>(() => [
    {
      key: "product",
      label: t("depositShell.colProduct"),
      width: 260,
      minWidth: 160,
      filterText: (lot) => `${lot.fundName} ${lot.label} ${lot.subLabel ?? ""}`,
      filterSearchText: (lot) => `${lot.fundName} ${lot.label} ${lot.subLabel ?? ""}`,
      sortValue: (lot) => lot.fundName,
      render: (lot) => (
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-medium text-slate-700" title={lot.fundName}>{lot.fundName}</span>
          <span className="shrink-0 text-[11px] text-slate-400">{t("investment.product.deposit")}</span>
        </div>
      ),
    },
    { key: "startDate", label: t("depositShell.colStartDate"), width: 110, minWidth: 84, hideable: true, filterKind: "dateRange", filterText: (lot) => lot.startDate ?? "", sortValue: (lot) => lot.startDate ?? "", render: (lot) => <span className="tabular-nums text-slate-600">{lot.startDate || "-"}</span> },
    { key: "maturityDate", label: t("depositShell.colMaturityDate"), width: 110, minWidth: 84, hideable: true, filterKind: "dateRange", filterText: (lot) => lot.maturityDate ?? "", sortValue: (lot) => lot.maturityDate ?? "", render: (lot) => <span className="tabular-nums text-slate-600">{lot.maturityDate || "-"}</span> },
    { key: "originalAmount", label: t("depositShell.colOriginalAmount"), width: 120, minWidth: 86, align: "right", hideable: true, filterKind: "numberRange", filterText: (lot) => String(lot.originalAmount), filterNumber: (lot) => lot.originalAmount, sortValue: (lot) => lot.originalAmount, render: (lot) => <span className="font-semibold tabular-nums text-slate-700">{formatMoney(lot.originalAmount)}</span> },
    { key: "annualRate", label: t("depositShell.colAnnualRate"), width: 100, minWidth: 72, align: "right", hideable: true, filterKind: "numberRange", filterText: (lot) => lot.annualRate != null ? String(lot.annualRate) : null, filterNumber: (lot) => lot.annualRate ?? null, sortValue: (lot) => lot.annualRate ?? 0, render: (lot) => <span className="tabular-nums text-slate-600">{lot.annualRate != null ? `${lot.annualRate}%` : "-"}</span> },
  ], [t]);

  const lotColumns = lotTab === "held" ? heldLotColumns : expiredLotColumns;

  const lotsSummaryRow = useMemo<AdvancedDataTableSummaryRow | undefined>(() => {
    if (visibleLots.length === 0) return undefined;
    const totalOriginalAmount = visibleLots.reduce((sum, lot) => sum + lot.remainingAmount, 0);
    const cells: Record<string, ReactNode> = {
      product: <span className="font-semibold text-slate-800">{t("liabilityShell.summaryRow")}</span>,
      originalAmount: <span className="font-semibold tabular-nums text-slate-800">{formatMoney(totalOriginalAmount)}</span>,
    };
    if (lotTab === "held") {
      const totalExpectedInterest = visibleLots.reduce((sum, lot) => sum + (lot.expectedInterest ?? 0), 0);
      if (totalExpectedInterest > 0) {
        cells.expectedInterest = <span className="font-semibold tabular-nums text-emerald-700">{formatMoney(totalExpectedInterest)}</span>;
      }
      const totalTakenInterest = visibleLots.reduce((sum, lot) => sum + (lot.takenInterest ?? 0), 0);
      if (totalTakenInterest > 0) {
        cells.takenInterest = <span className="font-semibold tabular-nums text-emerald-600">{formatMoney(totalTakenInterest)}</span>;
      }
    }
    return { cells, rowClassName: "bg-slate-50/80" };
  }, [lotTab, t, visibleLots]);

  const entryColumns = useMemo<AdvancedDataTableColumn<DepositEntry>[]>(() => [
    { key: "date", label: t("detail.column.date"), width: 100, minWidth: 80, filterKind: "dateRange", filterText: (entry) => entry.date, sortValue: (entry) => entry.date, render: (entry) => <span className="tabular-nums text-slate-700">{entry.date}</span> },
    { key: "action", label: t("depositShell.colAction"), width: 90, minWidth: 70, filterText: (entry) => entry.typeLabel, sortValue: (entry) => entry.typeLabel, render: (entry) => <span className="text-slate-700">{entry.typeLabel}</span> },
    { key: "product", label: t("depositShell.colProduct"), width: 190, minWidth: 120, filterText: (entry) => entry.fundName, filterSearchText: (entry) => entry.fundName, sortValue: (entry) => entry.fundName, render: (entry) => <span className="truncate text-slate-700" title={entry.fundName}>{entry.fundName || "-"}</span> },
    { key: "arrivalDate", label: t("depositShell.colArrivalDate"), width: 110, minWidth: 84, hideable: true, filterKind: "dateRange", filterText: (entry) => entry.arrivalDate ?? "", sortValue: (entry) => entry.arrivalDate ?? "", render: (entry) => <span className="tabular-nums text-slate-600">{entry.arrivalDate || "-"}</span> },
    { key: "cashAccount", label: t("depositShell.colCashAccount"), width: 150, minWidth: 100, hideable: true, filterText: (entry) => entry.cashAccountLabel, filterSearchText: (entry) => entry.cashAccountLabel, sortValue: (entry) => entry.cashAccountLabel, render: (entry) => <span className="truncate text-slate-600" title={entry.cashAccountTitle || undefined}>{entry.cashAccountLabel || "-"}</span> },
    { key: "note", label: t("detail.column.remark"), width: 240, minWidth: 120, hideable: true, filterText: (entry) => entry.note, filterSearchText: (entry) => entry.note, sortValue: (entry) => entry.note, render: (entry) => <span className="block truncate text-slate-600" title={entry.note}>{entry.note || "-"}</span> },
    {
      key: "amount",
      label: t("depositShell.colAmount"),
      width: 120,
      minWidth: 86,
      align: "right",
      filterKind: "numberRange",
      filterText: (entry) => String(entry.amount),
      filterNumber: (entry) => Math.abs(entry.amount),
      sortValue: (entry) => entry.amount,
      render: (entry) => (
        <span className={`inline-flex items-center justify-end gap-1 font-semibold tabular-nums ${amountClass(entry.amount)}`}>
          {entry.amount >= 0 ? <ArrowDownLeft className="h-3 w-3" /> : <ArrowUpRight className="h-3 w-3" />}
          {formatMoney(entry.amount)}
        </span>
      ),
    },
    {
      key: "balance",
      label: t("detail.column.balance"),
      width: 120,
      minWidth: 90,
      hideable: true,
      align: "right",
      filterKind: "numberRange",
      filterText: (entry) => (entry.balance != null ? String(entry.balance) : ""),
      filterNumber: (entry) => (entry.balance != null ? Math.abs(entry.balance) : undefined),
      sortValue: (entry) => entry.balance ?? 0,
      render: (entry) => (
        <span className="tabular-nums text-slate-700">
          {entry.balance != null ? formatMoney(entry.balance) : "-"}
        </span>
      ),
    },
  ], [t]);

  const toggleEntrySelection = (key: string, next: boolean) => {
    setSelectedEntryIds((prev) => {
      const result = new Set(prev);
      if (next) result.add(key);
      else result.delete(key);
      return result;
    });
  };

  const renderLotActions = (lot: DepositLot) => {
    if (lotTab !== "held") return undefined;
    return (
      <div className="flex shrink-0 items-center gap-1">
        {/* 手工取息对所有持有存单开放（2026-12-23 用户裁定）：旧版存单可能缺
            取息频率字段，之前按 isPeriodicDepositInterestPayout 过滤会把它们
            挡在取息入口之外，利息只能一直挂账。 */}
        {payInterestAction ? (
          <button
            type="button"
            disabled={lot.status !== "open"}
            onClick={(event) => {
              event.stopPropagation();
              openPayInterestModal(lot);
            }}
            className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-amber-200 bg-amber-50 text-amber-700 hover:bg-amber-100 disabled:cursor-not-allowed disabled:opacity-40`}
            title={t("deposit.payInterest.title")}
            aria-label={t("deposit.payInterest.title")}
          >
            <Coins className="h-3.5 w-3.5" />
          </button>
        ) : null}
        {renewAction ? (
          <button
            type="button"
            disabled={lot.status !== "open"}
            onClick={(event) => {
              event.stopPropagation();
              openRenewModal(lot);
            }}
            className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 disabled:cursor-not-allowed disabled:opacity-40`}
            title={t("deposit.renew.title")}
            aria-label={t("deposit.renew.title")}
          >
            <Repeat className="h-3.5 w-3.5" />
          </button>
        ) : null}
        <button
          type="button"
          disabled={lot.status !== "open" || lot.remainingAmount <= 0.0001}
          onClick={(event) => {
            event.stopPropagation();
            openRedeemModal(lot);
          }}
          className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-sky-200 bg-sky-50 text-sky-700 hover:bg-sky-100 disabled:cursor-not-allowed disabled:opacity-40`}
          title={t("deposit.redeem.title")}
          aria-label={t("deposit.redeem.title")}
        >
          <ArrowDownLeft className="h-3.5 w-3.5" />
        </button>
      </div>
    );
  };

  const renderEntryActions = (entry: DepositEntry) => {
    // 利息的收入/转账条目是普通分录，没有存款业务流可关联 —— 不显示关联图标。
    const isDepositBusinessEntry = !!entry.businessTransactionId;
    const hasBusinessLink = (entry.businessLinkCount ?? 0) > 0;
    const labels = entry.businessLinkLabels ?? [];
    const title = hasBusinessLink
      ? formatText("depositShell.linkedTitle", { labels: labels.join("、") || t("depositShell.businessRecord") })
      : t("depositShell.unlinkedTitle");
    return (
      <>
        {isDepositBusinessEntry ? (
          <BusinessLinkActionButton
            active={hasBusinessLink}
            title={title}
            busy={linkingIds.has(entry.id)}
            onClick={() => linkDepositCashFlow(entry)}
          />
        ) : null}
        <EntryRowActions entryId={entry.id} edit={entry.edit} reconciled={isReconciled(entry.id)} />
      </>
    );
  };

  const entryBatchToolbar = selectedEntryIds.size > 0 ? (
    <div className="flex min-w-0 flex-wrap items-center gap-1">
      <BatchReplacePopoverButton
        fields={batchFields}
        targetCount={selectedEntryIds.size}
        targetLabel={t("stockPanel.selected")}
        buttonTitle={t("common.edit")}
        buttonClassName="h-6 w-6 rounded border border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100 disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center [&_svg]:h-3.5 [&_svg]:w-3.5"
        onApply={applyBatch}
        referenceColumns={entryColumns}
        referenceRows={visibleEntries.filter((entry) => selectedEntryIds.has(entry.id))}
        getRowId={(entry) => entry.id}
        onApplyRows={(field, values) => applyBatch(field, "", values)}
      />
      <button
        type="button"
        onClick={batchDeleteEntries}
        disabled={selectedEntryIds.size === 0}
        className="flex h-6 w-6 items-center justify-center rounded border border-red-200 bg-red-50 text-red-700 hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-40"
        title={t("depositShell.deleteButton")}
        aria-label={t("depositShell.deleteButton")}
      >
        <Trash2 className="h-3.5 w-3.5" />
      </button>
      <AdvancedDataTableSelectionBadge
        count={selectedEntryIds.size}
        onClear={() => setSelectedEntryIds(new Set())}
        title={t("fundShell.selectedTitle", { count: selectedEntryIds.size })}
      />
    </div>
  ) : null;

  return (
    <div className={`flex min-h-0 flex-1 flex-col overflow-hidden bg-transparent ${isMobileDevice ? "p-0" : "p-4 md:p-5"}`}>
      {isMobileDevice ? (
        /* 手机：不分栏、不出现表格，存单卡片在上、明细卡片在下，整页滚动。 */
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain bg-slate-100 px-3 pb-28 pt-3">
          <section className="overflow-hidden rounded-lg border border-slate-200 bg-white">
            <div className="flex items-center justify-between gap-2 border-b border-slate-100 px-3 py-2">
              <div className="flex min-w-0 items-center gap-1">
                <Landmark className="h-4 w-4 shrink-0 text-cyan-600" />
                <button
                  type="button"
                  onClick={() => switchLotTab("held")}
                  className={`h-6 rounded px-2 text-xs font-medium ${lotTab === "held" ? "bg-blue-50 text-blue-700" : "text-slate-500 hover:text-slate-700"}`}
                >
                  {t("depositShell.holdingsTitle")}
                </button>
                <button
                  type="button"
                  onClick={() => switchLotTab("expired")}
                  className={`h-6 rounded px-2 text-xs font-medium ${lotTab === "expired" ? "bg-blue-50 text-blue-700" : "text-slate-500 hover:text-slate-700"}`}
                >
                  {t("depositShell.expiredTitle")}
                </button>
              </div>
              <button
                type="button"
                onClick={() => setProductLibraryOpen(true)}
                className="secondary-button h-7 shrink-0 gap-1 px-2 text-xs"
                title={t("productLibrary.title.deposit")}
              >
                <Library className="h-3.5 w-3.5" />
                {t("productLibrary.entryButton")}
              </button>
            </div>
            <div className="px-3 pt-2 text-[11px] text-slate-400">
              {selectedLot
                ? formatText("depositShell.lotSelectedHint", { name: selectedLot.fundName })
                : lotTab === "held"
                  ? formatText("depositShell.allHoldingsHint", { scope: institutionName || accountLabel })
                  : formatText("depositShell.allExpiredHint", { scope: institutionName || accountLabel })}
            </div>
            <MobileRecordCards
              layout="flow"
              className="bg-white"
              columns={lotColumns}
              rows={visibleLots}
              rowKey={(lot) => lot.id}
              titleKey="product"
              headlineKey="originalAmount"
              emptyText={lotTab === "held" ? t("depositShell.emptyHoldings") : t("depositShell.emptyExpired")}
              onRowClick={(lot) => setSelectedLotId((current) => current === lot.id ? null : lot.id)}
              isRowSelected={(lot) => selectedLotId === lot.id}
              rowActions={renderLotActions}
              summary={lotsSummaryRow ? <MobileSummaryGrid summary={lotsSummaryRow} columns={lotColumns} /> : undefined}
            />
          </section>

          <section className="rounded-lg border border-slate-200 bg-white">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-3 py-2">
              <div className="flex min-w-0 items-center gap-1">
                {entryBatchToolbar}
                <span className="ml-1 text-sm font-semibold text-slate-800">{t("depositShell.entriesTitle")}</span>
                <span className="text-[11px] font-normal text-slate-400">
                  {selectedLot
                    ? formatText("depositShell.entryCountHint", { count: visibleEntries.length })
                    : formatText("depositShell.allEntryCountHint", { count: visibleEntries.length })}
                </span>
              </div>
            </div>
            <MobileRecordCards
              layout="flow"
              className="bg-white"
              columns={entryColumns}
              rows={visibleEntries}
              rowKey={(entry) => entry.id}
              titleKey="date"
              headlineKey="amount"
              emptyText={selectedLot ? t("depositShell.emptyRelatedEntries") : t("depositShell.emptyAllEntries")}
              selectable
              selectedKeys={selectedEntryIds}
              onToggleRow={toggleEntrySelection}
              rowActions={renderEntryActions}
            />
          </section>
        </div>
      ) : (
      <ResizableVerticalSplit
        storageKey="mmh:deposit:split-height"
        hasLowerPane={!!selectedLot}
        defaultUpperHeight={360}
        separatorLabel={t("depositShell.resizeLabel")}
        separatorTitle={t("depositShell.resizeTitle")}
      >
        <section className="paper-card flex h-full min-h-0 flex-col overflow-hidden">
          <div className={`paper-card-header ${ADVANCED_TABLE_HEAD_SURFACE_CLASS}`}>
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-800">
              <Landmark className="h-4 w-4 text-cyan-600" />
              <div className="flex items-center gap-0.5">
                <button
                  type="button"
                  onClick={() => switchLotTab("held")}
                  className={`h-6 rounded px-2 text-xs font-medium ${lotTab === "held" ? "bg-blue-50 text-blue-700" : "text-slate-500 hover:text-slate-700"}`}
                >
                  {t("depositShell.holdingsTitle")}
                </button>
                <button
                  type="button"
                  onClick={() => switchLotTab("expired")}
                  className={`h-6 rounded px-2 text-xs font-medium ${lotTab === "expired" ? "bg-blue-50 text-blue-700" : "text-slate-500 hover:text-slate-700"}`}
                >
                  {t("depositShell.expiredTitle")}
                </button>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <div className="text-xs text-slate-400">
                {selectedLot
                  ? formatText("depositShell.lotSelectedHint", { name: selectedLot.fundName })
                  : lotTab === "held"
                    ? formatText("depositShell.allHoldingsHint", { scope: institutionName || accountLabel })
                    : formatText("depositShell.allExpiredHint", { scope: institutionName || accountLabel })}
              </div>
              <button
                type="button"
                onClick={() => setProductLibraryOpen(true)}
                className="secondary-button h-7 gap-1 px-2 text-xs"
                title={t("productLibrary.title.deposit")}
              >
                <Library className="h-3.5 w-3.5" />
                {t("productLibrary.entryButton")}
              </button>
            </div>
          </div>
          <div className="min-h-0 flex-1">
            <AdvancedDataTable
              storageKey="mmh_deposit_lots_table_v1"
              sortStorageKey="mmh_deposit_lots_table_v2:sort"
              columns={lotColumns}
              rows={visibleLots}
              rowKey={(lot) => lot.id}
              minTableWidth={820}
              emptyText={lotTab === "held" ? t("depositShell.emptyHoldings") : t("depositShell.emptyExpired")}
              showFilters
              fillHeight
              toolbarMode="none"
              summaryRow={lotsSummaryRow}
              summaryRowPlacement="footer"
              onRowClick={(lot) => setSelectedLotId((current) => current === lot.id ? null : lot.id)}
              rowClassName={(lot) => `cursor-pointer ${selectedLotId === lot.id ? "bg-blue-50 hover:bg-blue-50" : "hover:bg-slate-50"}`}
              rowActions={renderLotActions}
              rowActionsWidth={116}
            />
          </div>
        </section>

        <section className="panel-surface flex h-full min-h-0 flex-col overflow-hidden">
          <div className="panel-header">
            <div className="flex min-w-0 items-center gap-1 text-left text-sm font-semibold text-slate-800">
              {selectedEntryIds.size > 0 ? (
                <div className="flex shrink-0 items-center gap-1">
                  <BatchReplacePopoverButton
                    fields={batchFields}
                    targetCount={selectedEntryIds.size}
                    targetLabel={t("stockPanel.selected")}
                    buttonTitle={t("common.edit")}
                    buttonClassName="h-6 w-6 rounded border border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100 disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center [&_svg]:h-3.5 [&_svg]:w-3.5"
                    onApply={applyBatch}
                    referenceColumns={entryColumns}
                    referenceRows={visibleEntries.filter((entry) => selectedEntryIds.has(entry.id))}
                    getRowId={(entry) => entry.id}
                    onApplyRows={(field, values) => applyBatch(field, "", values)}
                  />
                  <button
                    type="button"
                    onClick={batchDeleteEntries}
                    disabled={selectedEntryIds.size === 0}
                    className="flex h-6 w-6 items-center justify-center rounded border border-red-200 bg-red-50 text-red-700 hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-40"
                    title={t("depositShell.deleteButton")}
                    aria-label={t("depositShell.deleteButton")}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                  <AdvancedDataTableSelectionBadge
                    count={selectedEntryIds.size}
                    onClear={() => setSelectedEntryIds(new Set())}
                    title={t("fundShell.selectedTitle", { count: selectedEntryIds.size })}
                  />
                  <span className="mx-1 h-4 w-px bg-slate-200" />
                </div>
              ) : null}
              <span className="flex h-6 shrink-0 items-center">{t("depositShell.entriesTitle")}</span>
              <span className="ml-2 shrink-0 text-xs font-normal text-slate-400">{selectedLot ? formatText("depositShell.entryCountHint", { count: visibleEntries.length }) : formatText("depositShell.allEntryCountHint", { count: visibleEntries.length })}</span>
            </div>
            <div className="flex shrink-0 items-center gap-1 text-xs text-slate-400">
              <span className="mx-1 h-4 w-px bg-slate-200" />
              <DetailTablePaginationControls pager={entryPager} />
              <span className="text-slate-300">|</span>
              <button
                type="button"
                data-advanced-table-column-settings
                onClick={(event) => {
                  const rect = event.currentTarget.getBoundingClientRect();
                  window.dispatchEvent(new CustomEvent(DEPOSIT_ENTRY_COLUMN_SETTINGS_EVENT, {
                    detail: { anchorRect: { right: rect.right, bottom: rect.bottom } },
                  }));
                }}
                className="ml-1 flex h-6 w-6 shrink-0 items-center justify-center rounded border border-slate-200 bg-white text-slate-500 hover:bg-slate-50"
                title={t("basicDetail.guide.columnSettings.title")}
                aria-label={t("basicDetail.guide.columnSettings.title")}
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
          <div className="min-h-0 flex-1">
            <AdvancedDataTable
              storageKey="mmh_deposit_entries_table_v2"
              defaultSort={TRANSACTION_DATE_DESC_SORT}
              columns={entryColumns}
              rows={visibleEntries}
              rowKey={(entry) => entry.id}
              minTableWidth={1020}
              emptyText={selectedLot ? t("depositShell.emptyRelatedEntries") : t("depositShell.emptyAllEntries")}
              fillHeight
              toolbarMode="none"
              columnVisibilityTriggerId={DEPOSIT_ENTRY_COLUMN_SETTINGS_EVENT}
              showColumnVisibilityButton={false}
              showFilters
              selectable
              selectOnRowClick
              selectAllScope="renderedRows"
              selectedKeys={selectedEntryIds}
              onSelectionChange={setSelectedEntryIds}
              rowActions={renderEntryActions}
              rowActionsWidth={140}
              rowActionsMinWidth={116}
              pagination={{
                page: entryPager.safePage,
                pageSize: entryPager.rows,
                all: entryPager.all,
                onPageChange: entryPager.goPage,
                onRowCountChange: setEntryRowCount,
              }}
              onRowsFitChange={entryPager.autoFit ? entryPager.fit : undefined}
            />
          </div>
        </section>
      </ResizableVerticalSplit>
      )}

      <ProductLibraryModal
        open={productLibraryOpen}
        family="deposit"
        defaultInstitutionId={institutionId ?? null}
        onClose={() => setProductLibraryOpen(false)}
        onChanged={() => dispatchFinanceDataChanged({ reason: "product-library-save", accountIds: [accountId] })}
      />
    </div>
  );
}
