import { AccountKind, TransactionType } from "@prisma/client";

import { buildAccountDisplayOption,
  DEFAULT_CREDIT_CARD_LABEL_TEMPLATE,
  type AccountLabelField, accountRenderSettings } from "@/lib/account-display";
import { normalizeCurrency } from "@/lib/currency";
import { toNumber, todayDateBusinessYmd } from "@/lib/date-utils";
import { resolveHouseholdTimeZone } from "@/lib/server/business-time-zone";
import { z } from "zod";
import { loadReportSnapshots, monthSlot } from "@/lib/server/report-snapshots";
import { prisma } from "@/lib/db/prisma";
import { getAccountDisplayDomain, visibleCurrencyRows } from "@/lib/account-display-policy";
import { translate } from "@/lib/i18n-core";
// Registers en-US / ja-JP for the overview copy this module renders directly.
import "@/lib/server/i18n-catalogs";
import { accumulateInvestmentEntry, createInvestmentTotals, investmentAccountReturn } from "@/lib/server/investment-return";
import { loadInvestmentProfitReport } from "@/lib/server/investment-profit-report";
import { loadAccountDisplayBalances } from "@/lib/server/account-display-balances";
import { summarizeLiabilityBalances } from "@/lib/server/liability-display-summary";
import { loadAssetMonthEndLevels } from "@/lib/server/asset-flow-trend";
import { buildFxConverter } from "@/lib/server/fx-rates";
import type { HouseholdContext } from "@/lib/server/household-scope";
import { isLegacyDepositAccount, isPureInvestmentAccount } from "@/lib/account-kind-utils";
import { isOpeningOrBalanceAdjustment } from "@/lib/transaction-semantics";
import { getIncomeExpenseStatisticAmount } from "@/lib/transaction-statistics";
import type { DisplayLanguage } from "@/lib/client/appPreferences";

const DAILY_KIND_ORDER: string[] = [
  AccountKind.cash,
  AccountKind.bank_debit,
  AccountKind.ewallet,
  "deposit",
  AccountKind.other,
];

type AssetDistributionItem = {
  kind: string;
  label: string;
  value: number;
  pct: number;
};

/** 一根月份柱：`month` 为 `YYYY-MM`，金额已折算到本位币。 */
type MonthlyCashFlowRow = {
  month: string;
  income: number;
  expense: number;
};

/** 资产统计表一行：月末净资产快照（成本/市值两口径），金额折算到本位币。 */
export type OverviewAssetLevelRow = {
  month: string;
  netAssetCost: number;
  netAssetMarketValue: number;
  insurance: number;
  propertyCost: number;
  propertyMarket: number;
  settlement: number;
};

/** 投资盈亏表一行：当月投资总盈亏（投资收益报表月桶口径），金额折算到本位币。 */
export type OverviewInvestPnLRow = {
  month: string;
  totalProfit: number;
};

type AccountListRow = {
  /** 行内看不到的信息（所有人/类型/非本位币），仅在非空时用于 title。 */
  hoverTitle?: string;
  id: string;
  name: string;
  kind: string;
  /** Display balance in the account's own currency. */
  balance: number;
  groupName: string;
  institutionName: string;
  /** Currency the account is denominated in. */
  currency: string;
  /** Same balance restated in the household base currency; null when no rate is available. */
  convertedBalance: number | null;
  /** Rate used for the conversion; null when the rate is missing. */
  fxRate: number | null;
  fxRateDate: string | null;
  /** True when the account currency differs from the base currency and no rate was available. */
  fxRateMissing: boolean;
  /**
   * 多币种层级（2026-10-18）：`parentId` 非空的子账户不参与资产/净值合计 ——
   * 它已经被父账户代表，重复计入就是双计。行本身仍留在列表里，方便下钻。
   */
  parentId?: string | null;
  /** 父账户（聚合账户）：余额 = 子户按本位币折算合计，不来自明细。 */
  isAggregate?: boolean;
};

type CreditAccountRow = AccountListRow & {
  creditLimit: number;
  availableLimit: number;
  billingDay: number | null;
  repaymentDay: number | null;
  creditBillMode: "separate" | "consolidated" | "supplementary";
  currentAmount: number;
  currentBill: number;
  paid: number;
  remain: number;
  dueDate: string | null;
  /** Base-currency mirrors; null when the card's currency has no rate. */
  convertedCreditLimit: number | null;
  convertedCurrentBill: number | null;
  convertedPaid: number | null;
  convertedCurrentAmount: number | null;
};

export type AccountTypeTotals = {
  cash: number;
  bankDebit: number;
  ewallet: number;
  deposit: number;
  investmentMarketValue: number;
  investmentCost: number;
  investmentFloatingPnL: number;
  fixedAssetMarketValue: number;
  fixedAssetCost: number;
  creditUsed: number;
  creditLimit: number;
  creditAvailable: number;
  creditCurrentAmount: number;
  creditCurrentBill: number;
  loan: number;
  loanReceivable: number;
  insuranceAsset: number;
  other: number;
  liquidAssets: number;
  liabilities: number;
  dailyNetWorth: number;
  /**
   * 资金类账户合计 = 现金 + 借记卡 + 电子钱包 + 存款（与侧边栏「资产」分组、
   * /assets 页的 ASSET_KINDS 同一口径，不含「其他资产」）。
   *
   * 与 `dailyNetWorth` 的区别：后者是「日常口径的净财富」（还加了往来款应收、
   * 减了贷款与信用卡已用），用在「总净值」的拆解上；而「资金账户」这张卡
   * 只表示资金类账户本身（2026-12-06 用户：「资金账户卡片就是资金类账户，
   * 不要包括往来款、贷款、投资、保险」）。
   */
  dailyAccountsTotal: number;
  totalNetWorth: number;
};

