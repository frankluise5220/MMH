"use client";

import { showToast } from "@/lib/client/confirm-dialog";
import { replaceCurrentRouteUrl } from "@/lib/client/route-url-sync";
import { ModalLayer } from "@/components/ModalLayer";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeftRight, X } from "lucide-react";
import { buildGroupedAccountOptions, buildAccountDisplayOption, type AccountDisplaySource } from "@/lib/account-display";
import { creditCardSelectionId, isCashLedgerAccount, isCreditCardCurrencyChild, isDepositAccount, isDepositPostingCategoryAllowed, isIncomeExpenseOptionSourceAccount, isTransferOptionSourceAccount } from "@/lib/account-kind-utils";
import { normalizeCurrency } from "@/lib/currency";
import { CurrencySmartSelect } from "@/components/CurrencySmartSelect";
import { SmartSelect } from "@/components/SmartSelect";
import { ClearableNoteField } from "@/components/ClearableNoteField";
import { CalcInput } from "@/components/CalcInput";
import { DateStepper } from "@/components/DateStepper";
import { EntryAttachmentButton, uploadEntryAttachmentFiles } from "@/components/EntryAttachmentPanel";
import { buildCategoryTreeOptions } from "@/components/categorySmartSelect";
import {
  buildCategoryQuickPickGroups,
  invalidateCategoryUsage,
  recordRecentCategory,
  useCategoryUsage,
} from "@/lib/client/category-usage";
import { dispatchFinanceDataChanged } from "@/lib/client/refresh";
import { recordRecentAccounts, sortByAccountUsage, useAccountUsage } from "@/lib/client/recentAccounts";
import { REQUIRED_FIELD_CLASS } from "@/lib/client/required-field";
import { useI18n } from "@/lib/i18n";
import { useAccountDisplaySettings } from "@/lib/client/account-display-settings";
import { getAccountDropdownGroupByPreference } from "@/lib/client/appPreferences";
import { todayDateLocalYmd } from "@/lib/date-utils";
import { formatAmountDraft } from "@/lib/format";

type AccountOption = AccountDisplaySource & {
  isAggregate?: boolean | null;
  allowForeignCurrency?: boolean | null;
  parentId?: string | null;
};
type CategoryOption = { id: string; name: string; type: string; sortOrder?: number; isSystem?: boolean };
type TransactionDraft = {
  id?: string;
  date: string;
  amount: string;
  type: "expense" | "income" | "transfer";
  accountId: string;
  toAccountId: string;
  currency?: string;
  arrivalCurrency?: string;
  categoryId: string;
  note: string;
};

export type MobileAmountPreview = { id: string; amount: number };

export type MobileFormOptions = {
  accounts: AccountOption[];
  categories: CategoryOption[];
};

type Props = MobileFormOptions & {
  onPreview?: (preview: MobileAmountPreview | null) => void;
  defaultAccountId?: string;
};

const EMPTY_DRAFT: TransactionDraft = {
  // 打开表单时再填本地日期（见 openCreate）；模块级 toISOString 会在
  // 北京时间 00:00–08:00 得到「昨天」，且模块只加载一次、跨天不会更新。
  date: "",
  amount: "",
  type: "expense",
  accountId: "",
  toAccountId: "",
  categoryId: "",
  note: "",
};

