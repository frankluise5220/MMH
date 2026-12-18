/**
 * API: /api/v1/bill/billing-day-rules
 *
 * Manages the billing-day history of a credit-card bill (CreditCardBillingDay).
 * 合并账单组 / 附属卡并入主卡时整张账单共用一份历史：规则只存在账单主账户
 * （billAccountIds[0]）上，不再按每张卡各存/各显示一条；成员账户的
 * billingDay / 还款日由 syncCreditCardBillingDaysFromRules 从这份规则同步。
 * Every mutation invalidates the persisted credit-card cycle cache so the bill
 * view recomputes from the new rules.
 *
 * POST   { accountId, effectiveDate: "YYYY-MM-DD", billingDay: 1-31 | "month_end" }
 *        Upsert one rule (create, or overwrite the billing day of an
 *        existing effective date).
 * PUT    { accountId, originalEffectiveDate, effectiveDate, billingDay }
 *        Move/change a rule atomically. Rejects when the target date is
 *        already taken by another rule.
 * DELETE { accountId, ruleId?, effectiveDate? }
 *        Remove one rule by id when supplied; date fallback leaves the single
 *        immutable initial row in place.
 * PATCH  { accountId, billingDayTxPeriod?, repaymentDayMode?,
 *          repaymentDay?, repaymentOffsetDays? }
 *        Updates account-level statement settings.
 *
 * Every response returns `{ ok: true, data: { rules } }` with the refreshed
 * rule list (ascending, with each row id and one `isInitial` row).
 */
import { AccountKind, type CreditBillingDayTxPeriod, type Prisma } from "@prisma/client";
import { NextResponse } from "next/server";

import { prisma } from "@/lib/db/prisma";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { getHouseholdTimeZone } from "@/lib/server/household-preferences";
import {
  getCreditBillAccountIds,
  normalizeCreditBillingDayTxPeriod,
} from "@/lib/server/credit-card-institution-settings";
import {
  CREDIT_CARD_MAX_REPAYMENT_OFFSET_DAYS,
  CREDIT_CARD_MONTH_END_BILLING_DAY,
} from "@/lib/credit/billing";
import { markInitialBillingDayRules } from "@/lib/credit/billing-day-rules";
import { invalidateCreditCardCycleCacheForAccountIds } from "@/lib/server/credit-card-cycle-cache";
import {
  loadCreditCardBillingRuleState,
  reconcileCreditCardBillingDayRulesFromAccounts,
  recordCreditCardBillingDayChange,
  syncCreditCardBillingDaysFromRules,
} from "@/lib/server/credit-card-billing-day-rules";
import { revalidateAfterSettingsChange } from "@/lib/server/revalidate";

export const runtime = "nodejs";

class EffectiveDateConflictError extends Error {}
class InitialRuleMoveError extends Error {}

function sameDateOnly(a: Date, b: Date) {
  return a.toISOString().slice(0, 10) === b.toISOString().slice(0, 10);
}