type FixedAssetRow = {
  /** 行内看不到的信息（所有人/类型/非本位币），仅在非空时用于 title。 */
  hoverTitle?: string;
  accountId: string;
  name: string;
  assetType: string | null;
  groupName: string;
  /** Market value in the account's own currency. */
  marketValue: number;
  cost: number;
  floatingPnL: number;
  floatingPnLRate: number;
  currency: string;
  /** Market value restated in the household base currency; null when no rate is available. */
  convertedMarketValue: number | null;
  fxRate: number | null;
  fxRateDate: string | null;
  fxRateMissing: boolean;
};

type TopPositionRow = {
  /** 行内看不到的信息（所有人/类型/非本位币），仅在非空时用于 title。 */
  hoverTitle?: string;
  accountId?: string;
  investProductType?: string | null;
  fundCode: string;
  name: string;
  /** Values in the account's own currency. */
  marketValue: number;
  floatingPnL: number;
  floatingPnLRate: number;
  currency?: string;
  /** Base-currency mirrors; null when the account currency has no rate. */
  convertedMarketValue?: number | null;
  convertedFloatingPnL?: number | null;
  fxRate?: number | null;
  fxRateMissing?: boolean;
};

type OverviewSummary = {
  netWorth: number;
  floatingPnL: number;
  totalCost: number;
  monthIncome: number;
  monthExpense: number;
  assetDistribution: AssetDistributionItem[];
  accountList: AccountListRow[];
  topPositions: TopPositionRow[];
  investmentAccountList: TopPositionRow[];
  investmentAccountCount: number;
  insuranceAccountCount: number;
  dailyNetWorth: number;
  dailyAssetDistribution: AssetDistributionItem[];
  dailyAccountList: AccountListRow[];
  creditAccountList: CreditAccountRow[];
  liabilityAccountList: AccountListRow[];
  /**
   * 近 12 个月（含本月，按业务日截止）收支柱形图的数据。
   * 口径与 `monthIncome` / `monthExpense` 完全一致 —— 同一遍分桶得出，
   * 最后一个桶就是本月，别再另写一套统计（否则柱形图和「本月收入」卡片会对不上）。
   */
  monthlyCashFlow: MonthlyCashFlowRow[];
  /** 资产统计表：与 `monthlyCashFlow` 同一套滚动 12 个月的月末净资产快照。 */
  assetLevels: OverviewAssetLevelRow[];
  /** 投资盈亏表：与 `monthlyCashFlow` 同一套滚动 12 个月的逐月投资盈亏。 */
  investPnLRows: OverviewInvestPnLRow[];
  accountTypeTotals: AccountTypeTotals;
  creditUsedTotal: number;
  creditLimitTotal: number;
  creditAvailableTotal: number;
  creditCurrentAmountTotal: number;
  creditCurrentBillTotal: number;
  investmentMarketValue: number;
  investmentCost: number;
  investmentFloatingPnL: number;
  investmentFloatingPnLRate: number;
  /** All-time floating plus realized returns, including closed positions, matching the invest page. */
  investmentTotalReturn: number;
  /** Current-year investment returns, matching the investment-profit-report year mode. */
  investmentThisYearProfit: number;
  fixedAssetAccountList: FixedAssetRow[];
  fixedAssetCount: number;
  fixedAssetMarketValue: number;
  fixedAssetCost: number;
  fixedAssetFloatingPnL: number;
  fixedAssetFloatingPnLRate: number;
  insuranceAsset: number;
  baseCurrency: string;
  missingFxCurrencies: string[];
};

function dateToIso(date: Date | null | undefined) {
  return date ? date.toISOString().slice(0, 10) : null;
}

function buildDistribution(rows: AccountListRow[], language: DisplayLanguage) {
  const totals = new Map<string, number>();
  for (const kind of DAILY_KIND_ORDER) totals.set(kind, 0);

  for (const row of rows) {
    // 子账户已由父账户代表，重复计入资产分布就是双计。
    if (row.parentId) continue;
    totals.set(row.kind, (totals.get(row.kind) ?? 0) + (row.convertedBalance ?? 0));
  }

  // 负数不是资产：既不进横条长度，也不进占比分母。
  const totalPositive = DAILY_KIND_ORDER.reduce(
    (sum, kind) => sum + Math.max(0, totals.get(kind) ?? 0),
    0,
  );

  return DAILY_KIND_ORDER
    .filter((kind) => (totals.get(kind) ?? 0) > 0)
    .map((kind) => {
      const value = totals.get(kind) ?? 0;
      return {
        kind,
        label: translate(language, `account.kind.${kind}`),
        value,
        pct: totalPositive > 0 ? (value / totalPositive) * 100 : 0,
      };
    })
    .sort((a, b) => b.value - a.value);
}

function overviewMonths(todayYear: number, todayMonth: number) {
  return Array.from({ length: 12 }, (_, offset) => {
    const cursor = new Date(Date.UTC(todayYear, todayMonth - 1 - (11 - offset), 1));
    return `${cursor.getUTCFullYear()}-${String(cursor.getUTCMonth() + 1).padStart(2, "0")}`;
  });
}

export async function getOverviewMonths(ctx: HouseholdContext) {
  const today = todayDateBusinessYmd(await resolveHouseholdTimeZone(ctx.householdId));
  return overviewMonths(Number(today.slice(0, 4)), Number(today.slice(5, 7)));
}

export async function loadOverviewAssets(ctx: HouseholdContext, assetFlowMonths: string[]) {
  const assetLevelsMap = await loadAssetMonthEndLevels(ctx, { months: assetFlowMonths });
  const assetLevels: OverviewAssetLevelRow[] = assetFlowMonths.flatMap((month) => {
    const levels = assetLevelsMap.get(month);
    return levels ? [{ month, ...levels }] : [];
  });
  return { assetLevels };
}

