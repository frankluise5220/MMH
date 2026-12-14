import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getHouseholdTimeZone } from "@/lib/server/household-preferences";
import { FundCashFlowKind, FundSubtype, IntervalUnit, RegularInvestStatus } from "@prisma/client";
import { recalcFundPositions } from "@/lib/fund/recalcPosition";
import { fundArrivalDate, fundConfirmDate, getFundDateContext } from "@/lib/fund/confirmDays";
import { getFundFeeRate, getFundFeeRateByDate } from "@/lib/fund/feeRate";
import { fundFeeFromRatePercent } from "@/lib/fund/fee-calculation";
import { normalizeFundDisplayName, resolveFundName } from "@/lib/fund/fundProfile";
import { createFundTransactionWithCashFlows } from "@/lib/fund/transactions";
import { getFundNavFromCacheOnly, fetchHistoricalNavList, preloadNavListToCache } from "@/lib/fund/navCache";
import { recalcAndSaveAccountBalance } from "@/lib/server/account-balance";
import { normalizeFundUnitsDecimals, roundFundUnits } from "@/lib/fund/unit-precision";
import { calculateConfirmedBuyUnits } from "@/lib/fund/refund-link";
import {
  REGULAR_INVEST_CATEGORY_NAME,
  regularInvestBuyNote,
  regularInvestFailureNote,
  regularInvestRefundNote,
} from "@/lib/fund/regular-invest-display";
import { formatDateUtc, todayDateBusinessYmd } from "@/lib/date-utils";
import { logger } from "@/lib/logger";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { decodeScheduledTaskMemo } from "@/lib/scheduled-task";
import { calcNextScheduledRunDate, skipWeekend } from "@/lib/scheduled-task-date";
import { executeNonFundScheduledTaskPlan, isNonFundScheduledTask } from "@/lib/server/scheduled-task-executor";
import { isConfirmedNavGap, resolveFundBatchExecuteCursor } from "@/lib/server/regular-invest-plan";
import { executeDepositPlan, isDepositPlanTask } from "@/lib/server/deposit-plan-tasks";
import { resolveCategorySnapshot } from "@/lib/default-categories";
import { ENTRY_ORIGIN_SCHEDULED_TASK } from "@/lib/transaction-semantics";
import { acquireScheduledTaskPlanLock } from "@/lib/server/scheduled-task-lock";
import { createPhaseTimer } from "@/lib/server/phase-timer";

