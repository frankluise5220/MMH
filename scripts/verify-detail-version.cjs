// Run with node scripts/verify-detail-version.cjs. Use real browser HTTP caching.
require('tsx/cjs');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const Database = require('better-sqlite3');
const { chromium } = require('playwright');
const { build } = require('esbuild');
const { detailEtagOf, detailVersionQuery } = require('../src/lib/server/detail-version');

const app = `
import { createRoot } from 'react-dom/client';
import { BasicDetailSelectionProvider } from '@/components/BasicDetailSelection';
import { DetailViewClient } from '@/components/DetailViewClient';
import { loadAllDetailEntries } from '@/lib/client/detail-all-entries';
const accounts = ['a', 'b'].map(id => ({ id, label: id, type: 'cash', currency: 'CNY' }));
loadAllDetailEntries({ accountId: 'a' }).then(({entries}) => {
  createRoot(document.querySelector('main')).render(
    <BasicDetailSelectionProvider resetKey="test">
      <DetailViewClient accountId="a" initialEntries={entries} accountOptions={accounts}
        investmentProductTypeByAccountId={{}} isInvestAccount={false} toolbarMode="none"
        parentOwnsRefresh refreshOnGlobalEvent={false} />
    </BasicDetailSelectionProvider>
  );
});`;

async function main() {
  const bundle = await build({
    stdin: { contents: app, resolveDir: process.cwd(), loader: 'tsx' },
    jsx: 'automatic', bundle: true, write: false, define: { 'process.env': '{}', 'process.env.NODE_ENV': '"production"' },
  });
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE transactions(id TEXT PRIMARY KEY, householdId TEXT, accountId TEXT, toAccountId TEXT,
    type TEXT, createdAt TEXT, updatedAt TEXT, deletedAt TEXT, date TEXT, amount INTEGER, dayOrder INTEGER DEFAULT 0);
    CREATE INDEX sender ON transactions(householdId, accountId);
    CREATE INDEX receiver ON transactions(householdId, toAccountId);`);
  const insert = db.prepare(`INSERT INTO transactions VALUES (?, ?, ?, NULL, 'expense',
    '2027-01-01 18:00:00', '2027-01-01 18:00:00', NULL, '2026-12-31', -180000, 0)`);
  for (let i = 1; i <= 4; i++) insert.run(String(i), 'home', 'a');
  function tag(ids) {
    const query = detailVersionQuery(ids, 'home', true);
    return detailEtagOf([db.prepare(query.sql).get(...query.values).version]);
  }
  const original = tag(['a']);
  insert.run('foreign', 'another', 'a');
  for (let i = 0; i < 1000; i++) insert.run('other' + i, 'home', 'other');
  assert.equal(tag(['a']), original);
  const legacy = db.prepare(`SELECT count(*), max(updatedAt), max(createdAt) FROM transactions WHERE householdId='home' AND accountId='a'`);
  const before = legacy.get();
  const responses = [];
  const server = createServer((req, res) => {
    if (req.url.startsWith('/api/v1/transactions/detail?')) {
      const etag = tag(['a']);
      const status = req.headers['if-none-match'] === etag ? 304 : 200;
      responses.push(status);
      res.writeHead(status, { ETag: etag, 'Cache-Control': 'private, max-age=0, must-revalidate', 'Content-Type': 'application/json' });
      const entries = db.prepare(`SELECT * FROM transactions WHERE householdId='home' AND accountId='a' ORDER BY dayOrder DESC, id DESC`).all();
      res.end(status === 304 ? undefined : JSON.stringify({ ok: true, data: { entries, totalCount: entries.length } }));
    } else if (req.url === '/app.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript' });
      res.end(bundle.outputFiles[0].text);
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<main></main><script src="/app.js"></script>');
    }
  });
  const browser = await chromium.launch();
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const page = await browser.newPage();
    page.setDefaultTimeout(6000);
    for (let step = 0; step <= 5; step++) {
      if (step > 0 && step <= 3) {
        const receiver = tag(['b']);
        db.prepare(`UPDATE transactions SET type='transfer', toAccountId='b', updatedAt=? WHERE id=?`)
          .run(step === 3 ? '2027-01-01 18:00:00' : '2027-01-01 10:52:20', String(step));
        assert.notEqual(tag(['b']), receiver);
        assert.deepEqual(legacy.get(), before);
      }
      if (step === 4) {
        const prior = tag(['a']);
        db.prepare("UPDATE transactions SET dayOrder=1000 WHERE id='1'").run();
        assert.notEqual(tag(['a']), prior, 'Reordering must invalidate the detail version on timestamp ties');
      }
      if (step === 0) await page.goto(`http://127.0.0.1:${server.address().port}/`);
      else await page.reload();
      for (let id = 1; id <= 4; id++) {
        const row = page.locator(`[data-advanced-row-key="${id}"]`);
        const label = id <= Math.min(step, 3) ? '\u8f6c\u8d26' : '\u652f\u51fa';
        await row.getByText(label, { exact: true }).first().waitFor();
      }
      const firstId = await page.locator('[data-advanced-row-key]').first().getAttribute('data-advanced-row-key');
      assert.equal(firstId, step >= 4 ? '1' : '4');
    }
    assert.deepEqual(responses, [200, 200, 200, 200, 200, 304]);
    console.log('Detail edit and reload: 3 transfers, 1 expense, day order, unchanged response revalidated');
  } finally {
    await browser.close();
    server.close();
    db.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
