/**
 * API: /api/v1/bill/credit-limit-rules
 *
 * Manages the credit-limit change history of a credit card
 * (CreditCardCreditLimit). Each row is a limit effective from a date;
 * Account.creditLimit is only a derived cache of the active row.
 *
 * GET    ?accountId=<id>
 * POST   { accountId, effectiveDate: "YYYY-MM-DD", creditLimit: number | null }
 * PUT    { accountId, originalEffectiveDate, effectiveDate, creditLimit }
 * DELETE { accountId, ruleId?, effectiveDate? }
 *
 * The earliest baseline row (1900-01-01) keeps its effective date and cannot
 * be deleted, but its amount can be edited. Every response returns
 * `{ ok: true, data: { rules } }` with the refreshed list ascending.
 */
import { AccountKind } from "@prisma/client";
import { NextResponse } from "next/server";

import { prisma } from "@/lib/db/prisma";
import { CREDIT_CARD_CREDIT_LIMIT_INITIAL_DATE_YMD, type CreditLimitRuleView } from "@/lib/credit/credit-limit-rules";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { getHouseholdTimeZone } from "@/lib/server/household-preferences";
import {
  normalizeCreditLimitAmount,
  reconcileCreditCardCreditLimitRulesFromAccount,
  recordCreditCardCreditLimitChange,
  syncCreditCardCreditLimitsFromRules,
} from "@/lib/server/credit-card-credit-limit-rules";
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

async function resolveCreditAccount(householdId: string, accountId: string) {
  const account = await prisma.account.findFirst({
    where: { id: accountId, householdId, kind: AccountKind.bank_credit },
    select: {
      id: true,
      householdId: true,
      cardRole: true,
      creditBillMode: true,
      creditLimit: true,
    },
  });
  if (!account) return null;
  if (account.cardRole === "supplementary" || account.creditBillMode === "supplementary") return null;
  return account;
}

type CreditLimitRow = {
  id: string;
  accountId: string;
  effectiveDate: Date;
  creditLimit: { toString(): string } | null;
  createdAt: Date;
  updatedAt: Date;
};

function serializeRules(rows: CreditLimitRow[]): CreditLimitRuleView[] {
  return rows
    .slice()
    .sort((a, b) =>
      a.effectiveDate.getTime() - b.effectiveDate.getTime() ||
      a.createdAt.getTime() - b.createdAt.getTime() ||
      a.id.localeCompare(b.id),
    )
    .map((row) => ({
      id: row.id,
      accountId: row.accountId,
      effectiveDate: row.effectiveDate.toISOString().slice(0, 10),
      creditLimit: row.creditLimit == null ? null : Number(row.creditLimit),
      isInitial: row.effectiveDate.toISOString().slice(0, 10) === CREDIT_CARD_CREDIT_LIMIT_INITIAL_DATE_YMD,
    }));
}

async function loadRuleRows(accountId: string): Promise<CreditLimitRow[]> {
  return prisma.creditCardCreditLimit.findMany({
    where: { accountId },
    select: {
      id: true,
      accountId: true,
      effectiveDate: true,
      creditLimit: true,
      createdAt: true,
      updatedAt: true,
    },
    orderBy: [{ effectiveDate: "asc" }, { createdAt: "asc" }, { id: "asc" }],
  });
}

async function listRules(accountId: string) {
  return { rules: serializeRules(await loadRuleRows(accountId)) };
}

export async function GET(req: Request) {
  try {
    const { householdId } = await getHouseholdScope();
    const accountId = (new URL(req.url).searchParams.get("accountId") ?? "").trim();
    if (!accountId) {
      return NextResponse.json({ ok: false, code: "MISSING_ACCOUNT_ID", error: "缺少账户" }, { status: 400 });
    }
    const account = await resolveCreditAccount(householdId, accountId);
    if (!account) {
      return NextResponse.json({ ok: false, code: "CREDIT_ACCOUNT_NOT_FOUND", error: "信用卡账户不存在" }, { status: 404 });
    }
    await prisma.$transaction((tx) =>
      reconcileCreditCardCreditLimitRulesFromAccount(tx, { accountId: account.id }),
    );
    return NextResponse.json({ ok: true, data: await listRules(account.id) });
  } catch (error) {
    console.error("GET /api/v1/bill/credit-limit-rules error:", error);
    return NextResponse.json(
      { ok: false, code: "INTERNAL_ERROR", error: error instanceof Error ? error.message : "读取额度记录失败" },
      { status: 500 },
    );
  }
}

