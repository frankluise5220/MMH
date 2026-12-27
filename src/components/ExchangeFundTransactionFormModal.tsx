"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { DatabaseZap } from "lucide-react";

import { CalcInput } from "./CalcInput";
import { EntryModalShell } from "./EntryModalShell";
import { NestedAddModal } from "./EntityCreateForm";
import { SmartSelect, type SmartSelectOption } from "./SmartSelect";
import { dispatchFinanceDataChanged } from "@/lib/client/refresh";
import { runBackgroundCommit } from "@/lib/client/background-commit";
import { showToast } from "@/lib/client/confirm-dialog";
import { useI18n } from "@/lib/i18n";

type NestedFieldData = Record<string, Array<{ id: string; name: string; type?: string }>>;

/** 新建账户后把选项并进当前列表：服务端还没刷到时也能立刻选中刚建的账户。 */
function mergeAccountOptions(base: SmartSelectOption[], extra: SmartSelectOption[]) {
  const baseIds = new Set(base.map((option) => option.id));
  const rest = extra.filter((option) => !baseIds.has(option.id));
  return rest.length > 0 ? [...base, ...rest] : base;
}

export type ExchangeFundActionValue = "buy" | "sell" | "dividend" | "split_share" | "merge_share";

export type ExchangeFundTransactionEditPayload = {
  id: string;
  fundAccountId: string;
  action: ExchangeFundActionValue;
  tradeDate: string;
  settleDate?: string | null;
  fundCode: string;
  fundName?: string | null;
  variant?: string | null;
  securityId?: string | null;
  cashAccountId?: string | null;
  quantity?: number | null;
  price?: number | null;
  grossAmount?: number | null;
  netAmount?: number | null;
  fee?: number | null;
  note?: string | null;
};

const ACTIONS: ExchangeFundActionValue[] = ["buy", "sell", "dividend", "split_share", "merge_share"];

const ACTION_LABEL_KEYS: Record<ExchangeFundActionValue, string> = {
  buy: "exchangeFund.action.buy",
  sell: "exchangeFund.action.sell",
  dividend: "exchangeFund.action.dividend",
  split_share: "exchangeFund.action.split",
  merge_share: "exchangeFund.action.merge",
};

