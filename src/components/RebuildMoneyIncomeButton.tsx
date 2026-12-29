"use client";

import { useState } from "react";
import { Calculator } from "lucide-react";

import { ModalLayer } from "@/components/ModalLayer";
import { ROW_ACTION_BUTTON_BOX_CLASS } from "@/components/AdvancedDataTable";
import { showAlertDialog, showConfirmDialog, showToast } from "@/lib/client/confirm-dialog";
import { dispatchFinanceDataChanged } from "@/lib/client/refresh";
import { todayDateLocalYmd } from "@/lib/date-utils";
import { formatMoney } from "@/lib/format";
import { useI18n } from "@/lib/i18n";

/**
 * 「续算」游标：每只基金上一次重算实际算到哪天，下次从它的下一天接着跑。
 *
 * 重算一次只跑一年，算完弹窗告诉用户算到哪天、要继续请再点一次（或在日期范围窗口里
 * 调整区间）。游标放在模块级 Map 里（按 账户+代码 分组），组件重新挂载也不会丢；
 * 关掉页面就重置，重置后再点会从最早一笔交易重新重放这一年（结果一致，只是多跑一次）。
 */
const rebuildCursors = new Map<string, string>();

/** 还剩多少天以上就建议「直接按当前份额手工加」，别再逐年重算。 */
const MANUAL_SHARES_HINT_DAYS = 365 * 3;

/** 一次重算覆盖的天数（与服务端 DAYS_PER_BATCH 同口径）；历史超过它就属于「一年以上」。 */
const RECALC_DAYS_PER_RUN = 366;

/** 日期范围窗口的默认区间：只重算最近半年（2026-12-29 用户要求）。 */
const DEFAULT_RECALC_MONTHS = 6;

type RebuildPreview = {
  startDate?: string | null;
  endDate?: string | null;
  totalDays?: number;
  batches?: number;
};

/** 日期范围选择窗口的草稿状态（YYYY-MM-DD）。 */
type RangeDraft = {
  from: string;
  to: string;
  /** 打开窗口时的默认起止日，用来判断用户是否改过区间（改过就提示耗时/漏算风险）。 */
  defaultFrom: string;
  defaultTo: string;
  /** 可选的最早日期（最早一笔交易的起算日）与最晚日期（今天）。 */
  minDate: string;
  maxDate: string;
  error: string;
};

/** YYYY-MM-DD + 1 天（只按日历日算，不碰时区）。 */
function nextDayYmd(ymd: string): string {
  const date = new Date(`${ymd}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

/** YYYY-MM-DD 往后推 N 天（只按日历日算，不碰时区）。 */
function addDaysYmd(ymd: string, days: number): string {
  const date = new Date(`${ymd}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** YYYY-MM-DD 往前推 N 个自然月（只按日历日算，不碰时区；月末自动落到目标月最后一天）。 */
function subtractMonthsYmd(ymd: string, months: number): string {
  const date = new Date(`${ymd}T00:00:00.000Z`);
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() - months);
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, lastDay));
  return date.toISOString().slice(0, 10);
}

/** `to - from` 的天数（两个 `YYYY-MM-DD`）。 */
function daysBetweenYmd(from: string, to: string): number {
  const fromMs = new Date(`${from}T00:00:00.000Z`).getTime();
  const toMs = new Date(`${to}T00:00:00.000Z`).getTime();
  return Math.max(0, Math.round((toMs - fromMs) / 86_400_000));
}

/** 区间天数（含两端，只按日历日算）。起点晚于终点或日期非法时返回 0。 */
function daySpanInclusive(from: string, to: string): number {
  const fromMs = Date.parse(`${from}T00:00:00.000Z`);
  const toMs = Date.parse(`${to}T00:00:00.000Z`);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs < fromMs) return 0;
  return Math.round((toMs - fromMs) / 86_400_000) + 1;
}

type AccrualResponse = {
  ok?: boolean;
  error?: string;
  data?: {
    status?: "accrued" | "skipped";
    days?: number;
    totalIncome?: number;
    fromDate?: string | null;
    toDate?: string | null;
    truncated?: boolean;
    removed?: number;
    pendingFrom?: string | null;
    skippedDays?: number;
  };
};

const FIELD_LABEL_CLS = "text-[11px] font-medium text-slate-500";
const FIELD_INPUT_CLS =
  "h-[var(--field-h-compact)] w-full rounded-md border border-slate-300 bg-white px-2 text-sm text-slate-800 outline-none transition-colors hover:border-slate-400 focus:border-blue-400 focus:ring-2 focus:ring-blue-100 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-400";

