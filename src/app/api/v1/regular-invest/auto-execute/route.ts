import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getHouseholdTimeZone } from "@/lib/server/household-preferences";
import { FundCashFlowKind, FundSubtype, IntervalUnit, RegularInvestStatus, type Prisma } from "@prisma/client";
import { recalcFundPositions } from "@/lib/fund/recalcPosition";
import { getFundProfileNameMap, normalizeFundDisplayName, resolveFundName } from "@/lib/fund/fundProfile";
import { createFundTransactionWithCashFlows } from "@/lib/fund/transactions";
import { recalcAndSaveAccountBalance } from "@/lib/server/account-balance";
import { fundArrivalDate, fundConfirmDate, getFundDateContext } from "@/lib/fund/confirmDays";
import { getFundFeeRate, getFundFeeRateByDate } from "@/lib/fund/feeRate";
import { fundFeeFromRatePercent, fundFeeRateFraction } from "@/lib/fund/fee-calculation";
import { formatDateUtc, businessDayStartUtc, todayDateBusinessYmd } from "@/lib/date-utils";
import { logger } from "@/lib/logger";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { fetchHistoricalNavList, getFundNavFromCacheOnly, preloadNavListToCache } from "@/lib/fund/navCache";
import { normalizeFundUnitsDecimals, roundFundUnits } from "@/lib/fund/unit-precision";
import { calculateConfirmedBuyUnits } from "@/lib/fund/refund-link";
import {
  REGULAR_INVEST_CATEGORY_NAME,
  regularInvestBuyNote,
  regularInvestFailureNote,
  regularInvestRefundNote,
} from "@/lib/fund/regular-invest-display";
import { decodeScheduledTaskMemo } from "@/lib/scheduled-task";
import { revalidateAfterInvestChange, revalidateAfterTxChange } from "@/lib/server/revalidate";
import { calcInitialScheduledRunDate as calcInitialRunDate, calcNextScheduledRunDate as calcNextRunDate, skipWeekend } from "@/lib/scheduled-task-date";
import { executeNonFundScheduledTaskPlan, isNonFundScheduledTask } from "@/lib/server/scheduled-task-executor";
import { executeDepositPlan } from "@/lib/server/deposit-plan-tasks";
import { ensureBondPlansForHousehold, BOND_MATURITY_PLAN_FUND_CODE, BOND_ACCRUAL_PLAN_FUND_CODE, BOND_PAYOUT_PLAN_FUND_CODE } from "@/lib/server/bond-plan-tasks";
import { autoAccrueBondPeriodicInterestForLot } from "@/lib/server/bond-auto-interest";
import { resolveCategorySnapshot } from "@/lib/default-categories";
import { ENTRY_ORIGIN_SCHEDULED_TASK } from "@/lib/transaction-semantics";
import { acquireScheduledTaskPlanLock } from "@/lib/server/scheduled-task-lock";
import { runExclusive } from "@/lib/server/interest-accrual";
import {
  resolveScheduledTaskBalanceBlocks,
  scheduledTaskBalanceBlockReason,
  type ScheduledTaskBalanceBlock,
} from "@/lib/server/scheduled-task-balance-guard";
import { buildLatestNavDateMap, isConfirmedNavGap } from "@/lib/server/regular-invest-plan";

const AUTO_EXECUTE_TRANSACTION_OPTIONS = {
  maxWait: 10_000,
  timeout: 60_000,
};

type AutoExecuteRoundDetail = { planId: string; fundCode: string; action: string; reason?: string };

type AutoExecuteRoundResult = {
  ok: boolean;
  error?: string;
  executedCount: number;
  skippedCount: number;
  completedCount: number;
  skippedPaused: number;
  skippedGap: number;
  /** Records whose NAV was actually acquired/backfilled by this round (0 when NAV is not published yet). */
  navFilled: number;
  details: AutoExecuteRoundDetail[];
  hasMoreDue: boolean;
  /** Ids of plans withheld by the balance guard (insufficient balance → nothing booked). */
  blockedPlanIds: string[];
};

/**
 * 一个执行周期大约多少自然日 —— 只用来判断「游标落后是否超过一个周期」。
 * 目的不是精确日历，而是给「当期 vs 历史」划一条界：日频漏 1 天仍自动补，
 * 漏 2 天以上就交给用户确认；月频漏 19 天（月内）仍自动补。
 */
function intervalPeriodDays(unit: string, value: number | null | undefined) {
  const perUnit = unit === "day" ? 1 : unit === "week" ? 7 : unit === "month" ? 30 : unit === "year" ? 365 : 1;
  return Math.max(1, perUnit * Math.max(1, value ?? 1));
}

/** Are there still active plans with a due next run? */
async function hasMoreDuePlans(householdId: string, now: Date) {
  const where: Prisma.RegularInvestPlanWhereInput = {
    householdId,
    status: RegularInvestStatus.active,
    nextRunDate: { lte: now },
    // 债券提醒行永不过期执行（never auto-executed），不计入"还有待执行"。
    NOT: { fundCode: { in: [BOND_MATURITY_PLAN_FUND_CODE, BOND_ACCRUAL_PLAN_FUND_CODE, BOND_PAYOUT_PLAN_FUND_CODE] } },
  };
  const count = await prisma.regularInvestPlan.count({ where });
  return count > 0;
}

