const assert = require('node:assert/strict');
const { build } = require('esbuild');
const { chromium } = require('playwright');
require('tsx/cjs');
const { accountRenderSettings, buildAccountDisplayOption, buildFlatAccountOptions, buildGroupedAccountOptions,
  getAccountDisplay, buildAccountTableCells, accountOptionRow, accountTableCell, accountOptionFromParts, distinguishAccountOptions, supplementalAccountTail, accountNumberTail, exportAccountLabel, primaryCardRows } = require('../src/lib/account-display.ts');
const { buildDetailFilterSql } = require('../src/lib/server/detail-query-filters.ts');
const base = { id: 'a', name: 'Payroll', kind: 'bank_debit', currency: 'CNY', numberMasked: '123456781234',
  Institution: { name: 'Demo Bank', shortName: 'DB' }, AccountGroup: { id: 'g', name: 'Alex' } };
const display = (row, fields = ['name']) => buildAccountDisplayOption(row, undefined, accountRenderSettings(fields, 'CNY'));
const card = display(base);
for (const name of ['1234', 'DB1234', 'Bank (1234)', '123456 1234', '1234-5678']) {
  assert.equal(supplementalAccountTail(name, base.numberMasked), '');
  assert.equal(display({...base, name}, ['name', 'last4']).listLabel, name);
  assert.equal(display({...base, name}).selectorCoreLabel, name);
}
for (const name of ['123456', '001234', 'DB912345']) {
  const account = display({...base, name}, ['name','last4']);
  const expected = name + '\u00b71234';
  assert.equal(account.listLabel, expected);
  assert.equal(account.selectorCoreLabel, expected);
  assert.equal(supplementalAccountTail(name, base.numberMasked), '1234');
  assert.equal(distinguishAccountOptions([{label:name, accountLast4:'1234'}, {label:name, accountLast4:'5678'}])[0].label, expected);
}
assert.equal(supplementalAccountTail('Account 0123', '****0123'), '');
assert.equal(supplementalAccountTail('Account', null), '');
assert.equal(display({...base,name:'DB1234'}, ['institutionShort','name','last4','currency']).listLabel, 'DB1234');
assert.equal(buildAccountDisplayOption(base, undefined, accountRenderSettings(['name','currency'], 'USD')).listLabel, 'Payroll\u00b7CNY');
const title = 'DB \u00b7 Payroll \u00b7 1234 \u00b7 CNY \u00b7 Alex \u00b7 \u501f\u8bb0\u5361';
assert.equal(card.selectorLabel, 'DB\u00b7Payroll');
assert.equal(card.listLabel, 'Payroll');
assert.equal(card.subLabel, 'Alex \u00b7 \u501f\u8bb0\u5361');
assert.equal(card.hoverTitle, title);
assert.equal(card.tableHoverTitle, title);
assert.equal(display({ ...base, name: 'Alex' }).hoverTitle.split('Alex').length, 3);
assert.equal(display({ ...base, currency: 'USD' }).selectorLabel, 'DB\u00b7Payroll\u00b7USD');
assert.equal(display({ ...base, Institution: { name: 'Demo Bank' } }).selectorLabel, 'Demo Bank\u00b7Payroll');
assert.equal(display({ ...base, name: 'Demo Bank Payroll USD', currency: 'USD' }).selectorLabel, 'Demo Bank Payroll USD');
assert.equal(display(base, ['owner', 'name', 'last4']).listLabel, 'Alex\u00b7Payroll\u00b71234');
assert.equal(display(base, ['owner', 'name', 'last4']).selectorLabel, card.selectorLabel);
assert.equal(accountNumberTail(base.numberMasked), '1234');
assert.ok(!JSON.stringify(card).includes(base.numberMasked));
assert.notEqual(exportAccountLabel(base), card.listLabel);
const settings = accountRenderSettings(['owner', 'name', 'last4'], 'CNY');
const dropdown = getAccountDisplay(base, 'dropdown', settings);
assert.deepEqual(dropdown, accountOptionRow(base, settings));
assert.equal(dropdown.label, card.selectorLabel);
assert.equal(dropdown.subLabel, card.subLabel);
assert.deepEqual(getAccountDisplay(base, 'table', settings), accountTableCell(base, settings));
assert.equal(getAccountDisplay(base, 'table', settings).label, dropdown.listLabel);
assert.equal(getAccountDisplay(base, 'management', settings).label, base.name);
assert.equal(getAccountDisplay(base, 'sidebar', settings).shortLabel, card.selectorCoreLabel);
for (const mode of ['dropdown', 'table', 'management', 'sidebar']) {
  assert.equal(getAccountDisplay(base, mode, settings).title, title);
}
assert.equal(accountOptionFromParts({ ...base, institutionName: 'Demo Bank', institutionShortName: 'DB', groupName: 'Alex' }, settings).title, title);
const loan = display({ ...base, kind: 'loan', Counterparty: { name: 'Sam' } });
assert.ok(loan.selectorLabel.includes('Sam') && loan.subLabel.includes('Alex') && !loan.subLabel.includes('Sam'));
const other = display({ ...base, id: 'b', numberMasked: '****5678' });
const credit = { ...base, kind: 'bank_credit' };
const primary = primaryCardRows([credit, { ...credit, id: 'child', parentId: 'a' }, { ...credit, id: 'extra', cardRole: 'supplementary' }], accountRenderSettings(['name'], 'CNY'));
assert.deepEqual(primary.map(row => row.id), ['a']);
assert.equal(primary[0].title, display(credit).hoverTitle);
const grouped = buildGroupedAccountOptions([card]);
const flat = buildFlatAccountOptions([card, other]);
assert.deepEqual(distinguishAccountOptions(flat).map(option => option.label), ['DB\u00b7Payroll\u00b71234', 'DB\u00b7Payroll\u00b75678']);
for (const option of [grouped.at(-1), flat[0]]) {
  assert.equal(option.title, title);
  assert.equal(option.subLabel, card.subLabel);
  assert.ok(option.searchAliases.includes('Demo Bank'));
}
const { withAccountDisplayFields } = require('../src/lib/server/account-display-fields.ts');
const api = withAccountDisplayFields(base, settings);
assert.equal(api.label, dropdown.label);
assert.equal(api.listLabel, dropdown.listLabel);
assert.equal(api.displaySubLabel, dropdown.subLabel);
assert.equal(api.tableHoverTitle, title);
assert.equal(withAccountDisplayFields({ ...base, kind: 'investment', investProductType: 'deposit' }, settings).kind, 'deposit');
const parent = { ...display(credit), isAggregate: true };
const child = { ...display({ ...credit, id: 'child', currency: 'USD', name: 'Payroll USD' }), accountParentId: parent.id };
const cells = buildAccountTableCells(new Map([[parent.id, parent], [child.id, child]]), settings);
assert.equal(cells.get(child.id).label, parent.listLabel);
assert.equal(cells.get(child.id).title, child.hoverTitle);
assert.ok(cells.get(child.id).title.includes('USD'));
assert.equal(buildAccountTableCells(new Map(), settings).size, 0);
const db = new (require('node:sqlite').DatabaseSync)(':memory:');
db.exec(`CREATE TABLE entries (accountId TEXT, toAccountId TEXT, amount INTEGER, accountName TEXT, toAccountName TEXT);
  INSERT INTO entries VALUES ('a','b',-1,'Payroll','Payroll'), ('a','b',1,'Payroll','Payroll'), ('c','b',-2,'Other','Payroll');`);
