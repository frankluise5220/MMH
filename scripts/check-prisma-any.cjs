/**
 * Guard: Prisma 客户端不得退化成 any。
 *
 * 背景（2027-01-02 存款转出编辑报错）：
 *   `loadDepositWithdrawableAmount` 的参数写成 `client?: any`，`select` 里写了
 *   不存在的字段 `fundProductId`，TypeScript 完全没检查，`tsc` 全绿，
 *   直到用户在界面上编辑存款利息提取记录才炸 `Invalid prisma.txRecord.findMany()`。
 *   同一时期 `tx: any` 还掩盖了 `upsertFundBuyRefundRecord` 返回契约不一致、
 *   `currency: null` 写入非空列等错误。
 *
 * 规则：数据库句柄（client / tx / db）必须显式声明为 Prisma 类型，
 *       例如 `Prisma.TransactionClient` 或 `Prisma.TransactionClient | typeof prisma`；
 *       禁止用 `any` 或 `prisma as any` 绕过字段/参数检查。
 *
 * 用法：node scripts/check-prisma-any.cjs
 *   存在未登记的逃逸写法时退出码 1。
 */
const fs = require("fs");
const path = require("path");

const PROJECT_ROOT = path.resolve(__dirname, "..");
const ROOT = path.join(PROJECT_ROOT, "src");

/** 已确认的例外：文件相对路径 -> 原因。新增例外必须写清理由。 */
const ALLOWED = new Map([
  [
    "src/app/api/v1/db/data/route.ts",
    "管理后台通用数据浏览器按 model 名动态取 delegate，无法静态确定模型类型",
  ],
]);

const PATTERNS = [
  { name: "db-client-any-param", re: /\b(client|tx|db|prismaClient)\s*\??\s*:\s*any\b/ },
  { name: "prisma-as-any", re: /\bprisma\s+as\s+any\b/ },
  { name: "(prisma-as-any)", re: /\(\s*prisma\s+as\s+any\s*\)/ },
  { name: "(tx-as-any)", re: /\(\s*tx\s+as\s+any\s*\)/ },
];

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      walk(full, out);
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const rel = (file) => path.relative(PROJECT_ROOT, file).replace(/\\/g, "/");
const hits = [];
for (const file of walk(ROOT)) {
  const relative = rel(file);
  if (ALLOWED.has(relative)) continue;
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) return;
    for (const pattern of PATTERNS) {
      if (pattern.re.test(line)) {
        hits.push({ file: relative, line: index + 1, rule: pattern.name, text: trimmed.slice(0, 140) });
        break;
      }
    }
  });
}

if (hits.length === 0) {
  console.log("[check:prisma-any] OK：没有数据库句柄退化成 any 的写法");
  process.exit(0);
}

console.error(`[check:prisma-any] 发现 ${hits.length} 处 Prisma 客户端 any 逃逸：`);
for (const hit of hits) {
  console.error(`  ${hit.file}:${hit.line} [${hit.rule}] ${hit.text}`);
}
console.error("请改为 Prisma.TransactionClient 或 Prisma.TransactionClient | typeof prisma；确属必要的例外登记在 ALLOWED 并写明原因。");
process.exit(1);
