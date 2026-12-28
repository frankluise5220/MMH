#!/usr/bin/env node
/**
 * 移动端卡片高度一致性守卫。
 *
 * 背景：存款（DepositShell → MobileRecordCards）与银行理财（FundShell 内联卡片）卡片高度不一致，
 * 根因是各 Shell 各自手写 `<article class="rounded-lg border ... shadow-sm">` 并按数据有无条件增删行/列。
 * 约定：移动端列表卡片一律走 `src/components/mobile/MobileCard.tsx`（统一外壳 + 固定槽位，
 * 空值渲染 `-` 占位、数值单行截断），组件里不再手写卡片外壳、不再用 `break-words` 撑高数值格。
 */
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const COMPONENTS_DIR = path.join(ROOT, "src", "components");
const CARD_FILE = "src/components/mobile/MobileCard.tsx";

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith(".tsx")) out.push(full);
  }
  return out;
}

/** 从 `<article` 起扫到标签结束的 `>`（跳过字符串与 `{}` 内的 `>`），返回标签文本。 */
function readOpeningTag(text, start) {
  let depth = 0;
  let quote = null;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") { quote = ch; continue; }
    if (ch === "{") { depth += 1; continue; }
    if (ch === "}") { depth = Math.max(0, depth - 1); continue; }
    if (ch === ">" && depth === 0) return text.slice(start, i + 1);
  }
  return text.slice(start, start + 400);
}

function lineOf(text, index) {
  return text.slice(0, index).split("\n").length;
}

const files = walk(COMPONENTS_DIR);
const errors = [];
let checkedCards = 0;

for (const file of files) {
  const rel = path.relative(ROOT, file).replace(/\\/g, "/");
  const text = fs.readFileSync(file, "utf8");

  // 规则 1：不允许手写卡片外壳（`<article>` 上直接写 rounded-lg/border/shadow-sm）。
  if (rel !== CARD_FILE) {
    const re = /<article\b/g;
    let match;
    while ((match = re.exec(text))) {
      const tag = readOpeningTag(text, match.index);
      if (/shadow-sm/.test(tag)) {
        errors.push(`${rel}:${lineOf(text, match.index)} 手写卡片外壳（<article> + shadow-sm），请改用 MobileCard`);
      }
    }
  }

  // 规则 2：用 MobileCard 的卡片里，数值格一律 truncate，不允许 break-words 换行撑高。
  if (rel !== CARD_FILE && /from\s+["'][^"']*mobile\/MobileCard["']/.test(text)) {
    const lines = text.split("\n");
    lines.forEach((line, idx) => {
      if (line.includes("break-words")) {
        errors.push(`${rel}:${idx + 1} 卡片里禁止 break-words（数值换行会让卡片高度不一致），请用 truncate`);
      }
    });
    checkedCards += 1;
  }
}

// 规则 3：统一卡片组件必须保留固定槽位导出（防止被精简回手写）。
const cardPath = path.join(ROOT, CARD_FILE);
if (!fs.existsSync(cardPath)) {
  errors.push(`缺少统一移动端卡片组件 ${CARD_FILE}`);
} else {
  const cardText = fs.readFileSync(cardPath, "utf8");
  for (const symbol of ["MobileCard", "MobileCardHeader", "MobileCardFields"]) {
    if (!new RegExp(`export function ${symbol}\\b`).test(cardText)) {
      errors.push(`${CARD_FILE} 缺少导出 ${symbol}`);
    }
  }
}

if (errors.length > 0) {
  console.error(`check-mobile-card 失败（${errors.length} 项）：`);
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}

console.log(`check-mobile-card 通过：${files.length} 个组件文件，${checkedCards} 个组件使用统一移动端卡片。`);
