/**
 * GET /api/v1/liability/detail?key=<rowKey>
 *
 * 往来款视图切换行时按 key 取该对象的明细与还款计划表（客户端本地切换用，
 * 见 LiabilityShell：点行不再走整页 RSC 导航）。口径由
 * src/lib/server/liability-detail-data.ts 复刻 page.tsx（view=liability）负债段。
 *
 * Query params:
 * - key (required): 行 key（liabilityPerson 参数原样，如 `account:<id>` / 分组名）。
 * - account (optional): URL 里的 account 参数（view=liability 也可能由贷款/往来账户直接进入）。
 * - loanType (optional): URL 里的 loanType 参数。
 *
 * Response: { ok: true, data: null | {
 *   selectedLiabilityKey, selectedLiabilityRowFound,
 *   selectedLoanTypeForLauncher, entries, repaymentScheduleRows } }
 * data=null 表示账本没有活跃的往来款/贷款账户。
 */
import { cookies } from "next/headers";
import { NextResponse } from "next/server";

import { normalizeCreditCardLabelTemplate } from "@/lib/account-display";
import { ACCOUNT_LABEL_FIELDS_COOKIE, accountLabelFieldsFromCookieValue } from "@/lib/server/account-label-fields";
import { getRequestTimeZone } from "@/lib/server/business-time-zone";
import { getHouseholdBaseCurrency } from "@/lib/server/fx-rates";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { loadLiabilityDetailForPerson } from "@/lib/server/liability-detail-data";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function GET(request: Request) {
  const url = new URL(request.url);
  const key = (url.searchParams.get("key") ?? "").trim();
  const account = (url.searchParams.get("accountId") ?? url.searchParams.get("account") ?? "").trim();
  const loanType = (url.searchParams.get("loanType") ?? "").trim();
  if (!key) {
    return NextResponse.json({ ok: false, code: "MISSING_KEY", error: "key is required" }, { status: 400 });
  }

  try {
    const { householdId } = await getHouseholdScope();
    // 显示口径与 page.tsx 从同一组 cookie 读：账户显示格式、信用卡标签模板。
    const cookieStore = await cookies();
    const creditCardLabelMode = cookieStore.get("mmh_credit_card_label_mode")?.value === "full_name"
      ? ("full_name" as const)
      : ("short_last4" as const);
    const creditCardLabelTemplate = normalizeCreditCardLabelTemplate(
      cookieStore.get("mmh_credit_card_label_template")?.value,
      creditCardLabelMode,
    );
    const accountLabelFields = accountLabelFieldsFromCookieValue(
      cookieStore.get(ACCOUNT_LABEL_FIELDS_COOKIE)?.value,
    );
    const baseCurrency = await getHouseholdBaseCurrency(householdId);
    const timeZone = await getRequestTimeZone();
    const data = await loadLiabilityDetailForPerson({
      householdId,
      selectedAccountId: account || null,
      liabilityPerson: key,
      liabilityLoanTypeParam: loanType || null,
      timeZone,
      baseCurrency,
      accountLabelFields,
      creditCardLabelTemplate,
    });
    return NextResponse.json({ ok: true, data });
  } catch (error) {
    console.error("GET /api/v1/liability/detail error:", error);
    return NextResponse.json({ ok: false, code: "INTERNAL_ERROR", error: "Internal server error" }, { status: 500 });
  }
}