function parseDateOnly(value: unknown): Date | null {
  const raw = String(value ?? "").trim();
  const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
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

function parseBillingDay(value: unknown): number | null {
  const raw = String(value ?? "").trim().toLowerCase();
  if (raw === "month_end" || raw === "last_day" || raw === "end_of_month") {
    return CREDIT_CARD_MONTH_END_BILLING_DAY;
  }
  const day = Number(value);
  return Number.isInteger(day) && day >= 1 && day <= 31 ? day : null;
}

function parseRepaymentOffsetDays(value: unknown) {
  if (value === undefined) return undefined;
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const days = Number(raw);
  return Number.isInteger(days) && days >= 0 && days <= CREDIT_CARD_MAX_REPAYMENT_OFFSET_DAYS
    ? days
    : undefined;
}

/** 记录级的固定还款日（1-31）：空/null 表示这条记录不覆盖还款日。 */
function parseRuleRepaymentDay(value: unknown) {
  if (value === undefined) return undefined;
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const day = Number(raw);
  return Number.isInteger(day) && day >= 1 && day <= 31 ? day : undefined;
}

type RuleRepaymentInput =
  | { ok: true; repaymentDay: number | null | undefined; repaymentOffsetDays: number | null | undefined }
  | { ok: false; error: string };

/** 一条记录同时只有一个还款日口径：固定日 或 账单日后 N 天。 */
function resolveRuleRepaymentInput(body: Record<string, unknown> | null): RuleRepaymentInput {
  const repaymentDay = parseRuleRepaymentDay(body?.repaymentDay);
  const repaymentOffsetDays = parseRepaymentOffsetDays(body?.repaymentOffsetDays);
  if (repaymentDay === undefined) return { ok: false, error: "还款日应为 1-31 的整数" };
  if (repaymentOffsetDays === undefined) {
    return { ok: false, error: `账单日后天数应为 0-${CREDIT_CARD_MAX_REPAYMENT_OFFSET_DAYS} 之间的整数` };
  }
  if (repaymentDay != null && repaymentOffsetDays != null) {
    return { ok: false, error: "还款日与「账单日后天数」只能填一个" };
  }
  return { ok: true, repaymentDay, repaymentOffsetDays };
}

function normalizeRepaymentDayMode(value: unknown, fallbackOffsetDays?: number | null) {
  const raw = String(value ?? "").trim();
  if (raw === "offset") return "offset";
  if (raw === "fixed") return "fixed";
  return fallbackOffsetDays != null ? "offset" : "fixed";
}

async function resolveBillGroup(householdId: string, accountId: string) {
  const account = await prisma.account.findFirst({
    where: { id: accountId, householdId, kind: AccountKind.bank_credit },
    select: {
      id: true,
      householdId: true,
      institutionId: true,
      groupId: true,
      kind: true,
      creditBillMode: true,
      cardRole: true,
      primaryCardId: true,
      billingDay: true,
      repaymentDay: true,
      repaymentOffsetDays: true,
      billingDayTxPeriod: true,
    },
  });
  if (!account) return null;
  const billAccountIds = await getCreditBillAccountIds(prisma, account);
  const storageAccountId = billAccountIds[0] ?? account.id;
  return { account, billAccountIds, storageAccountId };
}

type RuleRow = {
  id: string;
  accountId: string;
  effectiveDate: Date;
  billingDay: number;
  repaymentDay: number | null;
  repaymentOffsetDays: number | null;
  createdAt: Date;
  updatedAt: Date;
};

function sortRuleRows(rows: RuleRow[]) {
  return rows.slice().sort((a, b) =>
    a.effectiveDate.getTime() - b.effectiveDate.getTime() ||
    a.createdAt.getTime() - b.createdAt.getTime() ||
    a.id.localeCompare(b.id),
  );
}

function serializeRules(rows: RuleRow[]) {
  return markInitialBillingDayRules(
    sortRuleRows(rows)
      .map((row) => ({
        id: row.id,
        accountId: row.accountId,
        effectiveDate: row.effectiveDate.toISOString().slice(0, 10),
        billingDay: row.billingDay,
        repaymentDay: row.repaymentDay,
        repaymentOffsetDays: row.repaymentOffsetDays,
      })),
  );
}

async function loadRuleRows(storageAccountId: string): Promise<RuleRow[]> {
  const rows = await prisma.creditCardBillingDay.findMany({
    where: { accountId: storageAccountId },
    select: {
      id: true,
      accountId: true,
      effectiveDate: true,
      billingDay: true,
      repaymentDay: true,
      repaymentOffsetDays: true,
      createdAt: true,
      updatedAt: true,
    },
    orderBy: [{ effectiveDate: "asc" }, { createdAt: "asc" }, { id: "asc" }],
  });
  return rows;
}

async function listRules(storageAccountId: string): Promise<{ rules: ReturnType<typeof serializeRules> }> {
  return { rules: serializeRules(await loadRuleRows(storageAccountId)) };
}

/**
 * GET ?accountId=<id>
 *        Read the billing-day rule history of the account's bill group
 *        (used by the shared 账单日设置 dialog outside the bill page).
 */
export async function GET(req: Request) {
  try {
    const { householdId } = await getHouseholdScope();
    const accountId = (new URL(req.url).searchParams.get("accountId") ?? "").trim();
    if (!accountId) {
      return NextResponse.json({ ok: false, code: "MISSING_ACCOUNT_ID", error: "缺少账户" }, { status: 400 });
    }

    const group = await resolveBillGroup(householdId, accountId);
    if (!group) {
      return NextResponse.json({ ok: false, code: "CREDIT_ACCOUNT_NOT_FOUND", error: "信用卡账户不存在" }, { status: 404 });
    }

    await prisma.$transaction((tx) =>
      reconcileCreditCardBillingDayRulesFromAccounts(tx, {
        householdId,
        accountIds: group.billAccountIds,
      }),
    );
    return NextResponse.json({ ok: true, data: await listRules(group.storageAccountId) });
  } catch (error) {
    console.error("GET /api/v1/bill/billing-day-rules error:", error);
    return NextResponse.json({ ok: false, code: "INTERNAL_ERROR", error: error instanceof Error ? error.message : "读取账单日记录失败" }, { status: 500 });
  }
}

export async function POST(req: Request) {
  try {
    const { householdId } = await getHouseholdScope();
    const body = await req.json().catch(() => null) as Record<string, unknown> | null;
    const accountId = String(body?.accountId ?? "").trim();
    const effectiveDate = parseDateOnly(body?.effectiveDate);
    const billingDay = parseBillingDay(body?.billingDay);
    if (!accountId) return NextResponse.json({ ok: false, code: "MISSING_ACCOUNT_ID", error: "缺少账户" }, { status: 400 });
    if (!effectiveDate) return NextResponse.json({ ok: false, code: "INVALID_EFFECTIVE_DATE", error: "生效日期格式不正确" }, { status: 400 });
    if (!billingDay) return NextResponse.json({ ok: false, code: "INVALID_BILLING_DAY", error: "账单日应为 1-31 的整数（31 表示月底）" }, { status: 400 });
    const repayment = resolveRuleRepaymentInput(body);
    if (!repayment.ok) {
      return NextResponse.json({ ok: false, code: "INVALID_REPAYMENT_DAY", error: repayment.error }, { status: 400 });
    }

    const group = await resolveBillGroup(householdId, accountId);
    if (!group) return NextResponse.json({ ok: false, code: "CREDIT_ACCOUNT_NOT_FOUND", error: "信用卡账户不存在" }, { status: 404 });

    await prisma.$transaction(async (tx) => {
      await reconcileCreditCardBillingDayRulesFromAccounts(tx, {
        householdId,
        accountIds: group.billAccountIds,
      });
      await recordCreditCardBillingDayChange(tx, {
        accountIds: [group.storageAccountId],
        effectiveDate,
        billingDay,
        repaymentDay: repayment.repaymentDay,
        repaymentOffsetDays: repayment.repaymentOffsetDays,
      });
      await syncCreditCardBillingDaysFromRules(tx, {
        accountIds: group.billAccountIds,
      });
    });
    await invalidateCreditCardCycleCacheForAccountIds(group.billAccountIds, { deleteManualCycles: false });
    revalidateAfterSettingsChange();
    return NextResponse.json({ ok: true, data: await listRules(group.storageAccountId) });
  } catch (error) {
    console.error("POST /api/v1/bill/billing-day-rules error:", error);
    return NextResponse.json({ ok: false, code: "INTERNAL_ERROR", error: error instanceof Error ? error.message : "保存账单日记录失败" }, { status: 500 });
  }
}

export async function PUT(req: Request) {
  try {
    const { householdId } = await getHouseholdScope();
    const body = await req.json().catch(() => null) as Record<string, unknown> | null;
    const accountId = String(body?.accountId ?? "").trim();
    const originalEffectiveDate = parseDateOnly(body?.originalEffectiveDate);
    const effectiveDate = parseDateOnly(body?.effectiveDate);
    const billingDay = parseBillingDay(body?.billingDay);
    if (!accountId) return NextResponse.json({ ok: false, code: "MISSING_ACCOUNT_ID", error: "缺少账户" }, { status: 400 });
    if (!originalEffectiveDate || !effectiveDate) return NextResponse.json({ ok: false, code: "INVALID_EFFECTIVE_DATE", error: "生效日期格式不正确" }, { status: 400 });
    if (!billingDay) return NextResponse.json({ ok: false, code: "INVALID_BILLING_DAY", error: "账单日应为 1-31 的整数（31 表示月底）" }, { status: 400 });
    const repayment = resolveRuleRepaymentInput(body);
    if (!repayment.ok) {
      return NextResponse.json({ ok: false, code: "INVALID_REPAYMENT_DAY", error: repayment.error }, { status: 400 });
    }

    const group = await resolveBillGroup(householdId, accountId);
    if (!group) return NextResponse.json({ ok: false, code: "CREDIT_ACCOUNT_NOT_FOUND", error: "信用卡账户不存在" }, { status: 404 });

    const moving = originalEffectiveDate.getTime() !== effectiveDate.getTime();

    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await reconcileCreditCardBillingDayRulesFromAccounts(tx, {
        householdId,
        accountIds: group.billAccountIds,
      });
      if (moving) {
        const initialRow = await tx.creditCardBillingDay.findFirst({
          where: { accountId: group.storageAccountId },
          orderBy: [{ effectiveDate: "asc" }, { createdAt: "asc" }, { id: "asc" }],
          select: { effectiveDate: true },
        });
        if (initialRow && sameDateOnly(initialRow.effectiveDate, originalEffectiveDate)) {
          throw new InitialRuleMoveError();
        }
        const target = await tx.creditCardBillingDay.findFirst({
          where: { accountId: group.storageAccountId, effectiveDate },
          select: { id: true },
        });
        if (target) {
          throw new EffectiveDateConflictError();
        }
      }
      if (moving) {
        await tx.creditCardBillingDay.deleteMany({
          where: { accountId: group.storageAccountId, effectiveDate: originalEffectiveDate },
        });
      }
      await recordCreditCardBillingDayChange(tx, {
        accountIds: [group.storageAccountId],
        effectiveDate,
        billingDay,
        repaymentDay: repayment.repaymentDay,
        repaymentOffsetDays: repayment.repaymentOffsetDays,
      });
      await syncCreditCardBillingDaysFromRules(tx, {
        accountIds: group.billAccountIds,
      });
    });
    await invalidateCreditCardCycleCacheForAccountIds(group.billAccountIds, { deleteManualCycles: false });
    revalidateAfterSettingsChange();
    return NextResponse.json({ ok: true, data: await listRules(group.storageAccountId) });
  } catch (error) {
    if (error instanceof InitialRuleMoveError) {
      return NextResponse.json({ ok: false, code: "INITIAL_RULE_NOT_MOVABLE", error: "初始账单日记录不可修改生效日期，后续变更请新增一条记录" }, { status: 400 });
    }
    if (error instanceof EffectiveDateConflictError) {
      return NextResponse.json({ ok: false, code: "EFFECTIVE_DATE_CONFLICT", error: "该生效日期已存在账单日记录，请直接编辑那一条" }, { status: 409 });
    }
    console.error("PUT /api/v1/bill/billing-day-rules error:", error);
    return NextResponse.json({ ok: false, code: "INTERNAL_ERROR", error: error instanceof Error ? error.message : "更新账单日记录失败" }, { status: 500 });
  }
}

