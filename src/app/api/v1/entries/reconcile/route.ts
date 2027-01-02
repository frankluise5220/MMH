/**
 * POST /api/v1/entries/reconcile
 *
 * Body: { entryIds: string[]; action?: "lock" | "unlock"; contextAccountId?: string }
 * Response: { ok: true, action, count, accountIds, records } | { ok: false, code, error }
 *
 * 「对账」= 给选中的流水加锁：
 *   `reconciledAt` 非空 → 该记录不可删除、不可修改（编辑窗只读）、不可拖动。
 *
 * 锁定只写 `reconciledAt`，**不**钉住余额：余额始终由流水现算，之前流水的变化
 * 照常影响之后的行。历史遗留的 `reconciledBalance` 不再作为余额锚点，锁定/解锁时
 * 顺手清为 null。
 *
 * `action="unlock"`（点锁标记解除对账）只清 `reconciledAt`（及遗留 `reconciledBalance`）。
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { recalcAndSaveAccountBalance } from "@/lib/server/account-balance";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { revalidateAfterEntryOrderChange } from "@/lib/server/revalidate";

export const runtime = "nodejs";

const BodySchema = z.object({
  entryIds: z.array(z.string().min(1)).min(1),
  action: z.enum(["lock", "unlock"]).optional(),
  /** 当前明细页账户（单账户明细视图）。保留字段以兼容旧客户端。 */
  contextAccountId: z.string().optional(),
});

/**
 * 账户余额重算放后台，不挂在响应上。
 *
 * 锁定 / 解锁只写 `reconciledAt`（及清遗留 `reconciledBalance`），没有任何一笔流水
 * 的金额、账户、日期发生变化，所以账户余额的计算结果必然不变。这里顺手校正历史
 * 脏值，失败也不影响本次操作。
 */
function recalcInBackground(accountIds: Set<string>) {
  if (accountIds.size === 0) return;
  void Promise.all(
    Array.from(accountIds).map((accountId) => recalcAndSaveAccountBalance(accountId).catch(() => undefined)),
  );
}

export async function POST(req: Request) {
  const body = await req.json().catch(() => null);
  const parsed = BodySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ ok: false, code: "VALIDATION_FAILED", error: "参数格式不正确" }, { status: 400 });
  }

  const action = parsed.data.action ?? "lock";
  const { hidFilter } = await getHouseholdScope();
  const householdId = hidFilter.householdId;
  const requestedIds = Array.from(new Set(parsed.data.entryIds.map((id) => id.trim()).filter(Boolean)));

  const entries = await prisma.txRecord.findMany({
    where: { id: { in: requestedIds }, householdId, deletedAt: null },
    select: { id: true, accountId: true, toAccountId: true, reconciledAt: true },
  });
  if (entries.length === 0) {
    return NextResponse.json({ ok: false, code: "ENTRY_NOT_FOUND", error: "没有找到可对账的记录" }, { status: 404 });
  }

  const affectedAccountIds = new Set<string>();
  for (const entry of entries) {
    if (entry.accountId) affectedAccountIds.add(entry.accountId);
    if (entry.toAccountId) affectedAccountIds.add(entry.toAccountId);
  }

  if (action === "unlock") {
    const result = await prisma.txRecord.updateMany({
      where: { id: { in: entries.map((entry) => entry.id) }, householdId },
      data: { reconciledAt: null, reconciledBalance: null },
    });
    recalcInBackground(affectedAccountIds);
    // 只失效 tag，不 purge 任何路由：明细页正是路由 "/overview"，purge 它等于让 dev
    // 在响应期间同步重渲染整个首页（实测 unlock 一条要 7.9 秒）。行集合 / 余额都没变，
    // 锁标记由客户端按回传的两列就地补，导航到别的页面时 tag 已失效，拿到的一定是新值。
    revalidateAfterEntryOrderChange();
    return NextResponse.json({
      ok: true,
      action,
      count: result.count,
      accountIds: Array.from(affectedAccountIds),
      // 落库后的两列原样回传：明细页据此就地改行（锁标记），
      // 不必为了两个字段重拉整页乃至整份（「全部」视图是 5 万行）。
      records: entries.map((entry) => ({ id: entry.id, reconciledAt: null, reconciledBalance: null })),
    });
  }

  // 已经对账过的行保持原状，不重复写（幂等）。
  const targets = entries.filter((entry) => entry.reconciledAt == null);
  if (targets.length === 0) {
    return NextResponse.json({
      ok: true,
      action,
      count: 0,
      accountIds: Array.from(affectedAccountIds),
      records: [],
    });
  }

  const reconciledAt = new Date();
  const records: Array<{ id: string; reconciledAt: string | null; reconciledBalance: number | null }> = [];
  // 一次事务提交：以前是 N 条 update 各自自动提交，选中几十行时光等待 fsync / 往返
  // 就够转好几秒。行数不变、值不同，Prisma 的批量 update 表达不了，用事务数组包住。
  const updates = targets.map((entry) => {
    records.push({ id: entry.id, reconciledAt: reconciledAt.toISOString(), reconciledBalance: null });
    return prisma.txRecord.update({
      where: { id: entry.id },
      data: { reconciledAt, reconciledBalance: null },
    });
  });
  if (updates.length > 0) await prisma.$transaction(updates);

  recalcInBackground(affectedAccountIds);
  // 同 unlock：只失效 tag。`revalidatePath("/overview")` 就是明细页自己，
  // purge 它会让响应多等一次整页重渲染（实测 2.6s → 8s 不等）。
  revalidateAfterEntryOrderChange();

  return NextResponse.json({
    ok: true,
    action,
    count: targets.length,
    accountIds: Array.from(affectedAccountIds),
    records,
  });
}
