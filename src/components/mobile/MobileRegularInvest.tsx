"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { CalendarClock, ChevronDown, ChevronRight, Pause, Play, Repeat2 } from "lucide-react";
import { formatMoneyYuan } from "@/lib/format";
import { useI18n } from "@/lib/i18n";
import { MobileInvestmentsTabs } from "@/components/mobile/MobileInvestmentsTabs";
import type { ScheduledTaskType } from "@/lib/scheduled-task";

type MobilePlan = {
  id: string;
  taskType?: ScheduledTaskType;
  taskTypeLabel?: string | null;
  taskTitle?: string | null;
  planName?: string | null;
  targetName?: string | null;
  taskCategoryName?: string | null;
  fundName?: string | null;
  fundCode: string;
  accountLabel?: string | null;
  cashAccountLabel?: string | null;
  amount: number;
  intervalUnit: string;
  intervalValue: number;
  executionDay?: number | null;
  secondaryExecutionDay?: number | null;
  totalRuns?: number | null;
  nextRunDate?: string | null;
  executedCount?: number;
  status: string;
  /** Withheld by the balance guard (short balance, nothing booked) = the task failed.
   *  Same server-computed field the web plan table renders. */
  balanceBlocked?: boolean;
  /** Mortgage "bill" plans are system-generated and read-only. */
  isSystemTask?: boolean;
};

type Filter = "active" | "paused" | "all";

/** 计划列表的分组口径：按任务类型，或按目标账户（与账户页「按类型 / 按机构」同一套切换手势）。 */
type PlanGroupMode = "type" | "account";

const GROUP_MODE_STORAGE_KEY = "mmh_regular_invest_group_mode";
const collapsedStorageKey = (mode: PlanGroupMode) => `mmh_regular_invest_collapsed_${mode}`;

type TFunc = (key: string, params?: Record<string, string | number>) => string;

