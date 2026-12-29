import { loadFundAggregateBalances } from "@/lib/server/account-display-balances";
import { Suspense } from "react";
import { connection } from "next/server";
import { cookies } from "next/headers";
import { AccountKind } from "@prisma/client";

import { SidebarClient } from "@/components/layout/SidebarClient";
import { accountRenderSettings, buildAccountDisplayOption, SIDEBAR_CREDIT_CARD_LABEL_TEMPLATE, normalizeCreditCardLabelTemplate } from "@/lib/account-display";
import { prisma } from "@/lib/db/prisma";
import { computeInsuranceAccountDisplayBalances } from "@/lib/insurance/balance";
import { getMaintainedAccountBalances } from "@/lib/server/account-balance";
import { loadInvestBalances } from "@/lib/server/cached-data";
import { computeLiabilityDisplaySummary } from "@/lib/server/liability-display-summary";
import { getCachedHouseholdScope } from "@/lib/server/household-scope";
import { isDepositAccount, isLoanOrSettlementAccountKind, isPureInvestmentAccount } from "@/lib/account-kind-utils";
import { dominantFixedAssetType } from "@/lib/fixed-asset";
import type { SidebarGroupMode } from "@/lib/client/appPreferences";
import { loadCreditCardBillGroupBalances } from "@/lib/server/credit-card-display-balance";
import { creditBillGroupKey } from "@/lib/server/credit-card-institution-settings";
import { convertCurrencyAmounts } from "@/lib/server/fx-rates";
import { normalizeCurrency } from "@/lib/currency";

