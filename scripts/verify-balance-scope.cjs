const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');

// Exercise the production loader and route handlers with isolated data and request context.
const mock = (path, exports) => { require.cache[require.resolve(path)] = { exports }; };
const ctx = { householdId: 'test', hidFilter: { householdId: 'test' }, user: null };
const rows = ['a', 'b', 'c'].map((id, i) => ({
  id, name: 'Alex', kind: 'settlement', isActive: true, householdId: ctx.householdId,
  counterpartyId: i === 2 ? 'second' : 'first', Counterparty: { shortName: 'Alex', type: 'person' },
  currency: i === 1 ? 'USD' : 'CNY', balance: i === 0 ? 100 : -100,
}));
const history = Array.from({ length: 100000 }, (_, i) => ({
  id: String(i), accountId: 'b', type: 'transfer', amount: 1, date: new Date(0), source: 'transfer',
}));
const requests = [];
let historyRows = 0;
let includeInterest = false;
const plans = [];
const prisma = {
  account: { findMany: async ({ where }) => {
    if (where.kind === 'bank_credit' || where.id?.in.includes('card')) return [card];
    assert.equal(where.householdId, ctx.householdId);
    requests.push(where.id?.in);
    return rows.filter(r => !where.id || where.id.in.includes(r.id));
  } },
  regularInvestPlan: { findMany: async ({ where }) => { requests.push(where.accountId.in); return plans; } },
  loanRateAdjustment: { findMany: async () => [] },
  billOverride: { findMany: async () => [] },
  creditCardCycle: { findMany: async () => [{ accountId: 'card', statementMonth: '2026-01',
    effectiveBill: 100, isCurrentCycle: true, cumulativeRemain: 60, cumulativeOverpaid: 0 }] },
  txRecord: { findMany: async ({ where }) => {
    const ids = where.accountId?.in ?? where.OR[0].accountId.in;
    requests.push(ids);
    const result = where.source ? [] : history.filter(r => ids.includes(r.accountId));
    historyRows += result.length;
    return result;
  } },
};
mock('../src/lib/db/prisma', { prisma });
mock('../src/lib/server/household-preferences', { getHouseholdPreferences: async () => ({ loanDebtIncludesUnpaidInterest: includeInterest }) });
const { loadAccountDisplayBalances, netWorthContributions } = require('../src/lib/server/account-display-balances');
const { encodeScheduledTaskMemo } = require('../src/lib/scheduled-task');
const { computeInvestBalances } = require('../src/lib/invest-balance');
const card = { id: 'card', kind: 'bank_credit', currency: 'CNY', isActive: true, householdId: 'test' };
const { buildLiabilityRowsViewData, applyLiabilityRowEntryMetrics } = require('../src/lib/server/liability-view-data');
const { loadLiabilityLedger } = require('../src/lib/server/liability-db-chain');
const { summarizeLiabilitySchedule } = require('../src/lib/liability');
const { balanceRefreshScope, financeChangeAffectsAccount } = require('../src/lib/client/refresh');
const { fetchScopedAccountBalances } = require('../src/lib/client/account-balances-fetch');
const { summarizeLiabilityBalances } = require('../src/lib/server/liability-display-summary');

async function verifyCardPosting() {
  const { resolveMultiCurrencyPostingAccount, resolveTransferArrivalAccount } = require('../src/lib/server/account-hierarchy');
  const parent = { ...card, id: 'root', isAggregate: true, allowForeignCurrency: true };
  const children = ['CNY', 'USD'].map(currency => ({ ...card, id: 'card-' + currency, parentId: parent.id, currency }));
  const debit = { ...card, id: 'debit', kind: 'bank_debit', allowForeignCurrency: true };
  prisma.account.findFirst = async ({ where }) => [parent, ...children, debit].find(account =>
    Object.entries(where).every(([key, value]) => account[key] === value)) ?? null;
  for (const currency of [null, 'CNY', 'USD']) {
    const result = await resolveMultiCurrencyPostingAccount({ householdId: 'test', accountId: 'root', currency });
    assert.equal(result.account.id, 'card-' + (currency ?? 'CNY'));
  }
  const fromCard = await resolveTransferArrivalAccount({ householdId: 'test', fromAccountId: 'root',
    fromCurrency: 'CNY', fromIsAggregate: true, fromAccountKind: 'bank_credit', fromCurrencyOverride: 'USD',
    toAccountId: 'debit', paidAmountAbs: 5, fundArrivalAmount: 35 });
  assert.equal(fromCard.fromAccountId, 'card-USD');
  assert.equal(fromCard.fundArrivalAmount, 35);
  const toCard = await resolveTransferArrivalAccount({ householdId: 'test', fromAccountId: 'debit',
    fromCurrency: 'CNY', fromAccountKind: 'bank_debit', toAccountId: 'root', arrivalCurrency: 'USD',
    paidAmountAbs: 35, fundArrivalAmount: 5 });
  assert.equal(toCard.toAccountId, 'card-USD');
  assert.equal(toCard.fundArrivalAmount, 5);
}

