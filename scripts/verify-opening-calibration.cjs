const assert = require('node:assert/strict');
const stub = (path, exports) => { require.cache[require.resolve('../src/lib/' + path)] = { exports }; };
const ctx = { householdId: 'test', hidFilter: { householdId: 'test' }, user: null };
const today = new Date(new Date().toISOString().slice(0, 10));
const date = new Date('2025-01-06');
const accounts = ['fund', 'money'].map(id => ({ id, name: id, kind: 'investment', investProductType: id, currency: 'CNY' }));
const cash = { id: 'cash', name: 'Cash', kind: 'cash', currency: 'CNY' };
const settlement = { id: 'debt', name: 'Debt', kind: 'settlement', currency: 'CNY' };
const rows = [];
let postings = [];
let holdings = [];
let selectedRows = 0;
function businessRow(account, source, units, day, grossAmount = 0, realizedProfit = null) {
  const applyDate = new Date(date.getTime() + day * 86400000);
  return {
    id: account.id + day, fundAccountId: account.id, fundCode: account.id, Account: account,
    source, units: Math.abs(units), fundSubtype: units > 0 ? 'buy' : 'redeem', grossAmount, realizedProfit,
    applyDate, confirmDate: applyDate, createdAt: applyDate, cashFlows: [], EntryBusinessLink: [],
  };
}
for (const account of accounts) {
  rows.push(businessRow(account, 'opening', 1000, 0, 1000));
  rows.push(businessRow(account, 'fund_units_reconcile', -100, 1, 0, 0));
}
rows.push(businessRow(accounts[1], 'fund_units_reconcile', 10, 2, 0, 10));
rows.push(businessRow(accounts[1], 'money_fund_income', 2, 3, 0, 2));
const prisma = {
  category: { findMany: async () => [] },
  account: { findMany: async ({ where }) => {
    assert.equal(where.householdId, ctx.householdId);
    return where.kind ? accounts.filter(a => !where.id || where.id.in.includes(a.id)) : [cash, settlement, ...accounts];
  } },
  txRecord: {
    aggregate: async () => ({ _min: { date } }),
    findMany: async ({ where, select }) => {
      assert.equal(where.householdId, ctx.householdId);
      if (where.type === 'investment') return [];
      if (where.OR[0].date) return postings.map(r => ({ ...r, date, EntryTag: [] }));
      return postings.filter(r => where.OR.some(x => Object.entries(x).some(([k, v]) => v.in.includes(r[k]))) &&
        r.date >= where.date.gte && r.date < where.date.lt).map(r => Object.fromEntries(Object.keys(select).map(k => [k, r[k]])));
    },
  },
  fundHolding: { findMany: async ({ where }) => holdings.filter(h => where.accountId.in.includes(h.accountId)) },
  fundTransaction: {
    aggregate: async () => ({ _min: { applyDate: date } }),
    findMany: async ({ where }) => {
      const selected = rows.filter(r => {
        if (where.fundAccountId && !where.fundAccountId.in.includes(r.fundAccountId)) return false;
        if (where.Account && r.Account.investProductType !== where.Account.investProductType) return false;
        if (where.applyDate?.lt && r.applyDate >= where.applyDate.lt) return false;
        if (where.applyDate?.gte && r.applyDate < where.applyDate.gte) return false;
        if (where.applyDate?.lte && r.applyDate > where.applyDate.lte) return false;
        if (where.confirmDate?.gt) return r.confirmDate > where.confirmDate.gt && where.fundSubtype?.in?.includes(r.fundSubtype);
        if (where.fundSubtype === 'buy') return false;
        if (where.OR?.[0].confirmDate) return r.confirmDate >= where.OR[0].confirmDate.gte;
        if (where.OR?.[0].source) return where.OR.some(rule => r.source === rule.source && (!rule.fundSubtype || r.fundSubtype === rule.fundSubtype));
        return true;
      });
      selectedRows += selected.length;
      return selected;
    },
  },
  wealthTransaction: { findMany: async () => [] },
  fundNavCache: { findMany: async () => [] },
};
stub('db/prisma', { prisma });
stub('server/i18n-catalogs', {});
stub('server/business-time-zone', { resolveHouseholdTimeZone: async () => 'UTC' });
stub('server/asset-flow-trend', { loadAssetMonthEndLevels: async () => new Map() });
stub('server/fx-rates', { buildFxConverter: async () => ({ baseCurrency: 'CNY', convert: n => n, convertForTotal: n => n,
  rateOf: () => null, isMissing: () => false, missingCurrencies: [] }) });
