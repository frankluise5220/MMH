#!/usr/bin/env node
/**
 * 备份包格式门禁（静态检查）。
 *
 * 为什么需要它：备份包是唯一一个「导出」和「恢复」必须永远互认的产物，而它的读写曾经散落在
 * 导出路由、自动备份、财智转换和恢复任务四处。任何一处改回 JSON.stringify，老包就可能读不回来，
 * 或者包体积悄悄涨回百 MB 级——2026-10-26 那次 125MB 明文包直接把 3.3GB 的 NAS 拖进 swap、
 * 恢复界面卡在 36% 十几分钟，就是这条契约没人守的结果。
 *
 * 规则（与 src/lib/server/backup-package.ts 头部注释一致）：
 *   1. 字节只由 encodeBackupPackage 产出、只由 decodeBackupPackage 读入；
 *   2. 文件一律 gzip，靠魔数识别，不依赖文件名或包内字段；
 *   3. 读侧必须保留「无魔数 = 明文 JSON」的回退分支，老包无需迁移；
 *   4. 格式变更必须同步抬高 BACKUP_FORMAT_VERSION。
 *
 * 行为验证（真实编解码、压缩比、老包可读）在 scripts/verify-backup-package.ts（npm run check:backup-io）。
 *
 * Usage: node scripts/check-backup-package.cjs   （已接入 npm run check:backup）
 */
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

const packageSource = read("src/lib/server/backup-package.ts");
const backupSource = read("src/lib/server/backup.ts");
const backupFormatSource = read("src/lib/backup-format.ts");
const routeSource = read("src/app/api/v1/settings/backup/route.ts");
const autoBackupSource = read("src/lib/server/auto-backup.ts");
const caizhiSource = read("src/lib/importers/caizhi/export.ts");

const failures = [];
const expect = (condition, message) => {
  if (!condition) failures.push(message);
};

// 1. 唯一的编解码出入口
expect(
  packageSource.includes("export function encodeBackupPackage"),
  "backup-package.ts 必须导出 encodeBackupPackage：导出/自动备份/财智转换都只能通过它落盘。",
);
expect(
  packageSource.includes("export function decodeBackupPackage"),
  "backup-package.ts 必须导出 decodeBackupPackage：恢复只能通过它读取，否则老包的兼容判断会再次散落。",
);
expect(
  packageSource.includes("0x1f") && packageSource.includes("0x8b"),
  "backup-package.ts 必须用 gzip 魔数（0x1f 0x8b）识别压缩包，而不是依赖文件名或包内字段。",
);
expect(packageSource.includes("gunzipSync"), "decodeBackupPackage 必须支持解压 gzip 包。");
expect(
  packageSource.includes('JSON.parse(buffer.toString("utf8"))'),
  "decodeBackupPackage 必须保留明文回退分支：formatVersion ≤ 4 的老包没有魔数，必须照原样解析。",
);

// 2. 格式版本
const versionMatch =
  /export const BACKUP_FORMAT_VERSION = (\d+)/.exec(backupFormatSource) ??
  /export const BACKUP_FORMAT_VERSION = (\d+)/.exec(backupSource);
const version = versionMatch ? Number(versionMatch[1]) : 0;
expect(version >= 6, `BACKUP_FORMAT_VERSION 必须 ≥ 6（当前 ${version}）：5 起包文件一律 gzip，6 起系统备份可携带 households[]，改格式必须抬版本号。`);

// 2d. 恢复确认弹窗要向用户点名「包里有、当前版本不认识」的表，因此客户端的
// KNOWN_BACKUP_DATA_TABLES 必须与服务端 parseBackupPayload 显式解析的键完全一致。
const parserStart = backupSource.indexOf("export function parseBackupPayload");
const parserEnd = backupSource.indexOf("async function restoreSingleHouseholdBackup", parserStart);
expect(
  parserStart >= 0 && parserEnd > parserStart,
  "backup.ts 必须导出 parseBackupPayload，且其后紧跟 restoreSingleHouseholdBackup（清单断言依赖这个顺序）。",
);
const knownTablesStart = backupFormatSource.indexOf("KNOWN_BACKUP_DATA_TABLES = [");
const knownTablesEnd = backupFormatSource.indexOf("] as const", knownTablesStart);
expect(
  knownTablesStart >= 0 && knownTablesEnd > knownTablesStart,
  "backup-format.ts 必须导出 KNOWN_BACKUP_DATA_TABLES 数组。",
);
const parserKeys = new Set(
  [...backupSource.slice(parserStart, parserEnd).matchAll(/\bdata\.([A-Za-z]+)/g)].map((match) => match[1]),
);
const knownTables = new Set(
  [...backupFormatSource.slice(knownTablesStart, knownTablesEnd).matchAll(/"([A-Za-z]+)"/g)].map((match) => match[1]),
);
const missingFromClient = [...parserKeys].filter((key) => !knownTables.has(key));
const unknownToServer = [...knownTables].filter((key) => !parserKeys.has(key));
expect(
  missingFromClient.length === 0,
  `KNOWN_BACKUP_DATA_TABLES 缺少 parseBackupPayload 认识的键：${missingFromClient.join(", ")}。`,
);
expect(
  unknownToServer.length === 0,
  `KNOWN_BACKUP_DATA_TABLES 含有 parseBackupPayload 不解析的键（客户端会误报未识别数据）：${unknownToServer.join(", ")}。`,
);