export async function DELETE(req: Request) {
  try {
    const { householdId } = await getHouseholdScope();
    const body = await req.json().catch(() => null) as Record<string, unknown> | null;
    const accountId = String(body?.accountId ?? "").trim();
    const ruleId = String(body?.ruleId ?? "").trim();
    const effectiveDate = parseDateOnly(body?.effectiveDate);
    if (!accountId) return NextResponse.json({ ok: false, code: "MISSING_ACCOUNT_ID", error: "缺少账户" }, { status: 400 });
    if (!ruleId && !effectiveDate) return NextResponse.json({ ok: false, code: "INVALID_EFFECTIVE_DATE", error: "生效日期格式不正确" }, { status: 400 });

    const group = await resolveBillGroup(householdId, accountId);
    if (!group) return NextResponse.json({ ok: false, code: "CREDIT_ACCOUNT_NOT_FOUND", error: "信用卡账户不存在" }, { status: 404 });

    await prisma.$transaction((tx) =>
      reconcileCreditCardBillingDayRulesFromAccounts(tx, {
        householdId,
        accountIds: group.billAccountIds,
      }),
    );
    const markedRules = serializeRules(await loadRuleRows(group.storageAccountId));
    if (ruleId) {
      const target = markedRules.find((rule) => rule.id === ruleId);
      if (!target) return NextResponse.json({ ok: false, code: "RULE_NOT_FOUND", error: "账单日记录不存在" }, { status: 404 });
      if (target.isInitial) {
        return NextResponse.json({ ok: false, code: "INITIAL_RULE_NOT_DELETABLE", error: "初始账单日记录不可删除" }, { status: 400 });
      }
      await prisma.$transaction(async (tx) => {
        await tx.creditCardBillingDay.delete({ where: { id: ruleId } });
        await syncCreditCardBillingDaysFromRules(tx, {
          accountIds: group.billAccountIds,
        });
      });
    } else {
      const targetDate = effectiveDate!.toISOString().slice(0, 10);
      const targets = markedRules.filter((rule) => rule.effectiveDate === targetDate);
      const deletableIds = targets.filter((rule) => !rule.isInitial).map((rule) => rule.id);
      if (targets.length > 0 && deletableIds.length === 0) {
        return NextResponse.json({ ok: false, code: "INITIAL_RULE_NOT_DELETABLE", error: "初始账单日记录不可删除" }, { status: 400 });
      }
      if (deletableIds.length > 0) {
        await prisma.$transaction(async (tx) => {
          await tx.creditCardBillingDay.deleteMany({
            where: { id: { in: deletableIds } },
          });
          await syncCreditCardBillingDaysFromRules(tx, {
            accountIds: group.billAccountIds,
          });
        });
      }
    }

    await invalidateCreditCardCycleCacheForAccountIds(group.billAccountIds, { deleteManualCycles: false });
    revalidateAfterSettingsChange();
    return NextResponse.json({ ok: true, data: await listRules(group.storageAccountId) });
  } catch (error) {
    console.error("DELETE /api/v1/bill/billing-day-rules error:", error);
    return NextResponse.json({ ok: false, code: "INTERNAL_ERROR", error: error instanceof Error ? error.message : "删除账单日记录失败" }, { status: 500 });
  }
}