function utcDate(dateStr: string): Date {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function calcNextRunDate(
  fromDate: Date,
  intervalUnit: string,
  intervalValue: number,
  executionDay?: number | null,
  secondaryExecutionDay?: number | null,
): Date {
  return calcNextScheduledRunDate(
    fromDate,
    intervalUnit as IntervalUnit,
    intervalValue,
    executionDay,
    true,
    secondaryExecutionDay,
  );
}

const BATCH_EXECUTE_TRANSACTION_OPTIONS = {
  maxWait: 10_000,
  timeout: 60_000,
};

/**
 * Batch-executes a regular investment plan: generates all due transaction
 * records from the plan cursor (`nextRunDate`) up to now.
 * POST /api/v1/regular-invest/batch-execute
 * Body: { planId: string }
 *
 * Duplicate-prevention:
 * 1. Query all TxRecords already generated for this plan (by regularInvestPlanId)
 * 2. Collect their application dates
 * 3. Build the set of existing dates
 * 4. Generate only the missing records
 */
export async function POST(req: NextRequest) {
  // 阶段耗时：这个接口串行做完「查计划 → 逐日探净值 → 回源翻页 → 写期次 → 重算持仓 → 重算余额」，
  // 前端在响应回来前只显示 0/1，日志是唯一能看出卡在哪一步的依据。
  const timer = createPhaseTimer();
  try {
    const { householdId } = await getHouseholdScope();

    const body = await req.json();
    const { planId } = body;

    if (!planId) {
      return NextResponse.json({ ok: false, code: "MISSING_PLAN_ID", error: "缺少 planId" }, { status: 400 });
    }

    const plan = await prisma.regularInvestPlan.findUnique({
      where: { id: planId },
    });

    if (!plan) {
      return NextResponse.json({ ok: false, code: "PLAN_NOT_FOUND", error: "计划不存在" }, { status: 404 });
    }

    if (plan.householdId && plan.householdId !== householdId) {
      return NextResponse.json({ ok: false, code: "PLAN_NOT_IN_HOUSEHOLD", error: "计划不属于当前账簿" }, { status: 403 });
    }

    if (plan.status !== RegularInvestStatus.active) {
      // Allow a completed-but-never-executed plan to backfill records
      if (plan.status === RegularInvestStatus.completed && plan.executedRuns === 0) {
        // Temporarily restore to active so records can be generated
        await prisma.regularInvestPlan.update({
          where: { id: planId },
          data: { status: RegularInvestStatus.active },
        });
      } else {
        return NextResponse.json({
          ok: false,
          code: "PLAN_NOT_ACTIVE",
          error: `计划状态为 ${plan.status}，只有 active 状态才能执行`,
        }, { status: 400 });
      }
    }

    const now = new Date();
    // Even when endDate has passed, allow generating historical records
    // (startDate → endDate), marking the plan completed afterwards.
    // Do not reject early, avoiding "completed but no records" cases.

    if (plan.totalRuns && plan.executedRuns >= plan.totalRuns) {
      await prisma.regularInvestPlan.update({
        where: { id: planId },
        data: { status: RegularInvestStatus.completed },
      });
      return NextResponse.json({ ok: false, code: "PLAN_RUN_LIMIT_REACHED", error: "计划已达到执行次数，自动标记为已完成" }, { status: 400 });
    }

    const scheduledTask = decodeScheduledTaskMemo(plan.memo);
    logger.info(`[batch-execute] start plan=${planId} fund=${plan.fundCode} task=${scheduledTask.type ?? "fund"}`, "batch-execute");
    if (isDepositPlanTask(scheduledTask.type)) {
      const result = await executeDepositPlan({ householdId, plan, task: scheduledTask, now });
      timer.mark("deposit");
      logger.info(`[batch-execute] done 存款计划 生成 ${result.pairs} 条 | ${timer.summary()}`, "batch-execute");
      return NextResponse.json({
        ok: true,
        message: result.message,
        executedCount: result.pairs,
        completed: false,
      });
    }
    if (isNonFundScheduledTask(scheduledTask.type)) {
      const result = await executeNonFundScheduledTaskPlan({
        householdId,
        plan,
        task: scheduledTask,
        now,
      });
      timer.mark("nonFund");
      logger.info(`[batch-execute] done 非基金计划 生成 ${result.generatedCount} 条 | ${timer.summary()}`, "batch-execute");
      return NextResponse.json({
        ok: true,
        message: result.message,
        executedCount: result.generatedCount,
        completed: result.completed,
        stats: result.stats,
      });
    }

    const fundAcc = await prisma.account.findUnique({ where: { id: plan.accountId } });
    if (!fundAcc) {
      return NextResponse.json({ ok: false, code: "FUND_ACCOUNT_NOT_FOUND", error: "基金账户不存在" }, { status: 400 });
    }
    const fundUnitsDecimals = normalizeFundUnitsDecimals(fundAcc.fundUnitsDecimals);

    const cashAcc = plan.cashAccountId
      ? await prisma.account.findUnique({ where: { id: plan.cashAccountId }, select: { id: true, name: true, currency: true } })
      : null;
    timer.mark("setup");

    const amountNum = parseFloat(String(plan.amount));
    if (!Number.isFinite(amountNum) || amountNum <= 0) {
      return NextResponse.json({ ok: false, code: "INVALID_AMOUNT", error: "金额不正确" }, { status: 400 });
    }

    // Duplicate-prevention: query all fund transactions generated for this plan, INCLUDING soft-deleted ones.
    // 被删除的期次是一块「墓碑」：用户在明细里删掉一期，就是在说这一期不该有，
    // 不能再被下一轮批量执行当成「还没执行」重新补出来（此前 deletedAt: null 会让起点回退、
    // 删除的期次几分钟后又以新 id 冒出来）。
    const existingFundTransactions = await prisma.fundTransaction.findMany({
      where: {
        regularInvestPlanId: planId,
        source: "regular_invest",
      },
      select: {
        id: true,
        applyDate: true,
        deletedAt: true,
      },
    });

    // Build the set of existing transaction dates (all = 含墓碑, live = 仅有效记录)
    const existingDates = new Set<string>();
    const liveDates = new Set<string>();
    for (const tx of existingFundTransactions) {
      if (tx.applyDate) {
        const dateStr = formatDateUtc(tx.applyDate);
        existingDates.add(dateStr);
        if (!tx.deletedAt) liveDates.add(dateStr);
      }
    }

    // 起点与去重口径见 resolveFundBatchExecuteCursor：起点由「下个执行日」决定
    // （用户把游标拨到过去某天，就是要求从那天开始补记），逐日去重仍挡已生成的期次。
    const latestRecordDate = existingFundTransactions.length > 0
      ? existingFundTransactions.reduce((max, r) => (r.applyDate > max ? r.applyDate : max), new Date(0))
      : null;
    const { startDate: currentDateStart, isBlocked } = resolveFundBatchExecuteCursor({
      nextRunDate: plan.nextRunDate,
      lastRunDate: plan.lastRunDate,
      latestRecordDate,
      startDate: new Date(plan.startDate),
      intervalUnit: plan.intervalUnit,
      intervalValue: plan.intervalValue,
      executionDay: plan.executionDay,
      secondaryExecutionDay: plan.secondaryExecutionDay,
      existingDates,
      liveDates,
    });
    let currentDate: Date = currentDateStart;

    // Upper bound of the generation range: endDate (if already passed) or now, whichever is earlier
    const effectiveEndDate = plan.endDate && plan.endDate < now ? plan.endDate : now;

    // Collect all dates that should have run but have not yet
    const datesToExecute: Date[] = [];
    // 区间内「已经有记录、只是这轮不再生成」的最晚日期。补记时最后一期往往已经存在，
    // 若游标只看本轮新建的期次，它就会停在那个已存在的日期上（比如 11-25），
    // 下一轮自动执行又会把同一期当成到期去跑。游标必须越过它。
    let lastSettledDuplicateDate: Date | null = null;
    while (currentDate <= effectiveEndDate) {
      const dateStr = formatDateUtc(currentDate);
      if (!isBlocked(dateStr, currentDate)) {
        datesToExecute.push(new Date(currentDate));
      } else if (!lastSettledDuplicateDate || currentDate > lastSettledDuplicateDate) {
        lastSettledDuplicateDate = new Date(currentDate);
      }
      currentDate = calcNextRunDate(
        currentDate,
        plan.intervalUnit,
        plan.intervalValue,
        plan.executionDay,
        plan.secondaryExecutionDay,
      );
    }

    if (datesToExecute.length === 0) {
      timer.mark("dates");
      logger.info(`[batch-execute] done 无到期期次 | ${timer.summary()}`, "batch-execute");
      return NextResponse.json({
        ok: true,
        message: "所有到期的交易明细已存在，无需重复生成",
        executedCount: 0,
      });
    }
    timer.mark("dates");

    // Cap the number of records generated this run (do not exceed the total run limit).
    // 起点改由「下个执行日」决定后，用户把游标拨到很久以前时到期期次可能上千条，
    // 单次执行要逐日查净值，会撑爆事务超时 —— 一次最多补 MAX_RUNS_PER_EXECUTE 期，
    // 余下的留到下一次执行（游标会停在已生成的最末期次之后）。
    const MAX_RUNS_PER_EXECUTE = 400;
    let maxToExecute = Math.min(datesToExecute.length, MAX_RUNS_PER_EXECUTE);
    if (plan.totalRuns) maxToExecute = Math.min(maxToExecute, plan.totalRuns - plan.executedRuns);
    let datesToProcess = datesToExecute.slice(0, maxToExecute);
    const remainingDueCount = Math.max(0, datesToExecute.length - datesToProcess.length);
    let skippedCount = 0;

    // ── Pre-compute NAV: filter out paused purchases and no-NAV gaps ──
    const fundDateContext = await getFundDateContext(plan.accountId, plan.fundCode);
    const todayStr = todayDateBusinessYmd(await getHouseholdTimeZone(householdId));
    const confirmDateStrFor = (runDateStr: string) => {
      const confirmDateStr = fundConfirmDate(runDateStr, fundDateContext.days, fundDateContext.tradingCalendar);
      if (confirmDateStr < runDateStr) {
        logger.warn(`[pre-calc] confirmDate ${confirmDateStr} < runDate ${runDateStr}, confirmDays=${fundDateContext.days}`, "batch-execute");
        return runDateStr;
      }
      return confirmDateStr;
    };

    // 判定「确认日是否真的没有净值」之前，先把本地缓存里缺失的确认日**回源补齐**：
    // 「本地缓存没有」不等于「该日没有净值」（客户端的预加载范围可能没覆盖这些日期），
    // 否则正常交易日的定投会被当成无净值日永久漏掉。
    const unverifiedConfirmDates: string[] = [];
    for (const d of datesToProcess) {
      const confirmDateStr = confirmDateStrFor(formatDateUtc(d));
      if (confirmDateStr >= todayStr) continue;
      if (await getFundNavFromCacheOnly(plan.fundCode, utcDate(confirmDateStr))) continue;
      unverifiedConfirmDates.push(confirmDateStr);
    }
    timer.mark("navProbe");
    let navCoverageVerified = true;
    if (unverifiedConfirmDates.length > 0) {
      const from = unverifiedConfirmDates[0]!;
      const to = unverifiedConfirmDates[unverifiedConfirmDates.length - 1]!;
      const navStart = Date.now();
      try {
        const navList = await fetchHistoricalNavList(plan.fundCode, from, to);
        if (navList.length > 0) await preloadNavListToCache(plan.fundCode, navList);
        logger.info(`[nav-coverage] ${plan.fundCode} ${from}~${to} 缺 ${unverifiedConfirmDates.length} 个确认日, 回源 ${navList.length} 条, 耗时 ${Date.now() - navStart}ms`, "batch-execute");
      } catch (error) {
        // 回源失败 → 无法证明该日没有净值，保守保留（照常生成记录）
        navCoverageVerified = false;
        logger.warn(`[nav-coverage] 回源净值失败 ${plan.fundCode} ${from}~${to}: ${error instanceof Error ? error.message : String(error)}`, "batch-execute");
      }
    }
    timer.mark("navFetch");

    // 该基金已公布到的最新净值日：区分「净值还没公布」与「该日确实没有净值」（见 isConfirmedNavGap）
    const latestNavDateRow = await prisma.fundNavCache.findFirst({
      where: { fundCode: plan.fundCode },
      orderBy: { navDate: "desc" },
      select: { navDate: true },
    });
    const latestNavDateStr = latestNavDateRow ? formatDateUtc(latestNavDateRow.navDate) : null;
    const navResultMap = new Map<string, { hasNav: boolean; sgzt: string; confirmDateStr: string }>();
    for (const d of datesToProcess) {
      const ds = formatDateUtc(d);
      const confirmDateStr = confirmDateStrFor(ds);
      const foundNav = await getFundNavFromCacheOnly(plan.fundCode, utcDate(confirmDateStr));
      navResultMap.set(ds, {
        hasNav: foundNav != null && foundNav.nav != null && foundNav.nav > 0,
        sgzt: foundNav?.sgzt ?? "",
        confirmDateStr,
      });
    }
    timer.mark("navMap");
    const filtered: Date[] = [];
    const arr = datesToProcess;
    let skippedPaused = 0;
    let skippedGap = 0;
    for (let i = 0; i < arr.length; i++) {
      const ds = formatDateUtc(arr[i]!);
      const cur = navResultMap.get(ds);

      // skipPendingPreceding: skip paused purchases + historical no-NAV days (market holidays)
      if (plan.skipPendingPreceding !== false) {
        // Skip dates with suspended purchases (generate no records)
        if (cur && cur.sgzt === "暂停申购") {
          skippedPaused++;
          continue;
        }

        // No NAV on confirm date: only skip when the NAV coverage was verified (the missing
        // confirm dates were re-fetched from the API above) AND the fund's published NAV series
        // has already moved past that date (= that day truly has no NAV, e.g. market holiday).
        // If the series has not reached it yet the NAV simply is not published yet (US-market
        // QDII discloses one trading day later) → keep the date and create the record so the
        // NAV/units can be backfilled by /api/v1/fund/refresh-pending.
        const noNav = !cur || (!cur.hasNav && cur.sgzt !== "暂停申购");
        const confirmDateStr = cur?.confirmDateStr ?? fundConfirmDate(ds, fundDateContext.days, fundDateContext.tradingCalendar);
        if (noNav && confirmDateStr < todayStr && navCoverageVerified && isConfirmedNavGap({ confirmDateStr, latestNavDateStr })) {
          skippedGap++;
          continue;
        }
      }
      filtered.push(arr[i]!);
    }
    skippedCount = skippedPaused + skippedGap;
    datesToProcess = filtered;
    timer.mark("filter");

    const newRecordsCount = datesToProcess.length;

    if (newRecordsCount === 0) {
      logger.info(`[batch-execute] done ${plan.fundCode} 到期 ${datesToExecute.length} 期全部被跳过 | ${timer.summary()}`, "batch-execute");
      return NextResponse.json({
        ok: true,
        message: `所有到期的交易明细已处理${skippedCount > 0 ? `（跳过 ${skippedCount} 个无净值间隙日期）` : ""}`,
        executedCount: 0,
        skippedCount,
      });
    }

    // NAV data is read from the cache; the missing confirm dates were backfilled above
    // (nav-coverage), so the client no longer preloads the whole range beforehand.
    const category = await resolveCategorySnapshot(prisma, householdId, {
      categoryName: REGULAR_INVEST_CATEGORY_NAME,
      type: "investment",
    });
    const fundDisplayName = await resolveFundName(plan.fundCode, { householdId })
      ?? normalizeFundDisplayName(plan.fundCode, plan.fundName)
      ?? plan.fundCode;
    const runsToCreate: Array<{
      runDate: Date;
      confirmDate: Date;
      arrivalDate: Date;
      sgzt: string;
      feeAmount: number | null;
      fundNav: number | null;
      fundUnits: number | null;
      note: string;
    }> = [];
    for (const runDate of datesToProcess) {
      const runDateStr = formatDateUtc(runDate);
      let confirmDateStr = navResultMap.get(runDateStr)?.confirmDateStr ?? fundConfirmDate(runDateStr, fundDateContext.days, fundDateContext.tradingCalendar);
      if (confirmDateStr < runDateStr) {
        logger.warn(`[create] confirmDate ${confirmDateStr} < runDate ${runDateStr}, confirmDays=${fundDateContext.days}`, "batch-execute");
        confirmDateStr = runDateStr;
      }
      const confirmDate = utcDate(confirmDateStr);
      const arrivalDateStr = fundArrivalDate(confirmDateStr, fundDateContext.arrivalDays, fundDateContext.tradingCalendar);
      const arrivalDate = utcDate(arrivalDateStr);
      const foundNav = await getFundNavFromCacheOnly(plan.fundCode, confirmDate);
      const sgzt = foundNav?.sgzt ?? "";
      // 费率历史按确认日生效；runDate 只是扣款日。
      let feeRateRaw = await getFundFeeRateByDate(plan.accountId, plan.fundCode, confirmDate, "buy");
      if (feeRateRaw === 0) {
        feeRateRaw = await getFundFeeRate(plan.accountId, plan.fundCode, "buy");
      }
      const feeAmountNumber = fundFeeFromRatePercent(amountNum, feeRateRaw);
      const feeAmount = feeAmountNumber > 0 ? feeAmountNumber : null;
      let fundNav: number | null = null;
      let fundUnits: number | null = null;

      if (foundNav && foundNav.nav > 0) {
        fundNav = foundNav.nav;
        fundUnits = calculateConfirmedBuyUnits({
          grossAmount: amountNum,
          refundAmount: 0,
          fee: feeAmountNumber,
          nav: foundNav.nav,
          roundUnits: (value) => roundFundUnits(value, fundUnitsDecimals),
        });
      }

      let note = regularInvestBuyNote(plan.fundCode, fundDisplayName);
      if (sgzt && (sgzt.includes("限制") || sgzt.includes("限额"))) {
        note += `（${sgzt}，请确认定投金额是否超限）`;
      }

      runsToCreate.push({
        runDate,
        confirmDate,
        arrivalDate,
        sgzt,
        feeAmount,
        fundNav,
        fundUnits,
        note,
      });
    }
    timer.mark("prep");

    let actualCreatedCount = 0;
    let skippedDuplicateAtCommit = 0;

    await prisma.$transaction(async (tx) => {
      await acquireScheduledTaskPlanLock(tx, planId);

      // 同样把已删除的期次算进来：删除即「不该有」，并发补记也不能把它重新造出来。
      const existingAtCommit = await tx.fundTransaction.findMany({
        where: {
          regularInvestPlanId: planId,
          source: "regular_invest",
          applyDate: { in: runsToCreate.map((run) => run.runDate) },
        },
        select: { applyDate: true },
      });
      const existingDateSet = new Set(existingAtCommit.map((record) => formatDateUtc(record.applyDate)));
      const actualRunsToCreate = runsToCreate.filter((run) => !existingDateSet.has(formatDateUtc(run.runDate)));
      skippedDuplicateAtCommit = runsToCreate.length - actualRunsToCreate.length;
      if (actualRunsToCreate.length === 0) return;

      for (const run of actualRunsToCreate) {
        // Suspended purchase: create two records that net to 0
        // Record 1: regular invest (suspended) — cash account to fund account, amount -100
        // Record 2: regular invest (refund) — fund account to cash account, amount -100
        // Cash account view: record 1 is an outflow, record 2 is an inflow, netting to 0
        // Fund account view: both buy_failed records are skipped in position calculation and do not affect holdings
        if (run.sgzt === "暂停申购") {
          await createFundTransactionWithCashFlows(tx, {
            householdId,
            fundAccountId: fundAcc.id,
            cashAccountId: cashAcc?.id ?? null,
            fundCode: plan.fundCode,
            fundName: fundDisplayName,
            fundProductType: plan.fundProductType || fundAcc.investProductType,
            fundSubtype: FundSubtype.buy_failed,
            source: "regular_invest",
            entryOrigin: ENTRY_ORIGIN_SCHEDULED_TASK,
            applyDate: run.runDate,
            confirmDate: run.confirmDate,
            arrivalDate: run.arrivalDate,
            grossAmount: amountNum,
            refundAmount: amountNum,
            fee: null,
            nav: null,
            units: null,
            regularInvestPlanId: planId,
            note: regularInvestFailureNote(plan.fundCode, fundDisplayName, run.runDate),
            cashFlows: cashAcc ? [
              {
                kind: FundCashFlowKind.buy_out,
                date: run.runDate,
                accountId: cashAcc.id,
                accountName: cashAcc.name,
                amount: -amountNum,
                currency: cashAcc.currency ?? fundAcc.currency ?? "CNY",
                source: "regular_invest",
                regularInvestPlanId: planId,
                note: regularInvestFailureNote(plan.fundCode, fundDisplayName, run.runDate),
              },
              {
                kind: FundCashFlowKind.refund_in,
                date: run.arrivalDate,
                accountId: cashAcc.id,
                accountName: cashAcc.name,
                amount: amountNum,
                currency: cashAcc.currency ?? fundAcc.currency ?? "CNY",
                source: "regular_invest_refund",
                regularInvestPlanId: planId,
                note: regularInvestRefundNote(
                  plan.fundCode,
                  fundDisplayName,
                  amountNum,
                  run.runDate,
                  cashAcc.currency ?? fundAcc.currency ?? "CNY",
                ),
              },
            ] : [],
          });
          continue;
        }

        await createFundTransactionWithCashFlows(tx, {
          householdId,
          fundAccountId: fundAcc.id,
          cashAccountId: cashAcc?.id ?? null,
          fundCode: plan.fundCode,
          fundName: fundDisplayName,
          fundProductType: plan.fundProductType || fundAcc.investProductType,
          fundSubtype: FundSubtype.buy,
          source: "regular_invest",
          applyDate: run.runDate,
          confirmDate: run.confirmDate,
          arrivalDate: run.arrivalDate,
          grossAmount: amountNum,
          fee: run.feeAmount,
          nav: run.fundNav,
          units: run.fundUnits,
          regularInvestPlanId: planId,
          note: run.note,
          cashFlows: cashAcc ? [{
            kind: FundCashFlowKind.buy_out,
            date: run.runDate,
            accountId: cashAcc.id,
            accountName: cashAcc.name,
            amount: -amountNum,
            currency: cashAcc.currency ?? fundAcc.currency ?? "CNY",
            source: "regular_invest",
            categoryId: category?.id ?? null,
            categoryName: category?.name ?? REGULAR_INVEST_CATEGORY_NAME,
            regularInvestPlanId: planId,
            note: run.note,
          }] : [],
        });
      }

      // Update the regular investment plan status
      const finalExecutedRuns = plan.executedRuns + actualRunsToCreate.length;
      const lastCreatedRunDate = actualRunsToCreate[actualRunsToCreate.length - 1]!.runDate;
      // 游标 = 本轮覆盖到的最晚日期（新建的期次 或 区间内已存在的期次），见 lastSettledDuplicateDate 注释。
      // 本轮被 MAX_RUNS_PER_EXECUTE 截断时不越过已存在期次，否则剩下的期次会被永久跳过。
      const finalLastRunDate =
        remainingDueCount === 0 && lastSettledDuplicateDate && lastSettledDuplicateDate > lastCreatedRunDate
          ? lastSettledDuplicateDate
          : lastCreatedRunDate;
      const nextRunDate = calcNextRunDate(
        finalLastRunDate,
        plan.intervalUnit,
        plan.intervalValue,
        plan.executionDay,
        plan.secondaryExecutionDay,
      );

      const willComplete =
        (plan.totalRuns && finalExecutedRuns >= plan.totalRuns) ||
        (plan.endDate && plan.endDate < skipWeekend(nextRunDate));

      await tx.regularInvestPlan.update({
        where: { id: planId },
        data: {
          lastRunDate: finalLastRunDate,
          nextRunDate: skipWeekend(nextRunDate),
          executedRuns: finalExecutedRuns,
          status: willComplete ? RegularInvestStatus.completed : RegularInvestStatus.active,
        },
      });
      actualCreatedCount = actualRunsToCreate.length;
    }, BATCH_EXECUTE_TRANSACTION_OPTIONS);
    timer.mark("commit");

    if (actualCreatedCount === 0) {
      const updatedPlan = await prisma.regularInvestPlan.findUnique({
        where: { id: planId },
      });
      logger.info(`[batch-execute] done ${plan.fundCode} 0 条（并发去重 ${skippedDuplicateAtCommit}） | ${timer.summary()}`, "batch-execute");
      return NextResponse.json({
        ok: true,
        message: "所有到期的交易明细已存在，无需重复生成",
        executedCount: 0,
        skippedCount: skippedCount + skippedDuplicateAtCommit,
        completed: false,
        stats: {
          plan: updatedPlan ? {
            executedRuns: updatedPlan.executedRuns,
            lastRunDate: updatedPlan.lastRunDate?.toISOString() ?? null,
            nextRunDate: updatedPlan.nextRunDate?.toISOString() ?? null,
            status: updatedPlan.status,
          } : null,
        },
      });
    }

    await recalcFundPositions(fundAcc.id, [plan.fundCode]).catch(logger.catchLog("操作失败", "route.ts"));
    timer.mark("recalc");
    // 补记是一次性写入多期流水，必须同步刷新涉及账户的缓存余额：
    // 只重算持仓时 Account.balance 会停在补记前的值，侧边栏/页头余额与明细首行
    // 差出这几期的金额，只能等每日后台维护（每账户每天至多一次）慢慢追平。
    // 与 execute/route.ts（单期执行）、auto-execute/route.ts 保持同一处理。
    if (cashAcc?.id) await recalcAndSaveAccountBalance(cashAcc.id).catch(logger.catchLog("操作失败", "route.ts"));
    await recalcAndSaveAccountBalance(fundAcc.id).catch(logger.catchLog("操作失败", "route.ts"));
    timer.mark("balances");

    // Query the updated statistics after the run
    const updatedEntries = await prisma.fundTransaction.findMany({
      where: {
        regularInvestPlanId: planId,
        source: "regular_invest",
        deletedAt: null,
      },
      select: { grossAmount: true, refundAmount: true, units: true, fundSubtype: true },
    });

    const totalExecutedCount = updatedEntries.filter((e) => e.fundSubtype !== "buy_failed").length;
    const totalExecutedAmount = updatedEntries.filter((e) => e.fundSubtype !== "buy_failed").reduce((sum, e) => sum + Math.abs(Number(e.grossAmount)), 0);
    const confirmedEntries = updatedEntries.filter((e) => e.fundSubtype !== "buy_failed" && e.units != null && Number(e.units) > 0);
    const totalConfirmedCount = confirmedEntries.length;
    const totalConfirmedAmount = confirmedEntries.reduce((sum, e) => sum + Math.abs(Number(e.grossAmount)), 0);
    const failedEntries = updatedEntries.filter((e) => e.fundSubtype === "buy_failed");
    const totalFailedCount = failedEntries.filter((e) => Number(e.refundAmount) > 0).length;
    const totalFailedAmount = failedEntries.reduce((sum, e) => sum + Math.abs(Number(e.refundAmount)), 0);

    const updatedPlan = await prisma.regularInvestPlan.findUnique({
      where: { id: planId },
    });
    timer.mark("stats");
    logger.info(`[batch-execute] done ${plan.fundCode} 到期 ${datesToExecute.length} 期 生成 ${actualCreatedCount} 条 跳过 ${skippedCount + skippedDuplicateAtCommit} | ${timer.summary()}`, "batch-execute");

    return NextResponse.json({
      ok: true,
      message: `已执行基金定投 ${plan.fundCode}，生成 ${actualCreatedCount} 条交易明细${totalFailedCount > 0 ? `（暂停申购退回 ${totalFailedCount} 笔）` : ""}${skippedCount + skippedDuplicateAtCommit > 0 ? `（跳过 ${skippedCount + skippedDuplicateAtCommit} 个已处理或无净值日期）` : ""}${remainingDueCount > 0 ? `（还有 ${remainingDueCount} 个到期期次未生成，请再次执行）` : ""}`,
      executedCount: actualCreatedCount,
      skippedCount: skippedCount + skippedDuplicateAtCommit,
      completed: plan.totalRuns && plan.executedRuns + actualCreatedCount >= plan.totalRuns,
      stats: {
        executedCount: totalExecutedCount,
        executedAmount: totalExecutedAmount,
        confirmedCount: totalConfirmedCount,
        confirmedAmount: totalConfirmedAmount,
        failedCount: totalFailedCount,
        failedRefundAmount: totalFailedAmount,
        plan: updatedPlan ? {
          executedRuns: updatedPlan.executedRuns,
          lastRunDate: updatedPlan.lastRunDate?.toISOString() ?? null,
          nextRunDate: updatedPlan.nextRunDate?.toISOString() ?? null,
          status: updatedPlan.status,
        } : null,
      },
    });
  } catch (e) {
    logger.error(`[batch-execute] 失败，已跑到 ${timer.detail() || "无阶段"} | ${timer.summary()}`, "batch-execute", e);
    return NextResponse.json({ ok: false, code: "EXECUTE_FAILED", error: e instanceof Error ? e.message : "执行失败" }, { status: 500 });
  }
}