export async function POST(req: Request) {
  try {
    const { householdId } = await getHouseholdScope();
    const body = await req.json().catch(() => null) as Record<string, unknown> | null;
    const accountId = String(body?.accountId ?? "").trim();
    const effectiveDate = parseDateOnly(body?.effectiveDate);
    const creditLimit = normalizeCreditLimitAmount(body?.creditLimit as string | number | null | undefined);
    if (!accountId) {
      return NextResponse.json({ ok: false, code: "MISSING_ACCOUNT_ID", error: "缺少账户" }, { status: 400 });
    }
    if (!effectiveDate) {
      return NextResponse.json({ ok: false, code: "INVALID_EFFECTIVE_DATE", error: "生效日期格式不正确" }, { status: 400 });
    }
    if (creditLimit === undefined) {
      return NextResponse.json({ ok: false, code: "INVALID_CREDIT_LIMIT", error: "额度应为 0 及以上的数字" }, { status: 400 });
    }
    const account = await resolveCreditAccount(householdId, accountId);
    if (!account) {
      return NextResponse.json({ ok: false, code: "CREDIT_ACCOUNT_NOT_FOUND", error: "信用卡账户不存在" }, { status: 404 });
    }

    await prisma.$transaction(async (tx) => {
      await reconcileCreditCardCreditLimitRulesFromAccount(tx, { accountId: account.id });
      await recordCreditCardCreditLimitChange(tx, {
        accountIds: [account.id],
        effectiveDate,
        creditLimit,
      });
      await syncCreditCardCreditLimitsFromRules(tx, { accountIds: [account.id] });
    });
    revalidateAfterSettingsChange();
    return NextResponse.json({ ok: true, data: await listRules(account.id) });
  } catch (error) {
    console.error("POST /api/v1/bill/credit-limit-rules error:", error);
    return NextResponse.json(
      { ok: false, code: "INTERNAL_ERROR", error: error instanceof Error ? error.message : "保存额度记录失败" },
      { status: 500 },
    );
  }
}

export async function PUT(req: Request) {
  try {
    const { householdId } = await getHouseholdScope();
    const body = await req.json().catch(() => null) as Record<string, unknown> | null;
    const accountId = String(body?.accountId ?? "").trim();
    const originalEffectiveDate = parseDateOnly(body?.originalEffectiveDate);
    const effectiveDate = parseDateOnly(body?.effectiveDate);
    const creditLimit = normalizeCreditLimitAmount(body?.creditLimit as string | number | null | undefined);
    if (!accountId) {
      return NextResponse.json({ ok: false, code: "MISSING_ACCOUNT_ID", error: "缺少账户" }, { status: 400 });
    }
    if (!originalEffectiveDate || !effectiveDate) {
      return NextResponse.json({ ok: false, code: "INVALID_EFFECTIVE_DATE", error: "生效日期格式不正确" }, { status: 400 });
    }
    if (creditLimit === undefined) {
      return NextResponse.json({ ok: false, code: "INVALID_CREDIT_LIMIT", error: "额度应为 0 及以上的数字" }, { status: 400 });
    }
    const account = await resolveCreditAccount(householdId, accountId);
    if (!account) {
      return NextResponse.json({ ok: false, code: "CREDIT_ACCOUNT_NOT_FOUND", error: "信用卡账户不存在" }, { status: 404 });
    }
    const moving = originalEffectiveDate.getTime() !== effectiveDate.getTime();
    const timeZone = await getHouseholdTimeZone(householdId);

    await prisma.$transaction(async (tx) => {
      await reconcileCreditCardCreditLimitRulesFromAccount(tx, { accountId: account.id });
      if (moving) {
        const initialRow = await tx.creditCardCreditLimit.findFirst({
          where: { accountId: account.id },
          orderBy: [{ effectiveDate: "asc" }, { createdAt: "asc" }, { id: "asc" }],
          select: { effectiveDate: true },
        });
        if (initialRow && sameDateOnly(initialRow.effectiveDate, originalEffectiveDate)) {
          throw new InitialRuleMoveError();
        }
        const target = await tx.creditCardCreditLimit.findFirst({
          where: { accountId: account.id, effectiveDate },
          select: { id: true },
        });
        if (target) throw new EffectiveDateConflictError();
        await tx.creditCardCreditLimit.deleteMany({
          where: { accountId: account.id, effectiveDate: originalEffectiveDate },
        });
      }
      await recordCreditCardCreditLimitChange(tx, {
        accountIds: [account.id],
        effectiveDate,
        creditLimit,
        timeZone,
      });
      await syncCreditCardCreditLimitsFromRules(tx, { accountIds: [account.id] });
    });
    revalidateAfterSettingsChange();
    return NextResponse.json({ ok: true, data: await listRules(account.id) });
  } catch (error) {
    if (error instanceof InitialRuleMoveError) {
      return NextResponse.json(
        { ok: false, code: "INITIAL_RULE_NOT_MOVABLE", error: "初始额度记录不可修改生效日期，后续调整请新增一条记录" },
        { status: 400 },
      );
    }
    if (error instanceof EffectiveDateConflictError) {
      return NextResponse.json(
        { ok: false, code: "EFFECTIVE_DATE_CONFLICT", error: "该生效日期已存在额度记录，请直接编辑那一条" },
        { status: 409 },
      );
    }
    console.error("PUT /api/v1/bill/credit-limit-rules error:", error);
    return NextResponse.json(
      { ok: false, code: "INTERNAL_ERROR", error: error instanceof Error ? error.message : "更新额度记录失败" },
      { status: 500 },
    );
  }
}

