const assert = require('node:assert/strict');
const { build } = require('esbuild');
const { chromium } = require('playwright');

const keyword = '\u626c\u5dde';
const app = `
import { createRoot } from 'react-dom/client';
import { BasicDetailSelectionProvider } from '@/components/BasicDetailSelection';
import { DetailViewClient } from '@/components/DetailViewClient';
import { ALL_CASH_DETAIL_SCOPE_ID } from '@/lib/all-cash-entries';
const accounts = Array.from({ length: 6 }, (_, i) => ({
  id: 'a' + i, label: window.sameNames ? 'Payroll' : (i < 5 ? '${keyword}' : 'Other') + i,
  title: window.sameNames ? 'Bank Payroll 100' + i + ' CNY Alex' : undefined, type: 'cash', currency: 'CNY',
}));
const entries = accounts.map(({id, label}) => ({
  id: 'tx-' + id, accountId: id, accountName: label, date: '2026-01-01',
  toAccountId: window.sameNames ? accounts[(Number(id.slice(1)) + 1) % accounts.length].id : undefined,
  type: window.sameNames ? 'transfer' : 'income', amount: 10, currency: 'CNY', categoryName: 'Test',
}));
createRoot(document.querySelector('main')).render(
  <BasicDetailSelectionProvider resetKey="test">
    <DetailViewClient accountId={ALL_CASH_DETAIL_SCOPE_ID} initialEntries={entries}
    accountOptions={accounts} investmentProductTypeByAccountId={{}} isInvestAccount={false}
    showAccountColumn toolbarMode="none" parentOwnsRefresh refreshOnGlobalEvent={false}
    onTableFiltersChange={filters => { window.applied = filters.server; }} />
  </BasicDetailSelectionProvider>
);`;

async function main() {
  const bundle = await build({
    stdin: { contents: app, resolveDir: process.cwd(), loader: 'tsx' },
    jsx: 'automatic', bundle: true, write: false, define: { 'process.env': '{}', 'process.env.NODE_ENV': '"production"' },
  });
  const browser = await chromium.launch();
  try {
    const scenarios = [
      { clear: true, toggle: [0, 2, 4], expected: [0, 2, 4] },
      { toggle: [1, 3], key: 'Enter', expected: [0, 2, 4] },
      { toggle: [0, 4], key: 'Escape', expected: [1, 2, 3] },
      { toggle: [], expected: [0, 1, 2, 3, 4] },
      { clear: true, toggle: [], expected: [] },
      { query: '', toggle: [0], expected: [1, 2, 3, 4, 5] },
    ];
    for (const { clear, toggle, key, query = keyword, expected } of scenarios) {
      const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
      page.setDefaultTimeout(5000);
      page.on('pageerror', error => console.error(error));
      await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<main></main>' }));
      await page.goto('http://localhost/');
      await page.addScriptTag({ content: bundle.outputFiles[0].text });
      const rows = page.locator('[data-advanced-table-body-row]');
      await page.locator('[data-advanced-table-header-cell=account]').dblclick();
      const search = page.getByPlaceholder('\u8f93\u5165\u5173\u952e\u5b57\u7b5b\u9009');
      await search.fill(query);
      const checks = page.locator('button[aria-label$="\u52fe\u9009"]');
      assert.equal(await checks.count(), query ? 5 : 6);
      if (clear) await page.getByText('\u5168\u4e0d\u9009', { exact: true }).click();
      for (const i of toggle) await page.getByRole('button', { name: `${keyword}${i}\u52fe\u9009`, exact: true }).click();
      assert.equal(await rows.count(), 6);
      const confirm = page.getByRole('button', { name: /^\u786e\u8ba4/ });
      assert.equal(await confirm.innerText(), `\u786e\u8ba4 (${expected.length})`);
      if (key) await search.press(key);
      else await confirm.click();
      await page.waitForFunction(() => window.applied?.account || window.applied?.emptyResult);
      const ids = expected.map(i => 'a' + i);
      assert.deepEqual(await page.evaluate(() => window.applied), ids.length ? { account: ids } : { emptyResult: ['1'] });
      const displayed = await rows.evaluateAll(items => items.map(item => item.dataset.advancedRowKey).sort());
      assert.deepEqual(displayed, ids.map(id => 'tx-' + id));
      await page.close();
    }
    for (const column of ['account', 'related']) {
      const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
      page.setDefaultTimeout(5000);
      await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<main></main>' }));
      await page.goto('http://localhost/');
      await page.evaluate(() => { window.sameNames = true; });
      await page.addScriptTag({ content: bundle.outputFiles[0].text });
      await page.locator('[data-advanced-table-header-cell=' + column + ']').dblclick();
      const search = page.getByPlaceholder('\u8f93\u5165\u5173\u952e\u5b57\u7b5b\u9009');
      await search.fill('Payroll');
      const checks = page.getByRole('button', { name: 'Payroll\u52fe\u9009', exact: true });
      assert.equal(await checks.count(), 6);
      await search.fill('1003');
      assert.equal(await checks.count(), 1);
      await page.getByRole('button', { name: /^\u786e\u8ba4/ }).click();
      await page.waitForFunction(key => window.applied?.[key], column);
      assert.deepEqual(await page.evaluate(() => window.applied), { [column]: ['a3'] });
      const rows = page.locator('[data-advanced-table-body-row]');
      assert.equal(await rows.count(), 1);
      assert.equal(await rows.first().getAttribute('data-advanced-row-key'), column === 'account' ? 'tx-a3' : 'tx-a2');
      await page.close();
    }
    console.log('Detail account filter: all scenarios passed');
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
