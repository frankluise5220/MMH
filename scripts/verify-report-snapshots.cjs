// Use disposable databases only. No application modules until DATABASE_URL is isolated.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');
const install = require('./report-snapshot-sqlite.cjs');
const migration = fs.readFileSync('prisma/migrations/20270101_report_snapshots/migration.sql', 'utf8');
const seed = `INSERT INTO "Household"(id,name) VALUES ('test','Test'),('other','Other');
  INSERT INTO "AccountGroup"(id,name,"householdId") VALUES('g','Group','test');
  INSERT INTO "Account"(id,name,"householdId","groupId",kind,"investProductType") VALUES
  ('cash','Cash','test','g','cash',null),('f','Fund','test','g','investment','fund');`;

function schema(native) {
  return execFileSync(process.execPath, [path.resolve('node_modules/prisma/build/index.js'),
    'migrate', 'diff', '--from-empty', '--to-schema', native ? 'prisma/schema.native.prisma' : 'prisma/schema.prisma', '--script'], {
    encoding: 'utf8', env: { ...process.env, DATABASE_URL: native ? 'file::memory:' : 'postgresql://localhost/test' },
  });
}

function sqlite() {
  const db = new (require('better-sqlite3'))(':memory:');
  try {
    db.exec(schema(true));
    install(db);
    const marker = (slot, scope = 'test') => db.prepare('SELECT value FROM ReportSnapshot WHERE scope=? AND slot=?').get(scope, slot)?.value;
    const epoch = marker('epoch', '');
    assert.ok(epoch);
    install(db);
    assert.equal(marker('epoch', ''), epoch);
    db.exec(seed);
    db.exec(`INSERT INTO transactions(id,date,type,amount,accountId,accountName,householdId)
      VALUES ('a','2025-01-17T20:00:00Z','income',15,'cash','Cash','test')`);
    const first = marker('m:2025-01');
    assert.ok(first);
    db.exec(`BEGIN; DELETE FROM transactions; ROLLBACK;`);
    assert.equal(marker('m:2025-01'), first);
    db.prepare(`UPDATE transactions SET date=?, postedAt='2025-03-02', fundArrivalDate='2025-04-23'`).run(Date.UTC(2025, 1, 8));
    assert.notEqual(marker('m:2025-01'), first);
    for (const month of ['02', '03', '04']) assert.ok(marker(`m:2025-${month}`));
    const second = marker('m:2025-02');
    db.exec(`DELETE FROM transactions`);
    assert.notEqual(marker('m:2025-02'), second);
    assert.equal(marker('m:2025-02', 'other'), undefined);
    db.exec(`INSERT INTO FundNavCache (id,fundCode,navDate,nav) VALUES ('n','123456','2025-02-01',1)`);
    assert.ok(marker('market', ''));
    db.exec('DROP TRIGGER mmh_report_v1_transactions_UPDATE');
    install(db);
    assert.notEqual(marker('epoch', ''), epoch);
    db.exec("DELETE FROM ReportSnapshot WHERE slot='epoch'");
    install(db);
    assert.ok(marker('epoch', ''));
    console.log('SQLite: installation, date formats, cross-month movement, rollback and repair passed');
  } finally {
    db.close();
  }
}