async function executeAutoExecuteRound(householdId: string, now: Date): Promise<AutoExecuteRoundResult> {
  try {
    const todayStr = todayDateBusinessYmd(await getHouseholdTimeZone(householdId));

    const allPlans = await prisma.regularInvestPlan.findMany({
      where: { householdId, status: RegularInvestStatus.active },
    });

    if (allPlans.length === 0) {
      return { ok: true, executedCount: 0, skippedCount: 0, completedCount: 0, skippedPaused: 0, skippedGap: 0, navFilled: 0, details: [], hasMoreDue: false, blockedPlanIds: [] };
    }

    // ── Phase 1: Filter & load all data in batch ──
    const plansToRun: typeof allPlans = [];
    const completed: string[] = [];

    for (const p of allPlans) {
      const task = decodeScheduledTaskMemo(p.memo);
      // 债券「到期」计划行仍是"提醒"而非"任务"：本金到账时间/金额不确定、且可能有核销，
      // 必须手工确认，绝不能自动落账 —— 直接从执行集里剔除（保持 active 供展示）。
      // 「付息」计划行则**照存款口径自动落账**（每个应付息日生成 生息+取息 一对记录），
      // 所以不能在这里 continue，交给下面 generalPlans 轮次里的 bond_interest_payout 分支。
      if (task.type === "bond_maturity") continue;
      const isNonFundTask = isNonFundScheduledTask(task.type);
      const hasReachedRunLimit = !!(p.totalRuns && p.executedRuns >= p.totalRuns);
      const hasPassedEndDate = !!(p.endDate && p.endDate < now);
      const nextRunDate = p.nextRunDate ?? calcInitialRunDate(
        p.startDate,
        p.intervalUnit as IntervalUnit,
        p.intervalValue,
        p.executionDay,
        !isNonFundTask,
        p.secondaryExecutionDay,
      );
      const hasNoPendingHistoricalRun = hasPassedEndDate && nextRunDate > p.endDate!;
      if (hasReachedRunLimit || (!isNonFundTask && hasNoPendingHistoricalRun)) {
        completed.push(p.id);
      } else {
        plansToRun.push(p);
      }
    }

    if (completed.length > 0) {
      await prisma.regularInvestPlan.updateMany({ where: { id: { in: completed } }, data: { status: RegularInvestStatus.completed } });
    }

    if (plansToRun.length === 0) {
      return { ok: true, executedCount: 0, skippedCount: 0, completedCount: completed.length, skippedPaused: 0, skippedGap: 0, navFilled: 0, details: [], hasMoreDue: false, blockedPlanIds: [] };
    }

    // Balance guard (settings → scheduled tasks, off by default): a **due** plan whose
    // funding account cannot cover it is not booked at all; the plan stays where it is
    // (nextRunDate is not advanced = stays overdue = reads as failed) and is retried
    // automatically once the balance is topped up. With the guard off this map is empty
    // and the historical behaviour (book anyway, possibly overdrawn) applies.
    // Manual entry points (/regular-invest/execute, /batch-execute) never look at the
    // balance, so "ignore balance and generate" reuses them and needs no new endpoint.
    const balanceBlocks: Map<string, ScheduledTaskBalanceBlock> = await resolveScheduledTaskBalanceBlocks({
      householdId,
      plans: plansToRun.map((plan) => ({
        id: plan.id,
        accountId: plan.accountId,
        cashAccountId: plan.cashAccountId,
        amount: plan.amount,
        nextRunDate: plan.nextRunDate,
        status: plan.status,
        task: decodeScheduledTaskMemo(plan.memo),
      })),
      now,
    });
    const blockedPlanIds = [...balanceBlocks.keys()];

    const generalPlans = plansToRun
      .filter((plan) => isNonFundScheduledTask(decodeScheduledTaskMemo(plan.memo).type))
      .sort((left, right) => {
        // 生息 → 取息 → 取本的**硬顺序**：取息必须等生息先生成利息收入，取本必须等
        // 利息清算完毕。判据用 memo 解码出的任务类型（与执行分支 executeDepositPlan /
        // bond 分支的判定**同源**），而不是 plan.planAction —— planAction 对历史
        // 计划行可能是 null（如旧 depi_ 无显式动作），会导致排序失效、取息跑到生息之前
        // （2026-10-01 用户报障：生息取息计划没有时间顺序）。sort 是稳定的，同 rank
        // 保持 findMany 自然顺序，不影响其它非存款/债券计划的相对次序。
        const rank = (plan: typeof left) => {
          const task = decodeScheduledTaskMemo(plan.memo);
          if (task.type === "deposit_interest_accrual" || task.type === "bond_interest_accrual") return 0;
          if (task.type === "deposit_interest_payout" || task.type === "bond_interest_payout") return 1;
          if (task.type === "deposit_maturity" || task.type === "bond_maturity") return 2;
          return 3;
        };
        return rank(left) - rank(right);
      });
    const fundPlans = plansToRun.filter((plan) => !isNonFundScheduledTask(decodeScheduledTaskMemo(plan.memo).type));

    const generalExecuted: string[] = [];
    const generalSkipped: string[] = [];
    const generalDetails: Array<{ planId: string; fundCode: string; action: string; reason?: string }> = [];
    let generalGeneratedCount = 0;

    for (const plan of generalPlans) {
      const task = decodeScheduledTaskMemo(plan.memo);
      try {
        const balanceBlock = balanceBlocks.get(plan.id);
        if (balanceBlock) {
          // Insufficient balance → book nothing and do not advance the cursor: that
          // state IS "this scheduled task failed".
          generalSkipped.push(plan.id);
          generalDetails.push({
            planId: plan.id,
            fundCode: plan.fundCode,
            action: "failed",
            reason: scheduledTaskBalanceBlockReason(balanceBlock),
          });
          continue;
        }
        if (plan.nextRunDate > now) {
          generalSkipped.push(plan.id);
          generalDetails.push({ planId: plan.id, fundCode: plan.fundCode, action: "skipped", reason: "not due" });
          continue;
        }
        if (task.type === "bond_interest_accrual" || task.type === "bond_interest_payout") {
          // 新三动作组：bonda_ 只生成收入，bondi_ 只取出收入；旧 bondi_ 无显式动作时
          // 继续走兼容的「生息+取息」路径，避免历史计划重复或漏账。
          const lotId = plan.id.startsWith("bonda_")
            ? plan.id.slice("bonda_".length)
            : plan.id.startsWith("bondi_") ? plan.id.slice("bondi_".length) : "";
          const hasExplicitAction = Boolean(plan.planAction);
          const result = lotId
            ? task.type === "bond_interest_payout" && hasExplicitAction
              ? await (await import("@/lib/server/bond-auto-interest")).autoWithdrawAccruedBondInterestForLot({ householdId, lotId, today: businessDayStartUtc(now, await getHouseholdTimeZone(householdId)), planId: plan.id })
              : await autoAccrueBondPeriodicInterestForLot({ householdId, lotId, today: now, planId: plan.id, createTransfer: task.type !== "bond_interest_accrual" })
            : { status: "skipped" as const, reason: "计划行 id 不是存单级" };
          if (result.status === "accrued") {
            generalExecuted.push(plan.id);
            generalGeneratedCount += (result.pairs ?? 0) * 2;
            generalDetails.push({
              planId: plan.id,
              fundCode: plan.fundCode,
              action: "executed",
              reason: `生成 ${result.pairs ?? 0} 期付息（生息+取息），合计 ${result.totalInterest ?? 0}`,
            });
          } else {
            generalSkipped.push(plan.id);
            generalDetails.push({ planId: plan.id, fundCode: plan.fundCode, action: "skipped", reason: result.reason ?? "无应付息" });
          }
          continue;
        }
        if (task.type === "deposit_maturity" || task.type === "deposit_interest_accrual" || task.type === "deposit_interest_payout") {
          const result = await executeDepositPlan({ householdId, plan, task, now });
          if (result.pairs > 0 || result.executed) {
            generalExecuted.push(plan.id);
            generalGeneratedCount += result.pairs;
            generalDetails.push({ planId: plan.id, fundCode: plan.fundCode, action: "executed", reason: result.message });
          } else {
            generalSkipped.push(plan.id);
            generalDetails.push({ planId: plan.id, fundCode: plan.fundCode, action: "skipped", reason: result.message });
          }
          continue;
        }
        const result = await executeNonFundScheduledTaskPlan({
          householdId,
          plan,
          task,
          now,
        });
        if (result.generatedCount > 0) {
          generalExecuted.push(plan.id);
          generalGeneratedCount += result.generatedCount;
          generalDetails.push({ planId: plan.id, fundCode: plan.fundCode, action: "executed", reason: `生成 ${result.generatedCount} 条` });
        } else {
          generalSkipped.push(plan.id);
          generalDetails.push({ planId: plan.id, fundCode: plan.fundCode, action: "skipped", reason: result.message });
        }
      } catch (e) {
        generalSkipped.push(plan.id);
        generalDetails.push({ planId: plan.id, fundCode: plan.fundCode, action: "skipped", reason: e instanceof Error ? e.message : "执行失败" });
      }
    }

    if (fundPlans.length === 0) {
      if (generalExecuted.length > 0) revalidateAfterTxChange();
      return {
        ok: true,
        executedCount: generalGeneratedCount,
        skippedCount: generalSkipped.length,
        completedCount: completed.length,
        skippedPaused: 0,
        skippedGap: 0,
        navFilled: 0,
        details: generalDetails,
        hasMoreDue: await hasMoreDuePlans(householdId, now),
        blockedPlanIds,
      };
    }

    // Batch-check already-run-today
    plansToRun.splice(0, plansToRun.length, ...fundPlans);
    const fundCodeSet = new Set(plansToRun.map(p => p.fundCode));
    const fundNameByCode = await getFundProfileNameMap(fundCodeSet);
    await Promise.all([...fundCodeSet].map(async (code) => {
      if (fundNameByCode.has(code)) return;
      const resolvedName = await resolveFundName(code, { householdId });
      if (resolvedName) fundNameByCode.set(code, resolvedName);
    }));
    const fundDisplayNameForPlan = (plan: typeof plansToRun[number]) =>
      fundNameByCode.get(plan.fundCode) ?? normalizeFundDisplayName(plan.fundCode, plan.fundName) ?? plan.fundCode;
    const alreadyRunToday = await prisma.fundTransaction.findMany({
      where: { fundCode: { in: [...fundCodeSet] }, source: "regular_invest", applyDate: { gte: new Date(todayStr + "T00:00:00Z"), lte: new Date(todayStr + "T23:59:59Z") }, deletedAt: null },
      select: { fundCode: true, fundAccountId: true },
    });
    const runTodaySet = new Set(alreadyRunToday.map(r => `${r.fundCode}|${r.fundAccountId}`));

    // Load accounts
    const accountIds = [...new Set(plansToRun.map(p => p.accountId))];
    const cashAccountIds = [...new Set(plansToRun.map(p => p.cashAccountId).filter(Boolean))];
    const [fundAccs, cashAccs] = await Promise.all([
      prisma.account.findMany({ where: { id: { in: accountIds } } }),
      cashAccountIds.length > 0 ? prisma.account.findMany({ where: { id: { in: cashAccountIds as string[] } }, select: { id: true, name: true } }) : Promise.resolve([]),
    ]);
    const fundAccMap = new Map(fundAccs.map(a => [a.id, a] as [string, typeof a]));
    const cashAccMap = new Map(cashAccs.map(a => [a.id, a] as [string, typeof a]));

    // ── Phase 2: Pre-compute all plan data, then generate ALL records in ONE transaction ──
    const executed: string[] = [];
    const skipped: string[] = [];
    const details: Array<{ planId: string; fundCode: string; action: string; reason?: string }> = [];
    let skippedPaused = 0;
    let skippedGap = 0;
    const genStart = Date.now();

    // Pre-compute per-plan data (no DB calls)
    type PlanExec = {
      plan: typeof plansToRun[number];
      fundAcc: NonNullable<typeof fundAccMap.get extends (id: string) => infer R ? R : never>;
      cashAcc: ReturnType<typeof cashAccMap.get>;
      runDate: Date;
      confirmDate: Date;
      confirmDateStr: string;
      arrivalDate: Date;
      amountNum: number;
      feeRate: number;
      feeAmount: number;
      newExecutedRuns: number;
      willComplete: boolean;
      nextRun: Date;
    };
    const execs: PlanExec[] = [];

    for (const plan of plansToRun) {
      const balanceBlock = balanceBlocks.get(plan.id);
      if (balanceBlock) {
        // Insufficient balance → book nothing and do not advance the cursor (failed).
        skipped.push(plan.id);
        details.push({
          planId: plan.id,
          fundCode: plan.fundCode,
          action: "failed",
          reason: scheduledTaskBalanceBlockReason(balanceBlock),
        });
        continue;
      }
      if (plan.nextRunDate > now) {
        skipped.push(plan.id);
        details.push({ planId: plan.id, fundCode: plan.fundCode, action: "skipped", reason: "未到执行日" });
        continue;
      }
      if (runTodaySet.has(`${plan.fundCode}|${plan.accountId}`)) {
        skipped.push(plan.id);
        details.push({ planId: plan.id, fundCode: plan.fundCode, action: "skipped", reason: "今日已执行" });
        continue;
      }
      const fundAcc = fundAccMap.get(plan.accountId);
      if (!fundAcc) {
        skipped.push(plan.id);
        details.push({ planId: plan.id, fundCode: plan.fundCode, action: "skipped", reason: "基金账户不存在" });
        continue;
      }

      const cashAcc = plan.cashAccountId ? cashAccMap.get(plan.cashAccountId) ?? null : null;
      const runDate = skipWeekend(new Date(plan.nextRunDate));
      const runDateStr = formatDateUtc(runDate);
      // 后台自动执行只负责「当期」这一期，不替用户补历史。
      // 游标落后超过一个周期时（日频 >1 天、周频 >1 周、月频 >1 月）一律不落账：
      // 否则每打开一次页面就补一期，用户删掉一期又冒出下一期，看起来就是「删掉的记录被恢复了」。
      // 历史缺口交给用户在计划任务面板显式「批量补记」/「执行」，那里有墓碑去重和明确意图。
      const lagDays = Math.floor(
        (Date.parse(`${todayStr}T00:00:00Z`) - Date.parse(`${runDateStr}T00:00:00Z`)) / 86400000,
      );
      if (lagDays > intervalPeriodDays(plan.intervalUnit, plan.intervalValue)) {
        skipped.push(plan.id);
        details.push({
          planId: plan.id,
          fundCode: plan.fundCode,
          action: "skipped",
          reason: `已落后 ${lagDays} 天（超过一个执行周期），需在计划任务里确认补记`,
        });
        continue;
      }
      const fundDateContext = await getFundDateContext(plan.accountId, plan.fundCode);
      let confirmDateStr = fundConfirmDate(runDateStr, fundDateContext.days, fundDateContext.tradingCalendar);
      if (confirmDateStr < runDateStr) {
        logger.warn(`confirmDate ${confirmDateStr} < runDate ${runDateStr}, confirmDays=${fundDateContext.days}`, "auto-execute");
        confirmDateStr = runDateStr;
      }
      const confirmDate = new Date(Date.UTC(parseInt(confirmDateStr.slice(0, 4)), parseInt(confirmDateStr.slice(5, 7)) - 1, parseInt(confirmDateStr.slice(8, 10))));
      const arrivalDateStr = fundArrivalDate(confirmDateStr, fundDateContext.arrivalDays, fundDateContext.tradingCalendar);
      const arrivalDate = new Date(Date.UTC(parseInt(arrivalDateStr.slice(0, 4)), parseInt(arrivalDateStr.slice(5, 7)) - 1, parseInt(arrivalDateStr.slice(8, 10))));
      const amountNum = parseFloat(String(plan.amount));
      const newExecutedRuns = plan.executedRuns + 1;
      const nextRun = calcNextRunDate(
        runDate,
        plan.intervalUnit as IntervalUnit,
        plan.intervalValue,
        plan.executionDay,
        true,
        plan.secondaryExecutionDay,
      );
      const willComplete = !!(
        (plan.totalRuns && newExecutedRuns >= plan.totalRuns) ||
        (plan.endDate && plan.endDate < nextRun));

      execs.push({
        plan, fundAcc, cashAcc, runDate, confirmDate, confirmDateStr, arrivalDate,
        amountNum, feeRate: 0, feeAmount: 0, newExecutedRuns, willComplete, nextRun,
      });
    }

    if (execs.length === 0) {
      if (generalExecuted.length > 0) revalidateAfterTxChange();
      return {
        ok: true,
        executedCount: generalGeneratedCount,
        skippedCount: generalSkipped.length + skipped.length,
        completedCount: completed.length,
        skippedPaused,
        skippedGap,
        navFilled: 0,
        details: [...generalDetails, ...details],
        hasMoreDue: await hasMoreDuePlans(householdId, now),
        blockedPlanIds,
      };
    }

    // 判定「确认日是否真的没有净值」之前，先把本地缓存里缺失的确认日**回源补齐**：
    // 「本地缓存没有」不等于「该日没有净值」（预加载范围可能没覆盖这些日期），
    // 否则正常交易日的定投会被当成无净值日而顺着游标永久跳过。
    const missingNavKeys = new Map<string, { fundCode: string; confirmDateStr: string }>();
    for (const e of execs) {
      if (e.confirmDateStr >= todayStr) continue;
      if (await getFundNavFromCacheOnly(e.plan.fundCode, e.confirmDate)) continue;
      missingNavKeys.set(`${e.plan.fundCode}|${e.confirmDateStr}`, { fundCode: e.plan.fundCode, confirmDateStr: e.confirmDateStr });
    }
    const navCoverageFailedFunds = new Set<string>();
    if (missingNavKeys.size > 0) {
      const byFund = new Map<string, string[]>();
      for (const value of missingNavKeys.values()) {
        byFund.set(value.fundCode, [...(byFund.get(value.fundCode) ?? []), value.confirmDateStr]);
      }
      for (const [code, dateStrs] of byFund) {
        const sorted = [...dateStrs].sort();
        try {
          const navList = await fetchHistoricalNavList(code, sorted[0]!, sorted[sorted.length - 1]!);
          if (navList.length > 0) await preloadNavListToCache(code, navList);
        } catch (error) {
          navCoverageFailedFunds.add(code);
          logger.warn(`[nav-coverage] 回源净值失败 ${code} ${sorted[0]}~${sorted[sorted.length - 1]}: ${error instanceof Error ? error.message : String(error)}`, "auto-execute");
        }
      }
    }

    // 各基金已公布到的最新净值日：区分「净值还没公布」与「该日确实没有净值」（见 isConfirmedNavGap）
    const latestNavDateRows = await prisma.fundNavCache.groupBy({
      by: ["fundCode"],
      where: { fundCode: { in: [...fundCodeSet] } },
      _max: { navDate: true },
    });
    const latestNavDateByFund = buildLatestNavDateMap(latestNavDateRows);

    // 费率按每一期的确认日取，不能用「今天」覆盖补录的历史执行；按
    // account:fund:confirmDate 去重，避免历史多期重复查库。
    const feeRateKey = (e: (typeof execs)[number]) => `${e.plan.accountId}:${e.plan.fundCode}:${e.confirmDateStr}`;
    const feeRateKeys = [...new Set(execs.map(feeRateKey))];
    const feeRateMap = new Map<string, number>();
    for (const key of feeRateKeys) {
      const [acctId, code, confirmDateStr] = key.split(":");
      const confirmDate = new Date(`${confirmDateStr}T00:00:00.000Z`);
      let rate = await getFundFeeRateByDate(acctId, code, confirmDate, "buy");
      if (rate === 0) {
        rate = await getFundFeeRate(acctId, code, "buy");
      }
      feeRateMap.set(key, rate);
    }
    for (const e of execs) {
      const ratePercent = feeRateMap.get(feeRateKey(e)) ?? 0;
      e.feeRate = fundFeeRateFraction(ratePercent);
      e.feeAmount = fundFeeFromRatePercent(e.amountNum, ratePercent);
    }

    // ONE transaction: create all records + update all plans
    const generatedRecords: Array<{ id: string; fundCode: string; confirmDate: string; grossAmount: number; feeAmount: number; fundUnitsDecimals: number }> = [];
    const affectedFunds = new Set<string>();
    let skippedDuplicate = 0;
    /** Records this round managed to stamp with a real NAV (Phase 4). */
    let navFilled = 0;

    await prisma.$transaction(async (tx) => {
      const lockedPlanIds = [...new Set(execs.map((e) => e.plan.id))].sort();
      for (const planId of lockedPlanIds) {
        await acquireScheduledTaskPlanLock(tx, planId);
      }
      const existingAtCommit = await tx.fundTransaction.findMany({
        where: {
          householdId,
          regularInvestPlanId: { in: lockedPlanIds },
          source: "regular_invest",
          deletedAt: null,
          applyDate: { in: execs.map((e) => e.runDate) },
        },
        select: { regularInvestPlanId: true, applyDate: true },
      });
      const existingRunKeys = new Set(existingAtCommit.map((record) => `${record.regularInvestPlanId}|${formatDateUtc(record.applyDate)}`));
      // Batch all sgzt & nav checks
      const navChecks = await Promise.all(execs.map(e =>
        tx.fundNavCache.findUnique({ where: { fundCode_navDate: { fundCode: e.plan.fundCode, navDate: e.confirmDate } }, select: { sgzt: true, purchaseLimit: true, nav: true } })
      ));

      // Batch all txRecord creates
      for (let i = 0; i < execs.length; i++) {
        const e = execs[i];
        const runKey = `${e.plan.id}|${formatDateUtc(e.runDate)}`;
        if (existingRunKeys.has(runKey)) {
          skippedDuplicate++;
          skipped.push(e.plan.id);
          details.push({ planId: e.plan.id, fundCode: e.plan.fundCode, action: "skipped", reason: "该日期已执行" });
          continue;
        }
        const navCheck = navChecks[i];
        const sgzt = navCheck?.sgzt ?? "";
        const feeAmount = e.feeAmount > 0 ? e.feeAmount : null;

        // Skip purchase-suspended funds and NAV gaps
        if (e.plan.skipPendingPreceding !== false) {
          if (sgzt === "暂停申购") {
            skippedPaused++;
            skipped.push(e.plan.id);
            details.push({ planId: e.plan.id, fundCode: e.plan.fundCode, action: "skipped", reason: "暂停申购" });
            await tx.regularInvestPlan.update({ where: { id: e.plan.id }, data: { nextRunDate: skipWeekend(e.nextRun) } });
            continue;
          }
          // Confirm date has no NAV and it is not a purchase suspension:
          // - Only skip when the NAV coverage was verified (missing confirm dates were re-fetched
          //   from the API above) AND the fund's published NAV series already moved past this date
          //   → that day truly has no NAV (market holiday etc.), skip and advance the cursor.
          // - Otherwise (today/future, or NAV just not published yet — US-market QDII discloses
          //   one trading day later) → NAV-not-yet-published is normal, keep so the record is
          //   created and NAV/units get backfilled by /api/v1/fund/refresh-pending.
          const noNav = !navCheck || ((navCheck.nav == null || Number(navCheck.nav) <= 0) && sgzt !== "暂停申购");
          if (noNav && e.confirmDateStr < todayStr && !navCoverageFailedFunds.has(e.plan.fundCode) && isConfirmedNavGap({
            confirmDateStr: e.confirmDateStr,
            latestNavDateStr: latestNavDateByFund.get(e.plan.fundCode) ?? null,
          })) {
            skippedGap++;
            skipped.push(e.plan.id);
            details.push({ planId: e.plan.id, fundCode: e.plan.fundCode, action: "skipped", reason: "无净值数据（确认日已过）" });
            await tx.regularInvestPlan.update({ where: { id: e.plan.id }, data: { nextRunDate: skipWeekend(e.nextRun) } });
            continue;
          }
        }

        if (sgzt === "暂停申购") {
          // Legacy behavior for skipPendingPreceding=false: create two cash offset records and write the fund business into FundTransaction.
          await createFundTransactionWithCashFlows(tx, {
            householdId,
            fundAccountId: e.fundAcc.id,
            cashAccountId: e.cashAcc?.id ?? null,
            fundCode: e.plan.fundCode,
            fundName: fundDisplayNameForPlan(e.plan),
            fundProductType: e.plan.fundProductType || e.fundAcc.investProductType,
            fundSubtype: FundSubtype.buy_failed,
            source: "regular_invest",
            entryOrigin: ENTRY_ORIGIN_SCHEDULED_TASK,
            applyDate: e.runDate,
            confirmDate: e.confirmDate,
            arrivalDate: e.arrivalDate,
            grossAmount: e.amountNum,
            refundAmount: e.amountNum,
            fee: null,
            nav: null,
            units: null,
            regularInvestPlanId: e.plan.id,
            note: regularInvestFailureNote(e.plan.fundCode, fundDisplayNameForPlan(e.plan), e.runDate),
            cashFlows: e.cashAcc ? [
              {
                kind: FundCashFlowKind.buy_out,
                date: e.runDate,
                accountId: e.cashAcc.id,
                accountName: e.cashAcc.name,
                amount: -e.amountNum,
                currency: e.cashAcc.currency ?? e.fundAcc.currency ?? "CNY",
                source: "regular_invest",
                regularInvestPlanId: e.plan.id,
                note: regularInvestFailureNote(e.plan.fundCode, fundDisplayNameForPlan(e.plan), e.runDate),
              },
              {
                kind: FundCashFlowKind.refund_in,
                date: e.arrivalDate,
                accountId: e.cashAcc.id,
                accountName: e.cashAcc.name,
                amount: e.amountNum,
                currency: e.cashAcc.currency ?? e.fundAcc.currency ?? "CNY",
                source: "regular_invest_refund",
                regularInvestPlanId: e.plan.id,
                note: regularInvestRefundNote(
                  e.plan.fundCode,
                  fundDisplayNameForPlan(e.plan),
                  e.amountNum,
                  e.runDate,
                  e.cashAcc.currency ?? e.fundAcc.currency ?? "CNY",
                ),
              },
            ] : [],
          });
        } else {
          const fundName = fundDisplayNameForPlan(e.plan);
          const category = await resolveCategorySnapshot(tx, householdId, {
            categoryName: REGULAR_INVEST_CATEGORY_NAME,
            type: "investment",
          });
          const created = await createFundTransactionWithCashFlows(tx, {
            householdId,
            fundAccountId: e.fundAcc.id,
            cashAccountId: e.cashAcc?.id ?? null,
            fundCode: e.plan.fundCode,
            fundName,
            fundProductType: e.plan.fundProductType || e.fundAcc.investProductType,
            fundSubtype: FundSubtype.buy,
            source: "regular_invest",
            entryOrigin: ENTRY_ORIGIN_SCHEDULED_TASK,
            applyDate: e.runDate,
            confirmDate: e.confirmDate,
            arrivalDate: e.arrivalDate,
            grossAmount: e.amountNum,
            fee: feeAmount,
            nav: null,
            units: null,
            regularInvestPlanId: e.plan.id,
            note: regularInvestBuyNote(e.plan.fundCode, fundName),
            cashFlows: e.cashAcc ? [{
              kind: FundCashFlowKind.buy_out,
              date: e.runDate,
              accountId: e.cashAcc.id,
              accountName: e.cashAcc.name,
              amount: -e.amountNum,
              currency: e.cashAcc.currency ?? e.fundAcc.currency ?? "CNY",
              source: "regular_invest",
              categoryId: category?.id ?? null,
              categoryName: category?.name ?? REGULAR_INVEST_CATEGORY_NAME,
              regularInvestPlanId: e.plan.id,
              note: regularInvestBuyNote(e.plan.fundCode, fundName),
            }] : [],
          });
          generatedRecords.push({
            id: created.fundTransaction.id,
            fundCode: e.plan.fundCode,
            confirmDate: e.confirmDateStr,
            grossAmount: e.amountNum,
            feeAmount: e.feeAmount,
            fundUnitsDecimals: normalizeFundUnitsDecimals(e.fundAcc.fundUnitsDecimals),
          });
        }

        await tx.regularInvestPlan.update({ where: { id: e.plan.id }, data: { lastRunDate: e.runDate, nextRunDate: skipWeekend(e.nextRun), executedRuns: e.newExecutedRuns, status: e.willComplete ? RegularInvestStatus.completed : RegularInvestStatus.active } });

        affectedFunds.add(`${e.fundAcc.id}|${e.plan.fundCode}`);
        if (e.willComplete) {
          details.push({ planId: e.plan.id, fundCode: e.plan.fundCode, action: "completed", reason: "达到结束条件" });
        } else {
          executed.push(e.plan.id);
          details.push({ planId: e.plan.id, fundCode: e.plan.fundCode, action: "executed" });
        }
      }
    }, AUTO_EXECUTE_TRANSACTION_OPTIONS);
    logger.info("Phase2 生成记录完成: " + generatedRecords.length + " 条 buy+" + (execs.length - generatedRecords.length) + " 条 buy_failed, 跳过重复 " + skippedDuplicate + " 条, 耗时 " + (Date.now() - genStart) + "ms", "auto-execute");

    // ── Phase 3: Check cache first, only fetch NAV from API for missing dates ──
    if (generatedRecords.length > 0) {
      const navStart = Date.now();

      // Collect unique (fundCode, confirmDate) pairs needed
      const neededPairs = new Map<string, Set<string>>(); // fundCode → Set of confirmDate strings
      for (const r of generatedRecords) {
        if (!neededPairs.has(r.fundCode)) neededPairs.set(r.fundCode, new Set());
        neededPairs.get(r.fundCode)!.add(r.confirmDate);
      }

      // Batch query cache: find ALL existing entries for ALL needed fundCodes within the date range
      const allFundCodes = [...neededPairs.keys()];
      const minDate = [...neededPairs.values()].flatMap(s => [...s]).sort()[0] || "2020-01-01";
      const existingCache = await prisma.fundNavCache.findMany({
        where: {
          fundCode: { in: allFundCodes },
          navDate: { gte: new Date(minDate + "T00:00:00Z") },
        },
        select: { fundCode: true, navDate: true, nav: true },
      });

      // Build set of (fundCode, date) already cached
      const cachedSet = new Set(existingCache.map(c => `${c.fundCode}|${c.navDate.toISOString().slice(0, 10)}`));

      // Find which fundCodes have at least one missing date
      const missingFunds = new Set<string>();
      for (const r of generatedRecords) {
        if (!cachedSet.has(`${r.fundCode}|${r.confirmDate}`)) {
          missingFunds.add(r.fundCode);
        }
      }

      // Only fetch from API for funds with missing cache entries
      if (missingFunds.size > 0) {
        const fetchPromises = [...missingFunds].map(async (code) => {
          // Use the latest needed confirm date as the query target
          const dates = [...neededPairs.get(code)!.values()].sort();
          const latestDate = dates[dates.length - 1];
          const navList = await fetchHistoricalNavList(code, dates[0]!, latestDate);
          if (navList.length > 0) {
            await preloadNavListToCache(code, navList);
          }
        });
        await Promise.all(fetchPromises);
        logger.info("Phase3 NAV API: " + missingFunds.size + "/" + allFundCodes.length + " 只基金需调API, 耗时 " + (Date.now() - navStart) + "ms", "auto-execute");
      } else {
        logger.info("Phase3 NAV API: 缓存全部命中, 无需调API, 耗时 " + (Date.now() - navStart) + "ms", "auto-execute");
      }

      // ── Phase 4: Batch update records with nav/units from cache (parallel) ──
      const updateStart = Date.now();
      // Batch read all needed cache entries
      const cacheQueries = generatedRecords.map(r =>
        prisma.fundNavCache.findUnique({
          where: { fundCode_navDate: { fundCode: r.fundCode, navDate: new Date(r.confirmDate + "T00:00:00Z") } },
          select: { nav: true },
        })
      );
      const cacheResults = await Promise.all(cacheQueries);

      // Batch update all records in parallel
      const updates = generatedRecords.map(async (r, i) => {
        const n = cacheResults[i];
        if (n && Number(n.nav) > 0) {
          const nav = Number(n.nav);
          const units = calculateConfirmedBuyUnits({
            grossAmount: r.grossAmount,
            refundAmount: 0,
            fee: r.feeAmount,
            nav,
            roundUnits: (value) => roundFundUnits(value, r.fundUnitsDecimals),
          });
          // 名字只从 FundProfile 读（净值缓存不再持有基金名）。
          const displayName = fundNameByCode.get(r.fundCode) ?? r.fundCode;
          await prisma.fundTransaction.update({
            where: { id: r.id },
            data: {
              nav,
              units,
              ...(displayName ? { fundName: displayName } : {}),
            },
          });
          return true;
        }
        return false;
      });
      const updateResults = await Promise.all(updates);
      const updatedCount = updateResults.filter(Boolean).length;
      navFilled = updatedCount;
      logger.info("Phase4 净值回填完成: " + updatedCount + "/" + generatedRecords.length + " 条, 耗时 " + (Date.now() - updateStart) + "ms", "auto-execute");
    }

    // ── Phase 5: Batch recalc positions ──
    const recalcStart = Date.now();
    const accountsToRecalc = new Map<string, string[]>();
    for (const aff of affectedFunds) {
      const [acctId, code] = aff.split("|");
      if (!accountsToRecalc.has(acctId)) accountsToRecalc.set(acctId, []);
      accountsToRecalc.get(acctId)!.push(code);
    }
    for (const [acctId, codes] of accountsToRecalc) {
      await recalcFundPositions(acctId, codes).catch(logger.catchLog("recalc", "auto-execute"));
      await recalcAndSaveAccountBalance(acctId).catch(logger.catchLog("balance", "auto-execute"));
    }
    for (const plan of plansToRun) {
      if (plan.cashAccountId) await recalcAndSaveAccountBalance(plan.cashAccountId).catch(logger.catchLog("balance", "auto-execute"));
    }
    logger.info(`Phase5 重算持仓完成: 耗时 ${Date.now() - recalcStart}ms`, "auto-execute");
    if (executed.length > 0 || generatedRecords.length > 0) revalidateAfterInvestChange();
    else if (generalExecuted.length > 0) revalidateAfterTxChange();

    // Client-side handles page refresh
    return {
      ok: true,
      executedCount: generalGeneratedCount + executed.length,
      skippedCount: generalSkipped.length + skipped.length,
      completedCount: completed.length,
      skippedPaused,
      skippedGap,
      navFilled,
      details: [...generalDetails, ...details],
      hasMoreDue: await hasMoreDuePlans(householdId, now),
      blockedPlanIds,
    };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "执行失败", executedCount: 0, skippedCount: 0, completedCount: 0, skippedPaused: 0, skippedGap: 0, navFilled: 0, details: [], hasMoreDue: false, blockedPlanIds: [] };
  }
}