export function MobileTransactionForm({ accounts, categories, defaultAccountId = "", onPreview }: Props) {
  const originalDraft = useRef<TransactionDraft | null>(null);
  const savingRef = useRef(false);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<TransactionDraft>(EMPTY_DRAFT);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [pendingAttachmentFiles, setPendingAttachmentFiles] = useState<File[]>([]);
  const scrollYRef = useRef(0);
  const { t } = useI18n();
  const accountUsage = useAccountUsage();

  const byId = useMemo(() => new Map(accounts.map(account => [account.id, account])), [accounts]);
  const selectionId = useCallback((id: string) => {
    const account = byId.get(id);
    return account ? creditCardSelectionId(account) : id;
  }, [byId]);
  const source = byId.get(draft.accountId);
  const target = draft.type === "transfer" ? byId.get(draft.toAccountId) : undefined;
  const sourceCard = source?.kind === "bank_credit" && source.allowForeignCurrency !== false;
  const targetCard = target?.kind === "bank_credit" && target.allowForeignCurrency !== false;
  const cardCurrency = sourceCard ? normalizeCurrency(draft.currency || source.currency) : undefined;
  const arrivalCurrency = targetCard ? normalizeCurrency(draft.arrivalCurrency || target.currency) : undefined;
  const displaySettings = useAccountDisplaySettings();
  const visibleAccounts = useMemo(() => accounts.filter(account => !isCreditCardCurrencyChild(account)), [accounts]);

  const availableCategories = useMemo(
    () => categories.filter((category) => category.type === draft.type),
    [categories, draft.type],
  );
  // Deposit accounts are also valid posting accounts (2026-09-18);
  // category submission validates against the allowlist.
  const postingAccountOptions = useMemo(
    () => buildGroupedAccountOptions(
      visibleAccounts
        .filter(isIncomeExpenseOptionSourceAccount)
        .map((account) => buildAccountDisplayOption(account, undefined, displaySettings)),
      // 分组维度跟随「设置 → 显示 → 账户下拉分组」，默认按所有人。
      getAccountDropdownGroupByPreference(),
    ),
    [displaySettings, visibleAccounts],
  );
  const transferAccountSourceOptions = useMemo(
    () => visibleAccounts.filter(isTransferOptionSourceAccount), [visibleAccounts],
  );
  const accountOptions = useMemo(
    () => (draft.type === "transfer"
      ? buildGroupedAccountOptions(
          transferAccountSourceOptions.map((account) => buildAccountDisplayOption(account, undefined, displaySettings)),
          getAccountDropdownGroupByPreference(),
        )
      : postingAccountOptions),
    [displaySettings, draft.type, postingAccountOptions, transferAccountSourceOptions],
  );
  /**
   * 快捷记账的预填账户：优先当前账户（列表页 / 明细页）；没有上下文时落到
   * **使用频率最高的资金账户**（2026-12-13 用户口径）。不能直接取 accounts[0]——
   * 传入列表含汇总/投资账户，它们不在下拉里；也不能取「第一个」，那往往是往来款。
   * 排序复用账户下拉的同一套评分（长期习惯 + 近 30 天衰减 + 最近使用），
   * 设置里关掉「按使用频率调整账户顺序」时保持原顺序。信用卡仍排在最后。
   */
  const quickEntryAccountId = useMemo(() => {
    const selectable = postingAccountOptions.filter((option) => !option.isHeader);
    const selectableIds = new Set(selectable.map((option) => option.id));
    const initialId = selectionId(defaultAccountId);
    if (initialId && selectableIds.has(initialId)) return initialId;
    const selectableAccounts = accounts.filter((account) => selectableIds.has(account.id));
    const ranked = sortByAccountUsage(selectableAccounts, accountUsage);
    const firstCashAccount = ranked.find(
      (account) => isCashLedgerAccount(account) && account.kind !== "bank_credit",
    ) ?? ranked.find((account) => isCashLedgerAccount(account));
    return firstCashAccount?.id ?? selectable[0]?.id ?? "";
  }, [accountUsage, accounts, defaultAccountId, postingAccountOptions, selectionId]);
  const transferAccountOptions = useMemo(
    () => accountOptions.filter((option) => option.isHeader || option.id !== draft.accountId),
    [accountOptions, draft.accountId],
  );
  const categoryOptions = useMemo(
    () => [
      { id: "", label: t("mobileTxForm.uncategorized") },
      ...buildCategoryTreeOptions(availableCategories, t),
    ],
    [availableCategories, t],
  );
  /** 搜索框下方的快捷分类：最近使用 5 个 + 常用分类（与第一排去重）。 */
  const categoryUsage = useCategoryUsage(open);
  const categoryQuickPicks = useMemo(
    () => buildCategoryQuickPickGroups({
      usage: categoryUsage,
      availableIds: categoryOptions.filter((option) => option.id).map((option) => option.id),
      labels: { recent: t("categoryQuickPick.recent"), frequent: t("categoryQuickPick.frequent") },
      frequentLimit: 5,
    }),
    [categoryOptions, categoryUsage, t],
  );

  useEffect(() => {
    if (!open) return;
    scrollYRef.current = window.scrollY;
    const previousOverflow = document.body.style.overflow;
    const previousOverscroll = document.body.style.overscrollBehavior;
    document.body.style.overflow = "hidden";
    document.body.style.overscrollBehavior = "none";
    return () => {
      document.body.style.overflow = previousOverflow;
      document.body.style.overscrollBehavior = previousOverscroll;
      window.requestAnimationFrame(() => window.scrollTo({ top: scrollYRef.current, left: 0 }));
    };
  }, [open]);

  const openCreate = useCallback(() => {
    if (savingRef.current) return showToast({ message: t("mobileTxForm.saving") });
    originalDraft.current = null;
    setDraft({ ...EMPTY_DRAFT, date: todayDateLocalYmd(), accountId: quickEntryAccountId,
      currency: selectionId(defaultAccountId) === quickEntryAccountId ? byId.get(defaultAccountId)?.currency ?? undefined : undefined,
    });
    setPendingAttachmentFiles([]);
    setError("");
    setOpen(true);
  }, [byId, defaultAccountId, quickEntryAccountId, selectionId, t]);

  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get("quickEntry") !== "1") return;
    openCreate();
    url.searchParams.delete("quickEntry");
    replaceCurrentRouteUrl(`${url.pathname}${url.search}${url.hash}`);
  }, [openCreate]);

  useEffect(() => {
    const openEdit = async (event: Event) => {
      if (savingRef.current) return showToast({ message: t("mobileTxForm.saving") });
      const entryId = (event as CustomEvent<{ entryId?: string }>).detail?.entryId?.trim();
      if (!entryId) return;
      setPendingAttachmentFiles([]);
      setError("");
      try {
        const response = await fetch(`/api/v1/transactions/detail?id=${encodeURIComponent(entryId)}`);
        const result = await response.json().catch(() => null);
        const entry = result?.data;
        if (!response.ok || !result?.ok || !entry) throw new Error(result?.error ?? t("mobileTxForm.loadFailed"));
        if (entry.type !== "expense" && entry.type !== "income" && entry.type !== "transfer") {
          throw new Error(t("mobileTxForm.editOtherPageHint"));
        }
        const storedAmount = Number(entry.amount) || 0;
        const loaded: TransactionDraft = {
          id: entry.id,
          date: String(entry.date ?? "").slice(0, 10),
          // Dialog sign mirrors desktop storedAmountToDialogAmount: expense
          // shows positive for outflow / negative for refund; income keeps
          // its stored sign; transfer is direction-less so show magnitude.
          amount: formatAmountDraft(
            entry.type === "expense"
              ? -storedAmount
              : entry.type === "income"
                ? storedAmount
                : Math.abs(storedAmount),
          ),
          type: entry.type,
          accountId: selectionId(entry.accountId ?? ""),
          toAccountId: selectionId(entry.toAccountId ?? ""),
          currency: entry.currency ?? byId.get(entry.accountId)?.currency,
          arrivalCurrency: entry.arrivalCurrency ?? byId.get(entry.toAccountId)?.currency,
          categoryId: entry.categoryId ?? "",
          note: entry.note ?? "",
        };
        originalDraft.current = loaded;
        setDraft(loaded);
        setOpen(true);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : t("mobileTxForm.loadFailed"));
      }
    };
    // 手机端底部「记一笔」走独立事件：`mmh:create-transaction:open` 由桌面
    // TransactionFormModal 处理（它还带银证转账 / 固定资产等专业模式），根路由
    // 两套表单同时挂载时不能对同一个事件各开一个弹窗。
    window.addEventListener("mmh:mobile-transaction:open", openCreate);
    window.addEventListener("mmh:mobile-transaction:edit", openEdit);
    return () => {
      window.removeEventListener("mmh:mobile-transaction:open", openCreate);
      window.removeEventListener("mmh:mobile-transaction:edit", openEdit);
    };
  }, [byId, openCreate, selectionId, t]);

  function close() {
    if (saving) return;
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    setOpen(false);
  }

  function update<K extends keyof TransactionDraft>(key: K, value: TransactionDraft[K]) {
    setDraft((current) => ({ ...current, [key]: value,
      ...(key === "accountId" ? { currency: undefined } : {}),
      ...(key === "toAccountId" ? { arrivalCurrency: undefined } : {}),
    }));
  }

  function swapTransferAccounts() {
    setDraft((current) => ({ ...current, accountId: current.toAccountId, toAccountId: current.accountId,
      currency: current.arrivalCurrency, arrivalCurrency: current.currency,
    }));
  }

  async function save() {
    const amount = Number(draft.amount);
    // 0 rejected; negative input is allowed for refunds (same dialog-level
    // convention as the desktop expense dialog: positive = outflow,
    // negative = inflow).
    if (!draft.date || !Number.isFinite(amount) || amount === 0 || !draft.accountId) {
      setError(t("mobileTxForm.fillRequired"));
      return;
    }
    if (draft.type === "transfer" && !draft.toAccountId) {
      setError(t("mobileTxForm.selectToAccount"));
      return;
    }

    // Category allowlist for deposit-account postings (2026-09-18).
    if ((draft.type === "income" || draft.type === "expense") && draft.accountId) {
      const selected = accounts.find((account) => account.id === draft.accountId);
      const categoryName = availableCategories.find((category) => category.id === draft.categoryId)?.name ?? "";
      if (isDepositAccount(selected ?? null) && !isDepositPostingCategoryAllowed(categoryName, draft.type)) {
        setError(t("txForm.alert.depositCategoryRestricted"));
        return;
      }
    }

    if (savingRef.current) return;
    savingRef.current = true;
    const original = originalDraft.current;
    const previewId = onPreview && draft.id && original?.id === draft.id
      && draft.type !== "transfer" && original.type === draft.type && !original.toAccountId
      && draft.date === original.date && draft.accountId === original.accountId
      && draft.categoryId === original.categoryId && draft.note === original.note
      && draft.amount !== original.amount && (!defaultAccountId || defaultAccountId === draft.accountId)
      && source && isCashLedgerAccount(source) && !sourceCard && source.kind !== "bank_credit"
      && !source.isAggregate && !source.parentId && !isDepositAccount(source) ? draft.id : null;
    setSaving(true);
    setError("");
    try {
      const body = {
        ...(draft.id ? { id: draft.id, mobileList: true, viewAccountId: defaultAccountId || undefined } : {}),
        date: draft.date,
        // Stored sign convention (backend): expense is stored negative
        // (outflow), income positive (inflow). The dialog-level input is
        // positive-for-outflow, so flip expense here — same as desktop
        // dialogAmountToStoredAmount.
        amount: draft.type === "expense" ? -amount : amount,
        type: draft.type,
        accountId: draft.accountId,
        currency: draft.type === "transfer" ? undefined : cardCurrency,
        fromCurrency: draft.type === "transfer" ? cardCurrency : undefined,
        arrivalCurrency,
        toAccountId: draft.type === "transfer" ? draft.toAccountId : undefined,
        categoryId: draft.type === "transfer" ? undefined : draft.categoryId || undefined,
        note: draft.note.trim() || undefined,
      };
      if (previewId) {
        // Only preview the submitted movement; the balance always comes from the server.
        onPreview?.({ id: previewId, amount: body.amount });
        setOpen(false);
      }
      const response = await fetch("/api/v1/transactions/detail", {
        method: draft.id ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result?.ok) throw new Error(result?.error ?? t("mobileTxForm.saveFailed"));
      const savedEntryId = String(result.data?.id ?? draft.id ?? "");
      const files = pendingAttachmentFiles;
      setPendingAttachmentFiles([]);
      setOpen(false);
      const selectedIds = [draft.accountId, body.toAccountId].filter((id): id is string => Boolean(id));
      const previousAndCurrent = Array.isArray(result.accountIds) ? result.accountIds : [];
      const savedAccountIds = [...new Set([...selectedIds, ...previousAndCurrent, result.data?.accountId, result.data?.toAccountId]
        .filter((id): id is string => typeof id === "string" && !!id))];
      recordRecentAccounts(selectedIds);
      recordRecentCategory(body.categoryId);
      invalidateCategoryUsage();
      dispatchFinanceDataChanged({
        reason: "mobile-transaction-save",
        accountIds: savedAccountIds,
        balanceChanged: result.balanceChanged,
        balances: result.balances,
        mobileRow: result.mobileRow,
        entryIds: savedEntryId ? [savedEntryId] : undefined,
      });
      // An upload belongs to the committed entry, never to the next draft.
      if (files.length) {
        const upload = savedEntryId ? uploadEntryAttachmentFiles(savedEntryId, files)
          : Promise.reject(new Error(t("attachments.uploadFailed")));
        void upload.catch((attachmentError: unknown) => {
          window.alert(t("attachments.saveAfterCreateFailed", {
            reason: attachmentError instanceof Error ? attachmentError.message : t("attachments.uploadFailed"),
          }));
        });
      }
    } catch (cause) {
      if (previewId) setOpen(true);
      setError(cause instanceof Error ? cause.message : t("mobileTxForm.saveFailed"));
    } finally {
      if (previewId) onPreview?.(null);
      savingRef.current = false;
      setSaving(false);
    }
  }

  if (!open) return null;

  function currencyField(key: "currency" | "arrivalCurrency", value: string) {
    const label = t(key === "currency" ? "txForm.txnCurrency" : "txForm.arrivalCurrency");
    return (
      <div className="mt-2 space-y-1">
        <div className="text-xs text-slate-500">{label}</div>
        <CurrencySmartSelect
          value={value}
          onChange={code => update(key, code)}
          onSubmitted={code => update(key, code)}
          labelSystem={code => t(`entityForm.currency.${code.toLowerCase()}`, { defaultValue: code })}
          placeholder={label}
          labelMode="code"
          density="regular"
        />
      </div>
    );
  }

  return (
    <ModalLayer className="fixed inset-0 flex items-end overflow-hidden bg-slate-950/30" role="dialog" aria-modal="true" aria-label={draft.id ? t("mobileTxForm.editTitle") : t("mobileTxForm.newTitle")}>
      <div className="flex h-[min(86dvh,42rem)] max-h-[calc(100dvh-max(0.75rem,env(safe-area-inset-top)))] w-full flex-col overflow-hidden rounded-t-2xl bg-white shadow-2xl">
        <div className="shrink-0 px-4 pt-3">
        <div className="mx-auto mb-3 h-1 w-10 rounded bg-slate-200" />
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-slate-900">{draft.id ? t("mobileTxForm.editTitle") : t("mobileTxForm.newTitle")}</h2>
          <button type="button" onClick={close} className="flex h-10 w-10 items-center justify-center text-slate-500" aria-label={t("mobileTxForm.close")}>
            <X size={20} />
          </button>
        </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
        <div className="mt-3 grid grid-cols-3 gap-1 rounded-lg bg-slate-100 p-1">
          {(["expense", "income", "transfer"] as const).map((type) => (
            <button
              key={type}
              type="button"
              onClick={() => update("type", type)}
              className={`h-10 rounded-md text-sm font-medium ${draft.type === type ? "bg-white text-indigo-700 shadow-sm" : "text-slate-500"}`}
            >
              {type === "expense" ? t("mobileTxForm.expense") : type === "income" ? t("mobileTxForm.income") : t("mobileTxForm.transfer")}
            </button>
          ))}
        </div>

        <div className="mt-3 grid grid-cols-2 gap-3">
          <label className="block">
            <span className="text-xs text-slate-500">{t("mobileTxForm.date")}</span>
            <DateStepper className="mt-1" value={draft.date} onChange={(value) => update("date", value)} />
          </label>
          <label className="block">
            <span className="text-xs text-slate-500">{t("mobileTxForm.amount")}</span>
            <CalcInput
              className="mt-1"
              value={draft.amount}
              onChange={(value) => update("amount", value)}
              placeholder="0.00"
              label={t("mobileTxForm.amount")}
              precision={2}
              inputClassName="text-right tabular-nums"
            />
          </label>
        </div>

        <label className="mt-3 block">
          <span className="text-xs text-slate-500">{draft.type === "transfer" ? t("mobileTxForm.transferFromAccount") : t("mobileTxForm.account")}</span>
          <div className={`mt-1 ${REQUIRED_FIELD_CLASS} [&>[role=button]]:h-11`}>
            <SmartSelect
              mode="single"
              value={draft.accountId}
              onChange={(value) => update("accountId", value)}
              options={accountOptions}
              placeholder={t("mobileTxForm.selectAccountPlaceholder")}
              behavior={{ search: true, hierarchy: true, density: "regular", minDropdownWidth: 340, dropdownMaxHeight: 320 }}
            />
          </div>
        </label>

        {draft.type === "transfer" ? (
          <div className="mt-1.5 flex justify-center">
            <button
              type="button"
              onClick={swapTransferAccounts}
              disabled={!draft.accountId && !draft.toAccountId}
              title={t("txForm.swapAccounts")}
              aria-label={t("txForm.swapAccounts")}
              className="flex h-8 w-8 items-center justify-center rounded-full border border-slate-200 bg-white text-slate-500 active:bg-slate-100 disabled:opacity-40"
            >
              <ArrowLeftRight size={15} />
            </button>
          </div>
        ) : null}

        {draft.type === "transfer" ? (
          <label className="mt-1.5 block">
            <span className="text-xs text-slate-500">{t("mobileTxForm.transferToAccount")}</span>
            <div className={`mt-1 ${REQUIRED_FIELD_CLASS} [&>[role=button]]:h-11`}>
              <SmartSelect
                mode="single"
                value={draft.toAccountId}
                onChange={(value) => update("toAccountId", value)}
                options={transferAccountOptions}
                placeholder={t("mobileTxForm.selectAccountPlaceholder")}
                behavior={{ search: true, hierarchy: true, density: "regular", minDropdownWidth: 340, dropdownMaxHeight: 320 }}
              />
            </div>
          </label>
        ) : (
          <label className="mt-3 block">
            <span className="text-xs text-slate-500">{t("mobileTxForm.category")}</span>
            <div className={`mt-1 ${REQUIRED_FIELD_CLASS} [&>[role=button]]:h-11`}>
              <SmartSelect
                mode="single"
                value={draft.categoryId}
                onChange={(value) => update("categoryId", value)}
                options={categoryOptions}
                placeholder={t("mobileTxForm.uncategorized")}
                behavior={{ search: true, density: "regular", minDropdownWidth: 340, dropdownMaxHeight: 320, quickPicks: categoryQuickPicks }}
              />
            </div>
          </label>
        )}

        {cardCurrency && currencyField("currency", cardCurrency)}
        {arrivalCurrency && currencyField("arrivalCurrency", arrivalCurrency)}
        <div className="mt-3">
          <div className="text-xs text-slate-500">{t("mobileTxForm.note")}</div>
          <div className="mt-1 flex items-start gap-2">
            <ClearableNoteField wrapperClassName="flex-1" className="form-input" value={draft.note} onValueChange={(value) => update("note", value)} placeholder={t("mobileTxForm.optional")} />
            <EntryAttachmentButton
              entryId={draft.id}
              pendingFiles={pendingAttachmentFiles}
              onPendingFilesChange={setPendingAttachmentFiles}
            />
          </div>
        </div>
        {error ? <p className="mt-2 text-sm text-red-600">{error}</p> : null}
        <button type="button" disabled={saving} onClick={save} className="primary-button mt-4 h-11 w-full disabled:opacity-60">
          {saving ? t("mobileTxForm.saving") : t("mobileTxForm.save")}
        </button>
        </div>
      </div>
    </ModalLayer>
  );
}