export async function loadOverviewInvestment(ctx: HouseholdContext, assetFlowMonths: string[], language: DisplayLanguage) {
  if (!assetFlowMonths.length) return { investPnLRows: [], investmentThisYearProfit: 0 };
  // 投资收益月报表按自然年出桶（1–12 月）；滚动 12 个月窗口跨年时要把覆盖到的
  // 每一年都取齐，否则只拿最后一个月所在年份的桶，窗口里上一年度的月份会整段丢失。
  const years = Array.from(new Set(assetFlowMonths.map((month) => Number(month.slice(0, 4)))))
    .filter((year) => Number.isInteger(year))
    .sort((a, b) => a - b);
  const reports = await Promise.all(years.map((year) => loadInvestmentProfitReport(
    ctx,
    { period: "month", year, month: 1, fundValuationMode: "daily_nav_delta" },
    language,
  )));
  const rowsByMonth = new Map<string, OverviewInvestPnLRow>();
  for (const report of reports) {
    for (const row of report.rows) rowsByMonth.set(row.key, { month: row.key, totalProfit: row.totalProfit });
  }
  const investPnLRows: OverviewInvestPnLRow[] = assetFlowMonths.flatMap((month) => {
    const row = rowsByMonth.get(month);
    return row ? [row] : [];
  });
  // 「本年投资收益」仍按窗口最后一个月所在自然年的报表合计。
  const currentYear = Number(assetFlowMonths[assetFlowMonths.length - 1].slice(0, 4));
  const currentYearReport = reports[years.indexOf(currentYear)];
  return { investPnLRows, investmentThisYearProfit: currentYearReport?.totals.totalProfit ?? 0 };
}

// The public summary still returns the complete report. Web renders the core first.
export async function computeOverviewSummary(
  ctx: HouseholdContext,
  creditCardLabelTemplate: string = DEFAULT_CREDIT_CARD_LABEL_TEMPLATE,
  language: DisplayLanguage = "zh-CN",
  options?: { accountLabelFields?: AccountLabelField[] | null },
): Promise<OverviewSummary> {
  const core = await computeOverviewCore(ctx, creditCardLabelTemplate, language, options);
  const months = core.monthlyCashFlow.map(({ month }) => month);
  const assets = await loadOverviewAssets(ctx, months);
  const investment = await loadOverviewInvestment(ctx, months, language);
  return { ...core, ...assets, ...investment };
}