stub('fund/navCache', { getEffectiveLatestFundNavMap: async () => new Map() });
stub('fund/fundProfile', { getFundProfileNameMap: async () => new Map(), getFundProfiles: async () => [],
  getFundNavDateOffsets: async () => new Map(), fundNavTargetDateForOffset: ({ referenceDate }) => referenceDate.toISOString().slice(0, 10) });
const { calculateFundPositionsFromEntries } = require('../src/lib/fund/recalcPosition');
const { deriveClosedCycles } = require('../src/lib/fund/closed-cycles');
const { computeInvestBalances } = require('../src/lib/invest-balance');
const { loadFundAccountMoneyIncomeEntries, loadFundStatisticSourceEntries } = require('../src/lib/server/investment-statistic-sources');
const { getInvestmentStatisticItems } = require('../src/lib/transaction-statistics');
const { loadInvestmentProfitReport } = require('../src/lib/server/investment-profit-report');
stub('server/account-display-balances', { loadAccountDisplayBalances: async () => ({
  balanceByAccountId: new Map([['debt', postings[0].amount]]), creditBillStorageIdByAccountId: new Map(),
  investmentByAccountId: await computeInvestBalances(ctx, accounts.map(a => a.id)),
}) });
const { computeOverviewSummary } = require('../src/lib/server/overview-summary');

async function checkStatisticsApi() {
  stub('server/api-auth', { getApiHouseholdScope: async () => ctx });
  stub('server/household-preferences', { getHouseholdTimeZone: async () => 'UTC' });
  stub('server/i18n', { getServerT: async () => key => key });
  stub('server/statistics-currency', { buildStatisticsCurrencyConverter: async () => ({
    convert: (_, value) => value, convertItems: (_, items) => items,
  }) });
  stub('default-categories', { ...require('../src/lib/default-categories'), normalizeDefaultCategoryHierarchyForHousehold: async () => {} });
  const { GET } = require('../src/app/api/v1/statistics/route');
  const response = await GET({ nextUrl: new URL('http://localhost/api/v1/statistics?year=2025') });
  const body = await response.json();
  assert.equal(response.status, 200, body.error);
  assert.equal(body.data.totalIncome, 60, '48 ordinary + 10 positive calibration + 2 daily income');
  assert.equal(body.data.totalExpense, 17);
  assert.equal(body.data.totalInvestPnL, 0, 'no duplicate income in investment profit');
}

async function checkInvestPage() {
  const property = { id: 'house', name: 'Home', kind: 'investment', investProductType: 'property', currency: 'CNY' };
  const before = await computeOverviewSummary(ctx);
  accounts.push(property);
  prisma.propertyAsset = { findMany: async () => [{ accountId: 'house', cost: 100000, marketValue: 100000 }] };
  stub('server/household-scope', { getHouseholdScope: async () => ctx });
  stub('server/account-label-fields', { ACCOUNT_LABEL_FIELDS_COOKIE: 'labels', accountLabelFieldsFromCookieValue: () => null });
  require.cache[require.resolve('next/headers')] = { exports: { cookies: async () => ({ get: () => undefined }) } };
  const after = await computeOverviewSummary(ctx);
  assert.equal(after.fixedAssetMarketValue, 100000);
  assert.equal(after.fixedAssetFloatingPnL, 0);
  assert.equal(after.investmentTotalReturn, 12);
  assert.equal(after.netWorth - before.netWorth, 100000);
  const InvestPage = require('../src/app/(sidebar)/invest/page').default;
  function propsFor(node, key) {
    if (node?.props?.[key]) return node.props;
    const children = node?.props?.children;
    if (!children) return null;
    return Array.isArray(children) ? children.map(child => propsFor(child, key)).find(Boolean) : propsFor(children, key);
  }
  const overview = propsFor(await InvestPage({ searchParams: Promise.resolve({}) }), 'totals');
  assert.equal(overview.totals.realizedPnL + overview.totals.floatingPnL, 12, 'a fixed asset without a cash leg is not investment profit');
  assert.deepEqual(overview.rows.map(row => row.id), ['fund', 'money']);
  const stats = propsFor(await InvestPage({ searchParams: Promise.resolve({ tab: 'stats' }) }), 'pnlList');
  assert.equal(stats.pnlList.reduce((sum, item) => sum + item.profit, 0), 12);
  accounts.pop();
}

