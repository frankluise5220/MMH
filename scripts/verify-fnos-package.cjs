#!/usr/bin/env node

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const { collectFnosGatewayGuardFailures } = require("./check-fnos-gateway-guards.cjs");
const failures = [];
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const verifyVersion = normalizeFnosVersion(process.env.FNOS_PACKAGE_VERSION || pkg.version || "0.1.0");
const verifyExternalNode = process.env.FNOS_EXTERNAL_NODE === "1";
const verifyTarget = normalizeFnosTarget(process.env.FNOS_TARGET_ARCH || process.env.FNOS_TARGET || "x86");
const fnosPublicFiles = new Set([
  "apple-touch-icon.png",
  "favicon.ico",
  "sw.js",
  "branding/mmh-logo-pageflip.square.png",
  "branding/mmh-logo-pageflip-192.png",
  "branding/mmh-logo-pageflip-512.png",
  "reward/alipay-custom.jpg",
  "reward/alipay-19.90.jpg",
  "reward/alipay-29.90.jpg",
]);

function expect(condition, message) {
  if (!condition) failures.push(message);
}

// Migration SQL files are executed verbatim by `prisma migrate deploy`; a
// UTF-8 BOM is parsed as an invalid statement prefix and fails every deploy
// with "syntax error at or near \ufeff". Shipping a BOM'd migration would
// break every dev/test database updated after the release.
function scanMigrationSqlForBom() {
  const migrationsDir = path.join(root, "prisma", "migrations");
  if (!fs.existsSync(migrationsDir)) return;
  for (const entry of fs.readdirSync(migrationsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const sqlPath = path.join(migrationsDir, entry.name, "migration.sql");
    if (!fs.existsSync(sqlPath)) continue;
    const buffer = fs.readFileSync(sqlPath);
    if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
      failures.push(`prisma/migrations/${entry.name}/migration.sql starts with a UTF-8 BOM; strip it before releasing (prisma migrate deploy would fail with "syntax error at or near \\ufeff").`);
    }
  }
}

scanMigrationSqlForBom();

function normalizeFnosTarget(value) {
  const raw = String(value || "").trim().toLowerCase().replace(/_/g, "-");
  if (["", "x86", "x86-64", "x64", "amd64"].includes(raw)) {
    return {
      id: "x86",
      manifestArch: "x86_64",
      manifestPlatform: "x86",
      assetSuffix: "x86_64",
      stageDirName: "mmh-fpk",
      builtFpkName: fnosFpkAssetName("x86_64"),
    };
  }
  if (["arm", "arm64", "aarch64"].includes(raw)) {
    return {
      id: "arm64",
      manifestArch: "aarch64",
      manifestPlatform: "arm",
      assetSuffix: "arm64",
      stageDirName: "mmh-arm64-fpk",
      builtFpkName: fnosFpkAssetName("arm64"),
    };
  }
  failures.push(`FNOS_TARGET_ARCH must be x86 or arm64, got ${value || "(empty)"}.`);
  return {
    id: "x86",
    manifestArch: "x86_64",
    manifestPlatform: "x86",
    assetSuffix: "x86_64",
    stageDirName: "mmh-fpk",
    builtFpkName: fnosFpkAssetName("x86_64"),
  };
}

function normalizeFnosVersion(value) {
  const raw = String(value || "").trim();
  if (!raw) return "0.1.0";
  const normalized = raw
    .replace(/^refs\/tags\//, "")
    .replace(/^v(?=\d)/, "")
    .replace(/-fnos(?:$|[.-].*)?$/, "");
  if (!/^\d+\.\d+\.\d+$/.test(normalized)) {
    failures.push(`FNOS_PACKAGE_VERSION must use x.y.z format, got ${normalized}.`);
    return "0.1.0";
  }
  return normalized;
}

function fnosFpkAssetName(assetSuffix) {
  const variant = verifyExternalNode ? "-external-node" : "";
  return `mmh-fnos-v${verifyVersion}-${assetSuffix}${variant}.fpk`;
}

function read(file) {
  if (!fs.existsSync(file)) {
    failures.push(`Missing ${path.relative(root, file)}`);
    return "";
  }
  return fs.readFileSync(file, "utf8");
}

function readTarEntry(archive, entry) {
  if (!fs.existsSync(archive)) return "";
  const result = spawnSync("tar", ["-xOf", archive, entry], {
    cwd: root,
    encoding: "utf8",
    shell: false,
    maxBuffer: 1024 * 1024,
  });
  if (result.status !== 0) {
    failures.push(`Could not read ${entry} from ${path.relative(root, archive)}.\n${result.stderr || result.stdout || result.error?.message}`);
    return "";
  }
  return result.stdout;
}

function readAppTarEntry(fpkArchive, entry) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mmh-fnos-app-entry-"));
  try {
    const extract = spawnSync("tar", ["-xzf", fpkArchive, "-C", tmpDir, "app.tgz"], {
      cwd: root,
      encoding: "utf8",
      shell: false,
      maxBuffer: 1024 * 1024,
    });
    if (extract.status !== 0) {
      failures.push(`Could not extract app.tgz from ${path.relative(root, fpkArchive)}.\n${extract.stderr || extract.stdout || extract.error?.message}`);
      return "";
    }
    const appArchive = path.join(tmpDir, "app.tgz");
    for (const archiveEntry of [entry, `./${entry}`]) {
      const result = spawnSync("tar", ["-xzOf", appArchive, archiveEntry], {
        cwd: root,
        encoding: "utf8",
        shell: false,
        maxBuffer: 1024 * 1024,
      });
      if (result.status === 0) return result.stdout;
    }
    failures.push(`Could not read ${entry} from app.tgz in ${path.relative(root, fpkArchive)}.`);
    return "";
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function normalizeTarName(name) {
  return name.replace(/^\.\//, "");
}

function listTarEntries(archive) {
  if (!fs.existsSync(archive)) return [];
  const result = spawnSync("tar", ["-tzf", archive], {
    cwd: root,
    encoding: "utf8",
    shell: false,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.status !== 0) {
    failures.push(`Could not list ${path.relative(root, archive)}.\n${result.stderr || result.stdout || result.error?.message}`);
    return [];
  }
  return result.stdout.split(/\r?\n/).filter(Boolean).map(normalizeTarName);
}

function tarHasEntry(archive, entry) {
  return listTarEntries(archive).some((name) => name === entry);
}

function tarHasEntryOrChild(archive, entry) {
  const normalizedEntry = entry.replace(/\/+$/, "");
  return listTarEntries(archive).some((name) => {
    const normalizedName = name.replace(/\/+$/, "");
    return normalizedName === normalizedEntry || normalizedName.startsWith(`${normalizedEntry}/`);
  });
}

function parseTarPermission(value) {
  const chars = value.slice(1);
  let mode = 0;
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index];
    const bit = 8 - index;
    if (char !== "-") mode |= 1 << bit;
  }
  return mode;
}

function tarEntryMode(archive, entry) {
  if (!fs.existsSync(archive)) return null;
  const result = spawnSync("tar", ["-tvzf", archive, entry], {
    cwd: root,
    encoding: "utf8",
    shell: false,
    maxBuffer: 1024 * 1024,
  });
  if (result.status !== 0) {
    failures.push(`Could not inspect ${entry} from ${path.relative(root, archive)}.\n${result.stderr || result.stdout || result.error?.message}`);
    return null;
  }
  const line = result.stdout.split(/\r?\n/).find(Boolean);
  if (!line) return null;
  return parseTarPermission(line.split(/\s+/, 1)[0]);
}

function expectTarEntryModeAtLeast(archive, entry, requiredMode, label) {
  const mode = tarEntryMode(archive, entry);
  expect(mode !== null, `${label} must include ${entry}.`);
  if (mode === null) return;
  expect((mode & requiredMode) === requiredMode, `${label} ${entry} must include mode ${requiredMode.toString(8)}; got ${(mode & 0o777).toString(8)}.`);
}

function listFilesRelative(dir) {
  if (!fs.existsSync(dir)) return [];
  const files = [];
  const walk = (current, base) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const relative = base ? `${base}/${entry.name}` : entry.name;
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(absolute, relative);
      } else if (entry.isFile()) {
        files.push(relative);
      }
    }
  };
  walk(dir, "");
  return files.sort();
}

function expectFnosPublicFiles(files, label) {
  for (const requiredFile of fnosPublicFiles) {
    expect(files.includes(requiredFile), `${label} must include ${requiredFile}.`);
  }
  for (const file of files) {
    expect(fnosPublicFiles.has(file), `${label} must not include unused public asset ${file}.`);
  }
}

