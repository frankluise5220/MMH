import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { normalizeDefaultCategoryHierarchyForHousehold } from "@/lib/default-categories";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { loadCommonData } from "@/lib/server/cached-data";
import { withAccountDisplayFields } from "@/lib/server/account-display-fields";
import { accountRenderSettings } from "@/lib/account-display";
import { getServerAccountLabelFields } from "@/lib/server/account-label-fields";
import { getHouseholdBaseCurrency } from "@/lib/server/fx-rates";
import {
  countAccountsByCounterparty,
  countAccountsByInstitution,
  INSURANCE_PRODUCT_LINK_SELECT,
  withAccountCounts,
} from "@/lib/server/entity-account-counts";
import { loadAccountRecordCounts } from "@/lib/server/account-record-counts";

export const runtime = "nodejs";

/**
 * GET /api/v1/settings/bootstrap
 * Loads common base data for the settings area, shared with the system settings page cache.
 *
 * Returns: { ok, baseCurrency, accounts, groups, institutions, counterparties, users, categories, tags }
 */
export async function GET() {
  try {
    const { householdId, hidFilter } = await getHouseholdScope();
    const accountLabelFields = await getServerAccountLabelFields();
    await normalizeDefaultCategoryHierarchyForHousehold(prisma, householdId);
    const [{ accounts, groups, institutions, counterparties, categories, tags }, users, baseCurrency, insuranceProductLinks] = await Promise.all([
      loadCommonData(hidFilter),
      prisma.user.findMany({
        where: hidFilter,
        orderBy: { name: "asc" },
        // Return display fields only; never leak passwordHash
        select: { id: true, name: true, email: true, role: true, isSystem: true, householdId: true, createdAt: true },
      }),
      getHouseholdBaseCurrency(householdId),
      // Insurance product → account links, needed for the family member / insurer account counts.
      prisma.insuranceProduct.findMany({ where: hidFilter, select: INSURANCE_PRODUCT_LINK_SELECT }),
    ]);

    const displaySettings = accountRenderSettings(accountLabelFields, baseCurrency);
    // Per-account record counts (active + soft-deleted) shown in the settings list.
    const recordCounts = await loadAccountRecordCounts(accounts.map((account) => account.id));

    return NextResponse.json({
      ok: true,
      baseCurrency,
      accounts: accounts.map((account) => {
        const counts = recordCounts.get(account.id);
        return {
          ...withAccountDisplayFields(account, displaySettings),
          recordCount: counts?.recordCount ?? 0,
          deletedRecordCount: counts?.deletedRecordCount ?? 0,
        };
      }),
      groups,
      // Related-account counts shown next to institution / family member / counterparty names.
      institutions: withAccountCounts(institutions, countAccountsByInstitution(accounts, insuranceProductLinks, institutions)),
      counterparties: withAccountCounts(counterparties, countAccountsByCounterparty(accounts, counterparties)),
      users,
      categories,
      tags,
    });
  } catch (error) {
    console.error("GET /api/v1/settings/bootstrap error:", error);
    return NextResponse.json({ ok: false, code: "FETCH_FAILED", error: "查询失败" }, { status: 500 });
  }
}
