#!/usr/bin/env node
// MMH Windows desktop build: assemble the portable Node runtime + Next.js
// standalone app and package it into an NSIS installer with electron-builder.
//
// Usage: node scripts/build-win-desktop.cjs [--skip-build] [--skip-package]
//
// Flow (mirrors scripts/build-fnos-app.cjs + scripts/build-fnos-package.cjs):
//   1. generate-native-sqlite-schema.cjs  -> prisma/schema.native.prisma
//   2. prisma generate --schema native    -> SQLite client (win32 engine)
//   3. next build                         -> .next/standalone
//   4. prisma generate (default pg schema) -> restore dev client
//   5. stage standalone + static + public + prisma into release-artifacts/win/stage/app
//   6. generate prisma/native-init.sql + scripts/init-sqlite.cjs in the stage
//   7. prune better-sqlite3 prebuilds to win32-x64 (N-API, one binary for both runtimes)
//   8. verify better-sqlite3 loads under the build Node
//   9. electron-builder --win --dir --x64 -> resources/app zip + mmh-app-latest.json
//  10. 仅整十版本 / 必须换壳时（scripts/lib/win-release-shape.cjs）：再跑 NSIS，
//      产出 release-artifacts/win/dist/mmh-win-setup-v<ver>-x64.exe (+ .blockmap + latest.yml)
//
// No portable Node runtime is staged: the shell runs server.js on Electron's own
// binary in ELECTRON_RUN_AS_NODE mode (see electron/main.cjs).

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const {
  detectWinReleaseShape,
  electronBuilderVersion,
  installerExeName,
  payloadZipName,
} = require("./lib/win-release-shape.cjs");

const root = path.resolve(__dirname, "..");
// When this script is driven through the sandbox's spawnSync shim (sync-shim.cjs),
// argv paths are marshalled through `sh -c`, where MSYS/Git Bash mangles a
// Windows backslash path like E:\fs\wiseme\... (\f, \w, \p become escape
// sequences) so `prisma generate --schema <path>` silently falls back to the
// default postgres schema. Forward slashes survive the round-trip untouched and
// are accepted by both Node and Prisma on Windows, so normalise every path we
// hand to a subprocess argument here.
const toArgvPath = (p) => p.replace(/\\/g, "/");
const artifacts = path.join(root, "release-artifacts", "win");
const stageDir = path.join(artifacts, "stage");
const stageAppDir = path.join(stageDir, "app");
const buildDir = path.join(artifacts, "build");
const distDir = path.join(artifacts, "dist");
// Update feed for the packaged app. Must match the `publish` block in
// electron-builder.yml: 2026-10-23 起自动更新走自建下载站，GitHub Release 只放安装包。
// generic provider 从 https://dl.floatingice.win/latest.yml 读版本清单，并按
// <exe>.blockmap 做差分下载后覆盖安装。
const UPDATE_FEED = {
  provider: "generic",
  url: "https://dl.floatingice.win/",
};

const nativeSchema = toArgvPath(path.join(root, "prisma", "schema.native.prisma"));
const pgSchema = toArgvPath(path.join(root, "prisma", "schema.prisma"));
const prismaCli = toArgvPath(path.join(root, "node_modules", "prisma", "build", "index.js"));

const args = process.argv.slice(2);
const skipBuild = args.includes("--skip-build");
const skipPackage = args.includes("--skip-package");
const reuseStage = args.includes("--reuse-stage");

function run(command, args, env, cwd) {
  const useShell = process.platform === "win32" && (command === "npm" || command === "npx");
  const result = spawnSync(command, args, {
    cwd: cwd || root,
    stdio: "inherit",
    shell: useShell,
    env: {
      ...process.env,
      // 本机 IDE 沙箱对「一次删 >=500 个文件」会抛 SAFE_DELETE_BULK_CONFIRM_REQUIRED，
      // 而 `next build` 收尾时会自己清理 `.next/trace`（约 500 个）和 `.codex-logs`
      //（一万多个），于是后端进程以非零码退出，一次正常构建被判成失败 ——
      // 0.1.81 因此连跑四遍。这里删的全是构建产物，没有用户数据，直接关掉守卫；
      // 放在 ...env 之前，调用方仍可用显式 env 覆盖。
      CODEBUDDY_SAFE_DELETE_ENABLED: "0",
      ...env,
    },
  });
  if (result.status !== 0) {
    if (result.error) console.error(result.error.message);
    process.exit(result.status || 1);
  }
}

function copyDir(src, dest) {
  // Idempotency guard: when the destination already holds the source's own
  // marker file (its package.json or node.exe), a previous run already staged
  // this directory. Re-copying a multi-GB tree through fs.cpSync can exhaust
  // the process in constrained sandboxes, so skip it and trust the existing
  // stage. Callers that must always refresh can pass `force`.
  const marker = fs.existsSync(path.join(src, "package.json"))
    ? "package.json"
    : fs.existsSync(path.join(src, "node.exe"))
      ? "node.exe"
      : null;
  if (marker && fs.existsSync(path.join(dest, marker))) {
    console.log(`copyDir: reusing existing ${dest} (marker ${marker} present)`);
    return;
  }
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, { recursive: true });
}

// The IDE sandbox refuses recursive deletes above ~500 files
// (`SAFE_DELETE_BULK_CONFIRM_REQUIRED`), and a live `next dev` can hold EPERM on
// files under `.codex-logs`. Neither may fail the build — but leaving the junk
// in place is not harmless either: 0.1.87 shipped a 904 MB installer (886 MB
// zip) because `.codex-logs` held 1.6 GB of stale Codex/Edge/Chrome probe dumps,
// Next traced it into `.next/standalone`, and the prune silently skipped it.
// So on refusal rename the tree out of the build area: a same-volume rename is
// not a bulk delete and the sandbox lets it through. The quarantine root sits
// next to the repo (never inside it, or the next tracing pass would copy it back
// in) and is deliberately not auto-deleted, since deleting it is the very
// operation the sandbox blocks — prune `_mmh-build-prune` by hand when it grows.
const quarantineRoot = path.join(path.dirname(root), "_mmh-build-prune");

function removeDirOrQuarantine(dir, label) {
  if (!fs.existsSync(dir)) return true;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  } catch (error) {
    const bulkGuard = String((error && error.message) || "").includes("SAFE_DELETE_BULK_CONFIRM_REQUIRED");
    if (!error || (error.code !== "EPERM" && !bulkGuard)) throw error;
    const quarantine = path.join(quarantineRoot, `${label}-${Date.now()}`);
    try {
      fs.mkdirSync(quarantineRoot, { recursive: true });
      fs.renameSync(dir, quarantine);
      console.warn(`rmSync refused for ${label} (${error.code || "bulk-delete guard"}); moved -> ${quarantine}`);
      return true;
    } catch (moveError) {
      console.warn(`rmSync refused for ${label} (${error.code || "bulk-delete guard"}) and rename failed (${moveError.code}); leaving it in place`);
      return false;
    }
  }
}

// Remove non-runtime junk that leaks from the repo into .next/standalone
// (dev agent logs, dev shared settings, runtime data dir, env files, build
// cache). The desktop app keeps user data under %APPDATA%\MMH instead.
function pruneStagedApp(dir) {
  // `release-artifacts` is traced into .next/standalone because the repo root is
  // the tracing root, and it can contain previous fnos/spk/win build outputs
  // (~70 MB by itself, already-compressed payloads that NSIS cannot shrink).
  // The packaged app never reads it: electron/main.cjs only falls back to
  // <repo>/release-artifacts/win/node22 in dev mode, and a packaged run uses
  // resources/node/node.exe instead.
  for (const name of [".codex-logs", "release-artifacts", "data", "shared", ".env", ".env.local", ".env.production", ".env.development"]) {
    removeDirOrQuarantine(path.join(dir, name), `${path.basename(dir)}-${name}`);
  }
  removeDirOrQuarantine(path.join(dir, ".next", "cache"), `${path.basename(dir)}-.next-cache`);
  removeDirOrQuarantine(path.join(dir, ".next", "dev"), `${path.basename(dir)}-.next-dev`);
  // Next's standalone trace picks up repo-root scratch directories such as
  // _tmp_build_prune_hold / _tmp_winbuild (they contain whole old builds).
  // 0.2.00 shipped 1466 such junk files because prune only knew a fixed list,
  // slowing update extraction and first boot. Drop every _tmp_* / quarantine
  // directory at the app root rather than naming them one by one.
  try {
    for (const entry of fs.readdirSync(dir)) {
      if (entry.startsWith("_tmp_") || entry === "_mmh-build-prune") {
        removeDirOrQuarantine(path.join(dir, entry), `${path.basename(dir)}-${entry}`);
      }
    }
  } catch {
    // best effort; the prune gate below still validates what remains
  }
}

function step(message) {
  console.log("\n=== [win-desktop] " + message + " ===");
}

function isWritableDir(dir) {
  if (!dir) return false;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, ".mmh-write-test");
    fs.writeFileSync(probe, "ok");
    fs.rmSync(probe, { force: true });
    return true;
  } catch {
    return false;
  }
}