async function verifyRefresh() {
  assert.equal(balanceRefreshScope({}), 'full');
  assert.equal(financeChangeAffectsAccount({ accountIds: [] }, 'a'), false);
  assert.equal(financeChangeAffectsAccount({ accountIds: ['b'] }, 'a'), false);
  assert.equal(financeChangeAffectsAccount({ accountIds: ['b'] }, 'a', ['b']), true);
  for (const event of [{ accountIds: [] }, { accountIds: [' '] }, { balanceChanged: false },
    { balanceAccountIds: [], accountIds: ['b'] }]) assert.deepEqual(balanceRefreshScope(event), []);
  assert.deepEqual(balanceRefreshScope({ accountIds: ['a'], balanceAccountIds: ['b', 'b'] }), ['b']);
  const calls = [];
  const previous = global.fetch;
  try {
    global.fetch = async url => {
      calls.push(url);
      return calls.length === 1 ? Response.json({ ok: true, data: [] }) : new Response(null, { status: 503 });
    };
    const first = fetchScopedAccountBalances(['b', 'a']);
    assert.equal(first, fetchScopedAccountBalances(['a', 'b', 'a']));
    assert.equal((await first).ok, true);
    assert.equal(await fetchScopedAccountBalances(['a']), null);
    assert.equal(await fetchScopedAccountBalances([]), null);
    assert.deepEqual(calls, ['/api/v1/accounts/balances?ids=a%2Cb', '/api/v1/accounts/balances?ids=a']);
  } finally {
    global.fetch = previous;
  }
}

async function verifyRoutes() {
  mock('../src/lib/server/api-auth', { getApiHouseholdScope: async () => ctx });
  mock('../src/lib/server/household-scope', { getHouseholdScope: async () => ctx });
  mock('../src/lib/server/fx-rates', {
    getHouseholdBaseCurrency: async () => 'CNY',
    convertCurrencyAmounts: async () => ({ rates: [{ fromCurrency: 'CNY', rate: 1 }] }),
  });
  const transactions = require('../src/app/api/v1/transactions/route').GET;
  const balances = require('../src/app/api/v1/accounts/balances/route').GET;
  const update = require('../src/app/api/v1/entries/batch-update/route').POST;
  let reads = 0;
  prisma.txRecord.findMany = async ({ where }) => {
    reads++;
    assert.deepEqual(where, { householdId: 'test', deletedAt: null, OR: [{ accountId: 'a' }, { toAccountId: 'a' }] });
    return [];
  };
  for (const query of ['accountName=Alex', 'accountId=%20']) {
    const res = await transactions(new Request(`http://localhost/api/v1/transactions?${query}`));
    assert.equal(res.status, 400);
    assert.equal((await res.json()).code, 'ACCOUNT_ID_REQUIRED');
  }
  for (const [fields, code] of [[{ accountName: 'Alex' }, 'ACCOUNT_ID_REQUIRED'],
    [{ account: 'a', accountId: 'b' }, 'ACCOUNT_ID_CONFLICT']]) {
    const res = await update(new Request('http://localhost/api/v1/entries/batch-update', {
      method: 'POST', body: JSON.stringify({ updates: [{ id: '1', ...fields }] }),
    }));
    assert.equal(res.status, 400);
    assert.equal((await res.json()).code, code);
  }
  assert.equal(reads, 0);
  assert.equal((await transactions(new Request('http://localhost/api/v1/transactions?accountId=a&accountName=Renamed'))).status, 200);
  assert.equal(reads, 1);
  const family = [
    { ...rows[0], kind: 'cash', parentId: 'parent' },
    { ...rows[0], kind: 'cash', id: 'parent', isAggregate: true },
  ];
  prisma.account.findMany = async ({ where }) => {
    assert.equal(where.householdId, 'test');
    if (where.parentId) {
      assert.deepEqual(where.parentId.in, ['parent']);
      return [family[0], { ...family[0], id: 'usd', currency: 'USD', balance: -5 }];
    }
    if (where.OR) {
      assert.deepEqual(where.OR, [{ id: { in: ['a'] } }, { Children: { some: { householdId: 'test', id: { in: ['a'] } } } }]);
    } else assert.deepEqual(where.id.in, ['a', 'parent']);
    return family;
  };
  assert.equal((await balances(new Request('http://localhost/api/v1/accounts/balances'))).status, 400);
  prisma.fxRate = { findFirst: async ({ where }) => {
    assert.deepEqual(where, { householdId: 'test', baseCurrency: 'USD', quoteCurrency: 'CNY' });
    return { rate: 7, rateDate: new Date(0), source: 'test' };
  } };
  const historyGroups = [];
  prisma.txRecord.groupBy = async ({ by, where }) => {
    const [field] = by;
    assert.deepEqual(where, { householdId: 'test', [field]: { in: ['a'] }, deletedAt: null });
    historyGroups.push(field);
    return [];
  };
  const response = await balances(new Request('http://localhost/api/v1/accounts/balances?ids=a,a'));
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.deepEqual(payload.data.map(row => row.id), ['a', 'parent']);
  assert.deepEqual(historyGroups.sort(), ['accountId', 'toAccountId']);
  assert.equal(payload.data[1].convertedBalance, 65);
  assert.deepEqual(payload.netWorthById, { parent: 65 });
  assert.equal(reads, 1);
}

