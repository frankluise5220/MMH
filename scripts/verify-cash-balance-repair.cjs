// Run with node scripts/verify-cash-balance-repair.cjs. No live ledger writes.
require('tsx/cjs');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { chromium } = require('playwright');
const { build } = require('esbuild');
const mock = (path, exports) => { require.cache[require.resolve(path)] = { exports }; };
const ctx = { householdId: 'home', hidFilter: { householdId: 'home' }, user: { id: 'user' } };
const date = new Date('2025-12-01T00:00:00Z');
const stale = -175949.89;
const expected = 11080.83;
const account = { id: 'a', kind: 'bank_debit', currency: 'CNY', householdId: 'home', isActive: true,
  balance: stale, balanceRecomputedAt: new Date(), isAggregate: false, parentId: null };
const base = { accountId: 'a', date, createdAt: date, deletedAt: null, source: 'statement_import' };
const transfers = [1, 2, 3].map(i => ({ ...base, id: String(i), type: 'transfer', amount: -180000, toAccountId: 'b' }));
// The period net is -48919.17 and the all-time net is -175949.89.
// Only the calibrated balance and subsequent settled entries give 11080.83.
const db = new Database(':memory:');
db.exec(`CREATE TABLE transactions (id TEXT PRIMARY KEY, householdId, deletedAt, date, postedAt, createdAt, updatedAt,
  dayOrder, type, amount, accountId, accountName, toAccountId, toAccountName, categoryName, categoryId, counterpartyInstitutionName,
  note, currency, toNote, source, principalAmount, voucherAmount, fundProductType, fundSubtype, fundArrivalDate,
  fundArrivalAmount, depositInterest, reconciledBalance);
  CREATE INDEX sender ON transactions(householdId,accountId);
  CREATE INDEX receiver ON transactions(householdId,toAccountId);
  CREATE TABLE entry_business_links(id,cashEntryId,businessEntryId,wealthTransactionId,fundTransactionId,deletedAt);
  CREATE TABLE wealth_transactions(id,action,arrivalDate,cashAccountId,deletedAt,householdId);
  CREATE TABLE fund_transactions(id,fundSubtype,arrivalDate,cashAccountId,deletedAt,householdId);`);
