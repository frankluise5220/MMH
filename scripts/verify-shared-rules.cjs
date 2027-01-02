const assert = require('node:assert/strict');
const fs = require('node:fs');
require('tsx/cjs');
const { FundSubtype } = require('@prisma/client');
const { isInvestmentCashIn } = require('../src/lib/invest/cash-direction');
const { businessDateKey, parseDateOrTimestamp } = require('../src/lib/date-utils');
const { accountRenderSettings } = require('../src/lib/account-display');
const { buildImportAccountDisplays } = require('../src/lib/client/import-account-display');
const { amountPatchForPreviewItem, flowAmountPatchForPreviewItem, normalizeTransferFlow, previewTransferDirection } = require('../src/lib/statement/preview-flow');

for (const action of [...Object.values(FundSubtype), null, undefined, 'unknown']) {
  assert.equal(isInvestmentCashIn(action), ['redeem', 'switch_out', 'dividend_cash'].includes(action), String(action));
}
assert.equal(parseDateOrTimestamp(' 2024-02-29 ').toISOString(), '2024-02-29T00:00:00.000Z');
assert.equal(businessDateKey(parseDateOrTimestamp('2024-03-01T00:30:00+08:00')), '2024-02-29');
for (const invalid of [null, '', 'bad']) assert.equal(parseDateOrTimestamp(invalid), null);

const row = { rawText: 'autopay', type: 'transfer', amount: -180000, account: 'A', remark: 'keep' };
const incoming = normalizeTransferFlow(row);
assert.equal(incoming.inflow, 180000);
assert.equal(incoming.remark, 'keep');
assert.equal(previewTransferDirection({ ...row, outflow: 1 }), 'out');
assert.deepEqual(amountPatchForPreviewItem(incoming, -5), { amount: 5, inflow: 5, outflow: undefined, transferDirection: 'in' });
assert.deepEqual(flowAmountPatchForPreviewItem(incoming, 'outflow', -3), { amount: 3, inflow: undefined, outflow: 3, transferDirection: 'out' });
const expense = { ...row, type: 'expense' };
assert.equal(normalizeTransferFlow(expense), expense);
assert.deepEqual(flowAmountPatchForPreviewItem(expense, 'inflow', 0), { type: 'income', amount: 0, inflow: 0, outflow: undefined });

const accounts = [{ id: 'a', name: 'Alex', kind: 'bank_debit', currency: 'USD', AccountGroup: { id: 'g', name: 'Alex' } },
  { id: 'b', name: 'Alex', kind: 'investment', investProductType: 'fund' }];
