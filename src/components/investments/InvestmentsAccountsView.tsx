import { AccountKind, FundProductType } from "@prisma/client";
import { ArrowLeft, ChevronDown } from "lucide-react";
import { cookies } from "next/headers";
import Link from "next/link";

import { buildAccountDisplayOption, normalizeCreditCardLabelTemplate, accountRenderSettings } from "@/lib/account-display";
import { getInvestmentAccountView } from "@/lib/account-kind-utils";
import { investProductTypeLabel } from "@/lib/account-kinds";
import { prisma } from "@/lib/db/prisma";
import { formatDateUtc, todayDateBusinessYmd } from "@/lib/date-utils";
import { futureConfirmHoldingKey, loadFutureConfirmedBuyMap, loadFutureConfirmedRedeemMap } from "@/lib/fund/future-confirm";
import { signedFundAmount } from "@/lib/fund/transactions";
import { formatMoney, formatPercent } from "@/lib/format";
import { pnlClassFromRedUp } from "@/lib/client/colors";
import type { InvestBalanceDetail } from "@/lib/invest-balance";
import { loadInvestBalances } from "@/lib/server/cached-data";
import { computeInsuranceAccountDisplayBalances } from "@/lib/insurance/balance";
import { getHouseholdBaseCurrency } from "@/lib/server/fx-rates";
import { getCachedHouseholdScope } from "@/lib/server/household-scope";
import { resolveHouseholdTimeZone } from "@/lib/server/business-time-zone";
import { ACCOUNT_LABEL_FIELDS_COOKIE, accountLabelFieldsFromCookieValue } from "@/lib/server/account-label-fields";
import { getServerT } from "@/lib/server/i18n";
import { MobileInvestments, type MobileInvestmentAccountDetail } from "@/components/mobile/MobileInvestments";
import { InvestmentsHideZeroToggle } from "@/components/InvestmentsHideZeroToggle";

const INVEST_KINDS = [AccountKind.investment];
const FUND_LIKE_PRODUCT_TYPES: FundProductType[] = [FundProductType.fund, FundProductType.money];
/**
 * 「投资」页放真正的投资产品：基金/货基、股票、场内基金、银行理财、债券、贵金属、投顾。
 * 「其他」页 = 保险 + 固定资产（实物资产）。定期存款属于资产类，不在这两页
 * （2026-12-06 用户：「固定资产就不应该在投资页，单独一页其他」「理财也是投资」
 * 「其他里应该是保险、固定资产、定期存款也是资产类」）。
 */
const INVEST_PAGE_PRODUCT_TYPES: FundProductType[] = [
  FundProductType.fund,
  FundProductType.money,
  FundProductType.stock,
  FundProductType.exchange_fund,
  FundProductType.wealth,
  FundProductType.bond,
  FundProductType.metal,
  FundProductType.advisor,
];
const GROUP_MODES = [
  { key: "group", labelKey: "investments.groupByOwner" },
  { key: "institution", labelKey: "investments.groupByInstitution" },
  { key: "owner", labelKey: "investments.groupByOwner" },
  { key: "none", labelKey: "investments.groupByNone" },
] as const;

type GroupMode = typeof GROUP_MODES[number]["key"];

function toNumber(value: unknown) {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function startDateForMobileChart() {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() - 180);
  return date;
}

export type InvestmentsAccountsScope = "invest" | "other";

