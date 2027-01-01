// Run with node scripts/verify-detail-row-drag.cjs. No live ledger is accessed.
const assert = require('node:assert/strict');
const { build } = require('esbuild');
const { chromium } = require('playwright');

const app = `
import { createRoot } from 'react-dom/client';
import { BasicDetailSelectionProvider } from '@/components/BasicDetailSelection';
import { DetailViewClient } from '@/components/DetailViewClient';
const accounts = [{ id: 'a', label: 'Account', type: 'cash', currency: 'CNY' }];
const entries = Array.from({ length: 7 }, (_, i) => ({
  id: 'e' + i, accountId: 'a', accountName: 'Account', dayOrder: (7 - i) * 1000,
  date: i === 0 ? '2026-01-02' : '2026-01-01', type: 'income', amount: 10,
  currency: 'CNY', categoryName: 'Test', runningBalance: 70 - i * 10,
}));
createRoot(document.querySelector('main')).render(
  <BasicDetailSelectionProvider resetKey="test">
    <DetailViewClient accountId="a" initialEntries={entries} accountOptions={accounts}
      investmentProductTypeByAccountId={{}} isInvestAccount={false} toolbarMode="none"
      parentOwnsRefresh refreshOnGlobalEvent={false} />
  </BasicDetailSelectionProvider>
);`;

const original = '0123456';
async function verify(browser, script, { from, to, preview, mode, cancel, reject }) {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  page.setDefaultTimeout(5000);
  const requests = [];
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', dialog => {
    errors.push(dialog.message());
    return dialog.dismiss();
  });
  await page.route('**/*', route => {
    if (route.request().url().endsWith('/transactions/reorder')) {
      requests.push(route.request().postDataJSON());
      if (reject) return route.fulfill({ status: 400, json: { ok: false, error: 'Rejected' } });
      const orderedEntryIds = [...preview.slice(1)].map(id => 'e' + id);
      return route.fulfill({ json: { ok: true, changed: true, orderedEntryIds } });
    }
    return route.fulfill({ contentType: 'text/html', body: '<style>body{padding:80px}table{width:100%}tr{height:38px}button{min-width:20px}</style><main></main>' });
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
  assert.deepEqual(errors, reject ? ['Rejected'] : []);
  await page.close();
}

async function main() {
  const bundle = await build({
    stdin: { contents: app, resolveDir: process.cwd(), loader: 'tsx' },
    jsx: 'automatic', bundle: true, write: false, define: { 'process.env': '{}', 'process.env.NODE_ENV': '"production"' },
  });
  const browser = await chromium.launch();
  const up = { from: 4, to: 1, preview: '0412356' };
  const down = { from: 1, to: 4, preview: '0234156' };
  try {
    for (const scenario of [up, down, { ...down, mode: 'slow' }, { ...up, mode: 'row' },
      { ...up, cancel: 'escape' }, { ...down, cancel: 'left' }, { ...up, reject: true },
      { from: 1, to: 0, preview: original }, { from: 2, to: 3, preview: '0132456' }]) {
      await verify(browser, bundle.outputFiles[0].text, scenario);
    }
    console.log('Detail row drag: preview, drop, cancellation and rollback passed');
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