function round2(value: number) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function parseAmount(value: string) {
  const num = Number(String(value).replace(/,/g, "").trim());
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

function todayText() {
  const now = new Date();
  const year = now.getFullYear();
  const month = `${now.getMonth() + 1}`.padStart(2, "0");
  const day = `${now.getDate()}`.padStart(2, "0");
  return `${year}-${month}-${day}`;
}

type LookupState = { loading: boolean; error: string; name: string; variant: string };

type ExchangeFundRepeatDraftSnapshot = {
  quantity: string;
  price: string;
  grossAmount: string;
  fee: string;
  note: string;
  settleDate: string;
  priceHint: string;
};

/**
 * 场内基金记账弹窗：买入 / 卖出 / 分红 / 份额拆分 / 份额合并。
 *
 * 与场外基金窗的区别（这是它必须独立成一个窗口的原因）：
 * - 成交价由市场决定，没有净值申赎、没有 T+N 确认，也没有未知价原则；
 * - 手续费按笔填（ETF/LOF 免印花税，REITs 分红不扣税），不做申购费率折算；
 * - 份额拆分/合并只改份额不改成本，不产生任何资金流水。
 */
export function ExchangeFundTransactionFormModal({
  open,
  onClose,
  onReopen,
  onSaved,
  accountOptions,
  cashAccountOptions,
  defaultAccountId,
  defaultCashAccountId,
  defaultAction = "buy",
  defaultFundCode,
  defaultFundName,
  edit,
  nestedFieldData,
}: {
  open: boolean;
  onClose: () => void;
  /** 关窗先行保存失败时把窗口原样打开（草稿状态还在，见调用方）。 */
  onReopen?: () => void;
  onSaved?: () => void;
  accountOptions: SmartSelectOption[];
  cashAccountOptions: SmartSelectOption[];
  defaultAccountId: string;
  defaultCashAccountId?: string;
  defaultAction?: ExchangeFundActionValue;
  defaultFundCode?: string;
  defaultFundName?: string;
  edit?: ExchangeFundTransactionEditPayload | null;
  /** 账户下拉里「新建」用的机构/分组候选数据。 */
  nestedFieldData?: NestedFieldData;
}) {
  const { t } = useI18n();
  const [fundAccountId, setFundAccountId] = useState(defaultAccountId);
  const [action, setAction] = useState<ExchangeFundActionValue>(defaultAction);
  const [fundCode, setFundCode] = useState(defaultFundCode ?? "");
  const [fundName, setFundName] = useState(defaultFundName ?? "");
  const [securityId, setSecurityId] = useState<string | null>(null);
  const [tradeDate, setTradeDate] = useState(todayText());
  const [settleDate, setSettleDate] = useState("");
  const [quantity, setQuantity] = useState("");
  const [price, setPrice] = useState("");
  const [grossAmount, setGrossAmount] = useState("");
  const [fee, setFee] = useState("");
  const [cashAccountId, setCashAccountId] = useState(defaultCashAccountId ?? "");
  const [note, setNote] = useState("");
  const [lookup, setLookup] = useState<LookupState>({ loading: false, error: "", name: "", variant: "" });
  const [priceLoading, setPriceLoading] = useState(false);
  const [priceHint, setPriceHint] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  // 账户下拉开窗后新建的账户只落在本地列表里（服务端 props 要等路由刷新），
  // 合并时按 id 去重，props 更新后不会把刚建的那条挤掉，也不会重复。
  const [localAccountOptions, setLocalAccountOptions] = useState(accountOptions);
  const [localCashAccountOptions, setLocalCashAccountOptions] = useState(cashAccountOptions);
  const [nestedAccount, setNestedAccount] = useState<"fund" | "cash" | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  /** 「保存并再记一笔」：提交时保留日期/账户/基金，清掉本笔数量金额继续记。 */
  const submitModeRef = useRef<"save" | "repeat">("save");
  const quantityValueRef = useRef(quantity);
  quantityValueRef.current = quantity;
  const grossAmountValueRef = useRef(grossAmount);
  grossAmountValueRef.current = grossAmount;

  useEffect(() => {
    setLocalAccountOptions((prev) => mergeAccountOptions(accountOptions, prev));
  }, [accountOptions]);

  useEffect(() => {
    setLocalCashAccountOptions((prev) => mergeAccountOptions(cashAccountOptions, prev));
  }, [cashAccountOptions]);

  function handleNestedAccountCreated(id: string, name: string, extra?: { kind?: string }) {
    const kind = extra?.kind ?? (nestedAccount === "cash" ? "bank_debit" : "investment");
    const option: SmartSelectOption = {
      id,
      label: name,
      subLabel: nestedAccount === "cash" ? t(`account.kind.${kind}`) : t("investment.product.exchange_fund"),
    };
    if (nestedAccount === "fund") {
      setLocalAccountOptions((prev) => mergeAccountOptions(prev, [option]));
      setFundAccountId(id);
    } else {
      setLocalCashAccountOptions((prev) => mergeAccountOptions(prev, [option]));
      setCashAccountId(id);
    }
    setNestedAccount(null);
  }

  const isEdit = Boolean(edit);

  const resetFrom = useCallback(() => {
    if (edit) {
      setFundAccountId(edit.fundAccountId);
      setAction(edit.action);
      setFundCode(edit.fundCode);
      setFundName(edit.fundName ?? "");
      setSecurityId(edit.securityId ?? null);
      setTradeDate(edit.tradeDate.slice(0, 10));
      setSettleDate(edit.settleDate ? edit.settleDate.slice(0, 10) : "");
      setQuantity(edit.quantity == null ? "" : String(edit.quantity));
      setPrice(edit.price == null ? "" : String(edit.price));
      setGrossAmount(edit.grossAmount == null ? "" : String(edit.grossAmount));
      setFee(edit.fee == null ? "" : String(edit.fee));
      setCashAccountId(edit.cashAccountId ?? "");
      setNote(edit.note ?? "");
    } else {
      setFundAccountId(defaultAccountId);
      setAction(defaultAction);
      setFundCode(defaultFundCode ?? "");
      setFundName(defaultFundName ?? "");
      setSecurityId(null);
      setTradeDate(todayText());
      setSettleDate("");
      setQuantity("");
      setPrice("");
      setGrossAmount("");
      setFee("");
      setCashAccountId(defaultCashAccountId ?? "");
      setNote("");
    }
    setLookup({ loading: false, error: "", name: "", variant: "" });
    setPriceLoading(false);
    setPriceHint("");
    submitModeRef.current = "save";
    setError("");
    setSubmitting(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, edit?.id]);

  useEffect(() => {
    if (!open) return;
    resetFrom();
  }, [open, resetFrom]);

  const isBuySell = action === "buy" || action === "sell";
  const isDividend = action === "dividend";
  const needsCash = isBuySell || isDividend;
  const computedGross = isBuySell ? round2(parseAmount(quantity) * parseAmount(price)) : parseAmount(grossAmount);
  const computedFee = parseAmount(fee);
  const computedNet = isBuySell || isDividend
    ? round2(action === "buy" ? computedGross + computedFee : Math.max(0, computedGross - computedFee))
    : 0;

  const lookupCode = useCallback(async (code: string) => {
    const trimmed = code.trim();
    if (!trimmed) return;
    setLookup({ loading: true, error: "", name: "", variant: "" });
    try {
      const res = await fetch(`/api/v1/exchange-funds/securities?code=${encodeURIComponent(trimmed)}&localOnly=1`, { cache: "no-store" });
      const json = (await res.json()) as { ok?: boolean; data?: { security?: { id: string; fundName: string | null; variant: string } | null } };
      const security = json.data?.security ?? null;
      if (security) {
        setSecurityId(security.id);
        setFundName(security.fundName ?? "");
        setLookup({ loading: false, error: "", name: security.fundName ?? "", variant: security.variant });
      } else {
        setLookup({ loading: false, error: t("exchangeFund.hint.newSecurity"), name: "", variant: "" });
      }
    } catch {
      setLookup({ loading: false, error: t("exchangeFund.hint.lookupFailed"), name: "", variant: "" });
    }
  }, [t]);

  /** 手动取成交日收盘价填进「成交价」：只读缓存/行情源，不改持仓，也不限定当天。 */
  const fetchClosePrice = useCallback(async () => {
    const code = fundCode.trim();
    if (!code || priceLoading) return;
    setPriceLoading(true);
    setPriceHint("");
    try {
      const params = new URLSearchParams({ code, date: tradeDate });
      const res = await fetch(`/api/v1/exchange-funds/prices?${params.toString()}`, { cache: "no-store" });
      const json = (await res.json()) as { ok?: boolean; data?: { price?: { closePrice?: number; priceDate?: string | null } | null } };
      const fetched = json.data?.price ?? null;
      const closePrice = Number(fetched?.closePrice);
      if (res.ok && json.ok && Number.isFinite(closePrice) && closePrice > 0) {
        setPrice(String(closePrice));
        setPriceHint(t("exchangeFund.hint.priceFetched", { date: String(fetched?.priceDate ?? tradeDate).slice(0, 10) }));
      } else {
        setPriceHint(t("exchangeFund.hint.priceUnavailable"));
      }
    } catch {
      setPriceHint(t("exchangeFund.hint.priceUnavailable"));
    } finally {
      setPriceLoading(false);
    }
  }, [fundCode, priceLoading, t, tradeDate]);

  const tabItems = useMemo(
    () => ACTIONS.map((value) => ({ id: value, label: t(ACTION_LABEL_KEYS[value]) })),
    [t],
  );

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    setError("");
    const code = fundCode.trim();
    if (!code) {
      setError(t("exchangeFund.error.codeRequired"));
      return;
    }
    if (!fundAccountId) {
      setError(t("exchangeFund.error.accountRequired"));
      return;
    }
    if (isBuySell && (parseAmount(quantity) <= 0 || parseAmount(price) <= 0)) {
      setError(t("exchangeFund.error.quantityPriceRequired"));
      return;
    }
    if (isDividend && computedGross <= 0) {
      setError(t("exchangeFund.error.amountRequired"));
      return;
    }
    if (needsCash && !cashAccountId) {
      setError(t("exchangeFund.error.cashAccountRequired"));
      return;
    }

    const payload = {
      ...(edit ? { id: edit.id } : {}),
      fundAccountId,
      action,
      tradeDate,
      settleDate: settleDate || null,
      fundCode: code,
      fundName: fundName.trim() || null,
      securityId: securityId || undefined,
      quantity: isBuySell || action === "split_share" || action === "merge_share" ? parseAmount(quantity) : null,
      price: isBuySell ? parseAmount(price) : null,
      grossAmount: isBuySell ? computedGross : (isDividend ? computedGross : 0),
      netAmount: needsCash ? computedNet : null,
      fee: computedFee,
      cashAccountId: needsCash ? cashAccountId : null,
      note: note.trim() || null,
    };

    setSubmitting(true);
    // 「保存并再记一笔」（仅新建）要留着窗口；其余先关窗，写库交给后台，失败再原样打开。
    const repeat = !isEdit && submitModeRef.current === "repeat";
    const repeatSnapshot: ExchangeFundRepeatDraftSnapshot | null = repeat
      ? { quantity, price, grossAmount, fee, note, settleDate, priceHint }
      : null;
    if (!repeat) {
      onClose();
      setSubmitting(false);
    } else {
      // 保存并再记一笔：表单立刻换到下一笔，写库交给后台，不占用下一笔的提交状态。
      submitModeRef.current = "save";
      setSubmitting(false);
      setQuantity("");
      setPrice("");
      setGrossAmount("");
      setFee("");
      setNote("");
      setSettleDate("");
      setPriceHint("");
    }
    runBackgroundCommit({
      id: `exchange-fund-save:${isEdit ? (edit?.id ?? "edit") : `new:${Date.now()}`}`,
      title: isEdit ? t("exchangeFund.title.edit") : t("exchangeFund.title.create"),
      steps: [
        {
          label: t("liabilityShell.saving"),
          run: async () => {
            try {
              const res = await fetch("/api/v1/exchange-funds/transactions", {
                method: isEdit ? "PATCH" : "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload),
              });
              const json = (await res.json()) as { ok?: boolean; error?: string };
              if (!res.ok || !json.ok) {
                return { ok: false, error: json.error ?? t("exchangeFund.error.saveFailed") };
              }
              return { ok: true };
            } catch {
              return { ok: false, error: t("exchangeFund.error.saveFailed") };
            }
          },
        },
      ],
      successLabel: t("backgroundTask.done"),
      onSuccess: () => {
        submitModeRef.current = "save";
        dispatchFinanceDataChanged({
          reason: isEdit ? "exchange-fund-update" : "exchange-fund-create",
          accountIds: [fundAccountId, cashAccountId].filter(Boolean),
        });
        onSaved?.();
      },
      onFailure: (errorCode) => {
        submitModeRef.current = "save";
        const message = errorCode ?? t("exchangeFund.error.saveFailed");
        if (repeat) {
          if (repeatSnapshot && !quantityValueRef.current.trim() && !grossAmountValueRef.current.trim()) {
            setQuantity(repeatSnapshot.quantity);
            setPrice(repeatSnapshot.price);
            setGrossAmount(repeatSnapshot.grossAmount);
            setFee(repeatSnapshot.fee);
            setNote(repeatSnapshot.note);
            setSettleDate(repeatSnapshot.settleDate);
            setPriceHint(repeatSnapshot.priceHint);
            setError(message);
          } else {
            const fallback = t("exchangeFund.error.saveFailed");
            showToast({
              message: `${fallback}：${errorCode || fallback}`,
              tone: "error",
              duration: 9000,
            });
          }
          return;
        }
        setError(message);
        onReopen?.();
      },
    });
  }

  const fundAccountField = (
    <label className="block min-w-0">
      <div className="form-label">{t("exchangeFund.field.account")}</div>
      <SmartSelect
        mode="single"
        value={fundAccountId}
        onChange={setFundAccountId}
        options={localAccountOptions}
        placeholder={t("exchangeFund.field.account")}
        searchable
        onCreateClick={() => setNestedAccount("fund")}
        createLabel={t("settings.accounts.add")}
      />
    </label>
  );

  return (
    <>
    <EntryModalShell
      open={open}
      heightKey="exchange-fund"
      width="lg"
      title={isEdit ? t("exchangeFund.title.edit") : t("exchangeFund.title.create")}
      subtitle={t("investment.product.exchange_fund")}
      onClose={onClose}
      onSubmit={handleSubmit}
      formRef={formRef}
      tabs={tabItems}
      activeTabId={action}
      onTabChange={(id) => setAction(id as ExchangeFundActionValue)}
      rulerLabels={tabItems.map((item) => item.label)}
      footer={(
        <>
          {error ? <span className="mr-auto text-xs font-medium text-red-600">{error}</span> : null}
          {isEdit ? null : (
            <button
              type="button"
              disabled={submitting}
              className="secondary-button h-9 px-4 text-sm disabled:opacity-50"
              onClick={() => {
                submitModeRef.current = "repeat";
                formRef.current?.requestSubmit();
              }}
            >
              {submitting ? t("exchangeFund.saving") : t("txForm.saveAndRepeat")}
            </button>
          )}
          <button type="submit" disabled={submitting} className="primary-button h-9 px-5 disabled:opacity-60">
            {submitting ? t("exchangeFund.saving") : t("common.save")}
          </button>
        </>
      )}
    >
      <div className="space-y-3">
        {/* 交易日期优先与资金账户一行；场内基金账户单独占一行 */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="block min-w-0">
            <div className="form-label">{t("exchangeFund.field.tradeDate")}</div>
            <input
              type="date"
              value={tradeDate}
              onChange={(event) => {
                setTradeDate(event.target.value);
                setPriceHint("");
              }}
              className="form-input"
            />
          </label>

          {needsCash ? (
            <label className="block min-w-0">
              <div className="form-label">{t("exchangeFund.field.cashAccount")}</div>
              <SmartSelect
                mode="single"
                value={cashAccountId}
                onChange={setCashAccountId}
                options={localCashAccountOptions}
                placeholder={t("exchangeFund.field.cashAccount")}
                searchable
                onCreateClick={() => setNestedAccount("cash")}
                createLabel={t("settings.accounts.add")}
              />
            </label>
          ) : (
            fundAccountField
          )}
        </div>

        {needsCash ? <div className="grid grid-cols-1">{fundAccountField}</div> : null}

        {/* 代码 | 手动取价 | 名称：同一行，手机让名称单独占一行 */}
        <div
          className={isBuySell
            ? "grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1.2fr)]"
            : "grid grid-cols-1 items-end gap-2 sm:grid-cols-2"}
        >
          <label className="block min-w-0">
            <div className="form-label">{t("exchangeFund.field.code")}</div>
            <input
              value={fundCode}
              onChange={(event) => {
                setFundCode(event.target.value.toUpperCase());
                setSecurityId(null);
                setLookup({ loading: false, error: "", name: "", variant: "" });
                setPriceHint("");
              }}
              onBlur={(event) => void lookupCode(event.target.value)}
              placeholder="510300 / 161725 / 508000"
              className="form-input tabular-nums"
            />
          </label>

          {isBuySell ? (
            <button
              type="button"
              onClick={() => void fetchClosePrice()}
              disabled={priceLoading || !fundCode.trim()}
              title={t("exchangeFund.fetchPrice")}
              aria-label={t("exchangeFund.fetchPrice")}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-amber-200 bg-amber-50 text-amber-700 transition-colors hover:border-amber-300 hover:bg-amber-100 disabled:opacity-50"
            >
              <DatabaseZap className={`h-4 w-4 ${priceLoading ? "animate-pulse" : ""}`} />
            </button>
          ) : null}

          <label className="col-span-2 block min-w-0 sm:col-span-1">
            <div className="form-label">{t("exchangeFund.field.name")}</div>
            {/* 查询状态不占额外行：查不到时把说明放进占位/描边，排版不跳动。 */}
            <input
              value={fundName || lookup.name}
              onChange={(event) => setFundName(event.target.value)}
              placeholder={lookup.error || t("exchangeFund.field.namePlaceholder")}
              title={lookup.error || undefined}
              className={`form-input ${lookup.error ? "border-amber-300" : ""}`}
            />
          </label>
        </div>

        {isBuySell ? (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <label className="block min-w-0">
              <div className="form-label">{t("exchangeFund.field.quantity")}</div>
              <CalcInput value={quantity} onChange={setQuantity} placeholder="100" label={t("exchangeFund.field.quantity")} precision={4} />
            </label>
            <label className="block min-w-0">
              <div className="form-label">{t("exchangeFund.field.price")}</div>
              <CalcInput value={price} onChange={setPrice} placeholder="3.215" label={t("exchangeFund.field.price")} precision={4} />
              {priceHint ? <div className="mt-1 text-[11px] text-slate-400">{priceHint}</div> : null}
            </label>
            <label className="block min-w-0">
              <div className="form-label">{t("exchangeFund.field.fee")}</div>
              <CalcInput value={fee} onChange={setFee} placeholder="0.00" label={t("exchangeFund.field.fee")} precision={2} />
            </label>
          </div>
        ) : isDividend ? (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block min-w-0">
              <div className="form-label">{t("exchangeFund.field.dividendAmount")}</div>
              <CalcInput value={grossAmount} onChange={setGrossAmount} placeholder="0.00" label={t("exchangeFund.field.dividendAmount")} precision={2} />
            </label>
            <label className="block min-w-0">
              <div className="form-label">{t("exchangeFund.field.fee")}</div>
              <CalcInput value={fee} onChange={setFee} placeholder="0.00" label={t("exchangeFund.field.fee")} precision={2} />
            </label>
          </div>
        ) : (
          <div className="grid grid-cols-1">
            <label className="block min-w-0">
              <div className="form-label">
                {action === "split_share" ? t("exchangeFund.field.splitQuantity") : t("exchangeFund.field.mergeQuantity")}
              </div>
              <CalcInput
                value={quantity}
                onChange={setQuantity}
                label={action === "split_share" ? t("exchangeFund.field.splitQuantity") : t("exchangeFund.field.mergeQuantity")}
                precision={4}
              />
              <div className="mt-1 text-[11px] text-slate-400">{t("exchangeFund.hint.noCashFlow")}</div>
            </label>
          </div>
        )}

        {needsCash ? (
          <div className={action === "buy" ? "grid grid-cols-1 gap-3" : "grid grid-cols-1 gap-3 sm:grid-cols-2"}>
            {action !== "buy" ? (
              <label className="block min-w-0">
                <div className="form-label">{t("exchangeFund.field.settleDate")}</div>
                <input type="date" value={settleDate} onChange={(event) => setSettleDate(event.target.value)} className="form-input" />
                <div className="mt-1 text-[11px] text-slate-400">{t("exchangeFund.hint.settleDateOptional")}</div>
              </label>
            ) : null}
            <div className="block min-w-0">
              <div className="form-label">{action === "buy" ? t("exchangeFund.field.cashOut") : t("exchangeFund.field.cashIn")}</div>
              <div className="form-input flex items-center justify-end bg-slate-50 tabular-nums text-slate-700">
                {computedNet.toFixed(2)}
              </div>
            </div>
          </div>
        ) : null}

        <label className="block">
          <div className="form-label">{t("detail.column.remark")}</div>
          <input value={note} onChange={(event) => setNote(event.target.value)} className="form-input" />
        </label>
      </div>
    </EntryModalShell>
    {nestedAccount && typeof document !== "undefined"
      ? createPortal(
          <NestedAddModal
            mode="compact"
            entityType="account"
            open={true}
            onClose={() => setNestedAccount(null)}
            onCreated={handleNestedAccountCreated}
            extraFields={nestedAccount === "fund"
              ? { kind: "investment", investProductType: "exchange_fund" }
              : undefined}
            hiddenFields={nestedAccount === "fund" ? ["kind", "investProductType"] : []}
            allowedAccountKinds={nestedAccount === "cash" ? ["bank_debit", "ewallet"] : undefined}
            nestedFieldData={nestedFieldData}
          />,
          document.body,
        )
      : null}
    </>
  );
}