/**
 * POST /api/v1/regular-invest/auto-execute
 *
 * Runs due scheduled tasks. Executes in ROUNDS: after each round advances the
 * affected plans' nextRunDate, remaining due plans (e.g. several missed
 * periods after a long absence) are executed in further rounds until nothing
 * is due anymore (or MMH_AUTO_EXECUTE_MAX_ROUNDS is reached). This guarantees
 * catch-up completeness for user-level plans and system-level obligations
 * (loan repayments, installments) when the app is opened.
 */
export async function POST() {
  try {
    const { householdId } = await getHouseholdScope();
    const now = new Date();
    const maxRounds = Math.max(1, Number(process.env.MMH_AUTO_EXECUTE_MAX_ROUNDS ?? 12) || 12);

    // 同一账簿同时只跑一轮：开机自检在多标签页/多设备上会并发进来，每个请求都完整
    // 跑一遍执行与 Phase5 重算持仓，几条 50–60s 的事务同时占着连接池，别的接口就
    // 只能排队到超时。后到的请求直接返回 busy（ok:true、计数全 0），客户端当成功处理。
    return await runExclusive<NextResponse>(
      `regular-invest-auto-execute:${householdId}`,
      () => executeAutoExecuteRequest({ householdId, now, maxRounds }),
      () => {
        logger.info("auto-execute 已有执行中的轮次，跳过本次请求", "auto-execute");
        return NextResponse.json({
          ok: true,
          busy: true,
          message: "定时任务正在执行，本次请求已跳过",
          executedCount: 0,
          skippedCount: 0,
          completedCount: 0,
          skippedPaused: 0,
          skippedGap: 0,
          navFilled: 0,
          blockedCount: 0,
          blockedPlanIds: [],
          rounds: 0,
          details: [],
        });
      },
    );
  } catch (e) {
    return NextResponse.json({ ok: false, code: "AUTO_EXECUTE_FAILED", error: e instanceof Error ? e.message : "执行失败" }, { status: 500 });
  }
}