async function verifyMobileWindow() {
  const { NextRequest } = require('next/server');
  const recent = require('../src/app/api/v1/transactions/mobile-recent/route').GET;
  const request = query => recent(new NextRequest('http://localhost/api/v1/transactions/mobile-recent?' + query));
  const { readCashEditBalances } = require('../src/lib/server/scoped-account-balances');
  const { mobileEntryFields } = require('../src/lib/server/mobile-transaction-rows');
  let ledgerReads = 0;
  const entry = { ...history[0], accountId: 'a', toAccountId: 'b', amount: -12 };
  assert.equal(mobileEntryFields(entry, 'a').flowAmount, -12);
  assert.equal(mobileEntryFields(entry, 'b').flowAmount, 12);
  assert.equal(mobileEntryFields(entry).flowAmount, undefined);
  prisma.txRecord.findMany = async ({ where, take }) => {
    ledgerReads++;
    assert.equal(take, 200);
    assert.equal(where.householdId, ctx.householdId);
    assert.equal(where.deletedAt, null);
    if (where.OR) assert.equal(where.OR[0].accountId, 'a');
    return [entry];
  };
  prisma.account.findFirst = async ({ where }) => {
    assert.equal(where.householdId, ctx.householdId);
    return where.id === 'a' ? rows[0] : null;
  };
  prisma.account.findMany = async ({ where }) => {
    assert.equal(where.householdId, ctx.householdId);
    assert.deepEqual(where.id.in, ['a', 'b']);
    return rows.slice(0, 2);
  };
  assert.equal((await request('accountId=')).status, 400);
  assert.equal((await request('')).status, 400);
  assert.equal((await request('accountId=outside')).status, 404);
  assert.equal(ledgerReads, 0);
  assert.equal((await (await request('accountId=a')).json()).data[0].flowAmount, -12);
  assert.equal((await (await request('scope=recent')).json()).data[0].flowAmount, undefined);
  assert.equal(ledgerReads, 2);
  for (const account of [card, { kind: 'deposit' }, { kind: 'cash', parentId: 'root' }, { kind: 'cash', isAggregate: true }]) {
    assert.equal(await readCashEditBalances(ctx, account), undefined);
  }
  prisma.account.findMany = async ({ where }) => {
    assert.equal(where.householdId, ctx.householdId);
    assert.deepEqual(where.OR ? where.OR[0].id.in : where.id.in, ['a']);
    return [{ ...rows[0], kind: 'cash' }];
  };
  const snapshot = await readCashEditBalances(ctx, { id: 'a', kind: 'cash' });
  assert.equal(snapshot.data[0].balance, 100);
  assert.deepEqual(snapshot.netWorthById, { a: 100 });
  assert.equal(ledgerReads, 2, 'cash readback must not read history');
}

