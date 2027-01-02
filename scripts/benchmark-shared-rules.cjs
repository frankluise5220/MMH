// Deterministic synthetic inputs. Alternate execution order and verify equal results.
require('tsx/cjs');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { accountRenderSettings, formatAccountTableLabel, formatAccountTableTitle } = require('../src/lib/account-display');
const { buildStatementAccountDisplays } = require('../src/lib/client/import-account-display');
const { resolveFilterDraft, toggleSelectionGroup } = require('../src/lib/filter-selection');

function benchmark(name, before, after) {
  const times = [[], []];
  const methods = [before, after];
  for (let i = 0; i < 14; i++) {
    const results = [];
    for (const index of [i % 2, 1 - i % 2]) {
      const start = performance.now();
      results[index] = methods[index]();
      if (i >= 3) times[index].push(performance.now() - start);
    }
    assert.deepEqual(results[0], results[1], name);
  }
  const [oldMs, newMs] = times.map(samples => samples.sort((a, b) => a - b)[5]);
  console.log(`${name} (median ms, 11 runs): ${oldMs.toFixed(3)} -> ${newMs.toFixed(3)}`);
}
const visible = Array.from({length: 5000}, (_, i) => `account-${i}`);
const draft = visible.filter((_, i) => i % 2 === 0);
benchmark('Apply 2500 checked IDs to 5000 search results',
  () => visible.filter(id => draft.includes(id)), () => resolveFilterDraft(draft, true, visible));
const group = draft.slice(0, 1250);
benchmark('Deselect 1250 IDs from 2500 checked IDs',
  () => group.every(id => draft.includes(id)) ? draft.filter(id => !group.includes(id)) : [...new Set([...draft, ...group])],
  () => toggleSelectionGroup(draft, group));

// Keep label order identical. Exclude cookie I/O from the old comparator.
const settings = accountRenderSettings(['name'], 'CNY');
const accounts = Array.from({length: 500}, (_, i) => ({
  id: String(i), name: `Bank ${(i * 137) % 500}`, kind: 'bank_debit', currency: 'CNY',
  AccountGroup: { id: 'owner', name: 'Alex' },
}));
const label = account => formatAccountTableLabel(account, '', settings);
benchmark('Sort and prepare 500 statement account labels and titles', () =>
  [...accounts].sort((a, b) => label(a).localeCompare(label(b), 'zh-Hans-CN'))
    .map(a => [a.id, label(a), formatAccountTableTitle(a, label(a), settings)]), () =>
  buildStatementAccountDisplays(accounts, settings).options.map(a => [a.id, a.listLabel, a.tableHoverTitle]));