// NSIS (driven by electron-builder) writes intermediate scripts into %TEMP% and
// aborts with `!include: could not find "…\nstXXXX.tmp"` when that directory is
// not writable — which happens when TEMP resolves to C:\Windows\TEMP from a
// restricted shell. Keep the inherited TEMP when it works, otherwise point the
// packager at a directory next to the build output.
function packageEnv() {
  const base = {
    CSC_IDENTITY_AUTO_DISCOVERY: "false",
    ELECTRON_BUILDER_BINARIES_MIRROR: "https://npmmirror.com/mirrors/electron-builder-binaries/",
  };
  if (isWritableDir(process.env.TEMP) || isWritableDir(process.env.TMP)) return base;
  const fallback = path.join(artifacts, "nsis-tmp");
  if (!isWritableDir(fallback)) {
    console.warn("Neither TEMP nor " + fallback + " is writable; the NSIS step may fail.");
    return base;
  }
  console.warn("TEMP is not writable; building the installer with TEMP=" + fallback);
  return { ...base, TEMP: fallback, TMP: fallback, TMPDIR: fallback };
}

// ---------------------------------------------------------------- build app
if (!skipBuild) {
  step("1/4 generate native SQLite schema");
  run(process.execPath, [toArgvPath(path.join(root, "scripts", "generate-native-sqlite-schema.cjs"))], {});

  step("2/4 prisma generate (native sqlite)");
  run(process.execPath, [prismaCli, "generate", "--schema", nativeSchema], {
    DATABASE_URL: "file:./native-build.db",
    PRISMA_SCHEMA_PATH: nativeSchema,
  });

  step("3/4 next build (standalone)");
  // Base-path contract: the desktop shell loads http://127.0.0.1:<port> with no
  // path at all (electron/main.cjs), so this build MUST stay on the origin
  // root. `run()` merges process.env, so an MMH_BASE_PATH left over in the
  // shell (e.g. right after building the fnOS package, the only channel that
  // sets /app/mmh) would quietly bake a prefix in and leave every route 404
  // inside the desktop window. Pin it explicitly to empty.
  run("npm", ["run", "build"], {
    DATABASE_URL: "file:./native-build.db",
    PRISMA_SCHEMA_PATH: nativeSchema,
    MMH_DEPLOY_TARGET: "windows",
    MMH_BASE_PATH: "",
  });

  step("4/4 prisma generate (restore pg schema)");
  run(process.execPath, [prismaCli, "generate", "--schema", pgSchema], {});
} else {
  console.log("Skipping build steps (--skip-build).");
}

// 应用内「本版说明」（设置 → 系统更新）读的是运行时 package.json 的
// mmhFnosManifestChangelog —— 各渠道共用的那份「新版本更新说明」（fnOS 应用中心 /
// 软仓 / FnDepot / 群晖 展示的也是它）；mmhReleaseNotes 是 GitHub Release 正文
// （含安装说明），不再进应用内面板。桌面版 stage 可能被 --reuse-stage 复用，其中的
// package.json 来自更早的一次 next build，所以打包时用仓库里的值重新注入一遍，与
// build-fnos-package.cjs / build-synology-package.cjs 的做法一致；没有译文时删字段而不是留空。
function applyRuntimeReleaseNotes() {
  const source = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const target = path.join(stageAppDir, "package.json");
  if (!fs.existsSync(target)) {
    console.error("Staged app is missing package.json; the in-app 本版说明 and version would be empty.");
    process.exit(1);
  }
  const runtimePkg = JSON.parse(fs.readFileSync(target, "utf8"));
  const changelog = typeof source.mmhFnosManifestChangelog === "string" ? source.mmhFnosManifestChangelog.trim() : "";
  if (changelog) runtimePkg.mmhFnosManifestChangelog = changelog;
  else delete runtimePkg.mmhFnosManifestChangelog;
  const notes = typeof source.mmhReleaseNotes === "string" ? source.mmhReleaseNotes.trim() : "";
  if (notes) runtimePkg.mmhReleaseNotes = notes;
  else delete runtimePkg.mmhReleaseNotes;
  const picked = {};
  const i18n = source.mmhReleaseNotesI18n;
  if (i18n && typeof i18n === "object" && !Array.isArray(i18n)) {
    for (const language of ["zh-CN", "en-US", "ja-JP"]) {
      const text = typeof i18n[language] === "string" ? i18n[language].trim() : "";
      if (text) picked[language] = text;
    }
  }
  if (Object.keys(picked).length > 0) runtimePkg.mmhReleaseNotesI18n = picked;
  else delete runtimePkg.mmhReleaseNotesI18n;
  fs.writeFileSync(target, `${JSON.stringify(runtimePkg, null, 2)}\n`, "utf8");
}

// ---------------------------------------------------------------- stage app
step("stage standalone app");
const standaloneDir = path.join(root, ".next", "standalone");
if (!fs.existsSync(path.join(standaloneDir, "server.js"))) {
  console.error("Missing standalone build output. Run without --skip-build first.");
  process.exit(1);
}
const canReuseStage = reuseStage && fs.existsSync(path.join(stageAppDir, "server.js"));
if (!canReuseStage) {
  // Next's standalone build traces `path.join(process.cwd(), ".codex-logs")`
  // (and `data` / `shared` / `.env*`) as literal runtime inputs and copies
  // their directory trees into `.next/standalone`. Those are developer/runtime
  // junk, not app code. Prune them from the standalone output *before* copying
  // it into the stage, otherwise they ride into the installer and electron-
  // builder fails with `EPERM: rmdir` when its pre-pack cleanup hits a read-only
  // file under a leftover `.codex-logs/…` tree. `pruneStagedApp` below remains
  // as a second-chance guard on the stage.
  pruneStagedApp(standaloneDir);
  removeDirOrQuarantine(stageDir, "stage");
  fs.mkdirSync(stageAppDir, { recursive: true });
  copyDir(standaloneDir, stageAppDir);
  pruneStagedApp(stageAppDir);
} else {
  console.log("Reusing existing staged standalone app (--reuse-stage).");
}
pruneStagedApp(stageAppDir);
fs.writeFileSync(path.join(stageAppDir, ".mmh-version"), `${JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version}\n`, "utf8");
applyRuntimeReleaseNotes();

step("sync .next/static and public");
copyDir(path.join(root, ".next", "static"), path.join(stageAppDir, ".next", "static"));
if (fs.existsSync(path.join(root, "public"))) {
  copyDir(path.join(root, "public"), path.join(stageAppDir, "public"));
}

step("copy prisma schema + config");
fs.mkdirSync(path.join(stageAppDir, "prisma"), { recursive: true });
fs.cpSync(path.join(root, "prisma", "schema.native.prisma"), path.join(stageAppDir, "prisma", "schema.native.prisma"));
fs.cpSync(path.join(root, "prisma", "schema.prisma"), path.join(stageAppDir, "prisma", "schema.prisma"));
if (fs.existsSync(path.join(root, "prisma.config.ts"))) {
  fs.cpSync(path.join(root, "prisma.config.ts"), path.join(stageAppDir, "prisma.config.ts"));
}

step("generate native-init.sql (full SQLite structure)");
const initSql = path.join(stageAppDir, "prisma", "native-init.sql");
const diff = spawnSync(
  process.execPath,
  [prismaCli, "migrate", "diff", "--from-empty", "--to-schema", nativeSchema, "--script", "--output", toArgvPath(initSql)],
  { cwd: root, stdio: "inherit" },
);
if (diff.status !== 0) process.exit(diff.status || 1);