export async function DELETE(req: Request) {
  try {
    const { householdId } = await getHouseholdScope();
    const body = await req.json().catch(() => null) as Record<string, unknown> | null;
    const accountId = String(body?.accountId ?? "").trim();
    const ruleId = String(body?.ruleId ?? "").trim();
    const effectiveDate = parseDateOnly(body?.effectiveDate);
    if (!accountId) {
      return NextResponse.json({ ok: false, code: "MISSING_ACCOUNT_ID", error: "缺少账户" }, { status: 400 });
    }
    if (!ruleId && !effectiveDate) {
      return NextResponse.json({ ok: false, code: "INVALID_EFFECTIVE_DATE", error: "生效日期格式不正确" }, { status: 400 });
    }
    const account = await resolveCreditAccount(householdId, accountId);
    if (!account) {
      return NextResponse.json({ ok: false, code: "CREDIT_ACCOUNT_NOT_FOUND", error: "信用卡账户不存在" }, { status: 404 });
    }

    await prisma.$transaction((tx) =>
      reconcileCreditCardCreditLimitRulesFromAccount(tx, { accountId: account.id }),
    );
    const markedRules = serializeRules(await loadRuleRows(account.id));
    if (ruleId) {
      const target = markedRules.find((rule) => rule.id === ruleId);
      if (!target) {
        return NextResponse.json({ ok: false, code: "RULE_NOT_FOUND", error: "额度记录不存在" }, { status: 404 });
      }
      if (target.isInitial) {
        return NextResponse.json({ ok: false, code: "INITIAL_RULE_NOT_DELETABLE", error: "初始额度记录不可删除" }, { status: 400 });
      }
      await prisma.$transaction(async (tx) => {
        await tx.creditCardCreditLimit.delete({ where: { id: ruleId } });
        const remaining = await tx.creditCardCreditLimit.count({ where: { accountId: account.id } });
        if (remaining === 0) {
          // 原本没有额度基线的卡：删掉最后一条后应回到「无额度」，而不是停在旧值。
          await tx.account.update({ where: { id: account.id }, data: { creditLimit: null } });
        } else {
          await syncCreditCardCreditLimitsFromRules(tx, { accountIds: [account.id] });
        }
      });
    } else {
      const targetDate = effectiveDate!.toISOString().slice(0, 10);
      const targets = markedRules.filter((rule) => rule.effectiveDate === targetDate);
      const deletableIds = targets.filter((rule) => !rule.isInitial).map((rule) => rule.id).filter((id): id is string => Boolean(id));
      if (targets.length > 0 && deletableIds.length === 0) {
        return NextResponse.json({ ok: false, code: "INITIAL_RULE_NOT_DELETABLE", error: "初始额度记录不可删除" }, { status: 400 });
      }
      if (deletableIds.length > 0) {
        await prisma.$transaction(async (tx) => {
          await tx.creditCardCreditLimit.deleteMany({ where: { id: { in: deletableIds } } });
          const remaining = await tx.creditCardCreditLimit.count({ where: { accountId: account.id } });
          if (remaining === 0) {
            await tx.account.update({ where: { id: account.id }, data: { creditLimit: null } });
          } else {
            await syncCreditCardCreditLimitsFromRules(tx, { accountIds: [account.id] });
          }
        });
      }
    }
    revalidateAfterSettingsChange();
    return NextResponse.json({ ok: true, data: await listRules(account.id) });
  } catch (error) {
    console.error("DELETE /api/v1/bill/credit-limit-rules error:", error);
    return NextResponse.json(
      { ok: false, code: "INTERNAL_ERROR", error: error instanceof Error ? error.message : "删除额度记录失败" },
      { status: 500 },
    );
  }
}