async function executeAutoExecuteRequest(params: { householdId: string; now: Date; maxRounds: number }) {
  const { householdId, now, maxRounds } = params;

  // 存款计划任务不在自动执行入口自愈：用户手动删除的计划必须保持删除状态。
  // 只有新建/编辑存款交易、或续存生成新存单时，业务写入路径才会显式同步计划。

  // 债券计划行自愈：bond 债单的到期/付息提醒行随债单条款刷新（只补齐/刷新，不执行）。
  await ensureBondPlansForHousehold({ householdId }).catch(() => {});

  // 没有任何到期计划时整轮直接结束：下面的轮次虽然会在 Phase1 空跑返回，但
  // 每次调用仍要扫一遍计划表并读时区，开机自检高频触发时没必要付这份开销。
  if (!(await hasMoreDuePlans(householdId, now))) {
    return NextResponse.json({
      ok: true,
      busy: false,
      message: "没有到期的计划任务",
      executedCount: 0,
      skippedCount: 0,
      completedCount: 0,
      skippedPaused: 0,
      skippedGap: 0,
      navFilled: 0,
      blockedCount: 0,
      blockedPlanIds: [],
      rounds: 0,
      details: [],
    });
  }

  const aggregated = {
    executedCount: 0,
    skippedCount: 0,
    completedCount: 0,
    skippedPaused: 0,
    skippedGap: 0,
    navFilled: 0,
    details: [] as AutoExecuteRoundDetail[],
  };
  const blockedPlanIds = new Set<string>();

  let rounds = 0;
  let moreDue = true;
  while (rounds < maxRounds && moreDue) {
    rounds += 1;
    const result = await executeAutoExecuteRound(householdId, now);
    if (!result.ok) {
      return NextResponse.json({ ok: false, code: "AUTO_EXECUTE_FAILED", error: result.error ?? "执行失败" }, { status: 500 });
    }
    aggregated.executedCount += result.executedCount;
    aggregated.skippedCount += result.skippedCount;
    aggregated.completedCount += result.completedCount;
    aggregated.skippedPaused += result.skippedPaused;
    aggregated.skippedGap += result.skippedGap;
    aggregated.navFilled += result.navFilled;
    aggregated.details.push(...result.details);
    for (const planId of result.blockedPlanIds) blockedPlanIds.add(planId);
    // `hasMoreDue` 只说明「还有到期的计划行」，并不代表再跑一轮会有进展。余额不足、
    // 净值当日未公布这类原因在同一个请求里不会自行恢复，接下来几轮只会把净值接口
    // （约 10s）和重算持仓（约 50s）再走一遍。一轮下来没有落账、没有完成、也没补到
    // 净值，就停下；下一次自动执行再把它们捡起来。
    moreDue = result.hasMoreDue && (result.executedCount > 0 || result.completedCount > 0 || result.navFilled > 0);
  }

  const gapText = aggregated.skippedGap > 0
    ? `${aggregated.skippedPaused > 0 ? "，" : "（无净值 "}${aggregated.skippedGap}`
    : "";
  const pauseText = aggregated.skippedPaused > 0 ? `（暂停申购 ${aggregated.skippedPaused}` : "";
  const closeParen = aggregated.skippedPaused + aggregated.skippedGap > 0 ? "）" : "";

  // The blocked count is reported as data only: the human-readable "N tasks failed on
  // an insufficient balance" line is rendered by the clients from `blockedCount` through
  // their own i18n copy (this response must not add new user-facing Chinese text).
  return NextResponse.json({
    ok: true,
    message: `执行完成：共 ${rounds} 轮，生成 ${aggregated.executedCount} 条记录，${aggregated.skippedCount} 条计划已跳过${pauseText}${gapText}${closeParen}，${aggregated.completedCount} 条已完成`,
    executedCount: aggregated.executedCount,
    skippedCount: aggregated.skippedCount,
    completedCount: aggregated.completedCount,
    skippedPaused: aggregated.skippedPaused,
    skippedGap: aggregated.skippedGap,
    navFilled: aggregated.navFilled,
    blockedCount: blockedPlanIds.size,
    blockedPlanIds: [...blockedPlanIds],
    rounds,
    details: aggregated.details,
  });
}