const displays = buildImportAccountDisplays(accounts, accountRenderSettings(['name'], 'CNY'));
assert.equal(displays.byId.get('a').listLabel, 'Alex');
assert.equal(displays.byId.get('a').tableHoverTitle.split('Alex').length, 3);
assert.equal(displays.select(a => a.kind === 'investment').find(a => a.id === 'b'), displays.byId.get('b'));
assert.equal(displays.options[0], displays.byId.get(displays.options[0].id));
for (const component of ['EmailSettingsPanel', 'StatementImportPreviewDialog', 'FundImportPreviewDialog', 'StockImportPreviewDialog', 'PropertyShell']) {
  const source = fs.readFileSync(require.resolve('../src/components/' + component + '.tsx'), 'utf8');
  assert.doesNotMatch(source, /readAccountDisplaySettings\s*\(/, component);
  assert.doesNotMatch(source, /function (normalizeTransferFlow|previewTransferDirection)\(/, component);
}
console.log('Shared investment, dates, preview flow and account projections passed');

const { toggleSelection, includesGroup, toggleSelectionGroup, resolveFilterDraft } = require('../src/lib/filter-selection');
const { appendNestedAccountOption } = require('../src/lib/client/use-nested-account-options');
const { normalizeUserFacingAccountKind, accountParentErrorKey } = require('../src/lib/account-kind-utils');
const selected = Object.freeze(['c', 'a']);
assert.deepEqual(toggleSelection(selected, 'a'), ['c']);
assert.deepEqual(toggleSelection(selected, 'b'), ['c', 'a', 'b']);
assert.equal(includesGroup(new Set(selected), ['a', 'b']), false);
assert.deepEqual(toggleSelectionGroup(selected, ['a', 'b', 'a']), ['c', 'a', 'b']);
assert.deepEqual(toggleSelectionGroup(['b', ...selected], ['a', 'b']), ['c']);
assert.deepEqual(resolveFilterDraft(null, true, ['a', 'b']), ['a', 'b']);
assert.deepEqual(resolveFilterDraft([], true, ['a', 'b']), []);
assert.deepEqual(resolveFilterDraft(selected, true, ['b', 'a']), ['a']);
assert.equal(resolveFilterDraft(null, false, ['a']), null);
assert.equal(resolveFilterDraft(selected, false, ['a']), selected);

const base = Object.freeze({ groupId: Object.freeze([]) });
const owner = appendNestedAccountOption(base, 'one', 'Alex');
const bank = appendNestedAccountOption(owner, 'one', 'Bank', { type: 'bank' });
assert.deepEqual(bank, { groupId: [{ id: 'one', name: 'Alex' }], institutionId: [{ id: 'one', name: 'Bank', type: 'bank' }] });
assert.equal(bank.groupId, owner.groupId);
assert.equal(appendNestedAccountOption(bank, 'one', 'Bank', { type: 'bank' }), bank);
assert.equal(appendNestedAccountOption(bank, 'one', 'Alex'), bank);
assert.equal(normalizeUserFacingAccountKind({ kind: 'investment', investProductType: 'deposit' }), 'deposit');
assert.equal(normalizeUserFacingAccountKind({ kind: 'investment', investProductType: 'property' }), 'fixed_asset');
assert.equal(accountParentErrorKey('ACCOUNT_PARENT_CURRENCY_CONFLICT'), 'settings.accounts.parentError.currencyConflict');
assert.equal(accountParentErrorKey('unknown'), '');
assert.equal(accountParentErrorKey(undefined), '');

const sourceOf = path => fs.readFileSync(require.resolve('../src/' + path), 'utf8');
for (const form of ['DepositFormModal', 'InsuranceEntryEditModal', 'InsuranceFormModal', 'RegularInvestForm', 'PropertyFormModal', 'InitModal', 'InvestmentFormModal']) {
  assert.match(sourceOf('components/' + form + '.tsx'), /useNestedAccountOptions\(/, form);
}
assert.match(sourceOf('lib/holding-entry/useHoldingEntryForm.ts'), /useNestedAccountOptions\(/);
const deposit = sourceOf('components/DepositShell.tsx');
assert.match(deposit, /key: "originalAmount"[^\n]*=> lot\.remainingAmount\)/);
assert.match(deposit, /key: "originalAmount"[^\n]*=> lot\.originalAmount\)/);

const { statementCalendarPrefix } = require('../src/lib/date-utils');
const { formatOptionalNumber, formatLocalizedMoney } = require('../src/lib/format');
const { dateRangeFields, numberRangeFields, previewFlowFields } = require('../src/components/detail-columns');
const { deleteRefreshScope } = require('../src/lib/api/entries-delete');
const { applyConfirmedEntryOrder, moveEntryToTarget } = require('../src/lib/entry-reorder');
const { batchTransferDirection } = require('../src/lib/statement/preview-flow');
const { buildStatementAccountDisplays, importAccountPickerOptions, importAccountReplaceOptions } = require('../src/lib/client/import-account-display');
for (const text of ['2026\u5e742\u67083\u65e5', '2026/02/3 12:30', '2026-2-03', '2026.2.3']) {
  assert.equal(statementCalendarPrefix(text), '2026-02-03');
}
assert.equal(statementCalendarPrefix('20260203'), undefined);
for (const lang of ['en-US', 'zh-CN', 'ja-JP']) assert.equal(formatLocalizedMoney(-1234.5, lang), '-1,234.50');
assert.equal(formatOptionalNumber(0, 4), '0.0000');
for (const invalid of [null, undefined, NaN, Infinity]) assert.equal(formatOptionalNumber(invalid), '-');
const number = numberRangeFields(x => x, 'absolute', { digits: 4, emptySort: null });
assert.deepEqual([number.filterNumber(-3), number.sortValue(-3), number.filterText(-3)], [3, -3, '-3.0000']);
assert.deepEqual([number.filterNumber(null), number.sortValue(null), number.filterText(null)], [null, null, '-']);
assert.equal(numberRangeFields(x => x).sortValue(null), 0);
const date = dateRangeFields(x => x, {emptyFilter: '-', emptySort: null});
assert.deepEqual([date.filterText(null), date.sortValue(null)], ['-', null]);
const transfer = {item: {type:'transfer', amount:-50, transferDirection:'in'}};
assert.equal(previewFlowFields('inflow').filterText(transfer), '50.00');
assert.equal(previewFlowFields('inflow').filterNumber(transfer), 50);
assert.equal(previewFlowFields('outflow').filterNumber(transfer), null);
assert.equal(previewFlowFields('inflow').filterNumber({item:{type:'income', amount:0}}), 0);
const repayment = { businessType: 'credit_card_repayment' };
assert.equal(batchTransferDirection({ ...repayment, importMode: 'credit_card', outflow: 1 }), 'in');
assert.equal(batchTransferDirection({ ...repayment, importMode: 'normal', inflow: 1 }), 'out');
assert.equal(batchTransferDirection({ inflow: 1, transferDirection: 'out' }), 'out');
assert.equal(batchTransferDirection({ inflow: 1 }), 'in');
const settings = accountRenderSettings(['name'], 'CNY');
const statement = buildStatementAccountDisplays([{...accounts[0], id: 'old', isActive: false}, ...accounts], settings);
assert.equal(statement.options.at(-1).id, 'old');
const picker = importAccountPickerOptions(statement.options);
const item = picker.find(o => o.id === 'a');
assert.match(item.label, /USD/);
assert.match(item.subLabel, /Alex/);
assert.equal(item.title.split('Alex').length, 3);
assert.equal(statement.byId.get('a').listLabel, 'Alex');
assert.deepEqual(importAccountReplaceOptions(statement.options).map(o => o.value), picker.map(o => o.id));
assert.deepEqual(deleteRefreshScope({ok: true, accountIds: ['a', 'b', 'a'], removedEntryIds: ['x','y','x'], deletedEntryIds: ['x']}, ['z']),
  { accountIds: ['a','b'], entryIds: ['x','y'], deletedEntryIds: ['x','y'] });
assert.deepEqual(deleteRefreshScope({ok: true, deletedEntryIds: ['x']}, ['z']).entryIds, ['x']);
assert.deepEqual(deleteRefreshScope({ok: true}, ['z']).entryIds, ['z']);
const rows = [{id:'a'}, {id:'other'}, {id:'b'}];
const ids = ['b', 'hidden', 'a'];
const ordered = applyConfirmedEntryOrder(rows, ids);
assert.deepEqual(ordered, [{id:'b', dayOrder:3000}, rows[1], {id:'a', dayOrder:1000}]);
assert.equal(applyConfirmedEntryOrder(ordered, ids), ordered);
assert.equal(moveEntryToTarget(rows, 'b', 'b', 'after'), rows);
assert.deepEqual(moveEntryToTarget(rows, 'b', 'a', 'before'), [rows[2], rows[0], rows[1]]);

async function verifyExchangeLabels() {
  const queries = [];
  const mock = (path, exports) => { require.cache[require.resolve(path)] = { exports }; };
  mock('../src/lib/db/prisma', { prisma: {
    exchangeFundHolding: {findMany: async () => []},
    exchangeFundTransaction: {findMany: async () => ['b','a','a'].map((cashAccountId, id) => ({
      cashAccountId, id: String(id), tradeDate: new Date('2026-01-01'), action:'buy', fundCode:'X', variant:'etf',
    }))},
    account: {findMany: async query => { queries.push(query); return [accounts[0]]; }},
  }});
  mock('../src/lib/exchange-fund/securities', {getExchangeFundSecurityNameMap: async () => new Map()});
  const { loadExchangeFundShellData } = require('../src/lib/server/exchange-fund-shell');
  const load = labels => loadExchangeFundShellData({ householdId: 'home', accountId: 'fund', displaySettings: settings,
    accountTableLabelLookup: { labels, titles: {b:'Bank B'} } });
  const complete = await load({a:'A', b:'B'});
  assert.equal(complete.entries[0].cashAccountTitle, 'Bank B');
  assert.equal(queries.length, 0);
  const partial = await load({b:'B'});
  assert.equal(queries.length, 1);
  assert.deepEqual(queries[0].where, {householdId:'home', id:{in:['a']}});
  assert.equal(partial.entries[1].cashAccountLabel, 'Alex');
  assert.match(partial.entries[1].cashAccountTitle, /USD/);
}

async function verifyInteraction() {
  await verifyExchangeLabels();
  const { build } = require('esbuild');
  const { chromium } = require('playwright');
  const app = `
    import { useState } from 'react';
    import { createRoot } from 'react-dom/client';
    import { MultiSelectFilterDropdown } from './src/components/MultiSelectFilterDropdown';
    import { AccountKindIcon } from './src/components/accounts/AccountKindIcon';
    import { useNestedAccountOptions } from './src/lib/client/use-nested-account-options';
    import { createDateColumn, createEntryDateColumn, createAmountColumn, createRateColumn, createTextColumn, createCashAccountColumn } from './src/components/detail-columns';
    const source = {groupId: [{ id: 'a', name: 'Alex' }]};
    const spec = {key: 'x', label: 'X', width: 100};
    const value = row => row.x;
    const profit = createAmountColumn(spec, value, {filterNumber: r => Math.abs(r.x), visible: n => n !== 0});
    const rate = createRateColumn(spec, value);
    const item = { x: -23 };
    const columns = [createEntryDateColumn('Date').render({date: ''}), createDateColumn(spec, value).render({}),
      rate.render({x: 0}), rate.render({}), profit.render({x: 0}), createTextColumn(spec, value, 'note').render({x: 'memo'}),
      createCashAccountColumn('Cash').render({ cashAccountLabel: 'A', cashAccountTitle: 'Bank A' })];
    function App() {
      const [checked, setChecked] = useState([]);
      const [open, setOpen] = useState(true);
      const {localNestedFieldData, handleNestedOptionCreated} = useNestedAccountOptions(source);
      return <>
        <MultiSelectFilterDropdown options={['a','b','c']} selectedValues={checked} onChange={setChecked}
          labelFor={v => v} allLabel="All" groups={[{key:'g', label:'Group', values:['a','b','stale']}, {key:'h', label:'Other', values:['c']}]} />
        <output id="checked">{checked.join(',')}</output>
        <button onClick={() => setOpen(!open)}>Toggle</button>
        {open && <section><button onClick={() => handleNestedOptionCreated('b','Blair')}>Add</button>
          <output id="owners">{localNestedFieldData.groupId.map(o => o.name).join(',')}</output></section>}
        <div id="icons"><AccountKindIcon kind="bank_credit"/><AccountKindIcon kind="unknown"/></div>
        <div id="cells">{columns.map((node,i) => <div key={i}>{node}</div>)}</div>
        <output id="facts">{JSON.stringify([profit.filterNumber(item),profit.sortValue(item),profit.filterText(item),rate.filterNumber({}),rate.filterText({x:0})])}</output>
      </>;
    }
    createRoot(document.querySelector('main')).render(<App/>);
  `;
  const bundle = await build({stdin: {contents: app, resolveDir: process.cwd(), loader: 'tsx'}, jsx: 'automatic',
    bundle: true, write: false, define: {'process.env': '{}', 'process.env.NODE_ENV': '"production"'}});
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setContent('<main></main>');
    await page.addScriptTag({content: bundle.outputFiles[0].text});
    const button = name => page.getByRole('button', {name, exact: true}).click();
    await button('All');
    for (const [name, expected] of [['Group', 'a,b'], ['a', 'b'], ['Other', 'b,c'], ['Group', 'b,c,a'], ['Group', 'c']]) {
      await page.getByRole('checkbox', {name, exact: true}).click();
      assert.equal(await page.locator('#checked').textContent(), expected);
    }
    await button('Add');
    await button('Toggle');
    assert.equal(await page.locator('#owners').count(), 0);
    await button('Toggle');
    await button('Add');
    assert.equal(await page.locator('#owners').textContent(), 'Alex,Blair');
    assert.deepEqual(await page.locator('#cells > div').allTextContents(), ['', '-', '0%', '-', '-', 'memo', 'A']);
    assert.equal(await page.locator('[data-account-hint]').getAttribute('title'), 'Bank A');
    assert.deepEqual(JSON.parse(await page.locator('#facts').textContent()), [23, -23, '-23', null, '0']);
    assert.equal(await page.locator('#icons .lucide-credit-card').count(), 1);
    assert.equal(await page.locator('#icons .lucide-building-2').count(), 1);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}
verifyInteraction().then(() => console.log('Shared filter, nested options, account kinds and column interactions passed')).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