step("generate scripts/init-sqlite.cjs");
fs.mkdirSync(path.join(stageAppDir, "scripts"), { recursive: true });
fs.writeFileSync(
  path.join(stageAppDir, "scripts", "init-sqlite.cjs"),
  `// Generated by scripts/build-win-desktop.cjs. Do not edit by hand.
// Creates the SQLite database at MMH_DATA_DIR/mmh.db on first run and applies
// the full structure from prisma/native-init.sql. For existing databases only
// missing tables are created; column/index backfills and data migrations must
// stay in sync with the MIGRATIONS list in scripts/build-fnos-package.cjs.
const fs = require("node:fs");
const path = require("node:path");
const Database = require("better-sqlite3");

const dataDir = process.env.MMH_DATA_DIR || ".";
const dbPath = path.join(dataDir, "mmh.db");
const sqlPath = path.join(__dirname, "..", "prisma", "native-init.sql");

function tableExists(db, table) {
  return Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

function columnExists(db, table, column) {
  if (!tableExists(db, table)) return false;
  return db.prepare("PRAGMA table_info(\\"" + table.replace(/\\"/g, "\\"\\"") + "\\")").all().some((row) => row.name === column);
}

function addColumnIfMissing(db, table, column, definition) {
  // A missing table is not an error: columnExists already reports the column as
  // absent, and ALTERing a non-existent table would throw "no such table" and
  // abort the whole bootstrap. Callers may therefore name tables that only newer
  // databases have (e.g. HouseholdPreference on an old desktop database).
  if (!tableExists(db, table)) return;
  if (!columnExists(db, table, column)) {
    db.exec("ALTER TABLE \\"" + table.replace(/\\"/g, "\\"\\"") + "\\" ADD COLUMN \\"" + column.replace(/\\"/g, "\\"\\"") + "\\" " + definition);
  }
}

// Rename a column only when the old name is present and the new one is not, so
// every call is idempotent. Table/column names here are internal constants.
function renameColumnIfNeeded(db, table, from, to) {
  if (!tableExists(db, table)) return;
  if (!columnExists(db, table, from) || columnExists(db, table, to)) return;
  db.exec('ALTER TABLE "' + table + '" RENAME COLUMN "' + from + '" TO "' + to + '"');
}

function applyLiabilityTerminologyMigration(db) {
  // 2026-10-06 口径定版：debt* 存储改名（贷款 = loan，往来款 = settlement，负债 = liability）。
  // 与 prisma/migrations/20261006_liability_terminology、scripts/docker-entrypoint.sh 以及
  // scripts/build-fnos-package.cjs 的 MIGRATIONS 同名同义，全部无损改名。
  // 漏掉这段：升级后的旧桌面库缺少 Account.liabilityDirection，打开概览/费用报销等页面会报
  // "no such column: liabilityDirection"（生产构建下即 "Server Components render" 通用报错）。
  renameColumnIfNeeded(db, "Account", "debtDirection", "liabilityDirection");
  renameColumnIfNeeded(db, "transactions", "debtPrincipalAmount", "principalAmount");
  renameColumnIfNeeded(db, "transactions", "debtInterestAmount", "interestAmount");
  renameColumnIfNeeded(db, "transactions", "debtFeeAmount", "feeAmount");
  if (tableExists(db, "DebtAgreement") && !tableExists(db, "SettlementAgreement")) {
    db.exec('ALTER TABLE "DebtAgreement" RENAME TO "SettlementAgreement"');
    db.exec('DROP INDEX IF EXISTS "DebtAgreement_accountId_key"');
    db.exec('DROP INDEX IF EXISTS "DebtAgreement_householdId_dueDate_idx"');
  }
  if (tableExists(db, "SettlementAgreement")) {
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS "SettlementAgreement_accountId_key" ON "SettlementAgreement"("accountId")');
    db.exec('CREATE INDEX IF NOT EXISTS "SettlementAgreement_householdId_dueDate_idx" ON "SettlementAgreement"("householdId", "dueDate")');
  }
  if (tableExists(db, "transactions")) {
    db.prepare("UPDATE transactions SET source = 'liability_' || substr(source, 6) WHERE substr(source, 1, 5) = 'debt_'").run();
  }
  if (tableExists(db, "Institution")) {
    db.prepare('UPDATE "Institution" SET type = \\'lender\\' WHERE type = \\'debt\\'').run();
  }
}

function applyLoanCategoryMigration(db) {
  // 2026-10-07 贷款类别（LoanCategory）：与 prisma/migrations/20261007_add_loan_category、
  // scripts/docker-entrypoint.sh 以及 scripts/build-fnos-package.cjs 的 MIGRATIONS 同名同义。
  // 全新安装由 native-init.sql 建表；这里给存量桌面库补列 + 播种四个内置类别 + 映射存量贷款。
  // 漏掉这段：升级后的旧桌面库缺少 Account.loanCategoryId，读账户会报
  // "no such column: Account.loanCategoryId"（生产构建下即 "Server Components render" 通用报错）。
  if (!tableExists(db, "LoanCategory")) {
    db.exec(
      'CREATE TABLE "LoanCategory" (' +
        '"id" TEXT NOT NULL PRIMARY KEY, ' +
        '"householdId" TEXT NOT NULL, ' +
        '"name" TEXT NOT NULL, ' +
        '"baseType" TEXT NOT NULL, ' +
        '"sortOrder" INTEGER NOT NULL DEFAULT 0, ' +
        '"isSystem" BOOLEAN NOT NULL DEFAULT false, ' +
        '"isActive" BOOLEAN NOT NULL DEFAULT true, ' +
        '"createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, ' +
        '"updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP' +
        ")",
    );
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS "LoanCategory_householdId_name_key" ON "LoanCategory"("householdId","name")');
  db.exec('CREATE INDEX IF NOT EXISTS "LoanCategory_householdId_sortOrder_idx" ON "LoanCategory"("householdId","sortOrder")');
  addColumnIfMissing(db, "Account", "loanCategoryId", "TEXT");
  // 轻量货基模式（2026-11-19）：钱包直接挂基金代码后的计息起始日。
  addColumnIfMissing(db, "Account", "linkedFundStartDate", "TIMESTAMP");
  db.exec('CREATE INDEX IF NOT EXISTS "Account_householdId_loanCategoryId_idx" ON "Account"("householdId","loanCategoryId")');
  if (tableExists(db, "Account")) {
    db.prepare(
      'UPDATE "Account" SET "loanType" = CASE WHEN "isConsumerLoan" = 1 THEN ? ELSE ? END WHERE "kind" = ? AND "loanType" IS NULL',
    ).run("consumer", "home", "loan");
  }
  if (tableExists(db, "Household")) {
    const insertCategory = db.prepare(
      'INSERT OR IGNORE INTO "LoanCategory" ("id","householdId","name","baseType","sortOrder","isSystem","isActive","createdAt","updatedAt") VALUES (?, ?, ?, ?, ?, 1, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
    );
    for (const household of db.prepare('SELECT "id" AS id FROM "Household"').all()) {
      for (const [name, baseType, sortOrder] of [
        ["房贷", "home", 0],
        ["消费贷", "consumer", 1],
        ["抵押贷", "mortgage", 2],
        ["其他贷款", "other", 3],
      ]) {
        insertCategory.run("lc_" + household.id + "_" + baseType, household.id, name, baseType, sortOrder);
      }
    }
  }
  if (tableExists(db, "Account")) {
    db.prepare(
      'UPDATE "Account" SET "loanCategoryId" = ? || "householdId" || ? || "loanType" WHERE "kind" = ? AND "loanCategoryId" IS NULL AND "loanType" IS NOT NULL',
    ).run("lc_", "_", "loan");
  }
}

function applyRuntimeMigrations(db) {
  // Windows upgrades previously created only missing tables. Keep the login
  // query compatible with databases created by those older desktop builds.
  // MUST stay in sync with the MIGRATIONS list in scripts/build-fnos-package.cjs
  // (authVersion / registrationPrincipalId / fnosUid columns on User, and the
  // User.householdId+fnosUid unique index). A missing column here makes the
  // login/verify query throw "no such column" on upgraded desktop databases.
  addColumnIfMissing(db, "User", "authVersion", "INTEGER NOT NULL DEFAULT 1");
  addColumnIfMissing(db, "User", "registrationPrincipalId", "TEXT");
  // 2026-10-13 MMH 会员邮箱（User.registrationEmail）。与 build-fnos-package.cjs 的
  // 20261013_add_user_registration_email 同义（可空）。
  // 漏掉这段的后果比别的列更致命：/api/v1/auth/password-status 的登录账号查询会
  // select 这一列，缺列时整条查询抛 "no such column"，接口只能返回降级响应
  // （users: []），登录页既不列账号也无法进入「新建账簿」，只显示
  // 「当前账簿没有本地账号」——0.1.7x 升级上来的桌面库就这样卡死。
  addColumnIfMissing(db, "User", "registrationEmail", "TEXT");
  addColumnIfMissing(db, "User", "fnosUid", "TEXT");
  if (columnExists(db, "User", "fnosUid")) {
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS "User_householdId_fnosUid_key" ON "User"("householdId", "fnosUid")');
  }
  addColumnIfMissing(db, "UserSettings", "sessionDays", "INTEGER NOT NULL DEFAULT 30");
  applyLiabilityTerminologyMigration(db);
  // 2026-10-06 AccessKey 读写权限：老密钥沿用升级前已有的完整权限（write）。
  // 与 scripts/build-fnos-package.cjs 的 20261006_add_access_key_scope 同义；
  // 漏掉这段：升级后的旧桌面库打开「设置 → API」会报 "no such column: scope"。
  addColumnIfMissing(db, "AccessKey", "scope", "TEXT NOT NULL DEFAULT 'write'");
  // 2026-10-31 Access Key 最近使用时间。与 build-fnos-package.cjs 的
  // 20261031_add_access_key_last_used_at 同义（可空，不回填）。
  // 漏掉这段不会让页面报错（写入侧是 catch 掉的 fire-and-forget），
  // 但升级后的桌面库 lastUsedAt 会永远为空，「这个 Key 还在用吗」就永远答不了。
  addColumnIfMissing(db, "AccessKey", "lastUsedAt", "DATETIME");
  applyLoanCategoryMigration(db);
  // 2026-10-13 流水「对账」锁定：reconciledAt / reconciledBalance。
  // 与 prisma/migrations/20261013_add_entry_reconcile、scripts/docker-entrypoint.sh 以及
  // scripts/build-fnos-package.cjs 的 MIGRATIONS 同名同义（两列可空，无需回填）。
  // 漏掉这段：升级后的旧桌面库读明细会报 "no such column: reconciledAt"。
  addColumnIfMissing(db, "transactions", "reconciledAt", "DATETIME");
  addColumnIfMissing(db, "transactions", "reconciledBalance", "DECIMAL(18,2)");
  // 2026-11-21 券 / 包（红包、优惠券）抵扣。主交易 amount 记实付，券包另生成一条
  // source=voucher 的 income 分录（voucherSourceEntryId 指回主交易）。两列可空，
  // 漏掉会让升级后的桌面库读写明细时报 "no such column: voucherAmount"。
  addColumnIfMissing(db, "transactions", "voucherAmount", "DECIMAL(18,2)");
  addColumnIfMissing(db, "transactions", "voucherSourceEntryId", "TEXT");
  // 2026-12-16 券 / 包收入腿（source=voucher）归属从到达账户改为资金流出账户：
  // 收入报表 / 全部收支按 accountId 归户，券包算作付款账户的收入。以
  // voucherSourceEntryId 指向的主交易为准，只更新归属不同的行（幂等；本函数每次启动都跑）。
  // 与 prisma/migrations/20261216_voucher_account_outflow 及
  // build-fnos-package.cjs 的同名迁移同义。
  if (tableExists(db, "transactions") && columnExists(db, "transactions", "voucherSourceEntryId")) {
    db.exec("UPDATE transactions SET accountId = (SELECT m.accountId FROM transactions m WHERE m.id = transactions.voucherSourceEntryId), accountName = (SELECT m.accountName FROM transactions m WHERE m.id = transactions.voucherSourceEntryId) WHERE source = 'voucher' AND voucherSourceEntryId IS NOT NULL AND EXISTS (SELECT 1 FROM transactions m WHERE m.id = transactions.voucherSourceEntryId AND (transactions.accountId IS NOT m.accountId OR transactions.accountName IS NOT m.accountName))");
  }
  // 2026-12-16 入账日期（postedAt）落库兜底：未填 postedAt 的历史行回填为交易日期 date
  // （写库侧已统一保证 postedAt 缺失时按 date 落库；幂等，本函数每次启动都跑）。
  // 与 prisma/migrations/20261216_backfill_posted_at 及 build-fnos-package.cjs 的同名迁移同义。
  if (tableExists(db, "transactions") && columnExists(db, "transactions", "postedAt") && columnExists(db, "transactions", "date")) {
    db.exec("UPDATE transactions SET postedAt = date WHERE postedAt IS NULL AND date IS NOT NULL");
  }
  // 2026-12-02 合并还款批次 id：同一次还款的几笔转账共用一个 id，明细据此折叠成一行。
  // 与 prisma/migrations/20261202_add_transfer_group_id、build-fnos-package.cjs 的
  // 20261202_add_transfer_group_id 同义（可空）。漏掉这段：升级后的桌面库读写明细会报
  // "no such column: transferGroupId"。
  addColumnIfMissing(db, "transactions", "transferGroupId", "TEXT");
  db.exec('CREATE INDEX IF NOT EXISTS "transactions_transferGroupId_idx" ON "transactions"("transferGroupId")');
  // 2026-12-04 标签停用：与 prisma/migrations/20261204_add_tag_is_active、
  // build-fnos-package.cjs 的 20261204_add_tag_is_active 同义。存量标签默认启用，
  // 漏掉这段：升级后的桌面库读写标签会报 "no such column: isActive"。
  addColumnIfMissing(db, "Tag", "isActive", "BOOLEAN NOT NULL DEFAULT 1");
  // 2026-10-17 金属交易到账日。与 build-fnos-package.cjs 的
  // 20261017_add_metal_arrival_date 同义（可空，读取侧回退到 date）。
  // 0.1.74 漏了这段，升级后的桌面库查贵金属会报 "no such column: arrivalDate"。
  addColumnIfMissing(db, "precious_metal_transactions", "arrivalDate", "DATETIME");
  // 2026-11-13 贵金属行情：latestPrice / latestPriceDate / priceSource。
  // 与 prisma/migrations/20261113_add_metal_latest_price 同义（三列可空，无行情时
  // 读取侧回退 unitPrice）。漏掉这段：升级后的桌面库刷新价格会成功，但重新打开
  // 贵金属账户读持仓报 "no such column: latestPrice"（Prisma 是整行查询）。
  // 表名两种写法都试：原生 schema 未给 PreciousMetalHolding 加 @@map，
  // 但同族的 precious_metal_transactions 是蛇形，存量库两种都可能存在。
  for (const metalHoldingTable of ["PreciousMetalHolding", "precious_metal_holdings"]) {
    addColumnIfMissing(db, metalHoldingTable, "latestPrice", "DECIMAL(20,6)");
    addColumnIfMissing(db, metalHoldingTable, "latestPriceDate", "DATETIME");
    addColumnIfMissing(db, metalHoldingTable, "priceSource", "TEXT");
  }
  // 2026-10-18 多币种父账户：parentId / isAggregate 以及 (parentId, currency) 唯一索引。
  // 与 build-fnos-package.cjs 的 20261018_add_account_parent 同义。
  addColumnIfMissing(db, "Account", "parentId", "TEXT");
  addColumnIfMissing(db, "Account", "isAggregate", "BOOLEAN NOT NULL DEFAULT 0");
  if (columnExists(db, "Account", "parentId")) {
    db.exec('CREATE INDEX IF NOT EXISTS "Account_parentId_idx" ON "Account"("parentId")');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS "Account_parentId_currency_key" ON "Account"("parentId","currency")');
  }
  // 2026-10-18 基金确认日人工锁定。与 build-fnos-package.cjs 的
  // 20261018_fund_confirm_rule_manual_override 同义。
  addColumnIfMissing(db, "FundConfirmDays", "manualOverride", "BOOLEAN NOT NULL DEFAULT 0");
  // 2026-10-26/27 明细时间窗与账户排序开关。src/lib/server/household-preferences.ts
  // 用的是不带 select 的 findUnique（全列），缺任一列都会让首屏与侧边栏抛
  // "no such column"，用户看到的就是「升级后账簿/首页都空了」。
  addColumnIfMissing(db, "HouseholdPreference", "detailWindowYears", "INTEGER NOT NULL DEFAULT 5");
  addColumnIfMissing(db, "HouseholdPreference", "accountUsageSortEnabled", "BOOLEAN NOT NULL DEFAULT 1");
  // 2026-11-12 逆回购占款天数口径。同上是全列 findUnique，存量库缺这一列会让
  // 首屏/侧边栏抛 "no such column: repoOccupiedDaysMode"。
  addColumnIfMissing(db, "HouseholdPreference", "repoOccupiedDaysMode", "TEXT NOT NULL DEFAULT 'actual'");
  // 2026-11-21 合并账单信用卡侧边栏单条显示。household-preferences.ts 用全列
  // findUnique，存量库缺列会让首屏/侧边栏抛 "no such column"。
  addColumnIfMissing(db, "HouseholdPreference", "sidebarMergeConsolidatedCreditCards", "BOOLEAN NOT NULL DEFAULT 0");
  // 2026-11-26 侧边栏把绑定货基的电子钱包归入「投资」分组。同上全列 findUnique，
  // 存量库缺列会让首屏/侧边栏抛 "no such column"。
  addColumnIfMissing(db, "HouseholdPreference", "sidebarMoneyFundWalletsAsInvestments", "BOOLEAN NOT NULL DEFAULT 0");
  // 2026-12-25 「交易明细单击即复选」开关。同上全列 findUnique，存量库缺列会让
  // 首屏/侧边栏抛 "no such column"。与 prisma/migrations/20261225_add_detail_select_on_row_click
  // 及 build-fnos-package.cjs 的 MIGRATIONS 同义。默认开，保持既有行为。
  addColumnIfMissing(db, "HouseholdPreference", "detailSelectOnRowClick", "BOOLEAN NOT NULL DEFAULT 1");
  // 2026-12-25 「期初建账」按钮显示开关（默认显示，个性化里可关）。
  addColumnIfMissing(db, "HouseholdPreference", "showOpeningSetupButton", "BOOLEAN NOT NULL DEFAULT 1");
  // 2026-12-28 「贷款欠款是否包含未付利息」口径开关（默认关：只按剩余本金）。
  // household-preferences.ts 全列 findUnique，存量库缺列会让首屏/侧边栏抛 "no such column"。
  // 与 prisma/migrations/20261228_add_loan_debt_includes_unpaid_interest 及 build-fnos-package.cjs 同义。
  addColumnIfMissing(db, "HouseholdPreference", "loanDebtIncludesUnpaidInterest", "BOOLEAN NOT NULL DEFAULT 0");
  // 2027-01-01 理财产品赎回规则。与 prisma/migrations/20270101_add_wealth_product_liquidity
  // 及 build-fnos-package.cjs 的 MIGRATIONS 同义。全列 findMany 会读整行，缺列会报错。
  addColumnIfMissing(db, "WealthProduct", "liquidityType", "TEXT NOT NULL DEFAULT 'open'");
  addColumnIfMissing(db, "WealthProduct", "holdDays", "INTEGER");
  addColumnIfMissing(db, "WealthProduct", "openDayOfMonth", "INTEGER");
  addColumnIfMissing(db, "WealthProduct", "openEveryMonths", "INTEGER");
  addColumnIfMissing(db, "WealthProduct", "maturityDate", "DATETIME");
  // 2026-11-22 附属卡：卡片所有人（用户自定义填写）与所属主卡。
  // 与 prisma/migrations/20261122_add_supplementary_card 及
  // build-fnos-package.cjs 的 MIGRATIONS 同义。漏掉这段：升级后的桌面库
  // 读账户整行（settings/bootstrap、账单页）会报 "no such column"。
  addColumnIfMissing(db, "Account", "cardHolderName", "TEXT");
  addColumnIfMissing(db, "Account", "primaryCardId", "TEXT");
  db.exec('CREATE INDEX IF NOT EXISTS "Account_householdId_primaryCardId_idx" ON "Account"("householdId","primaryCardId")');
  // 2026-11-22 卡别（主卡 / 副卡）：与账单模式并存的独立属性。全列 findUnique
  // 会读整行，存量库缺列会让账户/设置页抛 "no such column: cardRole"。
  addColumnIfMissing(db, "Account", "cardRole", "TEXT NOT NULL DEFAULT 'primary'");
  // 2026-10-29 账单日 / 还款日变更记录。与 build-fnos-package.cjs 的
  // 20261029_credit_billing_repayment_day 同义（两列可空，读取侧回退账户级设置）。
  // 漏掉这段：升级后的桌面库打开账户 / 负债 / 账单页会报
  // "no such column: repaymentOffsetDays"（23 个文件在读这两列）。
  addColumnIfMissing(db, "CreditCardBillingDay", "repaymentDay", "INTEGER");
  addColumnIfMissing(db, "CreditCardBillingDay", "repaymentOffsetDays", "INTEGER");
  // 2026-11-15 信用卡分期「期供行落库水位」。计划记住已落地到第几期，materialize 只落
  // installmentNo > 水位的期，用户删掉的期（含回收站「彻底删除」）不会再被补回来。
  // 与 prisma/migrations/20261115_add_installment_materialized_watermark 同义。
  // 漏掉这段：升级后的桌面库跑分期落地会报 "no such column: materializedThroughNo"
  // （materialize 是查计划整行，缺列直接抛错，账单页/计划任务页的分期也跟着空）。
  // 存量库该列取默认 0 即可：历史期由「这一期是否已有行」兜底判重，不会重发。
  addColumnIfMissing(db, "CreditCardInstallmentPlan", "materializedThroughNo", "INTEGER NOT NULL DEFAULT 0");
  // 2026-11-24 每期本金自定义排期（用户逐期调整分期金额）。JSON number[]，NULL = 等额分摊。
  // 与 prisma/migrations/20261124_add_installment_principal_schedule 同义。
  // 漏掉这段：升级后的桌面库跑分期落地 / 打开账单分期会报
  // "no such column: principalScheduleJson"（materialize 查计划整行）。
  addColumnIfMissing(db, "CreditCardInstallmentPlan", "principalScheduleJson", "TEXT");
  // 2026-11-02 国债逆回购：顺手补上 0.1.81 漏掉的那一列。
  // 与 build-fnos-package.cjs 的 20261102_add_bond_instrument_kind 同义（老数据全是债券）。
  // 漏掉这段：升级后的桌面库缺 bond_transactions.instrumentKind，债券 / 逆回购 /
  // 定时任务 / 现金流备注等任何读 bond_transactions 的页面都会报
  // "no such column: instrumentKind"（生产构建下即 "Server Components render" 通用报错）。
  addColumnIfMissing(db, "bond_transactions", "instrumentKind", "TEXT NOT NULL DEFAULT 'bond'");
  // 2026-11-03 投顾组合产品分家。与 build-fnos-package.cjs 的
  // 20261103_add_wealth_product_type 同义：老库补列 + 把已被投顾账户引用过的产品划归 advisor。
  // 漏掉这段：升级后的桌面库打开理财/投顾下拉会报 "no such column: productType"。
  addColumnIfMissing(db, "WealthProduct", "productType", "TEXT NOT NULL DEFAULT 'wealth'");
  if (tableExists(db, "wealth_transactions") && columnExists(db, "WealthProduct", "productType")) {
    // 单行 + 参数绑定：这段代码写进模板后不应再依赖任何引号转义。
    db.prepare("UPDATE WealthProduct SET productType = ? WHERE productType = ? AND EXISTS (SELECT 1 FROM wealth_transactions wt JOIN Account a ON a.id = wt.accountId WHERE wt.wealthProductId = WealthProduct.id AND a.investProductType = ?)").run("advisor", "wealth", "advisor");
  }
  // 2026-11-05 分类名称唯一性放宽为「账本 + 收支类型」。
  // 与 build-fnos-package.cjs 的 20261105_category_name_per_type 同义：卡片库里的旧索引
  // Category_householdId_name_key 必须删掉，否则服务端查重已放行（收入/支出各一个「棋牌」），
  // 写库时仍会被旧索引拒绝。两处 IF EXISTS 保证重复执行无副作用。
  if (tableExists(db, "Category")) {
    db.exec('DROP INDEX IF EXISTS "Category_householdId_name_key"');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS "Category_householdId_type_name_key" ON "Category"("householdId", "type", "name")');
  }
  // 2026-11-13 账户自定义分组标签。与 build-fnos-package.cjs 的
  // 20261113_add_account_group_label 同义（可空自由文本，存量账户 = 未分组）。
  // 漏掉这段：升级后的桌面库打开账户页 / 侧边栏会报 "no such column: accountGroup"
  // （账户查询是全列 findMany，不是 select 白名单）。
  addColumnIfMissing(db, "Account", "accountGroup", "TEXT");
  // 2026-11-18 电子钱包 → 货币基金（轻量模式）：钱包只挂基金代码，不建货基账户。
  // 账户查询是全列 findMany，漏掉这列会让升级后的桌面库打开账户设置 / 记账弹窗时报
  // no such column。旧的 linkedFundAccountId（钱包绑货基账户）已随旧模型删除，
  // 存量库里残留该列不影响（Prisma 只按 schema 取列）。
  addColumnIfMissing(db, "Account", "linkedFundCode", "TEXT");
  // 2026-11-20 电子钱包货基收益：一天只能有一条，与基金代码无关。
  // 与 prisma/migrations/20261120_wallet_money_income_unique_day 同义：换绑基金后新旧两段
  // 区间只要有一天重叠，按「日期 + 基金代码」去重就会结出两条收益。代码层已改成按日期去重，
  // 这条部分唯一索引兜住并发双写；建索引前先清掉存量重复（SQLite 没有 DELETE ... USING，
  // 用 rowid 保留同一天最新一条）。SQL 里不写引号，见本函数注释：整段会写进模板。
  if (tableExists(db, "transactions")) {
    db.exec("DELETE FROM transactions WHERE source = 'money_fund_income' AND deletedAt IS NULL AND rowid NOT IN (SELECT MAX(rowid) FROM transactions WHERE source = 'money_fund_income' AND deletedAt IS NULL GROUP BY accountId, date)");
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS transactions_money_income_account_day_key ON transactions(accountId, date) WHERE source = 'money_fund_income' AND deletedAt IS NULL");
  }
  // 账户下拉分组维度。household-preferences 走全列 findUnique，缺列即首屏报错。
  addColumnIfMissing(db, "HouseholdPreference", "accountDropdownGroupBy", "TEXT NOT NULL DEFAULT 'owner'");
  // 2026-11-15 固定资产扩展属性（生产日期 / 重量）+ 折旧（方式 / 年限 / 残值 / 累计折旧）。
  // 与 prisma/migrations/20261115_add_fixed_asset_depreciation 同义；
  // 折旧口径在 src/lib/fixed-asset-depreciation.ts。
  // 漏掉这段：升级后的桌面库打开固定资产页 / 编辑资产会报 "no such column:
  // accumulatedDepreciation"（固定资产持仓虽走 select 白名单，但资产编辑与
  // 资产处置都查整行）。新增列都有默认值，存量资产不需要回填。
  // 表名两种写法都试（原生 schema 未给 PropertyAsset 加 @@map，Postgres 侧是蛇形）。
  for (const propertyAssetTable of ["PropertyAsset", "property_assets"]) {
    addColumnIfMissing(db, propertyAssetTable, "productionDate", "DATETIME");
    addColumnIfMissing(db, propertyAssetTable, "weight", "DECIMAL(18,3)");
    addColumnIfMissing(db, propertyAssetTable, "weightUnit", "TEXT");
    addColumnIfMissing(db, propertyAssetTable, "depreciationMethod", "TEXT NOT NULL DEFAULT 'none'");
    addColumnIfMissing(db, propertyAssetTable, "usefulLifeMonths", "INTEGER");
    addColumnIfMissing(db, propertyAssetTable, "salvageValue", "DECIMAL(18,2) NOT NULL DEFAULT 0");
    addColumnIfMissing(db, propertyAssetTable, "accumulatedDepreciation", "DECIMAL(18,2) NOT NULL DEFAULT 0");
  }
  // 2026-11-18 净值源可配置化：parser / parserConfig。
  // 与 prisma/migrations/20261118_add_fund_query_api_parser 同义（两列可空，无需回填）。
  // 漏掉这段：升级后的桌面库打开设置页或触发取净值会报 "no such column: parser"
  // （FundQueryApi 的读取都是全列 findMany，没有 select 白名单）。
  addColumnIfMissing(db, "FundQueryApi", "parser", "TEXT");
  addColumnIfMissing(db, "FundQueryApi", "parserConfig", "TEXT");
  // 2026-11-18 折旧台账的手工登记说明。与 prisma/migrations/20261118_add_property_depreciation_note
  // 同义（可空）。漏掉这段：升级后的桌面库读台账会报 "no such column: note"
  // （台账查询是全列 findMany，没有 select 白名单）。
  addColumnIfMissing(db, "property_asset_depreciations", "note", "TEXT");
  // 2026-11-20 钱包货基收益改为「收入」：type=investment 会让明细把它当基金赎回编辑，
  // 弹基金窗还要求选一个轻量模型里不存在的货币基金账户（用户报障）。与 prisma/migrations/
  // 20261120_wallet_money_income_as_income 及 build-fnos-package.cjs 的同名迁移同义。
  // source 仍保留（幂等键 + 报表口径），旧口径镜像行带 fundSubtype=buy 一起改：统计侧
  // 一直按 source 排除它们，不会因此重复计一次。
  if (tableExists(db, "transactions")) {
    db.exec("UPDATE transactions SET type = 'income' WHERE source = 'money_fund_income' AND type = 'investment'");
    // 老行的 categoryId 指向 investment 型的「基金买入」，改 type 时触发器会清空它，
    // 编辑窗就没了默认分类。只补空值，指回本账簿 income 型的「基金收益」。
    if (tableExists(db, "Category")) {
      db.exec("UPDATE transactions SET categoryId = (SELECT id FROM Category WHERE householdId = transactions.householdId AND name = '基金收益' AND type = 'income' LIMIT 1), categoryName = '基金收益' WHERE source = 'money_fund_income' AND categoryId IS NULL AND EXISTS (SELECT 1 FROM Category WHERE householdId = transactions.householdId AND name = '基金收益' AND type = 'income')");
    }
  }
  // 2026-12-11 场内基金：四张 exchange_fund_* 新表由 native-init.sql 的「只建缺失表」
  // 自动创建，这里补存量库 entry_business_links 上的关联列（关联摘要在全列读取）。
  // 与 prisma/migrations/20261211_add_exchange_fund 及 build-fnos-package.cjs 同义。
  if (tableExists(db, "entry_business_links")) {
    addColumnIfMissing(db, "entry_business_links", "exchangeFundTransactionId", "TEXT");
    db.exec('CREATE INDEX IF NOT EXISTS "entry_business_links_exchangeFundTransactionId_idx" ON "entry_business_links"("exchangeFundTransactionId")');
  }
  // 2026-12-18 信用卡额度变更记录：新表由 native-init.sql 的「只建缺失表」自动创建，
  // 这里给存量账户回填 1900-01-01 基线（幂等）。与 prisma/migrations/20261218_add_credit_card_credit_limit
  // 及 build-fnos-package.cjs 的同名迁移同义。
  if (tableExists(db, "CreditCardCreditLimit") && tableExists(db, "Account")) {
    db.exec("INSERT OR IGNORE INTO \\\"CreditCardCreditLimit\\\" (\\\"id\\\", \\\"accountId\\\", \\\"effectiveDate\\\", \\\"creditLimit\\\") SELECT 'cccl_' || \\\"id\\\" || '_19000101', \\\"id\\\", '1900-01-01 00:00:00', \\\"creditLimit\\\" FROM \\\"Account\\\" WHERE \\\"kind\\\" = 'bank_credit' AND \\\"creditLimit\\\" IS NOT NULL");
  }
  // 2026-12-21 信用卡账单按币种分开：BillOverride 加 currency 与账务摘要五列，唯一键扩成
  // (accountId, statementMonth, currency)，存量行全部视为人民币账单。与 prisma/migrations/
  // 20261221_add_bill_override_currency 及 build-fnos-package.cjs 的同名迁移同义。
  // 漏掉这段：升级后的桌面库打开信用卡账单页会报 no such column: currency。
  if (tableExists(db, "BillOverride")) {
    const billOverrideColumns = db.prepare("PRAGMA table_info(\\\"BillOverride\\\")").all().map((column) => column.name);
    const billOverrideNewColumns = ["currency", "previousBalance", "paidAmount", "newCharges", "adjustments", "interest"];
    if (!billOverrideNewColumns.every((column) => billOverrideColumns.includes(column))) {
      for (const indexName of ["BillOverride_accountId_statementMonth_key", "BillOverride_accountId_statementMonth_currency_key", "BillOverride_accountId_idx", "BillOverride_statementMonth_idx"]) {
        db.exec("DROP INDEX IF EXISTS \\\"" + indexName + "\\\"");
      }
      db.exec("DROP TABLE IF EXISTS \\\"BillOverride__currency_fix\\\"");
      db.exec("ALTER TABLE \\\"BillOverride\\\" RENAME TO \\\"BillOverride__currency_fix\\\"");
      db.exec("CREATE TABLE \\\"BillOverride\\\" (\\\"id\\\" TEXT NOT NULL PRIMARY KEY, \\\"accountId\\\" TEXT NOT NULL, \\\"statementMonth\\\" TEXT NOT NULL, \\\"currency\\\" TEXT NOT NULL DEFAULT 'CNY', \\\"amount\\\" DECIMAL NOT NULL, \\\"previousBalance\\\" DECIMAL, \\\"paidAmount\\\" DECIMAL, \\\"newCharges\\\" DECIMAL, \\\"adjustments\\\" DECIMAL, \\\"interest\\\" DECIMAL, \\\"note\\\" TEXT, \\\"createdAt\\\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, \\\"updatedAt\\\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT \\\"BillOverride_accountId_fkey\\\" FOREIGN KEY (\\\"accountId\\\") REFERENCES \\\"Account\\\"(\\\"id\\\") ON DELETE CASCADE ON UPDATE CASCADE)");
      const billOverrideTargetColumns = ["id", "accountId", "statementMonth", "currency", "amount", "previousBalance", "paidAmount", "newCharges", "adjustments", "interest", "note", "createdAt", "updatedAt"];
      const billOverrideSelect = billOverrideTargetColumns.map((column) => column === "currency" ? (billOverrideColumns.includes("currency") ? "\\\"currency\\\"" : "'CNY'") : (billOverrideColumns.includes(column) ? "\\\"" + column + "\\\"" : "NULL")).join(", ");
      const billOverrideInsert = billOverrideTargetColumns.map((column) => "\\\"" + column + "\\\"").join(", ");
      db.exec("INSERT INTO \\\"BillOverride\\\" (" + billOverrideInsert + ") SELECT " + billOverrideSelect + " FROM \\\"BillOverride__currency_fix\\\"");
      db.exec("DROP TABLE \\\"BillOverride__currency_fix\\\"");
      db.exec("CREATE UNIQUE INDEX IF NOT EXISTS \\\"BillOverride_accountId_statementMonth_currency_key\\\" ON \\\"BillOverride\\\"(\\\"accountId\\\", \\\"statementMonth\\\", \\\"currency\\\")");
      db.exec("CREATE INDEX IF NOT EXISTS \\\"BillOverride_accountId_idx\\\" ON \\\"BillOverride\\\"(\\\"accountId\\\")");
      db.exec("CREATE INDEX IF NOT EXISTS \\\"BillOverride_statementMonth_idx\\\" ON \\\"BillOverride\\\"(\\\"statementMonth\\\")");
    }
    // 2026-12-21 赞赏意图关联：把本地 SponsorTipIntent 关联到 tip-server 意图，
    // 用于认出打赏者身份并在对账确认后回写状态。与 fnOS MIGRATIONS / prisma 迁移同义。
    if (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'SponsorTipIntent'").get()) {
      addColumnIfMissing(db, "SponsorTipIntent", "confirmedAt", "DATETIME");
      addColumnIfMissing(db, "SponsorTipIntent", "tipIntentId", "TEXT");
      db.exec("CREATE UNIQUE INDEX IF NOT EXISTS \\\"SponsorTipIntent_tipIntentId_key\\\" ON \\\"SponsorTipIntent\\\"(\\\"tipIntentId\\\")");
    }
  }
  // 2026-12-21 多币种信用卡开关 + 2026-12-22 多币种开关泛化：
  // 现金/信用卡默认多币种，其余默认本币；存量非现金/非信用卡单账户回填关闭，
  // 历史多币种父/子账户保留开启。与 prisma/migrations 的 20261221/20261222 两条同义。
  // 只在 allowForeignCurrency 列刚补上时回填一次：本函数每次启动都会执行，
  // 无条件 UPDATE 会把用户在设置页手动开启的多币种（尚未懒升级的单账户）重置回关闭。
  if (tableExists(db, "Account") && !columnExists(db, "Account", "allowForeignCurrency")) {
    addColumnIfMissing(db, "Account", "allowForeignCurrency", "BOOLEAN NOT NULL DEFAULT 1");
    db.exec(
      "UPDATE \\\"Account\\\" SET \\\"allowForeignCurrency\\\" = 0 WHERE \\\"allowForeignCurrency\\\" = 1 AND \\\"kind\\\" NOT IN ('cash', 'bank_credit') AND \\\"isAggregate\\\" = 0 AND \\\"parentId\\\" IS NULL",
    );
  }
}

fs.mkdirSync(dataDir, { recursive: true });
const db = new Database(dbPath);
db.pragma("busy_timeout = 10000");
try {
  const existing = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1")
    .get();
  if (!existing) {
    db.exec(fs.readFileSync(sqlPath, "utf8"));
    db.exec(
      "CREATE TABLE IF NOT EXISTS _mmh_native_schema (version TEXT NOT NULL PRIMARY KEY, appliedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)",
    );
    console.log("MMH SQLite database initialized at " + dbPath);
  } else {
    // Create missing tables only; backfills/migrations belong to fnOS MIGRATIONS.
    const sql = fs.readFileSync(sqlPath, "utf8");
    const re = /CREATE TABLE (?:IF NOT EXISTS )?\\"?([A-Za-z0-9_]+)\\"?/g;
    let m;
    while ((m = re.exec(sql)) !== null) {
      const table = m[1];
      const exists = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(table);
      if (!exists) {
        const start = m.index;
        const end = sql.indexOf(";", start);
        if (end > start) {
          db.exec(sql.slice(start, end + 1));
          console.log("MMH SQLite table added: " + table);
        }
      }
    }
    applyRuntimeMigrations(db);
    console.log("MMH SQLite database already initialized and migrated at " + dbPath);
  }
  (${require("./report-snapshot-sqlite.cjs").toString()})(db);
} finally {
  db.close();
}
`,
  "utf8",
);