export async function InvestmentsAccountsView({
  searchParams,
  scope,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
  scope: InvestmentsAccountsScope;
}) {
  // 首屏这几样彼此没有数据依赖，全是「读请求上下文」：searchParams / 显示语言 / 账簿作用域 /
  // cookie / 本位币。串行 await 时每一步都要等上一步的往返结束才发下一步，手机弱网下被逐段
  // 放大；一次 Promise.all 并发发出，总耗时取决于最慢的那一个而不是五个之和。
  // 本位币依赖 ctx.householdId，所以链在 ctx 后面（同一批内完成，不额外多一个串行往返）。
  // 必须用 getCachedHouseholdScope：裸 getHouseholdScope 没有 cache() 包装，同请求内并发调两次
  // 会让作用域查询（getCurrentUser + prisma.household）跑两遍。
  const [params, t, ctx, cookieStore, baseCurrency] = await Promise.all([
    searchParams,
    getServerT(),
    getCachedHouseholdScope(),
    cookies(),
    getCachedHouseholdScope().then((scope) => getHouseholdBaseCurrency(scope.householdId)),
  ]);
  const { hidFilter } = ctx;
  // 时区不用 getRequestTimeZone()：它内部调的是「裸」的 getHouseholdScope()，并发时作用域查询
  // 会再跑一遍。这里直接用已有的 ctx 解析时区，少一次查库。
  const timeZone = await resolveHouseholdTimeZone(ctx.householdId);
  const groupByParam = typeof params.groupBy === "string" ? params.groupBy : "group";
  const groupBy = GROUP_MODES.some((mode) => mode.key === groupByParam) ? (groupByParam as GroupMode) : "group";
  const accountLabelFields = accountLabelFieldsFromCookieValue(cookieStore.get(ACCOUNT_LABEL_FIELDS_COOKIE)?.value);
  const isRedUp = (cookieStore.get("colorScheme")?.value ?? "red_up_green_down") === "red_up_green_down";
  const hideZeroCookie = cookieStore.get("mmh_investments_hide_zero")?.value;
  const hideZero = hideZeroCookie === "1" || hideZeroCookie === "true";
  const creditCardLabelMode = cookieStore.get("mmh_credit_card_label_mode")?.value === "full_name" ? "full_name" : "short_last4";
  const creditCardLabelTemplate = normalizeCreditCardLabelTemplate(
    cookieStore.get("mmh_credit_card_label_template")?.value,
    creditCardLabelMode,
  );
  const pnlCls = (n: number) => pnlClassFromRedUp(n, isRedUp);

  const [accounts, investBalById] = await Promise.all([
    prisma.account.findMany({
      where: {
        isActive: true,
        isPlaceholder: { not: true },
        kind: { in: INVEST_KINDS },
        ...(scope === "invest"
          ? { investProductType: { in: INVEST_PAGE_PRODUCT_TYPES } }
          : { investProductType: FundProductType.property }),
        ...hidFilter,
      },
      select: {
        id: true,
        name: true,
        kind: true,
        currency: true,
        investProductType: true,
        AccountGroup: { select: { id: true, name: true, sortOrder: true } },
        Institution: { select: { id: true, name: true } },
        User: { select: { id: true, name: true } },
      },
      orderBy: [{ AccountGroup: { sortOrder: "asc" } }, { name: "asc" }],
    }),
    loadInvestBalances(JSON.stringify(hidFilter)),
  ]);

  // 「其他」页还要列保险：保险现值走现金价值台账，不适用投资的成本/浮盈口径。
  const insuranceAccounts = scope === "other" ? await prisma.account.findMany({
    where: { isActive: true, isPlaceholder: { not: true }, kind: AccountKind.insurance, ...hidFilter },
    select: {
      id: true,
      name: true,
      kind: true,
      currency: true,
      investProductType: true,
      AccountGroup: { select: { id: true, name: true, sortOrder: true } },
      Institution: { select: { id: true, name: true } },
      User: { select: { id: true, name: true } },
    },
    orderBy: [{ AccountGroup: { sortOrder: "asc" } }, { name: "asc" }],
  }) : [];
  const insuranceDisplayBalances = insuranceAccounts.length > 0
    ? await computeInsuranceAccountDisplayBalances(insuranceAccounts.map((account) => account.id), hidFilter)
    : new Map<string, number>();

  const balanceMap = new Map(Object.entries(investBalById) as [string, InvestBalanceDetail][]);
  const investmentRows = accounts.map((account) => {
    const detail = balanceMap.get(account.id);
    const marketValue = detail?.marketValue ?? 0;
    const totalCost = detail?.totalCost ?? 0;
    // 货基成本只记本金，市值 − 成本是累计结转收益（已实现），不算浮盈。
    const moneyIncome = detail?.moneyFund ? detail.moneyFund.marketValue - detail.moneyFund.totalCost : 0;
    const floatingPnL = (detail?.floatingPnL ?? 0) - moneyIncome;
    const display = buildAccountDisplayOption({
      id: account.id,
      name: account.name,
      kind: account.kind,
      currency: account.currency,
      groupId: account.AccountGroup?.id,
      investProductType: account.investProductType,
      Institution: account.Institution,
      AccountGroup: account.AccountGroup,
    }, creditCardLabelTemplate, accountRenderSettings(accountLabelFields, baseCurrency));
    const accountLabel = display.label;
    const groupName = account.AccountGroup?.name?.trim() || t("investments.noOwner");
    // 机构是独立主体 → 全称；账户标签里的机构名（display.institutionName）才是简称。
    const institutionName = display.institutionFullName || t("investments.noInstitution");
    const ownerName = account.User?.name?.trim() || t("investments.unspecified");
    const productType = investProductTypeLabel(account.investProductType, t);

    return {
      id: account.id,
      label: accountLabel,
      hoverTitle: display.hoverTitle,
      groupName,
      groupSort: account.AccountGroup?.sortOrder ?? 9999,
      institutionName,
      ownerName,
      productType,
      investProductType: account.investProductType,
      marketValue,
      totalCost,
      floatingPnL,
      floatingRate: totalCost > 0 ? floatingPnL / totalCost : 0,
      showPerformance: true,
      // 所有投资账户都可以在移动端卡片下方就地展开持仓（非基金账户按需取数）。
      expandable: true,
      href: `/?accountId=${account.id}&view=${getInvestmentAccountView(account)}`,
    };
  });

  // 保险没有「成本/浮盈」这套口径，只展示现金价值；卡片与表格对它隐藏收益三列。
  const insuranceRows: typeof investmentRows = insuranceAccounts.map((account) => {
    const display = buildAccountDisplayOption({
      id: account.id,
      name: account.name,
      kind: account.kind,
      currency: account.currency,
      groupId: account.AccountGroup?.id,
      investProductType: account.investProductType,
      Institution: account.Institution,
      AccountGroup: account.AccountGroup,
    }, creditCardLabelTemplate, accountRenderSettings(accountLabelFields, baseCurrency));
    return {
      id: account.id,
      label: display.label,
      hoverTitle: display.hoverTitle,
      groupName: account.AccountGroup?.name?.trim() || t("investments.noOwner"),
      groupSort: account.AccountGroup?.sortOrder ?? 9999,
      institutionName: display.institutionFullName || t("investments.noInstitution"),
      ownerName: account.User?.name?.trim() || t("investments.unspecified"),
      productType: t("account.kind.insurance"),
      investProductType: account.investProductType,
      marketValue: insuranceDisplayBalances.get(account.id) ?? 0,
      totalCost: 0,
      floatingPnL: 0,
      floatingRate: 0,
      showPerformance: false,
      // 保险没有持仓列表，点卡片仍然进保险视图。
      expandable: false,
      href: `/?accountId=${account.id}&view=insurance`,
    };
  });

  const rows = [...investmentRows, ...insuranceRows];

  const hiddenZeroRowCount = rows.filter((row) => Math.abs(row.marketValue) < 0.005).length;
  const visibleRows = hideZero ? rows.filter((row) => Math.abs(row.marketValue) >= 0.005) : rows;

  const fundLikeAccountIds = accounts
    .filter((account) => FUND_LIKE_PRODUCT_TYPES.includes(account.investProductType as FundProductType))
    .map((account) => account.id);
  const moneyFundAccountIds = new Set(
    accounts
      .filter((account) => account.investProductType === FundProductType.money)
      .map((account) => account.id),
  );
  const chartStartDate = startDateForMobileChart();
  // 「确认日是否在未来」按账簿业务时区判断，容器 TZ 只是兜底。
  // 时区已在首屏解析过（见上方 timeZone），这里直接复用，不再 await。
  const businessTodayKey = todayDateBusinessYmd(timeZone);

  const [fundHoldings, fundTransactions, futureConfirmedBuys, futureConfirmedRedeems] = await Promise.all([
    fundLikeAccountIds.length > 0 ? prisma.fundHolding.findMany({
      where: { accountId: { in: fundLikeAccountIds } },
      orderBy: [{ accountId: "asc" }, { fundName: "asc" }, { fundCode: "asc" }],
    }) : Promise.resolve([]),
    fundLikeAccountIds.length > 0 ? prisma.fundTransaction.findMany({
      where: {
        ...hidFilter,
        fundAccountId: { in: fundLikeAccountIds },
        deletedAt: null,
      },
      orderBy: [{ applyDate: "desc" }, { createdAt: "desc" }],
    }) : Promise.resolve([]),
    // 确认日在未来的买入份额不能算持仓，这里把它的金额改成在途。
    loadFutureConfirmedBuyMap(fundLikeAccountIds, businessTodayKey),
    // 对称的另一侧：未来确认日的赎回已经扣了份额，但钱还没到账，读的时候加回来。
    loadFutureConfirmedRedeemMap(fundLikeAccountIds, businessTodayKey),
  ]);

  const fundCodes = Array.from(new Set([
    ...fundHoldings.map((holding) => holding.fundCode),
    ...fundTransactions.map((entry) => entry.fundCode),
  ])).filter(Boolean);
  const navRows = fundCodes.length > 0 ? await prisma.fundNavCache.findMany({
    where: { fundCode: { in: fundCodes }, navDate: { gte: chartStartDate } },
    orderBy: [{ fundCode: "asc" }, { navDate: "asc" }],
    select: { fundCode: true, navDate: true, nav: true, cumNav: true },
  }) : [];

  const navByFundCode = new Map<string, { date: string; nav: number; cumNav: number | null }[]>();
  for (const nav of navRows) {
    const list = navByFundCode.get(nav.fundCode) ?? [];
    list.push({ date: formatDateUtc(nav.navDate), nav: toNumber(nav.nav), cumNav: nav.cumNav == null ? null : toNumber(nav.cumNav) });
    navByFundCode.set(nav.fundCode, list);
  }

  const entriesByAccountFund = new Map<string, typeof fundTransactions>();
  for (const entry of fundTransactions) {
    const key = `${entry.fundAccountId}\u001f${entry.fundCode}`;
    const list = entriesByAccountFund.get(key) ?? [];
    list.push(entry);
    entriesByAccountFund.set(key, list);
  }

  const mobileDetails: MobileInvestmentAccountDetail[] = fundLikeAccountIds.map((accountId) => {
    const accountHoldings = fundHoldings.filter((holding) => holding.accountId === accountId);
    const holdingKeys = new Set(accountHoldings.map((holding) => holding.fundCode));
    const isMoneyAccount = moneyFundAccountIds.has(accountId);
    const holdings = accountHoldings
      .map((holding) => {
        const rawNav = holding.nav == null ? null : toNumber(holding.nav);
        // 货基按面值 1 元/份计价，成本只记本金；市值 − 成本是已实现的结转收益，不算浮盈。
        const nav = isMoneyAccount ? 1 : rawNav;
        const futureConfirmed = futureConfirmedBuys.get(futureConfirmHoldingKey(accountId, holding.fundCode));
        const pendingFromFutureConfirm = futureConfirmed?.cost ?? 0;
        // 确认日在未来的赎回：库里已经扣了份额/成本，这里加回来，等确认日过后自然消失。
        const futureRedeemUnits = futureConfirmedRedeems.get(futureConfirmHoldingKey(accountId, holding.fundCode))?.units ?? 0;
        // 确认日在未来的买入：份额未生效，金额记在途。
        const units = Math.max(0, toNumber(holding.units) - (futureConfirmed?.units ?? 0) + futureRedeemUnits);
        const cost = Math.max(0, toNumber(holding.cost) - toNumber(holding.pendingCost) - pendingFromFutureConfirm + toNumber(holding.avgCost) * futureRedeemUnits);
        const pendingCost = toNumber(holding.pendingCost) + pendingFromFutureConfirm;
        const totalCost = cost + pendingCost;
        const marketValue = (nav == null || units <= 0 ? cost : units * nav) + pendingCost;
        const floatingPnL = isMoneyAccount ? 0 : marketValue - totalCost;
        const key = `${accountId}\u001f${holding.fundCode}`;
        return {
          fundCode: holding.fundCode,
          fundName: holding.fundName ?? "",
          units,
          avgCost: toNumber(holding.avgCost),
          cost: totalCost,
          pendingCost,
          nav,
          marketValue,
          floatingPnL,
          floatingRate: totalCost > 0 ? floatingPnL / totalCost : 0,
          historicalProfit: toNumber(holding.historicalProfit),
          entries: (entriesByAccountFund.get(key) ?? []).slice(0, 30).map((entry) => ({
            id: entry.id,
            date: formatDateUtc(entry.applyDate),
            subtype: entry.fundSubtype,
            source: entry.source ?? "",
            amount: signedFundAmount(entry),
            nav: entry.nav == null ? null : toNumber(entry.nav),
            units: entry.units == null ? null : toNumber(entry.units),
            fee: entry.fee == null ? 0 : toNumber(entry.fee),
            realizedProfit: entry.realizedProfit == null ? null : toNumber(entry.realizedProfit),
          })),
          chart: navByFundCode.get(holding.fundCode) ?? [],
        };
      })
      .filter((holding) => holding.units > 0 || holding.pendingCost > 0 || holding.cost > 0);

    const cleared = Array.from(entriesByAccountFund.entries())
      .filter(([key]) => key.startsWith(`${accountId}\u001f`))
      .map(([key, entries]) => ({ fundCode: key.split("\u001f")[1] ?? "", entries }))
      .filter((item) => item.fundCode && !holdingKeys.has(item.fundCode))
      .map((item) => {
        const sorted = [...item.entries].sort((a, b) => a.applyDate.getTime() - b.applyDate.getTime() || a.id.localeCompare(b.id));
        const buyAmount = sorted.reduce((sum, entry) => (entry.fundSubtype === "buy" || entry.fundSubtype === "regular_invest" || entry.fundSubtype === "switch_in" || entry.fundSubtype === "dividend_reinvest") ? sum + Math.abs(toNumber(entry.grossAmount)) : sum, 0);
        const redeemAmount = sorted.reduce((sum, entry) => (entry.fundSubtype === "redeem" || entry.fundSubtype === "switch_out" || entry.fundSubtype === "dividend_cash") ? sum + Math.abs(toNumber(entry.arrivalAmount ?? entry.grossAmount)) : sum, 0);
        const historicalProfit = sorted.reduce((sum, entry) => sum + toNumber(entry.realizedProfit), 0);
        const firstDate = sorted[0]?.applyDate ? formatDateUtc(sorted[0].applyDate) : "";
        const clearedDate = sorted.at(-1)?.applyDate ? formatDateUtc(sorted.at(-1)!.applyDate) : "";
        return {
          fundCode: item.fundCode,
          fundName: sorted.find((entry) => entry.fundName)?.fundName ?? "",
          buyAmount,
          redeemAmount,
          historicalProfit,
          returnRate: buyAmount > 0 ? historicalProfit / buyAmount : 0,
          firstDate,
          clearedDate,
          entries: [...sorted].reverse().slice(0, 30).map((entry) => ({
            id: entry.id,
            date: formatDateUtc(entry.applyDate),
            subtype: entry.fundSubtype,
            source: entry.source ?? "",
            amount: signedFundAmount(entry),
            nav: entry.nav == null ? null : toNumber(entry.nav),
            units: entry.units == null ? null : toNumber(entry.units),
            fee: entry.fee == null ? 0 : toNumber(entry.fee),
            realizedProfit: entry.realizedProfit == null ? null : toNumber(entry.realizedProfit),
          })),
          chart: navByFundCode.get(item.fundCode) ?? [],
        };
      })
      .filter((item) => item.buyAmount > 0 || item.redeemAmount > 0 || item.entries.length > 0)
      .sort((a, b) => b.clearedDate.localeCompare(a.clearedDate));

    return { accountId, holdings, cleared };
  });

  const total = rows.reduce((sum, row) => sum + row.marketValue, 0);
  const totalFloatingPnL = rows.reduce((sum, row) => sum + row.floatingPnL, 0);
  const totalCost = rows.reduce((sum, row) => sum + row.totalCost, 0);
  const totalFloatingRate = totalCost > 0 ? totalFloatingPnL / totalCost : 0;

  const grouped = new Map<string, { label: string; sort: number; rows: typeof rows }>();
  for (const row of visibleRows) {
    const label =
      groupBy === "institution" ? row.institutionName :
      groupBy === "owner" ? row.ownerName :
      groupBy === "none" ? t("investments.allAccounts") :
      row.groupName;
    const sort = groupBy === "group" ? row.groupSort : label === t("investments.unspecified") || label === t("investments.noInstitution") || label === t("investments.noOwner") ? 9999 : 0;
    const current = grouped.get(label);
    if (current) current.rows.push(row);
    else grouped.set(label, { label, sort, rows: [row] });
  }

  const groups = Array.from(grouped.values()).sort((a, b) => a.sort - b.sort || a.label.localeCompare(b.label, "zh-Hans-CN"));
  for (const group of groups) {
    group.rows.sort((a, b) => b.marketValue - a.marketValue || a.label.localeCompare(b.label, "zh-Hans-CN"));
  }

  function modeHref(mode: GroupMode) {
    const q = new URLSearchParams();
    q.set("groupBy", mode);
    return `${scope === "other" ? "/other" : "/investments"}?${q.toString()}`;
  }

  function groupTotal(groupRows: typeof rows) {
    const marketValue = groupRows.reduce((sum, row) => sum + row.marketValue, 0);
    const totalCost = groupRows.reduce((sum, row) => sum + row.totalCost, 0);
    const floatingPnL = groupRows.reduce((sum, row) => sum + row.floatingPnL, 0);
    const floatingRate = totalCost > 0 ? floatingPnL / totalCost : 0;
    return { marketValue, totalCost, floatingPnL, floatingRate };
  }

  function fmtRate(value: number) {
    return formatPercent(value);
  }

  return (
    <>
    <div className="h-full desktop:hidden">
      <MobileInvestments
        rows={visibleRows}
        hideZero={hideZero}
        hiddenCount={hiddenZeroRowCount}
        details={mobileDetails}
        total={total}
        totalCost={totalCost}
        totalFloatingPnL={totalFloatingPnL}
        isRedUp={isRedUp}
        activeTab={scope === "other" ? "other" : "overview"}
      />
    </div>
    <div className="hidden h-full desktop:block">
    <div className="flex-1 min-h-0 overflow-auto bg-transparent p-4 md:p-5">
      <div className="mx-auto flex max-w-5xl flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <Link href="/" className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-500 hover:bg-slate-50">
              <ArrowLeft size={17} />
            </Link>
            <div className="min-w-0">
              <h1 className="text-base font-semibold text-slate-900">{t(scope === "other" ? "investments.otherTitle" : "investments.title")}</h1>
              <p className="mt-0.5 text-xs text-slate-500">
                {t(scope === "other" ? "investments.otherSummary" : "investments.summary", { count: visibleRows.length, groupCount: groups.length })}
                {hideZero && hiddenZeroRowCount > 0 ? ` · ${t("investments.hiddenCount", { count: hiddenZeroRowCount })}` : ""}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <InvestmentsHideZeroToggle initialChecked={hideZero} />
            <div className="flex items-center rounded-lg bg-slate-100 p-0.5">
              {GROUP_MODES.map((mode) => (
                <Link
                  key={mode.key}
                  href={modeHref(mode.key)}
                  className={`h-7 rounded-md px-3 text-xs leading-7 transition-colors ${groupBy === mode.key ? "bg-white font-medium text-blue-700 shadow-sm" : "text-slate-600 hover:text-slate-900"}`}
                >
                  {t(mode.labelKey)}
                </Link>
              ))}
            </div>
          </div>
        </div>

        <div className="grid grid-cols-3 gap-3">
          <div className="rounded-lg border border-slate-200 bg-white px-4 py-3">
            <div className="text-xs text-slate-500">{t("investments.totalLabel")}</div>
            <div className="mt-1 text-lg font-semibold tabular-nums text-slate-900">{formatMoney(total)}</div>
          </div>
          <div className="rounded-lg border border-slate-200 bg-white px-4 py-3">
            <div className="text-xs text-slate-500">{t("invest.floatingPnL")}</div>
            <div className={`mt-1 text-lg font-semibold tabular-nums ${pnlCls(totalFloatingPnL)}`}>{formatMoney(totalFloatingPnL)}</div>
          </div>
          <div className="rounded-lg border border-slate-200 bg-white px-4 py-3">
            <div className="text-xs text-slate-500">{t("invest.floatingRate")}</div>
            <div className={`mt-1 text-lg font-semibold tabular-nums ${pnlCls(totalFloatingRate)}`}>{fmtRate(totalFloatingRate)}</div>
          </div>
        </div>

        <div className="space-y-3">
          {groups.map((group) => {
            const gt = groupTotal(group.rows);
            return (
              <details key={group.label} className="group overflow-hidden rounded-lg border border-slate-200 bg-white">
                <summary className="flex cursor-pointer select-none list-none flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-4 py-2.5 transition-colors hover:bg-slate-100 [&::-webkit-details-marker]:hidden">
                  <div className="min-w-0">
                    <div className="truncate text-sm font-semibold text-slate-800">{group.label}</div>
                    <div className="mt-0.5 text-xs text-slate-400">{t("invest.accountCount", { count: group.rows.length })}</div>
                  </div>
                  <div className="flex items-center gap-4">
                    <div className="grid grid-cols-3 gap-5 text-right text-xs">
                      <div>
                        <div className="text-slate-400">{t("investments.marketValue")}</div>
                        <div className="mt-0.5 font-semibold tabular-nums text-slate-800">{formatMoney(gt.marketValue)}</div>
                      </div>
                      <div>
                        <div className="text-slate-400">{t("investments.floatingProfit")}</div>
                        <div className={`mt-0.5 font-semibold tabular-nums ${pnlCls(gt.floatingPnL)}`}>{formatMoney(gt.floatingPnL)}</div>
                      </div>
                      <div>
                        <div className="text-slate-400">{t("invest.floatingRate")}</div>
                        <div className={`mt-0.5 font-semibold tabular-nums ${pnlCls(gt.floatingRate)}`}>{fmtRate(gt.floatingRate)}</div>
                      </div>
                    </div>
                    <span className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-600 shadow-sm group-open:bg-slate-100">
                      <span className="group-open:hidden">{t("common.expand")}</span>
                      <span className="hidden group-open:inline">{t("common.collapse")}</span>
                      <ChevronDown size={15} className="shrink-0 text-slate-400 transition-transform group-open:rotate-180" />
                    </span>
                  </div>
                </summary>
                <div className="divide-y divide-slate-100">
                  {group.rows.map((row) => (
                    <Link key={row.id} href={row.href} title={row.hoverTitle} className="grid grid-cols-[minmax(0,1fr)_120px_120px_86px] items-center gap-3 px-4 py-3 hover:bg-blue-50/40">
                      <div className="min-w-0">
                        <div className="truncate text-sm font-medium text-slate-800" title={row.hoverTitle}>{row.label}</div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-400">
                          {groupBy !== "group" ? <span className="rounded bg-slate-100 px-1.5 py-0.5 text-slate-500">{row.groupName}</span> : null}
                          {groupBy !== "institution" ? <span>{row.institutionName}</span> : null}
                          {groupBy !== "owner" ? <span>{row.ownerName}</span> : null}
                          <span>{row.productType}</span>
                        </div>
                      </div>
                      <div className="text-right">
                        <div className="text-[11px] text-slate-400">{t("investments.marketValue")}</div>
                        <div className="text-xs font-semibold tabular-nums text-slate-800">{formatMoney(row.marketValue)}</div>
                      </div>
                      <div className="text-right">
                        <div className="text-[11px] text-slate-400">{t("investments.floatingProfit")}</div>
                        <div className={`text-xs font-semibold tabular-nums ${row.showPerformance === false ? "text-slate-300" : pnlCls(row.floatingPnL)}`}>
                          {row.showPerformance === false ? "—" : formatMoney(row.floatingPnL)}
                        </div>
                      </div>
                      <div className={`text-right text-xs font-semibold tabular-nums ${row.showPerformance === false ? "text-slate-300" : pnlCls(row.floatingRate)}`}>
                        {row.showPerformance === false ? "—" : fmtRate(row.floatingRate)}
                      </div>
                    </Link>
                  ))}
                </div>
              </details>
            );
          })}
          {visibleRows.length === 0 && (
            <div className="rounded-lg border border-slate-200 bg-white py-8 text-center text-sm text-slate-400">
              {hideZero && hiddenZeroRowCount > 0
                ? t("investments.allHidden", { count: hiddenZeroRowCount })
                : t("invest.noAccounts")}
            </div>
          )}
        </div>
      </div>
    </div>
    </div>
    </>
  );
}
