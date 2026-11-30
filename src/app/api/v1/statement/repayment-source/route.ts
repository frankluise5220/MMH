/**
 * GET /api/v1/statement/repayment-source?institution=农商银行&creditCardId=...&excludeRef=信用卡(2058)
 *
 * 「自扣还款 / 自动还款 / 银联入账」这类行在账单里不写付款方，付款方必须是同机构
 * 借记卡。账本里同机构借记卡不止一张时（实测：农商行 4311 属付斌、5516 属墨斗鱼），
 * 预览里的纯文本规则只能留空，用户每次导入都要手点一遍。
 *
 * 这里补一个「以前怎么还的」判定（2026-11-28 用户裁定）：先取该借记卡与这张信用卡
 * 之间最近一次转账的时间（有过自动还款记录），没有可依据的还款记录时取该卡最近
 * 一次交易时间（最近还在使用）；两项都分不出高下仍然返回 null，让用户点选。
 *
 * 2026-11-29 用户裁定加一条硬约束：**付款方必须是这张信用卡主人的借记卡**。不同
 * 所有人的卡永远不能匹配（「5516 不是 2058 的主人的卡」），所以候选先按信用卡的
 * 所有人分组过滤；连信用卡是哪张都不知道（没传 creditCardId）时一律不猜——只按
 * 机构 + 最近使用去挑，等于随机挑一个人的卡，这是已经犯过多次的错。
 *
 * 只返回账户 id 与判定依据，不写任何数据；排序口径在
 * `pickRepaymentSourceByUsage`（纯函数，可被守卫脚本覆盖）。
 */
import { NextResponse } from "next/server";

import { prisma } from "@/lib/db/prisma";
import { getCurrentUser } from "@/lib/server/auth";
import { getHouseholdScope } from "@/lib/server/household-scope";
import {
  pickRepaymentSourceByUsage,
  sameInstitutionDebitCards,
  type RepaymentSourceUsage,
} from "@/lib/statement/credit-card-repayment-source";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ ok: false, code: "UNAUTHORIZED", error: "请先登录" }, { status: 401 });
  }

  const params = new URL(request.url).searchParams;
  const institutionName = (params.get("institution") ?? "").trim();
  const creditCardId = (params.get("creditCardId") ?? "").trim();
  const excludeRef = (params.get("excludeRef") ?? "").trim();
  if (!institutionName) {
    return NextResponse.json({ ok: true, accountId: null, reason: "no-institution" });
  }
  // 不知道是哪张信用卡，就不知道付款方该是谁：宁可留空让用户点选。
  if (!creditCardId) {
    return NextResponse.json({ ok: true, accountId: null, reason: "no-credit-card" });
  }

  const { householdId } = await getHouseholdScope();
  const creditCard = await prisma.account.findFirst({
    where: { id: creditCardId, householdId },
    select: { id: true, kind: true, groupId: true },
  });
  if (!creditCard || creditCard.kind !== "bank_credit") {
    return NextResponse.json({ ok: true, accountId: null, reason: "unknown-credit-card" });
  }
  // 信用卡的主人查不到（没分到所有人）时也无法判断哪张借记卡是同一人的：不猜。
  if (!creditCard.groupId) {
    return NextResponse.json({ ok: true, accountId: null, reason: "unknown-owner" });
  }

  const accounts = await prisma.account.findMany({
    where: { householdId, kind: "bank_debit", isActive: true },
    select: {
      id: true,
      name: true,
      kind: true,
      isActive: true,
      groupId: true,
      Institution: { select: { id: true, name: true, shortName: true } },
    },
  });
  const candidates = sameInstitutionDebitCards(accounts, {
    institutionName,
    ownerGroupId: creditCard.groupId,
    excludeIds: [creditCard.id],
    excludeRefs: [excludeRef],
  });
  if (candidates.length === 0) {
    return NextResponse.json({ ok: true, accountId: null, reason: "none" });
  }
  if (candidates.length === 1) {
    return NextResponse.json({ ok: true, accountId: candidates[0]!.id, reason: "only" });
  }

  const usage = new Map<string, RepaymentSourceUsage>();
  await Promise.all(
    candidates.map(async (account) => {
      const [repayment, lastActivity] = await Promise.all([
        prisma.txRecord.findFirst({
          where: {
            deletedAt: null,
            type: "transfer",
            OR: [
              { accountId: account.id, toAccountId: creditCard.id },
              { accountId: creditCard.id, toAccountId: account.id },
            ],
          },
          orderBy: { date: "desc" },
          select: { date: true },
        }),
        prisma.txRecord.findFirst({
          where: {
            deletedAt: null,
            OR: [{ accountId: account.id }, { toAccountId: account.id }],
          },
          orderBy: { date: "desc" },
          select: { date: true },
        }),
      ]);
      usage.set(account.id, {
        repaymentAt: repayment?.date ? repayment.date.getTime() : 0,
        lastActivityAt: lastActivity?.date ? lastActivity.date.getTime() : 0,
      });
    }),
  );

  const picked = pickRepaymentSourceByUsage(candidates, usage);
  const stat = picked ? usage.get(picked.id) : null;
  return NextResponse.json({
    ok: true,
    accountId: picked?.id ?? null,
    reason: picked ? (stat?.repaymentAt ? "repayment" : "recent") : "ambiguous",
  });
}