/**
 * PATCH — update the account-level statement settings:
 *   { accountId, billingDayTxPeriod?: "current" | "next",
 *     repaymentDayMode?: "fixed" | "offset", repaymentDay?: number | null,
 *     repaymentOffsetDays?: number | null }
 * These fields follow the bill group: a separate-bill card only changes itself,
 * while consolidated / supplementary cards share the group's settings. Other
 * independent cards at the same institution keep their own billing cycle.
 * Returns the effective saved values plus the affected account ids.
 */
export async function PATCH(req: Request) {
  try {
    const { householdId } = await getHouseholdScope();
    const body = await req.json().catch(() => null) as Record<string, unknown> | null;
    const accountId = String(body?.accountId ?? "").trim();
    if (!accountId) return NextResponse.json({ ok: false, code: "MISSING_ACCOUNT_ID", error: "缺少账户" }, { status: 400 });

    const group = await resolveBillGroup(householdId, accountId);
    if (!group) return NextResponse.json({ ok: false, code: "CREDIT_ACCOUNT_NOT_FOUND", error: "信用卡账户不存在" }, { status: 404 });
    const { account } = group;
    // 当前还款日只从规则表读（账户列仅为派生缓存）。
    await prisma.$transaction((tx) =>
      reconcileCreditCardBillingDayRulesFromAccounts(tx, {
        householdId,
        accountIds: group.billAccountIds,
      }),
    );
    const currentRule = await loadCreditCardBillingRuleState(prisma, group.storageAccountId);

    const data: { billingDayTxPeriod?: CreditBillingDayTxPeriod; repaymentDay?: number | null; repaymentOffsetDays?: number | null } = {};
    if (body?.billingDayTxPeriod !== undefined) {
      data.billingDayTxPeriod = normalizeCreditBillingDayTxPeriod(body.billingDayTxPeriod);
    }
    if (
      body?.repaymentDayMode !== undefined ||
      body?.repaymentDay !== undefined ||
      body?.repaymentOffsetDays !== undefined
    ) {
      const repaymentOffsetDays = body.repaymentOffsetDays !== undefined
        ? parseRepaymentOffsetDays(body.repaymentOffsetDays)
        : currentRule.repaymentOffsetDays;
      const repaymentDayMode = normalizeRepaymentDayMode(
        body.repaymentDayMode,
        body.repaymentOffsetDays !== undefined ? repaymentOffsetDays : currentRule.repaymentOffsetDays,
      );
      if (repaymentDayMode === "offset") {
        if (body.repaymentOffsetDays !== undefined && repaymentOffsetDays === undefined) {
          return NextResponse.json({ ok: false, code: "INVALID_REPAYMENT_OFFSET_DAYS", error: `还款日偏移天数应为 0-${CREDIT_CARD_MAX_REPAYMENT_OFFSET_DAYS} 之间的整数` }, { status: 400 });
        }
        if (repaymentOffsetDays == null) {
          return NextResponse.json({ ok: false, code: "INVALID_REPAYMENT_OFFSET_DAYS", error: `还款日偏移天数应为 0-${CREDIT_CARD_MAX_REPAYMENT_OFFSET_DAYS} 之间的整数` }, { status: 400 });
        }
        data.repaymentDay = null;
        data.repaymentOffsetDays = repaymentOffsetDays;
      } else {
        const raw = body.repaymentDay;
        if (raw === undefined) {
          data.repaymentDay = currentRule.repaymentDay;
        } else if (raw === null || String(raw).trim() === "") {
          data.repaymentDay = null;
        } else {
          const day = Number(raw);
          if (!Number.isInteger(day) || day < 1 || day > 31) {
            return NextResponse.json({ ok: false, code: "INVALID_REPAYMENT_DAY", error: "还款日应为 1-31 的整数" }, { status: 400 });
          }
          data.repaymentDay = day;
        }
        data.repaymentOffsetDays = null;
      }
    }
    if (Object.keys(data).length === 0) {
      return NextResponse.json({ ok: false, code: "NOTHING_TO_UPDATE", error: "没有需要保存的修改" }, { status: 400 });
    }

    // billingDayTxPeriod / repaymentDay are scoped to this bill group:
    // same-institution independent cards may keep different billing cycles.
    const targetWhere = {
      householdId: account.householdId,
      id: { in: group.billAccountIds },
      kind: AccountKind.bank_credit,
    };
    const repaymentRequested = data.repaymentDay !== undefined || data.repaymentOffsetDays !== undefined;
    let affectedIds: string[] = [account.id];

    await prisma.$transaction(async (tx) => {
      if (data.billingDayTxPeriod !== undefined) {
        await tx.account.updateMany({
          where: targetWhere,
          data: { billingDayTxPeriod: data.billingDayTxPeriod },
        });
        affectedIds = group.billAccountIds.length > 0 ? [...group.billAccountIds] : [account.id];
      }
      if (repaymentRequested) {
        const ruleBillingDay = currentRule.billingDay ?? account.billingDay;
        if (ruleBillingDay != null) {
          await recordCreditCardBillingDayChange(tx, {
            accountIds: group.billAccountIds,
            billingDay: ruleBillingDay,
            repaymentDay: data.repaymentDay,
            repaymentOffsetDays: data.repaymentOffsetDays,
            timeZone: await getHouseholdTimeZone(householdId),
          });
        }
        await syncCreditCardBillingDaysFromRules(tx, {
          accountIds: group.billAccountIds,
        });
        affectedIds = Array.from(new Set([...affectedIds, ...group.billAccountIds]));
      }
    });

    await invalidateCreditCardCycleCacheForAccountIds(affectedIds, { deleteManualCycles: false });
    revalidateAfterSettingsChange();
    const updated = await prisma.account.findUnique({
      where: { id: accountId },
      select: { billingDayTxPeriod: true },
    });
    const finalRule = await loadCreditCardBillingRuleState(prisma, group.storageAccountId);
    return NextResponse.json({
      ok: true,
      data: {
        billingDayTxPeriod: updated?.billingDayTxPeriod ?? account.billingDayTxPeriod,
        repaymentDay: finalRule.repaymentDay,
        repaymentOffsetDays: finalRule.repaymentOffsetDays,
        accountIds: affectedIds,
      },
    });
  } catch (error) {
    console.error("PATCH /api/v1/bill/billing-day-rules error:", error);
    return NextResponse.json({ ok: false, code: "INTERNAL_ERROR", error: error instanceof Error ? error.message : "保存账单设置失败" }, { status: 500 });
  }
}
