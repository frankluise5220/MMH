const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Check the contract index before adding a rule. Share identical behavior, document distinct meanings,
// and migrate all callers before retiring a rule. Add regression examples to check:shared and record
// before/after measurements in bench:shared for changes that target performance.
const owners = {
  'lib/format.ts': 'formatOptionalNumber formatLocalizedMoney formatCompactDate',
  'lib/date-utils.ts': 'statementCalendarPrefix',
  'lib/filter-selection.ts': 'toggleSelection toggleSelectionGroup resolveFilterDraft',
  'lib/invest/cash-direction.ts': 'isInvestmentCashIn',
  'lib/client/import-account-display.ts': 'buildImportAccountDisplays buildStatementAccountDisplays importAccountPickerOptions importAccountReplaceOptions',
  'lib/client/use-nested-account-options.ts': 'appendNestedAccountOption useNestedAccountOptions',
  'lib/statement/preview-flow.ts': 'normalizeTransferFlow previewTransferDirection batchTransferDirection flowAmountPatchForPreviewItem',
  'lib/client/colors.ts': 'importPreviewFlowValue importPreviewFlowAmountTextFor',
  'components/detail-columns.tsx': 'dateRangeFields numberRangeFields previewFlowFields createCashAccountColumn',
  'lib/api/entries-delete.ts': 'deleteRefreshScope',
  'lib/entry-edit-refresh.ts': 'planEntryEditRefresh',
  'lib/entry-reorder.ts': 'moveEntryToTarget applyConfirmedEntryOrder',
  'lib/client/detail-all-store.ts': 'patchDetailOrderAfterSave',
};
const contracts = new Map(Object.entries(owners).flatMap(([file, names]) => names.split(' ').map(name => [name, file])));
const declaration = /\b(?:function|const|let)\s+(\w+)\s*(?:[<(=])/g;
const rules = [
  ['lib/format.ts', /\.toLocaleString\(\w+,\s*\{\s*minimumFractionDigits:\s*2,\s*maximumFractionDigits:\s*2,?\s*\}\)/],
  ['lib/filter-selection.ts', /\b(\w+)\.includes\((\w+)\)\s*\?\s*\1\.filter\(\(?\w+\)?\s*=>\s*\w+\s*!==\s*\2\)\s*:\s*\[\.\.\.\1,\s*\2\]/],
  ['components/detail-columns.tsx', /filterKind:\s*["']numberRange["'],\s*filterText:\s*\(\w+\)\s*=>\s*(?:String|formatOptionalNumber)\((\w+\.\w+)(?:,\s*\d+)?\),\s*filterNumber:\s*\(\w+\)\s*=>\s*\1,\s*sortValue:\s*\(\w+\)\s*=>\s*\1\s*(?:\?\?\s*0)?,/],
  ['components/detail-columns.tsx', /filterKind:\s*["']dateRange["'],\s*filterText:\s*\(\w+\)\s*=>\s*(\w+\.\w+),\s*sortValue:\s*\(\w+\)\s*=>\s*\1,/],
  ['lib/api/entries-delete.ts', /\bfunction\s+getDeleteRefresh(?:Entry|Account)Ids\b/],
  ['lib/client/import-account-display.ts', /\.(?:map|sort)\([^;]{0,220}\breadAccountDisplaySettings\(/],
];
const cashActions = /\b([\w.]+)\s*===\s*(?:["']|FundSubtype\.)(redeem|switch_out|dividend_cash)["']?\s*\|\|\s*\1\s*===\s*(?:["']|FundSubtype\.)(redeem|switch_out|dividend_cash)["']?\s*\|\|\s*\1\s*===\s*(?:["']|FundSubtype\.)(redeem|switch_out|dividend_cash)\b/g;
function duplicates(file, text) {
  const issues = [];
  function report(match, owner) {
    if (owner && owner !== file) issues.push(`${file}:${text.slice(0, match.index).split('\n').length} reuse src/${owner}`);
  }
  // Keep each dialog on a shared width. Print-only overrides belong to the paper layout.
  for (const match of text.matchAll(/className=(?:"|\{\x60)([^"\x60\n]*\b(?:app-modal-panel|modal-width-(?:form|compact|wide))\b[^\x60\n]*)/g)) {
    const classes = match[1].split(/\s+/);
    if (!match[1].includes('modal-width-') || classes.some(token => !token.startsWith('print:') && /(?:^|:)!?(?:min-|max-)?w-/.test(token))) {
      report(match, 'app/globals.css');
    }
  }
  for (const match of text.matchAll(declaration)) report(match, contracts.get(match[1]));
  for (const match of text.matchAll(cashActions)) {
    if (new Set(match.slice(2)).size === 3) report(match, 'lib/invest/cash-direction.ts');
  }
  for (const [owner, rule] of rules) {
    const match = rule.exec(text);
    if (match) report(match, owner);
  }
  return issues;
}
for (const sample of [
  '<div className="app-modal-panel max-w-md">',
  '<div className="modal-width-wide min-w-[720px]">',
  'function deleteRefreshScope() {}',
  'x === "dividend_cash" || x === "redeem" || x === "switch_out"',
  'a.includes(id) ? a.filter(x => x !== id) : [...a, id]',
  'filterKind: "numberRange", filterText: (r) => String(r.x), filterNumber: (r) => r.x, sortValue: (r) => r.x,',
]) assert.equal(duplicates('sample.ts', sample).length, 1, sample);
assert.deepEqual(duplicates('sample.ts', 'x === "redeem" || x === "switch_out"'), []);
const files = fs.readdirSync('src', {recursive: true}).filter(file => /\.tsx?$/.test(file)).map(file => file.split(path.sep).join('/'));
for (const [file, names] of Object.entries(owners)) {
  const source = fs.readFileSync(path.join('src', file), 'utf8');
  const defined = new Set(Array.from(source.matchAll(declaration), match => match[1]));
  for (const name of names.split(' ')) assert.ok(defined.has(name), 'Missing shared function ' + name + ' in ' + file);
}
const issues = files.flatMap(file => duplicates(file, fs.readFileSync(path.join('src', file), 'utf8')));
if (issues.length) {
  console.error(issues.join('\n'));
  process.exitCode = 1;
} else console.log(`Shared rule checks passed for ${files.length} sources and ${contracts.size} shared functions`);