async function verifyCommandScope() {
  mock('../src/lib/server/household-scope', { getHouseholdScope: async () => ({ ...ctx, user: { id: 'user' } }) });
  mock('../src/lib/server/household-preferences', { getHouseholdTimeZone: async () => 'Asia/Shanghai' });
  mock('../src/lib/server/account-label-fields', { getServerAccountLabelFields: async () => ['name'] });
  mock('../src/lib/server/i18n', { getServerT: async () => key => key });
  mock('../src/lib/commandParser', {
    callAiForCommand: async () => null, normalizeOperationText: text => text,
    parseUpdateCommand: async text => text === 'replace' ? { oldAccountName: 'Alex', newAccountName: 'Alex', replaceAccountEverywhere: true } : null,
  });
  const chat = require('../src/app/api/v1/ai/chat/route').POST;
  const request = async (text, fields = {}) => {
    const result = await chat(new Request('http://localhost/api/v1/ai/chat', {
      method: 'POST', body: JSON.stringify({ text, baseUrl: 'http://localhost', modelName: 'mock', ...fields }),
    }));
    return result.json();
  };
  const accounts = rows.map(row => ({ ...row, kind: 'cash' }));
  prisma.account.findFirst = async ({ where }) => where.householdId === 'test'
    ? accounts.find(row => !where.id || row.id === where.id) ?? null : null;
  prisma.account.findMany = async ({ where }) => {
    assert.equal(where.householdId, 'test');
    assert.equal(where.name, undefined);
    return accounts;
  };
  const choice = await request('replace', { accountName: 'Alex' });
  assert.equal(choice.operation, 'selectAccounts');
  assert.deepEqual(choice.options.map(option => option.id), ['a', 'b', 'c']);
  assert.equal((await request('replace', { selectedSourceId: 'other-household' })).code, 'INVALID_ACCOUNT_SELECTION');
  prisma.txRecord.findMany = async ({ where }) => {
    assert.deepEqual(where.OR, [{ accountId: 'b' }, { toAccountId: 'b' }]);
    return [];
  };
  const preview = await request('replace', { selectedSourceId: 'b', newAccountId: 'a' });
  assert.equal(preview.stage, 'confirm');
  assert.equal(preview.selectedSourceId, 'b');
  assert.equal(preview.newAccountId, 'a');
  const confirmed = { selectedSourceId: 'b', newAccountId: 'a', confirmUpdate: true };
  assert.equal((await request('changed-command', confirmed)).code, 'INVALID_ACCOUNT_SELECTION');
  prisma.txRecord.findMany = async () => { throw new Error('simulated database failure'); };
  const log = console.error;
  const errors = [];
  try {
    console.error = (...args) => errors.push(args);
    assert.equal((await request('replace', confirmed)).code, 'UPDATE_PLAN_FAILED');
    assert.equal(errors[0][1], 'UPDATE_PLAN_FAILED');
  } finally {
    console.error = log;
  }
  prisma.$transaction = queries => Promise.all(queries);
  prisma.txRecord.aggregate = async ({ where }) => {
    assert.equal(where.householdId, 'test');
    assert.deepEqual(where.OR, [{ accountId: 'b' }, { toAccountId: 'b' }]);
    return where.amount.lt === 0 ? { _sum: { amount: -80000 }, _count: 80000 } : { _sum: { amount: 20000 }, _count: 20000 };
  };
  const stats = await request('\u7edf\u8ba1\u652f\u51fa\u5408\u8ba1', { selectedSourceId: 'b' });
  assert.equal(stats.count, 100000);
  assert.equal(stats.sum, 100000);
}

async function verifyLedgerPaging() {
  let linkRows = 0;
  prisma.tag = { findMany: async () => [] };
  prisma.reimbursementTransaction = { findMany: async ({ where }) => {
    assert.ok(where.txRecordId.in.length <= 1000);
    linkRows += where.txRecordId.in.length;
    return [];
  } };
  prisma.txRecord.findMany = async ({ where, cursor, skip, take }) => {
    assert.equal(where.householdId, 'test');
    assert.deepEqual(where.OR[0].OR[0].accountId.in, ['b']);
    assert.deepEqual(where.OR[1].AND[0].OR[0].accountId.in, ['a']);
    assert.ok(where.OR[1].AND[1].OR.length > 0);
    assert.ok(take > 0 && take <= 1000);
    const start = cursor ? Number(cursor.id) + skip : 0;
    return history.slice(start, start + take);
  };
  const { liabilityEntriesRaw } = await loadLiabilityLedger('test', ['b'], ['a', 'b'], []);
  assert.equal(liabilityEntriesRaw.length, history.length);
  assert.equal(new Set(liabilityEntriesRaw.map(row => row.id)).size, history.length);
  assert.equal(linkRows, history.length);
}