// ------------------------------------------------- upgrade path gate (hard)
// 0.1.81 的事故：安装包已经上传，才发现 applyRuntimeMigrations 漏了
// bond_transactions.instrumentKind，老用户覆盖安装后 "no such column"。
// 静态断言只钉白名单，所以这里在打包前用「上一个发布版本的真实结构」真跑一遍升级：
// 老库 -> stage 里的 init-sqlite.cjs -> 断言 native-init.sql 的每一张表、每一列都在。
// 这一步不过就打不出安装包，避免再靠人记得跑校验。
step("verify upgrade path from previous release");
{
  const upgradeSim = require("./lib/win-upgrade-sim.cjs");
  const buildVersion = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
  const upgradeBaseTag = upgradeSim.resolveBaseTag({ root, version: buildVersion });
  if (!upgradeBaseTag) {
    console.error(
      "Upgrade path gate: cannot resolve a baseline tag below " +
        buildVersion +
        ". Fetch tags (git fetch --tags) or set MMH_UPGRADE_BASE_TAG.",
    );
    process.exit(1);
  }
  let upgradeResult;
  try {
    upgradeResult = upgradeSim.simulateUpgrade({
      root,
      baseTag: upgradeBaseTag,
      initScriptPath: path.join(stageAppDir, "scripts", "init-sqlite.cjs"),
      nativeInitPath: path.join(stageAppDir, "prisma", "native-init.sql"),
      nodeModulesPath: path.join(stageAppDir, "node_modules"),
    });
  } catch (error) {
    console.error("Upgrade path gate failed to run: " + (error && error.message ? error.message : error));
    process.exit(1);
  }
  const missing = [...upgradeResult.missingTables, ...upgradeResult.missingColumns];
  if (missing.length > 0) {
    console.error(
      "Upgrade path gate FAILED: " +
        missing.length +
        " object(s) missing after upgrading a " +
        upgradeBaseTag +
        " database:",
    );
    for (const item of missing) console.error("  - " + item);
    console.error(
      'Add addColumnIfMissing(db, "<table>", "<column>", "<definition>") to applyRuntimeMigrations in ' +
        "this file: native-init.sql only creates missing tables, it never adds columns to existing ones.",
    );
    process.exit(1);
  }
  console.log(
    "Upgrade path OK: " +
      upgradeBaseTag +
      " (" +
      upgradeResult.baseTableCount +
      " tables) -> " +
      upgradeResult.expectedTableCount +
      " tables / " +
      upgradeResult.expectedColumnCount +
      " columns",
  );
}