async function getSidebarData() {
  await connection();
  const ctx = await getCachedHouseholdScope();
  const { householdId, hidFilter, user } = ctx;

  const cookieStore = await cookies();
  const colorScheme = (cookieStore.get("colorScheme")?.value ?? "red_up_green_down") as string;
  const isRedUp = colorScheme === "red_up_green_down";
  const creditCardSidebarLabelTemplate = normalizeCreditCardLabelTemplate(
    cookieStore.get("mmh_credit_card_sidebar_label_template")?.value || SIDEBAR_CREDIT_CARD_LABEL_TEMPLATE,
    "short_last4",
  );

  const [household, accounts, investBalances] = await Promise.all([
    prisma.household.findUnique({
      where: { id: householdId },
      select: { id: true, name: true, baseCurrency: true },
    }),
    prisma.account.findMany({
      where: { isPlaceholder: { not: true }, name: { not: "未指定账户" }, ...hidFilter, isActive: true },
      include: {
        AccountGroup: true,
        Institution: true,
        Counterparty: true,
        // 固定资产的**真实类型在资产行上**：`Account.fixedAssetType` 是后加的列，
        // 迁移没有回填 → 存量账户全为 NULL。这里必须带出 assetType 供分组回退，
        // 否则车辆/设备会被兜底成「房产」，从侧边栏入口彻底看不到。
        PropertyAsset: {
          where: { deletedAt: null },
          select: { assetType: true },
          orderBy: [{ purchaseDate: "asc" }, { createdAt: "asc" }],
        },
      },
      orderBy: [{ name: "asc" }],
    }),
    // 与明细页共用同一份跨请求缓存（`invest-balances` tag，写操作会 revalidate）：
    // 以前这里每次导航都重算一遍（实测 142ms），而且和页面上那份可能不是一个数。
    loadInvestBalances(JSON.stringify(hidFilter)),
  ]);
  const investBalByAccountId = new Map(Object.entries(investBalances));

  const cashBalanceAccounts = accounts
    .filter((account) => !isPureInvestmentAccount(account))
    .map((account) => ({
      id: account.id,
      kind: account.kind,
      investProductType: account.investProductType,
      billingDay: account.billingDay,
    }));
  const creditIds = accounts
    .filter((account) => account.kind === AccountKind.bank_credit)
    .map((account) => account.id);
  const insuranceAccountIds = accounts
    .filter((account) => account.kind === AccountKind.insurance)
    .map((account) => account.id);
  const cashDisplayBalancePromise = getMaintainedAccountBalances(cashBalanceAccounts, hidFilter);
  const creditBillGroupPromise = loadCreditCardBillGroupBalances(creditIds);
  const insuranceDisplayBalancePromise = computeInsuranceAccountDisplayBalances(insuranceAccountIds, hidFilter);
  const liabilityDisplaySummaryPromise = computeLiabilityDisplaySummary(ctx);
  const [cashDisplayBalanceByAccountId, creditBillGroup, insuranceDisplayBalanceByAccountId, liabilityDisplaySummary] = await Promise.all([
    cashDisplayBalancePromise,
    creditBillGroupPromise,
    insuranceDisplayBalancePromise,
    liabilityDisplaySummaryPromise,
  ]);
  const currentCreditBalanceByAccountId = creditBillGroup.balanceByAccountId;
  const creditBillStorageIdByAccountId = creditBillGroup.billStorageIdByAccountId;
  const baseCurrency = normalizeCurrency(household?.baseCurrency);
  const aggregates = await loadFundAggregateBalances(ctx, accounts);
  const rawItems = accounts.map((account) => {
    const isInvest = isPureInvestmentAccount(account);
    const investDetail = isInvest ? investBalByAccountId.get(account.id) : null;
    const balance = account.kind === AccountKind.bank_credit
      // 信用卡（含多币种父卡）余额取账单显示余额；父卡已按子户折算汇总。
      ? (currentCreditBalanceByAccountId.get(account.id) ?? cashDisplayBalanceByAccountId.get(account.id) ?? Number(account.balance))
      : account.isAggregate
      // 聚合账户（父账户）没有明细：余额只能用子户折本位币后维护进 `balance` 列的值。
      ? (aggregates.get(account.id) ?? Number(account.balance))
      : isInvest
      ? (investDetail?.marketValue ?? 0)
      : account.kind === AccountKind.insurance
        ? (insuranceDisplayBalanceByAccountId.get(account.id) ?? 0)
      : isDepositAccount(account)
        ? (cashDisplayBalanceByAccountId.get(account.id) ?? Number(account.balance))
      : isLoanOrSettlementAccountKind(account.kind)
        ? (liabilityDisplaySummary.balanceByAccountId.get(account.id) ?? cashDisplayBalanceByAccountId.get(account.id) ?? Number(account.balance))
        : (cashDisplayBalanceByAccountId.get(account.id) ?? Number(account.balance));
    const display = buildAccountDisplayOption({
      id: account.id,
      name: account.name,
      kind: account.kind,
      numberMasked: account.numberMasked,
      currency: account.currency,
      groupId: account.groupId,
      investProductType: account.investProductType,
      Institution: account.Institution,
      AccountGroup: account.AccountGroup,
      Counterparty: account.Counterparty,
      // 悬浮提示要补「非本位币」的 ISO 代码：不传 currency / baseCurrency 时
      // hoverTitle 只有所有人/类型，美元、港币账户的币种会整列消失。
    }, creditCardSidebarLabelTemplate, accountRenderSettings(undefined, baseCurrency));

    return {
      id: account.id,
      name: account.name,
      label: display.label,
      shortLabel: display.selectorCoreLabel,
      hoverTitle: display.hoverTitle,
      balance,
      currency: normalizeCurrency(account.currency),
      kind: account.kind as string,
      groupName: display.groupName || (isLoanOrSettlementAccountKind(account.kind) ? "" : "未设置所有人"),
      // 自定义分组标签（2026-11-13）：侧边栏「按分组」视图用它切节。
      accountGroup: display.accountGroupName,
      institution: display.institutionName || undefined,
      // 筛选用的机构全称：标签里只有简称（招行·2758），但用户会按全称打拼音（zsyh）。
      institutionFullName: display.institutionFullName || undefined,
      institutionId: account.institutionId ?? null,
      institutionType: account.Institution?.type ?? null,
      counterpartyId: account.counterpartyId ?? null,
      counterpartyReimbursable: account.Counterparty?.isReimbursable === true,
      liabilityDirection: account.liabilityDirection ?? null,
      isConsumerLoan: account.isConsumerLoan === true,
      loanType: account.loanType ?? null,
      investProductType: account.investProductType || undefined,
      // 分组口径必须与「点进去后按什么过滤」一致：视图按**资产行的 `assetType`** 过滤
      // （`page.tsx` 的 `position.assetType === fixedAssetTypeParam`），所以这里也以资产行为准。
      // `Account.fixedAssetType` 只是「新建资产时的默认类型」，只有在账户还没有资产行时才拿来兜底。
      // 反过来（账户优先）会出现「分组里有它、点进去列表里没有」——正是这次「资产消失」的症状。
      // 用户发现分类不对时，改的是**资产类型**（固定资产页 → `PUT /api/v1/properties`），
      // 那条路径会同时回写账户列，所以改完这里立刻跟着变。
      fixedAssetType: dominantFixedAssetType(account.PropertyAsset.map((asset) => asset.assetType)) ?? account.fixedAssetType,
      // 多币种父子层级（2026-10-18）：父账户是统计单元、子账户是记账单元。
      // 侧边栏把子账户缩进挂在父账户下，两个字段必须原样带给客户端，
      // 否则客户端只能看到一排平铺账户（父账户与子账户还会被重复统计）。
      parentId: account.parentId ?? null,
      isAggregate: account.isAggregate === true,
      // 合并账单组内每张卡显示同一份账单余额，客户端节合计按这个键去重。
      creditBillStorageId: account.kind === AccountKind.bank_credit
        ? (creditBillStorageIdByAccountId.get(account.id) ?? account.id)
        : null,
      // 合并账单组键（同 household + 机构 + 所有人）。只有真正开了合并账单的卡才有值，
      // 客户端据此把一组卡折叠成「机构·信用卡」一条；独立账单的卡保持逐张显示。
      // 多币种父卡（聚合账户）也是合并账单成员：余额已含子户折算，折叠行沿用父卡口径
      // （2026-12-22 用户裁定：华夏合并账单在侧边栏必须折叠成一条）。
      creditBillGroupKey: account.kind === AccountKind.bank_credit && account.creditBillMode === "consolidated"
        ? creditBillGroupKey(account)
        : null,
      // 绑定货币基金的电子钱包可以在侧边栏归到「投资」分组（设置 → 显示，默认关）。
      // 只带代码、不改 kind：导航目标（钱包视图）与余额口径必须保持不变。
      linkedFundCode: account.linkedFundCode ?? null,
    };
  });
  const conversion = await convertCurrencyAmounts({
    householdId,
    toCurrency: baseCurrency,
    refreshMissing: true,
    amounts: rawItems.map((item) => ({ amount: item.balance, currency: item.currency })),
  });
  const rateByCurrency = new Map(conversion.rates.map((rate) => [rate.fromCurrency, rate]));
  const items = rawItems.map((item) => {
    const rate = rateByCurrency.get(item.currency);
    return {
      ...item,
      baseCurrency,
      convertedBalance: rate?.rate == null ? null : item.balance * rate.rate,
      fxRateMissing: rate?.missing ?? false,
    };
  });

  return { items, household, isRedUp, user };
}

