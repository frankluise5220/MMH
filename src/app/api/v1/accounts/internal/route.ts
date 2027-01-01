import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { AccountKind } from "@prisma/client";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { loadAccountDisplayBalances, netWorthContributions } from "@/lib/server/account-display-balances";
import { creditBillGroupKey as buildCreditBillGroupKey } from "@/lib/server/credit-card-institution-settings";
import { buildAccountDisplayOption, type AccountLabelField, type AccountRenderSettings, accountRenderSettings } from "@/lib/account-display";
import { getServerAccountLabelFields } from "@/lib/server/account-label-fields";
import { convertCurrencyAmounts, getHouseholdBaseCurrency } from "@/lib/server/fx-rates";
import { normalizeCurrency } from "@/lib/currency";
import {
  countAccountsByCounterparty,
  countAccountsByInstitution,
  INSURANCE_PRODUCT_LINK_SELECT,
  withAccountCounts,
} from "@/lib/server/entity-account-counts";
import { loadAccountRecordCounts } from "@/lib/server/account-record-counts";
import { selfHealOwnerMemberPairing } from "@/lib/server/account-group-member-pairing";

export const dynamic = "force-dynamic";
export const revalidate = 0;

function normalizeReturnedAccountKind<T extends { kind: AccountKind; investProductType?: string | null }>(account: T): T {
  if (account.kind === AccountKind.investment && account.investProductType === "deposit") {
    return { ...account, kind: AccountKind.deposit };
  }
  return account;
}

function withAccountDisplayFields<T extends {
  id: string;
  name: string;
  kind: AccountKind;
  numberMasked?: string | null;
  groupId?: string | null;
  investProductType?: string | null;
  Institution?: { name: string | null; shortName?: string | null } | null;
  AccountGroup?: { id: string; name: string | null } | null;
}>(account: T, settings?: AccountRenderSettings | null) {
  const normalized = normalizeReturnedAccountKind(account);
  const display = buildAccountDisplayOption(normalized, undefined, settings ?? undefined);
  return {
    ...normalized,
    label: display.selectorLabel || display.label,
    // Table cells render `listLabel`, which follows the configured display
    // fields (owner and account kind included).
    listLabel: display.listLabel,
    selectorLabel: display.selectorLabel,
    selectorCoreLabel: display.selectorCoreLabel,
    fullLabel: display.fullLabel,
    hoverTitle: display.hoverTitle,
    // 表格单元格按 listLabel 渲染，悬浮只补行里看不到的信息（所有人/类型/机构/币种）。
    tableHoverTitle: display.tableHoverTitle,
    displaySubLabel: display.subLabel,
  };
}

/**
 * Fetches all data needed by the account settings page (filtered by the current household).
 * GET /api/v1/accounts/internal
 *
 * Query:
 * - balances=false returns only account/owner/institution base data without computing display balances.
 */
