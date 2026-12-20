/**
 * 细化抓取：对饱和年份按季度再切，季度仍饱和则按月切
 *   node tmp-gmail/harvest-refine.cjs 2013,2014,...
 * 追加写入 tmp-gmail/harvest-years.jsonl（去重）
 */
const fs = require("fs");
const { execFileSync } = require("child_process");

const CLI = "C:\\Users\\jsbyf\\AppData\\Roaming\\npm\\node_modules\\@playwright\\cli\\playwright-cli.js";
const COLLECT = fs.readFileSync("e:/fs/wiseme/tmp-gmail/collect.js", "utf8").trim();
const outFile = "e:/fs/wiseme/tmp-gmail/harvest-years.jsonl";

function cli(args) {
  try {
    return execFileSync(process.execPath, [CLI, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 180000 });
  } catch (e) { return (e.stdout || "") + (e.stderr || ""); }
}
function resultOf(raw) {
  const lines = raw.split(/\r?\n/);
  let inside = false; const buf = [];
  for (const l of lines) {
    if (/^### Result/.test(l)) { inside = true; continue; }
    if (inside && /^### Ran Playwright/.test(l)) break;
    if (inside) buf.push(l);
  }
  return buf.join("\n").trim();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const existing = fs.existsSync(outFile) ? fs.readFileSync(outFile, "utf8").split(/\r?\n/).filter(Boolean) : [];
const seen = new Set(existing.map((l) => { const p = l.split("\t"); return p[1] + "\t" + p.slice(2).join("\t"); }));

async function runBucket(q, tag) {
  cli(["goto", "https://mail.google.com/mail/u/0/#search/" + encodeURIComponent(q)]);
  await sleep(6500);
  const sj = resultOf(cli(["eval", COLLECT]));
  if (!sj.startsWith('"')) { console.log("NOJSON", tag); return 0; }
  let arr;
  try { arr = JSON.parse(JSON.parse(sj)); } catch { console.log("PARSE_ERR", tag); return 0; }
  let added = 0;
  for (const [cells, em] of arr) {
    const key = em + "\t" + cells;
    if (seen.has(key)) continue;
    seen.add(key);
    existing.push(`${tag}\t${em}\t${cells}`);
    added++;
  }
  console.log(`${tag} got=${arr.length} added=${added} total=${existing.length}`);
  fs.writeFileSync(outFile, existing.join("\n"), "utf8");
  return arr.length;
}

const BASE = "subject:(账单 OR 对账单 OR 對帳單 OR 结单 OR statement)";
const range = (y, m0, m1) => {
  const endY = m1 > 12 ? y + 1 : y;
  const endM = m1 > 12 ? 1 : m1;
  return `after:${y}/${String(m0).padStart(2, "0")}/01 before:${endY}/${String(endM).padStart(2, "0")}/01`;
};

(async () => {
  const years = (process.argv[2] || "").split(",").map(Number).filter(Boolean);
  for (const y of years) {
    for (const [a, b, tag] of [[1, 3, `Q1`], [4, 6, `Q2`], [7, 9, `Q3`], [10, 12, `Q4`]]) {
      const got = await runBucket(`${BASE} ${range(y, a, b + 1)}`, `${y}${tag}`);
      if (got >= 50) {
        for (let m = a; m <= b; m++) await runBucket(`${BASE} ${range(y, m, m + 1)}`, `${y}M${String(m).padStart(2, "0")}`);
      }
    }
  }
  console.log(`DONE rows=${existing.length}`);
})();
