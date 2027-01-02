// Run with node scripts/verify-detail-row-drag.cjs. No live ledger is accessed.
require('tsx/cjs');
const assert = require('node:assert/strict');
const { build } = require('esbuild');
const { chromium } = require('playwright');

const { compareDetailEntriesDesc } = require('../src/lib/detail-entry-order');
const mock = (path, exports) => { require.cache[require.resolve(path)] = { exports }; };
const prisma = { entryBusinessLink: { findMany: async () => [] } };
mock('../src/lib/db/prisma', { prisma });
mock('../src/lib/server/entry-business-display', { loadEntryLinkedInvestmentDisplay: async () => ({ fund: new Map(), wealth: new Map() }) });
mock('../src/lib/server/household-scope', { getHouseholdScope: async () => ({ householdId: 'home' }) });
mock('../src/lib/server/revalidate', { revalidateAfterEntryOrderChange() {} });
const { POST } = require('../src/app/api/v1/transactions/reorder/route');

function createLedger(lockedId) {
  const entries = Array.from({ length: 7 }, (_, i) => ({
    id: 'e' + i, reconciledAt: lockedId === 'e' + i ? new Date() : null, accountId: 'a', accountName: 'Account', dayOrder: (7 - i) * 1000,
    date: new Date(i === 0 ? '2026-01-02' : '2026-01-01'), type: 'income', amount: 10,
    currency: 'CNY', categoryName: 'Test', runningBalance: 70 - i * 10,
  }));
  prisma.txRecord = {
    async findMany({ where, select }) {
      assert.equal(select.reconciledAt, true);
      assert.equal(where.householdId, 'home');
      assert.equal(where.deletedAt, null);
      if (where.id) return entries.filter(row => row.id === where.id);
      assert.ok(where.AND[1].OR[0].date.gte instanceof Date);
      return entries.slice();
    },
    async updateMany({ where, data }) {
      assert.equal(where.householdId, 'home');
      const row = entries.find(item => item.id === where.id);
      assert.equal(where.reconciledAt, null);
      assert.equal(where.deletedAt, null);
      assert.equal(where.dayOrder, row.dayOrder);
      assert.notEqual(row.id, 'e0');
      assert.notEqual(row.dayOrder, data.dayOrder);
      row.dayOrder = data.dayOrder;
      return {count: 1};
    },
  };
  prisma.$transaction = run => run(prisma);
  return () => entries.slice().sort((a, b) => compareDetailEntriesDesc(a, b, 'a'));
}

const app = `
import { createRoot } from 'react-dom/client';
import { BasicDetailSelectionProvider } from '@/components/BasicDetailSelection';
import { DetailViewClient } from '@/components/DetailViewClient';
const accounts = [{ id: 'a', label: 'Account', type: 'cash', currency: 'CNY' }];
createRoot(document.querySelector('main')).render(
  <BasicDetailSelectionProvider resetKey="test">
    <DetailViewClient accountId="a" initialEntries={window.entries} accountOptions={accounts}
      investmentProductTypeByAccountId={{}} isInvestAccount={false} toolbarMode="none"
      parentOwnsRefresh refreshOnGlobalEvent={false} />
  </BasicDetailSelectionProvider>
);`;

const original = '0123456';
async function verify(browser, script, { from, to, preview, mode, cancel, reject }) {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  page.setDefaultTimeout(5000);
  const readEntries = createLedger();
  const requests = [];
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', dialog => {
    errors.push(dialog.message());
    return dialog.dismiss();
  });
  await page.route('**/*', async route => {
    if (route.request().url().endsWith('/transactions/reorder')) {
      requests.push(route.request().postDataJSON());
      if (reject) return route.fulfill({ status: 400, json: { ok: false, error: 'Rejected' } });
      const response = await POST(new Request(route.request().url(), { method: 'POST', body: route.request().postData() }));
      return route.fulfill({ status: response.status, json: await response.json() });
    }
    return route.fulfill({ contentType: 'text/html', body: '<style>body{padding:80px}table{width:100%}tr{height:38px}button{min-width:20px}</style><main></main><script>window.entries=' + JSON.stringify(readEntries()) + '</script>' });
  });
  await page.goto('http://localhost/');
  await page.addScriptTag({ content: script });
  const rows = page.locator('main [data-advanced-table-body-row]');
  const order = () => rows.evaluateAll(items => items.map(row => row.dataset.advancedRowKey.slice(1)).join(''));
  const row = rows.nth(from);
  const start = await (mode === 'row' ? row : row.locator('[data-row-drag-handle]')).boundingBox();
  const end = await rows.nth(to).boundingBox();
  const x = start.x + start.width / 2;
  await page.mouse.move(x, start.y + start.height / 2);
  await page.mouse.down();
  if (mode === 'row') await page.locator('[data-row-drag-ghost]').waitFor();
  if (mode === 'slow') await page.waitForTimeout(480);
  await page.mouse.move(x, end.y + end.height * (from > to ? 0.2 : 0.8), { steps: to === 0 ? 1 : 10 });
  await page.waitForFunction(expected => Array.from(document.querySelectorAll('main [data-advanced-table-body-row]'),
    row => row.dataset.advancedRowKey.slice(1)).join('') === expected, preview);
  assert.equal(requests.length, 0);
  if (cancel === 'escape') await page.keyboard.press('Escape');
  if (cancel === 'left') await page.mouse.move(0, end.y);
  const saved = !cancel && preview !== original;
  const response = saved ? page.waitForResponse(res => res.url().endsWith('/transactions/reorder')) : null;
  await page.mouse.up();
  if (response) await (await response).finished();
  await page.locator('[data-row-drag-ghost]').waitFor({ state: 'detached' });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.deepEqual(requests, saved ? [{
    accountId: 'a', entryId: 'e' + from, targetEntryId: 'e' + to, targetPosition: from > to ? 'before' : 'after',
  }] : []);
  assert.equal(await order(), saved && !reject ? preview : original);
  await page.reload();
  await page.addScriptTag({ content: script });
  await rows.nth(6).waitFor();
  assert.equal(await order(), saved && !reject ? preview : original);
  assert.deepEqual(errors, reject ? ['Rejected'] : []);
  await page.close();
}