export async function GET(request: Request) {
  try {
    const includeBalances = request.url ? new URL(request.url).searchParams.get("balances") !== "false" : true;
    const accountLabelFields = await getServerAccountLabelFields();
    const ctx = await getHouseholdScope();
    const { householdId, hidFilter } = ctx;
    const baseCurrency = await getHouseholdBaseCurrency(householdId);

    // Self-heal owner group <-> family member pairing so upgraded ledgers
    // expose every existing owner as a family member the moment the account
    // settings data is loaded (idempotent; failures never break the read).
    await selfHealOwnerMemberPairing(householdId);

    const [accounts, groups, institutions, counterparties, users, insuranceProductLinks] = await Promise.all([
      prisma.account.findMany({
        where: { ...hidFilter },
        include: { Institution: true, Counterparty: true, AccountGroup: true, AccountAlias: true },
        orderBy: [{ isActive: "desc" }, { name: "asc" }],
      }),
      prisma.accountGroup.findMany({
        where: hidFilter,
        orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      }),
      prisma.institution.findMany({ where: hidFilter, orderBy: { name: "asc" } }),
      prisma.counterparty.findMany({ where: hidFilter, orderBy: [{ type: "asc" }, { name: "asc" }] }),
      prisma.user.findMany({
        where: hidFilter,
        orderBy: { name: "asc" },
        // Return display fields only; never leak passwordHash
        select: { id: true, name: true, email: true, role: true, isSystem: true, householdId: true, createdAt: true },
      }),
      // Insurance product → account links, needed for the family member / insurer account counts.
      prisma.insuranceProduct.findMany({ where: hidFilter, select: INSURANCE_PRODUCT_LINK_SELECT }),
    ]);

    // Related-account counts shown next to institution / family member / counterparty names.
    const institutionsWithCounts = withAccountCounts(institutions, countAccountsByInstitution(accounts, insuranceProductLinks, institutions));
    const counterpartiesWithCounts = withAccountCounts(counterparties, countAccountsByCounterparty(accounts, counterparties));

    // Per-account record counts (active + soft-deleted) shown in the settings list.
    const recordCounts = await loadAccountRecordCounts(accounts.map((account) => account.id));
    const withRecordCounts = <T extends { id: string }>(account: T) => {
      const counts = recordCounts.get(account.id);
      return {
        ...account,
        recordCount: counts?.recordCount ?? 0,
        deletedRecordCount: counts?.deletedRecordCount ?? 0,
      };
    };

    if (!includeBalances) {
      return NextResponse.json({ ok: true, baseCurrency, accounts: accounts.map((account) => withRecordCounts(withAccountDisplayFields(account, accountRenderSettings(accountLabelFields, baseCurrency)))), groups, institutions: institutionsWithCounts, counterparties: counterpartiesWithCounts, users });
    }

    const displayBalances = await loadAccountDisplayBalances(ctx, accounts);
    const creditBillStorageIdByAccountId = displayBalances.creditBillStorageIdByAccountId;
    const enrichedAccounts = accounts.map((a) => {
      const balance = displayBalances.balanceByAccountId.get(a.id) ?? Number(a.balance);
      if (a.kind === AccountKind.bank_credit) {
        // 合并账单组内每张卡都返回同一份账单余额；`creditBillStorageId` 让客户端
        // 汇总时按账单组去重（组内 N 张卡只算一次）。
        return {
          ...a,
          balance,
          creditBillStorageId: creditBillStorageIdByAccountId.get(a.id) ?? a.id,
          // 侧边栏折叠「机构·信用卡」以这个键分组：余额刷新重建列表时必须
          // 原样带回，否则折叠立刻退化成逐张卡（RSC 首屏有、刷新后没了）。
          // 多币种父卡（聚合账户）也是合并账单成员：余额已汇总各币种子户，
          // 折叠口径与普通卡一致（2026-12-22 用户裁定）。
          creditBillGroupKey: a.creditBillMode === "consolidated" ? buildCreditBillGroupKey(a) : null,
        };
      }
      return { ...a, balance };
    });
    const conversion = await convertCurrencyAmounts({
      householdId,
      toCurrency: baseCurrency,
      refreshMissing: false,
      amounts: enrichedAccounts.map((account) => ({
        amount: Number(account.balance ?? 0),
        currency: account.currency,
      })),
    });
    const rateByCurrency = new Map(conversion.rates.map((rate) => [rate.fromCurrency, rate]));
    const convertedAccounts = enrichedAccounts.map((account) => {
      const currency = normalizeCurrency(account.currency);
      const rate = rateByCurrency.get(currency);
      const convertedBalance = rate?.rate == null ? null : Number(account.balance ?? 0) * rate.rate;
      return {
        ...account,
        convertedBalance,
        baseCurrency,
        fxRate: rate?.rate ?? null,
        fxRateDate: rate?.rateDate ?? null,
        fxRateMissing: rate?.missing ?? false,
        hasTransactions: displayBalances.transactedAccountIds.has(account.id),
      };
    });

    // 总额只统计根账户：多币种子账户已被父账户折算代表，再计入就是双计
    // （2026-10-18 用户裁定）。父账户余额本身是「子户折本位币之和」。
    // 合并账单组内每张卡余额相同，只计一次，否则负债会算成「卡张数 × 账单」。
    const netWorthById = netWorthContributions(accounts, displayBalances, rateByCurrency);
    const totalConvertedBalance = Object.values(netWorthById).reduce((sum, value) => sum + value, 0);

    return NextResponse.json({
      ok: true,
      baseCurrency,
      totalConvertedBalance,
      netWorthById,
      missingFxCurrencies: conversion.missingCurrencies,
      rates: conversion.rates,
      accounts: convertedAccounts.map((account) => withRecordCounts(withAccountDisplayFields(account, accountRenderSettings(accountLabelFields, baseCurrency)))),
      groups,
      institutions: institutionsWithCounts,
      counterparties: counterpartiesWithCounts,
      users,
    });
  } catch (e) {
    return NextResponse.json(
      { ok: false, code: "INTERNAL_ERROR", error: e instanceof Error ? e.message : "查询失败" },
      { status: 500 }
    );
  }
}