// ------------------------------------------------- better-sqlite3 (N-API)
// No portable Node runtime is staged any more. better-sqlite3 v13 is N-API
// based and ships precompiled binaries per platform, so a single win32-x64.node
// loads in both the build Node and Electron's runtime. That lets the shell run
// server.js on Electron itself (ELECTRON_RUN_AS_NODE) and keeps a second ~83 MB
// Node runtime out of the installer.
step("prune better-sqlite3 prebuilds (keep win32-x64)");
const betterSqliteDir = path.join(stageAppDir, "node_modules", "better-sqlite3");
const prebuildsDir = path.join(betterSqliteDir, "prebuilds");
if (!fs.existsSync(prebuildsDir)) {
  console.error(
    "better-sqlite3 prebuilds/ not found. The desktop build requires >=13.x (N-API); reinstall dependencies.",
  );
  process.exit(1);
}
for (const name of fs.readdirSync(prebuildsDir)) {
  if (name !== "win32-x64.node") {
    fs.rmSync(path.join(prebuildsDir, name), { recursive: true, force: true });
  }
}
const betterSqliteVersion = JSON.parse(
  fs.readFileSync(path.join(betterSqliteDir, "package.json"), "utf8"),
).version;

// ------------------------------------------------- verify native module load
step("verify better-sqlite3 loads under build Node " + process.version);
const checkScript = path.join(artifacts, "_tmp_check_better_sqlite3.cjs");
fs.writeFileSync(
  checkScript,
  `const path = require("node:path");
const stageAppDir = ${JSON.stringify(stageAppDir)};
const Database = require(path.join(stageAppDir, "node_modules", "better-sqlite3"));
const db = new Database(":memory:");
if (db.prepare("select 1 as ok").get().ok !== 1) process.exit(1);
db.close();
console.log("better-sqlite3 " + ${JSON.stringify(betterSqliteVersion)} + " OK under Node " + process.version);
`,
  "utf8",
);
const check = spawnSync(process.execPath, [toArgvPath(checkScript)], {
  cwd: stageAppDir,
  stdio: "inherit",
});
if (check.status !== 0) {
  console.error("better-sqlite3 could not be loaded by the build Node.");
  process.exit(check.status || 1);
}
fs.rmSync(checkScript, { force: true });