const add = db.prepare('INSERT INTO transactions (id,householdId,accountId,date,type,amount,reconciledBalance,source,toAccountId,toNote) VALUES (?,?,?,?,?,?,?,?,?,?)');
const target = value => `balance_reconcile_target:${value.toFixed(2)}`;
add.run('locked','home','a','2025-11-30','expense',-127030.72,null,'balance_reconcile',null,target(60000));
add.run('income','home','a','2025-12-01','income',491080.83,null,null,null,null);
for (const row of transfers) add.run(row.id,'home','a','2025-12-02',row.type,row.amount,null,row.source,'b',null);
add.run('future','home','a','2099-01-01','income',500,null,'manual',null,null);
add.run('future-lock','home','a','2099-01-02','income',100,null,'balance_reconcile',null,target(999999));
add.run('foreign','other','a','2025-12-03','income',111,null,'manual',null,null);
let reads = 0;
let writes = 0;
const prisma = {
  $queryRaw: async query => {
    assert.ok(query.values.includes('home') && query.values.includes('a'));
    const rows = db.prepare(query.sql).all(...query.values);
    if (rows[0] && 'balance' in rows[0]) {
      reads++;
      assert.equal(rows.length, 1);
      assert.deepEqual(Object.keys(rows[0]), ['balance']);
    }
    return rows;
  },
  account: {
    findUnique: async ({ where }) => (!where.householdId || where.householdId === 'home') && where.id === 'a' ? { ...account } : null,
    findMany: async ({ where }) => {
      if (where.parentId) return [];
      assert.deepEqual(where.OR?.[0].id.in ?? where.id.in, ['a']);
      return [{ ...account }];
    },
    updateMany: async ({ where, data }) => {
      assert.equal(where.id, 'a');
      assert.equal(where.balance, account.balance);
      assert.equal(where.balanceRecomputedAt, account.balanceRecomputedAt);
      writes++;
      account.balance = Number(data.balance);
      account.balanceRecomputedAt = data.balanceRecomputedAt;
      return { count: 1 };
    },
  },
  entryBusinessLink: { findMany: async () => [] },
  txRecord: { findMany: async ({ where }) => {
    assert.ok(where.id, 'repair must not download transaction history');
    return transfers.filter(row => where.id.in.includes(row.id));
  } },
};
mock('../src/lib/db/prisma', { prisma });
mock('../src/lib/server/household-scope', { getHouseholdScope: async () => ctx });
mock('../src/lib/server/household-preferences', { getHouseholdTimeZone: async () => 'Asia/Shanghai' });
mock('../src/lib/server/fx-rates', {
  getHouseholdBaseCurrency: async () => 'CNY',
  convertCurrencyAmounts: async () => ({ rates: [{ fromCurrency: 'CNY', rate: 1 }] }),
});
const { cashBalanceNeedsRepair, applyEntryChangesToAccountBalances } = require('../src/lib/server/account-balance');
const { queryDetailPage } = require('../src/lib/server/detail-page-query');
const { loadDetailCashBalanceUpdate } = require('../src/lib/server/scoped-account-balances');
const { POST } = require('../src/app/api/v1/accounts/balances/route');
const { classifyFinanceEntryChange } = require('../src/lib/client/refresh');
const app = `
import { createRoot } from 'react-dom/client';
import { LiveAccountBalance } from '@/components/LiveAccountBalance';
import { SidebarClient } from '@/components/layout/SidebarClient';
const { account, cashUpdate } = window.fixture;
const items = [{ ...account, name:'Checking', label:'Checking', groupName:'Home', convertedBalance:account.balance, baseCurrency:'CNY' }];
createRoot(document.querySelector('main')).render(<>
  <div id="side"><SidebarClient items={items} household={{id:'home',name:'Home',baseCurrency:'CNY'}} isRedUp user={null} /></div>
  <div id="header"><LiveAccountBalance mode="account" accountId="a" initialValue={cashUpdate?.accountBalance ?? account.balance}
    cashUpdate={cashUpdate} accountDisplayMode="original" isRedUp /></div>
</>);`;
const pageArgs = { householdId:'home',accountIds:['a'],sortAccountId:'a',includeRunningBalances:true,page:1,pageSize:2 };
const history = { ...pageArgs, dateRange: { from:'', to:'2025-11-30' } };
async function main() {
  const past = await queryDetailPage(history);
  assert.deepEqual(past.pageIds, ['locked']);
  assert.equal(past.runningBalanceById.locked, 60000);
  assert.equal(past.ledgerClosingBalance, expected);
  const empty = await queryDetailPage({ ...pageArgs, dateRange:{ from:'', to:'2020-01-01' },unfilteredCountFilters:{} });
  assert.deepEqual(empty.pageIds, []);
  assert.equal(empty.totalCount, 0);
  assert.equal(empty.unfilteredTotalCount, 0);
  assert.equal(empty.ledgerClosingBalance, expected);
  const extended = await queryDetailPage({ ...pageArgs, dateRange:{ from:'', to:'2099-01-02' } });
  assert.equal(extended.pageIds[0], 'future-lock');
  assert.equal(extended.ledgerClosingBalance, expected);
  for (let i=0;i<1000;i++) add.run('other'+i,'home','b','2025-12-03','income',99,null,'manual',null,null);
  assert.deepEqual(await queryDetailPage(history), past);
  assert.equal((await queryDetailPage({ ...pageArgs,page:99 })).ledgerClosingBalance, expected);
  assert.equal(await loadDetailCashBalanceUpdate({ ...ctx, householdId:'other' },account,expected),undefined);
  for (const extra of [{ kind: 'bank_credit' }, { kind: 'deposit' }, { kind: 'loan' }, { parentId: 'parent' }, { isAggregate: true }]) {
    assert.equal(cashBalanceNeedsRepair({ ...account, ...extra }, expected), false);
  }
  assert.equal(cashBalanceNeedsRepair(account, undefined), false);
  assert.equal(classifyFinanceEntryChange({ reason: 'cash-balance-repair' }), 'none');
  for (const id of ['', 'outside']) assert.ok(!(await POST(new Request(`http://localhost/?accountId=${id}`, { method: 'POST' }))).ok);
  ctx.user.role = 'viewer';
  assert.equal((await POST(new Request('http://localhost/?accountId=a', { method: 'POST' }))).status, 403);
  ctx.user.role = 'user';
  assert.equal(reads, 0);
  await applyEntryChangesToAccountBalances(transfers.map(row => ({ entryId: row.id,
    previous: { ...row, type: 'expense', toAccountId: null } })), { accountIds: ['a'] });
  assert.equal(account.balance, expected);
  assert.equal(reads, 1);
  assert.equal(writes, 1);
  account.balance = stale;
  const bundle = await build({
    stdin: { contents: app, resolveDir: process.cwd(), loader: 'tsx' }, jsx: 'automatic', bundle: true, write: false,
    define: { 'process.env': '{}', 'process.env.NODE_ENV': '"production"' },
    plugins: [{ name: 'fixture', setup(b) {
      b.onResolve({ filter: /^next\/(navigation|link)$|\/(LedgerSwitcher|NewLedgerSetupCheck|DailyTaskCheck|NotificationBell|ClipboardBillListener|LanguageSwitcher|UndoLastOperationButton)$/ },
        args => ({ path: args.path, namespace: 'fixture' }));
      b.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({ contents: path === 'next/navigation'
        ? 'export const useRouter=()=>({}),usePathname=()=>"/",useSearchParams=()=>new URLSearchParams(location.search);'
        : path === 'next/link' ? 'export default function Link({children}) {return children} export const useLinkStatus=()=>({pending:false});'
        : `export const ${path.split('/').pop()}=()=>null;` }));
    } }],
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => console.error(error));
    const requests = [];
    await page.route('**/*', async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === '/') {
        const { ledgerClosingBalance } = await queryDetailPage(history);
        const cashUpdate = await loadDetailCashBalanceUpdate(ctx, account, ledgerClosingBalance);
        const fixture = { account, cashUpdate };
        return route.fulfill({ contentType: 'text/html', body: `<main></main><script>window.fixture=${JSON.stringify(fixture)}</script><script src="/app.js"></script>` });
      }
      if (url.pathname === '/app.js') return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text });
      if (url.pathname === '/api/v1/accounts/balances') {
        requests.push([req.method(), url.search]);
        const result = await POST(new Request(req.url(), { method: req.method() }));
        return route.fulfill({ status: result.status, contentType: 'application/json', body: await result.text() });
      }
      await route.fulfill({ status: 404, json: { ok: false } });
    });
    ctx.user.role = 'viewer';
    await page.goto('http://localhost/?accountId=a&view=detail');
    for (let round = 0; round < 3; round++) {
      if (round) {
        ctx.user.role = 'user';
        await page.reload();
      }
      for (const id of ['header', 'side']) {
        await page.locator(`#${id}`).getByText(/11,?080\.83/).first().waitFor();
        assert.doesNotMatch(await page.locator(`#${id}`).innerText(), /175,?949\.89/);
      }
      if (!round) {
        assert.equal(account.balance, stale);
        assert.deepEqual(requests, []);
      }
    }
    assert.deepEqual(requests, [['POST', '?accountId=a']]);
    assert.equal(reads, 2);
    assert.equal(writes, 2);
    console.log('Current balance: SQLite anchor, dates, filters, conversion, isolation, viewer, scoped POST, header, sidebar and reload passed');
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