async function run() {
  for (const account of accounts) {
    const transactions = rows.filter(r => r.fundAccountId === account.id);
    const entries = transactions.map(r => ({ ...r, amount: -r.grossAmount, subtype: r.fundSubtype, confirmDate: r.confirmDate.toISOString().slice(0, 10) }));
    for (const method of ['moving_avg', 'fifo', 'lifo']) {
      const { holdings: positions } = calculateFundPositionsFromEntries(entries, 2, method, account.id === 'money');
      const h = positions.get(account.id);
      assert.equal(h.cost, 900);
      assert.equal(h.historicalProfit, account.id === 'money' ? 12 : 0);
      if (method === 'moving_avg') holdings.push({ ...h, accountId: account.id, fundCode: account.id, nav: 1, avgCost: h.cost / h.units });
    }
    const last = businessRow(account, 'manual', account.id === 'money' ? -912 : -900, 4, 920, account.id === 'money' ? 8 : 20);
    const cycles = deriveClosedCycles([...transactions, last].map(r => ({ ...r, date: r.applyDate.toISOString().slice(0, 10), order: 0 })));
    assert.equal(cycles[0].realizedProfit, 20);
    assert.equal(cycles[0].totalRedeemAmount, 920);
  }
  const range = { start: date, endExclusive: new Date('2026-01-01') };
  const income = entries => entries.flatMap(getInvestmentStatisticItems).reduce((sum, item) => sum + item.amount, 0);
  assert.equal(income(await loadFundAccountMoneyIncomeEntries(ctx, { ...range, includeUnitIncreases: true })), 12);
  assert.equal(income([...await loadFundStatisticSourceEntries(ctx, range), ...await loadFundAccountMoneyIncomeEntries(ctx, range)]), 12);
  assert.deepEqual(await loadFundAccountMoneyIncomeEntries(ctx, { ...range, accountIds: [] }), []);
  for (const fundValuationMode of ['daily_nav_delta', 'profit']) {
    const report = await loadInvestmentProfitReport(ctx, { period: 'month', year: 2025, month: 1, fundValuationMode });
    assert.equal(report.totals.totalProfit, 12, fundValuationMode);
  }
  for (const amount of [10000, -10000]) {
    const base = { accountId: 'cash', toAccountId: null, type: 'income', date: today };
    postings = [
      { ...base, accountId: 'debt', type: 'transfer', source: 'opening', amount },
      { ...base, source: 'initialization', amount: 500 }, { ...base, source: 'balance_reconcile', amount: 200 },
      { ...base, type: 'investment', source: 'opening', amount: 1000, realizedProfit: 1000, fundSubtype: 'buy' },
      { ...base, source: null, amount: 48, reconciledBalance: 500 }, { ...base, type: 'expense', amount: -17 },
    ];
    const summary = await computeOverviewSummary(ctx);
    assert.equal(summary.liabilityAccountList[0].balance, amount);
    assert.equal(summary.monthIncome, 48);
    assert.equal(summary.monthExpense, 17);
    assert.equal(summary.monthlyCashFlow.at(-1).expense, 17);
    assert.equal(summary.investmentTotalReturn, 12);
    assert.equal(summary.investmentMarketValue, 1812);
  }
  await checkStatisticsApi();
  await checkInvestPage();
  const future = businessRow(accounts[0], 'manual', -10, 1, 15, 5);
  future.confirmDate = new Date('2099-01-01');
  rows.push(future);
  Object.assign(holdings[0], { units: 890, cost: 890, historicalProfit: 5 });
  for (const extra of [0, 10000]) {
    for (let i = 0; i < extra; i++) rows.push({ ...future, fundAccountId: 'other' });
    selectedRows = 0;
    const balance = (await computeInvestBalances(ctx, ['fund'])).get('fund');
    assert.equal(balance.fundRealizedProfit, 0);
    assert.equal(balance.marketValue, 900);
    assert.equal(selectedRows, 2);
  }
  console.log('Opening and calibration guard passed');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