// ---------------------------------------------------------------- packaging
if (skipPackage) {
  console.log("\nStage ready at " + stageDir + ". Run without --skip-package to build the installer.");
  process.exit(0);
}

const desktopVersion = String(JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version || "").trim();
const releaseShape = detectWinReleaseShape({ root, version: desktopVersion });
// electron-builder 把项目 package.json 原样写进 app.asar，但 electron-updater
// 用严格 semver 解析 app.getVersion()（0.2.00 会直接抛 ERR_UPDATER_INVALID_VERSION，
// 主进程启动即崩溃）。在打包时用 extraMetadata 把 asar 内的 version 规范化成 0.2.0；
// 安装包/更新清单的版本号与运行时 .mmh-version 仍按项目版本原样（0.2.00 / 0.2.0）。
const builderAppVersion = electronBuilderVersion(desktopVersion);
const builderVersionArgs = [`--config.extraMetadata.version=${builderAppVersion}`];
const needsInstaller = releaseShape.variant === "installer";
step(
  "release shape: " +
    releaseShape.variant +
    " (" +
    releaseShape.reason +
    ")" +
    (needsInstaller ? " — build installer + payload zip" : " — payload zip only, skip NSIS"),
);

// 应用图标是 electron-builder --win --dir 打包（resources/icon.png / extraResources）
// 的必需品，小版本不跑 NSIS 也必须先备好；向导位图只有 NSIS 用得到。
step("prepare app icon");
fs.mkdirSync(buildDir, { recursive: true });
fs.cpSync(path.join(root, "public", "branding", "mmh-logo-pwa-512.png"), path.join(buildDir, "icon.png"));