export function MobileRegularInvest({ plans }: { plans: MobilePlan[] }) {
  const { t } = useI18n();
  const [filter, setFilter] = useState<Filter>("active");
  const [busyId, setBusyId] = useState<string | null>(null);
  // 暂停 / 恢复只改这一行的状态：不整页 reload（会丢筛选页签与滚动位置）。
  const [localPlans, setLocalPlans] = useState(plans);
  useEffect(() => {
    setLocalPlans(plans);
  }, [plans]);

  const [groupMode, setGroupMode] = useState<PlanGroupMode>("type");
  // 默认全部展开（进这一页就是要看计划）；只有用户主动收起的组才记在这里。
  const [collapsedGroups, setCollapsedGroups] = useState<string[]>([]);
  useEffect(() => {
    try {
      const storedMode = window.localStorage.getItem(GROUP_MODE_STORAGE_KEY);
      if (storedMode === "type" || storedMode === "account") setGroupMode(storedMode);
      const parsed = JSON.parse(window.localStorage.getItem(collapsedStorageKey(storedMode === "account" ? "account" : "type")) ?? "[]");
      setCollapsedGroups(Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : []);
    } catch {
      // 读不到就用默认口径，不影响页面。
    }
  }, []);
  function changeGroupMode(mode: PlanGroupMode) {
    if (mode === groupMode) return;
    setGroupMode(mode);
    setCollapsedGroups([]);
    try {
      window.localStorage.setItem(GROUP_MODE_STORAGE_KEY, mode);
      window.localStorage.setItem(collapsedStorageKey(mode), "[]");
    } catch {
      // 隐私模式写不进去，忽略。
    }
  }
  function toggleGroup(label: string) {
    setCollapsedGroups((prev) => {
      const next = prev.includes(label) ? prev.filter((value) => value !== label) : [...prev, label];
      try {
        window.localStorage.setItem(collapsedStorageKey(groupMode), JSON.stringify(next));
      } catch {
        // 隐私模式写不进去，忽略。
      }
      return next;
    });
  }

  const visiblePlans = useMemo(
    () => localPlans.filter((plan) => filter === "all" || plan.status === filter),
    [filter, localPlans],
  );

  /** 分组头要吸在页签/标题/状态筛选下方，高度由 ResizeObserver 实测。 */
  const headerRef = useRef<HTMLDivElement | null>(null);
  const [stickyOffset, setStickyOffset] = useState(0);
  useEffect(() => {
    const header = headerRef.current;
    if (!header) return;
    const update = () => setStickyOffset(Math.ceil(header.getBoundingClientRect().height));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(header);
    return () => observer.disconnect();
  }, []);

  const groups = useMemo(() => {
    const map = new Map<string, MobilePlan[]>();
    for (const plan of visiblePlans) {
      const label = groupMode === "type"
        ? taskTypeLabel(plan, t)
        : plan.accountLabel || t("mobileRegularInvest.noTargetAccount");
      const list = map.get(label) ?? [];
      list.push(plan);
      map.set(label, list);
    }
    // 保持首次出现顺序：暂停/恢复或改状态时不至于整页重排，手指不会点错行。
    return [...map.entries()].map(([label, items]) => ({
      label,
      items,
      amount: items.reduce((sum, item) => sum + item.amount, 0),
    }));
  }, [visiblePlans, groupMode, t]);

  async function updateStatus(plan: MobilePlan) {
    const action = plan.status === "active" ? "pause" : "resume";
    setBusyId(plan.id);
    try {
      const response = await fetch("/api/v1/regular-invest", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: plan.id, action }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result?.ok) throw new Error(result?.error ?? t("mobileRegularInvest.updateFailed"));
      const updated = result.plan ?? {};
      const fallbackStatus = action === "pause" ? "paused" : "active";
      setLocalPlans((current) => current.map((item) => item.id === plan.id
        ? {
            ...item,
            status: updated.status ?? fallbackStatus,
            nextRunDate: updated.nextRunDate ?? item.nextRunDate,
            executedCount: updated.executedCount ?? updated.executedRuns ?? item.executedCount,
          }
        : item));
    } catch (error) {
      window.alert(error instanceof Error ? error.message : t("mobileRegularInvest.updateFailed"));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="h-full overflow-y-auto bg-slate-100">
      <div ref={headerRef} className="sticky top-0 z-20 border-b border-slate-200 bg-slate-50/95 backdrop-blur">
        {/* 与投资总览/其他共用同一组页签，三页之间始终能互相切回来。 */}
        <MobileInvestmentsTabs active="regular" />
        <div className="px-3 py-2">
          <div className="flex items-center justify-between px-1">
            <h1 className="text-sm font-semibold text-slate-900">{t("nav.scheduledTasks")}</h1>
            <span className="text-xs tabular-nums text-slate-500">{t("mobileRegularInvest.planCount", { count: localPlans.length })}</span>
          </div>
          <div className="mt-2 grid grid-cols-3 gap-1 rounded-lg bg-slate-200 p-1">
            {(["active", "paused", "all"] as const).map((value) => (
              <button key={value} type="button" onClick={() => setFilter(value)} className={`h-9 rounded-md text-xs font-semibold ${filter === value ? "bg-white text-indigo-700 shadow-sm" : "text-slate-600"}`}>
                {value === "active" ? t("regularInvest.client.status.active") : value === "paused" ? t("regularInvest.client.status.paused") : t("common.all")}
              </button>
            ))}
          </div>
          {/* 与账户页同一套「按…」切换：改口径时把分组收起的记忆一并清掉，免得旧组的收起态串到新口径。 */}
          <div className="mt-2 flex items-center justify-between gap-2 px-1">
            <span className="text-xs font-semibold text-slate-500">{t("mobileRegularInvest.planList")}</span>
            <div className="flex shrink-0 rounded-md bg-slate-200/80 p-0.5 text-[11px]">
              {(["type", "account"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={groupMode === mode}
                  onClick={() => changeGroupMode(mode)}
                  className={`rounded px-2.5 py-1 font-medium transition-colors ${groupMode === mode ? "bg-white text-indigo-700 shadow-sm" : "text-slate-500"}`}
                >
                  {t(mode === "type" ? "mobileRegularInvest.groupByType" : "mobileRegularInvest.groupByAccount")}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      <div className="space-y-2 px-3 py-3 pb-6">
        {groups.map((group) => {
          const collapsed = collapsedGroups.includes(group.label);
          return (
            <div key={group.label} className="space-y-2">
              {/* 组头吸在页签/标题/筛选下面，长列表滚到哪都还能收起或换组。 */}
              <button
                type="button"
                data-plan-group={group.label}
                aria-expanded={!collapsed}
                onClick={() => toggleGroup(group.label)}
                style={{ top: stickyOffset }}
                className="sticky z-10 -mx-3 flex min-h-11 w-[calc(100%+1.5rem)] items-center justify-between gap-2 border-b border-slate-200 bg-slate-100/95 px-4 text-left backdrop-blur active:bg-slate-200/80"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <ChevronDown size={14} className={`shrink-0 text-slate-400 transition-transform ${collapsed ? "-rotate-90" : ""}`} />
                  <span className="truncate text-xs font-semibold text-slate-600">{group.label}</span>
                  <span className="shrink-0 text-[11px] text-slate-400">{t("mobileRegularInvest.planCount", { count: group.items.length })}</span>
                </div>
                <div className="shrink-0 text-right leading-tight">
                  <div className="text-xs font-semibold tabular-nums text-slate-700">{formatMoneyYuan(group.amount)}</div>
                  <div className="text-[10px] text-slate-400">{t("mobileRegularInvest.groupPerPeriodTotal")}</div>
                </div>
              </button>
              {collapsed ? null : group.items.map((plan) => (
                <PlanCard key={plan.id} plan={plan} busy={busyId === plan.id} onToggleStatus={updateStatus} />
              ))}
            </div>
          );
        })}
        {groups.length === 0 ? <div className="rounded-lg border border-dashed border-slate-300 bg-white px-4 py-12 text-center text-sm text-slate-500">{t("mobileRegularInvest.noMatchingPlans")}</div> : null}
      </div>
    </div>
  );
}

function PlanCard({ plan, busy, onToggleStatus }: { plan: MobilePlan; busy: boolean; onToggleStatus: (plan: MobilePlan) => void }) {
  const { t } = useI18n();
  const active = plan.status === "active";
  return (
    <article className="rounded-lg border border-slate-200 bg-white px-3 py-3 shadow-sm">
      <div className="flex items-start gap-3">
        <span className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-lg ${active ? "bg-indigo-50 text-indigo-700" : "bg-slate-100 text-slate-500"}`}>
          <Repeat2 size={19} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h2 className="truncate text-sm font-semibold text-slate-900">{plan.planName || plan.taskTitle || plan.targetName || plan.taskCategoryName || plan.fundName || plan.fundCode}</h2>
            <span className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium ${active ? "bg-emerald-50 text-emerald-700" : "bg-slate-100 text-slate-500"}`}>{active ? t("regularInvest.client.status.active") : statusLabel(plan.status, t)}</span>
            {plan.balanceBlocked ? (
              <span
                title={t("regularInvest.client.status.balanceBlockedHint")}
                className="shrink-0 rounded bg-rose-50 px-1.5 py-0.5 text-[11px] font-semibold text-rose-600"
              >
                {t("regularInvest.client.status.balanceBlocked")}
              </span>
            ) : null}
          </div>
          <p className="mt-1 truncate text-xs text-slate-500">{taskTypeLabel(plan, t)} · {plan.accountLabel || t("mobileRegularInvest.noTargetAccount")}</p>
        </div>
        <button type="button" disabled={busy || plan.isSystemTask === true || (plan.status !== "active" && plan.status !== "paused")} onClick={() => onToggleStatus(plan)} title={plan.isSystemTask ? t("regularInvest.client.systemTask.title") : undefined} className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-slate-200 text-slate-600 disabled:opacity-40" aria-label={t(active ? "mobileRegularInvest.pausePlan" : "mobileRegularInvest.resumePlan")}>
          {active ? <Pause size={18} /> : <Play size={18} />}
        </button>
      </div>
      <div className="mt-3 grid grid-cols-3 gap-2 border-t border-slate-100 pt-3">
        <Metric label={t("initModal.ri.amountPerPeriod")} value={formatMoneyYuan(plan.amount)} />
        <Metric label={t("mobileRegularInvest.executionCycle")} value={formatInterval(plan, t)} />
        <Metric label={t("regularInvest.client.recordsCol.executed")} value={t("mobileRegularInvest.executedCount", { count: plan.executedCount ?? 0 })} alignRight />
      </div>
      {plan.status === "paused" ? (
        plan.cashAccountLabel ? (
          <div className="mt-3 flex min-w-0 items-center gap-1.5 text-xs text-slate-500">
            <span className="truncate">{plan.cashAccountLabel}</span>
            <ChevronRight size={15} className="ml-auto shrink-0 text-slate-400" />
          </div>
        ) : null
      ) : (
        <div className="mt-3 flex min-w-0 items-center gap-1.5 text-xs text-slate-500">
          <CalendarClock size={14} className="shrink-0" />
          <span className="truncate">{t("mobileRegularInvest.nextRun", { date: formatDate(plan.nextRunDate, t) })}</span>
          {plan.cashAccountLabel ? <><span className="text-slate-300">·</span><span className="truncate">{plan.cashAccountLabel}</span></> : null}
          <ChevronRight size={15} className="ml-auto shrink-0 text-slate-400" />
        </div>
      )}
    </article>
  );
}

function Metric({ label, value, alignRight = false }: { label: string; value: string; alignRight?: boolean }) {
  return <div className={`min-w-0 ${alignRight ? "text-right" : ""}`}><div className="text-[11px] text-slate-500">{label}</div><div className="mt-1 truncate text-xs font-semibold tabular-nums text-slate-900">{value}</div></div>;
}

function formatInterval(plan: MobilePlan, t: TFunc) {
  if (plan.totalRuns === 1) return t("regularInvest.interval.once");
  const unitKey = plan.intervalUnit === "day"
    ? "mobileRegularInvest.unit.day"
    : plan.intervalUnit === "week"
      ? "mobileRegularInvest.unit.week"
      : plan.intervalUnit === "year"
        ? "mobileRegularInvest.unit.year"
        : "mobileRegularInvest.unit.month";
  if (
    (plan.intervalUnit === "week" || plan.intervalUnit === "biweek") &&
    plan.intervalValue === 1 &&
    plan.executionDay != null &&
    plan.secondaryExecutionDay != null
  ) {
    const weekdayKey = (value: number) => `regularInvest.client.weekdayShort.${Math.min(7, Math.max(1, value))}` as const;
    const primary = t(weekdayKey(plan.executionDay));
    const secondary = t(weekdayKey(plan.secondaryExecutionDay));
    if (primary && secondary) return `${primary} / ${secondary}`;
  }
  if (
    (plan.intervalUnit === "month" || plan.intervalUnit === "year") &&
    plan.intervalValue === 1 &&
    plan.executionDay != null &&
    plan.secondaryExecutionDay != null
  ) {
    const primary = plan.intervalUnit === "month"
      ? t("regularInvest.daySuffix", { day: plan.executionDay })
      : t("regularInvest.client.everyYearDate", {
          month: Math.floor(plan.executionDay / 100),
          day: plan.executionDay % 100,
        });
    const secondary = plan.intervalUnit === "month"
      ? t("regularInvest.daySuffix", { day: plan.secondaryExecutionDay })
      : t("regularInvest.client.everyYearDate", {
          month: Math.floor(plan.secondaryExecutionDay / 100),
          day: plan.secondaryExecutionDay % 100,
        });
    return `${primary} / ${secondary}`;
  }
  return t("mobileRegularInvest.intervalFormat", { value: plan.intervalValue || 1, unit: t(unitKey) });
}

function formatDate(value: string | null | undefined, t: TFunc) {
  if (!value) return t("mobileRegularInvest.notScheduled");
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value.slice(0, 10);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function statusLabel(status: string, t: TFunc) {
  if (status === "completed") return t("regularInvest.client.status.completed");
  if (status === "stopped") return t("regularInvest.client.status.stopped");
  return status || t("mobileRegularInvest.status.unknown");
}

function taskTypeLabel(plan: MobilePlan, t: TFunc) {
  if (plan.taskType === "fund_regular_invest") return t("detailView.fundRegularInvest");
  if (plan.taskType === "transfer") return t("transaction.type.transfer");
  if (plan.taskType === "insurance_premium") return t("regularInvest.taskType.insurancePremium");
  if (plan.taskType === "income") return t("transaction.type.income");
  if (plan.taskType === "expense") return t("transaction.type.expense");
  return plan.taskTypeLabel || t("batchImport.fundSource.regularInvest");
}