export async function computeOverviewCore(
  ctx: HouseholdContext,
  creditCardLabelTemplate: string = DEFAULT_CREDIT_CARD_LABEL_TEMPLATE,
  language: DisplayLanguage = "zh-CN",
  options?: { accountLabelFields?: AccountLabelField[] | null },
): Promise<Omit<OverviewSummary, "assetLevels" | "investPnLRows" | "investmentThisYearProfit">> {
  const { hidFilter } = ctx;
  const accountLabelFields = options?.accountLabelFields ?? null;
  // 「本月/本年」按账簿设置的时区取：UTC getter 在月初 00:00–08:00 还停在上个月。
  const businessToday = todayDateBusinessYmd(await resolveHouseholdTimeZone(ctx.hidFilter.householdId));
  const todayYear = Number(businessToday.slice(0, 4));
  const todayMonth = Number(businessToday.slice(5, 7));
  const monthEnd = new Date(Date.UTC(todayYear, todayMonth, 1));
  // 本月收支只能算到今天：未来记账（预约的转账 / 还没到发生的收支）不是已实现的
  // 统计，提前计入会让「本月收入/支出」比余额先动 —— 同一笔钱在余额里不存在、
  // 在统计里却已经发生。余额口径（computeAccountDisplayBalances）本来就截到今天。
  const [capYear, capMonth, capDay] = businessToday.split("-").map(Number);
  const businessTomorrow = new Date(Date.UTC(capYear, capMonth - 1, capDay + 1));
  const monthQueryEnd = businessTomorrow < monthEnd ? businessTomorrow : monthEnd;

  const accounts = await prisma.account.findMany({
    where: { isActive: true, isPlaceholder: { not: true }, ...hidFilter },
    select: {
      id: true,
      name: true,
      kind: true,
      groupId: true,
      balance: true,
      currency: true,
      fixedAssetType: true,
      creditLimit: true,
      billingDay: true,
      repaymentDay: true,
      creditBillMode: true,
      // 附属卡：卡别决定账单归属；billMode=supplementary 仅作历史数据兼容。
      cardRole: true,
      institutionId: true,
      // 附属卡：余额/账单周期并入主卡，概览合计按主卡去重。
      primaryCardId: true,
      numberMasked: true,
      investProductType: true,
      // 多币种层级：父账户代表子账户参与统计，子账户不进合计。
      parentId: true,
      isAggregate: true,
      Institution: { select: { name: true, shortName: true } },
      AccountGroup: { select: { name: true } },
    },
    orderBy: [{ kind: "asc" }, { name: "asc" }],
  });

  const fx = await buildFxConverter(
    ctx.householdId,
    accounts.map((account) => account.currency),
  );

  const currencyOf = (account: { currency?: string | null }) => normalizeCurrency(account.currency);

  const legacyDepositAccounts = accounts.filter(isLegacyDepositAccount);
  const fixedAssetAccounts = accounts.filter(account => getAccountDisplayDomain(account) === "fixed_asset");
  const investmentOnlyAccounts = accounts.filter(account => getAccountDisplayDomain(account) === "investment");
  const creditAccounts = accounts.filter(account => getAccountDisplayDomain(account) === "credit");
  const liabilityAccounts = accounts.filter(account => getAccountDisplayDomain(account) === "liability");
  const insuranceAccounts = accounts.filter(account => getAccountDisplayDomain(account) === "insurance");
  const dailyBaseAccounts = accounts.filter(account => {
    const domain = getAccountDisplayDomain(account);
    return (domain === "funds" || domain === "other_asset") && !isLegacyDepositAccount(account);
  });
  const dailyAccounts = [
    ...dailyBaseAccounts.map((account) => ({ ...account, summaryKind: account.kind as string })),
    ...legacyDepositAccounts.map((account) => ({ ...account, summaryKind: "deposit" })),
  ];

  // 「本月收入 / 支出 / 结余」的统计口径**保持原样**（含往来款账户的进出）：用户只要求
  // 资金账户卡不再列往来款，没要求改月度收支。所以这里另留一份含 settlement 的集合，
  // 只给下面那段月度流水统计用，别再复用到展示列表上。
  const monthlyStatAccounts = [
    ...accounts
      .filter(
        (account) =>
          !isPureInvestmentAccount(account) &&
          !isLegacyDepositAccount(account) &&
          account.kind !== AccountKind.bank_credit &&
          account.kind !== AccountKind.loan &&
          account.kind !== AccountKind.insurance,
      )
      .map((account) => ({ ...account, summaryKind: account.kind as string })),
    ...legacyDepositAccounts.map((account) => ({ ...account, summaryKind: "deposit" })),
  ];
  const monthlyStatAccountIds = monthlyStatAccounts.map((account) => account.id);
  const monthlyStatCurrencyByAccountId = new Map(
    monthlyStatAccounts.map((account) => [account.id, currencyOf(account)]),
  );
  const {
    balanceByAccountId, creditOutstandingByAccountId, investmentByAccountId: investBalByAccountId,
    creditBillStorageIdByAccountId: creditStorageIdByAccountId, foreignConvertedByAccountId,
    transactedAccountIds,
  } = await loadAccountDisplayBalances(ctx, accounts);
  const liabilityDisplaySummary = summarizeLiabilityBalances(liabilityAccounts, balanceByAccountId, fx);

  // 近 12 个月收支：与「本月收入/支出」同一遍统计（分桶后本月桶就是原来的两个数字），
  // 所以窗口从当月扩到滚动 12 个月，而不是另写一套口径 —— 否则柱形图和卡片会对不上。
  const cashFlowMonths = overviewMonths(todayYear, todayMonth);
  const cashInputs = JSON.stringify([fx.baseCurrency, [...monthlyStatAccountIds].sort().map(id => {
    const currency = monthlyStatCurrencyByAccountId.get(id);
    return [id, currency, fx.rateOf(currency)?.rate ?? null];
  })]);
  const statAccountIdSet = new Set(monthlyStatAccountIds);
  const cashRows = await loadReportSnapshots(ctx, "cash", cashFlowMonths.map(period => ({
    period, slot: monthSlot("cash", period), inputs: cashInputs, live: period === businessToday.slice(0, 7),
  })), z.object({ month: z.string(), income: z.number(), expense: z.number() }), async missing => {
    const buckets = new Map(missing.map(month => [month, { month, income: 0, expense: 0 }]));
    if (!statAccountIdSet.size) return buckets;
    // Merge adjacent misses so a cold open still uses one contiguous date range.
    const ranges: { date: { gte: Date; lt: Date } }[] = [];
    for (const period of missing) {
      const [year, month] = period.split("-").map(Number);
      const gte = new Date(Date.UTC(year, month - 1, 1));
      const lt = new Date(Math.min(Date.UTC(year, month, 1), monthQueryEnd.getTime()));
      const previous = ranges.at(-1);
      if (previous && previous.date.lt.getTime() === gte.getTime()) previous.date.lt = lt;
      else ranges.push({ date: { gte, lt } });
    }
    const monthEntries = await prisma.txRecord.findMany({
      where: {
        deletedAt: null,
        ...hidFilter,
        AND: { OR: ranges },
        OR: [
          { accountId: { in: monthlyStatAccountIds } },
          { toAccountId: { in: monthlyStatAccountIds } },
        ],
      },
      select: { type: true, source: true, amount: true, accountId: true, toAccountId: true, date: true },
    });

    for (const entry of monthEntries) {
      if (isOpeningOrBalanceAdjustment(entry)) continue;
      const amount = toNumber(entry.amount);
      const isToStat = statAccountIdSet.has(entry.toAccountId ?? "");
      const isFromStat = statAccountIdSet.has(entry.accountId);
      const convertFor = (value: number, accountId: string | null | undefined) =>
        fx.convertForTotal(value, monthlyStatCurrencyByAccountId.get(accountId ?? ""));

      let income = 0;
      let expense = 0;
      if (entry.type === TransactionType.income) {
        // 收入记录的「收款账户」写在 accountId（amount 正数=流入该账户），toAccountId 只有
        // 转账 / 投资才有值 —— 库里 5000+ 条 income 的 toAccountId 全是 null。曾经这里按
        // isToStat + toAccountId 判断，等于把收入一律丢掉：柱形图收入柱恒为 0、「本月收入」
        // 恒为 0.00。报表页同样按 `toAccountId ?? accountId` 兜底，两边口径要对齐。
        const statAccountId = isFromStat ? entry.accountId : isToStat ? entry.toAccountId : null;
        if (statAccountId) {
          income = convertFor(getIncomeExpenseStatisticAmount(entry.type, amount), statAccountId);
        }
      } else if (entry.type === TransactionType.expense && isFromStat) {
        expense = convertFor(getIncomeExpenseStatisticAmount(entry.type, amount), entry.accountId);
      } else if (entry.type === TransactionType.transfer) {
        if (isToStat && !isFromStat) income = Math.abs(convertFor(amount, entry.toAccountId));
        if (isFromStat && !isToStat) expense = Math.abs(convertFor(amount, entry.accountId));
      }
      if (income === 0 && expense === 0) continue;

      const date = entry.date;
      const key = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
      const bucket = buckets.get(key);
      if (!bucket) continue;
      bucket.income += income;
      bucket.expense += expense;
    }
    return buckets;
  });
  const monthlyCashFlow = Array.from(cashRows.values());
  const currentMonth = cashRows.get(businessToday.slice(0, 7));
  const monthIncome = currentMonth?.income ?? 0;
  const monthExpense = currentMonth?.expense ?? 0;

  const displaySettings = accountRenderSettings(accountLabelFields, fx.baseCurrency);
  const dailyRows = dailyAccounts.map((account) => {
    const display = buildAccountDisplayOption(
      {
        currency: account.currency,
        id: account.id,
        name: account.name,
        kind: account.kind,
        numberMasked: account.numberMasked,
        groupId: account.groupId,
        investProductType: account.investProductType,
        Institution: account.Institution,
        AccountGroup: account.AccountGroup ? { id: "", name: account.AccountGroup.name } : null,
      },
      creditCardLabelTemplate,
      displaySettings,
    );

    const accountCurrency = currencyOf(account);
    const balance = balanceByAccountId.get(account.id) ?? 0;
    const rate = fx.rateOf(accountCurrency);

    return {
      id: account.id,
      name: display.label,
      hoverTitle: display.tableHoverTitle,
      kind: account.summaryKind,
      balance,
      groupName: account.AccountGroup?.name?.trim() || translate(language, "invest.noOwner"),
      institutionName: display.institutionName,
      currency: accountCurrency,
      convertedBalance: fx.convert(balance, accountCurrency),
      fxRate: rate?.rate ?? null,
      fxRateDate: rate?.rateDate ?? null,
      fxRateMissing: fx.isMissing(accountCurrency),
      parentId: account.parentId ?? null,
      isAggregate: account.isAggregate === true,
      hasTransactions: transactedAccountIds.has(account.id),
    };
  });

  const dailyAccountList = visibleCurrencyRows(dailyRows, fx.baseCurrency);

  const creditAccountById = new Map(creditAccounts.map((account) => [account.id, account]));
  const cycleAccountIds = [...new Set(creditStorageIdByAccountId.values())].filter(id => !creditAccountById.get(id)?.isAggregate);
  const currentCycles =
    cycleAccountIds.length > 0
      ? await prisma.creditCardCycle.findMany({
          where: { accountId: { in: cycleAccountIds }, isCurrentCycle: true },
          select: { accountId: true, statementMonth: true, expenseAbs: true, income: true, effectiveBill: true, paid: true, cumulativeRemain: true, cumulativeOverpaid: true, dueDate: true },
        })
      : [];
  const cycleByAccountId = new Map(currentCycles.map((cycle) => [cycle.accountId, cycle]));

  const creditAccountsByStorageId = new Map<string, typeof creditAccounts>();
  for (const account of creditAccounts) {
    const storageId = creditStorageIdByAccountId.get(account.id) ?? account.id;
    const list = creditAccountsByStorageId.get(storageId) ?? [];
    list.push(account);
    creditAccountsByStorageId.set(storageId, list);
  }
  // 父卡 -> 其下币种子户的账单存储 id（去重：同币种合并账单的子户归到同一份账单）。
  const childStorageIdsByParentId = new Map<string, string[]>();
  for (const account of creditAccounts) {
    if (account.isAggregate || !account.parentId) continue;
    const parent = creditAccountById.get(account.parentId);
    if (!parent || !parent.isAggregate) continue;
    const storageId = creditStorageIdByAccountId.get(account.id) ?? account.id;
    const list = childStorageIdsByParentId.get(parent.id) ?? [];
    if (!list.includes(storageId)) list.push(storageId);
    childStorageIdsByParentId.set(parent.id, list);
  }
  type CreditLedgerMetrics = {
    currency: string;
    cycle: (typeof currentCycles)[number] | undefined;
    balance: number;
    currentBill: number;
    currentAmount: number;
    paid: number;
    dueDate: string | null;
  };
  const creditMetricsByStorageId = new Map<string, CreditLedgerMetrics>();
  for (const [storageId, groupAccounts] of creditAccountsByStorageId) {
    const storageAccount = groupAccounts.find((account) => account.id === storageId) ?? groupAccounts[0];
    if (storageAccount.isAggregate) continue;
    const groupCurrency = currencyOf(storageAccount);
    const cycle = cycleByAccountId.get(storageId);
    const foreignConverted = cycle?.statementMonth
      ? foreignConvertedByAccountId.get(storageId)?.get(cycle.statementMonth) ?? 0
      : 0;
    const balance = creditOutstandingByAccountId.get(storageAccount.id) ?? 0;
    creditMetricsByStorageId.set(storageId, {
      currency: groupCurrency,
      cycle,
      balance,
      currentBill: toNumber(cycle?.effectiveBill) + foreignConverted,
      currentAmount: toNumber(cycle?.income) - toNumber(cycle?.expenseAbs),
      paid: toNumber(cycle?.paid),
      dueDate: dateToIso(cycle?.dueDate),
    });
  }
  const creditAccountList: CreditAccountRow[] = Array.from(creditAccountsByStorageId.entries()).map(([storageId, groupAccounts]) => {
    const storageAccount = groupAccounts.find((account) => account.id === storageId) ?? groupAccounts[0];
    // 单卡组即使挂在合并模式下也不该显示成机构名，否则同一机构会出现两行同名账单。
    const isConsolidatedGroup = groupAccounts.length > 1;
    const display = buildAccountDisplayOption(
      {
        id: storageAccount.id,
        name: storageAccount.name,
        kind: storageAccount.kind,
        currency: storageAccount.currency,
        numberMasked: storageAccount.numberMasked,
        groupId: storageAccount.groupId,
        Institution: storageAccount.Institution,
        AccountGroup: storageAccount.AccountGroup ? { id: "", name: storageAccount.AccountGroup.name } : null,
      },
      creditCardLabelTemplate,
      displaySettings,
    );
    const institutionName = display.institutionName;
    const consolidatedInstitutionName =
      storageAccount.Institution?.name?.trim() ||
      storageAccount.Institution?.shortName?.trim() ||
      institutionName;

    if (storageAccount.isAggregate) {
      // 多币种信用卡父卡：各币种子户账单折本位币汇总，再折回父卡币种作为「自身币种」金额；
      // 行内展示（converted*）直接用本位币汇总，避免再乘一次父卡汇率。
      const childMetrics = (childStorageIdsByParentId.get(storageId) ?? [])
        .map((childStorageId) => creditMetricsByStorageId.get(childStorageId))
        .filter((metrics): metrics is CreditLedgerMetrics => !!metrics);
      const sumBase = (pick: (metrics: CreditLedgerMetrics) => number): number | null => {
        let total = 0;
        for (const metrics of childMetrics) {
          const value = fx.convert(pick(metrics), metrics.currency);
          if (value == null) return null;
          total += value;
        }
        return Math.round(total * 100) / 100;
      };
      const parentCurrency = currencyOf(storageAccount);
      const parentRate = fx.rateOf(parentCurrency)?.rate ?? null;
      const baseCurrentBill = sumBase((metrics) => metrics.currentBill) ?? 0;
      const baseCurrentAmount = sumBase((metrics) => metrics.currentAmount) ?? 0;
      const basePaid = sumBase((metrics) => metrics.paid) ?? 0;
      const toParent = (baseAmount: number) => (parentRate == null || parentRate === 0 ? baseAmount : baseAmount / parentRate);
      const balance = creditOutstandingByAccountId.get(storageAccount.id) ?? 0;
      const currentBill = toParent(baseCurrentBill);
      const currentAmount = toParent(baseCurrentAmount);
      const paid = toParent(basePaid);
      const creditLimit = toNumber(storageAccount.creditLimit);
      const groupRate = fx.rateOf(parentCurrency);
      const convert = (amount: number) => fx.convert(amount, parentCurrency);
      return {
        id: storageId,
        name: display.label,
        kind: storageAccount.kind,
        balance,
        groupName: storageAccount.AccountGroup?.name?.trim() || translate(language, "invest.noOwner"),
        institutionName,
        currency: parentCurrency,
        convertedBalance: convert(balance),
        fxRate: groupRate?.rate ?? null,
        fxRateDate: groupRate?.rateDate ?? null,
        fxRateMissing: fx.isMissing(parentCurrency) || childMetrics.some((metrics) => fx.isMissing(metrics.currency)),
        creditLimit,
        availableLimit: Math.max(0, creditLimit - Math.max(0, balance)),
        currentAmount,
        billingDay: storageAccount.billingDay,
        repaymentDay: storageAccount.repaymentDay,
        creditBillMode: storageAccount.creditBillMode,
        currentBill,
        paid,
        remain: toParent(sumBase((metrics) => toNumber(metrics.cycle?.cumulativeRemain)) ?? 0),
        dueDate: childMetrics[0]?.dueDate ?? null,
        convertedCreditLimit: convert(creditLimit),
        convertedCurrentBill: sumBase((metrics) => metrics.currentBill),
        convertedPaid: sumBase((metrics) => metrics.paid),
        convertedCurrentAmount: sumBase((metrics) => metrics.currentAmount),
        parentId: null,
        isAggregate: true,
      };
    }

    const groupCurrency = currencyOf(storageAccount);
    const groupRate = fx.rateOf(groupCurrency);
    const convert = (amount: number) => fx.convert(amount, groupCurrency);
    const creditLimit = groupAccounts.reduce((sum, account) => sum + toNumber(account.creditLimit), 0);
    const metrics = creditMetricsByStorageId.get(storageId);
    const cycle = metrics?.cycle;
    const balance = metrics?.balance ?? 0;
    const currentBill = metrics?.currentBill ?? 0;
    const currentAmount = metrics?.currentAmount ?? 0;
    const paid = metrics?.paid ?? 0;

    return {
      id: storageId,
      name: isConsolidatedGroup && consolidatedInstitutionName ? consolidatedInstitutionName : display.label,
      kind: storageAccount.kind,
      balance,
      groupName: storageAccount.AccountGroup?.name?.trim() || translate(language, "invest.noOwner"),
      institutionName: isConsolidatedGroup ? consolidatedInstitutionName : institutionName,
      currency: groupCurrency,
      convertedBalance: convert(balance),
      fxRate: groupRate?.rate ?? null,
      fxRateDate: groupRate?.rateDate ?? null,
      fxRateMissing: fx.isMissing(groupCurrency),
      creditLimit,
      availableLimit: Math.max(0, creditLimit - Math.max(0, balance)),
      currentAmount,
      billingDay: storageAccount.billingDay,
      repaymentDay: storageAccount.repaymentDay,
      creditBillMode: isConsolidatedGroup ? "consolidated" : storageAccount.creditBillMode,
      currentBill,
      paid,
      remain: toNumber(cycle?.cumulativeRemain),
      dueDate: dateToIso(cycle?.dueDate),
      // Base-currency mirrors of the amounts this card renders; null when the rate is missing.
      convertedCreditLimit: convert(creditLimit),
      convertedCurrentBill: convert(currentBill),
      convertedPaid: convert(paid),
      convertedCurrentAmount: convert(currentAmount),
      parentId: storageAccount.parentId ?? null,
      isAggregate: false,
    };
  });

  const liabilityAccountList: AccountListRow[] = liabilityAccounts.map((account) => {
    const display = buildAccountDisplayOption(
      {
        id: account.id,
        name: account.name,
        kind: account.kind,
        numberMasked: account.numberMasked,
        groupId: account.groupId,
        Institution: account.Institution,
        AccountGroup: account.AccountGroup ? { id: "", name: account.AccountGroup.name } : null,
      },
      creditCardLabelTemplate,
      displaySettings,
    );
    const accountCurrency = currencyOf(account);
    const balance = balanceByAccountId.get(account.id) ?? 0;
    const rate = fx.rateOf(accountCurrency);

    return {
      id: account.id,
      name: display.label,
      hoverTitle: display.tableHoverTitle,
      kind: account.kind,
      balance,
      groupName: display.groupName,
      institutionName: display.institutionName,
      currency: accountCurrency,
      convertedBalance: fx.convert(balance, accountCurrency),
      fxRate: rate?.rate ?? null,
      fxRateDate: rate?.rateDate ?? null,
      fxRateMissing: fx.isMissing(accountCurrency),
    };
  });

  // Aggregates are base-currency sums: amounts without a rate contribute 0 instead of
  // being added at face value, so a missing FX rate can never inflate net worth.
  // 只统计根账户：子账户已经被父账户代表，再计入就是双计（2026-10-18 用户裁定）。
  const sumConverted = (rows: AccountListRow[], predicate: (row: AccountListRow) => boolean) =>
    rows
      .filter((row) => !row.parentId && predicate(row))
      .reduce((sum, row) => sum + (row.convertedBalance ?? 0), 0);

  const cash = sumConverted(dailyAccountList, (account) => account.kind === AccountKind.cash);
  const bankDebit = sumConverted(dailyAccountList, (account) => account.kind === AccountKind.bank_debit);
  const ewallet = sumConverted(dailyAccountList, (account) => account.kind === AccountKind.ewallet);
  const deposit = sumConverted(dailyAccountList, (account) => account.kind === "deposit");
  const other = sumConverted(dailyAccountList, (account) => account.kind === AccountKind.other);

  const loan = liabilityDisplaySummary.totalPayable;
  const loanReceivable = liabilityDisplaySummary.totalReceivable;

  // 多币种子户已由父卡汇总代表，合计只统计根账户（与资金账户同一口径），避免双计。
  const creditTotalRows = creditAccountList.filter((account) => !account.parentId);
  const creditUsedTotal = creditTotalRows.reduce((sum, account) => sum + Math.max(0, account.convertedBalance ?? 0), 0);
  const creditLimitTotal = creditTotalRows.reduce((sum, account) => sum + (account.convertedCreditLimit ?? 0), 0);
  const creditAvailableTotal = Math.max(0, creditLimitTotal - creditUsedTotal);
  const creditCurrentAmountTotal = creditTotalRows.reduce((sum, account) => sum + (account.convertedCurrentAmount ?? 0), 0);
  const creditCurrentBillTotal = creditTotalRows.reduce((sum, account) => sum + (account.convertedCurrentBill ?? 0), 0);

  const liquidAssets = cash + bankDebit + ewallet + deposit + Math.max(0, other);
  const liabilities = loan + creditUsedTotal;
  const dailyNetWorth = liquidAssets + loanReceivable + Math.min(0, other) - liabilities;
  // 「资金账户」卡片的数字：只把这些账户自己加起来，负数照算（现金透支就是负的），
  // 不掺往来款、不抵贷款/信用卡、不含「其他资产」—— 那是「总净值」的算法，不是
  // 资金账户的余额。
  const dailyAccountsTotal = cash + bankDebit + ewallet + deposit;
  const dailyAssetDistribution = buildDistribution(dailyAccountList, language);

  // Only accounts without a fund profit projection need the cash-flow fallback.
  const investmentIds = investmentOnlyAccounts
    .filter(account => investBalByAccountId.get(account.id)?.fundRealizedProfit == null)
    .map(account => account.id);
  const investmentTotals = createInvestmentTotals(investmentOnlyAccounts.map(account => account.id));
  if (investmentIds.length > 0) {
    const batchSize = 1000;
    let cursor: string | undefined;
    while (true) {
      const entries = await prisma.txRecord.findMany({
        where: {
          ...hidFilter,
          OR: [{ accountId: { in: investmentIds } }, { toAccountId: { in: investmentIds } }],
          deletedAt: null,
          date: { lt: businessTomorrow },
          type: TransactionType.investment,
        },
        select: { id: true, accountId: true, toAccountId: true, amount: true, fundFee: true, fundSubtype: true, source: true },
        orderBy: { id: "asc" },
        take: batchSize,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      for (const entry of entries) accumulateInvestmentEntry(investmentTotals, entry);
      if (entries.length < batchSize) break;
      cursor = entries[entries.length - 1].id;
    }
  }

  let investmentRealizedPnL = 0;
  const investmentAccountList: TopPositionRow[] = investmentOnlyAccounts
    .map((account) => {
      const detail = investBalByAccountId.get(account.id);
      const accountCurrency = currencyOf(account);
      const marketValue = detail?.marketValue ?? 0;
      const totalCost = detail?.totalCost ?? 0;
      const { floatingPnL, realizedPnL } = investmentAccountReturn(investmentTotals.get(account.id)!, detail);
      investmentRealizedPnL += fx.convertForTotal(realizedPnL, accountCurrency);
      const display = buildAccountDisplayOption(
        {
          id: account.id,
          name: account.name,
          kind: account.kind,
          numberMasked: account.numberMasked,
          groupId: account.groupId,
          investProductType: account.investProductType,
          Institution: account.Institution,
          AccountGroup: account.AccountGroup ? { id: "", name: account.AccountGroup.name } : null,
        },
        creditCardLabelTemplate,
        displaySettings,
      );
      return {
        accountId: account.id,
        investProductType: account.investProductType,
        fundCode: "",
        name: display.label,
        hoverTitle: display.tableHoverTitle,
        marketValue,
        floatingPnL,
        floatingPnLRate: totalCost > 0 ? floatingPnL / totalCost : 0,
        currency: accountCurrency,
        convertedMarketValue: fx.convert(marketValue, accountCurrency),
        convertedFloatingPnL: fx.convert(floatingPnL, accountCurrency),
        fxRate: fx.rateOf(accountCurrency)?.rate ?? null,
        fxRateMissing: fx.isMissing(accountCurrency),
      };
    })
    .sort((a, b) => (b.convertedMarketValue ?? 0) - (a.convertedMarketValue ?? 0));

  const investmentMarketValue = investmentAccountList.reduce((sum, row) => sum + (row.convertedMarketValue ?? 0), 0);
  const investmentCost = investmentOnlyAccounts.reduce(
    (sum, account) => sum + fx.convertForTotal(investBalByAccountId.get(account.id)?.totalCost ?? 0, currencyOf(account)),
    0,
  );
  const investmentFloatingPnL = investmentAccountList.reduce((sum, row) => sum + (row.convertedFloatingPnL ?? 0), 0);
  const investmentFloatingPnLRate = investmentCost > 0 ? investmentFloatingPnL / investmentCost : 0;

  const investmentTotalReturn = investmentFloatingPnL + investmentRealizedPnL;

  const fixedAssetAccountList: FixedAssetRow[] = fixedAssetAccounts
    .map((account) => {
      const detail = investBalByAccountId.get(account.id);
      const accountCurrency = currencyOf(account);
      const marketValue = detail?.marketValue ?? 0;
      const cost = detail?.totalCost ?? 0;
      const floatingPnL = detail?.floatingPnL ?? 0;
      const rate = fx.rateOf(accountCurrency);
      const display = buildAccountDisplayOption(
        {
          id: account.id,
          name: account.name,
          kind: account.kind,
          numberMasked: account.numberMasked,
          groupId: account.groupId,
          investProductType: account.investProductType,
          Institution: account.Institution,
          AccountGroup: account.AccountGroup ? { id: "", name: account.AccountGroup.name } : null,
        },
        creditCardLabelTemplate,
        displaySettings,
      );
      return {
        accountId: account.id,
        name: display.label,
        hoverTitle: display.tableHoverTitle,
        assetType: account.fixedAssetType ?? null,
        groupName: account.AccountGroup?.name?.trim() || translate(language, "invest.noOwner"),
        marketValue,
        cost,
        floatingPnL,
        floatingPnLRate: cost > 0 ? floatingPnL / cost : 0,
        currency: accountCurrency,
        convertedMarketValue: fx.convert(marketValue, accountCurrency),
        fxRate: rate?.rate ?? null,
        fxRateDate: rate?.rateDate ?? null,
        fxRateMissing: fx.isMissing(accountCurrency),
      };
    })
    .sort((a, b) => (b.convertedMarketValue ?? 0) - (a.convertedMarketValue ?? 0));

  const fixedAssetMarketValue = fixedAssetAccountList.reduce((sum, row) => sum + (row.convertedMarketValue ?? 0), 0);
  const fixedAssetCost = fixedAssetAccounts.reduce(
    (sum, account) => sum + fx.convertForTotal(investBalByAccountId.get(account.id)?.totalCost ?? 0, currencyOf(account)),
    0,
  );
  const fixedAssetFloatingPnL = fixedAssetMarketValue - fixedAssetCost;
  const fixedAssetFloatingPnLRate = fixedAssetCost > 0 ? fixedAssetFloatingPnL / fixedAssetCost : 0;

  const insuranceAsset = insuranceAccounts.reduce(
    (sum, account) => sum + fx.convertForTotal(balanceByAccountId.get(account.id) ?? 0, currencyOf(account)),
    0,
  );
  const totalNetWorth = dailyNetWorth + investmentMarketValue + fixedAssetMarketValue + insuranceAsset;

  const accountTypeTotals: AccountTypeTotals = {
    cash,
    bankDebit,
    ewallet,
    deposit,
    investmentMarketValue,
    investmentCost,
    investmentFloatingPnL,
    fixedAssetMarketValue,
    fixedAssetCost,
    creditUsed: creditUsedTotal,
    creditLimit: creditLimitTotal,
    creditAvailable: creditAvailableTotal,
    creditCurrentAmount: creditCurrentAmountTotal,
    creditCurrentBill: creditCurrentBillTotal,
    loan,
    loanReceivable,
    insuranceAsset,
    other,
    liquidAssets,
    liabilities,
    dailyNetWorth,
    dailyAccountsTotal,
    totalNetWorth,
  };

  return {
    netWorth: totalNetWorth,
    floatingPnL: investmentFloatingPnL,
    totalCost: investmentCost,
    monthIncome,
    monthExpense,
    assetDistribution: dailyAssetDistribution,
    accountList: dailyAccountList,
    topPositions: investmentAccountList.slice(0, 5),
    investmentAccountList,
    investmentAccountCount: investmentOnlyAccounts.length,
    insuranceAccountCount: insuranceAccounts.length,
    dailyNetWorth,
    dailyAssetDistribution,
    dailyAccountList,
    creditAccountList,
    liabilityAccountList,
    monthlyCashFlow,
    accountTypeTotals,
    creditUsedTotal,
    creditLimitTotal,
    creditAvailableTotal,
    creditCurrentAmountTotal,
    creditCurrentBillTotal,
    investmentMarketValue,
    investmentCost,
    investmentFloatingPnL,
    investmentFloatingPnLRate,
    investmentTotalReturn,
    fixedAssetAccountList,
    fixedAssetCount: fixedAssetAccounts.length,
    fixedAssetMarketValue,
    fixedAssetCost,
    fixedAssetFloatingPnL,
    fixedAssetFloatingPnLRate,
    insuranceAsset,
    baseCurrency: fx.baseCurrency,
    missingFxCurrencies: fx.missingCurrencies,
  };
}