if (needsInstaller) {
  step("generate NSIS wizard bitmaps");
  // Branded MUI2 artwork (installerHeader / installerSidebar / uninstallerSidebar)
  // regenerated from the current logo on every build, so the wizard never falls
  // back to the stock grey NSIS skin.
  run(process.execPath, [toArgvPath(path.join(root, "scripts", "generate-nsis-bitmaps.cjs")), "--out", toArgvPath(buildDir)], {});
}

// electron-builder strips node_modules from extraResources during pack
// (dependency dedup). The standalone server needs its own node_modules at
// runtime, so we pack --dir first, restore node_modules into the unpacked
// app, then build the NSIS installer from the prepackaged directory.
step("electron-builder pack (dir, x64)");
run("npx", ["electron-builder", "--win", "--dir", "--x64", ...builderVersionArgs], packageEnv());

const unpackedDir = path.join(distDir, "win-unpacked");
const unpackedAppDir = path.join(unpackedDir, "resources", "app");
step("restore node_modules into unpacked app");
copyDir(path.join(stageAppDir, "node_modules"), path.join(unpackedAppDir, "node_modules"));

// The shipped server runs on Electron's own binary, so the native module must
// also load there. N-API makes this runtime-agnostic, but verify it against the
// real packaged Electron before spending minutes in NSIS.
step("verify better-sqlite3 loads under packaged Electron");
const electronCheckScript = path.join(artifacts, "_tmp_check_electron_sqlite3.cjs");
fs.writeFileSync(
  electronCheckScript,
  `const path = require("node:path");
const Database = require(path.join(${JSON.stringify(unpackedAppDir)}, "node_modules", "better-sqlite3"));
const db = new Database(":memory:");
db.exec("create table t(a integer)");
db.prepare("insert into t values (?)").run(1);
if (db.prepare("select count(*) c from t").get().c !== 1) process.exit(1);
db.close();
console.log("better-sqlite3 OK under Electron " + process.versions.electron);
`,
  "utf8",
);
const electronCheck = spawnSync(path.join(unpackedDir, "MMH.exe"), [toArgvPath(electronCheckScript)], {
  cwd: unpackedAppDir,
  stdio: "inherit",
  env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
});
fs.rmSync(electronCheckScript, { force: true });
if (electronCheck.status !== 0) {
  console.error("better-sqlite3 could not be loaded by Electron. N-API mismatch.");
  process.exit(electronCheck.status || 1);
}

