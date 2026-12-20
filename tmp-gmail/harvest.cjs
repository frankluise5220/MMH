/**
 * Gmail 搜索结果抓取（node 版）
 *   node tmp-gmail/harvest.cjs "<query>" <slug> [maxRounds]
 * 依赖 playwright-cli 已登录会话
 */
const fs = require("fs");
const { execFileSync } = require("child_process");

const CLI = "C:\\Users\\jsbyf\\AppData\\Roaming\\npm\\node_modules\\@playwright\\cli\\playwright-cli.js";
const COLLECT = fs.readFileSync("e:/fs/wiseme/tmp-gmail/collect.js", "utf8").trim();
const SCROLL = fs.readFileSync("e:/fs/wiseme/tmp-gmail/scroll.js", "utf8").trim();

const query = process.argv[2];
const slug = process.argv[3];
const maxRounds = Number(process.argv[4] || 40);
const outFile = `e:/fs/wiseme/tmp-gmail/harvest-${slug}.jsonl`;

function cli(args) {
  try {
    return execFileSync(process.execPath, [CLI, ...args], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 180000,
    });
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

(async () => {
  const url = "https://mail.google.com/mail/u/0/#search/" + encodeURIComponent(query);
  cli(["goto", url]);
  await new Promise((r) => setTimeout(r, 8000));

  const seen = new Set();
  const rows = [];
  let stall = 0;
  for (let i = 0; i < maxRounds; i++) {
    const raw = cli(["eval", COLLECT]);
    const sj = resultOf(raw);
    let added = 0;
    if (sj.startsWith('"')) {
      try {
        const arr = JSON.parse(JSON.parse(sj));
        for (const [cells, em] of arr) {
          const key = em + "\t" + cells;
          if (seen.has(key)) continue;
          seen.add(key);
          rows.push(em + "\t" + cells);
          added++;
        }
      } catch (e) {
        console.log("PARSE_ERR", e.message, sj.slice(0, 80));
      }
    } else if (sj) {
      console.log("NOJSON", sj.slice(0, 80));
    }
    console.log(`round ${i} added=${added} total=${rows.length}`);
    if (added === 0) stall++; else stall = 0;
    if (stall >= 6) break;
    cli(["eval", SCROLL]);
    await new Promise((r) => setTimeout(r, 2200));
  }
  fs.writeFileSync(outFile, rows.join("\n"), "utf8");
  console.log(`DONE ${slug} rows=${rows.length} → ${outFile}`);
})();
