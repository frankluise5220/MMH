import { cookies } from "next/headers";
import { cache } from "react";
import { prisma } from "@/lib/db/prisma";
import { createDefaultCategoriesForHousehold } from "@/lib/default-categories";
import { createDefaultInstitutionsForHousehold } from "@/lib/default-institutions";
import { getDefaultTradingCalendarForAccount } from "@/lib/fund/trading-calendar";
import { getCurrentUser, isAdmin, type CurrentUser } from "@/lib/server/auth";
import { defaultAllowForeignCurrency } from "@/lib/account-kind-utils";

export type HouseholdContext = {
  householdId: string;
  hidFilter: { householdId: string };
  user: CurrentUser | null;
};

function belongsToHousehold(record: { householdId?: string | null } | null | undefined, ctx: HouseholdContext): boolean {
  return !!record && record.householdId === ctx.householdId;
}


/**
 * Read householdId from the cookie and verify access against the current user:
 * - admin: any householdId present in the cookie is accepted; otherwise fall back to the first household in the DB
 * - regular user: only the household matching the user's own householdId is accessible
 * If the DB has no Household at all, a default household is auto-created
 * (with default account groups, accounts, and categories).
 * Returns HouseholdContext; householdId is always a string and hidFilter is always non-empty.
 */
export async function getHouseholdScope(): Promise<HouseholdContext> {
  const user = await getCurrentUser();
  const cookieStore = await cookies();
  const raw = cookieStore.get("householdId")?.value;

  // admin: any householdId present in the cookie is accepted
  if (isAdmin(user)) {
    if (raw) {
      const h = await prisma.household.findUnique({ where: { id: raw }, select: { id: true } });
      if (h) return { householdId: h.id, hidFilter: { householdId: h.id }, user };
    }
    const first = await prisma.household.findFirst({ select: { id: true }, orderBy: { createdAt: "asc" } });
    if (first) return { householdId: first.id, hidFilter: { householdId: first.id }, user };
    return ensureHouseholdForUser(user);
  }

  // regular user: only the household matching the user's own householdId is accessible
  if (user?.householdId) {
    // use the cookie when it matches the user's householdId
    if (raw === user.householdId) {
      const h = await prisma.household.findUnique({ where: { id: raw }, select: { id: true } });
      if (h) return { householdId: h.id, hidFilter: { householdId: h.id }, user };
    }
    // fall back to the user's householdId
    const h = await prisma.household.findUnique({ where: { id: user.householdId }, select: { id: true } });
    if (h) return { householdId: h.id, hidFilter: { householdId: h.id }, user };
  }

  // regular user without a householdId → assign an existing household
  return ensureHouseholdForUser(user);
}

/**
 * 未登录（无有效用户）时返回的占位账簿作用域。
 *
 * 数据库为空且请求没有有效用户时（例如清空部署后浏览器还带着旧 session cookie），
 * 绝不能顺手建出一个「默认」账簿：空部署必须保持空，首次建账才会走
 * `/api/v1/auth/create-ledger` 的首次初始化分支（免邀请码）。占位 id 查不到任何
 * 业务数据，页面随即由 layout 的未登录检查重定向到 /login。
 */
const NO_HOUSEHOLD_SCOPE_ID = "__no_household__";

async function ensureHouseholdForUser(user: CurrentUser | null): Promise<HouseholdContext> {
  // regular user without a householdId → check for an existing household first, assign if present
  const existing = await prisma.household.findFirst({ select: { id: true }, orderBy: { createdAt: "asc" } });
  if (existing) {
    if (user && !user.householdId) {
      await prisma.user.update({ where: { id: user.id }, data: { householdId: existing.id } });
    }
    return { householdId: existing.id, hidFilter: { householdId: existing.id }, user };
  }

  if (!user) {
    return { householdId: NO_HOUSEHOLD_SCOPE_ID, hidFilter: { householdId: NO_HOUSEHOLD_SCOPE_ID }, user };
  }

  // DB is completely empty but the request has a real user → create the initial household
  const household = await prisma.household.create({ data: { name: "默认" } });

  const defaultOwner = await prisma.accountGroup.create({
    data: { name: user?.name?.trim() || "admin", householdId: household.id, sortOrder: 0 },
  });

  const defaultAccounts: { name: string; kind: string; groupId: string; investProductType?: string }[] = [
    { name: "现金钱包", kind: "cash", groupId: defaultOwner.id },
    { name: "银行储蓄", kind: "bank_debit", groupId: defaultOwner.id },
    { name: "投资账户", kind: "investment", groupId: defaultOwner.id, investProductType: "fund" },
  ];
  for (const a of defaultAccounts) {
    await prisma.account.create({
      data: {
        name: a.name,
        kind: a.kind as any,
        groupId: a.groupId,
        investProductType: a.investProductType as any,
        tradingCalendar: getDefaultTradingCalendarForAccount(a.kind, a.investProductType) as any,
        householdId: household.id,
        isActive: true,
        currency: "CNY",
        allowForeignCurrency: defaultAllowForeignCurrency(a.kind),
      },
    });
  }

  await createDefaultCategoriesForHousehold(prisma, household.id);
  await createDefaultInstitutionsForHousehold(prisma, household.id);

  if (user && !user.householdId) {
    await prisma.user.update({ where: { id: user.id }, data: { householdId: household.id } });
  }

  return { householdId: household.id, hidFilter: { householdId: household.id }, user };
}

/** Request-level cached version: runs once per HTTP request, removing duplicate calls from page.tsx + Sidebar.tsx */
export const getCachedHouseholdScope = cache(getHouseholdScope);
