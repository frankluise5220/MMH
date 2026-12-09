import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { IntervalUnit, RegularInvestStatus } from "@prisma/client";
import { recalcFundPositions } from "@/lib/fund/recalcPosition";
import { recalcAndSaveAccountBalance } from "@/lib/server/account-balance";
import { getFundDateContext, normalizeNonNegativeDays, setFundDateRuleAuto, setFundDateRuleAutoInTx, withFundDateRules } from "@/lib/fund/confirmDays";
import { getFundFeeRate, setFundFeeRate, setFundFeeRateInTx } from "@/lib/fund/feeRate";
import { getFundProfileNameMap, normalizeFundDisplayName, resolveFundName } from "@/lib/fund/fundProfile";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { decodeScheduledTaskMemo, encodeScheduledTaskMemo, getLoanScheduledPlanRole, isSystemManagedScheduledTask, normalizeScheduledTaskType, scheduledTaskTypeLabel } from "@/lib/scheduled-task";
import { revalidateAfterInvestChange, revalidateAfterSettingsChange, revalidateAfterTxChange } from "@/lib/server/revalidate";
import { ACTIVE_LIABILITY_EPSILON } from "@/lib/server/liability-view-data";
import { calcInitialScheduledRunDate as calcInitialRunDate, calcResumedScheduledRunDate as calcResumedRunDate, skipWeekend } from "@/lib/scheduled-task-date";
import { deriveRegularInvestNextRunDate } from "@/lib/server/regular-invest-plan";
import { allowsZeroAnnualRateRepaymentMethod, normalizeLoanRepaymentMethod } from "@/lib/loan-repayment";
import { businessTodayUtcStart } from "@/lib/date-utils";

/**
 * /api/v1/regular-invest
 *
 * GET lists scheduled tasks. POST creates fund regular-invest, transfer,
 * insurance-premium, fixed-income, or fixed-expense tasks. PUT updates task
 * metadata/status, including the optional user-editable planName display field.
 * Fixed income and fixed expense store category/note fields in the task memo and
 * generate ordinary TxRecord rows when executed.
 */

function normalizeIntervalUnit(value: unknown): IntervalUnit {
  if (value === "day" || value === "week" || value === "biweek" || value === "month" || value === "year") {
    return value;
  }
  return IntervalUnit.month;
}

function normalizeIntervalSchedule(unit: IntervalUnit, value: number): { unit: IntervalUnit; value: number } {
  const safeValue = Number.isFinite(value) && value > 0 ? value : 1;
  if (unit === IntervalUnit.biweek) {
    return { unit: IntervalUnit.week, value: safeValue * 2 };
  }
  return { unit, value: safeValue };
}

function parseSecondaryExecutionDay(
  unit: IntervalUnit,
  value: unknown,
  fallback?: number | null,
): number | null {
  const parsed = value == null || value === ""
    ? (fallback == null ? null : Number(fallback))
    : typeof value === "number"
      ? value
      : parseInt(String(value), 10);
  if (parsed == null || !Number.isFinite(parsed)) return null;
  if (unit === "month") return parsed >= 1 && parsed <= 31 ? parsed : null;
  if (unit === "week" || unit === "biweek") return parsed >= 1 && parsed <= 7 ? parsed : null;
  if (unit === "year") {
    const month = Math.floor(parsed / 100);
    const day = parsed % 100;
    return month >= 1 && month <= 12 && day >= 1 && day <= 31 ? parsed : null;
  }
  return null;
}

function parseDateOnlyUtc(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? "").trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return date;
}

function sameDateOnly(a: Date | null | undefined, b: Date | null | undefined) {
  if (!a || !b) return a == null && b == null;
  return a.toISOString().slice(0, 10) === b.toISOString().slice(0, 10);
}

