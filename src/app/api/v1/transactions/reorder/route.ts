/**
 * POST /api/v1/transactions/reorder
 *
 * Body:
 * - { accountId: string; entryId: string; direction: "up" | "down" }
 * - { accountId: string; entryId: string; targetEntryId: string; targetPosition?: "before" | "after" }
 * - { accountId: string; accountIds: string[]; entryId: string; targetEntryId: string; targetPosition?: "before" | "after" }
 * Response: { ok: true, changed: boolean, orderedEntryIds: string[] } | { ok: false, code, error }
 *
 * Reorders ordinary TxRecord rows within the same displayed local date for one
 * account detail view. It never moves balance anchors; those remain end-of-day
 * records for running balance calculation. Only the target day's rows are
 * loaded (padded date window + same-day wealth arrival links). Running
 * balances are rebased on the already-loaded client list.
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { compareDetailEntriesDesc } from "@/lib/detail-entry-order";
import {
  buildReorderDateWindowWhere,
  entryReorderDayKey,
  isReorderBalanceAnchor,
  normalizeSameDayOrders,
  reorderRowsWithinDay,
  rowWithLinkedInvestmentDisplayDate,
  sameDayUtcWindow,
} from "@/lib/entry-reorder";
import { loadEntryLinkedInvestmentDisplay } from "@/lib/server/entry-business-display";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { revalidateAfterEntryOrderChange } from "@/lib/server/revalidate";
import { txRecordAccountScopeWhere } from "@/lib/transaction-account-scope";

export const runtime = "nodejs";

class EntryOrderConflict extends Error {}

type Direction = "up" | "down";
type TargetPosition = "before" | "after";

type ReorderRow = {
  id: string;
  date: Date;
  postedAt: Date | null;
  createdAt: Date;
  dayOrder: number | null;
  reconciledAt: Date | null;
  amount: unknown;
  type: string;
  accountId: string | null;
  toAccountId: string | null;
  principalAmount: unknown;
  fundSubtype: string | null;
  source: string | null;
  toNote: string | null;
  fundArrivalDate: Date | null;
  fundArrivalAmount: unknown;
};

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => null) as {
      accountId?: unknown;
      entryId?: unknown;
      accountIds?: unknown;
      direction?: unknown;
      targetEntryId?: unknown;
      targetPosition?: unknown;
    } | null;
    const accountId = String(body?.accountId ?? "").trim();
    const entryId = String(body?.entryId ?? "").trim();
    const targetEntryId = String(body?.targetEntryId ?? "").trim();
    const targetPositionRaw = String(body?.targetPosition ?? "").trim();
    const targetPosition = (targetPositionRaw === "before" || targetPositionRaw === "after" ? targetPositionRaw : "") as TargetPosition | "";
    const direction = String(body?.direction ?? "").trim() as Direction;

    if (!accountId || !entryId || (!targetEntryId && direction !== "up" && direction !== "down")) {
      return NextResponse.json({ ok: false, code: "MISSING_PARAMS", error: "参数不完整" }, { status: 400 });
    }
    const accountIdsRaw = Array.isArray(body?.accountIds) ? body.accountIds : [];
    const scopeAccountIds = Array.from(new Set([
      accountId,
      ...accountIdsRaw.map((id) => String(id ?? "").trim()),
    ].filter(Boolean))).slice(0, 50);

    const { householdId } = await getHouseholdScope();
    const reorderRowSelect = {
      id: true,
      date: true,
      postedAt: true,
      createdAt: true,
      dayOrder: true,
      reconciledAt: true,
      amount: true,
      type: true,
      accountId: true,
      toAccountId: true,
      principalAmount: true,
      fundSubtype: true,
      source: true,
      toNote: true,
      fundArrivalDate: true,
      fundArrivalAmount: true,
    } as const;
    const scopeWhere = txRecordAccountScopeWhere(scopeAccountIds);
    const targetRows = await prisma.txRecord.findMany({
      where: {
        id: entryId,
        deletedAt: null,
        householdId,
        ...scopeWhere,
      },
      select: reorderRowSelect,
      take: 1,
    });
    const target = targetRows[0] ?? null;
    if (!target) {
      return NextResponse.json({ ok: false, code: "ENTRY_NOT_FOUND", error: "记录不存在" }, { status: 404 });
    }
    if (isReorderBalanceAnchor(target)) {
      return NextResponse.json({ ok: false, code: "BALANCE_ANCHOR_NOT_MOVABLE", error: "余额校准 / 对账锁定的记录固定在当天末尾，不能手动移动" }, { status: 400 });
    }

    // 赎回行的生效日是业务表的 arrivalDate：TxRecord 上的
    // fundSubtype / fundArrivalDate 为空（见 rowWithLinkedInvestmentDisplayDate）。
    const targetLinks = await loadEntryLinkedInvestmentDisplay([entryId], householdId);
    const targetDay = entryReorderDayKey(
      rowWithLinkedInvestmentDisplayDate(
        target,
        targetLinks.fund.get(target.id) ?? null,
        targetLinks.wealth.get(target.id) ?? null,
      ),
      accountId,
    );
    const { start: arrivalWindowStart, endExclusive: arrivalWindowEnd } = sameDayUtcWindow(targetDay);
    const [windowRows, wealthArrivalLinks, fundArrivalLinks] = await Promise.all([
      prisma.txRecord.findMany({
        where: {
          deletedAt: null,
          householdId,
          AND: [scopeWhere, buildReorderDateWindowWhere(targetDay)],
        },
        select: reorderRowSelect,
      }),
      prisma.entryBusinessLink.findMany({
        where: {
          householdId,
          deletedAt: null,
          wealthTransactionId: { not: null },
          WealthTransaction: {
            deletedAt: null,
            action: { in: ["redeem", "dividend_cash"] },
            arrivalDate: { gte: arrivalWindowStart, lt: arrivalWindowEnd },
          },
        },
        include: { WealthTransaction: true },
      }),
      prisma.entryBusinessLink.findMany({
        where: {
          householdId,
          deletedAt: null,
          fundTransactionId: { not: null },
          FundTransaction: {
            deletedAt: null,
            fundSubtype: { in: ["redeem", "dividend_cash"] },
            arrivalDate: { gte: arrivalWindowStart, lt: arrivalWindowEnd },
          },
        },
        include: { FundTransaction: true },
      }),
    ]);
    const extraIds = Array.from(new Set([
      ...wealthArrivalLinks.flatMap((link) => [link.cashEntryId, link.businessEntryId].filter((id): id is string => !!id)),
      ...fundArrivalLinks.flatMap((link) => [link.cashEntryId, link.businessEntryId].filter((id): id is string => !!id)),
    ])).filter((id) => id !== target.id && !windowRows.some((row) => row.id === id));
    const extraRows = extraIds.length > 0
      ? await prisma.txRecord.findMany({
          where: {
            id: { in: extraIds },
            deletedAt: null,
            householdId,
            ...scopeWhere,
          },
          select: reorderRowSelect,
        })
      : [];
    const rows = [target, ...windowRows.filter((row) => row.id !== target.id), ...extraRows.filter((row) => row.id !== target.id)];
    const rowIds = rows.map((row) => row.id);
    const displayLinks = await loadEntryLinkedInvestmentDisplay(rowIds, householdId);
    const displayRowOf = (row: ReorderRow) => rowWithLinkedInvestmentDisplayDate(
      row,
      displayLinks.fund.get(row.id) ?? null,
      displayLinks.wealth.get(row.id) ?? null,
    );
    const sameDayRows = rows
      .filter((row) => entryReorderDayKey(displayRowOf(row), accountId) === targetDay)
      .filter((row) => !isReorderBalanceAnchor(row))
      .sort((a, b) => compareDetailEntriesDesc(displayRowOf(a), displayRowOf(b), accountId));

    const reordered = reorderRowsWithinDay(
      sameDayRows,
      entryId,
      targetEntryId ? { targetEntryId, targetPosition } : undefined,
      direction,
    );
    if ("error" in reordered) {
      const message = reordered.error === "REORDER_WITHIN_DAY_ONLY"
        ? "只能在同一天记录内调整顺序"
        : reordered.error === "TARGET_ENTRY_NOT_FOUND"
          ? "目标记录不存在"
          : "记录不在当前账户的同日列表中";
      return NextResponse.json({ ok: false, code: reordered.error, error: message }, { status: 400 });
    }
    if (!reordered.changed) {
      return NextResponse.json({ ok: true, changed: false, orderedEntryIds: sameDayRows.map((row) => row.id) });
    }

    const reorderedRows = reordered.rows;
    const normalizedOrders = normalizeSameDayOrders(reorderedRows);

    // 只写真正变了的行：整组无条件刷新会把当天每一行的 updatedAt 都推一遍，
    // 移动端增量同步会把整天的记录当成「被改过」重发。
    const changedOrders = sameDayRows
      .map((row) => ({ id: row.id, dayOrder: normalizedOrders.get(row.id) ?? 0, before: row.dayOrder }))
      .filter((row) => row.before !== row.dayOrder);
    if (changedOrders.length > 0) {
      await prisma.$transaction(async (tx) => {
        for (const row of changedOrders) {
          const result = await tx.txRecord.updateMany({
            where: { id: row.id, householdId, deletedAt: null, reconciledAt: null, dayOrder: row.before ?? 0 },
            data: { dayOrder: row.dayOrder },
          });
          if (result.count !== 1) throw new EntryOrderConflict();
        }
      });
    }

    revalidateAfterEntryOrderChange();

    return NextResponse.json({ ok: true, changed: true, orderedEntryIds: reorderedRows.map((row) => row.id) });
  } catch (error) {
    if (error instanceof EntryOrderConflict) {
      return NextResponse.json({ ok: false, code: "ENTRY_ORDER_CONFLICT" }, { status: 409 });
    }
    console.error("POST /api/v1/transactions/reorder error:", error);
    const message = error instanceof Error ? error.message : "调整顺序失败";
    return NextResponse.json({ ok: false, code: "INTERNAL_ERROR", error: message || "调整顺序失败" }, { status: 500 });
  }
}