for (const [filters, expected] of [[{ account: ['a'] }, [-1]], [{ account: ['b'] }, [1, -2]], [{ related: ['b'] }, [-1]]]) {
  const sql = buildDetailFilterSql(filters, { scopeAccountIds: ['a', 'b'] });
  assert.deepEqual(db.prepare('SELECT amount FROM entries c WHERE 1=1 ' + sql.sql).all(...sql.values).map(row => row.amount), expected);
}
db.close();

async function main() {
  const app = `
    import { createRoot } from 'react-dom/client';
    import { useState } from 'react';
    import { SmartSelect } from '@/components/SmartSelect';
    import { AccountDisplay } from '@/components/AccountDisplay';
    import { accountRenderSettings } from '@/lib/account-display';
    import { HintLayer } from '@/components/HintLayer';
    function Picker({options}) {
      const [value, change] = useState('');
      return <SmartSelect mode="single" options={options} value={value} onChange={change} />;
    }
    function Example() {
      const [showOwner, change] = useState(false);
      const settings = accountRenderSettings(showOwner ? ['owner', 'name', 'last4'] : ['name'], 'CNY');
      const account = ${JSON.stringify(base)};
      return <section>
        <button onClick={() => change(!showOwner)}>Change</button>
        {['dropdown', 'table', 'sidebar', 'management'].map(mode => <div key={mode} id={mode}>
          <AccountDisplay account={account} mode={mode} settings={settings}/>
        </div>)}
      </section>;
    }
    createRoot(document.querySelector('main')).render(<><HintLayer/><Example/><Picker options={${JSON.stringify(grouped)}}/><Picker options={${JSON.stringify(flat)}}/></>);`;
  const bundle = await build({ stdin: { contents: app, resolveDir: process.cwd(), loader: 'tsx' }, jsx: 'automatic', bundle: true, write: false,
    define: { 'process.env': '{}', 'process.env.NODE_ENV': '"production"' } });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ hasTouch: true });
    page.setDefaultTimeout(4000);
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<main></main>' }));
    await page.goto('http://localhost/');
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    assert.equal(await page.locator('#table').textContent(), base.name);
    await page.getByRole('button', { name: 'Change' }).click();
    assert.equal(await page.locator('#table').textContent(), dropdown.listLabel);
    assert.equal(await page.locator('#management').textContent(), base.name);
    assert.equal(await page.locator('#dropdown').textContent(), dropdown.label + dropdown.subLabel);
    for (const mode of ['table', 'dropdown', 'sidebar', 'management']) {
      assert.equal(await page.locator('#' + mode + ' > span').getAttribute('data-account-hint'), title);
    }
    const triggers = page.locator('[data-smart-select-trigger]');
    for (let i = 0; i < 2; i++) {
      const trigger = triggers.nth(i);
      await trigger.click();
      const option = page.locator('[role=option]').filter({ hasText: 'Payroll' }).first();
      await option.hover();
      assert.equal(await option.getAttribute('title'), title);
      assert.equal(await option.locator('span').filter({ hasText: 'Alex' }).last().getAttribute('title'), title);
      if (i) {
        assert.ok((await option.textContent()).includes('1234'));
        await option.dispatchEvent('pointerdown', { pointerType: 'touch', isPrimary: true });
        await option.dispatchEvent('pointermove', { pointerType: 'touch', clientX: 2, clientY: 3 });
        assert.equal(await page.locator('[data-mmh-hint=account-touch]').textContent(), title);
        await option.dispatchEvent('pointerup', { pointerType: 'touch' });
        await option.dispatchEvent('click');
        assert.ok(await option.isVisible());
      }
      await option.click();
      assert.equal(await trigger.getAttribute('data-account-hint'), title);
      assert.ok((await trigger.textContent()).includes(card.subLabel));
    }
    console.log('Account identity: formatting, SQLite, grouped/flat selection and touch hold passed');
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