async function verify() {
  const start = performance.now();
  const result = await loadAccountDisplayBalances(ctx, [rows[0]]);
  console.log({ fixtureRows: history.length, historyRows, requests, elapsedMs: performance.now() - start });
  assert.equal(result.balanceByAccountId.get('a'), 100);
  assert.equal(historyRows, 0);
  for (const ids of requests) assert.deepEqual(ids, ['a']);
  requests.length = 0;
  await loadAccountDisplayBalances(ctx, []);
  await computeInvestBalances(ctx, []);
  assert.equal(requests.length, 0);
  const all = await loadAccountDisplayBalances(ctx, rows);
  const build = () => buildLiabilityRowsViewData({
    liabilityAccounts: rows, cashDisplayBalanceByAccountId: all.balanceByAccountId,
    loanRepaymentPlanByAccountId: new Map(), loanRateAdjustmentsByAccountId: new Map(),
    liabilityBorrowLprDiscountByAccountId: new Map(), liabilityPersonParam: 'account:b',
  });
  assert.equal(build().liabilityRows.length, 3);
  assert.equal(build().selectedLiabilityRow.accountId, 'b');
  const fx = { convertForTotal: (v, c) => v * (c === 'USD' ? 7 : 1) };
  assert.deepEqual(summarizeLiabilityBalances(rows, all.balanceByAccountId, fx), {
    totalPayable: 800, totalReceivable: 100, net: -700,
  });
  rows[1].currency = 'CNY';
  rows[1].Counterparty.shortName = 'Renamed';
  assert.deepEqual(build().liabilityRows.find(r => r.isGroup).accountIds, ['a', 'b']);
  assert.deepEqual(summarizeLiabilityBalances(rows, all.balanceByAccountId, fx), {
    totalPayable: 200, totalReceivable: 100, net: -100,
  });
  rows[2].kind = 'loan';
  rows[2].counterpartyId = null;
  plans.push({ id: 'plan', accountId: 'c', intervalUnit: 'month', intervalValue: 1, executionDay: 1,
    startDate: new Date('2026-01-01T00:00:00Z'), nextRunDate: new Date('2026-02-01T00:00:00Z'),
    totalRuns: 1, executedRuns: 0, amount: 101, status: 'active',
    memo: encodeScheduledTaskMemo({ type: 'loan_repayment', annualRate: 12, repaymentMethod: 'equal_installment' }) });
  const principal = await loadAccountDisplayBalances(ctx, [rows[2]]);
  assert.equal(principal.balanceByAccountId.get('c'), -100);
  includeInterest = true;
  requests.length = 0;
  const withInterest = await loadAccountDisplayBalances(ctx, [rows[2]]);
  assert.equal(withInterest.balanceByAccountId.get('c'), -101);
  for (const ids of requests) assert.deepEqual(ids, ['c']);
  assert.equal(historyRows, 0);
  const display = await loadAccountDisplayBalances(ctx, [card]);
  assert.equal(display.balanceByAccountId.get('card'), 100);
  assert.equal(display.creditOutstandingByAccountId.get('card'), 60);
  display.creditBillStorageIdByAccountId.set('member', 'card');
  display.netValueByAccountId.set('member', -60);
  display.netValueByAccountId.set('child', 120);
  const roots = [card, { ...card, id: 'member' }, { ...card, id: 'child', parentId: 'card' }];
  assert.deepEqual(netWorthContributions(roots, display, new Map([['CNY', { rate: 1 }]])), { card: -60 });
  const schedule = { net: -100, paidPrincipal: 5, paidInterest: 2, remainingInterest: 1, remainingTotal: -101, isGroup: false, baseRate: 1 };
  assert.deepEqual(summarizeLiabilitySchedule([schedule, { ...schedule, baseRate: 7 },
    { ...schedule, isGroup: true }, { ...schedule, baseRate: null }]), {
    paidPrincipal: 40, paidInterest: 16, remainingPrincipal: 800, remainingInterest: 8, remainingTotal: 808,
  });
  const payment = { date: new Date(0), accountId: 'cash', regularInvestPlanId: 'plan' };
  const { liabilityRows } = build();
  applyLiabilityRowEntryMetrics({ liabilityRows, loanRepaymentPlans: plans, loanRepaymentPlanByAccountId: new Map(),
    loanRateAdjustmentsByAccountId: new Map(), liabilityEntriesRaw: [
      { ...payment, type: 'transfer', toAccountId: 'c', source: 'liability_repay_out', amount: -25 },
      { ...payment, type: 'expense', source: 'liability_interest', amount: -3 },
    ] });
  const loan = liabilityRows.find(row => row.accountId === 'c');
  assert.equal(loan.paidPrincipal, 25);
  assert.equal(loan.paidInterest, 3);
  await verifyCardPosting();
  await verifyRefresh();
  await verifyRoutes();
  await verifyMobileWindow();
  await verifyCommandScope();
  await verifyLedgerPaging();
  console.log('Balance scope, identity and currency checks passed');
}
verify().catch(error => { console.error(error); process.exitCode = 1; });