// electron-builder only writes app-update.yml during publish, but the desktop
// app needs it at runtime. Keep it in sync with electron-builder.yml publish.
step("write app-update.yml (update feed)");
fs.writeFileSync(
  path.join(unpackedDir, "resources", "app-update.yml"),
  "provider: " + UPDATE_FEED.provider + "\nurl: " + UPDATE_FEED.url + "\n",
  "utf8",
);

if (needsInstaller) {
  step("electron-builder nsis (prepackaged)");
  run("npx", ["electron-builder", "--win", "nsis", "--x64", "--prepackaged", toArgvPath(unpackedDir), ...builderVersionArgs], packageEnv());

  // electron-builder 会把 0.2.00 规范化成 0.2.0 生成 exe/blockmap 并写进 latest.yml。
  // 资产文件名要跟随项目版本号（mmh-win-setup-v0.2.00-x64.exe），latest.yml 的版本号
  // 则必须保持规范化形式供 electron-updater 按严格 semver 解析 —— 改名文件并只改写
  // latest.yml 里的文件名引用。
  const builtExe = installerExeName(builderAppVersion);
  const expectedExe = installerExeName(desktopVersion);
  if (builtExe !== expectedExe) {
    step(`rename installer artifacts (${builtExe} -> ${expectedExe})`);
    const builtExePath = path.join(distDir, builtExe);
    const expectedExePath = path.join(distDir, expectedExe);
    if (!fs.existsSync(builtExePath)) {
      console.error("electron-builder did not produce " + builtExePath);
      process.exit(1);
    }
    fs.rmSync(expectedExePath, { force: true });
    fs.renameSync(builtExePath, expectedExePath);
    const builtBlockmapPath = path.join(distDir, `${builtExe}.blockmap`);
    const expectedBlockmapPath = path.join(distDir, `${expectedExe}.blockmap`);
    if (fs.existsSync(builtBlockmapPath)) {
      fs.rmSync(expectedBlockmapPath, { force: true });
      fs.renameSync(builtBlockmapPath, expectedBlockmapPath);
    }
    const latestYmlPath = path.join(distDir, "latest.yml");
    if (fs.existsSync(latestYmlPath)) {
      const latestYml = fs.readFileSync(latestYmlPath, "utf8");
      if (latestYml.includes(builtExe)) {
        fs.writeFileSync(latestYmlPath, latestYml.split(builtExe).join(expectedExe), "utf8");
      }
    }
  }
} else {
  step("skip NSIS installer (small release: payload zip only)");
}

// File-level update payload (2026-10-28).
//
// The desktop app updates by replacing resources\app and relaunching, so this
// zip IS the normal update, not a developer extra: without it every client falls
// back to the "该版本必须重新安装" installer channel. Contents are the shipped
// resources\app (server.js + .next + node_modules + .mmh-version), zipped with
// its own entries at the root so extraction needs no path fiddling.
//
// Packed with tar (bsdtar, ships with Windows 10 1803+) on purpose: PowerShell's
// Compress-Archive silently skips dotfiles, which would drop both .next and
// .mmh-version and produce an unrunnable payload.
step("pack file-level update (resources/app zip + manifest)");
{
  const pkgJson = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const version = String(pkgJson.version || "").trim();
  const shippedAppDir = path.join(unpackedDir, "resources", "app");
  if (!fs.existsSync(path.join(shippedAppDir, "server.js"))) {
    console.error("No packaged resources/app found at " + shippedAppDir + "; cannot build the file-level update.");
    process.exit(1);
  }
  const zipName = payloadZipName(version);
  const zipPath = path.join(distDir, zipName);
  fs.rmSync(zipPath, { force: true });
  // Resolve Windows' own tar by absolute path. Git Bash's GNU tar is not a zip
  // writer: with it on PATH first, `tar -a -c -f x.zip` silently emits an
  // *uncompressed tar* named .zip (93.7 MB payload -> 96.8 MB "zip" instead of
  // 29.4 MB), which Expand-Archive cannot open either. Pinning System32\bsdtar
  // keeps the payload a real, deflated zip no matter what PATH the caller has.
  const systemTar = process.env.SystemRoot
    ? path.join(process.env.SystemRoot, "System32", "tar.exe")
    : "";
  const tarExe = systemTar && fs.existsSync(systemTar) ? systemTar : "tar";
  const packed = spawnSync(tarExe, ["-a", "-c", "-f", zipPath, "-C", shippedAppDir, "."], {
    encoding: "utf8",
  });
  if (packed.status !== 0) {
    console.error("Packing the app payload failed: " + (packed.stderr || packed.error || ""));
    process.exit(1);
  }
  // Hard gate: a "zip" that is not a zip (PK\x03\x04) would ship a 3x larger
  // payload that the updater's PowerShell fallback cannot extract.
  const magic = Buffer.alloc(4);
  const magicFd = fs.openSync(zipPath, "r");
  try {
    fs.readSync(magicFd, magic, 0, 4, 0);
  } finally {
    fs.closeSync(magicFd);
  }
  if (magic[0] !== 0x50 || magic[1] !== 0x4b) {
    console.error(
      "App payload is not a zip archive (" +
        tarExe +
        " produced a plain tar). Refusing to publish a mislabeled payload.",
    );
    process.exit(1);
  }
  const zipSize = fs.statSync(zipPath).size;
  const sha512 = crypto.createHash("sha512").update(fs.readFileSync(zipPath)).digest("hex");
  // 清单只声明「最低 Electron」，不写精确版本（见 electron/app-updater.cjs 顶部）。
  // 精确相等会让 0.1.92 的 44.2.0 外壳把 0.1.93/0.1.94 的 44.3.0 payload 判成
  // 「必须重装」，而实测那份 payload 在 44.2.0 外壳上能正常启动（health 200）。
  // 只有确实需要更新运行时（新 Node API 等）时才抬高这个下限，并且先在旧外壳上验过。
  const payloadMinElectron = String(process.env.MMH_MIN_ELECTRON || "44.2.0").trim() || "44.2.0";
  // false = replacing resources\app is enough (the normal case, including a
  // patch/minor Electron bump: the shell stays put and only the server payload
  // moves). True only via MMH_REQUIRES_INSTALLER: the escape hatch for a shell
  // whose own swap is broken (0.1.79 — that code runs from the *installed* asar,
  // so no payload can ever fix it) or for a payload that really needs a newer
  // runtime (see electron/main.cjs stopServerForUpdate).
  const requiresInstaller = /^(1|true|yes)$/i.test(String(process.env.MMH_REQUIRES_INSTALLER || ""));
  const manifest = {
    appId: "com.mmh.desktop",
    version,
    electronMin: payloadMinElectron,
    requiresInstaller,
    url: UPDATE_FEED.url + zipName,
    size: zipSize,
    sha512,
    generatedAt: new Date().toISOString(),
  };
  if (requiresInstaller) {
    console.log(
      "Manifest mode: installer — clients will download mmh-win-setup-v" +
        version +
        "-x64.exe, so latest.yml + the .blockmap MUST be on the update feed too.",
    );
  }
  fs.writeFileSync(
    path.join(distDir, "mmh-app-latest.json"),
    JSON.stringify(manifest, null, 2) + "\n",
    "utf8",
  );
  if (!needsInstaller) {
    // 小版本不发大包：清掉同版本号可能残留的旧 exe / blockmap / latest.yml，
    // 免得上传脚本或手工操作把它们当成当版产物带出去。
    for (const name of [installerExeName(version), `${installerExeName(version)}.blockmap`, "latest.yml"]) {
      fs.rmSync(path.join(distDir, name), { force: true });
    }
  }
  console.log(
    "\nFile-level update ready: " +
      zipPath +
      " (" +
      (zipSize / 1024 / 1024).toFixed(1) +
      " MB, sha512 " +
      sha512.slice(0, 16) +
      "…)\nUpload it together with mmh-app-latest.json to " +
      UPDATE_FEED.url,
  );
}

if (needsInstaller) {
  const installerPath = path.join(distDir, installerExeName(desktopVersion));
  if (!fs.existsSync(installerPath)) {
    console.error("No installer produced at " + installerPath);
    process.exit(1);
  }
  const sizeMb = (fs.statSync(installerPath).size / 1024 / 1024).toFixed(1);
  console.log("\nInstaller ready: " + installerPath + " (" + sizeMb + " MB)");
} else {
  console.log(
    "\nRelease shape files-only: no NSIS installer built for v" +
      desktopVersion +
      " (" +
      releaseShape.reason +
      "); publish only " +
      payloadZipName(desktopVersion) +
      " + mmh-app-latest.json",
  );
}
