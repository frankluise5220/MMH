/**
 * Gmail 账单按时间分桶抓取（每桶结果 < 50，避免滚动翻页失效）
 *   node tmp-gmail/harvest-years.cjs [fromYear] [toYear]
 * 输出 tmp-gmail/harvest-years.jsonl（去重，含 查询桶 列）
 */
const fs = require("fs");
const { execFileSync } = require("child_process");

const CLI = "C:\\Users\\jsbyf\\AppData\\Roaming\\npm\\node_modules\\@playwright\\cli\\playwright-cli.js";
const COLLECT = fs.readFileSync("e:/fs/wiseme/tmp-gmail/collect.js", "utf8").trim();
const outFile = "e:/fs/wiseme/tmp-gmail/harvest-years.jsonl";

function cli(args) {
  try {
    return execFileSync(process.execPath, [CLI, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 180000 });
  } catch (e) {
    return (e.stdout || "") + (e.stderr || "");
  }
}
function resultOf(raw) {
  const lines = raw.split(/\r?\n/);
  let inside = false;
  const buf = [];
  for (const l of lines) {
    if (/^### Result/.test(l)) { inside = true; continue; }
    if (inside && /^### Ran Playwright/.test(l)) break;
    if (inside) buf.push(l);
  }
  return buf.join("\n").trim();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const seen = new Set();
const rows = [];

async function runBucket(q, tag) {
  cli(["goto", "https://mail.google.com/mail/u/0/#search/" + encodeURIComponent(q)]);
  await sleep(7000);
  const sj = resultOf(cli(["eval", COLLECT]));
  if (!sj.startsWith('"')) { console.log("NOJSON", tag); return 0; }
  let arr;
  try { arr = JSON.parse(JSON.parse(sj)); } catch { console.log("PARSE_ERR", tag); return 0; }
  let added = 0;
  for (const [cells, em] of arr) {
    const key = em + "\t" + cells;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push(`${tag}\t${em}\t${cells}`);
    added++;
  }
  console.log(`${tag} got=${arr.length} added=${added} total=${rows.length}`);
  return arr.length;
}

(async () => {
  const y0 = Number(process.argv[2] || 2010);
  const y1 = Number(process.argv[3] || 2026);
  const BASE = "subject:(账单 OR 对账单 OR 對帳單 OR 结单 OR statement)";
  for (let y = y0; y <= y1; y++) {
    const q = `${BASE} after:${y}/01/01 before:${y + 1}/01/01`;
    const got = await runBucket(q, String(y));
    if (got >= 50) {
      // 结果可能被截断，按半年再切
      for (const [m0, m1, tag] of [[1, 6, `${y}H1`], [7, 12, `${y}H2`]]) {
        const mm0 = String(m0).padStart(2, "0");
        const mm1 = String(m1 === 12 ? 12 : m1 + 1).padStart(2, "0");
        const endY = m1 === 12 ? y + 1 : y;
        const q2 = `${BASE} after:${y}/${mm0}/01 before:${endY}/${mm1}/01`;
        await runBucket(q2, tag);
      }
    }
    fs.writeFileSync(outFile, rows.join("\n"), "utf8");
  }
  console.log(`DONE rows=${rows.length} → ${outFile}`);
})();