async function verifyQueuedRollback(browser, script, rejectFirst) {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  page.setDefaultTimeout(5000);
  const ledger = createLedger();
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const errors = [];
  page.on('dialog', dialog => { errors.push(dialog.message()); return dialog.dismiss(); });
  let writes = 0;
  await page.route('**/*', async route => {
    if (!route.request().url().endsWith('/transactions/reorder')) {
      return route.fulfill({contentType: 'text/html', body: '<style>body{padding:80px}table{width:100%}tr{height:38px}</style><main></main><script>window.entries=' + JSON.stringify(ledger()) + '</script>'});
    }
    const first = ++writes === 1;
    if (first) await pending;
    if (!first || rejectFirst) return route.fulfill({status:409, json:{ok:false, error:'Conflict'}});
    const response = await POST(new Request(route.request().url(), {method:'POST', body:route.request().postData()}));
    return route.fulfill({status:response.status, json:await response.json()});
  });
  await page.goto('http://localhost/');
  await page.addScriptTag({content: script});
  const rows = page.locator('main [data-advanced-table-body-row]');
  const waitOrder = expected => page.waitForFunction(order => Array.from(document.querySelectorAll('main [data-advanced-table-body-row]'),
    row => row.dataset.advancedRowKey.slice(1)).join('') === order, expected);
  for (const [index, preview] of [[4, '0412356'], [5, '0541236']]) {
    const start = await rows.nth(index).locator('[data-row-drag-handle]').boundingBox();
    const end = await rows.nth(1).boundingBox();
    const x = start.x + start.width / 2;
    await page.mouse.move(x, start.y + start.height / 2);
    await page.mouse.down();
    await page.mouse.move(x, end.y + end.height * 0.2, {steps:10});
    await waitOrder(preview);
    await page.mouse.up();
    await page.locator('[data-row-drag-ghost]').waitFor({state:'detached'});
  }
  const rejected = page.waitForResponse(res => res.status() === 409 && (!rejectFirst || writes === 2));
  release();
  await rejected;
  await waitOrder(rejectFirst ? original : '0412356');
  assert.equal(writes, 2);
  assert.deepEqual(errors, ['Conflict']);
  await page.close();
}

async function main() {
  const readLocked = createLedger('e2');
  const locked = await POST(new Request('http://localhost/api/v1/transactions/reorder', {
    method: 'POST', body: JSON.stringify({accountId: 'a', entryId: 'e2', targetEntryId: 'e4'}),
  }));
  assert.equal(locked.status, 400);
  assert.equal((await locked.json()).code, 'BALANCE_ANCHOR_NOT_MOVABLE');
  assert.equal(readLocked()[2].dayOrder, 5000);
  const readBeforeConflict = createLedger();
  prisma.txRecord.updateMany = async () => ({count: 0});
  const conflict = await POST(new Request('http://localhost/api/v1/transactions/reorder', {
    method: 'POST', body: JSON.stringify({accountId: 'a', entryId: 'e2', targetEntryId: 'e4'}),
  }));
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).code, 'ENTRY_ORDER_CONFLICT');
  assert.equal(readBeforeConflict()[2].dayOrder, 5000);
  const bundle = await build({
    stdin: { contents: app, resolveDir: process.cwd(), loader: 'tsx' },
    jsx: 'automatic', bundle: true, write: false, define: { 'process.env': '{}', 'process.env.NODE_ENV': '"production"' },
  });
  const browser = await chromium.launch();
  const up = { from: 4, to: 1, preview: '0412356' };
  const down = { from: 1, to: 4, preview: '0234156' };
  try {
    await verifyQueuedRollback(browser, bundle.outputFiles[0].text, true);
    await verifyQueuedRollback(browser, bundle.outputFiles[0].text, false);
    for (const scenario of [up, down, { ...down, mode: 'slow' }, { ...up, mode: 'row' },
      { ...up, cancel: 'escape' }, { ...down, cancel: 'left' }, { ...up, reject: true },
      { from: 1, to: 0, preview: original }, { from: 2, to: 3, preview: '0132456' }]) {
      await verify(browser, bundle.outputFiles[0].text, scenario);
    }
    console.log('Detail row drag: preview, drop, reorder handler, reload, cancellation and rollback passed');
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