// 2b. 系统备份必须带上全部账簿：只带当前账簿等于「换机时其余账簿没备份」。
expect(
  backupSource.includes("export async function buildSystemBackupPayload"),
  "backup.ts 必须导出 buildSystemBackupPayload：系统备份的语义是整机搬迁，不能只有当前账簿。",
);
expect(
  routeSource.includes("createSystemBackupJsonStream(") && routeSource.includes("createHouseholdBackupJsonStream("),
  "导出路由必须用流式 create*BackupJsonStream 构建载荷：整份载荷对象 + JSON.stringify 会把大账簿打爆 768MB 堆。",
);
expect(
  backupSource.includes("households 不是数组") && backupSource.includes("household.upsert"),
  "恢复端必须读取 households[] 并允许按原 id 新建账簿：否则多账簿系统包只能恢复第一本。",
);

// 2c. SQLite 系统备份：快照必须先压缩再加密，顺序反了 78MB 的包只降到 78MB。
expect(
  /cipher\.update\(encodeBackupSnapshotBytes\(bytes\)\)/.test(backupSource),
  "SQLite 快照必须在加密前 gzip（encodeBackupSnapshotBytes）：先加密后压省不掉体积。",
);
expect(
  backupSource.includes("decodeBackupSnapshotBytes(plaintext)"),
  "恢复端必须按 payloadEncoding 决定是否解压快照：老包密文里是裸快照，不能无条件 gunzip。",
);

// 3. 写入路径
expect(
  routeSource.includes("encodeBackupPackage("),
  "备份导出路由必须用 encodeBackupPackage 生成响应字节。",
);
expect(
  !/new Response\(\s*JSON\.stringify\(/.test(routeSource),
  "备份导出路由不得直接 JSON.stringify：那会绕过 gzip，把包体积和恢复内存又推回百 MB 级。",
);
expect(
  (autoBackupSource.match(/encodeBackupPackage\(/g) || []).length >= 2,
  "自动备份的两条路径（整库快照与按账簿）都必须用 encodeBackupPackage 写文件。",
);
expect(
  autoBackupSource.includes("createHouseholdBackupJsonStream(") &&
    autoBackupSource.includes("encryptBackupPayloadFromJsonChunks("),
  "自动备份必须走流式载荷 + 流式加密（createHouseholdBackupJsonStream / encryptBackupPayloadFromJsonChunks）。",
);
expect(
  caizhiSource.includes("encodeBackupPackage(encryptedPayload)"),
  "财智转换产出的 .mmh-backup 也必须走 encodeBackupPackage，否则转换出来的包与导出包格式不一致。",
);

// 4. 读取路径
expect(routeSource.includes("decodeBackupPackage("), "恢复路由必须通过 decodeBackupPackage 读取备份包。");
expect(
  !routeSource.includes('readFile(uploadedFilePath, "utf8")'),
  '恢复路由不得用 readFile(..., "utf8") 读包：压缩包会被当成 UTF-8 文本，直接解析失败。',
);

// 5. 旧入口彻底移除，避免两条并行路径
const legacyName = "serializeEncryptedBackupPackage";
for (const [file, source] of [
  ["src/lib/server/backup.ts", backupSource],
  ["src/app/api/v1/settings/backup/route.ts", routeSource],
  ["src/lib/server/auto-backup.ts", autoBackupSource],
  ["src/lib/importers/caizhi/export.ts", caizhiSource],
]) {
  expect(!source.includes(`export function ${legacyName}`), `${file} 不得再提供 ${legacyName}。`);
  expect(
    !new RegExp(`\\b${legacyName}\\(`).test(source),
    `${file} 仍在调用 ${legacyName}：包格式必须只有一条路径。`,
  );
}

if (failures.length > 0) {
  console.error("Backup package format check FAILED:");
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

console.log(
  `Backup package format check passed: gzip-only encode/decode, BACKUP_FORMAT_VERSION=${version}, legacy plain-text read kept.`,
);
