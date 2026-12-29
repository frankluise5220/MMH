const assert = require('node:assert/strict');
const prisma = { account: {} };
require.cache[require.resolve('../src/lib/db/prisma')] = { exports: { prisma } };
const card = { id: 'card', kind: 'bank_credit', currency: 'CNY', isActive: true, householdId: 'test' };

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

async function verifyBalances() {
  const { loadFundAggregateBalances } = require('../src/lib/server/account-display-balances');
  const ctx = { householdId: 'test', hidFilter: { householdId: 'test' } };
  prisma.account.findMany = async ({ where }) => {
    assert.deepEqual(where, { householdId: 'test', parentId: { in: ['parent'] } });
    return [{ parentId: 'parent', currency: 'CNY', balance: 100 }, { parentId: 'parent', currency: 'USD', balance: -5 }];
  };
  prisma.fxRate = { findFirst: async ({ where }) => {
    assert.deepEqual(where, { householdId: 'test', baseCurrency: 'USD', quoteCurrency: 'CNY' });
    return { rate: 7, rateDate: new Date(0), source: 'test' };
  } };
  const totals = await loadFundAggregateBalances(ctx, [
    { id: 'parent', kind: 'cash', isAggregate: true, currency: 'CNY' },
    { ...card, isAggregate: true },
  ]);
  assert.deepEqual([...totals], [['parent', 65]]);
}

verifyCardPosting().then(verifyBalances).then(() => console.log('Balance and currency checks passed'))
  .catch(error => { console.error(error); process.exitCode = 1; });
