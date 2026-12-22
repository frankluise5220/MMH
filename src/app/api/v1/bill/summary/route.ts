/**
 * API: /api/v1/bill/summary
 *
 * GET query parameters:
 *   accountId: Account.id for a credit-card account
 *   billMonth?: YYYY-MM|all, used to preserve the selected bill scope
 *   hideZeroBills?: 1|0
 *   hideSettledBills?: 1|0
 *
 * Returns the recalculated credit-card bill summary rows without re-rendering
 * the detail panel or the surrounding page.
 */
import { AccountKind } from "@prisma/client";
import { NextResponse } from "next/server";

import { prisma } from "@/lib/db/prisma";
import { getCreditBillAccountIds, getCreditBillFamilyAccountIds } from "@/lib/server/credit-card-institution-settings";
import { loadCreditBillPageData } from "@/lib/server/credit-bill-page-data";
import { creditBillScopeKey, loadCreditBillEntryChannel } from "@/lib/server/credit-bill-entry-channel";
import { getHouseholdScope } from "@/lib/server/household-scope";

export const runtime = "nodejs";

export async function GET(request: Request) {
  try {
    const { householdId } = await getHouseholdScope();
    const searchParams = new URL(request.url).searchParams;
    const accountId = searchParams.get("accountId")?.trim() ?? "";
    if (!accountId) {
      return NextResponse.json({ ok: false, code: "MISSING_ACCOUNT_ID", error: "Missing accountId." }, { status: 400 });
    }

    const account = await prisma.account.findFirst({
      where: { id: accountId, householdId, kind: AccountKind.bank_credit },
      select: {
        id: true,
        householdId: true,
        institutionId: true,
        kind: true,
        billingDay: true,
        repaymentDay: true,
        repaymentOffsetDays: true,
        creditBillMode: true,
        cardRole: true,
        primaryCardId: true,
        billingDayTxPeriod: true,
        currency: true,
      },
    });
    if (!account) {
      return NextResponse.json({ ok: false, code: "CREDIT_ACCOUNT_NOT_FOUND", error: "Credit account not found." }, { status: 404 });
    }

    const billAccountIds = await getCreditBillAccountIds(prisma, account);
    // 父壳/默认子户视图的通道要覆盖整张卡族（父壳 + 全部币种子户），跨币种还款
    // 行才能进外币结转链（与账单页 RSC 同口径）。卡族是账单组的扩展而不是替换：
    // 合并账单组里其它卡的明细必须保留（2026-12-22 用户报障）。
    const billFamilyAccountIds = await getCreditBillFamilyAccountIds(prisma, account);
    const billChannelAccountIds = [...new Set([...billAccountIds, ...billFamilyAccountIds])];
    const data = await loadCreditBillPageData({
      householdId,
      selectedAccount: account,
      isBillAccount: true,
      billAccountIds,
      billStorageAccountId: billAccountIds[0] ?? account.id,
      billMonthParam: searchParams.get("billMonth")?.trim() || "",
      billPage: 1,
      hideZeroBills: searchParams.get("hideZeroBills") === "1",
      hideSettledBills: searchParams.get("hideSettledBills") === "1",
      view: "refresh",
      t: () => "",
      categoryLabels: new Map(),
      isSettlementLiabilityAccountId: () => false,
      isCreditCardRepaymentForDisplay: () => false,
      entryChannel: await loadCreditBillEntryChannel(householdId, creditBillScopeKey(billChannelAccountIds)),
    });

    return NextResponse.json({
      ok: true,
      data: {
        accountId,
        rows: data.creditBillSummaryRows,
        creditBillBalanceValue: data.creditBillBalanceValue,
      },
    });
  } catch (error) {
    console.error("GET /api/v1/bill/summary error:", error);
    return NextResponse.json({ ok: false, code: "INTERNAL_ERROR", error: "Internal server error." }, { status: 500 });
  }
}
