// Run with node scripts/verify-shared-display.cjs. No live household is needed.
require('tsx/cjs');
const assert = require('node:assert/strict');
const { build } = require('esbuild');
const { chromium } = require('playwright');
const { formatCompactDate, formatSignedMoney, formatSignedCurrencyMoney } = require('../src/lib/format');

assert.equal(formatCompactDate('2024-02-29T23:00:00-08:00'), '02.29');
assert.equal(formatCompactDate('2027-01-01'), '01.01');
assert.equal(formatCompactDate('pending'), 'pending');
for (const value of [null, undefined, '']) assert.equal(formatCompactDate(value), '');
assert.equal(formatSignedMoney(0), '0.00');
assert.equal(formatSignedMoney(0, 'nonnegative'), '+0.00');
assert.equal(formatSignedMoney(-11080.83), '-11,080.83');
assert.equal(formatSignedMoney(180000), '+180,000.00');
assert.equal(formatSignedCurrencyMoney(-1234.5, 'USD'), '-$1,234.50');
assert.equal(formatSignedCurrencyMoney(1234.5, 'JPY'), '+\u00a51,235');
assert.equal(formatSignedCurrencyMoney(0), '\u00a50.00');
assert.equal(formatSignedCurrencyMoney(10, 'CAD'), '+CAD 10.00');

const app = `
import { createRoot } from 'react-dom/client';
import { GuideHotspot, visibleGuideRect, firstVisibleGuideRect, guideTooltipOffsetStyle } from './src/components/GuideHotspot';
import { MonthlyCashFlowChart } from './src/components/MonthlyCashFlowChart';
import { MoneyChartTooltip } from './src/components/MoneyChartTooltip';
const panel = document.querySelector('section');
const viewport = { width: 800, height: 600 };
const rect = firstVisibleGuideRect(panel, panel.getBoundingClientRect(), 'i');
const absolute = visibleGuideRect(panel.lastElementChild, viewport);
window.measurements = { rect, absolute, style: guideTooltipOffsetStyle(rect, 400, 200) };
const rows = [{ month: '2026-12', income: 12345.67, expense: 89 }];
createRoot(document.querySelector('main')).render(<>
  <GuideHotspot rect={absolute} guideWidth={800} guideHeight={600} title="Help" text="Test" />
  <div id="chart" style={{width: 600}}><MonthlyCashFlowChart rows={rows} isRedUp /></div>
  <div id="masked"><MonthlyCashFlowChart rows={rows} isRedUp masked compact /></div>
  <div id="inactive"><MoneyChartTooltip active payload={[]} /><MoneyChartTooltip active={false} payload={[{value:100}]} /></div>
</>);`;

async function main() {
  const bundle = await build({stdin: {contents: app, resolveDir: process.cwd(), loader: 'tsx'},
    bundle: true, write: false, jsx: 'automatic', define: {'process.env': '{}', 'process.env.NODE_ENV': '"production"'}});
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport: {width: 800, height: 600}});
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => route.fulfill({contentType: 'text/html', body: `
      <style>.invisible{visibility:hidden} .absolute{position:absolute}</style>
      <section style="position:absolute;top:300px;left:100px;width:400px;height:200px">
        <i hidden></i><i style="position:absolute;left:350px;top:160px;width:70px;height:50px"></i>
      </section><main></main>`}));
    await page.goto('http://localhost/');
    await page.addScriptTag({content: bundle.outputFiles[0].text});
    const { rect, absolute, style } = await page.evaluate(() => window.measurements);
    assert.deepEqual(rect, {left:350, top:160, right:400, bottom:200, width:50, height:40});
    assert.deepEqual(absolute, {left:450, top:460, right:520, bottom:510, width:70, height:50});
    assert.equal(style.left + rect.left + style.width, 388);
    assert.equal(style.bottom, 48);
    const hotspot = page.locator('[data-guide-hotspot]');
    const text = hotspot.getByText('Test', {exact: true});
    await hotspot.locator('button').click();
    await page.mouse.move(0, 0);
    await text.waitFor({state: 'visible'});
    await hotspot.locator('button').click();
    await text.waitFor({state: 'hidden'});
    assert.equal(await page.locator('#masked').textContent(), '****');
    assert.equal(await page.locator('#inactive').textContent(), '');
    await page.locator('#chart .recharts-wrapper').hover({position:{x:300,y:80}});
    const tooltip = page.locator('#chart .recharts-tooltip-wrapper');
    await tooltip.getByText('12,345.67', {exact:true}).waitFor();
    assert.match(await tooltip.textContent(), /2026-12/);
    assert.match(await tooltip.textContent(), /89\.00/);
    assert.deepEqual(errors, []);
    console.log('Signed amounts, compact dates, guide offsets, pinning, chart hover and masking passed');
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