export async function Sidebar() {
  const { items, household, isRedUp, user } = await getSidebarData();
  const cookieStore = await cookies();
  const initialPreferences = {
    sidebarOwnerFilter: cookieStore.get("sidebar_owner_filter")?.value ?? "",
    sidebarHideZero: cookieStore.get("sidebar_hide_zero")?.value === "true",
    sidebarHideInitialData: cookieStore.get("sidebar_hide_initial_data")?.value === "true",
    sidebarShowFixedAssets: cookieStore.get("sidebar_show_fixed_assets")?.value !== "false",
    sidebarShowAllCashEntries: cookieStore.get("sidebar_show_all_cash_entries")?.value !== "false",
    sidebarShowReimbursements: cookieStore.get("sidebar_show_reimbursements")?.value !== "false",
    sidebarMergeConsolidatedCreditCards: cookieStore.get("sidebar_merge_consolidated_credit_cards")?.value === "true",
    sidebarMoneyFundWalletsAsInvestments:
      cookieStore.get("sidebar_money_fund_wallets_as_investments")?.value === "true" ||
      cookieStore.get("sidebar_money_fund_wallets_as_investments")?.value === "1",
    sidebarCollapsed: cookieStore.get("sidebar_collapsed")?.value === "true",
    sidebarGroupBy: ((): SidebarGroupMode => {
      const value = cookieStore.get("sidebar_group_by")?.value;
      return value === "institution" || value === "accountGroup" ? value : "kind";
    })(),
  };

  return (
    <Suspense fallback={<div className="h-screen w-72 flex-shrink-0 border-r border-foreground/5 bg-background" />}>
      <SidebarClient items={items} household={household} isRedUp={isRedUp} user={user} initialPreferences={initialPreferences} />
    </Suspense>
  );
}