function parseOptionalNonNegativeNumber(value: unknown): number | null {
  if (value == null || value === "") return null;
  const parsed = typeof value === "number" ? value : parseFloat(String(value));
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function parsePositiveInteger(value: unknown, fallback = 1): number {
  const parsed = typeof value === "number" ? value : parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function cleanOptionalString(value: unknown): string | null {
  const text = String(value ?? "").trim();
  return text || null;
}

export async function GET(req: NextRequest) {
  try {
    const { hidFilter } = await getHouseholdScope();
    const accountId = req.nextUrl.searchParams.get("accountId");
    const status = req.nextUrl.searchParams.get("status") as RegularInvestStatus | null;

    const plans = await prisma.regularInvestPlan.findMany({
      where: {
        ...hidFilter,
        ...(accountId ? { accountId } : {}),
        ...(status ? { status } : {}),
      },
      include: {
        Account_RegularInvestPlan_accountIdToAccount: {
          include: { Institution: { select: { name: true } } },
        },
        Account_RegularInvestPlan_cashAccountIdToAccount: {
          include: { Institution: { select: { name: true } } },
        },
      },
      orderBy: { nextRunDate: "asc" },
    });

    const profileFundNames = await getFundProfileNameMap(
      plans
        .filter((plan) => normalizeScheduledTaskType(plan.taskType ?? decodeScheduledTaskMemo(plan.memo).type) === "fund_regular_invest")
        .map((plan) => plan.fundCode),
    );

    // Mortgage bills ("bill" loan plans) are system-generated: the schedule and
    // the rate (PBOC/LPR driven) are derived from the loan, so they are shown
    // read-only. Auto-debit transfer plans remain user-editable.
    // 计划表不再保存 T+N：下发前统一按确认库覆盖。
    const plansWithFundRules = await withFundDateRules(plans);
    return NextResponse.json({
      ok: true,
      plans: plansWithFundRules.map((plan) => {
        const scheduledTask = decodeScheduledTaskMemo(plan.memo);
        const resolvedTaskType = normalizeScheduledTaskType(plan.taskType ?? scheduledTask.type);
        const profileFundName = resolvedTaskType === "fund_regular_invest" ? profileFundNames.get(plan.fundCode) ?? null : null;
        const displayFundName = profileFundName ?? normalizeFundDisplayName(plan.fundCode, plan.fundName) ?? plan.fundName;
        const displayTargetName = resolvedTaskType === "fund_regular_invest"
          ? profileFundName ?? normalizeFundDisplayName(plan.fundCode, plan.targetName) ?? displayFundName
          : plan.targetName;
        return {
          ...plan,
          planName: plan.planName ?? null,
          fundName: displayFundName,
          targetName: displayTargetName,
          isSystemTask: isSystemManagedScheduledTask(scheduledTask),
          taskLoanPlanRole: getLoanScheduledPlanRole(scheduledTask),
          accountInstitutionName: plan.Account_RegularInvestPlan_accountIdToAccount.Institution?.name ?? "",
          cashAccountInstitutionName: plan.Account_RegularInvestPlan_cashAccountIdToAccount?.Institution?.name ?? "",
        };
      }),
    });
  } catch (e) {
    return NextResponse.json({ ok: false, code: "FETCH_FAILED", error: e instanceof Error ? e.message : "查询失败" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const { householdId } = await getHouseholdScope();

    const body = await req.json();
    const {
      accountId,
      cashAccountId,
      taskType = "fund_regular_invest",
      insuranceProductId,
      fundCode,
      fundName,
      planName,
      fundProductType,
      amount,
      intervalUnit = "month" as IntervalUnit,
      intervalValue = 1,
      startDate,
      endDate,
      totalRuns,
      executionDay,
      secondaryExecutionDay,
      feeRate,
      confirmDays,
      arrivalDays,
      annualRate,
      repaymentMethod,
      repaymentIntervalMonths,
      categoryId,
      categoryName,
      note,
      skipPendingPreceding,
      metalTypeId,
      metalTypeName,
      metalUnitId,
      metalUnitName,
    } = body;

    const scheduledTaskType = normalizeScheduledTaskType(taskType);
    const isFundTask = scheduledTaskType === "fund_regular_invest";
    const isMetalTask = scheduledTaskType === "metal_regular_invest";
    const isInsuranceTask = scheduledTaskType === "insurance_premium";
    const isLoanTask = scheduledTaskType === "loan_repayment";
    const isOrdinaryTask = scheduledTaskType === "income" || scheduledTaskType === "expense";
    const requiresCashAccount =
      scheduledTaskType === "transfer" || scheduledTaskType === "loan_repayment" || isInsuranceTask || isMetalTask;
    const loanRepaymentMethod = normalizeLoanRepaymentMethod(typeof repaymentMethod === "string" ? repaymentMethod : null);
    const parsedLoanAnnualRate = parseOptionalNonNegativeNumber(annualRate);
    const loanAnnualRate = parsedLoanAnnualRate ?? (isLoanTask && allowsZeroAnnualRateRepaymentMethod(loanRepaymentMethod) ? 0 : null);
    const loanRepaymentIntervalMonths = parsePositiveInteger(repaymentIntervalMonths, 1);
    const taskCategoryId = cleanOptionalString(categoryId);
    const taskCategoryName = cleanOptionalString(categoryName);
    const taskNote = cleanOptionalString(note);

    // Insurance tasks require insuranceProductId or accountId
    if (!amount || !startDate || (isFundTask && (!accountId || !fundCode))) {
      return NextResponse.json({ ok: false, code: "MISSING_REQUIRED_FIELDS", error: "缺少必填字段" }, { status: 400 });
    }
    if (isInsuranceTask && !insuranceProductId && !accountId) {
      return NextResponse.json({ ok: false, code: "MISSING_REQUIRED_FIELDS", error: "缺少必填字段" }, { status: 400 });
    }
    if (!isInsuranceTask && !isFundTask && !accountId) {
      return NextResponse.json({ ok: false, code: "MISSING_REQUIRED_FIELDS", error: "缺少必填字段" }, { status: 400 });
    }
    if (requiresCashAccount && !cashAccountId) {
      return NextResponse.json({ ok: false, code: "CASH_ACCOUNT_REQUIRED", error: "请选择资金账户" }, { status: 400 });
    }
    if (isMetalTask && (!metalTypeId || !metalUnitId)) {
      return NextResponse.json({ ok: false, code: "MISSING_METAL_FIELDS", error: "请选择贵金属品种与计量单位" }, { status: 400 });
    }

    // Resolve the target account for insurance_premium
    let effectiveAccountId = accountId;
    let effectiveAccountName: string | null = null;
    let insuranceProductName: string | null = null;
    if (isInsuranceTask && insuranceProductId && !accountId) {
      const product = await prisma.insuranceProduct.findFirst({
        where: { id: insuranceProductId, householdId },
        include: { Account: { select: { id: true, name: true } } },
      });
      if (!product) return NextResponse.json({ ok: false, code: "INSURANCE_PRODUCT_NOT_FOUND", error: "保险产品不存在" }, { status: 400 });
      effectiveAccountId = product.accountId;
      effectiveAccountName = product.Account.name;
      insuranceProductName = product.name;
    } else if (isInsuranceTask && insuranceProductId) {
      const product = await prisma.insuranceProduct.findFirst({
        where: { id: insuranceProductId, householdId },
        select: { name: true },
      });
      insuranceProductName = product?.name ?? null;
    }

    const amountNum = parseFloat(amount);
    if (!Number.isFinite(amountNum) || amountNum <= 0) {
      return NextResponse.json({ ok: false, code: "INVALID_AMOUNT", error: "金额不正确" }, { status: 400 });
    }

    const targetAcc = await prisma.account.findUnique({ where: { id: effectiveAccountId } });
    if (!targetAcc) return NextResponse.json({ ok: false, code: "ACCOUNT_NOT_FOUND", error: "目标账户不存在" }, { status: 400 });
    if (targetAcc.householdId !== householdId) return NextResponse.json({ ok: false, code: "ACCOUNT_NOT_IN_HOUSEHOLD", error: "目标账户不属于当前账簿" }, { status: 403 });

    const cashAcc = cashAccountId
      ? await prisma.account.findUnique({ where: { id: cashAccountId }, select: { id: true, name: true, householdId: true } })
      : null;
    if (cashAcc && cashAcc.householdId !== householdId) return NextResponse.json({ ok: false, code: "CASH_ACCOUNT_NOT_IN_HOUSEHOLD", error: "资金账户不属于当前账簿" }, { status: 403 });
    if (requiresCashAccount && !cashAcc) return NextResponse.json({ ok: false, code: "CASH_ACCOUNT_NOT_FOUND", error: "资金账户不存在" }, { status: 400 });
    if (scheduledTaskType === "transfer" && cashAccountId === effectiveAccountId) {
      return NextResponse.json({ ok: false, code: "SAME_TRANSFER_ACCOUNTS", error: "转出/转入账户不能相同" }, { status: 400 });
    }

    // 贵金属积存：目标账户必须是贵金属投资账户，品种/单位需存在（系统字典或本账簿自建）。
    let resolvedMetalTypeName: string | null = null;
    let resolvedMetalUnitName: string | null = null;
    if (isMetalTask) {
      if (targetAcc.investProductType !== "metal") {
        return NextResponse.json({ ok: false, code: "METAL_ACCOUNT_REQUIRED", error: "请选择贵金属投资账户" }, { status: 400 });
      }
      const [metalType, metalUnit] = await Promise.all([
        prisma.preciousMetalType.findFirst({
          where: { id: String(metalTypeId), OR: [{ householdId: null }, { householdId }] },
          select: { id: true, name: true },
        }),
        prisma.preciousMetalUnit.findFirst({
          where: { id: String(metalUnitId), OR: [{ householdId: null }, { householdId }] },
          select: { id: true, name: true, symbol: true },
        }),
      ]);
      if (!metalType) return NextResponse.json({ ok: false, code: "METAL_TYPE_NOT_FOUND", error: "贵金属品种不存在" }, { status: 400 });
      if (!metalUnit) return NextResponse.json({ ok: false, code: "METAL_UNIT_NOT_FOUND", error: "贵金属计量单位不存在" }, { status: 400 });
      resolvedMetalTypeName = cleanOptionalString(metalTypeName) ?? metalType.name;
      resolvedMetalUnitName = cleanOptionalString(metalUnitName) ?? (metalUnit.symbol ? `${metalUnit.name}(${metalUnit.symbol})` : metalUnit.name);
    }

    const suppliedTaskName = cleanOptionalString(fundName);
    const profileFundName = isFundTask ? await resolveFundName(fundCode, { householdId }) : null;
    const normalizedSuppliedFundName = isFundTask ? normalizeFundDisplayName(fundCode, suppliedTaskName) : suppliedTaskName;
    const taskTitle =
      (isFundTask ? profileFundName ?? normalizedSuppliedFundName : suppliedTaskName) ||
      (isInsuranceTask && insuranceProductName) ||
      (isOrdinaryTask && taskCategoryName) ||
      (isFundTask
        ? fundCode
        : scheduledTaskType === "transfer" && cashAcc
          ? `${cashAcc.name} -> ${targetAcc.name}`
          : targetAcc.name || scheduledTaskTypeLabel(scheduledTaskType));

    const totalRunsInt = totalRuns ? parseInt(totalRuns) : null;
    const normalizedInterval = normalizeIntervalSchedule(normalizeIntervalUnit(intervalUnit), parseInt(intervalValue) || 1);
    const unitVal = normalizedInterval.value;
    const intervalUnitValue = normalizedInterval.unit;
    const executionDayInt = executionDay ? parseInt(executionDay) : null;
    let secondaryExecutionDayInt = parseSecondaryExecutionDay(intervalUnitValue, secondaryExecutionDay);
    if (unitVal !== 1) secondaryExecutionDayInt = null;
    if (
      secondaryExecutionDayInt != null &&
      executionDayInt != null &&
      secondaryExecutionDayInt === executionDayInt
    ) {
      secondaryExecutionDayInt = null;
    }
    const parsedStartDate = parseDateOnlyUtc(startDate);
    if (!parsedStartDate) {
      return NextResponse.json({ ok: false, code: "INVALID_START_DATE", error: "开始日期不正确" }, { status: 400 });
    }
    const parsedEndDate = endDate ? parseDateOnlyUtc(endDate) : null;
    if (endDate && !parsedEndDate) {
      return NextResponse.json({ ok: false, code: "INVALID_END_DATE", error: "结束日期不正确" }, { status: 400 });
    }
    const start = isFundTask ? skipWeekend(parsedStartDate) : parsedStartDate;
    const initialRunDate = calcInitialRunDate(parsedStartDate, intervalUnitValue, unitVal, executionDayInt, isFundTask, secondaryExecutionDayInt);

    const safeConfirmDays = confirmDays != null ? normalizeNonNegativeDays(confirmDays, 0) : null;
    const safeArrivalDays = arrivalDays != null ? normalizeNonNegativeDays(arrivalDays, 2) : null;
    const requestedFeeRate = feeRate != null ? Number(feeRate) : NaN;

    const createdPlan = await prisma.$transaction(async (tx) => {
      // 计划行里的费率要跟右侧费率面板保持一致；表单默认显示的 0 只是「沿用配置」。
      const configuredRateRow = isFundTask && effectiveAccountId && fundCode
        ? await tx.fundFeeRate.findFirst({
            where: { accountId: effectiveAccountId, fundCode, feeType: "buy" },
            orderBy: { effectiveDate: "desc" },
          })
        : null;
      const configuredRate = configuredRateRow?.rate ? Number(configuredRateRow.rate) : 0;
      const planFeeRate = Number.isFinite(requestedFeeRate) && requestedFeeRate > 0
        ? requestedFeeRate
        : configuredRate;

      const plan = await tx.regularInvestPlan.create({
        data: {
          householdId,
          accountId: effectiveAccountId,
          accountName: effectiveAccountName || targetAcc.name,
          cashAccountId: cashAccountId || null,
          cashAccountName: cashAcc?.name || null,
          fundCode: isFundTask ? fundCode : scheduledTaskType,
          fundName: taskTitle,
          planName: cleanOptionalString(planName) ?? taskTitle,
          taskType: scheduledTaskType,
          targetName: taskTitle,
          insuranceProductName: isInsuranceTask ? insuranceProductName ?? taskTitle : null,
          fundProductType: isFundTask ? (fundProductType || targetAcc.investProductType || null) : isMetalTask ? "metal" : null,
          amount: amountNum,
          intervalUnit: intervalUnitValue,
          intervalValue: unitVal,
          executionDay: executionDayInt,
          secondaryExecutionDay: secondaryExecutionDayInt,
          startDate: start,
          endDate: parsedEndDate,
          totalRuns: totalRunsInt,
          executedRuns: 0,
          nextRunDate: initialRunDate,
          status: RegularInvestStatus.active,
          feeRate: isFundTask ? planFeeRate : null,
          memo: encodeScheduledTaskMemo({
            type: scheduledTaskType,
            title: taskTitle,
            fromAccountId: cashAccountId || null,
            toAccountId: effectiveAccountId,
            categoryId: isOrdinaryTask ? taskCategoryId : null,
            categoryName: isOrdinaryTask ? taskCategoryName : null,
            insuranceProductId: insuranceProductId || null,
            note: isOrdinaryTask ? taskNote : null,
            annualRate: isLoanTask ? loanAnnualRate : null,
            repaymentMethod: isLoanTask ? loanRepaymentMethod : null,
            repaymentIntervalMonths: isLoanTask ? loanRepaymentIntervalMonths : null,
            loanPlanRole: isLoanTask ? "auto_debit" : null,
            metalTypeId: isMetalTask ? String(metalTypeId) : null,
            metalTypeName: isMetalTask ? resolvedMetalTypeName : null,
            metalUnitId: isMetalTask ? String(metalUnitId) : null,
            metalUnitName: isMetalTask ? resolvedMetalUnitName : null,
          }),
          skipPendingPreceding: isFundTask ? skipPendingPreceding !== false : false,
        },
      });

      // 确认/到账天数只在调用方显式给出时写入；设置页锁定过的行自动跳过。
      if (isFundTask && effectiveAccountId && fundCode) {
        await setFundDateRuleAutoInTx(tx, effectiveAccountId, fundCode, { days: safeConfirmDays, arrivalDays: safeArrivalDays });
      }

      // 只有显式给出正费率时才同步全局费率表。表单里的 0/空值通常只是「沿用右侧配置」
      // 的默认显示，若在这里写成 0，会把用户在基金费率面板设置好的申购费用覆盖掉。
      if (isFundTask && effectiveAccountId && fundCode && Number.isFinite(requestedFeeRate) && requestedFeeRate > 0) {
        await setFundFeeRateInTx(tx, effectiveAccountId, fundCode, requestedFeeRate);
      }

      // Do not pre-generate transaction entries; wait for the "batch generate" button
      return plan;
    });

    // Client-side handles page refresh, but return the created row so the current
    // list can show it immediately even before the server component refresh lands.
    const createdDateRule = isFundTask && effectiveAccountId && fundCode
      ? await getFundDateContext(effectiveAccountId, fundCode)
      : null;
    return NextResponse.json({
      ok: true,
      message: "计划任务已创建，请点击执行按钮生成到期交易明细",
      plan: {
        ...createdPlan,
        confirmDays: createdDateRule?.days ?? 0,
        arrivalDays: createdDateRule?.arrivalDays ?? 2,
        taskType: scheduledTaskType,
        taskTypeLabel: scheduledTaskTypeLabel(scheduledTaskType),
        planName: createdPlan.planName ?? null,
        taskTitle,
        taskFromAccountId: cashAccountId || null,
        taskToAccountId: effectiveAccountId,
        taskCategoryId: isOrdinaryTask ? taskCategoryId : null,
        taskCategoryName: isOrdinaryTask ? taskCategoryName : null,
        taskInsuranceProductId: insuranceProductId || null,
        taskMetalTypeId: isMetalTask ? String(metalTypeId) : null,
        taskMetalTypeName: isMetalTask ? resolvedMetalTypeName : null,
        taskMetalUnitId: isMetalTask ? String(metalUnitId) : null,
        taskMetalUnitName: isMetalTask ? resolvedMetalUnitName : null,
        taskNote: isOrdinaryTask ? taskNote : null,
        taskAnnualRate: isLoanTask ? loanAnnualRate : null,
        taskRepaymentMethod: isLoanTask ? loanRepaymentMethod : null,
        taskRepaymentIntervalMonths: isLoanTask ? loanRepaymentIntervalMonths : null,
        secondaryExecutionDay: createdPlan.secondaryExecutionDay,
        amount: Number(createdPlan.amount),
        feeRate: createdPlan.feeRate == null ? null : Number(createdPlan.feeRate),
        startDate: createdPlan.startDate?.toISOString() ?? null,
        endDate: createdPlan.endDate?.toISOString() ?? null,
        nextRunDate: createdPlan.nextRunDate?.toISOString() ?? null,
        lastRunDate: createdPlan.lastRunDate?.toISOString() ?? null,
        createdAt: createdPlan.createdAt?.toISOString() ?? null,
        updatedAt: createdPlan.updatedAt?.toISOString() ?? null,
        executedCount: 0,
        executedAmount: 0,
        confirmedCount: 0,
        confirmedAmount: 0,
      },
    });
  } catch (e) {
    return NextResponse.json({ ok: false, code: "CREATE_FAILED", error: e instanceof Error ? e.message : "创建失败" }, { status: 500 });
  }
}

export async function PUT(req: NextRequest) {
  try {
    const { householdId } = await getHouseholdScope();

    const body = await req.json();
    const hasSecondaryExecutionDay = Object.prototype.hasOwnProperty.call(body, "secondaryExecutionDay");
    const {
      id,
      action,
      taskType,
      insuranceProductId,
      fundCode,
      fundName,
      planName,
      accountId,
      amount,
      intervalUnit,
      intervalValue,
      startDate,
      nextRunDate,
      endDate,
      totalRuns,
      executionDay,
      secondaryExecutionDay,
      feeRate,
      confirmDays,
      arrivalDays,
      cashAccountId,
      memo,
      annualRate,
      repaymentMethod,
      repaymentIntervalMonths,
      categoryId,
      categoryName,
      note,
      skipPendingPreceding,
      metalTypeId,
      metalTypeName,
      metalUnitId,
      metalUnitName,
    } = body;

    if (!id) return NextResponse.json({ ok: false, code: "MISSING_PLAN_ID", error: "缺少 id" }, { status: 400 });

    const existing = await prisma.regularInvestPlan.findUnique({ where: { id } });
    if (!existing) return NextResponse.json({ ok: false, code: "PLAN_NOT_FOUND", error: "计划不存在" }, { status: 404 });
    if (existing.householdId && existing.householdId !== householdId) return NextResponse.json({ ok: false, code: "PLAN_NOT_IN_HOUSEHOLD", error: "计划不属于当前账簿" }, { status: 403 });
    const existingTaskForAction = decodeScheduledTaskMemo(existing.memo);
    const actionUsesBusinessDays = existingTaskForAction.type === "fund_regular_invest";

    // Mortgage bills ("bill" loan plans) are read-only here: the bill schedule
    // and the rate (PBOC/LPR driven) are derived from the loan and managed
    // through the loan flows, not this endpoint. Auto-debit transfer plans
    // stay user-editable below.
    if (existingTaskForAction.type === "loan_repayment" && getLoanScheduledPlanRole(existingTaskForAction) === "bill") {
      return NextResponse.json({ ok: false, code: "SYSTEM_MANAGED_PLAN", error: "房贷账单由系统生成（利率由人行/LPR调整），不可作为计划任务修改" }, { status: 403 });
    }

    // Deposit / bond three-action plans (depm_/depa_/depi_, bondm_/bonda_/bondi_)
    // are no longer rejected here: they stay system-generated from the lot, but
    // their amount / interval / next run date are user-correctable from the plan
    // list (2026-10-01 用户要求：「存款/债券类计划任务，应该允许被修改金额和执行日」).
    // A manual edit writes manualOverride = true so the startup self-heal stops
    // re-deriving those fields from the lot terms; the memo (which carries the
    // deposit lot link) and the plan name are preserved instead of being rebuilt
    // from the generic task label. Loan bills remain read-only (guarded above).
    // 状态动作（暂停/恢复/终止）仍拒绝：这些计划由存单驱动，状态会被启动自愈恢复成
    // active，改状态没有实际效果，保持原契约（只放开「编辑」，不放开状态动作）。
    if (
      isSystemManagedScheduledTask(existingTaskForAction) &&
      (action === "pause" || action === "resume" || action === "stop")
    ) {
      return NextResponse.json({ ok: false, code: "SYSTEM_MANAGED_PLAN", error: "存款/债券到期/取息计划由系统根据存单生成，不可暂停或终止；如需调整请修改计划的金额与执行日，或编辑对应存单" }, { status: 403 });
    }

    // Status actions
    if (action === "pause") {
      if (existing.status !== RegularInvestStatus.active) {
        return NextResponse.json({ ok: false, code: "PLAN_NOT_ACTIVE", error: "只有活跃状态的计划才能暂停" }, { status: 400 });
      }
      const plan = await prisma.regularInvestPlan.update({
        where: { id },
        data: { status: RegularInvestStatus.paused },
      });
      // Client-side handles page refresh
      return NextResponse.json({ ok: true, plan, message: "计划任务已暂停" });
    }

    if (action === "resume") {
      if (existing.status !== RegularInvestStatus.paused) {
        return NextResponse.json({ ok: false, code: "PLAN_NOT_PAUSED", error: "只有暂停状态的计划才能恢复" }, { status: 400 });
      }
      // Resume from the current period; do not backfill runs missed while paused.
      const nextRunDate = calcResumedRunDate(
        existing.nextRunDate,
        new Date(),
        existing.intervalUnit,
        existing.intervalValue,
        existing.executionDay,
        actionUsesBusinessDays,
        existing.secondaryExecutionDay,
      );

      const plan = await prisma.regularInvestPlan.update({
        where: { id },
        data: {
          status: RegularInvestStatus.active,
          nextRunDate,
        },
      });
      // Client-side handles page refresh
      return NextResponse.json({ ok: true, plan, message: "计划任务已恢复" });
    }

    if (action === "stop") {
      if (existing.status === RegularInvestStatus.stopped || existing.status === RegularInvestStatus.completed) {
        return NextResponse.json({ ok: false, code: "PLAN_ALREADY_STOPPED", error: "计划已终止或已完成" }, { status: 400 });
      }
      const plan = await prisma.regularInvestPlan.update({
        where: { id },
        data: { status: RegularInvestStatus.stopped },
      });
      // Client-side handles page refresh
      return NextResponse.json({ ok: true, plan, message: "计划任务已终止" });
    }

    // 「重新开始」：把下次执行日拉回业务时区的今天。用于因余额不足/落后多期而
    // 卡住的失败计划——从今天起重新进入待执行队列，不回补错过的历史周期。
    if (action === "restart") {
      const plan = await prisma.regularInvestPlan.update({
        where: { id },
        data: { nextRunDate: businessTodayUtcStart() },
      });
      return NextResponse.json({ ok: true, plan, message: "计划任务已重新开始" });
    }

    // Regular update
    const updateData: any = {};
    const hasPlanName = Object.prototype.hasOwnProperty.call(body, "planName");
    const existingTask = decodeScheduledTaskMemo(existing.memo);
    const existingTaskType = normalizeScheduledTaskType(existing.taskType ?? existingTask.type);
    const nextTaskType = normalizeScheduledTaskType(taskType || existingTaskType);
    // 存款/债券三动作系统计划：允许手动纠正金额/周期/下次执行日，但必须保住
    // 存单名、memo（携带 depositSourceEntryId 存单关联）与 fundProductType。
    const isLotSystemPlan =
      existingTaskType === "deposit_maturity" ||
      existingTaskType === "deposit_interest_accrual" ||
      existingTaskType === "deposit_interest_payout" ||
      existingTaskType === "bond_maturity" ||
      existingTaskType === "bond_interest_accrual" ||
      existingTaskType === "bond_interest_payout";
    if (existingTaskType === "loan_repayment" && amount != null) {
      const requestedAmount = parseOptionalNonNegativeNumber(amount);
      const currentAmount = Number(existing.amount ?? 0);
      if (requestedAmount == null || Math.abs(requestedAmount - currentAmount) > 0.001) {
        return NextResponse.json({ ok: false, code: "LOAN_REPAYMENT_AMOUNT_LOCKED", error: "还款金额由还款计划生成，不能在计划任务中修改；如需调整请在贷款模块操作。" }, { status: 403 });
      }
    }
    const isFundTask = nextTaskType === "fund_regular_invest";
    const isMetalTask = nextTaskType === "metal_regular_invest";
    const isInsuranceTask = nextTaskType === "insurance_premium";
    const isLoanTask = nextTaskType === "loan_repayment";
    const isOrdinaryTask = nextTaskType === "income" || nextTaskType === "expense";
    const nextRepaymentMethod =
      repaymentMethod !== undefined && String(repaymentMethod).trim()
        ? normalizeLoanRepaymentMethod(String(repaymentMethod))
        : normalizeLoanRepaymentMethod(existingTask.repaymentMethod);
    const parsedNextAnnualRate =
      annualRate !== undefined ? parseOptionalNonNegativeNumber(annualRate) : existingTask.annualRate ?? null;
    const nextAnnualRate = parsedNextAnnualRate ?? (isLoanTask && allowsZeroAnnualRateRepaymentMethod(nextRepaymentMethod) ? 0 : null);
    const nextRepaymentIntervalMonths =
      repaymentIntervalMonths !== undefined ? parsePositiveInteger(repaymentIntervalMonths, 1) : existingTask.repaymentIntervalMonths ?? 1;
    const nextCategoryId = categoryId !== undefined ? cleanOptionalString(categoryId) : existingTask.categoryId ?? null;
    const nextCategoryName = categoryName !== undefined ? cleanOptionalString(categoryName) : existingTask.categoryName ?? null;
    const nextNote = note !== undefined ? cleanOptionalString(note) : existingTask.note ?? null;
    const requiresCashAccount =
      nextTaskType === "transfer" || nextTaskType === "loan_repayment" || nextTaskType === "insurance_premium" || isMetalTask;
    const existingTaskMetalTypeId = existingTask.metalTypeId ?? null;
    const existingTaskMetalUnitId = existingTask.metalUnitId ?? null;
    const effectiveMetalTypeId = cleanOptionalString(metalTypeId) ?? existingTaskMetalTypeId;
    const effectiveMetalUnitId = cleanOptionalString(metalUnitId) ?? existingTaskMetalUnitId;
    if (isMetalTask && (!effectiveMetalTypeId || !effectiveMetalUnitId)) {
      return NextResponse.json({ ok: false, code: "MISSING_METAL_FIELDS", error: "请选择贵金属品种与计量单位" }, { status: 400 });
    }
    let nextMetalTypeName: string | null = existingTask.metalTypeName ?? null;
    let nextMetalUnitName: string | null = existingTask.metalUnitName ?? null;
    if (isMetalTask) {
      const [metalType, metalUnit] = await Promise.all([
        prisma.preciousMetalType.findFirst({
          where: { id: effectiveMetalTypeId!, OR: [{ householdId: null }, { householdId }] },
          select: { name: true },
        }),
        prisma.preciousMetalUnit.findFirst({
          where: { id: effectiveMetalUnitId!, OR: [{ householdId: null }, { householdId }] },
          select: { name: true, symbol: true },
        }),
      ]);
      if (!metalType) return NextResponse.json({ ok: false, code: "METAL_TYPE_NOT_FOUND", error: "贵金属品种不存在" }, { status: 400 });
      if (!metalUnit) return NextResponse.json({ ok: false, code: "METAL_UNIT_NOT_FOUND", error: "贵金属计量单位不存在" }, { status: 400 });
      nextMetalTypeName = cleanOptionalString(metalTypeName) ?? metalType.name;
      nextMetalUnitName = cleanOptionalString(metalUnitName) ?? (metalUnit.symbol ? `${metalUnit.name}(${metalUnit.symbol})` : metalUnit.name);
    }
    const effectiveAccountIdForValidation = accountId || existing.accountId;
    const effectiveCashAccountIdForValidation =
      cashAccountId != null ? cashAccountId || null : existing.cashAccountId;
    if (requiresCashAccount && !effectiveCashAccountIdForValidation) {
      return NextResponse.json({ ok: false, code: "CASH_ACCOUNT_REQUIRED", error: "请选择资金账户" }, { status: 400 });
    }
    if (nextTaskType === "transfer" && effectiveCashAccountIdForValidation === effectiveAccountIdForValidation) {
      return NextResponse.json({ ok: false, code: "SAME_TRANSFER_ACCOUNTS", error: "转出/转入账户不能相同" }, { status: 400 });
    }
    if (isMetalTask) {
      const targetMetalAccount = await prisma.account.findFirst({
        where: { id: effectiveAccountIdForValidation, householdId },
        select: { investProductType: true },
      });
      if (!targetMetalAccount) {
        return NextResponse.json({ ok: false, code: "ACCOUNT_NOT_FOUND", error: "目标账户不存在" }, { status: 400 });
      }
      if (targetMetalAccount.investProductType !== "metal") {
        return NextResponse.json({ ok: false, code: "METAL_ACCOUNT_REQUIRED", error: "请选择贵金属投资账户" }, { status: 400 });
      }
    }

    if (accountId != null) {
      updateData.accountId = accountId;
      const fundAcc = await prisma.account.findUnique({ where: { id: accountId }, select: { name: true } });
      updateData.accountName = fundAcc?.name || null;
    }
    let nextInsuranceProductName: string | null = existing.insuranceProductName ?? null;
    const effectiveInsuranceProductId = insuranceProductId || existingTask.insuranceProductId || null;
    if (isInsuranceTask && effectiveInsuranceProductId) {
      const product = await prisma.insuranceProduct.findFirst({
        where: { id: effectiveInsuranceProductId, householdId },
        select: { name: true },
      });
      nextInsuranceProductName = product?.name ?? nextInsuranceProductName;
    }
    const parsedStartDate = startDate != null ? parseDateOnlyUtc(startDate) : null;
    if (startDate != null && !parsedStartDate) {
      return NextResponse.json({ ok: false, code: "INVALID_START_DATE", error: "开始日期不正确" }, { status: 400 });
    }
    const parsedNextRunDate = nextRunDate != null ? parseDateOnlyUtc(nextRunDate) : null;
    if (nextRunDate != null && !parsedNextRunDate) {
      return NextResponse.json({ ok: false, code: "INVALID_NEXT_RUN_DATE", error: "下次执行日期不正确" }, { status: 400 });
    }
    const parsedEndDate = endDate ? parseDateOnlyUtc(endDate) : null;
    if (endDate && !parsedEndDate) {
      return NextResponse.json({ ok: false, code: "INVALID_END_DATE", error: "结束日期不正确" }, { status: 400 });
    }
    const rawEffectiveIntervalUnit = normalizeIntervalUnit(intervalUnit || existing.intervalUnit);
    const rawEffectiveIntervalValue = intervalValue != null ? parseInt(intervalValue) || 1 : existing.intervalValue;
    const normalizedEffectiveInterval = normalizeIntervalSchedule(rawEffectiveIntervalUnit, rawEffectiveIntervalValue);
    const effectiveIntervalUnit = normalizedEffectiveInterval.unit;
    const effectiveIntervalValue = normalizedEffectiveInterval.value;
    const effectiveExecutionDay = executionDay != null
      ? (executionDay ? parseInt(executionDay) : null)
      : existing.executionDay;
    const effectiveSecondaryExecutionDay = parseSecondaryExecutionDay(
      effectiveIntervalUnit,
      hasSecondaryExecutionDay ? secondaryExecutionDay : undefined,
      hasSecondaryExecutionDay ? undefined : existing.secondaryExecutionDay,
    );
    const normalizedSecondaryExecutionDay = effectiveIntervalValue === 1 ? effectiveSecondaryExecutionDay : null;
    const nextStoredStartDate = parsedStartDate
      ? isFundTask ? skipWeekend(parsedStartDate) : parsedStartDate
      : existing.startDate;
    if (parsedNextRunDate && parsedNextRunDate < nextStoredStartDate) {
      return NextResponse.json({ ok: false, code: "NEXT_RUN_DATE_BEFORE_START_DATE", error: "下次执行日不能早于生效日期" }, { status: 400 });
    }
    // 贷款还款计划已按期生成交易记录（带 regularInvestPlanId / source 标识），
    // 下次执行日不允许回拨到已生成的最近一期之前，否则自动执行会停在旧日期。
    if (existingTaskType === "loan_repayment" && parsedNextRunDate && existing.lastRunDate && parsedNextRunDate.getTime() <= existing.lastRunDate.getTime()) {
      return NextResponse.json({ ok: false, code: "NEXT_RUN_DATE_BEFORE_LAST_RUN", error: `下次执行日不能早于最近一期已生成的记录（${existing.lastRunDate.toISOString().slice(0, 10)}）；如需重新生成历史记录，请在贷款模块使用重算。` }, { status: 400 });
    }
    const startDateChanged = parsedStartDate != null && !sameDateOnly(nextStoredStartDate, existing.startDate);
    const taskTypeChanged = nextTaskType !== existingTaskType;
    const normalizedExistingExecutionDay = existing.executionDay;
    const normalizedExistingSecondaryExecutionDay =
      effectiveIntervalUnit === existing.intervalUnit
        ? existing.secondaryExecutionDay
        : null;
    const scheduleChanged =
      startDateChanged ||
      taskTypeChanged ||
      effectiveIntervalUnit !== existing.intervalUnit ||
      effectiveIntervalValue !== existing.intervalValue ||
      effectiveExecutionDay !== normalizedExistingExecutionDay ||
      normalizedSecondaryExecutionDay !== normalizedExistingSecondaryExecutionDay;
    let linkedRecordCount: number | null = null;
    const getLinkedRecordCount = async () => {
      if (linkedRecordCount == null) {
        linkedRecordCount = await prisma.txRecord.count({ where: { regularInvestPlanId: existing.id, deletedAt: null } });
      }
      return linkedRecordCount;
    };
    const hasGeneratedRecords = (existing.executedRuns ?? 0) > 0 || !!existing.lastRunDate;
    if (startDateChanged && hasGeneratedRecords) {
      return NextResponse.json({ ok: false, code: "START_DATE_LOCKED_AFTER_RECORDS", error: "该计划已生成记录，不能修改起始日期。后续执行会自动从最后一笔生成记录后的下一个周期继续；如需调整范围，请修改停止日期、频率或总次数。" }, { status: 400 });
    }
    if (taskTypeChanged && hasGeneratedRecords) {
      return NextResponse.json({ ok: false, code: "TASK_TYPE_LOCKED_AFTER_RECORDS", error: "该计划已生成记录，不能修改任务类型。请新建计划处理不同类型的后续任务。" }, { status: 400 });
    }
    if (startDateChanged) {
      if (await getLinkedRecordCount() > 0) {
        return NextResponse.json({ ok: false, code: "START_DATE_LOCKED_AFTER_RECORDS", error: "该计划已生成记录，不能修改起始日期。后续执行会自动从最后一笔生成记录后的下一个周期继续；如需调整范围，请修改停止日期、频率或总次数。" }, { status: 400 });
      }
    }
    if (taskTypeChanged && await getLinkedRecordCount() > 0) {
      return NextResponse.json({ ok: false, code: "TASK_TYPE_LOCKED_AFTER_RECORDS", error: "该计划已生成记录，不能修改任务类型。请新建计划处理不同类型的后续任务。" }, { status: 400 });
    }

    if (parsedStartDate) updateData.startDate = nextStoredStartDate;
    const effectiveFundCode = isFundTask ? cleanOptionalString(fundCode) ?? existing.fundCode : nextTaskType;
    if (fundCode != null && isFundTask) updateData.fundCode = effectiveFundCode;
    const suppliedFundName = fundName != null ? cleanOptionalString(fundName) : null;
    const profileUpdateFundName = isFundTask
      ? await resolveFundName(effectiveFundCode, { householdId })
      : null;
    const normalizedSuppliedFundName = isFundTask
      ? normalizeFundDisplayName(effectiveFundCode, suppliedFundName)
      : suppliedFundName;
    const normalizedExistingFundName = isFundTask
      ? normalizeFundDisplayName(effectiveFundCode, existing.fundName)
      : existing.fundName;
    const fundDisplayName = isFundTask ? profileUpdateFundName ?? normalizedSuppliedFundName ?? normalizedExistingFundName ?? effectiveFundCode : null;
    if (isFundTask) updateData.fundName = fundDisplayName;
    else if (fundName != null && suppliedFundName) updateData.fundName = suppliedFundName;
    updateData.taskType = nextTaskType;
    updateData.targetName =
      isMetalTask
        ? suppliedFundName ?? nextMetalTypeName ?? existing.targetName ?? scheduledTaskTypeLabel(nextTaskType)
        : isInsuranceTask
        ? nextInsuranceProductName ?? suppliedFundName ?? existing.targetName ?? existing.fundName ?? scheduledTaskTypeLabel(nextTaskType)
        : isOrdinaryTask
          ? suppliedFundName ?? nextCategoryName ?? existing.targetName ?? existing.fundName ?? scheduledTaskTypeLabel(nextTaskType)
          : isLotSystemPlan
            // 存款/债券系统计划保留存单名，不回退成「存款取息 / 债券付息」通用标签。
            ? suppliedFundName ?? existing.targetName ?? existing.fundName ?? scheduledTaskTypeLabel(nextTaskType)
            : fundDisplayName ?? scheduledTaskTypeLabel(nextTaskType);
    updateData.insuranceProductName = isInsuranceTask ? nextInsuranceProductName ?? updateData.targetName : null;
    if (amount != null) updateData.amount = parseFloat(amount);
    if (intervalUnit != null || intervalValue != null) {
      updateData.intervalUnit = effectiveIntervalUnit;
      updateData.intervalValue = effectiveIntervalValue;
    }
    if (executionDay != null) updateData.executionDay = executionDay ? parseInt(executionDay) : null; // Execution day update
    if (hasSecondaryExecutionDay) {
      updateData.secondaryExecutionDay = normalizedSecondaryExecutionDay;
    } else if (intervalUnit != null && effectiveIntervalUnit !== existing.intervalUnit) {
      updateData.secondaryExecutionDay = null;
    }
    if (scheduleChanged) {
      updateData.nextRunDate = await deriveRegularInvestNextRunDate(prisma, {
        id: existing.id,
        householdId,
        taskType: nextTaskType,
        startDate: nextStoredStartDate,
        lastRunDate: existing.lastRunDate,
        intervalUnit: effectiveIntervalUnit,
        intervalValue: effectiveIntervalValue,
        executionDay: effectiveExecutionDay,
        secondaryExecutionDay: updateData.secondaryExecutionDay ?? normalizedSecondaryExecutionDay,
      });
    }
    if (parsedNextRunDate) {
      updateData.nextRunDate = parsedNextRunDate;
    }
    if (endDate != null) updateData.endDate = parsedEndDate;
    if (totalRuns != null) updateData.totalRuns = totalRuns ? parseInt(totalRuns) : null;
    const parsedFeeRate = feeRate != null ? Number(feeRate) : NaN;
    if (Number.isFinite(parsedFeeRate)) updateData.feeRate = parsedFeeRate;
    if (cashAccountId != null) {
      updateData.cashAccountId = cashAccountId || null;
      // Update the cash account name
      if (cashAccountId) {
        const cashAcc = await prisma.account.findUnique({ where: { id: cashAccountId }, select: { name: true } });
        updateData.cashAccountName = cashAcc?.name || null;
      } else {
        updateData.cashAccountName = null;
      }
    } else if (isOrdinaryTask) {
      updateData.cashAccountId = null;
      updateData.cashAccountName = null;
    }
    if (memo != null) updateData.memo = memo || null;
    if (hasPlanName) updateData.planName = cleanOptionalString(planName);
    if (skipPendingPreceding !== undefined) (updateData as any).skipPendingPreceding = skipPendingPreceding;
    // 存款/债券系统计划的 memo 原样保留：它携带 depositSourceEntryId（存单关联）、
    // type 等执行器必需字段，重建会丢失关联（decodeScheduledTaskMemo 不返回该字段）。
    if (!isLotSystemPlan) {
      updateData.memo = encodeScheduledTaskMemo({
        type: nextTaskType,
        title: updateData.targetName,
        fromAccountId: isOrdinaryTask ? null : cashAccountId != null ? cashAccountId || null : existing.cashAccountId,
        toAccountId: accountId || existing.accountId,
        categoryId: isOrdinaryTask ? nextCategoryId : null,
        categoryName: isOrdinaryTask ? nextCategoryName : null,
        insuranceProductId: effectiveInsuranceProductId,
        note: isOrdinaryTask ? nextNote : null,
        annualRate: isLoanTask ? nextAnnualRate : null,
        repaymentMethod: isLoanTask ? nextRepaymentMethod : null,
        repaymentIntervalMonths: isLoanTask ? nextRepaymentIntervalMonths : null,
        loanPlanRole: isLoanTask ? getLoanScheduledPlanRole(existingTask) ?? "auto_debit" : null,
        metalTypeId: isMetalTask ? effectiveMetalTypeId : null,
        metalTypeName: isMetalTask ? nextMetalTypeName : null,
        metalUnitId: isMetalTask ? effectiveMetalUnitId : null,
        metalUnitName: isMetalTask ? nextMetalUnitName : null,
      });
    }
    if (!isFundTask) {
      updateData.fundCode = nextTaskType;
      // 贵金属积存的名称展示品种（黄金 / 白银），其它非基金任务用任务标题。
      updateData.fundName = isMetalTask ? nextMetalTypeName ?? updateData.targetName : updateData.targetName;
      // 存款/债券系统计划的 fundProductType（deposit / bond）由自愈写入，别清空。
      if (!isLotSystemPlan) updateData.fundProductType = isMetalTask ? "metal" : null;
      updateData.feeRate = 0;
      updateData.skipPendingPreceding = false;
    }

    // Auto-debit loan transfer plans are user-editable, but only for the
    // funding (cash) account, next run date and plan name.
    // The repayment schedule and the rate (PBOC/LPR driven) are derived from
    // the loan and must be changed through the liability module. The memo is
    // rebuilt from the existing payload so loan-derived fields (LPR discount,
    // rate adjustments, original total runs, role) are preserved.
    if (existingTaskType === "loan_repayment") {
      const loanUpdateData: any = {};
      if (updateData.cashAccountId !== undefined) {
        loanUpdateData.cashAccountId = updateData.cashAccountId;
        loanUpdateData.cashAccountName = updateData.cashAccountName;
      }
      if (updateData.nextRunDate !== undefined) loanUpdateData.nextRunDate = updateData.nextRunDate;
      if (updateData.planName !== undefined) loanUpdateData.planName = updateData.planName;
      loanUpdateData.memo = encodeScheduledTaskMemo({
        ...existingTask,
        fromAccountId: updateData.cashAccountId !== undefined ? updateData.cashAccountId : existing.cashAccountId,
        toAccountId: existing.accountId,
      });
      const plan = await prisma.regularInvestPlan.update({
        where: { id },
        data: loanUpdateData,
      });
      return NextResponse.json({ ok: true, plan });
    }

    let plan = await prisma.regularInvestPlan.update({
      where: { id },
      // 存款/债券系统计划被手动编辑后置 manualOverride：自愈（ensureDepositPlansForLot /
      // ensureBondPlansForLot）不再用存单条款覆盖用户改过的金额/周期/下次执行日。
      // 保险缴费计划同理：置位后记录缴费流水（transactions/detail 的保单计划刷新）
      // 不再用保单条款把用户改过的金额/频率/执行日/起算日/总期数覆盖回去。
      data: isLotSystemPlan || isInsuranceTask ? { ...updateData, manualOverride: true } : updateData,
    });

    // Sync confirm days and fee rate to the unified store
    const effectiveAccountId = accountId || existing.accountId;
    const effectiveRuleFundCode = effectiveFundCode;
    if (isFundTask && effectiveAccountId && effectiveRuleFundCode) {
      await setFundDateRuleAuto(effectiveAccountId, effectiveRuleFundCode, { days: confirmDays, arrivalDays });
    }
    // 右侧费率面板是全局费率的真源；计划表单里的 0/空值不应把它清掉。
    if (isFundTask && Number.isFinite(parsedFeeRate) && parsedFeeRate > 0 && effectiveAccountId && effectiveRuleFundCode) {
      await setFundFeeRate(effectiveAccountId, effectiveRuleFundCode, parsedFeeRate);
    }
    // 右侧费率面板是全局费率的真源；计划行也应显示同一个值，而不是表单默认的 0。
    if (isFundTask && !(Number.isFinite(parsedFeeRate) && parsedFeeRate > 0) && effectiveAccountId && effectiveRuleFundCode) {
      const configuredRate = await getFundFeeRate(effectiveAccountId, effectiveRuleFundCode, "buy");
      if (configuredRate > 0) {
        plan = await prisma.regularInvestPlan.update({
          where: { id },
          data: { feeRate: configuredRate },
        });
      }
    }

    // 计划表不再保存 T+N：返回前按确认库补成当前规则值。
    const updatedDateRule = isFundTask && effectiveAccountId && effectiveRuleFundCode
      ? await getFundDateContext(effectiveAccountId, effectiveRuleFundCode)
      : null;
    // Client-side handles page refresh
    return NextResponse.json({
      ok: true,
      plan: {
        ...plan,
        confirmDays: updatedDateRule?.days ?? 0,
        arrivalDays: updatedDateRule?.arrivalDays ?? 2,
      },
    });
  } catch (e) {
    return NextResponse.json({ ok: false, code: "UPDATE_FAILED", error: e instanceof Error ? e.message : "更新失败" }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const { householdId } = await getHouseholdScope();

    const { searchParams } = req.nextUrl;
    const id = searchParams.get("id");
    const deleteMode = searchParams.get("deleteRecords") ?? "0";
    const deleteEntries = deleteMode === "1";
    const deleteRecordsOnly = deleteMode === "records";

    if (!id) return NextResponse.json({ ok: false, code: "MISSING_PLAN_ID", error: "缺少 id" }, { status: 400 });

    const plan = await prisma.regularInvestPlan.findUnique({ where: { id } });
    if (!plan) return NextResponse.json({ ok: false, code: "PLAN_NOT_FOUND", error: "计划不存在" }, { status: 404 });
    if (plan.householdId && plan.householdId !== householdId) return NextResponse.json({ ok: false, code: "PLAN_NOT_IN_HOUSEHOLD", error: "计划不属于当前账簿" }, { status: 403 });

    const deleteTask = decodeScheduledTaskMemo(plan.memo);

    // System-managed plans are deletable too (2026-09-17, second revision):
    // deposit maturity/payout, chengtou-bond maturity/payout and mortgage
    // "bill" loan plans all delegate to the real source of truth, because the
    // plan rows are rebuilt by the startup self-heal whenever the source is
    // still alive — deleting only the row would silently come back.
    if (isSystemManagedScheduledTask(deleteTask)) {
      return handleSystemPlanDelete(req, plan, householdId, deleteTask);
    }

    // Loan repayment plans are now deletable as a cleanup entry (2026-09-17).
    // At delete time the loan account is re-checked server-side:
    // - Loan account missing (stale plan, e.g. records were deleted and the
    //   loan removed elsewhere): delete the plan row(s) only; generated
    //   repayment records are kept (their regularInvestPlanId link is cleared).
    // - Loan account still present: deleting the plan takes the loan with it
    //   — the loan account, its loan-side records (bills/borrow, i.e. the
    //   repayment schedule artifacts) and all its repayment plans are removed;
    //   repayment transfers (cash-side records) are KEPT (toAccountId cleared,
    //   name snapshot preserved). Requires cascadeLoan=1 which the client only
    //   sends after the user confirms the cascade.
    if (deleteTask.type === "loan_repayment") {
      if (deleteRecordsOnly) {
        return NextResponse.json({ ok: false, code: "SYSTEM_MANAGED_PLAN", error: "贷款还款记录请在明细页中删除" }, { status: 403 });
      }
      return handleLoanRepaymentPlanDelete(req, plan, householdId);
    }

    // Delete only transaction records, keep the plan, and reset it to the un-executed state
    if (deleteRecordsOnly) {
      const affectedRecords = await prisma.txRecord.findMany({
        where: { regularInvestPlanId: id, householdId },
        select: { accountId: true, toAccountId: true },
      });
      const task = decodeScheduledTaskMemo(plan.memo);
      const resetNextRunDate = calcInitialRunDate(
        plan.startDate,
        plan.intervalUnit,
        plan.intervalValue,
        plan.executionDay,
        task.type === "fund_regular_invest",
      );
      const resetPlan = await prisma.$transaction(async (tx) => {
        await tx.txRecord.deleteMany({ where: { regularInvestPlanId: id, householdId } });
        return tx.regularInvestPlan.update({
          where: { id },
          data: {
            status: RegularInvestStatus.active,
            executedRuns: 0,
            lastRunDate: null,
            nextRunDate: resetNextRunDate,
          },
          select: {
            id: true,
            status: true,
            executedRuns: true,
            lastRunDate: true,
            nextRunDate: true,
          },
        });
      });

      const accountsToRecalc = new Set<string>();
      accountsToRecalc.add(plan.accountId);
      if (plan.cashAccountId) accountsToRecalc.add(plan.cashAccountId);
      for (const r of affectedRecords) {
        if (r.accountId) accountsToRecalc.add(r.accountId);
        if (r.toAccountId) accountsToRecalc.add(r.toAccountId);
      }
      if (plan.accountId && plan.fundCode) {
        await recalcFundPositions(plan.accountId, [plan.fundCode]).catch(() => {});
      }
      for (const acctId of accountsToRecalc) {
        if (acctId) await recalcAndSaveAccountBalance(acctId).catch(() => {});
      }
      if (task.type === "fund_regular_invest" || task.type === "insurance_premium") revalidateAfterInvestChange();
      else revalidateAfterTxChange();
      // Client-side handles page refresh
      return NextResponse.json({
        ok: true,
        deletedEntries: true,
        reset: true,
        plan: {
          ...resetPlan,
          lastRunDate: resetPlan.lastRunDate?.toISOString() ?? null,
          nextRunDate: resetPlan.nextRunDate.toISOString(),
        },
      });
    }

    // If deleting entries, first collect the involved account IDs (records are deleted inside the transaction)
    const affectedRecords = deleteEntries
      ? await prisma.txRecord.findMany({
          where: { regularInvestPlanId: id },
          select: { accountId: true, toAccountId: true },
        })
      : [];
    const accountsToRecalc = new Set<string>();
    accountsToRecalc.add(plan.accountId);
    if (plan.cashAccountId) accountsToRecalc.add(plan.cashAccountId);
    for (const r of affectedRecords) {
      if (r.accountId) accountsToRecalc.add(r.accountId);
      if (r.toAccountId) accountsToRecalc.add(r.toAccountId);
    }

    // If deleting linked transaction entries is requested
    if (deleteEntries) {
      await prisma.$transaction(async (tx) => {
        // First delete linked TxRecords
        await tx.txRecord.deleteMany({
          where: { regularInvestPlanId: id },
        });
        // Then delete the regular invest plan
        await tx.regularInvestPlan.delete({ where: { id } });
      });
    } else {
      // Delete only the plan and keep transaction entries (clearing the link)
      await prisma.$transaction(async (tx) => {
        // Clear the linked fields on transaction entries
        await tx.txRecord.updateMany({
          where: { regularInvestPlanId: id },
          data: { regularInvestPlanId: null },
        });
        // Delete the regular invest plan
        await tx.regularInvestPlan.delete({ where: { id } });
      });
    }

    if (plan.accountId && plan.fundCode) {
      await recalcFundPositions(plan.accountId, [plan.fundCode]).catch(() => {});
    }

    // Refresh involved account balances
    for (const acctId of accountsToRecalc) {
      if (acctId) await recalcAndSaveAccountBalance(acctId).catch(() => {});
    }
    const task = decodeScheduledTaskMemo(plan.memo);
    if (deleteEntries) {
      if (task.type === "fund_regular_invest" || task.type === "insurance_premium") revalidateAfterInvestChange();
      else revalidateAfterTxChange();
    }

    // Client-side handles page refresh
    return NextResponse.json({ ok: true, deletedEntries: deleteEntries });
  } catch (e) {
    return NextResponse.json({ ok: false, code: "DELETE_FAILED", error: e instanceof Error ? e.message : "删除失败" }, { status: 500 });
  }
}

/**
 * DELETE /api/v1/regular-invest for system-managed plans.
 *
 * Agreed semantics (2026-09-17): system plans are deletable, and because their
 * rows are re-created by the startup self-heal from the real source of truth,
 * deleting the row always goes through the source:
 * - deposit_maturity / deposit_interest_payout: source = the buy lot TxRecord
 *   (depositSourceEntryId, or the depm_/depi_ prefix). Deleting takes the
 *   deposit lot (and its 存款侧 records) with it — the same path used by the
 *   records page. `cascadeSource=1` is required once the user confirms.
 * - bond_maturity / bond_interest_payout: source = the bond
 *   WealthProduct. Deleting takes the bond (and its wealth transactions).
 * - loan_repayment + bill: handled by handleLoanRepaymentPlanDelete.
 *
 * When the source is already gone, the only cleanup left is the stale row —
 * so that path needs no confirmation and returns deletedSource:false.
 *
 * 用户可选两种删除方式：
 * - `keepSource=1`「仅删除计划任务，保留业务记录」：只删计划行，不碰真源。
 *   存款计划按 2026-09-30 用户裁定不会被开机/自动执行自愈补回；只有重新编辑并保存
 *   存款交易时才重新生成。债券仍按债券自愈口径处理。此路径不做任何检测、不需要确认。
 * - 默认「一并删除」：真源仍在时需 `cascadeSource=1` 确认后级联。
 *
 * 判据只看"真源是否还在"，不看计划自身 status。
 */
async function handleSystemPlanDelete(
  req: NextRequest,
  plan: { id: string; accountId: string; householdId: string | null; memo: string | null },
  householdId: string,
  task: ReturnType<typeof decodeScheduledTaskMemo>,
) {
  if (task.type === "loan_repayment") {
    return handleLoanRepaymentPlanDelete(req, plan, householdId);
  }
  if (task.type === "deposit_maturity" || task.type === "deposit_interest_accrual" || task.type === "deposit_interest_payout") {
    return handleDepositPlanDelete(req, plan, householdId, task);
  }
  if (task.type === "bond_maturity" || task.type === "bond_interest_accrual" || task.type === "bond_interest_payout") {
    return handleBondPlanDelete(req, plan, householdId);
  }
  return NextResponse.json({ ok: false, code: "SYSTEM_MANAGED_PLAN", error: "该计划由系统管理，暂不支持删除" }, { status: 403 });
}

/** 存款计划的关联存单 id：优先 memo，其次 depm_/depa_/depi_ 前缀。 */
function resolveDepositLotId(planId: string, task: { depositSourceEntryId?: string | null }): string {
  const fromMemo = String(task.depositSourceEntryId ?? "").trim();
  if (fromMemo) return fromMemo;
  return planId.startsWith("depm_") || planId.startsWith("depa_") || planId.startsWith("depi_") ? planId.slice(5) : "";
}

/**
 * 存款到期/取息计划删除。
 *
 * 关联判据：只看**存单 buy 行是否存在且未软删**，与计划自身 status 无关。
 * 2026-09-30 用户裁定：用户手动删除存款计划后，自动执行入口不得再按「仍持有的存单」
 * 重建；只有新建/编辑存款交易、或续存生成新存单时，业务写入路径才显式同步计划。
 * 因此 `keepSource=1`「仅删除计划任务」会保持删除状态，不会被开机/自动执行自愈补回。
 *
 * 注意 `status=completed` 不能当作"无关联"：它只表示这条计划当前不再执行；
 * 存单 buy 行仍在时，执行「删除计划及关联存单」仍需走存单级联确认。
 *
 * 两种删除方式（用户 2026-09-18 七版口径）：
 * - `keepSource=1`「仅删除计划任务」：只删计划行，不动任何记录与存单。
 * - 取息计划（depi_/deposit_interest_payout）：与存单无关。`deleteGenerated=1`
 *   「删除计划任务和关联取息记录」：软删 regularInvestPlanId=本计划的生息/取息
 *   记录，存单（buy 行）永不触碰，无需存单级联确认。
 * - 到期/取回计划（depm_/deposit_maturity）：存单仍在时需 `cascadeSource=1`
 *   确认，走与明细页删除存单同路径：软删存单及存入、生息、取息等全部关联记录
 *   （softDeleteEntriesByIds + deleteBusiness），两行计划一起删。
 *   存单不存在/已软删 → 无关联明细，只删计划行。
 */
async function handleDepositPlanDelete(
  req: NextRequest,
  plan: { id: string; accountId: string; householdId: string | null; memo: string | null },
  householdId: string,
  task: ReturnType<typeof decodeScheduledTaskMemo>,
) {
  const keepSource = req.nextUrl.searchParams.get("keepSource") === "1";
  const cascadeSource = req.nextUrl.searchParams.get("cascadeSource") === "1";
  // deleteGenerated=1「删除所有生成记录」：软删该计划生成的利息/取回记录后保留存单。
  const deleteGenerated = req.nextUrl.searchParams.get("deleteGenerated") === "1";
  const lotId = resolveDepositLotId(plan.id, task);

  const lot = lotId
    ? await prisma.txRecord.findUnique({
        where: { id: lotId },
        select: { id: true, fundName: true, deletedAt: true, householdId: true },
      })
    : null;
  // 关联记录 = 存单 buy 行仍在（未软删）。已取回不影响：存单本身还在账户里。
  const lotLinked = !!lot && !lot.deletedAt;

  if (lotLinked && lot!.householdId && lot!.householdId !== householdId) {
    return NextResponse.json({ ok: false, code: "LOT_NOT_IN_HOUSEHOLD", error: "关联的存单不属于当前账簿" }, { status: 403 });
  }

  // 取息计划（depi_/deposit_interest_payout）与存单无关（2026-09-18 七版口径）：
  // 删除只涉及计划行本身与它生成的生息/取息记录（regularInvestPlanId=本计划），
  // 存单（buy 行）永不触碰，也不需要存单级联确认。
  const isPayout = task.type === "deposit_interest_payout" || plan.id.startsWith("depi_");
  const isAccrual = task.type === "deposit_interest_accrual" || plan.id.startsWith("depa_");

  if (!keepSource) {
    if (isPayout) {
      // 「删除计划任务和关联取息记录」：只软删本计划生成的记录，存单不受影响。
      if (deleteGenerated) {
        const { softDeleteEntriesByIds } = await import("@/lib/server/entry-delete");
        const ctx = await getHouseholdScope();
        const generated = await prisma.txRecord.findMany({
          where: { householdId, regularInvestPlanId: plan.id, deletedAt: null },
          select: { id: true },
        });
        if (generated.length > 0) {
          await softDeleteEntriesByIds(ctx, generated.map((row) => row.id), "删除取息计划生成的记录", { linkedAction: "deleteBusiness" });
        }
      }
    } else if (lotLinked && !cascadeSource) {
      return NextResponse.json({
        ok: false,
        code: "DEPOSIT_STILL_EXISTS",
        needSourceCascade: true,
        sourceKind: "deposit",
        sourceName: lot!.fundName ?? "存款",
        error: "该计划任务仍关联着一笔存单，删除会同时删除这笔存单及其全部关联记录（存入、生息、取息）",
      }, { status: 409 });
    } else if (lotLinked && lot) {
      // 与明细页删除存单同路径：软删存单及存入、生息、取息等全部关联记录。
      const { softDeleteEntriesByIds } = await import("@/lib/server/entry-delete");
      const ctx = await getHouseholdScope();
      const targets = [lot.id, ...(await prisma.txRecord.findMany({
        where: { householdId, depositSourceEntryId: lot.id, deletedAt: null },
        select: { id: true },
      })).map((row) => row.id)];
      await softDeleteEntriesByIds(ctx, targets, "删除存款计划任务", { linkedAction: "deleteBusiness" });
    }
  }

  // 计划行物理删除。两个计划（到期/取息）彼此独立：keepSource 只删自己的行；
  // 到期计划级联删存单时，取息计划随存单一起失去意义，两行同删。
  const planIds = !isPayout && !isAccrual && !keepSource && lotLinked && lotId
    ? [`depm_${lotId}`, `depa_${lotId}`, `depi_${lotId}`]
    : [plan.id];
  await prisma.regularInvestPlan.deleteMany({ where: { id: { in: planIds }, householdId } });
  revalidateAfterTxChange();
  revalidateAfterInvestChange();
  return NextResponse.json({
    ok: true,
    keepSource,
    deletedGenerated: !keepSource && isPayout && deleteGenerated,
    deletedSource: !keepSource && !isPayout && lotLinked,
    deletedSourceKind: !keepSource && !isPayout && lotLinked ? "deposit" : null,
    affectedPlanIds: planIds,
  });
}

/**
 * 债券到期/付息计划删除。
 *
 * 两种删除方式（用户 2026-09-17 五版选择）：
 * - `keepSource=1`「仅删除计划任务，保留业务记录」：只删计划行，完全不碰债单。
 *   债单仍持有（本金 > 0.005）时自愈 `ensureBondPlansForHousehold` 会
 *   再次 upsert 出这两行 —— 这是用户明确接受的行为。
 * - 默认「一并删除」：债单仍在（持仓本金 > 0.005）→ 需 `cascadeSource=1` 确认，
 *   删除债单及其理财流水，再删计划行。债单已了结/不存在 → 无关联明细，只删计划行。
 */
async function handleBondPlanDelete(
  req: NextRequest,
  plan: { id: string; householdId: string | null },
  householdId: string,
) {
  const keepSource = req.nextUrl.searchParams.get("keepSource") === "1";
  const cascadeSource = req.nextUrl.searchParams.get("cascadeSource") === "1";
  const productId = plan.id.startsWith("bondm_") || plan.id.startsWith("bonda_") || plan.id.startsWith("bondi_") ? plan.id.slice(6) : "";
  const planIds = productId ? [`bondm_${productId}`, `bonda_${productId}`, `bondi_${productId}`] : [plan.id];

  const product = productId
    ? await prisma.wealthProduct.findFirst({ where: { id: productId, householdId }, select: { id: true, name: true } })
    : null;
  const bondHeld = product
    ? (await prisma.wealthTransaction.groupBy({
        by: ["action"],
        where: { householdId, wealthProductId: product.id, deletedAt: null },
        _sum: { grossAmount: true },
      })).reduce((acc, row) => {
        const amount = Math.abs(Number(row._sum.grossAmount ?? 0));
        if (row.action === "buy") return acc + amount;
        if (row.action === "redeem" || row.action === "switch_out" || row.action === "write_off") return acc - amount;
        return acc;
      }, 0) > ACTIVE_LIABILITY_EPSILON
    : false;

  // 「仅删除计划任务」：不检测、不动债单，直接删行（债单仍在 → 自愈会重建，用户已知悉）。
  if (!keepSource) {
    if (bondHeld && !cascadeSource) {
      return NextResponse.json({
        ok: false,
        code: "BOND_STILL_EXISTS",
        needSourceCascade: true,
        sourceKind: "bond",
        sourceName: product!.name,
        error: "该计划任务仍关联着这笔债券，删除会同时删除债单及其理财明细（已生成的记录不会删）",
      }, { status: 409 });
    }

    if (bondHeld && product) {
      // 债券的资金侧明细通过 transactions.wealthTransactionId 关联（SET NULL），
      // TxRecord 视图未暴露该列，需走原生查询；先软删资金记录，再物理删债单。
      const cashSideRows = await prisma.$queryRaw<Array<{ id: string }>>`
        SELECT t.id FROM transactions t
        JOIN wealth_transactions w ON w.id = t."wealthTransactionId"
        WHERE w."wealthProductId" = ${product.id} AND t."deletedAt" IS NULL
      `.catch(() => [] as Array<{ id: string }>);
      const cashSideIds = cashSideRows.map((row) => row.id);
      if (cashSideIds.length > 0) {
        const { softDeleteEntriesByIds } = await import("@/lib/server/entry-delete");
        const ctx = await getHouseholdScope();
        await softDeleteEntriesByIds(ctx, cashSideIds, "删除债券计划任务", { linkedAction: "deleteBusiness" });
      }
      await prisma.$transaction(async (tx) => {
        await tx.wealthTransaction.deleteMany({ where: { householdId, wealthProductId: product.id } });
        await tx.wealthProduct.delete({ where: { id: product.id } });
      });
    }
  }

  await prisma.regularInvestPlan.deleteMany({ where: { id: { in: planIds }, householdId } });
  revalidateAfterTxChange();
  revalidateAfterInvestChange();
  return NextResponse.json({
    ok: true,
    keepSource,
    deletedSource: !keepSource && bondHeld,
    deletedSourceKind: !keepSource && bondHeld ? "bond" : null,
    affectedPlanIds: planIds,
  });
}

/**
 * DELETE /api/v1/regular-invest for loan_repayment plans.
 * Semantics agreed in 2026-09-17: first judge whether a loan is actually
 * linked. A loan counts as linked only when the account exists AND its
 * outstanding balance is non-zero (|balance| > ACTIVE_LIABILITY_EPSILON — the same
 * "settled" threshold the liability view uses, so an emptied/settled shell is
 * treated as "no linked loan").
 * - Linked (active loan): deleting the plan takes the loan with it — the
 *   account, its loan-side schedule records (bills/borrow) and all of the
 *   loan's repayment plans are removed; repayment transfers (cash-side
 *   records) are KEPT (toAccountId cleared, name snapshot preserved).
 *   Requires cascadeLoan=1 which the client only sends after the user
 *   confirms the cascade; otherwise 409 LOAN_STILL_EXISTS.
 * - Not linked (account gone, or settled/emptied shell): the plan has no
 *   associated loan details — delete only the plan row(s), keep the account
 *   and every record.
 *
 * 用户可选「仅删除计划任务，保留业务记录」（`keepSource=1`，2026-09-17 五版）：
 * 只删该贷款名下的计划行并清记录的 regularInvestPlanId 链接，**账户与全部记录
 * 原样保留**（与"无关联"分支同路径）。贷款仍在时贷款模块会重建还款计划。
 */
async function handleLoanRepaymentPlanDelete(
  req: NextRequest,
  plan: { id: string; accountId: string; householdId: string | null },
  householdId: string,
) {
  const keepSource = req.nextUrl.searchParams.get("keepSource") === "1";
  const cascadeLoan = req.nextUrl.searchParams.get("cascadeLoan") === "1";
  const loanAccountId = plan.accountId;

  const loanAccount = loanAccountId
    ? await prisma.account.findUnique({ where: { id: loanAccountId }, select: { id: true, name: true, kind: true, householdId: true, balance: true } })
    : null;

  // No linked loan: account missing, or balance settled/zeroed (shell). Only
  // the stale plan rows are removed; the account and all records stay put.
  // 「仅删除计划任务」走同一分支：不判在贷、不动账户与记录。
  const loanLinked = !keepSource && !!loanAccount && Math.abs(Number(loanAccount.balance ?? 0)) > ACTIVE_LIABILITY_EPSILON;
  if (!loanLinked) {
    const siblingPlans = await prisma.regularInvestPlan.findMany({
      where: { accountId: loanAccountId, fundCode: "loan_repayment" },
      select: { id: true },
    });
    const stalePlanIds = Array.from(new Set([plan.id, ...siblingPlans.map((item) => item.id)]));
    await prisma.$transaction(async (tx) => {
      await tx.txRecord.updateMany({
        where: { regularInvestPlanId: { in: stalePlanIds } },
        data: { regularInvestPlanId: null },
      });
      await tx.regularInvestPlan.deleteMany({ where: { id: { in: stalePlanIds } } });
    });
    revalidateAfterTxChange();
    return NextResponse.json({ ok: true, keepSource, deletedLoan: false, affectedPlanIds: stalePlanIds });
  }

  if (loanAccount!.householdId && loanAccount!.householdId !== householdId) {
    return NextResponse.json({ ok: false, code: "LOAN_NOT_IN_HOUSEHOLD", error: "关联的贷款不属于当前账簿" }, { status: 403 });
  }
  if (!cascadeLoan) {
    // Safety net for callers that did not pass the confirmed cascade flag.
    return NextResponse.json({
      ok: false,
      code: "LOAN_STILL_EXISTS",
      needLoanCascade: true,
      loanName: loanAccount!.name,
      error: "该计划任务仍关联着贷款，删除会同时删除贷款和还款表（还款记录不会删）",
    }, { status: 409 });
  }

  // Collect the loan's repayment plans and referencing records before the
  // cascade so kept records can be detached and peers recalculated.
  const loanPlans = await prisma.regularInvestPlan.findMany({
    where: { accountId: loanAccountId, fundCode: "loan_repayment" },
    select: { id: true },
  });
  const loanPlanIds = loanPlans.map((item) => item.id);
  const referencingRecords = await prisma.txRecord.findMany({
    where: { OR: [{ accountId: loanAccountId }, { toAccountId: loanAccountId }] },
    select: { accountId: true, toAccountId: true },
  });
  // Peer accounts whose balance can change: the cash side of the loan's own
  // records (borrow disbursement etc.) that get hard-deleted below.
  const peerAccountIds = new Set<string>();
  for (const row of referencingRecords) {
    if (row.accountId === loanAccountId && row.toAccountId) peerAccountIds.add(row.toAccountId);
  }

  await prisma.$transaction(async (tx) => {
    // 1. Detach kept repayment records from the loan's plans (soft reference,
    //    cleared the same way as the ordinary plan-delete flow).
    if (loanPlanIds.length > 0) {
      await tx.txRecord.updateMany({
        where: { regularInvestPlanId: { in: loanPlanIds } },
        data: { regularInvestPlanId: null },
      });
    }
    // 2. Repayment transfers survive: clear their toAccountId reference (the
    //    FK is NO ACTION, so the column must be nulled before the account
    //    goes away). toAccountName keeps the display snapshot.
    await tx.txRecord.updateMany({
      where: { toAccountId: loanAccountId },
      data: { toAccountId: null },
    });
    // 3. Delete the loan-side records (borrow/bills/interest = the loan and
    //    its repayment schedule artifacts). Records already soft-deleted by
    //    the user are removed too, matching the settings account deletion.
    await tx.txRecord.deleteMany({ where: { accountId: loanAccountId } });
    // 4. Detach references that have no cascade rule before deleting the account.
    await tx.regularInvestPlan.updateMany({
      where: { cashAccountId: loanAccountId },
      data: { cashAccountId: null },
    });
    await tx.propertyAsset.updateMany({
      where: { mortgageLoanAccountId: loanAccountId },
      data: { mortgageLoanAccountId: null },
    });
    // 5. Derived data that is no longer meaningful (same set as the settings
    //    account deletion).
    await tx.accountAlias.deleteMany({ where: { accountId: loanAccountId } });
    await tx.creditCardCycle.deleteMany({ where: { accountId: loanAccountId } });
    await tx.fundHolding.deleteMany({ where: { accountId: loanAccountId } });
    await tx.preciousMetalHolding.deleteMany({ where: { accountId: loanAccountId } });
    // 6. Delete the loan account; its repayment plans (bill + auto-debit) and
    //    LoanRateAdjustments cascade with it.
    await tx.account.delete({ where: { id: loanAccountId } });
  });

  for (const peerId of peerAccountIds) {
    await recalcAndSaveAccountBalance(peerId).catch(() => {});
  }
  revalidateAfterTxChange();
  revalidateAfterSettingsChange();
  return NextResponse.json({
    ok: true,
    deletedLoan: true,
    affectedPlanIds: Array.from(new Set([plan.id, ...loanPlanIds])),
  });
}
