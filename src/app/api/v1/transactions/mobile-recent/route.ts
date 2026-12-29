import { type NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getApiHouseholdScope } from "@/lib/server/api-auth";
import { accountLabelFieldsFromRequest } from "@/lib/server/account-label-fields";
import { getHouseholdBaseCurrency } from "@/lib/server/fx-rates";
import { loadMobileEntries, mobileAccountSelect, mobileTransactionRows } from "@/lib/server/mobile-transaction-rows";

// Refresh the same bounded window as the mobile page after a membership/order change.
export async function GET(req: NextRequest) {
  const params = req.nextUrl.searchParams;
  const accountId = params.get("accountId")?.trim();
  if (params.has("accountId") ? !accountId : params.get("scope") !== "recent") {
    return NextResponse.json({ ok: false, code: "INVALID_SCOPE" }, { status: 400 });
  }
  let ctx;
  try {
    ctx = await getApiHouseholdScope(req);
  } catch {
    return NextResponse.json({ ok: false, code: "UNAUTHORIZED" }, { status: 401 });
  }
  const { householdId, hidFilter } = ctx;
  try {
    if (accountId && !await prisma.account.findFirst({
      where: { ...hidFilter, id: accountId, isPlaceholder: { not: true } }, select: { id: true },
    })) {
      return NextResponse.json({ ok: false, code: "ACCOUNT_NOT_FOUND" }, { status: 404 });
    }
    const entries = await loadMobileEntries(hidFilter, accountId);
    const ids = Array.from(new Set(entries.flatMap(row => row.toAccountId ? [row.accountId, row.toAccountId] : [row.accountId])));
    if (!ids.length) return NextResponse.json({ ok: true, data: [] });
    const [accounts, baseCurrency] = await Promise.all([
      prisma.account.findMany({
        where: { ...hidFilter, id: { in: ids }, isActive: true, isPlaceholder: { not: true } },
        select: mobileAccountSelect,
      }),
      getHouseholdBaseCurrency(householdId),
    ]);
    const data = mobileTransactionRows(entries, accounts, accountLabelFieldsFromRequest(req), baseCurrency, accountId);
    return NextResponse.json({ ok: true, data });
  } catch (error) {
    console.error("Mobile transaction refresh failed", error);
    return NextResponse.json({ ok: false, code: "INTERNAL_ERROR" }, { status: 500 });
  }
}