function listFpkAppEntries(archive) {
  if (!fs.existsSync(archive)) return [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mmh-fnos-fpk-"));
  try {
    const extract = spawnSync("tar", ["-xzf", archive, "-C", tmpDir, "app.tgz"], {
      cwd: root,
      encoding: "utf8",
      shell: false,
      maxBuffer: 1024 * 1024,
    });
    if (extract.status !== 0) {
      failures.push(`Could not extract app.tgz from ${path.relative(root, archive)}.\n${extract.stderr || extract.stdout || extract.error?.message}`);
      return [];
    }
    return listTarEntries(path.join(tmpDir, "app.tgz"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function pngSize(file) {
  if (!fs.existsSync(file)) return null;
  const buffer = fs.readFileSync(file);
  if (buffer.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function expectPngSize(file, size) {
  const dimensions = pngSize(file);
  expect(
    dimensions?.width === size && dimensions?.height === size,
    `${path.relative(root, file)} must be a ${size}x${size} PNG.`,
  );
}

const buildScript = read(path.join(root, "scripts", "build-fnos-package.cjs"));
// Single source of truth for the package's default service port: the historical
// 7777, shared with Docker / SPK / desktop. A host that already runs something on
// 7777 must be handled by probing forward on fresh install, not by moving the
// default for everyone; existing installs keep the port stored in .port.
const fnosDefaultPortMatch = buildScript.match(/const fnosDefaultPort = (\d+);/);
const fnosDefaultPort = fnosDefaultPortMatch ? fnosDefaultPortMatch[1] : "";
expect(Boolean(fnosDefaultPort), "fnOS build script must declare a numeric fnosDefaultPort constant.");
expect(fnosDefaultPort === "7777", "fnOS default service port must stay 7777 like every other channel; a single host's port collision is resolved by probing, not by changing the default.");
expect(buildScript.includes('probe_free_port "$start_port"'), "fnOS fresh installs must probe for a free port instead of binding a taken default.");
expect(
  buildScript.includes('start_port="\\${TRIM_SERVICE_PORT:-${fnosDefaultPort}}"'),
  "fnOS fresh-install probe must start at fnosDefaultPort (or TRIM_SERVICE_PORT when the App Center passes one).",
);
expect(
  buildScript.includes('write_env_file "$(prepare_install_port)"'),
  "fnOS install/upgrade must resolve a usable port before writing settings: App Center checks the port before it ever runs cmd/main, so a leftover instance holding it (or another app on it) turns into START_FAILED_PORT_USAGE with no chance for the package to clean up.",
);
expect(
  buildScript.includes("stop_own_payload_processes") && buildScript.includes("port_owner_desc"),
  "fnOS install must clean its own orphaned server processes and log who holds the port if it is a foreign process.",
);
expect(
  !buildScript.includes('tar -xzf "$tgz" -C "$dest"'),
  "ensure_app_ready must not fall back to extracting the payload into the app root: it mixes server/ with cmd/ and manifest, and the root layout then short-circuits later extracts.",
);
expect(
  buildScript.includes("function pruneSourceMaps(") && buildScript.includes('pruneSourceMaps(path.join(stageDir, "app", "server"))'),
  "fnOS build must strip *.map from the staged server: pdfjs-dist / pdf-parse ship ~19 MB of source maps that nothing reads at runtime.",
);
const appBuildScript = read(path.join(root, "scripts", "build-fnos-app.cjs"));
const schemaScript = read(path.join(root, "scripts", "generate-native-sqlite-schema.cjs"));
const fnosReleaseWorkflow = read(path.join(root, ".github", "workflows", "fnos-release.yml"));
const fnosStageWorkflow = read(path.join(root, ".github", "workflows", "fnos-stage.yml"));
const prismaConfig = read(path.join(root, "prisma.config.ts"));
const dbClient = read(path.join(root, "src", "lib", "db", "prisma.ts"));
const systemUpdateRoute = read(path.join(root, "src", "app", "api", "v1", "settings", "system-update", "route.ts"));
// 2026-11-16 起升级判定收敛到 service.ts，route.ts 只剩薄壳；断言要看实现文件，
// 否则代码搬走后断言会以「功能缺失」的名义假红（2026-11-18 发布前遇到）。
const systemUpdateService = read(path.join(root, "src", "lib", "server", "system-update", "service.ts"));
const systemUpdatePage = read(path.join(root, "src", "app", "(sidebar)", "settings", "system-update", "page.tsx"));
const authVerifyRoute = read(path.join(root, "src", "app", "api", "v1", "auth", "verify", "route.ts"));
const backupSource = read(path.join(root, "src", "lib", "server", "backup.ts"));
const scheduledTaskLock = read(path.join(root, "src", "lib", "server", "scheduled-task-lock.ts"));
const fundProfileSource = read(path.join(root, "src", "lib", "fund", "fundProfile.ts"));
const repositoryExample = read(path.join(root, "deploy", "fnos", "repository", "apps.example.json"));
const repositoryApiApps = read(path.join(root, "deploy", "fnos", "repository", "api", "apps"));
const fnosReadme = read(path.join(root, "deploy", "fnos", "README.md"));
const legacyFnosPackagePlan = path.join(root, "docs", "fnos-package-plan.md");
const fnosPackagePlan = fs.existsSync(legacyFnosPackagePlan) ? read(legacyFnosPackagePlan) : fnosReadme;
const nativeSchema = path.join(root, "prisma", "schema.native.prisma");
const stageDir = path.join(root, "release-artifacts", "fnos", `${verifyTarget.stageDirName}${verifyExternalNode ? "-external-node" : ""}`);
const prismaCli = path.join(root, "node_modules", "prisma", "build", "index.js");
const nativeSchemaBackfillCalls = buildScript.match(/\n\s+applyMissingSchemaObjectsFromInitSql\(db, sqlPath\);/g) || [];
const standaloneCopyIndex = buildScript.indexOf('copyDir(standaloneAppDir, path.join(stageDir, "app", "server"))');
const standaloneEnvScrubIndex = buildScript.indexOf('for (const envFile of [".env", ".env.local", ".env.production", ".env.development"])');
const publicAssetCopyIndex = buildScript.indexOf("copyFnosPublicAssets(publicDir");
const fnosInitSqliteIndex = buildScript.indexOf('(cd "$SERVER_DIR" && "$NODE_BIN" "$SERVER_DIR/scripts/init-sqlite.cjs")');
const fnosPidCheckIndex = buildScript.indexOf('if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")"');

expect(/provider = "sqlite"/.test(schemaScript), "Native schema generator must switch datasource provider to sqlite.");
expect(/@db\\\./.test(schemaScript), "Native schema generator must strip PostgreSQL native column annotations.");
expect(/PRISMA_SCHEMA_PATH/.test(prismaConfig), "Prisma config must allow selecting the native schema.");
expect(/PrismaBetterSqlite3/.test(dbClient), "Database client must support the SQLite adapter.");
expect(/connectionString\.startsWith\("file:"\)/.test(dbClient), "Database client must route file: URLs to SQLite.");
expect(/FNOS_NODE_TARBALL/.test(buildScript), "fnOS package build must require an explicit Linux Node runtime input.");
expect(/FNOS_TARGET_ARCH/.test(buildScript), "fnOS package build must accept FNOS_TARGET_ARCH for multi-architecture releases.");
expect(/normalizeFnosTarget/.test(buildScript), "fnOS package build must normalize x86 and arm64 targets.");
expect(/normalizeFnosVersion/.test(buildScript), "fnOS package build must normalize Release tags into package versions.");
expect(buildScript.includes("^\\d+\\.\\d+\\.\\d+$"), "fnOS package build must enforce the unified x.y.z version format.");
expect(/os_min_version=\$\{osMinVersion\}/.test(buildScript), "fnOS manifest must include os_min_version for official submission.");
expect(/function toSingleLineText\(value\)/.test(buildScript), "fnOS package build must normalize release notes into single-line manifest text.");
expect(/const manifestChangelog = toSingleLineText\(packageManifestNotes\);/.test(buildScript), "fnOS package build must use only the short plain-text mmhFnosManifestChangelog for the single-line App Center changelog.");
expect(/assertManifestChangelog\(manifestChangelog\);/.test(buildScript), "fnOS package build must fail when the App Center changelog is missing, Markdown, or too long.");
expect(!/packageManifestNotes \|\|/.test(buildScript), "fnOS package build must not fall back to full release notes for the App Center changelog.");
expect(/changelog=\$\{manifestChangelog\}/.test(buildScript), "fnOS manifest must include a changelog for official submission.");
// 应用介绍与显示名同样是「封装在 fpk 里」的元数据（飞牛官方 2026-11-02 确认），
// 商店后台改不动，只能重打包。desc 必须读全渠道共用的那份简介，不能再出现手写的一句话。
expect(/function resolveStoreIntro\(\)/.test(buildScript), "fnOS manifest desc must be resolved from the shared store intro, not hand-written.");
expect(/"deploy", "fnos", "repository", "fnpack\.json"/.test(buildScript), "fnOS manifest desc must read the shared intro from deploy/fnos/repository/fnpack.json.");
expect(/desc=\$\{externalNode \?[\s\S]{0,200}storeIntro\}/.test(buildScript), "fnOS manifest desc must use the shared store intro for the official App Center listing.");
expect(/display_name=\$\{displayName\}/.test(buildScript) && /title:\s*displayName,/.test(buildScript), "fnOS manifest display_name and the app/ui/config entry title must come from the single displayName constant.");
// 启动失败要给用户看得懂的原因，而不是只有 mmh.log 里两行英文：
// 1) 守卫把中文原因写进 STARTUP-ERROR.txt；2) 启动失败时顶一张说明页；
// 3) 安装阶段就校验 payload 版本和「迁移集 ⊇ 账本」，装错包当场失败。
expect(/function assertSchemaNotNewerThanBinary/.test(buildScript) && /STARTUP-ERROR\.txt/.test(buildScript), "fnOS init-sqlite guard must write a human-readable STARTUP-ERROR.txt.");
expect(/payload_ready_and_verified\(\)\s*\{/.test(buildScript) && /EXPECTED_PAYLOAD_VERSION=/.test(buildScript), "fnOS lifecycle must verify the extracted payload version against the package version.");
expect(/verify_database_schema\(\)\s*\{/.test(buildScript) && /--verify-schema/.test(buildScript), "fnOS lifecycle must reject a package whose payload predates the migrations recorded in the ledger.");
expect(/fs\.copyFileSync\([\s\S]{0,240}startup-error-page\.cjs/.test(buildScript), "fnOS package must ship the startup error page script.");
expect(fs.existsSync(path.join(root, "scripts", "fnos", "startup-error-page.cjs")), "Startup error page source script must exist.");
// external-node 不内置运行时，必须靠 fnOS 的 install_dep_apps 把「Node.js 22」依赖装上
// （司农记账就是这么做的），否则用户得自己去应用中心找 Node.js，装漏了就是启动失败。
// bundled 自带 bin/node，不能声明依赖。
expect(
  /externalNode \? "install_dep_apps=nodejs_v22/.test(buildScript),
  "fnOS external-node manifest must declare install_dep_apps=nodejs_v22 so the App Center installs the Node.js 22 dependency automatically; bundled packages already ship bin/node and must not.",
);
expect(
  /const payloadReadyFn = externalNode/.test(buildScript),
  "fnOS app_payload_is_ready must be variant-aware: external-node payloads carry no bin/node, so the bundled check (bin/node + server.js) can never succeed for them.",
);
// external-node 启动前先探测 node 大版本。0.1.85 那版把这行写成了
// `split(\".\")`（生成到脚本里就是一个反斜杠加引号），node 直接 SyntaxError，
// NODE_MAJOR 恒为空，真机上每次启动都报 "detected unknown" 而拒绝启动。
// 同时版本门槛必须与 select_node_bin 的 minimum 一致（>=22），不能钉死等号 22，
// 否则用户自己装 Node 24 覆盖 MMH_NODE_BIN 时又会被这条检查挡回去。
expect(
  buildScript.includes('split(\\".\\")'),
  'fnOS external-node node-major probe must emit split(".") verbatim (write split(\\".\\") in the JS source); a stray backslash makes it a JS SyntaxError and every start fails with "detected unknown".',
);
expect(
  /-z \\"\$NODE_MAJOR\\" \] \|\| ! \[ \\"\$NODE_MAJOR\\" -ge 22 \]/.test(buildScript),
  "fnOS external-node must accept Node.js >= 22 (matching select_node_bin's minimum), not just exactly 22, or MMH_NODE_BIN pointing at Node 24 breaks startup.",
);
expect(
  /\/usr\/local\/bin\/node \\\n\s*\/var\/apps\/nodejs_v22\/bin\/node/.test(buildScript),
  "fnOS resolve_node_bin must prefer the device's own Node.js (/usr/local/bin/node, e.g. a user-installed Node 24) with the App Center nodejs_v22 dependency as fallback (select_node_bin still enforces major >= MMH_MIN_NODE_MAJOR on every candidate), so MMH does not force an extra Node 22 runtime when a newer one is already present.",
);
expect(/mmhReleaseNotes/.test(buildScript), "fnOS package build must copy release notes into the runtime package.json.");
expect(
  /runtimePkg\.mmhFnosManifestChangelog = manifestChangelog/.test(buildScript),
  "fnOS package build must inject the shared mmhFnosManifestChangelog (the same update note the fnOS App Center / soft store / FnDepot / Synology show) into the runtime package.json; the in-app 本版说明 reads it, not the long Release body.",
);
expect(/mmhReleaseNotesI18n/.test(buildScript), "fnOS package build must forward the optional mmhReleaseNotesI18n into the runtime package.json.");
expect(/delete runtimePkg\.mmhReleaseNotesI18n/.test(buildScript), "fnOS package build must drop a stale mmhReleaseNotesI18n from the runtime package.json when the current package.json has no translation.");
expect(/\.mmh-version/.test(buildScript), "fnOS package build must inject the outer package version into the runtime payload.");
expect(/export MMH_APP_VERSION/.test(buildScript), "fnOS start script must export the package version to the runtime.");
expect(!/path\.join\(stageDir,\s*"wizard",\s*"install"\)/.test(buildScript), "fnOS package must not ship wizard/install; the FN soft-store client only parses that file, and shipping it makes every update wait for the service port again.");
expect(!/path\.join\(stageDir,\s*"wizard",\s*"upgrade"\)/.test(buildScript), "fnOS package must not ship wizard/upgrade; updates must not ask for the service port.");
expect(/path\.join\(stageDir,\s*"wizard",\s*"uninstall"\)/.test(buildScript), "fnOS package must ship wizard/uninstall so manual uninstalls from the App Center offer a keep/delete-data choice; the FN soft-store client never parses it and CLI-driven update uninstalls pass no wizard parameters, so silent updates stay unaffected.");
expect(/"wizard_delete_data"/.test(buildScript), "fnOS uninstall wizard must expose the wizard_delete_data field; the App Center injects its value as an env var into cmd/uninstall_callback.");
expect(/initValue:\s*"false"/.test(buildScript), "fnOS uninstall wizard must default wizard_delete_data to false so accidental uninstalls keep user data.");
expect(/path\.join\(stageDir,\s*"wizard",\s*"config"\)/.test(buildScript), "fnOS package must ship wizard/config so the service port remains editable after install.");
expect(/backupLifecycle\("upgrade"\)/.test(buildScript), "fnOS package must create cmd/upgrade_init to back up app data before upgrades.");
expect(/backupLifecycle\("uninstall"\)/.test(buildScript), "fnOS package must create cmd/uninstall_init to back up app data before uninstall/reinstall flows.");
expect(/write\(path\.join\(stageDir,\s*"cmd",\s*"uninstall_callback"\),\s*uninstallCallbackLifecycle/.test(buildScript), "fnOS package must wire cmd/uninstall_callback to honor the uninstall wizard's delete-data choice.");
expect(/wizard_delete_data:-false/.test(buildScript), "fnOS uninstall_callback must treat an unset wizard_delete_data as keep, because CLI-driven update uninstalls never pass wizard parameters.");
expect(/ensure_out_of_tree_backup_root/.test(buildScript), "fnOS package must still create the sibling upgrade-backups directory with mmh ownership for upgrade_init / uninstall_init copies.");
expect(!/MMH delete-data aborted: no writable backup directory outside/.test(buildScript), "fnOS uninstall_callback must not require an out-of-tree backup before honoring wizard_delete_data=true.");
expect(!/MMH user data backed up to/.test(buildScript), "fnOS uninstall_callback must wipe immediately and must not write a pre-delete backup.");
expect(/MMH delete-data failed: user data still present/.test(buildScript), "fnOS uninstall_callback must fail if mmh.db is still present after the delete-data wipe.");
expect(/MMH user data deleted from/.test(buildScript), "fnOS uninstall_callback must report when wizard_delete_data=true actually wiped the data directory.");
expect(/chown mmh:mmh/.test(buildScript) && /ensure_out_of_tree_backup_root/.test(buildScript), "fnOS install/upgrade/start paths must chown the sibling upgrade-backups directory to mmh so upgrade/uninstall_init copies remain writable.");
expect(/\.next\/cache/.test(buildScript) && /chown -R mmh:mmh "\$SERVER_DIR\/\.next\/cache"/.test(buildScript), "fnOS start path must make the Next cache directory writable by the mmh runtime user before dropping privileges.");
expect(/upgrade-backups/.test(buildScript) && /sha256sum/.test(buildScript), "fnOS backup lifecycle must copy appdata to an upgrade backup directory and record the SQLite checksum when available.");
expect(/"\$data_root\/\.port"/.test(buildScript), "fnOS backup lifecycle must preserve the persisted service port file.");
expect(/data_root\/upgrade-backups/.test(buildScript), "fnOS backup lifecycle must fall back to an app-owned upgrade backup directory when sibling appdata backups are not writable.");
expect(/cp -a "\$data_root\/data"/.test(buildScript), "fnOS backup lifecycle must avoid recursively copying appdata into itself when using the app-owned backup fallback.");
expect(/upgrade_callback/.test(buildScript), "fnOS package must include upgrade_callback for overlay upgrades.");
expect(/ensure_app_ready/.test(buildScript) && /find_download_app_tgz/.test(buildScript) && /appcenter-downloads/.test(buildScript), "fnOS overlay recovery must extract the app payload at start and fall back to the App Center download-dir app.tgz when dest/app.tgz is missing.");
expect(/MMH payload is not ready; overlay extract failed/.test(buildScript) && /MMH payload extract failed during install\/upgrade/.test(buildScript), "fnOS install/upgrade/start must fail closed when payload extract fails instead of reporting success with an empty overlay.");
expect(!/ensure_app_ready >\/dev\/null 2>&1 \|\| true/.test(buildScript), "fnOS install/upgrade callbacks must not swallow ensure_app_ready failures.");
expect(/stop_leftover_mmh_server/.test(buildScript) && /next-server/.test(buildScript) && /wait_listen_port_free/.test(buildScript), "fnOS stop/start must stop leftover Next servers and wait for the HTTP port to become available before launching a replacement.");
expect(/existing_cwd/.test(buildScript) && /readlink "\/proc\/\$existing_pid\/cwd"/.test(buildScript), "fnOS start must not treat a pidfile process whose cwd was deleted as a healthy already-running server.");
expect(/ensure_cmd_scripts/.test(buildScript) && /chmod 755 "\$script"/.test(buildScript) && /chmod 755 "\\\$\{dest\}\/bin\/node"/.test(buildScript), "fnOS overlay recovery must restore execute bits on cmd scripts and the bundled Node binary.");
expect(/const MIGRATIONS = \[/.test(buildScript), "fnOS SQLite init must include an explicit runtime migration list for existing databases.");
expect(/function splitSqlStatements\(sql\)/.test(buildScript) && /function applyMissingSchemaObjectsFromInitSql\(db, sqlPath\)/.test(buildScript), "fnOS SQLite init must parse native-init.sql to backfill newly added tables for existing databases.");
expect(/function stripLeadingSqlComments\(statement\)/.test(buildScript), "fnOS SQLite init must ignore leading Prisma SQL comments before parsing schema statements.");
expect(/for \(const rawStatement of statements\)/.test(buildScript) && /stripLeadingSqlComments\(rawStatement\)/.test(buildScript), "fnOS SQLite schema backfill must normalize raw native-init.sql statements before checking tables, columns, and indexes.");
expect(/createTableColumnDefinitionsFromStatement/.test(buildScript) && /SQLite schema column added from native-init.sql/.test(buildScript), "fnOS SQLite init must backfill safe newly added columns from native-init.sql for existing databases.");
expect(/canAddColumnFromCreateTableDefinition/.test(buildScript) && /SQLite schema column skipped from native-init.sql because it cannot be safely added/.test(buildScript), "fnOS SQLite column backfill must skip unsafe column transforms instead of guessing destructive migrations.");
expect(/CREATE INDEX IF NOT EXISTS/.test(buildScript) && /createIndexStatementIfMissing/.test(buildScript), "fnOS SQLite schema backfill must make native-init.sql indexes idempotent for existing databases.");
expect(/indexColumnsExist/.test(buildScript) && /SQLite schema index skipped from native-init.sql/.test(buildScript), "fnOS SQLite schema backfill must skip incompatible indexes instead of failing existing databases.");
expect(/busy_timeout = 10000/.test(buildScript), "fnOS SQLite init must wait briefly for database locks during package upgrades.");
expect(fnosInitSqliteIndex !== -1 && fnosPidCheckIndex !== -1 && fnosInitSqliteIndex < fnosPidCheckIndex, "fnOS start must run SQLite init before returning for an already-running process.");
expect(/startsWith\("file:"\)/.test(scheduledTaskLock) && /if \(isSqliteDatabaseUrl\(\)\) return;/.test(scheduledTaskLock) && /pg_advisory_xact_lock/.test(scheduledTaskLock) && /catch \(error\)/.test(scheduledTaskLock), "Scheduled-task locks must skip PostgreSQL advisory-lock SQL on fnOS SQLite with defense-in-depth try-catch.");
expect(/function isSqliteDatabaseUrl\(\)/.test(fundProfileSource) && /PRAGMA table_info\("FundProfile"\)/.test(fundProfileSource) && /information_schema\.columns/.test(fundProfileSource), "Fund profile column detection must use PRAGMA on fnOS SQLite before falling back to PostgreSQL information_schema.");
expect(/20260812_account_note/.test(buildScript) && /addColumnIfMissing\(db, "Account", "note", "TEXT"\)/.test(buildScript), "fnOS SQLite migrations must add Account.note to existing databases without rebuilding tables.");
expect(/20261113_add_account_group_label/.test(buildScript) && /addColumnIfMissing\(db, "Account", "accountGroup", "TEXT"\)/.test(buildScript) && /addColumnIfMissing\(db, "HouseholdPreference", "accountDropdownGroupBy", "TEXT NOT NULL DEFAULT 'owner'"\)/.test(buildScript), "fnOS SQLite migrations must add Account.accountGroup (user-defined grouping label) and HouseholdPreference.accountDropdownGroupBy for existing databases, otherwise the account list / sidebar hits \"no such column\".");
expect(/20260812_user_session_days/.test(buildScript) && /addColumnIfMissing\(db, "UserSettings", "sessionDays", "INTEGER NOT NULL DEFAULT 30"\)/.test(buildScript), "fnOS SQLite migrations must add UserSettings.sessionDays to existing databases before restore writes user settings.");
expect(/20260929_add_user_registration_principal/.test(buildScript) && /addColumnIfMissing\(db, "User", "registrationPrincipalId", "TEXT"\)/.test(buildScript), "fnOS SQLite migrations must add User.registrationPrincipalId for existing databases.");
expect(/20261013_add_user_registration_email/.test(buildScript) && /addColumnIfMissing\(db, "User", "registrationEmail", "TEXT"\)/.test(buildScript), "fnOS SQLite migrations must add User.registrationEmail for existing databases, so the bound MMH account stays displayable after the local contact email is edited.");
expect(/20260929_add_registration_code/.test(buildScript) && /CREATE TABLE IF NOT EXISTS "RegistrationCode"/.test(buildScript), "fnOS SQLite migrations must create RegistrationCode table for existing databases.");
expect(/20260929_add_user_fnos_uid/.test(buildScript) && /addColumnIfMissing\(db, "User", "fnosUid", "TEXT"\)/.test(buildScript), "fnOS SQLite migrations must add User.fnosUid for existing databases.");
// Guard against regressing to a raw ALTER in this migration: a fresh install already builds
// fnosUid from native-init.sql, so `ALTER TABLE "User" ADD COLUMN "fnosUid"` throws
// "duplicate column name", rolls the whole transaction back (index included) and is therefore
// retried and re-warned on every boot because it never reaches _mmh_native_schema.
expect(!/ALTER TABLE "User" ADD COLUMN "fnosUid"/.test(buildScript), "fnOS SQLite migration 20260929_add_user_fnos_uid must use addColumnIfMissing, never a raw ALTER TABLE (raw ALTER fails on fresh installs and the migration never gets recorded).");
expect(/20260811_stock_domain/.test(buildScript) && /createStockDomainTables\(db\)/.test(buildScript), "fnOS SQLite migrations must create stock core tables for existing databases.");
expect(/stock_transactions/.test(buildScript) && /entry_business_links_stockTransactionId_idx/.test(buildScript), "fnOS SQLite stock migration must include stock transactions and business-link stock relation.");
expect(/20260812_stock_reference_tables/.test(buildScript) && /createStockReferenceTables\(db\)/.test(buildScript), "fnOS SQLite migrations must create stock reference tables for existing databases.");
expect(/stock_market_fee_rules/.test(buildScript) && /stock_brokerage_catalog/.test(buildScript), "fnOS SQLite migrations must include stock market fee rules and brokerage catalog tables.");
expect(/20260813_zz_unify_statement_learning_rules/.test(buildScript), "fnOS SQLite statement-rule migration version must match the finalized Prisma migration directory.");
expect(/20260814_fix_property_cash_entry_fk/.test(buildScript) && /rebuildPropertyTransactionsCashEntryFk/.test(buildScript), "fnOS SQLite migrations must rebuild property_transactions when cashEntryId still references TxRecord.");
expect(/20260819_add_category_sort_order/.test(buildScript) && /addCategorySortOrder\(db\)/.test(buildScript), "fnOS SQLite migrations must add Category.sortOrder for existing databases.");
expect(/Category_householdId_type_parentId_sortOrder_idx/.test(buildScript), "fnOS SQLite Category.sortOrder migration must create the ordering index for existing databases.");
// Syntax-check the generated init-sqlite.cjs to catch template-literal quoting bugs
(function validateInitSqliteSyntax() {
  const startMarker = 'write(path.join(stageDir, "app", "server", "scripts", "init-sqlite.cjs"), `';
  const startIdx = buildScript.indexOf(startMarker);
  expect(startIdx !== -1, "fnOS build script must generate init-sqlite.cjs via a template literal.");
  if (startIdx === -1) return;
  const tplStart = startIdx + startMarker.length;
  let endIdx = -1;
  for (let i = tplStart; i < buildScript.length; i++) {
    if (buildScript[i] === "`" && buildScript[i + 1] === ")" && buildScript[i + 2] === ";") {
      let backslashes = 0;
      for (let j = i - 1; j >= 0 && buildScript[j] === "\\"; j--) backslashes++;
      if (backslashes % 2 === 0) { endIdx = i; break; }
    }
  }
  expect(endIdx !== -1, "fnOS build script init-sqlite.cjs template literal must be properly closed.");
  if (endIdx === -1) return;
  const rawTemplate = buildScript.substring(tplStart, endIdx);
  let generated;
  try {
    generated = eval("`" + rawTemplate + "`");
  } catch (e) {
    expect(false, "fnOS build script init-sqlite.cjs template literal must evaluate without error: " + e.message);
    return;
  }
  try {
    new Function(generated);
  } catch (e) {
    expect(false, "fnOS build script generated init-sqlite.cjs must pass JavaScript syntax check: " + e.message);
  }
})();

expect(/20260820_add_ai_model_api_mode/.test(buildScript) && /addColumnIfMissing\(db, "AiModel", "apiMode", "TEXT NOT NULL DEFAULT 'chat'"\)/.test(buildScript), "fnOS SQLite migrations must add AiModel.apiMode for existing databases.");
expect(/20260823_add_entry_origin/.test(buildScript) && /entryOrigin/.test(buildScript) && /TEXT NOT NULL DEFAULT 'manual'/.test(buildScript), "fnOS SQLite migrations must add transaction entryOrigin fields for existing databases.");
expect(/20260826_add_stock_latest_price_date/.test(buildScript) && /addColumnIfMissing\(db, "stock_holdings", "latestPriceDate", "DATETIME"\)/.test(buildScript), "fnOS SQLite migrations must add StockHolding.latestPriceDate for existing databases.");
expect(/20260828_add_fixed_asset_type/.test(buildScript) && /addColumnIfMissing\(db, "Account", "fixedAssetType", "TEXT"\)/.test(buildScript) && /addColumnIfMissing\(db, "property_assets", "assetType", "TEXT NOT NULL DEFAULT 'property'"\)/.test(buildScript), "fnOS SQLite migrations must add fixed asset type fields for existing databases.");
expect(/20260829_add_credit_card_billing_day/.test(buildScript) && /createCreditCardBillingDayTable\(db\)/.test(buildScript) && /CreditCardBillingDay_accountId_effectiveDate_key/.test(buildScript) && /CreditCardBillingDay/.test(buildScript) && /updatedAt/.test(buildScript), "fnOS SQLite migrations must create, index, and timestamp CreditCardBillingDay for existing databases.");
expect(/20260902_add_regular_invest_plan_name/.test(buildScript) && /addColumnIfMissing\(db, "RegularInvestPlan", "planName", "TEXT"\)/.test(buildScript), "fnOS SQLite migrations must add RegularInvestPlan.planName for existing databases.");
expect(/20260903_normalize_ewallet_institution_type/.test(buildScript) && /SET \\+"type\\+" = 'payment' WHERE \\+"type\\+" = 'ewallet'/.test(buildScript), "fnOS SQLite migrations must normalize legacy ewallet institutions to the payment type for existing databases.");
expect(/20260903_add_fund_profile_trading_calendar/.test(buildScript) && /addColumnIfMissing\(db, "FundProfile", "tradingCalendar", "TEXT"\)/.test(buildScript) && /jp_fund/.test(buildScript), "fnOS SQLite migrations must add FundProfile.tradingCalendar and Japan fund calendar support for existing databases.");
expect(/20260903_restore_fund_profile_company_code/.test(buildScript) && /addColumnIfMissing\(db, "FundProfile", "fundCompanyCode", "TEXT"\)/.test(buildScript), "fnOS SQLite migrations must restore FundProfile.fundCompanyCode for existing databases.");
expect(buildScript.includes('version: "20260903_z_repair_investment_business_sources"'), "fnOS SQLite migration set must recognize the Postgres-only investment source repair version, otherwise an upgraded device DB that recorded it fails the newer-schema guard and MMH refuses to start.");
expect(buildScript.includes('version: "20260905_add_property_mortgage_loan_account"'), "fnOS SQLite migration set must recognize the property-asset mortgage loan account version recorded by upgraded device databases.");
expect(/addColumnIfMissing\(db, "property_assets", "mortgageLoanAccountId", "TEXT"\)/.test(buildScript) && /property_assets_householdId_mortgageLoanAccountId_idx/.test(buildScript), "fnOS SQLite migrations must add property_assets.mortgageLoanAccountId and its index for existing databases.");
expect(/20260905_add_account_loan_type/.test(buildScript) && /addColumnIfMissing\(db, "Account", "loanType", "TEXT"\)/.test(buildScript) && /'consumer'/.test(buildScript), "fnOS SQLite migrations must add Account.loanType for existing databases.");
expect(/20260906_restore_counterparty_settlement_kind/.test(buildScript) && /counterparty-owned settlement accounts/.test(buildScript) && /counterpartyId IS NOT NULL AND institutionId IS NULL/.test(buildScript), "fnOS SQLite migrations must restore counterparty settlement accounts misclassified as loans.");
expect(/20260907_normalize_counterparty_settlement_accounts/.test(buildScript) && /WHERE kind = 'loan' AND counterpartyId IS NOT NULL/.test(buildScript) && /institutionId = NULL/.test(buildScript), "fnOS SQLite migrations must normalize all legacy counterparty loan accounts to settlement and clear institution links.");
expect(/20260909_add_billing_day_tx_period/.test(buildScript) && /addColumnIfMissing\(db, "Account", "billingDayTxPeriod", "TEXT NOT NULL DEFAULT 'current'"\)/.test(buildScript), "fnOS SQLite migrations must add Account.billingDayTxPeriod for existing databases.");
expect(/20260910_add_reimbursement_tables/.test(buildScript) && /CREATE TABLE IF NOT EXISTS "reimbursements"/.test(buildScript) && /CREATE TABLE IF NOT EXISTS "reimbursement_items"/.test(buildScript) && /reimbursement_items_txRecordId_key/.test(buildScript), "fnOS SQLite migrations must create reimbursement tables for existing databases.");
expect(/20260921_add_counterparty_reimbursable/.test(buildScript) && /addColumnIfMissing\(db, "Counterparty", "isReimbursable", "BOOLEAN NOT NULL DEFAULT 0"\)/.test(buildScript), "fnOS SQLite migrations must add Counterparty.isReimbursable for existing databases.");
expect(/20260921_add_reimbursement_attachments_and_trip_legs/.test(buildScript) && /addColumnIfMissing\(db, "reimbursements", "attachmentCount", "INTEGER"\)/.test(buildScript) && /addColumnIfMissing\(db, "reimbursement_items", "fromPlace", "TEXT"\)/.test(buildScript) && /addColumnIfMissing\(db, "reimbursement_items", "toPlace", "TEXT"\)/.test(buildScript) && /addColumnIfMissing\(db, "reimbursement_items", "vehicle", "TEXT"\)/.test(buildScript), "fnOS SQLite migrations must add reimbursement attachment and travel-leg fields for existing databases.");
expect(/20260921_add_reimbursement_kind_and_travel/.test(buildScript) && /addColumnIfMissing\(db, "reimbursements", "kind", "TEXT NOT NULL DEFAULT 'advance'"\)/.test(buildScript) && /addColumnIfMissing\(db, "reimbursement_items", "expenseItem", "TEXT"\)/.test(buildScript) && /rebuildReimbursementItemsNullableSources/.test(buildScript), "fnOS SQLite migrations must add reimbursement kind/travel fields and rebuild source columns as nullable without dropping rows.");
expect(/20260925_add_reimbursement_advance_account/.test(buildScript) && /addColumnIfMissing\(db, "reimbursements", "advanceAccountId", "TEXT"\)/.test(buildScript) && /reimbursements_householdId_advanceAccountId_status_idx/.test(buildScript) && /COUNT\(\*\) = COUNT\(ri\.advanceAccountId\)/.test(buildScript) && /COUNT\(DISTINCT ri\.advanceAccountId\) = 1/.test(buildScript), "fnOS SQLite migrations must add and index Reimbursement.advanceAccountId and backfill only when every item has the same non-null advance account.");
expect(/20260926_reimbursement_item_days/.test(buildScript) && /addColumnIfMissing\(db, "reimbursement_items", "days", "INTEGER"\)/.test(buildScript), "fnOS SQLite migrations must add ReimbursementItem.days for existing databases.");
expect(/20260926_reimbursement_settlement_note/.test(buildScript) && /addColumnIfMissing\(db, "reimbursement_settlements", "note", "TEXT"\)/.test(buildScript), "fnOS SQLite migrations must add ReimbursementSettlement.note for existing databases.");
expect(/20260927_add_reimbursement_settlement_fee/.test(buildScript) && /addColumnIfMissing\(db, "reimbursement_settlements", "feeAmount", "DECIMAL NOT NULL DEFAULT 0"\)/.test(buildScript), "fnOS SQLite migrations must add ReimbursementSettlement.feeAmount for existing databases.");
expect(/20260927_reimbursement_settlement_transactions/.test(buildScript) && /addColumnIfMissing\(db, "reimbursement_settlements", "balanceDiffMode", "TEXT NOT NULL DEFAULT 'loss'"\)/.test(buildScript) && /reimbursement_settlement_transactions/.test(buildScript), "fnOS SQLite migrations must add reimbursement settlement mode and transaction links for existing databases.");
expect(/20260910_add_deposit_maturity_action/.test(buildScript) && /addColumnIfMissing\(db, "transactions", "depositMaturityAction", "TEXT"\)/.test(buildScript) && /addColumnIfMissing\(db, "deposit_transactions", "maturityAction", "TEXT"\)/.test(buildScript), "fnOS SQLite migrations must add deposit maturity action fields for existing databases.");
expect(/20260911_add_deposit_interest_payout/.test(buildScript) && /addColumnIfMissing\(db, "transactions", "depositInterestPayoutFrequency", "TEXT"\)/.test(buildScript) && /addColumnIfMissing\(db, "deposit_transactions", "interestPayoutFrequency", "TEXT"\)/.test(buildScript), "fnOS SQLite migrations must add deposit interest payout frequency fields for existing databases.");
expect(/20260917_add_deposit_product_master/.test(buildScript) && /CREATE TABLE IF NOT EXISTS \\\\"DepositProduct/.test(buildScript) && /createDepositProductTables/.test(buildScript) && /backfillDepositProducts/.test(buildScript), "fnOS SQLite migrations must create household deposit product master data for existing databases.");
expect(/20260910_add_tx_original_currency_location/.test(buildScript) && /addColumnIfMissing\(db, "transactions", "originalCurrency", "TEXT"\)/.test(buildScript) && /addColumnIfMissing\(db, "transactions", "originalAmount", "DECIMAL"\)/.test(buildScript) && /addColumnIfMissing\(db, "transactions", "locationId", "TEXT"\)/.test(buildScript) && /addColumnIfMissing\(db, "transactions", "locationName", "TEXT"\)/.test(buildScript), "fnOS SQLite migrations must add transaction original-currency/location fields for existing databases.");
expect(/20260911_add_debt_agreement/.test(buildScript) && /CREATE TABLE IF NOT EXISTS "DebtAgreement"/.test(buildScript) && /DebtAgreement_entryId_key/.test(buildScript), "fnOS SQLite migrations must create the DebtAgreement table for existing databases.");
expect(/20260911_rekey_debt_agreement_to_account/.test(buildScript) && /rebuildDebtAgreementToAccount/.test(buildScript) && /DebtAgreement__account_fix/.test(buildScript) && /COALESCE\(t\./.test(buildScript) && /DebtAgreement_accountId_key/.test(buildScript), "fnOS SQLite migrations must rekey DebtAgreement to accountId without dropping existing rows (and tolerate a fresh-install table created by native-init).");
  expect(/20260922_add_account_balance_recomputed_at/.test(buildScript) && /addColumnIfMissing\(db, "Account", "balanceRecomputedAt", "DATETIME"\)/.test(buildScript), "fnOS SQLite migrations must add Account.balanceRecomputedAt for existing databases.");
  expect(
    /20261007_add_loan_category/.test(buildScript) &&
      /CREATE TABLE " \+ quoteIdent\("LoanCategory"\)/.test(buildScript) &&
      /INSERT OR IGNORE INTO "LoanCategory"/.test(buildScript) &&
      /"loanCategoryId" IS NULL/.test(buildScript) &&
      /addColumnIfMissing\(db, "Account", "loanCategoryId", "TEXT"\)/.test(buildScript),
    "fnOS SQLite migrations must create LoanCategory master data, seed the four built-in categories and map existing loan accounts (legacy liability rename must ship too).",
  );
  expect(
    /20261006_liability_terminology/.test(buildScript) &&
      /RENAME COLUMN/.test(buildScript) &&
      /"liabilityDirection"/.test(buildScript) &&
      /"principalAmount"/.test(buildScript) &&
      /SettlementAgreement/.test(buildScript) &&
      /SET type = 'lender' WHERE type = 'debt'/.test(buildScript),
    "fnOS SQLite migrations must rename debt* storage to liability semantics (columns, agreement table, source prefix, lender institution type) for existing databases.",
  );
  expect(
    /20261031_add_access_key_last_used_at/.test(buildScript) &&
      /addColumnIfMissing\(db, "AccessKey", "lastUsedAt", "DATETIME"\)/.test(buildScript),
    "fnOS SQLite migrations must add AccessKey.lastUsedAt for existing databases, otherwise the API-key list fails on a missing column after upgrade.",
  );
  expect(
    /20261102_add_bond_instrument_kind/.test(buildScript) &&
      /addColumnIfMissing\(db, "bond_transactions", "instrumentKind", "TEXT NOT NULL DEFAULT 'bond'"\)/.test(buildScript),
    "fnOS SQLite migrations must add bond_transactions.instrumentKind for existing databases, otherwise upgraded devices hide every existing bond and cannot open the reverse-repo view.",
  );
  expect(
    /20261103_add_wealth_product_type/.test(buildScript) &&
      /addColumnIfMissing\(db, "WealthProduct", "productType", "TEXT NOT NULL DEFAULT 'wealth'"\)/.test(buildScript) &&
      /UPDATE WealthProduct SET productType = \? WHERE productType = \?/.test(buildScript) &&
      /\.run\("advisor", "wealth", "advisor"\)/.test(buildScript),
    "fnOS SQLite migrations must add WealthProduct.productType and reclassify products already used by advisory accounts, otherwise upgraded devices lose the wealth/advisory split.",
  );
  expect(
    /20261103_repo_custom_products/.test(buildScript) &&
      /CREATE TABLE IF NOT EXISTS RepoProductCustom/.test(buildScript) &&
      /RepoProductCustom_householdId_code_key/.test(buildScript),
    "fnOS SQLite migrations must create RepoProductCustom (with its unique household+code index) for existing databases, otherwise upgraded devices throw 'no such table' when resolving a custom reverse-repo instrument.",
  );
for (const tableName of [
  "transactions",
  "fund_transactions",
  "stock_transactions",
  "insurance_transactions",
  "wealth_transactions",
  "deposit_transactions",
  "precious_metal_transactions",
  "property_transactions",
]) {
  expect(buildScript.includes(`"${tableName}"`), `fnOS SQLite entryOrigin migration must cover ${tableName}.`);
}
expect(/applyRuntimeMigrations\(db\)/.test(buildScript), "fnOS SQLite init must run runtime migrations for both fresh and existing databases.");
expect(nativeSchemaBackfillCalls.length >= 2, "fnOS SQLite init must backfill missing native-init.sql schema objects for both fresh and existing databases.");
expect(/applyRuntimeMigrations\(db\);\n\s+applyMissingSchemaObjectsFromInitSql\(db, sqlPath\);/.test(buildScript), "fnOS SQLite init must run schema-object backfill after explicit runtime migrations.");
expect(/SQLite database already initialized and migrated/.test(buildScript), "fnOS SQLite init must report that existing databases were migrated.");
expect(/buildRestoredCategoryBatches/.test(backupSource), "Backup restore must normalize category rows before writing them.");
expect(/record\.parentId === record\.id/.test(backupSource) && /!recordIds\.has\(record\.parentId \?\? ""\)/.test(backupSource), "Backup restore must drop self or missing category parent links before createMany.");
expect(/restoredCategoryNameById/.test(backupSource) && /categoryNameById/.test(backupSource), "Backup restore must keep restored category names aligned for transactions and statement rules.");
expect(/覆盖升级/.test(fnosReadme) && /upgrade_init/.test(fnosReadme), "fnOS README must document direct same-app overlay upgrades.");
expect(!/appcenter-cli uninstall/.test(fnosReadme), "fnOS README must not describe uninstall/install as the normal update path.");
expect(/覆盖升级/.test(fnosPackagePlan) && /appname=mmh/.test(fnosPackagePlan), "fnOS package plan must keep same-app overlay upgrade as the normal update path.");
expect(/process\.platform === "linux"/.test(buildScript), "fnOS release builds must be guarded to Linux/fnOS.");
expect(/resolve_data_dest/.test(buildScript), "fnOS start script must resolve a persistent fnOS data directory.");
expect(/TRIM_PKGVAR\/data/.test(buildScript), "fnOS start script must prefer TRIM_PKGVAR/data when TRIM_DATADEST is unavailable.");
expect(/@appdata\/"\$appname"/.test(buildScript), "fnOS start script fallback must use the fnOS appdata directory.");
expect(!/TRIM_DATADEST:-\$APP_DEST\/data/.test(buildScript), "fnOS start script must not fall back to the app install directory for SQLite data.");
expect(/DATABASE_URL="file:\$DATA_DEST\/mmh\.db"/.test(buildScript), "fnOS start script must store SQLite data under the resolved persistent data directory.");
expect(/SELECT name FROM sqlite_master WHERE type = 'table'/.test(buildScript), "fnOS SQLite init must check for existing user tables before applying the initial schema.");
expect(/if \(!existing\)/.test(buildScript), "fnOS SQLite init must skip schema creation when an existing database is present.");
expect(/export MMH_DEPLOY_TARGET=fnos/.test(buildScript), "fnOS start script must mark the deployment target as fnos.");
expect(/manifestPlatform/.test(buildScript) && /manifestArch/.test(buildScript), "fnOS manifest must be generated from the target architecture.");
expect(/assetSuffix/.test(buildScript), "fnOS package outputs must include architecture-specific asset names.");
expect(/fnos-v\$\{version\}-\$\{target\.assetSuffix\}/.test(buildScript), "fnOS release asset names must include fnOS, package version, and architecture.");
expect(!/`\$\{appName\}-\$\{target\.assetSuffix\}\.fpk`/.test(buildScript), "fnOS release must not publish unversioned architecture-only .fpk aliases.");
expect(!/legacyAlias/.test(buildScript), "fnOS release must not publish a third legacy mmh.fpk alias.");
expect(!/wizard_system_password/.test(buildScript), "fnOS package must not ask for a separate system password.");
expect(/MMH_SYSTEM_PASSWORD/.test(buildScript), "fnOS start script must export MMH_SYSTEM_PASSWORD.");
expect(/mmh-system-password\.txt/.test(buildScript), "fnOS start script must persist generated system passwords in app data.");
expect(/install_callback/.test(buildScript) && /write_env_file/.test(buildScript), "fnOS lifecycle callbacks must persist package runtime settings.");
expect(/"run-as": "package"/.test(buildScript), "fnOS lifecycle scripts must run as the mmh package user.");
expect(buildScript.includes(`service_port=\${fnosDefaultPort}`) && !/service_port=7777/.test(buildScript), "fnOS manifest must take service_port from fnosDefaultPort instead of hardcoding a number, so the wizard, manifest and script fallbacks can never drift apart.");
expect(
  buildScript.includes('MMH_LOCAL_TCP_PORT="\\${MMH_LOCAL_TCP_PORT:-\\${PORT:-') && !/MMH_LOCAL_TCP_PORT:-7777/.test(buildScript),
  "fnOS cmd/main must default MMH_LOCAL_TCP_PORT to PORT: a hardcoded port keeps the gateway listening on it no matter which service port the user picks, so moving the port would never actually free the old one.",
);
expect(
  buildScript.includes('MMH_LOCAL_TCP_HOST="\\${MMH_LOCAL_TCP_HOST:-127.0.0.1}"') && !/MMH_LOCAL_TCP_HOST:-0\.0\.0\.0/.test(buildScript),
  "fnOS cmd/main must default MMH_LOCAL_TCP_HOST to 127.0.0.1: the fnOS app-center review (v0.1.94 rejection) forbids a unified-gateway app from binding a TCP port on all interfaces; direct LAN access requires an explicit MMH_LOCAL_TCP_HOST=0.0.0.0 opt-in.",
);
expect(
  fs.readFileSync(path.join(root, "scripts", "fnos", "mmh-unix-server.cjs"), "utf8").includes('process.env.MMH_LOCAL_TCP_HOST || "127.0.0.1"'),
  "fnOS launcher (mmh-unix-server.cjs) must fall back to 127.0.0.1 for the local TCP compatibility port when MMH_LOCAL_TCP_HOST is unset.",
);
expect(
  buildScript.includes('MMH_LOCAL_TCP_HOST=\\${lan_host}') && buildScript.includes("read_env_value MMH_LOCAL_TCP_HOST"),
  "fnOS write_env_file must persist MMH_LOCAL_TCP_HOST (explicit App Center choice first, existing env second): otherwise saving any other setting resets LAN clients to loopback-only.",
);
expect(
  buildScript.includes('MMH_LOCAL_TCP_HOST=\\${local_tcp_host}') && buildScript.includes('export MMH_LOCAL_TCP_HOST="$local_tcp_host"'),
  "fnOS cmd/main must read back and rewrite MMH_LOCAL_TCP_HOST in ensure_runtime_settings: it rewrites mmh.env on every start, so an unlisted key would be erased on restart.",
);
expect(
  buildScript.includes('field: "wizard_lan_bind"') && buildScript.includes("NEW_LAN_HOST") && buildScript.includes('"$NEW_LAN_HOST"'),
  "fnOS App Center settings must expose the 监听方式 switch (wizard/config wizard_lan_bind) and pass it through config_callback into write_env_file, so MCP/API clients can opt into LAN access without editing mmh.env.",
);
expect(
  /version_lt/.test(buildScript) && buildScript.includes('"0.1.95"') && buildScript.includes(".lan-direct-inherit"),
  "fnOS upgrade_init must record a LAN-direct inheritance marker for installs older than 0.1.95 (which were exposed on 0.0.0.0), so an upgrade does not silently cut off existing MCP/API/LAN clients.",
);
expect(
  buildScript.includes('inherit_file="\\${pkgvar}/.lan-direct-inherit"') && buildScript.includes('if [ -z "$lan_host" ] && [ -f "$inherit_file" ]'),
  "fnOS write_env_file must consume the inheritance marker (0.0.0.0) and delete it, while fresh installs and explicit choices keep the loopback default.",
);
expect(/checkport=true/.test(buildScript), "fnOS manifest must enable service-port checking.");
expect(/gatewayPrefix:\s*"\/app\/mmh"/.test(buildScript) && /gatewaySocket:\s*"app\.sock"/.test(buildScript) && /type:\s*"url"/.test(buildScript), "fnOS entry must register the unified-gateway URL /app/mmh on the app.sock socket.");
expect(/url:\s*"\/app\/mmh"/.test(buildScript), "fnOS entry must open the unified-gateway root path /app/mmh.");
expect(!/restart_start_as_package_user/.test(buildScript) && !/runuser -u mmh/.test(buildScript) && !/su mmh/.test(buildScript), "fnOS package start must not use a root-to-package-user downgrade path.");
expect((/HOSTNAME=0\.0\.0\.0/.test(buildScript) && /server\.js/.test(buildScript)) || /mmh-unix-server\.cjs/.test(buildScript), "fnOS package start must launch the Next server (server.js) or the unified-gateway socket entrypoint (mmh-unix-server.cjs).");
expect(/mmh-unix-server\.cjs/.test(buildScript) && /MMH_GATEWAY_SOCKET_PATH/.test(buildScript) && /MMH_LOCAL_TCP_PORT/.test(buildScript) && /gatewaySocket/.test(buildScript) && /gatewayPrefix/.test(buildScript), "fnOS package must include the unified-gateway and Unix-socket startup path with a local TCP port for direct access.");
expect(/makeFnosPackageEntriesReadable/.test(buildScript), "fnOS package build must normalize entry permissions before packaging.");
expect(/MMH_SESSION_SECRET/.test(buildScript) && /mmh-session-secret\.txt/.test(buildScript), "fnOS start script must persist a strong session secret for signed login cookies.");
expect(/resolve_session_secret/.test(buildScript) && /generate_session_secret/.test(buildScript), "fnOS lifecycle settings must generate and reuse a strong signed-session secret.");
expect(/MMH_SESSION_SECRET=\\?\$\{session_secret\}/.test(buildScript), "fnOS lifecycle settings must write MMH_SESSION_SECRET into mmh.env for production login cookies.");
expect(
  /MMH_NODE_MAX_OLD_SPACE_MB/.test(buildScript) &&
    /apply_node_memory_limit/.test(buildScript) &&
    /recommended_node_old_space_mb/.test(buildScript) &&
    /detect_runtime_memory_limit_mb/.test(buildScript) &&
    /MMH_NODE_MAX_OLD_SPACE_MB="\\\$\{MMH_NODE_MAX_OLD_SPACE_MB:-auto\}"/.test(buildScript) &&
    /--max-old-space-size=\$MMH_NODE_MAX_OLD_SPACE_MB/.test(buildScript),
  "fnOS start script must apply the Node old-space guardrail before launching the server.",
);
expect(/@appcenter\/"\$appname"/.test(buildScript), "fnOS start script must be able to rediscover the appcenter install directory when TRIM_APPDEST is unavailable.");
expect(/verifySensitiveOperationPassword/.test(authVerifyRoute) && /getCurrentUser/.test(authVerifyRoute) && /isAdmin/.test(authVerifyRoute), "Sensitive operation verification must require the current admin user and check that user's own password.");
expect(!/process\.env\.(POSTGRES_PASSWORD|MMH_SYSTEM_PASSWORD)/.test(authVerifyRoute), "Sensitive operation verification must not rely on deployment database passwords.");
expect(/FNOS_MANUAL_FPK/.test(buildScript), "fnOS package build should keep an explicit manual test FPK mode.");
expect(/schema\.native\.prisma/.test(appBuildScript), "fnOS app build must generate and build against the SQLite schema.");
expect(/MMH_DEPLOY_TARGET/.test(systemUpdateRoute + systemUpdateService), "System update API must detect fnOS by MMH_DEPLOY_TARGET.");
expect(/!existsSync\(join\(projectRoot, "\.git"\)\)/.test(systemUpdateRoute), "System update API must not run git commands in package-managed runtimes without a .git directory.");
expect(/isFnos/.test(systemUpdateRoute), "System update API must return an explicit isFnos flag.");
expect(/remoteVersion/.test(systemUpdateRoute), "System update API must return the remote app version for update display.");
expect(/飞牛版请通过飞牛应用中心更新 MMH 应用包/.test(systemUpdateRoute), "System update API must reject in-app updates for fnOS.");
expect(/packageManaged \? t\("settings\.systemUpdate\.versionInfo"\)/.test(systemUpdatePage), "System update page must label package-managed details as version information.");
// 0.1.88 起本版说明从「版本信息」正文移进「历史更新」页签：数据由
// scripts/gen-release-history.cjs 在构建期从各 tag 的 package.json 抽出并写进
// src/lib/release-notes-history.ts，包内用户不联网也能看到多行正文 —— 这比从
// API 取 mmhFnosManifestChangelog（单行）更符合 fnOS/群晖这类无 .git 的运行形态。
expect(
  /function ReleaseNotesText/.test(systemUpdatePage)
    && /<ReleaseNotesText value=\{body\}/.test(systemUpdatePage)
    && /@\/lib\/release-notes-history/.test(systemUpdatePage),
  "System update page must render the release notes as structured multi-line text from the bundled history module instead of collapsing them into one paragraph.",
);
expect(
  /const noteKey: "zh-CN" \| "en-US" = language === "en-US"/.test(systemUpdatePage)
    && /entry\.notes\[noteKey\] \|\| entry\.notes\["zh-CN"\]/.test(systemUpdatePage),
  "The history panel must pick the notes by the current UI language and fall back to the canonical zh-CN body; the shared one-line mmhFnosManifestChangelog is only the last resort, because a single-line note renders as one unbroken block.",
);
expect(
  /\{activeTab === "history" \? \(\s*<ReleaseHistoryPanel/.test(systemUpdatePage)
    && !/packageManaged && (RELEASE_HISTORY|ReleaseHistoryPanel)/.test(systemUpdatePage),
  "Release notes must be reachable on every deployment form, not only package-managed ones.",
);
expect(/getPackageReleaseNotesI18n/.test(systemUpdateRoute), "System update API must return the optional per-language release notes alongside the Chinese ones.");
expect(
  /getPackageReleaseNotes/.test(systemUpdateRoute) && /mmhFnosManifestChangelog/.test(systemUpdateRoute),
  "System update API must show the shared mmhFnosManifestChangelog in the in-app 本版说明 instead of the long GitHub Release body (mmhReleaseNotes stays only as a fallback for older packages).",
);
expect(/readLocalPackageJson/.test(systemUpdateRoute + systemUpdateService) && /process\.argv\[1\]/.test(systemUpdateService), "System update API must fall back to the entry script directory when process.cwd() is not the app root (Synology starts the bundled server one level above app/server).");
expect(/githubProjectUrl/.test(systemUpdatePage) && /systemUpdate\.githubHome/.test(systemUpdatePage), "System update page must expose the GitHub project link for fnOS users.");
// 共用更新说明的结尾是「完整说明见 GitHub Release v<ver>」，所以这行链接四个部署形态都要有；
// 不能只在 packageManaged 下渲染（Docker / 独立同样需要入口）——标签行必须是普通 div，不是三元。
expect(
  /<div className="text-slate-500">\{t\("settings\.systemUpdate\.projectUrl"\)\}<\/div>/.test(systemUpdatePage)
    && !/\{packageManaged \?[\s\S]{0,200}systemUpdate\.currentRelease/.test(systemUpdatePage),
  "System update page must show the project / release links on every deployment form, not only package-managed ones.",
);
expect(/availableVersionText/.test(systemUpdatePage) && /systemUpdate\.availableVersion/.test(systemUpdatePage), "System update page must show the available app version beside the update commit.");
expect(/systemUpdate\.fnosManagedInfo/.test(systemUpdatePage) && /systemUpdate\.managedByFnos/.test(systemUpdatePage), "System update page must guide fnOS users to update with the architecture-matched FPK.");
expect(!/docker-project/.test(buildScript), "fnOS package build must not declare Docker resources.");
expect(/better-sqlite3/.test(buildScript), "fnOS package build must explicitly include the SQLite native runtime dependency.");
expect(/copyFnosPublicAssets/.test(buildScript), "fnOS package build must copy only whitelisted runtime public assets.");
expect(!/copyDir\(publicDir/.test(buildScript), "fnOS package build must not copy the whole public directory.");
expect(standaloneCopyIndex >= 0 && standaloneCopyIndex < standaloneEnvScrubIndex && standaloneEnvScrubIndex < publicAssetCopyIndex, "fnOS package build must scrub standalone env files before public asset copying can fail.");
expect(/release:\s*\n\s*types:\s*\[published\]/.test(fnosReleaseWorkflow), "fnOS workflow should run when a GitHub Release is published.");
expect(/npm ci/.test(fnosReleaseWorkflow), "fnOS workflow should install Linux native dependencies.");
expect(/FNOS_NODE_TARBALL/.test(fnosReleaseWorkflow), "fnOS workflow should provide a Linux Node runtime tarball.");
expect(/npm run build:fnos:app/.test(fnosReleaseWorkflow), "fnOS workflow should build the Linux SQLite standalone app.");
expect(/npm run build:fnos/.test(fnosReleaseWorkflow), "fnOS workflow should build the formal .fpk package.");
expect(!/existing-fpk/.test(fnosReleaseWorkflow), "fnOS workflow must rebuild release packages instead of skipping when an old .fpk asset already exists.");
expect(/overwrite_files:\s*true/.test(fnosReleaseWorkflow), "fnOS workflow must overwrite existing Release .fpk assets with the newly built package.");
expect(/Verify built fnOS FPK/.test(fnosReleaseWorkflow) && /npm run check:fnos/.test(fnosReleaseWorkflow), "fnOS workflow must verify the built .fpk before upload.");
const releaseUploadStep = (fnosReleaseWorkflow.split("Upload fnOS FPK to GitHub Release")[1] || "").split("- name:")[0];
expect(/release-artifacts\/fnos\/mmh-fnos-v\*[^\n]*\.fpk/.test(releaseUploadStep), "fnOS workflow should upload .fpk files.");
// 2026-11-18 用户裁定：公开 Release 只发布 nodejsless（external-node）变体。
// 这条断言的方向与 2026-11-14 版相反——那时「不得 gate 到 bundled」是为了两变体都上线，
// 现在 bundled 明确不许进 Release（它只是手动兜底），所以上传步骤必须显式 gate 到
// external-node，否则一次 dispatch 之后的 release 事件会把 64MB 的 bundled 也挂上去。
expect(/github\.event_name == 'release' && matrix\.package_variant == 'external-node'/.test(releaseUploadStep), "fnOS Release upload must gate to external-node only: since 2026-11-18 bundled is a manual-only fallback and must never become a release asset.");
expect(!/matrix\.package_variant == 'bundled'/.test(releaseUploadStep), "fnOS Release upload must not reference the bundled variant at all.");
expect(/matrix\.package_variant == 'external-node' && '-external-node' \|\| ''/.test(releaseUploadStep), "fnOS Release upload must suffix the external-node variant filename, otherwise the two variants clobber each other on the Release.");
// 构建矩阵本身：release 事件只跑 external-node；bundled 必须留着手动入口（dispatch 选 bundled/all）。
// 注意矩阵是前置 job 算出来的——`jobs.<id>.if` 引用 `matrix` 会被 GitHub 拒绝
// （Unrecognized named-value: 'matrix'，2026-11-18 实测 dispatch 422），
// 所以只能断言 prepare 的解析逻辑 + build-fpk 的 fromJSON 取矩阵。
expect(/matrix:\s*\$\{\{\s*fromJSON\(needs\.prepare\.outputs\.matrix\)\s*\}\}/.test(fnosReleaseWorkflow), "fnOS build matrix must come from the prepare job output (job-level `if` cannot read `matrix`).");
expect(/variant="external-node"/.test(fnosReleaseWorkflow) && /if \[ "\$EVENT" = "release" \]/.test(fnosReleaseWorkflow), "fnOS prepare job must force external-node on release events.");
expect(/select\(\.package_variant == "external-node"\)/.test(fnosReleaseWorkflow) && /select\(\.package_variant == "bundled"\)/.test(fnosReleaseWorkflow), "fnOS prepare job must keep both variants selectable so bundled stays a manual fallback.");
expect(/all\) matrix=\$\(echo "\$legs" \| jq -c '\{include: \.\}'\)/.test(fnosReleaseWorkflow), "fnOS prepare job must expand to all legs when package_variant=all.");
expect(/package_variant:[\s\S]{0,400}?default:\s*"external-node"/.test(fnosReleaseWorkflow), "fnOS workflow_dispatch must default package_variant to external-node.");
expect(/target_arch/.test(fnosReleaseWorkflow) && /arm64/.test(fnosReleaseWorkflow), "fnOS release workflow must build both x86 and arm64 packages.");
expect(/linux-\$\{FNPACK_ARCH\}/.test(fnosReleaseWorkflow), "fnOS release workflow must download fnpack for the current runner architecture.");
expect(/linux-\$\{NODE_ARCH\}/.test(fnosReleaseWorkflow), "fnOS release workflow must download the Node runtime for the package architecture.");
expect(/target_arch/.test(fnosStageWorkflow) && /arm64/.test(fnosStageWorkflow), "fnOS stage workflow must build both x86 and arm64 package sources.");
expect(!/path:\s*release-artifacts\/fnos\/\*-fpk-source\.tgz/.test(fnosReleaseWorkflow), "fnOS release workflow must not upload stage-only .tgz files.");
expect(/fnpack was not found/.test(fnosReleaseWorkflow), "fnOS workflow should fail clearly when fnpack is unavailable.");
expect(!/mmh-native\.fpk/.test(fnosReleaseWorkflow), "fnOS workflow must not publish a second mmh-native.fpk package.");
expect(!/0\.1\.0-fnos/.test(fnosReleaseWorkflow), "fnOS release workflow must not default to the old 0.1.0-fnos package version.");
expect(!/0\.1\.0-fnos/.test(fnosStageWorkflow), "fnOS stage workflow must not default to the old 0.1.0-fnos package version.");
expect(/default:\s*""/.test(fnosReleaseWorkflow), "fnOS release workflow should let package.json own the default package version.");
expect(/default:\s*""/.test(fnosStageWorkflow), "fnOS stage workflow should let package.json own the default package version.");
expect(/"platform"\s*:\s*"x86"/.test(repositoryExample), "fnOS repository example must keep x86 as the legacy default platform.");
expect(/"platforms"\s*:\s*\[\s*"x86"\s*,\s*"arm"\s*\]/.test(repositoryExample), "fnOS repository example must list x86 and arm platforms.");
expect(/"download_urls"/.test(repositoryExample) && /"x86_64"/.test(repositoryExample) && /"arm64"/.test(repositoryExample), "fnOS repository example must include exactly the x86_64 and arm64 download_urls.");
expect(!/"x86"\s*:/.test(repositoryExample), "fnOS repository example must not include a third x86 alias download URL.");
expect(/"platform"\s*:\s*"x86"/.test(repositoryApiApps), "fnOS repository api/apps must keep x86 as the legacy default platform.");
expect(/"platforms"\s*:\s*\[\s*"x86"\s*,\s*"arm"\s*\]/.test(repositoryApiApps), "fnOS repository api/apps must list x86 and arm platforms.");
expect(/"download_urls"/.test(repositoryApiApps) && /"x86_64"/.test(repositoryApiApps) && /"arm64"/.test(repositoryApiApps), "fnOS repository api/apps must include exactly the x86_64 and arm64 download_urls.");
expect(!/"x86"\s*:/.test(repositoryApiApps), "fnOS repository api/apps must not include a third x86 alias download URL.");

function assertManifestChangelogReadable(manifestText, label) {
  const match = String(manifestText || "").match(/^changelog\s*=\s*(.*)$/m);
  expect(!!match, `${label} manifest must include a changelog for the App Center version notes.`);
  const value = match ? match[1].trim() : "";
  expect(value.length > 0, `${label} manifest changelog must not be empty.`);
  expect(
    !value.includes("##") && !value.includes("**") && !value.includes("- "),
    `${label} manifest changelog must be short plain text without Markdown markers; the fnOS App Center renders it as one line.`
  );
  expect(value.length <= 600, `${label} manifest changelog must stay short (<= 600 chars); full notes belong in the GitHub Release.`);
}

if (fs.existsSync(stageDir)) {
  const stageManifest = read(path.join(stageDir, "manifest"));
  const stagePrivilege = read(path.join(stageDir, "config", "privilege"));
  const stageMainScript = read(path.join(stageDir, "cmd", "main"));
  const stageApplySettingsScript = read(path.join(stageDir, "cmd", "apply-settings"));
  expect(new RegExp(`arch\\s*=\\s*${verifyTarget.manifestArch}`).test(stageManifest), `fnOS ${verifyTarget.id} stage manifest must declare arch=${verifyTarget.manifestArch}.`);
  expect(new RegExp(`platform\\s*=\\s*${verifyTarget.manifestPlatform}`).test(stageManifest), `fnOS ${verifyTarget.id} stage manifest must declare platform=${verifyTarget.manifestPlatform}.`);
  expect(new RegExp(`^service_port=${fnosDefaultPort}$`, "m").test(stageManifest), `fnOS ${verifyTarget.id} stage manifest must declare service_port=${fnosDefaultPort}.`);
  expect(/^checkport=true$/m.test(stageManifest), `fnOS ${verifyTarget.id} stage manifest must enable service-port checking.`);
  expect(/^os_min_version=1\.1\.3100$/m.test(stageManifest), `fnOS ${verifyTarget.id} stage manifest must require fnOS 1.1.3100 or newer (unified gateway requirement).`);
  assertManifestChangelogReadable(stageManifest, `fnOS ${verifyTarget.id} stage`);
  expect(/"defaults"/.test(stagePrivilege) && /"run-as"\s*:\s*"package"/.test(stagePrivilege), `fnOS ${verifyTarget.id} stage privilege must run lifecycle callbacks as the package user.`);
  expect(/"username"\s*:\s*"mmh"/.test(stagePrivilege) && /"groupname"\s*:\s*"mmh"/.test(stagePrivilege), `fnOS ${verifyTarget.id} stage privilege must still declare the mmh package user and group.`);
  expect(!/restart_start_as_package_user/.test(stageMainScript) && !/runuser -u mmh/.test(stageMainScript) && !/su mmh/.test(stageMainScript), `fnOS ${verifyTarget.id} stage cmd/main must not use a root-to-package-user downgrade path.`);
  expect((/HOSTNAME=0\.0\.0\.0/.test(stageMainScript) && /server\.js/.test(stageMainScript)) || /mmh-unix-server\.cjs/.test(stageMainScript), `fnOS ${verifyTarget.id} stage cmd/main must launch the Next server or the unified-gateway socket entrypoint.`);
  if (verifyExternalNode) {
    expect(/resolve_node_bin/.test(stageMainScript) && /better-sqlite3/.test(stageMainScript) && /Node\.js 22/.test(stageMainScript), `fnOS ${verifyTarget.id} external-node stage must resolve Node.js 22 and verify the SQLite native module.`);
    expect(/nodejs_v22/.test(stageMainScript), `fnOS ${verifyTarget.id} external-node stage must search the FN Depot Node.js v22 package paths.`);
    // `cmd/apply-settings` is a sourced function library, not a lifecycle hook: it
    // defines write_env_file and therefore owns MMH_NODE_BIN. The App Center
    // settings field `wizard_node_bin` is consumed by the hooks that source it and
    // then call write_env_file — install/upgrade_callback and config_callback —
    // so it must never be asserted against apply-settings itself.
    const stageConfigCallbackScript = read(path.join(stageDir, "cmd", "config_callback"));
    const stageWizardConfig = read(path.join(stageDir, "wizard", "config"));
    expect(
      /MMH_NODE_BIN/.test(stageApplySettingsScript) &&
        /wizard_node_bin/.test(stageConfigCallbackScript) &&
        /wizard_node_bin/.test(stageWizardConfig),
      `fnOS ${verifyTarget.id} external-node stage must expose wizard_node_bin in wizard/config and persist it from cmd/config_callback into mmh.env (MMH_NODE_BIN).`
    );
  }
  expect(/mmh-unix-server\.cjs/.test(stageMainScript) && /MMH_GATEWAY_SOCKET_PATH/.test(stageMainScript) && /MMH_LOCAL_TCP_PORT/.test(stageMainScript), `fnOS ${verifyTarget.id} stage cmd/main must launch the unified-gateway socket entrypoint with a local TCP port.`);
  const stageUiConfigPath = path.join(stageDir, "app", "ui", "config");
  const stageAppArchive = path.join(stageDir, "app.tgz");
  let stageUiConfigText = "";
  if (fs.existsSync(stageUiConfigPath)) {
    stageUiConfigText = fs.readFileSync(stageUiConfigPath, "utf8");
  } else if (fs.existsSync(stageAppArchive)) {
    for (const archiveEntry of ["ui/config", "./ui/config"]) {
      const stageUiConfigResult = spawnSync("tar", ["-xzOf", stageAppArchive, archiveEntry], {
        cwd: root,
        encoding: "utf8",
        shell: false,
        maxBuffer: 1024 * 1024,
      });
      if (stageUiConfigResult.status === 0) {
        stageUiConfigText = stageUiConfigResult.stdout;
        break;
      }
    }
    if (!stageUiConfigText) {
      failures.push(`Could not read ui/config from ${path.relative(root, stageAppArchive)}.`);
    }
  } else {
    expect(false, `fnOS ${verifyTarget.id} stage app/ui/config must exist in the staged app or app.tgz.`);
  }
  if (stageUiConfigText) {
    const stageUiConfig = JSON.parse(stageUiConfigText);
    const entry = stageUiConfig[".url"]["mmh.Application"];
    expect(entry?.gatewayPrefix === "/app/mmh" && entry?.gatewaySocket === "app.sock" && entry?.url === "/app/mmh", `fnOS ${verifyTarget.id} stage app/ui/config must register the unified-gateway entry /app/mmh on app.sock.`);
  }
  // Cross-channel base-path contract. Next inlines basePath into the build
  // output, so the gateway's declared gatewayPrefix and the baked value are two
  // halves of ONE contract: when they drift apart every gateway request
  // resolves to an unknown route (a bare 404) while asset URLs still look
  // plausible enough that nobody suspects the prefix. Asserting the pair here
  // means a mismatch fails packaging instead of shipping as a broken app. No
  // server layer is allowed to "repair" a bad URL: every URL leaves exactly
  // once through withBasePath() (see src/lib/base-path.ts).
  const FNOS_BASE_PATH = "/app/mmh";
  const stageNextServerFiles = path.join(stageDir, "app", "server", ".next", "required-server-files.json");
  expect(
    fs.existsSync(stageNextServerFiles),
    `fnOS ${verifyTarget.id} stage must ship Next's required-server-files.json; it is the source of truth for the baked basePath.`,
  );
  if (fs.existsSync(stageNextServerFiles)) {
    const stageNextConfig = JSON.parse(fs.readFileSync(stageNextServerFiles, "utf8"))?.config ?? {};
    expect(
      stageNextConfig.basePath === FNOS_BASE_PATH,
      `fnOS ${verifyTarget.id} build must bake basePath "${FNOS_BASE_PATH}" to match the gateway prefix (found "${stageNextConfig.basePath ?? ""}").`,
    );
  }
  // A doubled prefix in a shipped manifest or hand-written asset URL is a
  // construction bug, never a runtime condition to tolerate, so it has to fail
  // packaging rather than be silently rewritten on the server.
  const doubledPrefix = `${FNOS_BASE_PATH}${FNOS_BASE_PATH}`;
  for (const candidate of [
    path.join(stageDir, "app", "server", ".next", "server", "app", "manifest.webmanifest.body"),
    path.join(stageDir, "app", "server", "public", "sw.js"),
  ]) {
    if (!fs.existsSync(candidate)) continue;
    expect(
      !fs.readFileSync(candidate, "utf8").includes(doubledPrefix),
      `fnOS ${verifyTarget.id} stage ${path.relative(stageDir, candidate)} must not contain the doubled prefix ${doubledPrefix}; URLs are built once by withBasePath().`,
    );
  }
  expect(/@appcenter\/"\$appname"/.test(stageMainScript), `fnOS ${verifyTarget.id} stage cmd/main must rediscover the appcenter install directory without TRIM_APPDEST.`);
  expect(/MMH_SESSION_SECRET/.test(stageMainScript) && /mmh-session-secret\.txt/.test(stageMainScript), `fnOS ${verifyTarget.id} stage cmd/main must export and persist MMH_SESSION_SECRET.`);
  expect(
    /MMH_NODE_MAX_OLD_SPACE_MB/.test(stageMainScript) &&
      /apply_node_memory_limit/.test(stageMainScript) &&
      /recommended_node_old_space_mb/.test(stageMainScript) &&
      /detect_runtime_memory_limit_mb/.test(stageMainScript) &&
      /MMH_NODE_MAX_OLD_SPACE_MB="\$\{MMH_NODE_MAX_OLD_SPACE_MB:-auto\}"/.test(stageMainScript),
    `fnOS ${verifyTarget.id} stage cmd/main must apply the Node old-space guardrail.`,
  );
  expect(/resolve_session_secret/.test(stageApplySettingsScript) && /MMH_SESSION_SECRET=\$\{session_secret\}/.test(stageApplySettingsScript), `fnOS ${verifyTarget.id} stage cmd/apply-settings must persist MMH_SESSION_SECRET into mmh.env.`);
  expect(/MMH_NODE_MAX_OLD_SPACE_MB=\$\{node_max_old_space\}/.test(stageApplySettingsScript), `fnOS ${verifyTarget.id} stage cmd/apply-settings must persist the Node old-space guardrail.`);
  expect(!fs.existsSync(path.join(stageDir, "wizard", "install")), `fnOS ${verifyTarget.id} stage must not include wizard/install; the FN soft-store client parses it and would block silent updates on user input.`);
  expect(fs.existsSync(path.join(stageDir, "wizard", "config")), `fnOS ${verifyTarget.id} stage must include wizard/config so the service port remains editable.`);
  const stageConfigWizardPath = path.join(stageDir, "wizard", "config");
  if (fs.existsSync(stageConfigWizardPath)) {
    const stageConfigWizard = read(stageConfigWizardPath);
    expect(
      stageConfigWizard.includes("默认值是 7777") && !stageConfigWizard.includes("7788"),
      `fnOS ${verifyTarget.id} stage wizard/config must advertise 7777 as the default service port; a 7788 default contradicts Docker/desktop and the probe-forward rule.`,
    );
  }
  const stageUninstallWizardPath = path.join(stageDir, "wizard", "uninstall");
  expect(fs.existsSync(stageUninstallWizardPath), `fnOS ${verifyTarget.id} stage must include wizard/uninstall so manual uninstalls offer a keep/delete-data choice.`);
  if (fs.existsSync(stageUninstallWizardPath)) {
    const stageUninstallWizard = JSON.parse(fs.readFileSync(stageUninstallWizardPath, "utf8"));
    expect(JSON.stringify(stageUninstallWizard).includes("wizard_delete_data") && JSON.stringify(stageUninstallWizard).includes('"initValue":"false"'), `fnOS ${verifyTarget.id} stage wizard/uninstall must define wizard_delete_data defaulting to false (keep user data).`);
    expect(JSON.stringify(stageUninstallWizard).includes("保留用户数据") && JSON.stringify(stageUninstallWizard).includes("删除用户数据"), `fnOS ${verifyTarget.id} stage wizard/uninstall must offer both keep and delete user-data options.`);
  }
  for (const envFile of [".env", ".env.local", ".env.production", ".env.development"]) {
    expect(!fs.existsSync(path.join(stageDir, "app", "server", envFile)), `fnOS stage must not include ${envFile}.`);
  }
  expectPngSize(path.join(stageDir, "ICON.PNG"), 64);
  expectPngSize(path.join(stageDir, "ICON_256.PNG"), 256);
  if (fs.existsSync(path.join(stageDir, "app"))) {
    expectPngSize(path.join(stageDir, "app", "ui", "images", "icon_64.png"), 64);
    expectPngSize(path.join(stageDir, "app", "ui", "images", "icon_256.png"), 256);
  }
  const publicDir = path.join(stageDir, "app", "server", "public");
  if (fs.existsSync(publicDir)) expectFnosPublicFiles(listFilesRelative(publicDir), "fnOS stage public");
}

const builtFpk = path.join(root, "release-artifacts", "fnos", verifyTarget.builtFpkName);
if (process.env.FNOS_VERIFY_BUILT_FPK === "1") {
  expect(fs.existsSync(builtFpk), `Built fnOS ${verifyTarget.id} .fpk must exist before upload.`);
  const manifest = readTarEntry(builtFpk, "manifest");
  const privilege = readTarEntry(builtFpk, "config/privilege");
  const mainScript = readTarEntry(builtFpk, "cmd/main");
  const applySettingsScript = readTarEntry(builtFpk, "cmd/apply-settings");
  const uiConfig = JSON.parse(readAppTarEntry(builtFpk, "ui/config"));
  expect(/version\s*=/.test(manifest), "Built fnOS .fpk manifest must include a version.");
  expect(new RegExp(`platform\\s*=\\s*${verifyTarget.manifestPlatform}`).test(manifest), `Built fnOS .fpk manifest must declare platform=${verifyTarget.manifestPlatform}.`);
  expect(new RegExp(`^arch\\s*=\\s*${verifyTarget.manifestArch}$`, "m").test(manifest), `Built fnOS .fpk manifest must declare arch=${verifyTarget.manifestArch}.`);
  expect(new RegExp(`^service_port\\s*=\\s*${fnosDefaultPort}$`, "m").test(manifest), `Built fnOS .fpk manifest must declare service_port=${fnosDefaultPort}.`);
  expect(/^checkport\s*=\s*true$/m.test(manifest), "Built fnOS .fpk manifest must enable service-port checking.");
  expect(/^os_min_version\s*=\s*1\.1\.3100$/m.test(manifest), "Built fnOS .fpk manifest must require fnOS 1.1.3100 or newer (unified gateway requirement).");
  assertManifestChangelogReadable(manifest, "Built fnOS .fpk");
  expect(/"defaults"/.test(privilege) && /"run-as"\s*:\s*"package"/.test(privilege), "Built fnOS .fpk config/privilege must run lifecycle callbacks as the package user.");
  expect(!tarHasEntryOrChild(builtFpk, "wizard/install"), "Built fnOS .fpk must not include wizard/install; the FN soft-store client parses it and would block silent updates on user input.");
  expect(!tarHasEntryOrChild(builtFpk, "wizard/upgrade"), "Built fnOS .fpk must not include wizard/upgrade; updates must not ask for the service port.");
  expect(tarHasEntry(builtFpk, "wizard/uninstall"), "Built fnOS .fpk must include wizard/uninstall so manual uninstalls offer a keep/delete-data choice; the FN soft-store client never parses it.");
  const uninstallWizard = JSON.parse(readTarEntry(builtFpk, "wizard/uninstall"));
  expect(JSON.stringify(uninstallWizard).includes("wizard_delete_data"), "Built fnOS wizard/uninstall must define the wizard_delete_data field consumed by cmd/uninstall_callback.");
  expect(tarHasEntry(builtFpk, "wizard/config"), "Built fnOS .fpk must include wizard/config so the service port remains editable.");
  expect(tarHasEntry(builtFpk, "cmd/config_callback"), "Built fnOS .fpk must keep cmd/config_callback for package compatibility.");
  expect(uiConfig[".url"]["mmh.Application"]?.gatewayPrefix === "/app/mmh" && uiConfig[".url"]["mmh.Application"]?.gatewaySocket === "app.sock" && uiConfig[".url"]["mmh.Application"]?.url === "/app/mmh", "Built fnOS app/ui/config must register the unified-gateway entry /app/mmh on app.sock.");
  expect((/HOSTNAME=0\.0\.0\.0/.test(mainScript) && /server\.js/.test(mainScript)) || /mmh-unix-server\.cjs/.test(mainScript), "Built fnOS cmd/main must launch the Next server or the unified-gateway socket entrypoint.");
  expect(/MMH_GATEWAY_SOCKET_PATH/.test(mainScript) && /MMH_LOCAL_TCP_PORT/.test(mainScript) && /mmh-unix-server\.cjs/.test(mainScript) && !/runuser -u mmh/.test(mainScript) && !/su mmh/.test(mainScript), "Built fnOS cmd/main must launch the unified-gateway socket entrypoint with a local TCP port and no root downgrade.");
  expect(/MMH_LOCAL_TCP_HOST:-127\.0\.0\.1/.test(mainScript) && !/MMH_LOCAL_TCP_HOST:-0\.0\.0\.0/.test(mainScript), "Built fnOS cmd/main must default MMH_LOCAL_TCP_HOST to 127.0.0.1 (fnOS app-center review: no TCP listener on all interfaces beside the unified gateway).");
  expect(tarHasEntry(builtFpk, "cmd/upgrade_init"), "Built fnOS .fpk must include cmd/upgrade_init to back up app data before upgrades.");
  expect(tarHasEntry(builtFpk, "cmd/upgrade_callback"), "Built fnOS .fpk must include cmd/upgrade_callback for overlay upgrades.");
  expect(tarHasEntry(builtFpk, "cmd/uninstall_init"), "Built fnOS .fpk must include cmd/uninstall_init to back up app data before uninstall/reinstall flows.");
  for (const entry of ["cmd", "config"]) {
    expectTarEntryModeAtLeast(builtFpk, entry, 0o755, "Built fnOS .fpk");
  }
  for (const entry of [
    "cmd/install_init",
    "cmd/install_callback",
    "cmd/upgrade_init",
    "cmd/upgrade_callback",
    "cmd/uninstall_init",
    "cmd/uninstall_callback",
    "cmd/config_init",
    "cmd/config_callback",
    "cmd/main",
  ]) {
    expectTarEntryModeAtLeast(builtFpk, entry, 0o755, "Built fnOS .fpk");
  }
  expectTarEntryModeAtLeast(builtFpk, "app.tgz", 0o644, "Built fnOS .fpk");
  expectTarEntryModeAtLeast(builtFpk, "manifest", 0o644, "Built fnOS .fpk");
  const upgradeInitScript = readTarEntry(builtFpk, "cmd/upgrade_init");
  const uninstallInitScript = readTarEntry(builtFpk, "cmd/uninstall_init");
  const uninstallCallbackScript = readTarEntry(builtFpk, "cmd/uninstall_callback");
  expect(/upgrade-backups/.test(upgradeInitScript) && /data\/mmh\.db/.test(upgradeInitScript), "Built fnOS upgrade_init must back up persistent app data when SQLite data exists.");
  expect(/upgrade-backups/.test(uninstallInitScript) && /data\/mmh\.db/.test(uninstallInitScript), "Built fnOS uninstall_init must back up persistent app data when SQLite data exists.");
  expect(/mmh-session-secret\.txt/.test(upgradeInitScript), "Built fnOS upgrade_init must preserve the signed-session secret when backing up app data.");
  expect(/mmh-session-secret\.txt/.test(uninstallInitScript), "Built fnOS uninstall_init must preserve the signed-session secret when backing up app data.");
  expect(/wizard_delete_data:-false/.test(uninstallCallbackScript), "Built fnOS uninstall_callback must keep data unless the wizard explicitly chose delete.");
  expect(!/upgrade-backups/.test(uninstallCallbackScript) && !/MMH delete-data aborted/.test(uninstallCallbackScript), "Built fnOS uninstall_callback must wipe immediately and must not require an out-of-tree backup.");
  expect(/MMH delete-data failed: user data still present/.test(uninstallCallbackScript) && /MMH user data deleted from/.test(uninstallCallbackScript), "Built fnOS uninstall_callback must fail if mmh.db remains after wizard_delete_data=true.");
  expect(/resolve_data_dest/.test(mainScript), "Built fnOS .fpk cmd/main must resolve the persistent fnOS data directory.");
  expect(/TRIM_PKGVAR\/data/.test(mainScript), "Built fnOS .fpk cmd/main must prefer TRIM_PKGVAR/data.");
  expect(!/TRIM_DATADEST:-\$APP_DEST\/data/.test(mainScript), "Built fnOS .fpk cmd/main must not fall back to the app install directory for SQLite data.");
  expect(/DATABASE_URL="file:\$DATA_DEST\/mmh\.db"/.test(mainScript), "Built fnOS .fpk cmd/main must store SQLite data under DATA_DEST.");
  expect(/MMH_SYSTEM_PASSWORD/.test(mainScript), "Built fnOS .fpk cmd/main must export MMH_SYSTEM_PASSWORD.");
  expect(/mmh-system-password\.txt/.test(mainScript), "Built fnOS .fpk cmd/main must persist generated system passwords.");
  expect(/MMH_SESSION_SECRET/.test(mainScript) && /mmh-session-secret\.txt/.test(mainScript), "Built fnOS .fpk cmd/main must persist the signed-session secret.");
  expect(
    /MMH_NODE_MAX_OLD_SPACE_MB/.test(mainScript) &&
      /apply_node_memory_limit/.test(mainScript) &&
      /recommended_node_old_space_mb/.test(mainScript) &&
      /detect_runtime_memory_limit_mb/.test(mainScript) &&
      /MMH_NODE_MAX_OLD_SPACE_MB="\$\{MMH_NODE_MAX_OLD_SPACE_MB:-auto\}"/.test(mainScript),
    "Built fnOS .fpk cmd/main must apply the Node old-space guardrail.",
  );
  expect(/@appcenter\/"\$appname"/.test(mainScript), "Built fnOS .fpk cmd/main must rediscover the appcenter install directory when TRIM_APPDEST is unavailable.");
  expect(/resolve_session_secret/.test(applySettingsScript) && /MMH_SESSION_SECRET=\$\{session_secret\}/.test(applySettingsScript), "Built fnOS .fpk cmd/apply-settings must persist MMH_SESSION_SECRET into mmh.env.");
  expect(/MMH_NODE_MAX_OLD_SPACE_MB=\$\{node_max_old_space\}/.test(applySettingsScript), "Built fnOS .fpk cmd/apply-settings must persist the Node old-space guardrail.");
  const appEntries = listFpkAppEntries(builtFpk);
  expect(
    appEntries.some((entry) => entry === "bin/node") === !verifyExternalNode,
    `Built fnOS .fpk ${verifyExternalNode ? "must omit" : "must include"} the bundled Node runtime.`,
  );
  if (verifyExternalNode) {
    expect(/Node\.js 22/.test(mainScript) && /better-sqlite3/.test(mainScript), "Built external-node FPK must reject incompatible Node runtimes before starting the service.");
    expect(/wizard_node_bin/.test(readTarEntry(builtFpk, "wizard/config")), "Built external-node FPK must expose Node.js path in App Center settings.");
  }
  expect(
    appEntries.includes("server/node_modules/next/dist/compiled/webpack/webpack-lib.js"),
    "Built fnOS .fpk must include Next.js compiled webpack runtime modules required by its production server.",
  );
  const shippedSourceMaps = appEntries.filter((entry) => entry.endsWith(".map"));
  expect(
    shippedSourceMaps.length === 0,
    `Built fnOS .fpk must not ship source maps (${shippedSourceMaps.length} found, e.g. ${shippedSourceMaps.slice(0, 3).join(", ")}); pdfjs-dist alone adds ~19 MB of dead weight.`,
  );
  const publicFiles = appEntries
    .filter((entry) => entry.startsWith("server/public/") && !entry.endsWith("/"))
    .filter((entry) => !["server/public", "server/public/branding", "server/public/reward"].includes(entry))
    .map((entry) => entry.slice("server/public/".length))
    .sort();
  expectFnosPublicFiles(publicFiles, "Built fnOS .fpk public");
}

if (fs.existsSync(nativeSchema)) {
  const validate = spawnSync(process.execPath, [prismaCli, "validate", "--schema", nativeSchema], {
    cwd: root,
    encoding: "utf8",
    shell: false,
  });
  expect(validate.status === 0, `Native Prisma schema should validate.\n${validate.stderr || validate.stdout || validate.error?.message}`);
}

// Runtime half of the base-path contract: the client fetch/XHR shim
// (src/app/layout.tsx), withBasePath() (src/lib/base-path.ts) and the local TCP
// port's injection (scripts/fnos/mmh-unix-server.cjs) must all decide "already
// prefixed" on the URL path only. v0.1.71 shipped the raw `startsWith(BASE + "/")`
// form there and every basePath'd root route 404'd
// (`/app/mmh/app/mmh?view=allcash`).
//
// Same check also covers the fnOS ingress's port-stripped X-Forwarded-Host,
// which made Next abort every Server Action with a 500 digest error (the
// "An error occurred in the Server Components render ..." save failure).
// See scripts/check-fnos-gateway-guards.cjs.
failures.push(...collectFnosGatewayGuardFailures());

if (failures.length > 0) {
  console.error("fnOS package verification failed:");
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

console.log("fnOS package verification passed.");