/**
 * 货基持仓行上的「重算收益结转」按钮。
 *
 * 平时的结转是从「上次结到哪天」往后补，改过买入日期、导入过老账单之后，前面那段
 * 空白永远补不上（游标只向前）。这个按钮走 `rebuild: true` + `fundCode`：清掉这一只
 * 基金已有的结转流水，从它最早一笔交易起按每日每万份收益逐日重放（同账户其它基金不受影响）。
 *
 * 点一次只重算一年（用户 2026-11-26 裁定）：服务端删/放都限制在当前这一年，
 * 算完弹窗显示「已重算到哪天，需要继续请再点一次」，下一次请求带上 `fromDate = 那天 + 1`
 * 接着往下跑。持仓超过半年时（2026-12-29 用户要求，与电子钱包绑货基的重算一致）
 * 先弹出日期范围选择窗口，默认只算最近半年，用户可自行调整；改过默认区间会提示
 * 耗时较长且可能因网络抖动遗漏，更早的差额在当前日期用「校准份额」校正即可。
 * 时间太久的货基（剩余三年以上）在弹窗里建议直接按当前份额手工加。
 */
export function RebuildMoneyIncomeButton({
  accountId,
  fundCode,
  fundName,
  onManualAdd,
}: {
  accountId: string;
  fundCode: string;
  fundName?: string | null;
  /** 用户不愿意逐年重算时去开「手工新增份额」的窗口（持仓行的买入弹窗，已带好这只基金）。 */
  onManualAdd?: () => void;
}) {
  const [loading, setLoading] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [rangeModal, setRangeModal] = useState<RangeDraft | null>(null);
  const { t } = useI18n();
  const displayName = fundName?.trim() || fundCode;
  const cursorKey = `${accountId}:${fundCode}`;

  /** 只读预览：这只基金的历史有多长。问不到就当「不知道」，退回原来的一年确认框。 */
  async function fetchPreview(): Promise<RebuildPreview | null> {
    try {
      const query = `accountId=${encodeURIComponent(accountId)}&fundCode=${encodeURIComponent(fundCode)}`;
      const res = await fetch(`/api/v1/fund/money-income/accrue?${query}`);
      const payload = (await res.json()) as { ok?: boolean; data?: RebuildPreview };
      return res.ok && payload.ok === true ? (payload.data ?? null) : null;
    } catch {
      return null;
    }
  }

  async function rebuild() {
    if (loading || preparing || rangeModal) return;
    const resumeFrom = rebuildCursors.get(cursorKey) ?? "";

    setPreparing(true);
    let preview: RebuildPreview | null = null;
    try {
      preview = await fetchPreview();
    } finally {
      setPreparing(false);
    }

    const previewStart = preview?.startDate ?? "";
    const previewEnd = preview?.endDate ?? todayDateLocalYmd();
    const cursorUsable = Boolean(resumeFrom)
      && resumeFrom <= previewEnd
      && (!previewStart || resumeFrom >= previewStart);
    const historyFrom = cursorUsable ? resumeFrom : previewStart;
    // 默认只重算最近半年（2026-12-29 用户要求）：起点不早于今天往前推半年。
    const halfYearAgo = subtractMonthsYmd(previewEnd, DEFAULT_RECALC_MONTHS);
    const defaultFromRaw = historyFrom && historyFrom < halfYearAgo ? halfYearAgo : historyFrom;
    const defaultFrom = defaultFromRaw && defaultFromRaw > previewEnd ? previewEnd : defaultFromRaw;

    // 2026-12-29 用户要求：持仓超过半年时，弹出日期范围选择窗口（与电子钱包绑货基的重算
    // 一致），默认只算最近半年，让用户自己选从哪天算到哪天；每次仍最多重算一年。
    if (previewStart && previewStart < halfYearAgo) {
      const from = defaultFrom || previewStart;
      setRangeModal({
        from,
        to: previewEnd,
        defaultFrom: from,
        defaultTo: previewEnd,
        minDate: previewStart,
        maxDate: previewEnd,
        error: "",
      });
      return;
    }

    const confirmed = await showConfirmDialog({
      title: t("moneyIncomeRebuild.confirmTitle"),
      message: t("moneyIncomeRebuild.confirmMessage", { name: displayName }),
      confirmLabel: t("moneyIncomeRebuild.confirmOk"),
      cancelLabel: t("moneyIncomeRebuild.cancel"),
      tone: "danger",
    });
    if (!confirmed) return;

    await runRebuild(cursorUsable ? resumeFrom : "", "");
  }

  /** 执行重算：fromDate / toDate 为空时沿用原行为（从头重放 / 补到今天）。 */
  async function runRebuild(fromDate: string, toDate: string) {
    setLoading(true);
    try {
      const res = await fetch("/api/v1/fund/money-income/accrue", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accountId,
          fundCode,
          rebuild: true,
          // 有起点＝从这天起（到 toDate，缺省今天）删掉并重放这一段；没有就从最早一笔交易起重来。
          ...(fromDate ? { fromDate } : {}),
          ...(fromDate && toDate ? { toDate } : {}),
        }),
      });
      const payload = (await res.json()) as AccrualResponse;
      if (!res.ok || payload.ok === false) {
        showToast({ message: payload.error ?? t("moneyIncomeRebuild.failed"), tone: "error" });
        return;
      }

      const data = payload.data;
      const days = data?.days ?? 0;
      // 缺数据不能当成「没有收益」糊过去：说明还没结到哪天、缺的几天是什么原因。
      const notes: string[] = [];
      if (data?.pendingFrom) {
        notes.push(t("moneyIncomeRebuild.pending", { from: data.pendingFrom, to: data.toDate ?? "-" }));
      }
      if ((data?.skippedDays ?? 0) > 0) {
        notes.push(t("moneyIncomeRebuild.skipped", { count: String(data?.skippedDays) }));
      }
      if (days > 0) {
        const text = t("moneyIncomeRebuild.done", {
          from: data?.fromDate ?? "-",
          to: data?.toDate ?? "-",
          days: String(days),
          amount: formatMoney(data?.totalIncome ?? 0),
        });
        if (data?.truncated) notes.unshift(t("moneyIncomeRebuild.truncated"));
        showToast({ message: [text, ...notes].join("｜") });
      } else {
        showToast({ message: notes.length > 0 ? notes.join("｜") : t("moneyIncomeRebuild.empty") });
      }

      // 一次只算一年：还有剩余（或卡在取不到万份收益的缺口）就留游标，并弹窗说清「算到哪天」。
      // 缺口（pendingFrom）优先当游标：下次从缺的那天起，不必把前面已经算好的那一年再删一遍。
      const lastTo = data?.toDate ?? null;
      const nextStart = data?.pendingFrom ?? (lastTo ? nextDayYmd(lastTo) : "");
      const moreToCompute = Boolean(nextStart) && (data?.truncated === true || Boolean(data?.pendingFrom));
      if (moreToCompute && lastTo) {
        rebuildCursors.set(cursorKey, nextStart);
        // 剩余天数按「本次选的终点（没选就是今天）」算，不能把用户选的子区间也算成剩余。
        const targetEnd = toDate || todayDateLocalYmd();
        const remainingDays = lastTo < targetEnd ? daysBetweenYmd(lastTo, targetEnd) : 0;
        await showAlertDialog({
          title: t("moneyIncomeRebuild.continueTitle"),
          message: [
            t("moneyIncomeRebuild.continue", { to: lastTo }),
            remainingDays > MANUAL_SHARES_HINT_DAYS
              ? t("moneyIncomeRebuild.continueOldHint", { years: String(Math.ceil(remainingDays / 365)) })
              : "",
            ...notes,
          ].filter(Boolean).join("\n"),
        });
      } else if (moreToCompute && nextStart) {
        // 一天都没算成（缺口就在起点）：不留「算到哪天」可报，但要把缺口记成下次的起点。
        rebuildCursors.set(cursorKey, nextStart);
      } else {
        rebuildCursors.delete(cursorKey);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
      dispatchFinanceDataChanged({ reason: "money-income-rebuild" });
    } catch (error) {
      showToast({
        message: error instanceof Error ? error.message : t("moneyIncomeRebuild.failed"),
        tone: "error",
      });
    } finally {
      setLoading(false);
    }
  }

  function confirmRange() {
    if (!rangeModal || loading) return;
    const { from, to } = rangeModal;
    if (!from || !to || to < from) {
      setRangeModal((previous) => previous ? { ...previous, error: t("moneyIncomeRebuild.rangeInvalid") } : previous);
      return;
    }
    setRangeModal(null);
    void runRebuild(from, to);
  }

  const rangeSpan = rangeModal ? daySpanInclusive(rangeModal.from, rangeModal.to) : 0;
  const rangeWindowTo = rangeModal && rangeModal.from
    ? (() => {
      const last = addDaysYmd(rangeModal.from, RECALC_DAYS_PER_RUN - 1);
      return last < rangeModal.to ? last : rangeModal.to;
    })()
    : "";
  const rangeModified = rangeModal
    ? rangeModal.from !== rangeModal.defaultFrom || rangeModal.to !== rangeModal.defaultTo
    : false;

  return (
    <>
      <button
        type="button"
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          void rebuild();
        }}
        disabled={loading || preparing}
        className={`${ROW_ACTION_BUTTON_BOX_CLASS} border-slate-200 bg-white text-slate-500 hover:border-emerald-200 hover:bg-emerald-50 hover:text-emerald-700 disabled:opacity-50`}
        title={t("moneyIncomeRebuild.title", { name: displayName })}
        aria-label={t("moneyIncomeRebuild.button")}
      >
        <Calculator className={loading || preparing ? "animate-pulse" : undefined} />
      </button>

      {rangeModal ? (
        <ModalLayer
          className="fixed inset-0 flex items-center justify-center bg-black/30 p-4 backdrop-blur-[1px]"
          onMouseDown={() => {
            if (!loading) setRangeModal(null);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={t("moneyIncomeRebuild.rangeTitle")}
            className="w-[440px] max-w-[calc(100vw-2rem)] rounded-xl border border-slate-200 bg-white shadow-xl"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
              <div className="text-sm font-semibold text-slate-800">{t("moneyIncomeRebuild.rangeTitle")}</div>
              <button
                type="button"
                onClick={() => setRangeModal(null)}
                disabled={loading}
                className="rounded p-1 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600 disabled:cursor-not-allowed disabled:text-slate-300"
                aria-label={t("common.close")}
              >
                <span aria-hidden="true">×</span>
              </button>
            </div>

            <div className="grid gap-3 px-4 py-3">
              <div className="text-xs leading-snug text-slate-500">
                {t("moneyIncomeRebuild.rangeDesc", { name: displayName })}
              </div>

              <div className="flex items-end gap-2">
                <label className="grid min-w-0 flex-1 gap-1">
                  <span className={FIELD_LABEL_CLS}>{t("moneyIncomeRebuild.rangeFromLabel")}</span>
                  <input
                    type="date"
                    value={rangeModal.from}
                    min={rangeModal.minDate || undefined}
                    max={rangeModal.maxDate || undefined}
                    onChange={(event) => setRangeModal((previous) => previous
                      ? { ...previous, from: event.target.value, error: "" }
                      : previous)}
                    className={FIELD_INPUT_CLS}
                    aria-label={t("moneyIncomeRebuild.rangeFromLabel")}
                  />
                </label>
                <span className="pb-2 text-xs text-slate-400">~</span>
                <label className="grid min-w-0 flex-1 gap-1">
                  <span className={FIELD_LABEL_CLS}>{t("moneyIncomeRebuild.rangeToLabel")}</span>
                  <input
                    type="date"
                    value={rangeModal.to}
                    min={rangeModal.from || rangeModal.minDate || undefined}
                    max={rangeModal.maxDate || undefined}
                    onChange={(event) => setRangeModal((previous) => previous
                      ? { ...previous, to: event.target.value, error: "" }
                      : previous)}
                    className={FIELD_INPUT_CLS}
                    aria-label={t("moneyIncomeRebuild.rangeToLabel")}
                  />
                </label>
              </div>

              <div className="text-[11px] leading-snug text-slate-500">
                {t("moneyIncomeRebuild.rangeHint")}
              </div>

              {rangeModal.from && rangeModal.to && rangeModal.to >= rangeModal.from ? (
                <div className="text-[11px] leading-snug text-slate-600">
                  {t("moneyIncomeRebuild.rangeWindow", { from: rangeModal.from, to: rangeWindowTo })}
                </div>
              ) : null}

              {rangeModified ? (
                <div className="text-[11px] leading-snug text-amber-600">
                  {t("moneyIncomeRebuild.rangeModifiedHint")}
                </div>
              ) : null}

              {rangeSpan > RECALC_DAYS_PER_RUN ? (
                <div className="text-[11px] leading-snug text-amber-600">
                  {t("moneyIncomeRebuild.rangeLargeHint", { days: String(rangeSpan) })}
                </div>
              ) : null}

              {rangeModal.error ? (
                <div className="text-[11px] text-rose-600">{rangeModal.error}</div>
              ) : null}
            </div>

            <div className="flex items-center justify-between gap-2 border-t border-slate-100 bg-slate-50 px-4 py-2.5">
              <div>
                {onManualAdd ? (
                  <button
                    type="button"
                    onClick={() => {
                      setRangeModal(null);
                      onManualAdd();
                    }}
                    disabled={loading}
                    className="rounded px-1.5 py-1 text-xs font-medium text-blue-600 transition-colors hover:bg-blue-50 disabled:cursor-not-allowed disabled:text-slate-300"
                  >
                    {t("moneyIncomeRebuild.rangeManual")}
                  </button>
                ) : null}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setRangeModal(null)}
                  disabled={loading}
                  className="inline-flex h-8 items-center justify-center rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 disabled:cursor-not-allowed disabled:text-slate-400"
                >
                  {t("moneyIncomeRebuild.cancel")}
                </button>
                <button
                  type="button"
                  onClick={confirmRange}
                  disabled={loading}
                  className="inline-flex h-8 items-center justify-center rounded-lg bg-blue-600 px-3 text-xs font-medium text-white shadow-sm transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {t("moneyIncomeRebuild.confirmOk")}
                </button>
              </div>
            </div>
          </div>
        </ModalLayer>
      ) : null}
    </>
  );
}