async function postgres(db) {
  const { getOverviewMonths, computeOverviewCore, loadOverviewAssets, loadOverviewInvestment } = require('../src/lib/server/overview-summary');
  const { loadInvestmentProfitReport } = require('../src/lib/server/investment-profit-report');
  const { invalidateInvestmentReportCache } = require('../src/lib/server/investment-report-cache');
  const { loadReportSnapshots, monthSlot } = require('../src/lib/server/report-snapshots');
  const { z } = require('zod');
  const ctx = { householdId: 'test', hidFilter: { householdId: 'test' }, user: null };
  const read = async (slot, owner = 'test') => (await db.query('SELECT value FROM "ReportSnapshot" WHERE scope=$1 AND slot=$2', [owner, slot])).rows[0]?.value;
  await db.exec(migration);
  const epoch = await read('epoch', '');
  assert.ok(epoch);
  await db.exec(migration);
  assert.equal(await read('epoch', ''), epoch);
  await db.exec(seed);
  const months = await getOverviewMonths(ctx);
  const [early, later] = months;
  const year = Number(early.slice(0, 4));
  const { isTradingClosedDate } = require('../src/lib/date-utils');
  const quoteDate = Array.from({ length: 18 }, (_, i) => `${early}-${i + 10}`)
    .find(date => !isTradingClosedDate(date, 'cn_fund'));
  assert.ok(quoteDate);
  await db.exec(`INSERT INTO transactions(id,date,type,amount,"accountId","accountName","householdId") VALUES
      ('a','${early}-01','income',15,'cash','Cash','test'), ('b','${later}-02','expense',-2,'cash','Cash','test'),
      ('future','${months[11]}-01'::date + 45,'income',9000,'cash','Cash','test');
    INSERT INTO fund_transactions(id,"householdId","fundAccountId","fundCode","fundSubtype","applyDate","confirmDate","grossAmount",nav,units)
      VALUES ('f1','test','f','123456','buy','${early}-01','${early}-01',10,1,10);
    INSERT INTO "FundNavCache" (id,"fundCode","navDate",nav) VALUES ('start','123456','${early}-01',1), ('n','123456','${quoteDate}',1), ('next','123456','${months[11]}-01'::date + 45,1000)`);
  const cash = async () => (await computeOverviewCore(ctx)).monthlyCashFlow;
  const assets = async () => (await loadOverviewAssets(ctx, months)).assetLevels;
  const profit = async () => {
    invalidateInvestmentReportCache();
    return loadInvestmentProfitReport(ctx, { period: 'month', year, month: 1, fundValuationMode: 'daily_nav_delta' });
  };
  let historyQueries = 0;
  let fundQueries = 0;
  global.prisma.$on('query', ({ query }) => {
    if (/FROM (?:"public"\.)?"transactions"/i.test(query)) historyQueries++;
    if (/FROM (?:"public"\.)?"fund_transactions"/i.test(query)) fundQueries++;
  });
  // A dashboard refresh can overlap the first click on the assets tab.
  const [firstAssets, duplicate] = await Promise.all([assets(), assets()]);
  assert.deepEqual(firstAssets, duplicate);
  assert.equal(historyQueries, 1, 'same revision must share the ledger replay');
  assert.deepEqual(await assets(), firstAssets);
  assert.equal(historyQueries, 1, 'a warm read must not scan the ledger');
  const before = [await cash(), firstAssets, await profit()];
  assert.equal(before[0][0].income, 15);
  assert.equal(before[0][1].expense, 2);
  assert.equal(before[1].at(-1).netAssetMarketValue, 23);
  assert.deepEqual([await cash(), await assets(), await profit()], before);
  assert.equal(await read(monthSlot('cash', months[11])), undefined);
  assert.ok(await read(`investment:${year % 3}:zh-CN:daily_nav_delta`));
  const unchanged = await read(monthSlot('cash', months[3]));
  assert.ok(unchanged);
  const first = await read(`m:${early}`);
  const second = await read(`m:${later}`);
  await db.exec('BEGIN; DELETE FROM transactions; ROLLBACK;');
  assert.equal(await read(`m:${early}`), first);
  await db.exec(`UPDATE transactions SET date='${later}-02', amount=19 WHERE id='a'`);
  assert.notEqual(await read(`m:${early}`), first);
  assert.notEqual(await read(`m:${later}`), second);
  assert.equal(await read(`m:${later}`, 'other'), undefined);
  const moved = await cash();
  const fundsBeforeCashEdit = fundQueries;
  assert.equal(moved[0].income, 0);
  assert.equal(moved[1].income, 19);
  assert.equal(await read(monthSlot('cash', months[3])), unchanged);
  assert.equal((await assets()).at(-1).netAssetMarketValue, 27);
  assert.equal(fundQueries, fundsBeforeCashEdit, 'cash-only changes must reuse the fund projection');
  await db.exec(`DELETE FROM transactions WHERE id='a'`);
  assert.equal((await cash())[1].income, 0);
  await db.exec(`UPDATE "FundNavCache" SET nav=2 WHERE id='n'`);
  const fundsBeforeQuote = fundQueries;
  const updated = await assets();
  assert.ok(fundQueries > fundsBeforeQuote, 'a NAV change must revalue the fund projection');
  assert.equal(updated.at(-1).netAssetMarketValue, 18);
  const updatedProfit = await profit();
  assert.equal(updatedProfit.totals.fundProfit - before[2].totals.fundProfit, 10);
  const slot = monthSlot('assets', later);
  await db.query(`UPDATE "ReportSnapshot" SET value='broken' WHERE scope='test' AND slot=$1`, [slot]);
  assert.deepEqual(await assets(), updated);
  assert.notEqual(await read(slot), 'broken');
  const ledger = await read('ledger');
  await db.exec(`INSERT INTO "FxRate" (id,"householdId","baseCurrency","quoteCurrency",rate,"rateDate") VALUES ('r','test','USD','CNY',7,'${early}-01')`);
  assert.notEqual(await read('ledger'), ledger);
  const request = [{ period: later, slot: monthSlot('cash', later), inputs: 'race' }];
  const race = fn => loadReportSnapshots(ctx, 'cash', request, z.number(), fn);
  await race(async () => {
    await db.exec(`UPDATE transactions SET amount=-5 WHERE id='b'`);
    return new Map([[later, 2]]);
  });
  const fresh = await race(async () => new Map([[later, 5]]));
  assert.equal(fresh.get(later), 5);
  await race(() => assert.fail('unexpected rebuild'));
  await assert.rejects(loadReportSnapshots({ ...ctx, householdId: 'other' }, 'cash', request, z.number(), () => assert.fail()), /Invalid report scope/);
  const warm = [await cash(), await assets(), await profit()];
  await db.exec(`DELETE FROM "ReportSnapshot" WHERE slot='epoch'`);
  assert.deepEqual([await cash(), await assets(), await profit()], warm);
  await db.exec(migration);
  assert.notEqual(await read('epoch', ''), epoch);
  assert.ok(await read('epoch', ''));
  // All three overview faces share the cash-flow rolling window, including a window
  // that crosses a calendar year (investment month buckets are per calendar year).
  const overviewMonths = months;
  assert.deepEqual((await loadOverviewAssets(ctx, overviewMonths)).assetLevels.map(row => row.month), overviewMonths);
  const overviewInvestment = await loadOverviewInvestment(ctx, overviewMonths, 'zh-CN');
  assert.deepEqual(overviewInvestment.investPnLRows.map(row => row.month), overviewMonths);
  const currentYear = Number(overviewMonths[overviewMonths.length - 1].slice(0, 4));
  const currentYearReport = await loadInvestmentProfitReport(ctx, { period: 'month', year: currentYear, month: 1, fundValuationMode: 'daily_nav_delta' });
  assert.equal(overviewInvestment.investmentThisYearProfit, currentYearReport.totals.totalProfit);
  console.log('PostgreSQL: all three reports, live fallback, isolation, edits, quotes, corruption and stale writer passed');
}

async function main() {
  sqlite();
  const db = await PGlite.create();
  const server = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0 });
  await db.exec(schema(false));
  await server.start();
  Object.assign(process.env, { DATABASE_URL: `postgresql://postgres@${server.getServerConn()}/postgres`, PG_POOL_MAX: '1', MMH_PRISMA_QUERY_LOG: '1', NODE_ENV: 'test' });
  process.env.NODE_PATH = path.dirname(path.dirname(require.resolve('next/dist/compiled/server-only')));
  require('node:module').Module._initPaths();
  require.cache[require.resolve('server-only')] = { exports: {} };
  const { prisma } = require('../src/lib/db/prisma');
  try {
    await postgres(db);
  } finally {
    await prisma.$disconnect();
    await global.prismaPool.end();
    await server.stop();
    await db.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
