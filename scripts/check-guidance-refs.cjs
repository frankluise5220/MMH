#!/usr/bin/env node
/**
 * Guidance reference guard (see AGENTS.md "Guidance Hygiene Rule").
 *
 * AGENTS.md and the docs map are guidance, not code. They cite repo paths and
 * `check:*` script names, and those citations silently rot when files are moved
 * or renamed. This guard fails when a backticked repo path or `check:*` name in
 * AGENTS.md no longer exists, so a stale rule is caught before an agent follows it.
 *
 * Scope: only AGENTS.md (local, gitignored). Missing file is not an error so the
 * check stays green in checkouts that do not carry the local guidance file.
 */
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const TARGETS = ["AGENTS.md"];

const packageJsonPath = path.join(ROOT, "package.json");
let scriptNames = new Set();
try {
  const pkg = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
  scriptNames = new Set(Object.keys(pkg.scripts || {}));
} catch (error) {
  console.error(`check:guidance cannot read package.json: ${error.message}`);
  process.exit(1);
}

function isRepoPathToken(token) {
  if (!/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.[A-Za-z0-9]+$/.test(token)) return false;
  if (token.includes("://") || token.includes("~")) return false;
  return true;
}

const failures = [];
let checkedPaths = 0;
let checkedScripts = 0;
let scannedFiles = 0;

for (const rel of TARGETS) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) continue;
  scannedFiles += 1;
  const text = fs.readFileSync(abs, "utf8");
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const re = /`([^`\n]+)`/g;
    let m;
    while ((m = re.exec(line)) !== null) {
      const token = m[1].trim();
      const npmRun = /(?:^|\s)npm run (check:[a-z0-9-]+)\b/.exec(token);
      const checkName = npmRun ? npmRun[1] : token;
      if (checkName.startsWith("check:") && /^check:[a-z0-9-]+$/.test(checkName)) {
        checkedScripts += 1;
        if (!scriptNames.has(checkName)) {
          failures.push(`${rel}:${i + 1} references missing script "${checkName}"`);
        }
        continue;
      }
      if (!isRepoPathToken(token)) continue;
      checkedPaths += 1;
      if (!fs.existsSync(path.join(ROOT, token))) {
        failures.push(`${rel}:${i + 1} references missing path "${token}"`);
      }
    }
  }
}

if (failures.length > 0) {
  console.error("Guidance reference guard failed:");
  for (const failure of failures) console.error(`  - ${failure}`);
  console.error(`\n${failures.length} stale reference(s). Fix the guidance text or restore the referenced path.`);
  process.exit(1);
}

console.log(
  `Guidance reference guard passed: ${scannedFiles} file(s), ${checkedPaths} path reference(s), ${checkedScripts} check script reference(s).`,
);
