#!/usr/bin/env node

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const { spawnSync } = require("node:child_process");

const { readAppIdentity, displayNameFor } = require("./app-identity.cjs");

const root = path.resolve(__dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const rawVersion = process.env.FNOS_PACKAGE_VERSION || pkg.version || "0.1.0";
const version = normalizeFnosVersion(rawVersion);
const osMinVersion = process.env.FNOS_OS_MIN_VERSION || "1.1.3100";
const packageReleaseNotes = typeof pkg.mmhReleaseNotes === "string" ? pkg.mmhReleaseNotes.trim() : "";
const packageManifestNotes = String(process.env.FNOS_PACKAGE_MANIFEST_CHANGELOG || pkg.mmhFnosManifestChangelog || "").trim();
const runtimeReleaseNotes = process.env.FNOS_PACKAGE_CHANGELOG || packageReleaseNotes || "更新 MMH 飞牛 SQLite 原生包，优化本地安装、启动和更新验证流程。";
// Optional per-language release notes, forwarded explicitly because the staged
// standalone package.json may predate the current package.json. Same rules as the
// runtime reader (`getPackageReleaseNotesI18n` in
// src/app/api/v1/settings/system-update/route.ts): only the three UI languages,
// only non-empty strings, and no field at all when there is no translation.
const RELEASE_NOTES_LANGUAGE_KEYS = ["zh-CN", "en-US", "ja-JP"];
const packageReleaseNotesI18n = pickReleaseNotesI18n(pkg.mmhReleaseNotesI18n);

function pickReleaseNotesI18n(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const picked = {};
  for (const language of RELEASE_NOTES_LANGUAGE_KEYS) {
    const text = typeof value[language] === "string" ? value[language].trim() : "";
    if (text) picked[language] = text;
  }
  return Object.keys(picked).length > 0 ? picked : null;
}
// The manifest `changelog` is a single-line INI field rendered as-is by the
// fnOS App Center "版本说明" panel, so it must be a short plain-text summary
// (no Markdown markers). The full multi-line release notes stay in
// mmhReleaseNotes and are copied into the runtime package.json instead.
const manifestChangelog = toSingleLineText(packageManifestNotes);
assertManifestChangelog(manifestChangelog);
const appName = "mmh";
const target = normalizeFnosTarget(process.env.FNOS_TARGET_ARCH || process.env.FNOS_TARGET || "x86");
const outDir = path.join(root, "release-artifacts", "fnos");
const stageOnly = process.argv.includes("--stage-only");
const externalNode = process.env.FNOS_EXTERNAL_NODE === "1";
// 应用名：manifest 的 display_name 是应用中心列表 / 详情页显示的名字，app/ui/config
// 的 title 是桌面入口标题。`appname` 仍然是 mmh 且不能改——改了就不再是同一个应用，
// 覆盖升级链路和 @appcenter/mmh 数据目录都会断。
// 2026-11-02 用户定名：显示名从「MMH」改为「MMH 记账」（MMH 与「记账」之间留一个空格），
// 飞牛的包标记（appname=mmh）保持不变。
// 2026-11-14 用户明确：显示名不得按变体加后缀（「（外部 Node.js）」这类）——bundled
// 与 external-node 是同一个应用的两个包，不是两个软件，装哪个都应该只显示「MMH 记账」。
// 变体信息只出现在 fpk 文件名与 desc 里。
// 2026-12-11 用户明确：所有渠道只取一个变量——正典是 package.json 的
// mmhAppIdentity，构建脚本与软仓/fnDepot 数据都从它派生（见 scripts/app-identity.cjs）。
const displayName = displayNameFor(readAppIdentity());
// fnOS 包的默认服务端口。2026-11-14 用户裁定：默认沿用历史值 7777，与本产品其它
// 渠道（Docker / 群晖 SPK / 桌面）一致，不为了某台机器上的一次端口占用就整体改默认值。
// 冲突靠探测解决：全新安装从这个值开始找第一个空闲端口（被占则 +1，最多 20 次），
// 升级/重装沿用已保存的 .port，向导里也随时可以改。
const fnosDefaultPort = 7777;
// 应用介绍：全渠道同一份通用简介（群晖套件中心、软仓、FnDepot 用的都是它）。
// 飞牛官方 2026-11-02 确认：应用商店详情页的简介就封装在 fpk 的 manifest（desc=）
// 里，商店后台与飞书申请表都改不动它——只有重新打包、重新提交才会变。此前这里是
// 硬编码的一句话（「一套本地部署、致力于化繁为简的家庭账务管理系统。」），所以官方
// 商店只有一句话，和有 240 字通用简介的其它渠道对不上。
// 正典是 deploy/app-intro-by-platform.md 的中文单行正文；机器可读副本在
// deploy/fnos/repository/fnpack.json（软仓那几份由 npm run sync:store-desc 同步），
// 这里直接读它，不再抄第二份。
const STORE_INTRO_SOURCE = path.join(root, "deploy", "fnos", "repository", "fnpack.json");
const STORE_INTRO_FALLBACK = "一套本地部署、致力于化繁为简的家庭账务管理系统。";

function resolveStoreIntro() {
  if (!fs.existsSync(STORE_INTRO_SOURCE)) return STORE_INTRO_FALLBACK;
  const source = JSON.parse(fs.readFileSync(STORE_INTRO_SOURCE, "utf8"));
  const app = (source && source.apps ? source.apps[appName] : null) || {};
  const localized = (app.i18n && app.i18n["zh-CN"]) || {};
  const text = String(localized.desc || app.desc || "").trim();
  if (!text) {
    throw new Error(
      "fnpack.json is missing the shared Chinese intro for apps.mmh (apps.mmh.i18n['zh-CN'].desc); the fnOS manifest desc must be that shared intro.",
    );
  }
  // manifest 是 INI 键值对：值里的真实换行会把后面的键整段吃掉。
  if (/[\r\n]/.test(text)) {
    throw new Error("The shared Chinese intro for the fnOS manifest desc must be a single line; real newlines truncate the INI manifest.");
  }
  return text;
}

const storeIntro = resolveStoreIntro();
const externalNodeStartup = externalNode ? [
  "  NODE_MAJOR=\"$($NODE_BIN -p 'process.versions.node.split(\".\")[0]' 2>/dev/null || true)\"",
  "  if [ -z \"$NODE_MAJOR\" ] || ! [ \"$NODE_MAJOR\" -ge 22 ] 2>/dev/null; then",
  "    echo \"MMH needs Node.js 22 or newer for the external-node package; detected ${NODE_MAJOR:-unknown} (selected ${NODE_BIN}).\" >&2",
  "    exit 1",
  "  fi",
  "  if ! (cd \"$SERVER_DIR\" && \"$NODE_BIN\" -e 'const Database=require(\"better-sqlite3\"); const db=new Database(\":memory:\"); if (db.prepare(\"select 1 as ok\").get().ok !== 1) process.exit(1); db.close();') >/dev/null 2>&1; then",
  "    echo \"MMH cannot load better-sqlite3 with the detected Node.js. Reinstall the App Center 'Node.js 22' dependency from MMH's install_dep_apps, or point MMH_NODE_BIN at a Node.js 22 binary.\" >&2",
  "    exit 1",
  "  fi",
].join("\n") : "";
// 载荷就绪判定。bundled 变体要求「内置 node + server.js」两项都在，因为它自己
// 带运行时；external-node 变体打包时把 app/bin 整个删掉了（见文件末尾的
// `hasNode && externalNode` 分支），继续用同一条判定就永远不可能就绪 ——
// 0.1.85 的 x86_64-external-node.fpk 真机安装正是死在这里：tar 解包明明成功，
// app_payload_is_ready 却一直返回 1，最后报 "did not produce a runnable app"。
// 所以 external-node 只认 server.js，运行时交给 select_node_bin 去发现。
// 判定顺序：先认标准的 \$dest/app 布局，再认历史遗留的「载荷铺在应用根」布局。
// 反过来写会让根下残留的 server/ 永远短路掉 app/ 的解包，导致新包装完仍是
// 老结构（5.149 的残局就是这么来的）。
const payloadReadyFn = externalNode
  ? `app_payload_is_ready() {
    local dest="$1"
    if [ -f "\${dest}/app/server/server.js" ]; then
        APP_ROOT="\${dest}/app"
        APP_BIN=""
        APP_SERVER="\${dest}/app/server/server.js"
        return 0
    fi
    if [ -f "\${dest}/server/server.js" ]; then
        APP_ROOT="\${dest}"
        APP_BIN=""
        APP_SERVER="\${dest}/server/server.js"
        return 0
    fi
    return 1
}`
  : `app_payload_is_ready() {
    local dest="$1"
    if [ -x "\${dest}/app/bin/node" ] && [ -f "\${dest}/app/server/server.js" ]; then
        APP_ROOT="\${dest}/app"
        APP_BIN="\${dest}/app/bin/node"
        APP_SERVER="\${dest}/app/server/server.js"
        return 0
    fi
    if [ -x "\${dest}/bin/node" ] && [ -f "\${dest}/server/server.js" ]; then
        APP_ROOT="\${dest}"
        APP_BIN="\${dest}/bin/node"
        APP_SERVER="\${dest}/server/server.js"
        return 0
    fi
    return 1
}`;
const stageDir = path.join(outDir, `${target.stageDirName}${externalNode ? "-external-node" : ""}`);
const nodeTarball = process.env.FNOS_NODE_TARBALL || "";
const isLinux = process.platform === "linux";
const manualFpk = process.env.FNOS_MANUAL_FPK === "1";
const prismaCli = path.join(root, "node_modules", "prisma", "build", "index.js");

function mkdirp(target) {
  fs.mkdirSync(target, { recursive: true });
}

function write(file, content, mode) {
  mkdirp(path.dirname(file));
  fs.writeFileSync(file, content.replace(/\r\n/g, "\n"), "utf8");
  if (mode) fs.chmodSync(file, mode);
}

function toSingleLineText(value) {
  return String(value || "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ");
}

function assertManifestChangelog(value) {
  if (!value) {
    throw new Error("package.json mmhFnosManifestChangelog is required for the fnOS App Center manifest changelog.");
  }
  if (value.includes("##") || value.includes("**") || value.includes("- ")) {
    throw new Error("package.json mmhFnosManifestChangelog must be short plain text without Markdown markers.");
  }
  if (value.length > 600) {
    throw new Error("package.json mmhFnosManifestChangelog must stay at or below 600 characters; put full notes in mmhReleaseNotes.");
  }
}

function makeFnosPackageEntriesReadable(dir) {
  if (!fs.existsSync(dir)) return;
  const walk = (current) => {
    const stat = fs.lstatSync(current);
    if (stat.isDirectory()) {
      fs.chmodSync(current, 0o755);
      for (const entry of fs.readdirSync(current)) {
        walk(path.join(current, entry));
      }
      return;
    }
    if (!stat.isFile()) return;
    const relative = path.relative(stageDir, current).replace(/\\/g, "/");
    const executable =
      relative.startsWith("cmd/") ||
      relative === "app/bin/node" ||
      relative.startsWith("app/bin/bin/");
    fs.chmodSync(current, executable ? 0o755 : 0o644);
  };
  walk(dir);
}

function normalizeFnosVersion(value) {
  const raw = String(value || "").trim();
  if (!raw) return "0.1.0";
  const normalized = raw
    .replace(/^refs\/tags\//, "")
    .replace(/^v(?=\d)/, "")
    .replace(/-fnos(?:$|[.-].*)?$/, "");
  if (!/^\d+\.\d+\.\d+$/.test(normalized)) {
    throw new Error(`FNOS_PACKAGE_VERSION must use x.y.z format, got ${normalized}.`);
  }
  return normalized;
}

function normalizeFnosTarget(value) {
  const raw = String(value || "").trim().toLowerCase().replace(/_/g, "-");
  if (["", "x86", "x86-64", "x64", "amd64"].includes(raw)) {
    return {
      id: "x86",
      manifestArch: "x86_64",
      manifestPlatform: "x86",
      nodeArch: "x64",
      processArch: "x64",
      fnpackArch: "amd64",
      assetSuffix: "x86_64",
      stageDirName: `${appName}-fpk`,
    };
  }
  if (["arm", "arm64", "aarch64"].includes(raw)) {
    return {
      id: "arm64",
      manifestArch: "aarch64",
      manifestPlatform: "arm",
      nodeArch: "arm64",
      processArch: "arm64",
      fnpackArch: "arm64",
      assetSuffix: "arm64",
      stageDirName: `${appName}-arm64-fpk`,
    };
  }
  throw new Error(`FNOS_TARGET_ARCH must be x86 or arm64, got ${value || "(empty)"}.`);
}

function copyFile(src, dest) {
  mkdirp(path.dirname(dest));
  fs.copyFileSync(src, dest);
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let index = 0; index < 8; index += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuffer = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])));
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function writeSolidPng(file, size) {
  mkdirp(path.dirname(file));
  const signature = Buffer.from("89504e470d0a1a0a", "hex");
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const row = Buffer.alloc(1 + size * 4);
  row[0] = 0;
  for (let offset = 1; offset < row.length; offset += 4) {
    row[offset] = 0x1d;
    row[offset + 1] = 0x23;
    row[offset + 2] = 0x30;
    row[offset + 3] = 0xff;
  }
  const pixels = Buffer.concat(Array.from({ length: size }, () => row));
  fs.writeFileSync(file, Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(pixels)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]));
}

function readPngRgba(file) {
  const input = fs.readFileSync(file);
  if (input.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") {
    throw new Error(`${path.relative(root, file)} is not a PNG file.`);
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];

  while (offset < input.length) {
    const length = input.readUInt32BE(offset);
    const type = input.subarray(offset + 4, offset + 8).toString("ascii");
    const data = input.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;

    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "IEND") {
      break;
    }
  }

  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`${path.relative(root, file)} must be an 8-bit RGB or RGBA PNG.`);
  }

  const sourceBpp = colorType === 6 ? 4 : 3;
  const rowLength = width * sourceBpp;
  const inflated = zlib.inflateSync(Buffer.concat(idatChunks));
  const rgba = Buffer.alloc(width * height * 4);
  let readOffset = 0;
  let previous = Buffer.alloc(rowLength);

  const paeth = (left, up, upLeft) => {
    const p = left + up - upLeft;
    const pa = Math.abs(p - left);
    const pb = Math.abs(p - up);
    const pc = Math.abs(p - upLeft);
    if (pa <= pb && pa <= pc) return left;
    return pb <= pc ? up : upLeft;
  };

  for (let y = 0; y < height; y += 1) {
    const filter = inflated[readOffset];
    readOffset += 1;
    const row = Buffer.from(inflated.subarray(readOffset, readOffset + rowLength));
    readOffset += rowLength;

    for (let x = 0; x < rowLength; x += 1) {
      const left = x >= sourceBpp ? row[x - sourceBpp] : 0;
      const up = previous[x] ?? 0;
      const upLeft = x >= sourceBpp ? previous[x - sourceBpp] : 0;
      if (filter === 1) row[x] = (row[x] + left) & 0xff;
      else if (filter === 2) row[x] = (row[x] + up) & 0xff;
      else if (filter === 3) row[x] = (row[x] + Math.floor((left + up) / 2)) & 0xff;
      else if (filter === 4) row[x] = (row[x] + paeth(left, up, upLeft)) & 0xff;
      else if (filter !== 0) throw new Error(`${path.relative(root, file)} uses unsupported PNG filter ${filter}.`);
    }

    for (let x = 0; x < width; x += 1) {
      const sourceOffset = x * sourceBpp;
      const targetOffset = (y * width + x) * 4;
      rgba[targetOffset] = row[sourceOffset];
      rgba[targetOffset + 1] = row[sourceOffset + 1];
      rgba[targetOffset + 2] = row[sourceOffset + 2];
      rgba[targetOffset + 3] = sourceBpp === 4 ? row[sourceOffset + 3] : 0xff;
    }
    previous = row;
  }

  return { width, height, rgba };
}

function resizeRgbaNearestBox(image, size) {
  const output = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    const yStart = Math.floor((y * image.height) / size);
    const yEnd = Math.max(yStart + 1, Math.floor(((y + 1) * image.height) / size));
    for (let x = 0; x < size; x += 1) {
      const xStart = Math.floor((x * image.width) / size);
      const xEnd = Math.max(xStart + 1, Math.floor(((x + 1) * image.width) / size));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let count = 0;
      for (let sourceY = yStart; sourceY < yEnd; sourceY += 1) {
        for (let sourceX = xStart; sourceX < xEnd; sourceX += 1) {
          const sourceOffset = (sourceY * image.width + sourceX) * 4;
          r += image.rgba[sourceOffset];
          g += image.rgba[sourceOffset + 1];
          b += image.rgba[sourceOffset + 2];
          a += image.rgba[sourceOffset + 3];
          count += 1;
        }
      }
      const targetOffset = (y * size + x) * 4;
      output[targetOffset] = Math.round(r / count);
      output[targetOffset + 1] = Math.round(g / count);
      output[targetOffset + 2] = Math.round(b / count);
      output[targetOffset + 3] = Math.round(a / count);
    }
  }
  return output;
}

function writeRgbaPng(file, size, rgba) {
  mkdirp(path.dirname(file));
  const signature = Buffer.from("89504e470d0a1a0a", "hex");
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const rows = [];
  for (let y = 0; y < size; y += 1) {
    rows.push(Buffer.from([0]));
    rows.push(rgba.subarray(y * size * 4, (y + 1) * size * 4));
  }
  fs.writeFileSync(file, Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(Buffer.concat(rows))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]));
}

function copyIcon(src, dest, size) {
  if (fs.existsSync(src)) {
    const icon = readPngRgba(src);
    writeRgbaPng(dest, size, resizeRgbaNearestBox(icon, size));
    return;
  }
  writeSolidPng(dest, size);
}

function copyDir(src, dest) {
  if (!fs.existsSync(src)) return false;
  fs.cpSync(src, dest, { recursive: true });
  return true;
}

// Prisma migrations before the 0.1.52 upgrade floor (v0.1.52 = 2026-09-04) are
// untracked in git and must not ship in packages: no user can upgrade from a
// pre-0.1.52 install, and fnOS/Synology runtimes never execute migration files
// (init-sqlite.cjs + native-init.sql cover everything). Kept in sync with the
// ignore rules in .gitignore / .dockerignore.
const PRISMA_MIGRATION_FLOOR_DATE = "20260904"; // post-floor dirs start at 20260905
const EXCLUDED_FNOS_MIGRATIONS = new Set([
  // The root/HTTP fnOS package does not include the unified gateway identity
  // migration. That migration belongs to the gateway-enabled deployment shape.
  "20260927_add_user_gateway_identity",
]);
function prunePreFloorMigrations(stageMigrationsDir) {
  if (!fs.existsSync(stageMigrationsDir)) return;
  for (const entry of fs.readdirSync(stageMigrationsDir)) {
    if (/^\d{8}_/.test(entry) && entry.slice(0, 8) <= PRISMA_MIGRATION_FLOOR_DATE) {
      fs.rmSync(path.join(stageMigrationsDir, entry), { recursive: true, force: true });
    }
    if (EXCLUDED_FNOS_MIGRATIONS.has(entry)) {
      fs.rmSync(path.join(stageMigrationsDir, entry), { recursive: true, force: true });
    }
  }
}

function copyFnosPublicAssets(src, dest) {
  fs.rmSync(dest, { recursive: true, force: true });
  for (const file of [
    "apple-touch-icon.png",
    "favicon.ico",
    "sw.js",
  ]) {
    copyFile(path.join(src, file), path.join(dest, file));
  }

  for (const file of [
    "mmh-logo-pageflip.square.png",
    "mmh-logo-pageflip-192.png",
    "mmh-logo-pageflip-512.png",
  ]) {
    copyFile(path.join(src, "branding", file), path.join(dest, "branding", file));
  }

  for (const file of [
    "alipay-custom.jpg",
    "alipay-19.90.jpg",
    "alipay-29.90.jpg",
  ]) {
    copyFile(path.join(src, "reward", file), path.join(dest, "reward", file));
  }
}

function pruneStagedServer(serverDir) {
  if (!fs.existsSync(serverDir)) return;
  const keepTopLevel = new Set([
    ".next",
    ".mmh-version",
    "node_modules",
    "prisma",
    "public",
    "server.js",
    "mmh-unix-server.cjs",
    "package.json",
    "prisma.config.ts",
  ]);
  for (const entry of fs.readdirSync(serverDir, { withFileTypes: true })) {
    if (keepTopLevel.has(entry.name)) continue;
    fs.rmSync(path.join(serverDir, entry.name), { recursive: true, force: true });
  }
}

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: options.cwd || root,
    stdio: options.stdio || "pipe",
    shell: false,
    encoding: "utf8",
    env: options.env ? { ...process.env, ...options.env } : process.env,
  });
}

function hasCommand(command) {
  const probe = process.platform === "win32"
    ? run("where.exe", [command])
    : run("sh", ["-lc", `command -v ${command}`]);
  return probe.status === 0;
}

function commandName(name) {
  return process.platform === "win32" ? `${name}.cmd` : name;
}

function requirePath(target, message) {
  if (!fs.existsSync(target)) {
    throw new Error(message);
  }
}

// better-sqlite3 13 ships one prebuild per platform (linux/linuxmusl/darwin/win32
// x x64/arm64). Only the glibc build for the target arch can ever load on the
// appliance, so drop the rest instead of shipping ~15 MB of dead binaries; a
// missing target prebuild is a hard error because the package would not boot.
function trimForeignPrebuilds(serverDir, nodeArch) {
  const prebuildsDir = path.join(serverDir, "node_modules", "better-sqlite3", "prebuilds");
  if (!fs.existsSync(prebuildsDir)) return;
  const keep = `linux-${nodeArch}.node`;
  for (const entry of fs.readdirSync(prebuildsDir, { withFileTypes: true })) {
    if (entry.name === keep) continue;
    fs.rmSync(path.join(prebuildsDir, entry.name), { recursive: true, force: true });
  }
  if (!fs.existsSync(path.join(prebuildsDir, keep))) {
    throw new Error(`better-sqlite3 prebuilds/${keep} is missing; SQLite would not load on the target.`);
  }
}

// Next's standalone tracing keeps the packages whole, so `pdf-parse` and
// `pdfjs-dist` arrive with their own source maps: pdf.worker.mjs.map alone is
// 5 MB and the two packages together ship ~19 MB of them. Nothing at runtime
// reads a .map (it only decorates stack traces), and the Docker image already
// strips them from .next, so drop every one under the staged server before
// app.tgz is built. The fnOS package was ~14 MB larger than 0.1.86 purely
// because of this dependency, and these maps were a third of that growth.
function pruneSourceMaps(serverDir) {
  if (!fs.existsSync(serverDir)) return 0;
  let count = 0;
  let bytes = 0;
  const stack = [serverDir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const item = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(item);
        continue;
      }
      if (!entry.name.endsWith(".map")) continue;
      const size = fs.statSync(item).size;
      fs.rmSync(item, { force: true });
      count += 1;
      bytes += size;
    }
  }
  if (count > 0) {
    console.log(`Pruned ${count} source maps (${(bytes / (1024 * 1024)).toFixed(1)} MB) from the fnOS payload.`);
  }
  return count;
}

// better-sqlite3 declares an engines range; a bundled runtime below it compiles
// but fails at load time with no useful output. Check the range up front so a
// Node major mismatch names itself instead of showing up as a bare exit code.
function assertBundledNodeSatisfiesEngines(nodeBin, serverDir) {
  const packagePath = path.join(serverDir, "node_modules", "better-sqlite3", "package.json");
  if (!fs.existsSync(packagePath)) return;
  const manifest = JSON.parse(fs.readFileSync(packagePath, "utf8"));
  const required = manifest.engines && manifest.engines.node;
  if (!required) return;
  const probed = run(nodeBin, ["-p", "process.versions.node"]);
  const bundledVersion = (probed.stdout || "").trim();
  if (probed.status !== 0 || !bundledVersion) {
    throw new Error("Could not read the bundled Node runtime version.");
  }
  const minimumMajor = Number((required.match(/>=\s*(\d+)/) || [])[1] || 0);
  const bundledMajor = Number(bundledVersion.split(".")[0]);
  if (minimumMajor && bundledMajor < minimumMajor) {
    throw new Error(
      `better-sqlite3 ${manifest.version} requires Node ${required}, but the bundled runtime is ${bundledVersion}. Package a newer Node major.`,
    );
  }
}

function hashFileMd5(file) {
  const crypto = require("node:crypto");
  const hash = crypto.createHash("md5");
  hash.update(fs.readFileSync(file));
  return hash.digest("hex");
}

function copyFileIfDifferent(src, dest) {
  if (path.resolve(src) === path.resolve(dest)) return;
  copyFile(src, dest);
}

function fpkAssetName() {
  const variant = externalNode ? "-external-node" : "";
  return `${appName}-fnos-v${version}-${target.assetSuffix}${variant}.fpk`;
}

function fpkSourceArchiveName() {
  const variant = externalNode ? "-external-node" : "";
  return `${appName}-fnos-v${version}-${target.assetSuffix}${variant}-fpk-source.tgz`;
}

function materializeFpkOutputs(source) {
  const archPath = path.join(outDir, fpkAssetName());
  copyFileIfDifferent(source, archPath);

  return archPath;
}

function findNodeHeadersDir() {
  const candidates = [
    path.dirname(path.dirname(process.execPath)),
    "/usr/local",
    "/usr",
  ];
  return candidates.find((candidate) => fs.existsSync(path.join(candidate, "include", "node", "node.h"))) || "";
}

function assertCompatibleGlibc() {
  const ldd = run("ldd", ["--version"]);
  const text = `${ldd.stdout || ""}\n${ldd.stderr || ""}`;
  const match = text.match(/GLIBC\s+(\d+)\.(\d+)/i);
  if (!match) return;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major > 2 || (major === 2 && minor > 36)) {
    throw new Error(`fnOS .fpk must be built on glibc <= 2.36. Current build environment reports GLIBC ${major}.${minor}.`);
  }
}

const copiedRuntimePackages = new Set();
let standaloneAppDir = null;
const excludedRuntimePackages = new Set([
  "@electric-sql/pglite",
  "@electric-sql/pglite-socket",
  "@electric-sql/pglite-tools",
  "@hono/node-server",
  "chart.js",
  "mysql2",
  "node-abi",
  "prebuild-install",
  "postgres",
]);

function copyRuntimeDependency(name) {
  return copyDir(path.join(root, "node_modules", name), path.join(stageDir, "app", "server", "node_modules", name));
}

function copyRuntimeDependencyClosure(name) {
  if (excludedRuntimePackages.has(name)) return;
  if (copiedRuntimePackages.has(name)) return;
  copiedRuntimePackages.add(name);
  if (!copyRuntimeDependency(name)) return;

  const packageJson = path.join(root, "node_modules", name, "package.json");
  if (!fs.existsSync(packageJson)) return;

  const manifest = JSON.parse(fs.readFileSync(packageJson, "utf8"));
  const dependencies = manifest.dependencies || {};
  for (const dependencyName of Object.keys(dependencies)) {
    copyRuntimeDependencyClosure(dependencyName);
  }
}

function materializeStandaloneSymlinks(baseDir) {
  if (!fs.existsSync(baseDir)) return;
  for (const name of fs.readdirSync(baseDir)) {
    const item = path.join(baseDir, name);
    const stat = fs.lstatSync(item);
    if (stat.isSymbolicLink()) {
      const linkTarget = fs.readlinkSync(item);
      const absoluteTarget = path.isAbsolute(linkTarget)
        ? linkTarget
        : path.resolve(path.dirname(item), linkTarget);
      const relativeFromStandaloneModules = path.relative(path.join(standaloneAppDir || standaloneDir, "node_modules"), absoluteTarget);
      const localTarget = path.join(stageDir, "app", "server", "node_modules", relativeFromStandaloneModules);
      fs.rmSync(item, { force: true });
      if (fs.existsSync(localTarget)) {
        const targetStat = fs.lstatSync(localTarget);
        if (targetStat.isDirectory()) {
          copyDir(localTarget, item);
        } else {
          copyFile(localTarget, item);
        }
      }
      continue;
    }
    if (stat.isDirectory()) {
      materializeStandaloneSymlinks(item);
    }
  }
}

function removeRuntimeDependency(name) {
  fs.rmSync(path.join(stageDir, "app", "server", "node_modules", ...name.split("/")), {
    recursive: true,
    force: true,
  });
}

// Next's standalone tracing already emits the minimal runtime file set — the
// Synology SPK ships exactly that set and runs fine on the same hosts. The
// `copyRuntimeDependencyClosure` pass re-copies whole packages from the root
// `node_modules` though, which drags compile-time-only payload back in: every
// `@prisma/client/runtime` query-compiler WASM for all five database dialects
// (~75 MB) and the vendored better-sqlite3 C sources plus node-gyp build
// intermediates (~30 MB). That is why the fnOS FPK used to be ~75 MB larger
// than the Synology SPK while running identical code.
//
// Prune the staged copies down to exactly the files the standalone build kept,
// so the trim tracks whatever the current Next version actually traces instead
// of hard-coding file names that change between releases.
//
// The generated client at `node_modules/.prisma/client` ships its own
// query_compiler_fast_bg.wasm-base64.js and only ever requires
// `@prisma/client/runtime/client.js`; nothing references the runtime's
// query_compiler_* files (verified by grepping the standalone output).
function pruneAgainstReference(referenceDir, stagedDir) {
  for (const entry of fs.readdirSync(stagedDir, { withFileTypes: true })) {
    const stagedPath = path.join(stagedDir, entry.name);
    const referencePath = path.join(referenceDir, entry.name);
    if (!fs.existsSync(referencePath)) {
      fs.rmSync(stagedPath, { recursive: true, force: true });
      continue;
    }
    if (entry.isDirectory()) {
      pruneAgainstReference(referencePath, stagedPath);
    }
  }
}

// Must be called only AFTER the better-sqlite3 native rebuild — node-gyp needs
// the sources this removes. See the call site near the end of the staging flow.
function pruneRuntimeToStandalone(serverDir) {
  if (!standaloneAppDir) return;
  const referenceModules = path.join(standaloneAppDir, "node_modules");
  const stagedModules = path.join(serverDir, "node_modules");
  for (const name of ["@prisma/client", "better-sqlite3"]) {
    const reference = path.join(referenceModules, ...name.split("/"));
    const staged = path.join(stagedModules, ...name.split("/"));
    if (!fs.existsSync(reference) || !fs.existsSync(staged)) continue;
    pruneAgainstReference(reference, staged);
  }
}

function findStandaloneAppDir(baseDir) {
  const directServer = path.join(baseDir, "server.js");
  if (fs.existsSync(directServer)) return baseDir;

  const queue = [baseDir];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || !fs.existsSync(current)) continue;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name === "node_modules") continue;
      const child = path.join(current, entry.name);
      if (fs.existsSync(path.join(child, "server.js"))) return child;
      queue.push(child);
    }
  }
  return baseDir;
}

fs.rmSync(stageDir, { recursive: true, force: true });
// The package must NOT ship `wizard/install`.
// The FN soft-store client parses only `wizard/install`: when that file exists it
// renders the wizard and waits for user input before installing, so shipping it
// makes every update ask for the service port again. Without it the client
// installs silently and the port is resolved from persisted state.
// `wizard/config` is safe: the soft-store client never reads it, and the fnOS
// App Center only shows it when the user opens the app's settings, which is how
// the service port stays editable after a silent install.
for (const dir of [
  "app/bin",
  "app/data",
  "app/server",
  "app/ui/images",
  "cmd",
  "config",
  "wizard",
]) {
  mkdirp(path.join(stageDir, dir));
}

const generatedSchema = run(process.execPath, [path.join(root, "scripts", "generate-native-sqlite-schema.cjs")], {
  stdio: "inherit",
});
if (generatedSchema.status !== 0) process.exit(generatedSchema.status || 1);

write(path.join(stageDir, "manifest"), `
appname=${appName}
version=${version}
desc=${externalNode ? storeIntro + "（本安装包不内置运行时，安装时自动安装应用中心的「Node.js 22」依赖。）" : storeIntro}
display_name=${displayName}
arch=${target.manifestArch}
platform=${target.manifestPlatform}
source=thirdparty
os_min_version=${osMinVersion}
maintainer=frankluise5220
maintainer_url=https://github.com/frankluise5220/MMH
distributor=frankluise5220
distributor_url=https://github.com/frankluise5220/MMH
helpurl=https://github.com/frankluise5220/MMH
desktop_uidir=ui
desktop_applaunchname=mmh.Application
${externalNode ? "install_dep_apps=nodejs_v22\n" : ""}service_port=${fnosDefaultPort}
checkport=true
changelog=${manifestChangelog}
`);

write(path.join(stageDir, "config", "privilege"), JSON.stringify({
  defaults: {
    "run-as": "package",
  },
  username: "mmh",
  groupname: "mmh",
}, null, 2));

write(path.join(stageDir, "config", "resource"), JSON.stringify({
  "data-share": {
    shares: [
      {
        name: "mmh",
        permission: {
          rw: ["mmh"],
        },
      },
      {
        name: "mmh/data",
        permission: {
          rw: ["mmh"],
        },
      },
    ],
  },
}, null, 2));

// Settings wizard: lets users change the service port after install.
// Deliberately not `wizard/install`, which the FN soft-store client would show
// on every update.
write(path.join(stageDir, "wizard", "config"), JSON.stringify([
  {
    stepTitle: "服务端口",
    items: [
      {
        type: "text",
        field: "wizard_port",
        label: "服务端口",
        initValue: String(fnosDefaultPort),
        rules: [
          { required: true, message: "请输入服务端口" },
          {
            pattern: "^([1-9][0-9]{3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5])$",
            message: "请输入 1000-65535 之间的端口",
          },
        ],
        helpText: "保存后会重启 MMH 服务。端口会写入应用数据目录，后续更新会继续沿用，不会被包内默认值覆盖。默认值是 7777（与 Docker、Windows 桌面版一致）；若该端口已被占用，启动时会自动改用附近可用的端口，所以这里显示的不一定是当前在用的端口。",
      },
      {
        type: "radio",
        field: "wizard_lan_bind",
        label: "监听方式",
        initValue: "keep",
        options: [
          { label: "保持当前设置", value: "keep" },
          { label: "仅本机（127.0.0.1，兼容端口只对本机开放）", value: "loopback" },
          { label: "所有网卡（0.0.0.0，MCP / API 客户端、局域网设备可访问）", value: "lan" },
        ],
        helpText:
          "这里决定本地兼容端口的监听地址。MMH 的默认入口是飞牛统一网关 /app/mmh，本地兼容端口默认只监听 127.0.0.1。飞牛网关要求访问码/登录，MCP、API 客户端（Claude Desktop、Cursor、CodeBuddy 等）与局域网设备无法通过网关认证，需要让 MMH 监听 0.0.0.0 时选「所有网卡」，请确认已了解风险。选「保持当前设置」不会改动现有配置。保存后会重启 MMH 服务。",
      },
      ...(externalNode ? [{
        type: "text",
        field: "wizard_node_bin",
        label: "Node.js 可执行文件",
        initValue: "",
        helpText: "留空即可：安装时会自动拉取应用中心的「Node.js 22」依赖（install_dep_apps=nodejs_v22），启动时自动使用它。只有想改用别的 Node.js 22 时才需要填（node、绝对路径或 FN Depot 里的路径）。保存后会重启 MMH 服务。",
      }] : []),
    ],
  },
], null, 2));

// Uninstall wizard: shown by the fnOS App Center only when the user manually
// uninstalls the app from the App Center UI. The wizard field value is
// injected as a lowercase environment variable (wizard_delete_data=true|false)
// into cmd/uninstall_callback, which decides whether to wipe the data
// directory. The FN soft-store client never parses wizard/uninstall (it only
// reads wizard/install), and the CLI-driven uninstalls in its uninstall+
// reinstall update flow never pass wizard parameters, so an unset variable
// lands in the keep-data branch and silent updates stay untouched. This is the
// same mechanism used by qBittorrent / tailscale / techfunway-bill packages.
write(path.join(stageDir, "wizard", "uninstall"), JSON.stringify([
  {
    stepTitle: "卸载 MMH",
    items: [
      {
        type: "tips",
        helpText: "应用即将卸载。账簿数据（数据库与配置）默认保留在数据目录中，重新安装后可继续使用；如需彻底清除，请选择删除。",
      },
      {
        type: "radio",
        field: "wizard_delete_data",
        label: "是否删除用户数据",
        initValue: "false",
        options: [
          { label: "保留用户数据（推荐）", value: "false" },
          { label: "删除用户数据（账簿数据库、配置文件）", value: "true" },
        ],
      },
    ],
  },
], null, 2));
write(path.join(stageDir, "app", "ui", "config"), JSON.stringify({
  ".url": {
    "mmh.Application": {
      title: displayName,
      icon: "images/icon_{0}.png",
      type: "url",
      protocol: "",
      port: "",
      gatewayPrefix: "/app/mmh",
      gatewaySocket: "app.sock",
      url: "/app/mmh",
      allUsers: false,
    },
  },
}, null, 2));

const markIcon = path.join(root, "public", "branding", "mmh-logo-pageflip-512.png");
copyIcon(markIcon, path.join(stageDir, "ICON.PNG"), 64);
copyIcon(markIcon, path.join(stageDir, "ICON_256.PNG"), 256);
copyIcon(markIcon, path.join(stageDir, "app", "ui", "images", "icon_64.png"), 64);
copyIcon(markIcon, path.join(stageDir, "app", "ui", "images", "icon_256.png"), 256);

write(path.join(stageDir, "cmd", "app-layout"), `#!/bin/bash

list_vol_app_dirs() {
    local kind="$1"
    local d
    for d in /vol*/@"$kind"/"$TRIM_APPNAME" /usr/local/apps/@"$kind"/"$TRIM_APPNAME"; do
        [ -d "$d" ] && echo "$d"
    done
}

resolve_pkgvar() {
    if [ -n "\${TRIM_PKGVAR:-}" ]; then
        echo "\${TRIM_PKGVAR}"
        return 0
    fi
    local d first=""
    if [ -n "$TRIM_APPNAME" ]; then
        while IFS= read -r d; do
            [ -n "$d" ] || continue
            if [ -z "$first" ]; then
                first="$d"
            fi
            if [ -f "$d/data/mmh.db" ]; then
                echo "$d"
                return 0
            fi
        done <<EOF
$(list_vol_app_dirs appdata)
EOF
        if [ -n "$first" ]; then
            echo "$first"
            return 0
        fi
        echo "/vol1/@appdata/$TRIM_APPNAME"
        return 0
    fi
    echo ""
}

# 点分数字版本比较：version_lt A B 在 A < B 时返回 0。只用于升级前的
# 「旧载荷是否早于某个口径变更」判断，不解析 1.0.0-beta 这类后缀。
version_lt() {
    local IFS=.
    local -a left=($1) right=($2)
    local i n x y
    n=\${#left[@]}
    [ \${#right[@]} -gt "$n" ] && n=\${#right[@]}
    for ((i = 0; i < n; i += 1)); do
        x="\${left[i]:-0}"
        y="\${right[i]:-0}"
        case "$x$y" in
            *[!0-9]*) return 1 ;;
        esac
        if [ "$x" -lt "$y" ]; then
            return 0
        fi
        if [ "$x" -gt "$y" ]; then
            return 1
        fi
    done
    return 1
}

resolve_runtime_paths() {
    local pkgvar
    pkgvar="$(resolve_pkgvar)"
    ENV_FILE="\${pkgvar}/mmh.env"
    PID_FILE="\${pkgvar}/mmh.pid"
    LOG_FILE="\${pkgvar}/mmh.log"
    DATA_DIR="\${pkgvar}/data"
}

resolve_app_dest() {
    local d
    if [ -n "\${TRIM_APPDEST:-}" ]; then
        mkdir -p "\${TRIM_APPDEST}" 2>/dev/null || true
        echo "\${TRIM_APPDEST}"
        return 0
    fi
    if [ -n "$TRIM_APPNAME" ]; then
        while IFS= read -r d; do
            [ -n "$d" ] || continue
            echo "$d"
            return 0
        done <<EOF
$(list_vol_app_dirs appcenter)
EOF
        if [ -d "/var/apps/$TRIM_APPNAME" ]; then
            echo "/var/apps/$TRIM_APPNAME"
            return 0
        fi
    fi
    echo "/var/apps/$TRIM_APPNAME"
}

${payloadReadyFn}

find_download_app_tgz() {
    local candidate newest="" newest_mtime=0 mtime
    for candidate in /vol*/appcenter-downloads/"\${TRIM_APPNAME:-mmh}"-*-tpk/app.tgz /usr/local/apps/appcenter-downloads/"\${TRIM_APPNAME:-mmh}"-*-tpk/app.tgz; do
        [ -f "$candidate" ] || continue
        mtime="$(stat -c %Y "$candidate" 2>/dev/null || echo 0)"
        case "$mtime" in
            *[!0-9]*) mtime=0 ;;
        esac
        if [ "$mtime" -ge "$newest_mtime" ]; then
            newest="$candidate"
            newest_mtime="$mtime"
        fi
    done
    if [ -n "$newest" ]; then
        printf '%s\\n' "$newest"
        return 0
    fi
    return 1
}

ensure_cmd_scripts() {
    local overlay script dest
    dest="$(resolve_app_dest)"
    for overlay in "$dest/cmd" "/var/apps/\${TRIM_APPNAME:-mmh}/cmd"; do
        [ -d "$overlay" ] || continue
        for script in "$overlay"/*; do
            [ -f "$script" ] || continue
            chmod 755 "$script" 2>/dev/null || true
        done
    done
    if [ -f "\${dest}/bin/node" ]; then
        chmod 755 "\${dest}/bin/node" 2>/dev/null || true
    fi
    if [ -f "\${dest}/app/bin/node" ]; then
        chmod 755 "\${dest}/app/bin/node" 2>/dev/null || true
    fi
}

# 安装包里声明的版本（构建时注入）。解出来的 payload 必须和它一致：5.149 那次
# 真机事故就是应用目录里躺着 0.1.77 的旧 payload、而用户以为装的是新包，界面
# 什么都看不出来，只能看到一个起不来的应用。现在先重解包自愈，仍不一致就当面
# 报错，而不是让用户对着一个打不开的图标猜。
EXPECTED_PAYLOAD_VERSION="${version}"

payload_version_of() {
    local dest candidate actual
    dest="\${1:-$(resolve_app_dest)}"
    for candidate in "\${dest}/app/server/.mmh-version" "\${dest}/server/.mmh-version"; do
        [ -f "$candidate" ] || continue
        actual="$(tr -d '[:space:]' < "$candidate" 2>/dev/null || true)"
        [ -n "$actual" ] || continue
        printf '%s\\n' "$actual"
        return 0
    done
    return 1
}

verify_payload_version() {
    local dest actual
    dest="\${1:-$(resolve_app_dest)}"
    actual="$(payload_version_of "$dest" 2>/dev/null || true)"
    # 老包没有版本文件时不做判断（不能因为缺少标记就把能跑的程序判成坏的）。
    [ -n "$actual" ] || return 0
    if [ "$actual" != "$EXPECTED_PAYLOAD_VERSION" ]; then
        echo "MMH 安装内容与安装包不一致：安装包是 \${EXPECTED_PAYLOAD_VERSION}，解包出来的程序是 \${actual}。" >&2
        echo "这通常是安装包被旧内容覆盖、或下载/解包损坏：应用目录里残留着更早版本的载荷。请重新从应用中心安装；本次已中止，账本数据没有被改动。" >&2
        return 1
    fi
    return 0
}

# 安装/升级/启动前先问一句「这个 payload 认识账本里的迁移吗」。不认识就直接
# 失败并说清楚要升级到哪个版本，而不是先谎报安装成功、再让用户对着打不开的
# 图标猜。没有 Node 时（依赖还没装好）跳过，交给启动时的守卫兜底。
verify_database_schema() {
    local dest server_dir data_dir node_bin status had_errexit=0
    dest="\${1:-$(resolve_app_dest)}"
    if [ -f "\${dest}/app/server/scripts/init-sqlite.cjs" ]; then
        server_dir="\${dest}/app/server"
    elif [ -f "\${dest}/server/scripts/init-sqlite.cjs" ]; then
        server_dir="\${dest}/server"
    else
        return 0
    fi
    data_dir="\${TRIM_DATADEST:-}"
    if [ -z "$data_dir" ]; then
        data_dir="$(resolve_pkgvar 2>/dev/null || true)"
        [ -n "$data_dir" ] && data_dir="\${data_dir}/data"
    fi
    [ -n "$data_dir" ] || return 0
    [ -f "\${data_dir}/mmh.db" ] || return 0
    if command -v select_node_bin >/dev/null 2>&1; then
        node_bin="$(select_node_bin 2>/dev/null || true)"
    fi
    [ -n "$node_bin" ] && [ -x "$node_bin" ] || return 0
    case "$-" in
        *e*) had_errexit=1 ;;
    esac
    set +e
    ( cd "$server_dir" && MMH_DATA_DIR="$data_dir" DATABASE_URL="file:\${data_dir}/mmh.db" "$node_bin" "\${server_dir}/scripts/init-sqlite.cjs" --verify-schema ) >/dev/null 2>&1
    status=$?
    [ "$had_errexit" -eq 1 ] && set -e
    if [ "$status" -eq 78 ]; then
        echo "MMH 安装中止：这个账本是由更新版本的 MMH 写入的，当前安装包装上去也启动不了（旧程序不认识新版数据库结构）。" >&2
        echo "请安装与账本匹配或更新的版本；账本数据没有被改动，原因已写入 \${data_dir}/STARTUP-ERROR.txt。" >&2
        return 1
    fi
    return 0
}

payload_ready_and_verified() {
    local dest="$1"
    if ! verify_payload_version "$dest"; then
        return 1
    fi
    if ! verify_database_schema "$dest"; then
        return 1
    fi
    ensure_cmd_scripts
    return 0
}

ensure_app_ready() {
    local dest tgz attempt=0 stale=0
    dest="$(resolve_app_dest)"
    tgz="\${dest}/app.tgz"

    mkdir -p "$dest" 2>/dev/null || true
    # fnOS 把 .fpk 解到 appcenter-downloads 与调用 install_callback / start 之间存在
    # 竞态：app.tgz 有二十多 MB，脚本先跑起来时它可能还没落盘，旧实现当场报
    # "MMH payload is missing" 让安装直接失败（0.1.85 external-node 真机就是这样
    # 挂掉的：用户日志里卸载备份刚写完，紧接着就是 payload is missing）。
    # 这里最多等 20 秒，拿到 app.tgz 再走解包。
    while :; do
        if app_payload_is_ready "$dest"; then
            if verify_payload_version "$dest" >/dev/null 2>&1; then
                payload_ready_and_verified "$dest" || return 1
                return 0
            fi
            # 应用目录里趴着旧版本的载荷（5.149 真机：装的是新包，跑的是 0.1.77）。
            # 这里不能直接当作就绪返回，否则旁边的 app.tgz 永远没机会铺上去，
            # 用户看到的就是「装完打不开」，而账本早已被新版迁移过。
            stale=1
        fi
        tgz="\${dest}/app.tgz"
        if [ ! -f "$tgz" ]; then
            tgz="$(find_download_app_tgz 2>/dev/null || true)"
        fi
        if [ -f "$tgz" ]; then
            break
        fi
        if [ "$stale" -eq 1 ]; then
            echo "MMH 应用目录里的程序版本与安装包不一致（安装包 \${EXPECTED_PAYLOAD_VERSION}），且找不到可用来覆盖的 app.tgz；请从应用中心重新安装。" >&2
            return 1
        fi
        if [ "$attempt" -ge 20 ]; then
            echo "MMH payload is missing: no extracted app and no app.tgz under $dest or appcenter-downloads" >&2
            return 1
        fi
        attempt=$((attempt + 1))
        sleep 1
    done

    mkdir -p "\${dest}/app"
    if ! tar -xzf "$tgz" -C "\${dest}/app"; then
        echo "MMH payload extract failed: $tgz -> \${dest}/app" >&2
        return 1
    fi
    if app_payload_is_ready "$dest"; then
        payload_ready_and_verified "$dest" || return 1
        return 0
    fi

    # 不再回退成「把 app.tgz 铺到 $dest 根」：那条路径会把 server/、.next/ 直接
    # 摊在应用目录里，与 fpk 自带的 cmd/、manifest、ui/ 混在一起，之后
    # app_payload_is_ready 又会因为根下存在 server/server.js 而直接短路，
    # 再也不解 app/ —— 5.149 就是这样装成「根目录 + 没有 cmd」的残局。
    echo "MMH payload extract failed: $tgz did not produce $dest/app/server/server.js" >&2
    return 1
}

app_ui_config() {
    local dest root
    dest="$(resolve_app_dest)"
    for root in "\${dest}/app/ui/config" "\${dest}/ui/config"; do
        if [ -f "$root" ]; then
            echo "$root"
            return 0
        fi
    done
    echo "\${dest}/ui/config"
}

# Sibling backup directory used by upgrade/uninstall. It must live outside the
# app data root so upgrade_init / uninstall_init copies survive a later data-dir
# wipe. Install/upgrade/start create it as mmh:mmh 700. Delete-data uninstall
# does not write here.
ensure_out_of_tree_backup_root() {
    local data_root parent_dir backup_root
    data_root="\${1:-}"
    if [ -z "$data_root" ]; then
        if command -v resolve_pkgvar >/dev/null 2>&1; then
            data_root="$(resolve_pkgvar 2>/dev/null || true)"
        fi
    fi
    [ -n "$data_root" ] || return 1
    parent_dir="$(dirname "$data_root")"
    [ -n "$parent_dir" ] && [ "$parent_dir" != "/" ] && [ "$parent_dir" != "." ] || return 1
    backup_root="$parent_dir/\${TRIM_APPNAME:-mmh}-upgrade-backups"
    mkdir -p "$backup_root" 2>/dev/null || true
    if [ "$(id -u)" = "0" ] && id mmh >/dev/null 2>&1; then
        chown mmh:mmh "$backup_root" 2>/dev/null || true
    fi
    chmod 700 "$backup_root" 2>/dev/null || true
    if [ -d "$backup_root" ] && [ -w "$backup_root" ]; then
        printf '%s\\n' "$backup_root"
        return 0
    fi
    return 1
}
`, 0o755);

write(path.join(stageDir, "cmd", "apply-settings"), `#!/bin/bash

read_env_value() {
    local key="$1"
    local env_file pkgvar line val
    pkgvar="$(resolve_pkgvar)"
    env_file="\${pkgvar}/mmh.env"
    [ -f "$env_file" ] || return 0
    while IFS= read -r line || [ -n "$line" ]; do
        case "$line" in
            "\${key}="*)
                val="\${line#\${key}=}"
                val="\${val#\'}"
                val="\${val%\'}"
                printf '%s' "$val"
                return 0
                ;;
        esac
    done < "$env_file"
}

generate_system_password() {
    local generated=""
    if command -v openssl >/dev/null 2>&1; then
        generated="$(openssl rand -base64 24 2>/dev/null | tr -dc 'A-Za-z0-9' | head -c 16 || true)"
    fi
    if [ -z "$generated" ] && command -v sha256sum >/dev/null 2>&1; then
        generated="$(date +%s%N | sha256sum | tr -dc 'A-Za-z0-9' | head -c 16 || true)"
    fi
    if [ -z "$generated" ]; then
        generated="mmh$(date +%s | tail -c 11)"
    fi
    printf '%s' "$generated"
}

resolve_system_password() {
    local pkgvar password_file env_password
    pkgvar="$(resolve_pkgvar)"
    password_file="\${pkgvar}/mmh-system-password.txt"

    env_password="$(read_env_value MMH_SYSTEM_PASSWORD 2>/dev/null || true)"
    if [ -n "$env_password" ]; then
        printf '%s' "$env_password"
        return 0
    fi
    if [ -f "$password_file" ]; then
        tr -d '[:space:]' < "$password_file"
        return 0
    fi
    generate_system_password
}

generate_session_secret() {
    local generated=""
    if command -v openssl >/dev/null 2>&1; then
        generated="$(openssl rand -base64 48 2>/dev/null | tr -d '[:space:]' || true)"
    fi
    if [ -z "$generated" ] && [ -n "\${APP_BIN:-}" ] && [ -x "$APP_BIN" ]; then
        generated="$("$APP_BIN" -e 'process.stdout.write(require("node:crypto").randomBytes(48).toString("base64url"))' 2>/dev/null || true)"
    fi
    if [ -n "$generated" ] && [ "\${#generated}" -ge 32 ]; then
        printf '%s' "$generated"
        return 0
    fi
    return 1
}

resolve_session_secret() {
    local pkgvar secret_file env_secret
    pkgvar="$(resolve_pkgvar)"
    secret_file="\${pkgvar}/mmh-session-secret.txt"

    env_secret="$(read_env_value MMH_SESSION_SECRET 2>/dev/null || true)"
    case "$env_secret" in
        CHANGE_ME*) env_secret="" ;;
    esac
    if [ -n "$env_secret" ] && [ "\${#env_secret}" -ge 32 ]; then
        printf '%s' "$env_secret"
        return 0
    fi
    if [ -f "$secret_file" ]; then
        env_secret="$(tr -d '[:space:]' < "$secret_file")"
        case "$env_secret" in
            CHANGE_ME*) env_secret="" ;;
        esac
        if [ -n "$env_secret" ] && [ "\${#env_secret}" -ge 32 ]; then
            printf '%s' "$env_secret"
            return 0
        fi
    fi
    generate_session_secret
}

port_in_use() {
    local p="$1"
    case "$p" in
        ''|*[!0-9]*) return 1 ;;
    esac
    (exec 3<>"/dev/tcp/127.0.0.1/$p") >/dev/null 2>&1
}

probe_free_port() {
    local start="$1"
    local p i
    case "$start" in
        ''|*[!0-9]*) start=${fnosDefaultPort} ;;
    esac
    p="$start"
    i=0
    while [ "$i" -lt 200 ]; do
        if ! port_in_use "$p"; then
            echo "$p"
            return 0
        fi
        p=$((p + 1))
        i=$((i + 1))
    done
    echo "$start"
}

resolve_port() {
    local pkgvar port_file env_port start_port
    pkgvar="$(resolve_pkgvar)"
    port_file="\${pkgvar}/.port"

    if [ -f "$port_file" ]; then
        tr -d '[:space:]' < "$port_file"
        return 0
    fi
    env_port="$(read_env_value PORT 2>/dev/null || true)"
    if [ -n "$env_port" ]; then
        echo "$env_port"
        return 0
    fi
    # No install wizard ships with this package: fresh installs never ask for a
    # port, so start from the historical default and probe forward instead of
    # deadlocking on a host that already uses it. Reinstalls and updates reuse
    # .port above and never reach this probe, so an existing install keeps
    # whatever port it was given.
    start_port="\${TRIM_SERVICE_PORT:-${fnosDefaultPort}}"
    probe_free_port "$start_port"
}

# 谁在监听这个端口 —— 写进安装日志，用户能看懂到底撞了哪个程序
port_owner_desc() {
    local p="$1" line pid cmd
    if command -v ss >/dev/null 2>&1; then
        line="$(ss -ltnp 2>/dev/null | grep -F ":$p " | head -1 || true)"
        pid="$(printf '%s' "$line" | sed -n 's/.*pid=\\([0-9][0-9]*\\).*/\\1/p' | head -1)"
        if [ -n "$pid" ]; then
            cmd="$(cat "/proc/$pid/cmdline" 2>/dev/null | tr '\\0' ' ' || true)"
            printf 'pid=%s %s' "$pid" "$cmd"
            return 0
        fi
    fi
    printf 'unknown process'
}

# 本应用自己的残留实例（PID 文件丢失后变孤儿）会被应用中心的端口检查拦住，
# 所以安装/升级阶段先按 cmdline 把它们清掉，而不是让启动直接失败。
stop_own_payload_processes() {
    local dest entry pid cmd
    dest="$(resolve_app_dest)"
    for entry in /proc/[0-9]*; do
        pid="\${entry#/proc/}"
        cmd="$(cat "$entry/cmdline" 2>/dev/null | tr '\\0' ' ' || true)"
        [ -n "$cmd" ] || continue
        case "$cmd" in
            *"$dest/app/server/mmh-unix-server.cjs"*|*"$dest/app/server/server.js"*|*"$dest/server/mmh-unix-server.cjs"*|*"$dest/server/server.js"*)
                kill -9 "$pid" 2>/dev/null || true
                ;;
        esac
    done
}

# 安装/升级时确定端口：先让本应用残留实例让位；仍是别人的程序占着，
# 就顺延到下一个空闲端口并落盘（write_env_file 会同步 ui/config 与 manifest），
# 同时把「谁占着、改用了哪个」打到安装日志里。
prepare_install_port() {
    local pkgvar port_file port probe
    pkgvar="$(resolve_pkgvar)"
    port_file="$pkgvar/.port"
    port="$(resolve_port)"
    if port_in_use "$port"; then
        stop_own_payload_processes
        sleep 1
    fi
    if port_in_use "$port"; then
        probe="$(probe_free_port "$((port + 1))")"
        echo "MMH: port $port is already used by $(port_owner_desc "$port")" >&2
        if [ -n "$probe" ] && [ "$probe" != "$port" ]; then
            port="$probe"
            printf '%s\\n' "$port" > "$port_file"
            echo "MMH: this install will use port $port instead (change it in App Center > ${displayName} > Settings)" >&2
        fi
    fi
    printf '%s\\n' "$port"
}

write_env_file() {
    local requested_port="$1"
    local requested_node_bin="\${2:-}"
    local requested_lan_host="\${3:-}"
    local port pkgvar system_password session_secret node_max_old_space node_bin reg_url reg_token reg_disabled password_file session_secret_file port_file env_lan_host lan_host inherit_file
    if [ -n "$requested_port" ]; then
        port="$(printf '%s' "$requested_port" | tr -d '[:space:]')"
    else
        port="$(resolve_port)"
    fi
    pkgvar="$(resolve_pkgvar)"
    system_password="$(resolve_system_password)"
    session_secret="$(resolve_session_secret)"
    node_max_old_space="$(read_env_value MMH_NODE_MAX_OLD_SPACE_MB 2>/dev/null || true)"
    node_max_old_space="\${MMH_NODE_MAX_OLD_SPACE_MB:-\${node_max_old_space:-auto}}"
    node_bin="$(read_env_value MMH_NODE_BIN 2>/dev/null || true)"
    node_bin="\${requested_node_bin:-\${MMH_NODE_BIN:-$node_bin}}"
    case "$node_max_old_space" in
        ""|*[!0-9]*) node_max_old_space=auto ;;
    esac
    reg_url="$(read_env_value MMH_REGISTRATION_API_URL 2>/dev/null || true)"
    reg_token="$(read_env_value MMH_REGISTRATION_API_TOKEN 2>/dev/null || true)"
    reg_disabled="$(read_env_value MMH_REGISTRATION_DISABLED 2>/dev/null || true)"
    # 本地兼容端口的绑定地址：设置页显式选择优先，其次沿用已有环境，最后才是
    # 审核要求的仅回环。这里是「改服务端口」的落盘入口，必须把这项一起写回去，
    # 否则用户把监听方式设为所有网卡后只要改一次端口就会被静默退回 127.0.0.1。
    env_lan_host="$(read_env_value MMH_LOCAL_TCP_HOST 2>/dev/null || true)"
    lan_host="$(printf '%s' "\${requested_lan_host:-\${env_lan_host}}" | tr -d '[:space:]')"
    inherit_file="\${pkgvar}/.lan-direct-inherit"
    # 升级自 0.1.94 及更早：延续升级前一直开着的监听方式，不让审核改动
    # 悄悄切断 MCP / API 客户端。标记由 upgrade_init 写入，用过即删。
    if [ -z "$lan_host" ] && [ -f "$inherit_file" ]; then
        lan_host="0.0.0.0"
    fi
    rm -f "$inherit_file"
    case "$lan_host" in
        0.0.0.0) lan_host="0.0.0.0" ;;
        *) lan_host="127.0.0.1" ;;
    esac
    password_file="\${pkgvar}/mmh-system-password.txt"
    session_secret_file="\${pkgvar}/mmh-session-secret.txt"
    port_file="\${pkgvar}/.port"
    [ -n "$pkgvar" ] || return 1
    mkdir -p "\${pkgvar}/data" 2>/dev/null || true

    cat > "\${pkgvar}/mmh.env" <<EOF
PORT=\${port}
TZ=Asia/Shanghai
MMH_SYSTEM_PASSWORD=\${system_password}
MMH_SESSION_SECRET=\${session_secret}
MMH_NODE_MAX_OLD_SPACE_MB=\${node_max_old_space}
MMH_NODE_BIN=\${node_bin}
MMH_REGISTRATION_API_URL=\${reg_url}
MMH_REGISTRATION_API_TOKEN=\${reg_token}
MMH_REGISTRATION_DISABLED=\${reg_disabled}
MMH_LOCAL_TCP_HOST=\${lan_host}
EOF
    chmod 600 "\${pkgvar}/mmh.env" 2>/dev/null || true
    printf '%s\\n' "$port" > "$port_file"
    chmod 600 "$port_file" 2>/dev/null || true
    printf '%s\\n' "$system_password" > "$password_file"
    chmod 600 "$password_file" 2>/dev/null || true
    printf '%s\\n' "$session_secret" > "$session_secret_file"
    chmod 600 "$session_secret_file" 2>/dev/null || true

    # 端口落在三个地方：mmh.env 同目录下的 .port、ui/config（应用中心入口）、manifest
    # 的 service_port。后两者不一定在 $APP_ROOT 下（manifest 在应用根，
    # 载荷在 app/），所以两条路径都要试，否则改了 .port 但应用中心仍按旧端口
    # 做启动前检查，用户看到的就是「端口被占用」而实际服务已经换了端口。
    local ui_cfg manifest_file app_dest_root
    ui_cfg="$(app_ui_config 2>/dev/null || true)"
    if [ -n "$ui_cfg" ] && [ -f "$ui_cfg" ]; then
        sed -i 's/"port": "[0-9]*"/"port": "'"\${port}"'"/' "$ui_cfg"
    fi
    app_dest_root="$(resolve_app_dest 2>/dev/null || true)"
    for manifest_file in "\${app_dest_root}/manifest" "\${APP_ROOT:-}/manifest"; do
        [ -n "$manifest_file" ] || continue
        if [ -f "$manifest_file" ]; then
            sed -i "s/^service_port[[:space:]]*=.*/service_port          = \${port}/" "$manifest_file"
        fi
    done

    if id mmh >/dev/null 2>&1; then
        chown -R mmh:mmh "$pkgvar" 2>/dev/null || true
    fi
    chmod 770 "$pkgvar" 2>/dev/null || true
    chmod 700 "\${pkgvar}/data" 2>/dev/null || true
    if command -v ensure_out_of_tree_backup_root >/dev/null 2>&1; then
        ensure_out_of_tree_backup_root "$pkgvar" >/dev/null 2>&1 || true
    fi

    printf '%s' "$port"
}
`, 0o755);

write(path.join(stageDir, "cmd", "main"), `#!/bin/bash

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
if [ -z "\${TRIM_APPNAME:-}" ]; then
  TRIM_APPNAME=mmh
fi
if [ -f "$SCRIPT_DIR/app-layout" ]; then
  . "$SCRIPT_DIR/app-layout"
fi

if ! command -v resolve_app_dest >/dev/null 2>&1; then
resolve_app_dest () {
  if [ -n "\${TRIM_APPDEST:-}" ] && [ -d "\${TRIM_APPDEST}" ]; then
    echo "\${TRIM_APPDEST}"
    return 0
  fi

  local appname="\${TRIM_APPNAME:-mmh}"
  local d
  for d in /vol*/@appcenter/"$appname" /usr/local/apps/@appcenter/"$appname" /var/apps/"$appname"; do
    if [ -d "$d" ] && [ -f "$d/server/server.js" ]; then
      echo "$d"
      return 0
    fi
    if [ -d "$d" ] && [ -f "$d/app/server/server.js" ]; then
      echo "$d/app"
      return 0
    fi
  done

  cd "$(dirname "$0")/.." && pwd
}
fi

refresh_app_paths () {
  if [ -n "\${APP_ROOT:-}" ]; then
    APP_DEST="$APP_ROOT"
  else
    APP_DEST="$(resolve_app_dest)"
    if [ -f "$APP_DEST/app/server/server.js" ] && [ ! -f "$APP_DEST/server/server.js" ]; then
      APP_DEST="$APP_DEST/app"
    fi
  fi
  SERVER_DIR="$APP_DEST/server"
  NODE_BIN="$APP_DEST/bin/node"
  BUNDLED_NODE_BIN="$NODE_BIN"
}

refresh_app_paths

resolve_data_dest () {
  if [ -n "\${TRIM_DATADEST:-}" ]; then
    echo "\${TRIM_DATADEST}"
    return 0
  fi
  if [ -n "\${TRIM_PKGVAR:-}" ]; then
    echo "$TRIM_PKGVAR/data"
    return 0
  fi

  local appname="\${TRIM_APPNAME:-mmh}"
  local d
  for d in /vol*/@appdata/"$appname" /usr/local/apps/@appdata/"$appname"; do
    if [ -d "$d" ]; then
      echo "$d/data"
      return 0
    fi
  done

  echo "/vol1/@appdata/$appname/data"
}

DATA_DEST="$(resolve_data_dest)"
if [ -n "\${TRIM_PKGVAR:-}" ]; then
  DATA_ROOT="$TRIM_PKGVAR"
else
  DATA_ROOT="$(dirname "$DATA_DEST")"
fi
ENV_FILE="$DATA_ROOT/mmh.env"
SYSTEM_PASSWORD_FILE="$DATA_ROOT/mmh-system-password.txt"
SESSION_SECRET_FILE="$DATA_ROOT/mmh-session-secret.txt"
PASSWORD_RESET_SECRET_FILE="$DATA_ROOT/mmh-password-reset-secret.txt"
  SERVER_DIR="$APP_DEST/server"
  NODE_BIN="$APP_DEST/bin/node"
  BUNDLED_NODE_BIN="$NODE_BIN"
PID_FILE="$DATA_DEST/mmh.pid"
LOG_FILE="$DATA_DEST/mmh.log"

read_env_value () {
  local key="$1"
  local line val
  [ -f "$ENV_FILE" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      "\${key}="*)
        val="\${line#\${key}=}"
        val="\${val#\'}"
        val="\${val%\'}"
        printf '%s' "$val"
        return 0
        ;;
    esac
  done < "$ENV_FILE"
}

resolve_node_bin () {
  local configured candidate
  configured="$(read_env_value MMH_NODE_BIN 2>/dev/null || true)"
  configured="\${MMH_NODE_BIN:-$configured}"
  if [ -n "$configured" ]; then
    case "$configured" in
      */*)
        [ -x "$configured" ] && { printf '%s' "$configured"; return 0; }
        ;;
      *)
        candidate="$(command -v "$configured" 2>/dev/null || true)"
        [ -n "$candidate" ] && [ -x "$candidate" ] && { printf '%s' "$candidate"; return 0; }
        ;;
    esac
  fi
  # 设备上已有的 Node（用户自装，如 Node 24）优先于应用中心「Node.js 22」依赖：
  # 两者都满足 ≥22 时没必要为 MMH 多养一个运行时。select_node_bin 会对这里的
  # 返回值做主版本校验（≥ MMH_MIN_NODE_MAJOR），不达标自动回落到 nodejs_v22
  # 依赖；用户想指定就用显式 MMH_NODE_BIN。
  for candidate in \
    /usr/local/bin/node \
    /var/apps/nodejs_v22/bin/node \
    /var/apps/nodejs_v22/app/bin/node \
    /vol*/@appcenter/nodejs_v22/bin/node \
    /vol*/@appcenter/nodejs_v22/app/bin/node \
    /vol*/@appcenter/nodejs_v22/*/bin/node \
    /vol*/@appcenter/nodejs_v22/*/app/bin/node \
    /vol*/@appcenter/nodejs_v22/*/node; do
    [ -x "$candidate" ] && { printf '%s' "$candidate"; return 0; }
  done
  candidate="$(command -v node 2>/dev/null || true)"
  [ -n "$candidate" ] && [ -x "$candidate" ] && { printf '%s' "$candidate"; return 0; }
  return 1
}

node_major_version () {
  local bin="$1" raw
  [ -x "$bin" ] || return 1
  raw="$("$bin" -v 2>/dev/null || true)"
  raw="\${raw#v}"
  case "$raw" in
    [0-9]*.[0-9]*) ;;
    *) return 1 ;;
  esac
  printf '%s' "\${raw%%.*}"
}

# Prefer the Node.js the user installed (major >= MMH_MIN_NODE_MAJOR, default 22);
# fall back to the App Center nodejs_v22 dependency, then to the bundled runtime
# when there is none, or when everything discovered is too old for the
# better-sqlite3 prebuild. An explicit MMH_NODE_BIN still wins, and
# external-node payloads (no bundled runtime) keep using discovery alone.
select_node_bin () {
  local preferred major minimum="\${MMH_MIN_NODE_MAJOR:-22}"
  preferred="$(resolve_node_bin 2>/dev/null || true)"
  if [ -n "$preferred" ] && [ "$preferred" != "\${BUNDLED_NODE_BIN:-}" ]; then
    major="$(node_major_version "$preferred" || true)"
    if [ -n "$major" ] && [ "$major" -ge "$minimum" ] 2>/dev/null; then
      printf '%s' "$preferred"
      return 0
    fi
  fi
  # 首选候选太旧（< MMH_MIN_NODE_MAJOR，例如用户装了 Node 18）：再试应用中心
  # nodejs_v22 依赖的固定路径，依赖在而 resolve_node_bin 首选中它之前被旧 Node
  # 挡住时从这里救回。外部变体没有 bundled runtime 兜底，必须走完这条。
  for candidate in \
    /var/apps/nodejs_v22/bin/node \
    /var/apps/nodejs_v22/app/bin/node \
    /vol*/@appcenter/nodejs_v22/bin/node \
    /vol*/@appcenter/nodejs_v22/app/bin/node \
    /vol*/@appcenter/nodejs_v22/*/bin/node \
    /vol*/@appcenter/nodejs_v22/*/app/bin/node \
    /vol*/@appcenter/nodejs_v22/*/node; do
    [ -x "$candidate" ] || continue
    major="$(node_major_version "$candidate" || true)"
    if [ -n "$major" ] && [ "$major" -ge "$minimum" ] 2>/dev/null; then
      printf '%s' "$candidate"
      return 0
    fi
  done
  if [ -n "\${BUNDLED_NODE_BIN:-}" ] && [ -x "$BUNDLED_NODE_BIN" ]; then
    printf '%s' "$BUNDLED_NODE_BIN"
    return 0
  fi
  printf '%s' "$preferred"
}

generate_system_password () {
  local generated=""
  if command -v openssl >/dev/null 2>&1; then
    generated="$(openssl rand -base64 24 2>/dev/null | tr -dc 'A-Za-z0-9' | head -c 16 || true)"
  fi
  if [ -z "$generated" ] && command -v sha256sum >/dev/null 2>&1; then
    generated="$(date +%s%N | sha256sum | tr -dc 'A-Za-z0-9' | head -c 16 || true)"
  fi
  if [ -z "$generated" ]; then
    generated="mmh$(date +%s | tail -c 11)"
  fi
  printf '%s' "$generated"
}

generate_session_secret () {
  local generated=""
  if command -v openssl >/dev/null 2>&1; then
    generated="$(openssl rand -base64 48 2>/dev/null | tr -d '[:space:]' || true)"
  fi
  if [ -z "$generated" ] && [ -x "$NODE_BIN" ]; then
    generated="$("$NODE_BIN" -e 'process.stdout.write(require("node:crypto").randomBytes(48).toString("base64url"))' 2>/dev/null || true)"
  fi
  if [ -n "$generated" ] && [ "\${#generated}" -ge 32 ]; then
    printf '%s' "$generated"
    return 0
  fi
  return 1
}

ensure_runtime_settings () {
  local env_port env_password system_password env_session_secret session_secret env_password_reset_secret password_reset_secret env_node_max_old_space node_max_old_space env_node_bin node_bin env_reg_url env_reg_token env_reg_disabled reg_url reg_token reg_disabled env_local_tcp_host local_tcp_host
  mkdir -p "$DATA_DEST" "$DATA_ROOT"

  env_port="$(read_env_value PORT 2>/dev/null || true)"
  export PORT="\${PORT:-\${env_port:-${fnosDefaultPort}}}"

  env_password="$(read_env_value MMH_SYSTEM_PASSWORD 2>/dev/null || true)"
  system_password="\${MMH_SYSTEM_PASSWORD:-$env_password}"
  if [ -z "$system_password" ] && [ -f "$SYSTEM_PASSWORD_FILE" ]; then
    system_password="$(tr -d '[:space:]' < "$SYSTEM_PASSWORD_FILE")"
  fi
  if [ -z "$system_password" ]; then
    system_password="$(generate_system_password)"
    echo "Generated MMH system password at $SYSTEM_PASSWORD_FILE" >>"$LOG_FILE" 2>/dev/null || true
  fi
  export MMH_SYSTEM_PASSWORD="$system_password"

  env_session_secret="$(read_env_value MMH_SESSION_SECRET 2>/dev/null || true)"
  session_secret="\${MMH_SESSION_SECRET:-$env_session_secret}"
  if [ -z "$session_secret" ] && [ -f "$SESSION_SECRET_FILE" ]; then
    session_secret="$(tr -d '[:space:]' < "$SESSION_SECRET_FILE")"
  fi
  if [ -z "$session_secret" ] || [ "\${#session_secret}" -lt 32 ]; then
    session_secret="$(generate_session_secret)" || {
      echo "Unable to generate a strong MMH session secret." >&2
      return 1
    }
  fi
  export MMH_SESSION_SECRET="$session_secret"

  # PASSWORD_RESET_SECRET signs email verification codes (registration) and
  # password-reset tokens. Optional: empty merely disables those two features,
  # so a generation failure is non-fatal (unlike the session secret). Persisted
  # to a file so issued codes/tokens keep verifying across restarts.
  env_password_reset_secret="$(read_env_value PASSWORD_RESET_SECRET 2>/dev/null || true)"
  password_reset_secret="\${PASSWORD_RESET_SECRET:-$env_password_reset_secret}"
  case "$password_reset_secret" in
    ""|CHANGE_ME*) password_reset_secret="" ;;
  esac
  if [ -z "$password_reset_secret" ] && [ -f "$PASSWORD_RESET_SECRET_FILE" ]; then
    password_reset_secret="$(tr -d '[:space:]' < "$PASSWORD_RESET_SECRET_FILE")"
  fi
  case "$password_reset_secret" in
    ""|CHANGE_ME*) password_reset_secret="" ;;
  esac
  if [ -z "$password_reset_secret" ]; then
    password_reset_secret="$(generate_session_secret 2>/dev/null || true)"
  fi
  if [ -n "$password_reset_secret" ]; then
    export PASSWORD_RESET_SECRET="$password_reset_secret"
  fi

  env_node_max_old_space="$(read_env_value MMH_NODE_MAX_OLD_SPACE_MB 2>/dev/null || true)"
  node_max_old_space="\${MMH_NODE_MAX_OLD_SPACE_MB:-\${env_node_max_old_space:-auto}}"
  env_node_bin="$(read_env_value MMH_NODE_BIN 2>/dev/null || true)"
  node_bin="\${MMH_NODE_BIN:-$env_node_bin}"
  case "$node_max_old_space" in
    ""|*[!0-9]*) node_max_old_space=auto ;;
  esac
  export MMH_NODE_MAX_OLD_SPACE_MB="$node_max_old_space"

  # Email-registration service credentials (mmh-registration). The central
  # mmh-registration service issues the global MMH identity, so MMH login /
  # registration needs both the URL and the shared API token. No default is
  # written here any more: src/lib/server/registration-client.ts ships the
  # official service as a built-in fallback, so every channel (Synology, fnOS,
  # Docker, desktop, source checkout) resolves the same defaults and the token
  # lives in exactly one place. Keep forwarding whatever this install already
  # has; MMH_REGISTRATION_DISABLED turns MMH membership off entirely.
  env_reg_url="$(read_env_value MMH_REGISTRATION_API_URL 2>/dev/null || true)"
  env_reg_token="$(read_env_value MMH_REGISTRATION_API_TOKEN 2>/dev/null || true)"
  env_reg_disabled="$(read_env_value MMH_REGISTRATION_DISABLED 2>/dev/null || true)"
  reg_url="\${MMH_REGISTRATION_API_URL:-\${env_reg_url:-}}"
  reg_token="\${MMH_REGISTRATION_API_TOKEN:-\${env_reg_token:-}}"
  reg_disabled="\${MMH_REGISTRATION_DISABLED:-\${env_reg_disabled:-0}}"
  [ -n "$reg_url" ] && export MMH_REGISTRATION_API_URL="$reg_url"
  [ -n "$reg_token" ] && export MMH_REGISTRATION_API_TOKEN="$reg_token"
  [ -n "$reg_disabled" ] && export MMH_REGISTRATION_DISABLED="$reg_disabled"

  # 本地兼容端口绑定地址：默认仅回环（飞牛审核要求统一网关应用不得对外监听
  # 端口），设置页把「监听方式」设为所有网卡后持久化成 0.0.0.0。这个函数每次 start 都会
  # 重写 mmh.env，所以必须在这里读回并原样写回，否则用户写进 env 的开关会在
  # 重启时被抹掉。
  env_local_tcp_host="$(read_env_value MMH_LOCAL_TCP_HOST 2>/dev/null || true)"
  local_tcp_host="\${MMH_LOCAL_TCP_HOST:-\${env_local_tcp_host}}"
  # upgrade_init 留下的「沿用直连」标记：正常情况 upgrade_callback 已经把它写进
  # mmh.env 并删掉标记，这里只是回调没跑到时的兜底。
  if [ -z "$local_tcp_host" ] && [ -f "$DATA_ROOT/.lan-direct-inherit" ]; then
    local_tcp_host="0.0.0.0"
    rm -f "$DATA_ROOT/.lan-direct-inherit"
  fi
  local_tcp_host="\${local_tcp_host:-127.0.0.1}"
  case "$local_tcp_host" in
    0.0.0.0) local_tcp_host="0.0.0.0" ;;
    *) local_tcp_host="127.0.0.1" ;;
  esac
  export MMH_LOCAL_TCP_HOST="$local_tcp_host"

  cat > "$ENV_FILE" <<EOF
PORT=\${PORT}
TZ=Asia/Shanghai
MMH_SYSTEM_PASSWORD=\${MMH_SYSTEM_PASSWORD}
MMH_SESSION_SECRET=\${MMH_SESSION_SECRET}
MMH_NODE_MAX_OLD_SPACE_MB=\${MMH_NODE_MAX_OLD_SPACE_MB}
MMH_NODE_BIN=\${node_bin}
MMH_REGISTRATION_API_URL=\${reg_url}
MMH_REGISTRATION_API_TOKEN=\${reg_token}
MMH_REGISTRATION_DISABLED=\${reg_disabled}
PASSWORD_RESET_SECRET=\${password_reset_secret}
MMH_LOCAL_TCP_HOST=\${local_tcp_host}
EOF
  chmod 600 "$ENV_FILE" 2>/dev/null || true
  printf '%s\\n' "$MMH_SYSTEM_PASSWORD" > "$SYSTEM_PASSWORD_FILE"
  chmod 600 "$SYSTEM_PASSWORD_FILE" 2>/dev/null || true
  printf '%s\\n' "$MMH_SESSION_SECRET" > "$SESSION_SECRET_FILE"
  chmod 600 "$SESSION_SECRET_FILE" 2>/dev/null || true
  if [ -n "$password_reset_secret" ]; then
    printf '%s\\n' "$password_reset_secret" > "$PASSWORD_RESET_SECRET_FILE"
    chmod 600 "$PASSWORD_RESET_SECRET_FILE" 2>/dev/null || true
  fi
}

memory_limit_to_mb () {
  value="$(printf '%s' "\${1:-}" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
  [ -n "$value" ] && [ "$value" != "max" ] || return 1
  case "$value" in
    *gb|*g)
      number="\${value%gb}"
      number="\${number%g}"
      ;;
    *mb|*m)
      number="\${value%mb}"
      number="\${number%m}"
      ;;
    *kb|*k)
      number="\${value%kb}"
      number="\${number%k}"
      ;;
    *b)
      number="\${value%b}"
      ;;
    *[!0-9]*)
      return 1
      ;;
    *)
      number="$value"
      ;;
  esac
  case "$number" in
    ""|*[!0-9]*) return 1 ;;
  esac
  case "$value" in
    *gb|*g) echo $((number * 1024)) ;;
    *kb|*k) echo $((number / 1024)) ;;
    *b) echo $((number / 1048576)) ;;
    *) echo "$number" ;;
  esac
}

detect_runtime_memory_limit_mb () {
  if runtime_limit="$(memory_limit_to_mb "\${MMH_APP_MEMORY_LIMIT:-}")" && [ "$runtime_limit" -gt 0 ]; then
    echo "$runtime_limit"
    return 0
  fi

  host_total_mb=""
  if [ -r /proc/meminfo ]; then
    host_total_kb="$(awk '/^MemTotal:/ { print $2; exit }' /proc/meminfo 2>/dev/null || true)"
    case "$host_total_kb" in
      ""|*[!0-9]*) ;;
      *) host_total_mb=$((host_total_kb / 1024)) ;;
    esac
  fi

  for limit_file in /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory/memory.limit_in_bytes; do
    if [ -r "$limit_file" ]; then
      raw_limit="$(cat "$limit_file" 2>/dev/null | tr -d '[:space:]')"
      case "$raw_limit" in
        ""|max|*[!0-9]*) ;;
        *)
          cgroup_limit_mb=$((raw_limit / 1048576))
          if [ "$cgroup_limit_mb" -gt 0 ] && { [ -z "$host_total_mb" ] || [ "$cgroup_limit_mb" -le $((host_total_mb * 2)) ]; }; then
            echo "$cgroup_limit_mb"
            return 0
          fi
          ;;
      esac
    fi
  done

  if [ -n "$host_total_mb" ] && [ "$host_total_mb" -gt 0 ]; then
    echo "$host_total_mb"
    return 0
  fi

  echo 0
}

recommended_node_old_space_mb () {
  runtime_limit_mb="$(detect_runtime_memory_limit_mb)"
  case "$runtime_limit_mb" in
    ""|*[!0-9]*|0) echo 768 ;;
    *)
      if [ "$runtime_limit_mb" -lt 1280 ]; then
        echo 384
      elif [ "$runtime_limit_mb" -lt 3072 ]; then
        echo 768
      elif [ "$runtime_limit_mb" -lt 6144 ]; then
        echo 1024
      else
        echo 1536
      fi
      ;;
  esac
}

apply_node_memory_limit () {
  MMH_NODE_MAX_OLD_SPACE_MB="\${MMH_NODE_MAX_OLD_SPACE_MB:-auto}"
  case "$MMH_NODE_MAX_OLD_SPACE_MB" in
    auto|AUTO|Auto)
      MMH_NODE_MAX_OLD_SPACE_MB="$(recommended_node_old_space_mb)"
      ;;
    ""|0|*[!0-9]*)
      MMH_NODE_MAX_OLD_SPACE_MB="$(recommended_node_old_space_mb)"
      ;;
  esac
  case "\${NODE_OPTIONS:-}" in
    *--max-old-space-size*|*--max_old_space_size*)
      ;;
    *)
      NODE_OPTIONS="\${NODE_OPTIONS:+$NODE_OPTIONS }--max-old-space-size=$MMH_NODE_MAX_OLD_SPACE_MB"
      ;;
  esac
  # 遗留的「每账户一条明细分页 cookie」会把 Cookie 头撑过 Node 的 16KB 上限并回
  # 431；抬到 64KB 让这些浏览器还能打开、由前端清理（见 docker-entrypoint.sh）。
  case "\${NODE_OPTIONS:-}" in
    *--max-http-header-size*)
      ;;
    *)
      NODE_OPTIONS="\${NODE_OPTIONS:+$NODE_OPTIONS }--max-http-header-size=65536"
      ;;
  esac
  export MMH_NODE_MAX_OLD_SPACE_MB NODE_OPTIONS
}

ensure_runtime_owner () {
  mkdir -p "$DATA_DEST" "$DATA_ROOT"
  if id mmh >/dev/null 2>&1; then
    chown -R mmh:mmh "$DATA_ROOT" 2>/dev/null || true
    if [ -d "\${SERVER_DIR:-}/.next" ]; then
      mkdir -p "$SERVER_DIR/.next/cache" 2>/dev/null || true
      chown -R mmh:mmh "$SERVER_DIR/.next/cache" 2>/dev/null || true
      chmod 700 "$SERVER_DIR/.next/cache" 2>/dev/null || true
    fi
  fi
  chmod 770 "$DATA_ROOT" 2>/dev/null || true
  chmod 700 "$DATA_DEST" 2>/dev/null || true
  sibling_backup="$(dirname "$DATA_ROOT")/\${TRIM_APPNAME:-mmh}-upgrade-backups"
  mkdir -p "$sibling_backup" 2>/dev/null || true
  if id mmh >/dev/null 2>&1; then
    chown mmh:mmh "$sibling_backup" 2>/dev/null || true
  fi
  chmod 700 "$sibling_backup" 2>/dev/null || true
}

# 账本比程序新时，进程根本起不来，用户点开应用只有一片空白/网关错误。这里在
# 原访问入口（网关 socket + 本地端口）顶一个只读说明页，把 STARTUP-ERROR.txt
# 的中文原因直接摊在用户眼前；status_app 仍读 mmh.pid，所以应用中心照旧显示
# 「未启动」，不会把错误页误报成运行中。
start_startup_error_page () {
  local entry="$SERVER_DIR/scripts/startup-error-page.cjs"
  if [ ! -f "$entry" ]; then
    echo "MMH 未能启动：账本是由更新版本的 MMH 写入的，当前程序太旧；原因见 $DATA_DEST/STARTUP-ERROR.txt。" >&2
    return 1
  fi
  nohup "$NODE_BIN" "$entry" >>"$LOG_FILE" 2>&1 &
  echo "$!" > "$DATA_DEST/startup-error-page.pid"
  echo "MMH 未能启动：账本是由更新版本的 MMH 写入的。已在原访问入口返回中文说明页，原因见 $DATA_DEST/STARTUP-ERROR.txt。" >&2
  return 0
}

start_app () {
  mkdir -p "$DATA_DEST"
  if command -v ensure_app_ready >/dev/null 2>&1; then
    if ! ensure_app_ready; then
      echo "MMH payload is not ready; overlay extract failed" >&2
      exit 1
    fi
    refresh_app_paths
  fi
  NODE_BIN="$(select_node_bin)"
  ensure_runtime_settings
  apply_node_memory_limit
  echo "MMH node runtime: $NODE_BIN" >>"$LOG_FILE"
  if [ ! -x "$NODE_BIN" ]; then
    if [ -n "\${BUNDLED_NODE_BIN:-}" ]; then
      echo "MMH bundled Node runtime is missing: $BUNDLED_NODE_BIN" >&2
    else
      echo "MMH needs Node.js 22: install/repair the App Center 'Node.js 22' dependency (the package declares install_dep_apps=nodejs_v22), or set MMH_NODE_BIN in the MMH application settings." >&2
    fi
    exit 1
  fi
${externalNodeStartup}
  if [ ! -f "$SERVER_DIR/server.js" ]; then
    echo "Next standalone server is missing: $SERVER_DIR/server.js" >&2
    exit 1
  fi
  export NODE_ENV=production
  export HOSTNAME=0.0.0.0
  export MMH_DEPLOY_TARGET=fnos
  export MMH_APP_VERSION="${version}"
  # The Synology package has always exported MMH_DATA_DIR; fnOS never did, so the
  # runtime fell back to path.join(process.cwd(), "data") - which inside an
  # installed FPK is app/server/data. Backups, attachments and the desktop config
  # then lived in the payload instead of the writable data root, and any
  # data/backups that file tracing had copied into the bundle showed up as
  # pre-existing household backups. Pin it to the same directory as the database.
  export MMH_DATA_DIR="$DATA_DEST"
  export DATABASE_URL="file:$DATA_DEST/mmh.db"
  export PRISMA_SCHEMA_PATH="$SERVER_DIR/prisma/schema.native.prisma"
  # 78 是 init-sqlite 专用的「账本比程序新，拒绝降级」退出码：这种情况不是
  # 坏包也不是坏库，必须把中文原因交给用户，所以单独记下来，走说明页分支；
  # 其它失败码按原样把日志尾巴打给安装/启动界面。
  init_status=0
  (cd "$SERVER_DIR" && "$NODE_BIN" "$SERVER_DIR/scripts/init-sqlite.cjs") >>"$LOG_FILE" 2>&1 || init_status=$?
  if [ "$init_status" -ne 0 ] && [ "$init_status" -ne 78 ]; then
    echo "MMH 数据库初始化失败（退出码 $init_status），账本未被改动。日志：$LOG_FILE" >&2
    tail -n 5 "$LOG_FILE" 2>/dev/null | sed 's/^/  /' >&2
    exit 1
  fi
  existing_pid=""
  existing_cwd=""
  if [ -f "$PID_FILE" ]; then
    existing_pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [ -n "$existing_pid" ] && kill -0 "$existing_pid" >/dev/null 2>&1; then
      existing_cwd="$(readlink "/proc/$existing_pid/cwd" 2>/dev/null || true)"
      case "$existing_cwd" in
        "$SERVER_DIR"|"$APP_DEST"|"$APP_DEST/server")
          exit 0
          ;;
      esac
    fi
  fi
  stop_leftover_mmh_server
  wait_listen_port_free || true
  # fnOS unified-gateway deployment: serve on the gateway Unix socket plus a
  # local TCP port (MMH_LOCAL_TCP_PORT) for direct non-gateway access. Falls
  # back to the plain HTTP Next server when the gateway entrypoint is absent.
  local mmh_gateway_entry="$SERVER_DIR/mmh-unix-server.cjs"
  if [ -f "$mmh_gateway_entry" ] && { [ -n "\${MMH_GATEWAY_SOCKET_PATH:-}" ] || [ -n "\${TRIM_APPDEST:-}" ]; }; then
    export MMH_GATEWAY_SOCKET_PATH="\${MMH_GATEWAY_SOCKET_PATH:-$TRIM_APPDEST/app.sock}"
    # Must follow PORT. Keeping a hardcoded 7777 here means changing the service
    # port never frees 7777: the gateway would still listen on it and collide
    # with whatever the host already runs there.
    export MMH_LOCAL_TCP_PORT="\${MMH_LOCAL_TCP_PORT:-\${PORT:-${fnosDefaultPort}}}"
    # fnOS app-center review (v0.1.94 rejection): a unified-gateway app must not
    # bind a TCP port on all interfaces. Default the compatibility port to
    # loopback only; the App Center settings page ("监听方式") or an explicit
    # MMH_LOCAL_TCP_HOST=0.0.0.0 opt-in restores LAN access for MCP/API clients.
    export MMH_LOCAL_TCP_HOST="\${MMH_LOCAL_TCP_HOST:-127.0.0.1}"
    # The fnOS build bakes Next's basePath to /app/mmh; the launcher reads this
    # to inject the prefix on the local TCP compatibility port (LAN/Android
    # clients hit "/" without it) while leaving the gateway socket untouched.
    export MMH_BASE_PATH="\${MMH_BASE_PATH:-/app/mmh}"
    if [ "$init_status" -eq 78 ]; then
      start_startup_error_page
      exit 1
    fi
    nohup "$NODE_BIN" "$mmh_gateway_entry" >>"$LOG_FILE" 2>&1 &
  else
    if [ "$init_status" -eq 78 ]; then
      start_startup_error_page
      exit 1
    fi
    nohup "$NODE_BIN" "$SERVER_DIR/server.js" >>"$LOG_FILE" 2>&1 &
  fi
  echo "$!" > "$PID_FILE"
}

stop_leftover_mmh_server () {
  local pid cwd cmd dest appname
  dest="\${APP_DEST:-}"
  appname="\${TRIM_APPNAME:-mmh}"
  if [ -z "$dest" ] && command -v resolve_app_dest >/dev/null 2>&1; then
    dest="$(resolve_app_dest 2>/dev/null || true)"
  fi
  [ -n "$dest" ] || dest="/vol1/@appcenter/$appname"
  for pid in /proc/[0-9]*; do
    [ -d "$pid" ] || continue
    pid="\${pid#/proc/}"
    cmd="$(cat "/proc/$pid/cmdline" 2>/dev/null | tr '\\0' ' ' || true)"
    [ -n "$cmd" ] || continue
    case "$cmd" in
      *next-server*|*server/server.js*|*mmh-unix-server.cjs*)
        ;;
      *)
        continue
        ;;
    esac
    cwd="$(readlink "/proc/$pid/cwd" 2>/dev/null || true)"
    case "$cmd $cwd" in
      *"deleted"*|*"$dest"*|*@appcenter/"$appname"*|*/var/apps/"$appname"*)
        kill "$pid" >/dev/null 2>&1 || true
        ;;
    esac
  done
}

wait_listen_port_free () {
  local port i
  port="\${PORT:-}"
  if [ -z "$port" ]; then
    port="$(read_env_value PORT 2>/dev/null || true)"
  fi
  port="\${port:-${fnosDefaultPort}}"
  i=0
  while [ "$i" -lt 20 ]; do
    if command -v ss >/dev/null 2>&1 && ss -ltn 2>/dev/null | grep -E ":\${port}([[:space:]]|$)" >/dev/null; then
      sleep 0.5
      i=$((i + 1))
      continue
    fi
    if ! command -v ss >/dev/null 2>&1; then
      if grep -Eq ":$(printf '%04X' "$port") .* 0A " /proc/net/tcp /proc/net/tcp6 2>/dev/null; then
        sleep 0.5
        i=$((i + 1))
        continue
      fi
    fi
    return 0
  done
  echo "MMH stop timed out waiting for port $port" >&2
  return 1
}

stop_app () {
  if [ -f "$PID_FILE" ]; then
    local pid i
    pid="$(cat "$PID_FILE")"
    kill "$pid" >/dev/null 2>&1 || true
    i=0
    while kill -0 "$pid" >/dev/null 2>&1 && [ "$i" -lt 20 ]; do
      sleep 0.25
      i=$((i + 1))
    done
    if kill -0 "$pid" >/dev/null 2>&1; then
      kill -9 "$pid" >/dev/null 2>&1 || true
    fi
    rm -f "$PID_FILE"
  fi
  # 启动失败时留下的说明页也占着网关 socket / 本地端口，必须先收掉，否则下一次
  # 启动会卡在 wait_listen_port_free 或者干脆被旧页面的 socket 顶住。
  local error_pid
  if [ -f "$DATA_DEST/startup-error-page.pid" ]; then
    error_pid="$(cat "$DATA_DEST/startup-error-page.pid" 2>/dev/null || true)"
    if [ -n "$error_pid" ] && kill -0 "$error_pid" >/dev/null 2>&1; then
      kill "$error_pid" >/dev/null 2>&1 || true
    fi
    rm -f "$DATA_DEST/startup-error-page.pid"
  fi
  stop_leftover_mmh_server
  wait_listen_port_free || true
}

status_app () {
  if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" >/dev/null 2>&1; then
    exit 0
  fi
  exit 3
}

log_app () {
  if [ -f "$LOG_FILE" ]; then
    tail -n "\${2:-100}" "$LOG_FILE"
    exit $?
  fi
  echo "log not found: $LOG_FILE" >&2
  exit 1
}

case "\${1:-status}" in
start)
  start_app
  ;;
stop)
  stop_app
  ;;
status)
  status_app
  ;;
log)
  log_app "\${2:-100}"
  ;;
*)
  exit 1
  ;;
esac
`, 0o755);

const noopLifecycle = `#!/bin/bash

exit 0
`;

const settingsLifecycle = `#!/bin/bash
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
if [ -z "\${TRIM_APPNAME:-}" ]; then
    TRIM_APPNAME=mmh
fi
if [ -f "$SCRIPT_DIR/app-layout" ]; then
    . "$SCRIPT_DIR/app-layout"
    if ! ensure_app_ready; then
        echo "MMH payload extract failed during install/upgrade" >&2
        exit 1
    fi
fi
if [ -f "$SCRIPT_DIR/apply-settings" ]; then
    . "$SCRIPT_DIR/apply-settings"
    write_env_file "$(prepare_install_port)" "\${wizard_node_bin:-}" >/dev/null
fi

exit 0
`;

const configCallbackLifecycle = `#!/bin/bash
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
if [ -z "\${TRIM_APPNAME:-}" ]; then
    TRIM_APPNAME=mmh
fi
if [ -f "$SCRIPT_DIR/app-layout" ]; then
    . "$SCRIPT_DIR/app-layout"
    if ! ensure_app_ready; then
        echo "MMH payload extract failed during config change" > "\${TRIM_TEMP_LOGFILE:-/dev/null}" 2>/dev/null || true
        exit 1
    fi
    if [ -z "\${TRIM_APPDEST:-}" ] || [ ! -d "\${TRIM_APPDEST}" ]; then
        TRIM_APPDEST="$(resolve_app_dest)"
        export TRIM_APPDEST
    fi
fi
if [ ! -f "$SCRIPT_DIR/apply-settings" ]; then
    exit 0
fi
. "$SCRIPT_DIR/apply-settings"

LOG_TARGET="\${TRIM_TEMP_LOGFILE:-/dev/null}"
NEW_PORT="$(printf '%s' "\${wizard_port:-}" | tr -d '[:space:]')"
NEW_NODE_BIN="$(printf '%s' "\${wizard_node_bin:-}" | tr -d '[:space:]')"
# 监听方式：keep 表示不动已有配置（app 设置页每次打开都回填 keep，不能
# 把它当成「仅本机」），loopback / lan 才是显式选择。
NEW_LAN_BIND="$(printf '%s' "\${wizard_lan_bind:-}" | tr -d '[:space:]')"
NEW_LAN_HOST=""
case "$NEW_LAN_BIND" in
    lan) NEW_LAN_HOST="0.0.0.0" ;;
    loopback) NEW_LAN_HOST="127.0.0.1" ;;
    *) NEW_LAN_HOST="" ;;
esac
${externalNode ? '[ -n "$NEW_PORT" ] || NEW_PORT="$(read_env_value PORT 2>/dev/null || true)"' : '[ -n "$NEW_PORT" ] || exit 0'}

case "$NEW_PORT" in
    *[!0-9]*)
        echo "Service port must be numeric: $NEW_PORT" > "$LOG_TARGET" 2>/dev/null || true
        exit 1
        ;;
esac
if [ "$NEW_PORT" -lt 1000 ] || [ "$NEW_PORT" -gt 65535 ]; then
    echo "Service port must be between 1000 and 65535: $NEW_PORT" > "$LOG_TARGET" 2>/dev/null || true
    exit 1
fi

"$SCRIPT_DIR/main" stop >/dev/null 2>&1 || true
write_env_file "$NEW_PORT" "${externalNode ? '$NEW_NODE_BIN' : ''}" "$NEW_LAN_HOST" >/dev/null
"$SCRIPT_DIR/main" start

exit 0
`;

// 0.1.95 起兼容端口默认只绑回环（飞牛审核要求）。0.1.94 及更早的安装默认对
// 局域网开放，升级不该悄悄切断既有客户端（MCP / API / 手机）。upgrade_init 在
// 新 payload 铺开之前运行，这时读到的载荷版本还是旧的；据此记一个「沿用直连」
// 标记，由 upgrade_callback 的 write_env_file 写进 mmh.env。全新安装和
// 0.1.95+ 的安装都不会命中，审核看到的默认行为仍是仅回环。
const lanDirectInheritLifecycle = `
record_lan_direct_inherit() {
    local old_version="" manifest
    [ -f "$data_root/data/mmh.db" ] || return 0
    if [ -f "$data_root/mmh.env" ] && grep -q '^MMH_LOCAL_TCP_HOST=' "$data_root/mmh.env" 2>/dev/null; then
        return 0
    fi
    if command -v payload_version_of >/dev/null 2>&1; then
        old_version="$(payload_version_of 2>/dev/null || true)"
    fi
    if [ -z "$old_version" ]; then
        manifest="$(resolve_app_dest 2>/dev/null || true)/manifest"
        if [ -f "$manifest" ]; then
            old_version="$(sed -n 's/^version=//p' "$manifest" | head -n 1 | tr -d '[:space:]')"
        fi
    fi
    if [ -n "$old_version" ] && command -v version_lt >/dev/null 2>&1 && version_lt "$old_version" "0.1.95"; then
        : > "$data_root/.lan-direct-inherit" 2>/dev/null || true
        echo "MMH: upgrading from $old_version keeps the LAN-direct compatibility port (0.0.0.0); change it in App Center > ${displayName} > Settings." >&2
    fi
}
record_lan_direct_inherit
`;

const backupLifecycle = (reason) => `#!/bin/bash
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
if [ -f "$SCRIPT_DIR/app-layout" ]; then
    . "$SCRIPT_DIR/app-layout"
fi

if [ -z "\${TRIM_APPNAME:-}" ]; then
    TRIM_APPNAME=mmh
fi

resolve_data_root() {
    if [ -n "\${TRIM_PKGVAR:-}" ]; then
        echo "$TRIM_PKGVAR"
        return 0
    fi
    if [ -n "\${TRIM_DATADEST:-}" ]; then
        dirname "$TRIM_DATADEST"
        return 0
    fi
    if command -v resolve_pkgvar >/dev/null 2>&1; then
        resolve_pkgvar
        return 0
    fi

    local d
    for d in /vol*/@appdata/"$TRIM_APPNAME" /usr/local/apps/@appdata/"$TRIM_APPNAME"; do
        [ -d "$d" ] && echo "$d" && return 0
    done
    return 1
}

data_root="$(resolve_data_root 2>/dev/null || true)"
[ -n "$data_root" ] || exit 0
[ -d "$data_root" ] || exit 0
[ -f "$data_root/data/mmh.db" ] || exit 0
${reason === "upgrade" ? lanDirectInheritLifecycle : ""}
parent_dir="$(dirname "$data_root")"
backup_root=""
if command -v ensure_out_of_tree_backup_root >/dev/null 2>&1; then
    backup_root="$(ensure_out_of_tree_backup_root "$data_root" 2>/dev/null || true)"
fi
if [ -z "$backup_root" ]; then
    for candidate in "$parent_dir/$TRIM_APPNAME-upgrade-backups" "$data_root/upgrade-backups"; do
        if mkdir -p "$candidate" 2>/dev/null && [ -w "$candidate" ]; then
            backup_root="$candidate"
            break
        fi
    done
fi
[ -n "$backup_root" ] || exit 0
stamp="$(date +%Y%m%d-%H%M%S)"
target="$backup_root/${reason}-$stamp"

mkdir -p "$target/appdata"
cp -a "$data_root/data" "$target/appdata/data"
for file in "$data_root/mmh.env" "$data_root/.port" "$data_root/mmh-system-password.txt" "$data_root/mmh-session-secret.txt"; do
    if [ -f "$file" ]; then
        cp -a "$file" "$target/appdata/"
    fi
done
if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$data_root/data/mmh.db" > "$target/mmh.db.sha256"
fi

echo "MMH app data backed up to $target"
exit 0
`;

// cmd/uninstall_callback consumes the uninstall wizard choice. The system App
// Center injects wizard fields as lowercase env vars; CLI uninstalls (the FN
// soft-store client's uninstall+reinstall update flow) never pass them, so the
// default branch keeps data and silent updates are unaffected. Deletion only
// happens on an explicit wizard_delete_data=true. That path wipes immediately
// and does not require a pre-delete backup; fail closed if mmh.db is still
// present after the wipe. uninstall_init may still copy a safety backup for
// keep-data / CLI uninstalls, but this callback does not depend on it.
const uninstallCallbackLifecycle = `#!/bin/bash
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
if [ -f "$SCRIPT_DIR/app-layout" ]; then
    . "$SCRIPT_DIR/app-layout"
fi

if [ -z "\${TRIM_APPNAME:-}" ]; then
    TRIM_APPNAME=mmh
fi

if [ "\${wizard_delete_data:-false}" != "true" ]; then
    echo "wizard_delete_data not true; keeping MMH user data"
    exit 0
fi

resolve_data_root() {
    if [ -n "\${TRIM_PKGVAR:-}" ]; then
        echo "\${TRIM_PKGVAR}"
        return 0
    fi
    if [ -n "\${TRIM_DATADEST:-}" ]; then
        dirname "\${TRIM_DATADEST}"
        return 0
    fi
    if command -v resolve_pkgvar >/dev/null 2>&1; then
        resolve_pkgvar
        return 0
    fi

    local d
    for d in /vol*/@appdata/"\$TRIM_APPNAME" /usr/local/apps/@appdata/"\$TRIM_APPNAME"; do
        [ -d "$d" ] && echo "$d" && return 0
    done
    return 1
}

data_root="$(resolve_data_root 2>/dev/null || true)"
[ -n "$data_root" ] || exit 0
[ -d "$data_root" ] || exit 0

chmod -R u+w "$data_root" 2>/dev/null || true
find "$data_root" -mindepth 1 -maxdepth 1 -exec rm -rf {} + 2>/dev/null || true
if [ -e "$data_root/data/mmh.db" ]; then
    echo "MMH delete-data failed: user data still present under $data_root" >&2
    exit 1
fi
echo "MMH user data deleted from $data_root"
exit 0
`;

for (const name of [
  "install_init",
  "config_init",
]) {
  write(path.join(stageDir, "cmd", name), noopLifecycle, 0o755);
}
for (const name of [
  "install_callback",
  "upgrade_callback",
]) {
  write(path.join(stageDir, "cmd", name), settingsLifecycle, 0o755);
}
write(path.join(stageDir, "cmd", "config_callback"), configCallbackLifecycle, 0o755);
write(path.join(stageDir, "cmd", "upgrade_init"), backupLifecycle("upgrade"), 0o755);
write(path.join(stageDir, "cmd", "uninstall_init"), backupLifecycle("uninstall"), 0o755);
write(path.join(stageDir, "cmd", "uninstall_callback"), uninstallCallbackLifecycle, 0o755);

const standaloneDir = path.join(root, ".next", "standalone");
const staticDir = path.join(root, ".next", "static");
const publicDir = path.join(root, "public");

if (fs.existsSync(standaloneDir)) {
  standaloneAppDir = findStandaloneAppDir(standaloneDir);
  copyDir(standaloneAppDir, path.join(stageDir, "app", "server"));
  // Next standalone tracing omits this directory even though the production
  // server resolves its webpack aliases while loading the runtime config.
  copyDir(
    path.join(root, "node_modules", "next", "dist", "compiled", "webpack"),
    path.join(stageDir, "app", "server", "node_modules", "next", "dist", "compiled", "webpack"),
  );
  write(path.join(stageDir, "app", "server", ".mmh-version"), `${version}\n`);
  const runtimePackageJson = path.join(stageDir, "app", "server", "package.json");
  if (fs.existsSync(runtimePackageJson)) {
    const runtimePkg = JSON.parse(fs.readFileSync(runtimePackageJson, "utf8"));
    runtimePkg.version = version;
    // 应用内「本版说明」= 各渠道共用的更新说明（fnOS 应用中心 / 软仓 / FnDepot / 群晖
    // 展示的是同一份），必须显式注入：stage 里的 package.json 可能来自更早的构建。
    runtimePkg.mmhFnosManifestChangelog = manifestChangelog;
    // mmhReleaseNotes 仍是 GitHub Release 正文（含安装说明），应用内面板不再用它。
    runtimePkg.mmhReleaseNotes = runtimeReleaseNotes;
    if (packageReleaseNotesI18n) {
      runtimePkg.mmhReleaseNotesI18n = packageReleaseNotesI18n;
    } else {
      // 没有译文时删掉字段，避免把上一次构建的过期 / 空译文带进包里。
      delete runtimePkg.mmhReleaseNotesI18n;
    }
    write(runtimePackageJson, JSON.stringify(runtimePkg, null, 2));
  }
  for (const envFile of [".env", ".env.local", ".env.production", ".env.development"]) {
    fs.rmSync(path.join(stageDir, "app", "server", envFile), { force: true });
  }
  copyDir(staticDir, path.join(stageDir, "app", "server", ".next", "static"));
  copyFnosPublicAssets(publicDir, path.join(stageDir, "app", "server", "public"));
  copyDir(path.join(root, "prisma"), path.join(stageDir, "app", "server", "prisma"));
  copyFile(path.join(root, "prisma.config.ts"), path.join(stageDir, "app", "server", "prisma.config.ts"));
  prunePreFloorMigrations(path.join(stageDir, "app", "server", "prisma", "migrations"));
  pruneStagedServer(path.join(stageDir, "app", "server"));
  // fnOS unified-gateway entrypoint: ships alongside server.js and is launched
  // in gateway mode (Unix socket + local TCP port). Not used by Docker/Synology.
  copyFile(
    path.join(root, "scripts", "fnos", "mmh-unix-server.cjs"),
    path.join(stageDir, "app", "server", "mmh-unix-server.cjs"),
  );
  const initSql = path.join(stageDir, "app", "server", "prisma", "native-init.sql");
  const diff = run(process.execPath, [
    prismaCli,
    "migrate",
    "diff",
    "--from-empty",
    "--to-schema",
    path.join(root, "prisma", "schema.native.prisma"),
    "--script",
    "--output",
    initSql,
  ], { stdio: "inherit" });
  if (diff.status !== 0) {
    if (diff.error) console.error(diff.error.message);
    process.exit(diff.status || 1);
  }
  write(path.join(stageDir, "app", "server", "scripts", "init-sqlite.cjs"), `const fs = require("node:fs");
const path = require("node:path");
const Database = require("better-sqlite3");

const MIGRATIONS = [
  {
    // 标签停用（2026-12-04）：停用的标签不再出现在标签选择列表里，历史记录上的
    // 关联保留。与 prisma/migrations/20261204_add_tag_is_active 同义。
    // 漏掉这段：升级后的库读写标签会报 "no such column: isActive"。
    version: "20261204_add_tag_is_active",
    introducedIn: "0.1.94",
    description: "Add Tag.isActive for disabling tags in pickers",
    apply(db) {
      if (!tableExists(db, "Tag")) return;
      addColumnIfMissing(db, "Tag", "isActive", "BOOLEAN NOT NULL DEFAULT 1");
    },
  },
  {
    // 合并还款批次 id（2026-12-02）：同一次还款用多个资金账户时，几笔转账共用同一个
    // transferGroupId，明细按它折叠成一行展示（账务仍是一笔一个资金账户）。
    // 漏掉这段：升级后的库新建 / 读取转账会报 "no such column: transferGroupId"。
    version: "20261202_add_transfer_group_id",
    description: "Add transactions.transferGroupId for combined repayment display folding",
    apply(db) {
      addColumnIfMissing(db, "transactions", "transferGroupId", "TEXT");
      db.exec('CREATE INDEX IF NOT EXISTS "transactions_transferGroupId_idx" ON "transactions"("transferGroupId")');
    },
  },
  {
    // 固定资产扩展属性与折旧（2026-11-15 用户裁定）：生产日期 / 重量（含单位）、
    // 折旧方式 / 折旧年限（月）/ 残值 / 累计折旧（折损）。口径实现在
    // src/lib/fixed-asset-depreciation.ts（none = 手填，straight_line = 按年限直线推算）。
    // 漏掉这段：升级后的库打开固定资产编辑/处置会报 "no such column: accumulatedDepreciation"。
    // 新增列都有默认值，存量资产不回填。
    version: "20261115_add_fixed_asset_depreciation",
    // introducedIn 只给「旧程序必须被挡住」的判断用：账本里出现这条迁移、而当前
    // payload 不认识它时，中文提示就能直接说"请升级到 0.1.86 或更新"，而不是让
    // 用户对着 20261115_xxx 猜。0.1.86 是第一个带这组迁移的发布包（0.1.85 不含）。
    introducedIn: "0.1.86",
    description: "Add productionDate / weight / depreciation columns to PropertyAsset",
    apply(db) {
      for (const table of ["PropertyAsset", "property_assets"]) {
        if (!tableExists(db, table)) continue;
        addColumnIfMissing(db, table, "productionDate", "DATETIME");
        addColumnIfMissing(db, table, "weight", "DECIMAL(18,3)");
        addColumnIfMissing(db, table, "weightUnit", "TEXT");
        addColumnIfMissing(db, table, "depreciationMethod", "TEXT NOT NULL DEFAULT 'none'");
        addColumnIfMissing(db, table, "usefulLifeMonths", "INTEGER");
        addColumnIfMissing(db, table, "salvageValue", "DECIMAL(18,2) NOT NULL DEFAULT 0");
        addColumnIfMissing(db, table, "accumulatedDepreciation", "DECIMAL(18,2) NOT NULL DEFAULT 0");
      }
    },
  },
  {
    // 信用卡分期「期供行落库水位」（2026-11-15）：计划记住已经落地到第几期，
    // materialize 只落 installmentNo > 水位的期，用户删掉的期（软删 / 回收站彻底删除）
    // 都不会被补回来。存量不回填：水位 0 时历史期仍会被逐期判重跳过，第一次运行
    // 就把水位推到最大到期期号（自愈），与 PG 迁移 20261115 同义。
    // 漏掉这段：升级后的库跑分期落地会报 "no such column: materializedThroughNo"
    // （materialize 查计划整行，缺列直接抛错）。
    version: "20261115_add_installment_materialized_watermark",
    introducedIn: "0.1.86",
    description: "Add CreditCardInstallmentPlan.materializedThroughNo",
    apply(db) {
      if (!tableExists(db, "CreditCardInstallmentPlan")) return;
      addColumnIfMissing(db, "CreditCardInstallmentPlan", "materializedThroughNo", "INTEGER NOT NULL DEFAULT 0");
    },
  },
  {
    // 每期本金自定义排期（2026-11-24 用户裁定）：允许逐期调整每期本金，保存时校验
    // 各期合计 = 分期金额。列存 JSON number[]，NULL 表示等额分摊（老口径）。
    // 漏掉这段：升级后的库跑分期落地 / 打开账单分期会报
    // "no such column: principalScheduleJson"（materialize 查计划整行）。
    version: "20261124_add_installment_principal_schedule",
    introducedIn: "0.1.90",
    description: "Add CreditCardInstallmentPlan.principalScheduleJson",
    apply(db) {
      if (!tableExists(db, "CreditCardInstallmentPlan")) return;
      addColumnIfMissing(db, "CreditCardInstallmentPlan", "principalScheduleJson", "TEXT");
    },
  },
  {
    // 贵金属行情（2026-11-13）：持仓新增 latestPrice / latestPriceDate / priceSource。
    // 三列可空，存量持仓没有行情时读取侧回退 unitPrice（最后一笔成交价）。
    // 漏掉这段：升级后的库读贵金属持仓会报 "no such column: latestPrice"。
    version: "20261113_add_metal_latest_price",
    description: "Add latestPrice / latestPriceDate / priceSource to PreciousMetalHolding",
    apply(db) {
      if (tableExists(db, "PreciousMetalHolding")) {
        addColumnIfMissing(db, "PreciousMetalHolding", "latestPrice", "DECIMAL(20,6)");
        addColumnIfMissing(db, "PreciousMetalHolding", "latestPriceDate", "DATETIME");
        addColumnIfMissing(db, "PreciousMetalHolding", "priceSource", "TEXT");
      }
    },
  },
  {
    // 账户自定义分组标签（2026-11-13 用户裁定）：用户自己起的分类名，
    // 侧边栏 / 账户下拉可以按它分组；与 groupId → AccountGroup（所有人分组）无关。
    // 可空自由文本，存量账户一律走「未分组」，不需要回填。
    version: "20261113_add_account_group_label",
    description: "Add Account.accountGroup + HouseholdPreference.accountDropdownGroupBy for account grouping",
    apply(db) {
      if (tableExists(db, "Account")) {
        addColumnIfMissing(db, "Account", "accountGroup", "TEXT");
      }
      // 账户下拉分组维度（owner / accountGroup / institution）。household-preferences
      // 是全列 findUnique，缺这一列会让首屏与侧边栏抛 "no such column"。
      if (tableExists(db, "HouseholdPreference")) {
        addColumnIfMissing(db, "HouseholdPreference", "accountDropdownGroupBy", "TEXT NOT NULL DEFAULT 'owner'");
      }
    },
  },
  {
    // 基金资金腿「出处 + 去处」统一（2026-10-17 用户裁定）：买入记 现金账户 → 基金账户，
    // 退款记 基金账户 → 现金账户，两侧账户都落库；历史单腿数据在此补齐。
    // 幂等：补齐后 toAccountId 非空，条件不再命中。
    version: "20261017_unify_fund_cash_leg_accounts",
    description: "Fill both sides of fund cash-leg TxRecords (fund account and cash account)",
    apply(db) {
      if (
        !tableExists(db, "transactions") ||
        !tableExists(db, "entry_business_links") ||
        !tableExists(db, "fund_transactions")
      ) {
        return;
      }
      // 用参数化查询：SQL 里不带反引号与反斜杠，避免在模板字符串里被二次转义。
      const refunds = db
        .prepare(
          'SELECT t.id AS txId, ft."fundAccountId" AS fundId, ft."cashAccountId" AS cashId,' +
            ' t."accountName" AS snapName,' +
            ' (SELECT a.name FROM "Account" a WHERE a.id = ft."fundAccountId") AS fundName,' +
            ' (SELECT a.name FROM "Account" a WHERE a.id = ft."cashAccountId") AS cashName' +
            ' FROM "transactions" t' +
            ' JOIN "entry_business_links" l ON l."cashEntryId" = t.id AND l."deletedAt" IS NULL' +
            ' JOIN "fund_transactions" ft ON ft.id = l."fundTransactionId"' +
            ' WHERE t."deletedAt" IS NULL AND t."source" = ? AND t."toAccountId" IS NULL' +
            ' AND ft."fundAccountId" IS NOT NULL AND ft."cashAccountId" IS NOT NULL',
        )
        .all("regular_invest_refund");
      const updateRefund = db.prepare(
        'UPDATE "transactions" SET "accountId" = ?, "accountName" = ?, "toAccountId" = ?, "toAccountName" = ? WHERE id = ?',
      );
      for (const row of refunds) {
        updateRefund.run(
          row.fundId,
          row.fundName || row.snapName || "",
          row.cashId,
          row.cashName || row.snapName || "",
          row.txId,
        );
      }

      const buys = db
        .prepare(
          'SELECT t.id AS txId, ft."fundAccountId" AS fundId,' +
            ' (SELECT a.name FROM "Account" a WHERE a.id = ft."fundAccountId") AS fundName' +
            ' FROM "transactions" t' +
            ' JOIN "entry_business_links" l ON l."cashEntryId" = t.id AND l."deletedAt" IS NULL' +
            ' JOIN "fund_transactions" ft ON ft.id = l."fundTransactionId"' +
            ' WHERE t."deletedAt" IS NULL AND t."type" = ? AND t."toAccountId" IS NULL' +
            ' AND ft."fundAccountId" IS NOT NULL' +
            ' AND (t."accountId" IS NULL OR t."accountId" <> ft."fundAccountId")',
        )
        .all("investment");
      const updateBuy = db.prepare(
        'UPDATE "transactions" SET "toAccountId" = ?, "toAccountName" = ? WHERE id = ?',
      );
      for (const row of buys) {
        updateBuy.run(row.fundId, row.fundName || "", row.txId);
      }
    },
  },
  {
    // MMH 会员邮箱：绑定当时写入，之后不随本地联系邮箱改动。
    // 绑定关系的权威标识只有 registrationPrincipalId，这里只是展示与
    // 重新匹配用的稳定来源。可空：存量账号由自愈逻辑补齐。
    version: "20261013_add_user_registration_email",
    description: "Add User.registrationEmail: MMH membership address captured at binding time",
    apply(db) {
      addColumnIfMissing(db, "User", "registrationEmail", "TEXT");
    },
  },
  {
    // 流水「对账」锁定：reconciledAt 非空 = 已对账（不可删除/修改，编辑窗只读）；
    // reconciledBalance 为历史字段（曾钉住本行事後余额当锚点，现已不再作为余额锚点）。
    // 两列都可空，存量流水全部是「未对账」，无需回填。
    version: "20261013_add_entry_reconcile",
    description: "Add TxRecord.reconciledAt/reconciledBalance: reconcile lock + legacy balance anchor",
    apply(db) {
      if (tableExists(db, "transactions")) {
        addColumnIfMissing(db, "transactions", "reconciledAt", "DATETIME");
        addColumnIfMissing(db, "transactions", "reconciledBalance", "DECIMAL(18,2)");
      }
    },
  },
  {
    // External API key capability: "read" (query only) or "write"
    // (query + bookkeeping). Defaults to "write" so keys created before this
    // column existed keep the full access they already had.
    version: "20261006_add_access_key_scope",
    description: "Add AccessKey.scope: read/write capability for external API keys",
    apply(db) {
      if (tableExists(db, "AccessKey")) {
        addColumnIfMissing(db, "AccessKey", "scope", "TEXT NOT NULL DEFAULT 'write'");
      }
    },
  },
  {
    // Owner group <-> family member data-layer link: AccountGroup.institutionId.
    // SQLite 的 FK 约束由 Prisma 侧负责（与 bond 存单列一致，这里只补列与索引）；
    // 配对数据（组↔成员互建互链）由应用层 system-task 自愈完成，不在此处造数据。
    version: "20260920_add_account_group_member_link",
    description: "Link account owner groups to family members via AccountGroup.institutionId",
    apply(db) {
      if (tableExists(db, "AccountGroup")) {
        addColumnIfMissing(db, "AccountGroup", "institutionId", "TEXT");
        db.exec('CREATE INDEX IF NOT EXISTS "AccountGroup_institutionId_idx" ON "AccountGroup"("institutionId")');
      }
    },
  },
  {
    version: "20260917_add_deposit_product_master",
    description: "Add deposit product master data and link deposits to reusable products",
    apply(db) {
      createDepositProductTables(db);
    },
  },
  {
    version: "20260917_wealth_bond_fields",
    description: "Wealth bond (chengtou) terms: productType, maturityDate, payoutFrequency, firstPayoutDate",
    apply(db) {
      if (tableExists(db, "WealthProduct")) {
        addColumnIfMissing(db, "WealthProduct", "productType", "TEXT NOT NULL DEFAULT 'standard'");
        addColumnIfMissing(db, "WealthProduct", "maturityDate", "DATETIME");
        addColumnIfMissing(db, "WealthProduct", "payoutFrequency", "TEXT");
        addColumnIfMissing(db, "WealthProduct", "firstPayoutDate", "DATETIME");
      }
    },
  },
  {
    // Bond becomes a standalone investment account type (Account.investProductType='bond').
    // SQLite stores investProductType as TEXT, so no schema change is needed here;
    // the version is registered to keep PG/SQLite migration history aligned.
    version: "20260918_add_bond_invest_account_type",
    description: "Bond as a standalone investment account type (enum value only; TEXT column needs no change)",
    apply() {},
  },
  {
    // 债券成为独立的业务行类型（EntryBusinessLink.businessType='bond'）。
    // SQLite 的 businessType 是 TEXT，无需改表结构，登记版本对齐 PG/SQLite 迁移历史。
    version: "20260919_bond_business_type",
    description: "Bond as a standalone EntryBusinessType (enum value only; TEXT column needs no change)",
    apply() {},
  },
  {
    // 债券存单粒度：买入行即一张存单，子行（付息/赎回/核销）用 sourceBondTransactionId
    // 指回存单；条款快照落在存单行上，付息按存单产生。
    // SQLite 无法用 ALTER TABLE 追加自引用外键，这里只补列与索引（与 WealthProduct.productType
    // 的处理一致），外键约束由 Postgres 迁移负责。
    version: "20260919_bond_certificate_lots",
    description: "Bond certificate (lot) granularity: sourceBondTransactionId + per-lot term snapshot",
    apply(db) {
      if (tableExists(db, "bond_transactions")) {
        addColumnIfMissing(db, "bond_transactions", "sourceBondTransactionId", "TEXT");
        addColumnIfMissing(db, "bond_transactions", "termDays", "INTEGER");
        addColumnIfMissing(db, "bond_transactions", "maturityDate", "DATETIME");
        addColumnIfMissing(db, "bond_transactions", "payoutFrequency", "TEXT");
        addColumnIfMissing(db, "bond_transactions", "firstPayoutDate", "DATETIME");
        addColumnIfMissing(db, "bond_transactions", "interestCalcBasis", "TEXT");
        db.exec("CREATE INDEX IF NOT EXISTS \\"bond_transactions_sourceBondTransactionId_idx\\" ON \\"bond_transactions\\"(\\"sourceBondTransactionId\\")");
      }
    },
  },
  {
    version: "20260913_user_auth_version",
    description: "Add User.authVersion for global session invalidation on credential changes",
    apply(db) {
      addColumnIfMissing(db, "User", "authVersion", "INTEGER NOT NULL DEFAULT 1");
    },
  },
  {
    version: "20260812_account_note",
    description: "Add Account.note freeform remark",
    apply(db) {
      addColumnIfMissing(db, "Account", "note", "TEXT");
    },
  },
  {
    version: "20260812_user_session_days",
    description: "Add UserSettings.sessionDays login retention setting",
    apply(db) {
      addColumnIfMissing(db, "UserSettings", "sessionDays", "INTEGER NOT NULL DEFAULT 30");
    },
  },
  {
    version: "20260811_stock_domain",
    description: "Add stock core tables",
    apply(db) {
      createStockDomainTables(db);
    },
  },
  {
    version: "20260812_stock_reference_tables",
    description: "Add stock market fee rules and brokerage catalog",
    apply(db) {
      createStockReferenceTables(db);
    },
  },
  {
    version: "20260812_statement_recognition_rules",
    description: "Add unified statement recognition rules",
    apply(db) {
      createStatementRecognitionRulesTable(db);
    },
  },
  {
    version: "20260813_zz_unify_statement_learning_rules",
    description: "Move legacy statement category rules into recognition rules",
    apply(db) {
      migrateLegacyStatementCategoryRules(db);
    },
  },
  {
    version: "20260814_fix_property_cash_entry_fk",
    description: "Point property_transactions.cashEntryId at transactions instead of TxRecord",
    apply(db) {
      rebuildPropertyTransactionsCashEntryFk(db);
    },
  },
  {
    version: "20260819_add_category_sort_order",
    description: "Add Category.sortOrder for stable category ordering",
    apply(db) {
      addCategorySortOrder(db);
    },
  },
  {
    version: "20260820_add_ai_model_api_mode",
    description: "Add AiModel.apiMode provider mode",
    apply(db) {
      if (tableExists(db, "AiModel")) {
        addColumnIfMissing(db, "AiModel", "apiMode", "TEXT NOT NULL DEFAULT 'chat'");
      }
    },
  },
  {
    version: "20260823_add_entry_origin",
    description: "Add transaction entry origin fields",
    apply(db) {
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
        if (tableExists(db, tableName)) {
          addColumnIfMissing(db, tableName, "entryOrigin", "TEXT NOT NULL DEFAULT 'manual'");
        }
      }
    },
  },
  {
    version: "20260825_add_secondary_scheduled_execution_day",
    description: "Add RegularInvestPlan.secondaryExecutionDay for dual-date schedules",
    apply(db) {
      if (tableExists(db, "RegularInvestPlan")) {
        addColumnIfMissing(db, "RegularInvestPlan", "secondaryExecutionDay", "INTEGER");
      }
    },
  },
  {
    version: "20260902_add_regular_invest_plan_name",
    description: "Add RegularInvestPlan.planName for editable scheduled task names",
    apply(db) {
      if (tableExists(db, "RegularInvestPlan")) {
        addColumnIfMissing(db, "RegularInvestPlan", "planName", "TEXT");
      }
    },
  },
  {
    version: "20260903_normalize_ewallet_institution_type",
    description: "Normalize legacy wallet institutions to the payment-platform type",
    apply(db) {
      if (tableExists(db, "Institution")) {
        db.prepare("UPDATE \\"Institution\\" SET \\"type\\" = 'payment' WHERE \\"type\\" = 'ewallet'").run();
      }
    },
  },
  {
    version: "20260905_add_account_loan_type",
    description: "Add Account.loanType to classify loan accounts",
    apply(db) {
      addColumnIfMissing(db, "Account", "loanType", "TEXT");
      db.prepare(
        "UPDATE \\"Account\\" SET \\"loanType\\" = CASE WHEN \\"isConsumerLoan\\" = 1 THEN 'consumer' ELSE 'home' END WHERE \\"kind\\" = 'loan'",
      ).run();
    },
  },
  {
    version: "20260905_split_settlement_account_kind",
    description: "Split counterparty settlement accounts from institution loans",
    apply(db) {
      db.prepare("UPDATE Account SET kind = 'settlement', loanType = NULL, isConsumerLoan = 0 WHERE kind = 'loan' AND counterpartyId IS NOT NULL AND institutionId IS NULL").run();
      db.prepare("UPDATE Account SET loanType = NULL, isConsumerLoan = 0 WHERE kind = 'settlement'").run();
    },
  },
  {
    version: "20260905_add_property_mortgage_loan_account",
    description: "Link property assets to a mortgage loan account",
    apply(db) {
      if (tableExists(db, "property_assets")) {
        addColumnIfMissing(db, "property_assets", "mortgageLoanAccountId", "TEXT");
        db.exec("CREATE INDEX IF NOT EXISTS \\"property_assets_householdId_mortgageLoanAccountId_idx\\" ON \\"property_assets\\"(\\"householdId\\", \\"mortgageLoanAccountId\\")");
      }
    },
  },
  {
    version: "20260906_restore_counterparty_settlement_kind",
    description: "Restore counterparty-owned settlement accounts after loan split",
    apply(db) {
      db.prepare("UPDATE Account SET kind = 'settlement', loanType = NULL, isConsumerLoan = 0 WHERE kind = 'loan' AND counterpartyId IS NOT NULL AND institutionId IS NULL").run();
      db.prepare("UPDATE Account SET loanType = NULL, isConsumerLoan = 0 WHERE kind = 'settlement'").run();
    },
  },
  {
    version: "20260907_normalize_counterparty_settlement_accounts",
    description: "Normalize all legacy counterparty-owned loan accounts to settlement",
    apply(db) {
      db.prepare("UPDATE Account SET kind = 'settlement', institutionId = NULL, loanType = NULL, isConsumerLoan = 0 WHERE kind = 'loan' AND counterpartyId IS NOT NULL").run();
      db.prepare("UPDATE Account SET institutionId = NULL, loanType = NULL, isConsumerLoan = 0 WHERE kind = 'settlement'").run();
    },
  },
  {
    version: "20260909_add_billing_day_tx_period",
    description: "Add Account.billingDayTxPeriod: billing-day transactions count into current or next statement",
    apply(db) {
      addColumnIfMissing(db, "Account", "billingDayTxPeriod", "TEXT NOT NULL DEFAULT 'current'");
    },
  },
  {
    version: "20260910_add_tx_original_currency_location",
    description: "Add transactions.originalCurrency/originalAmount (settlement facts) and locationId/locationName (tx place)",
    apply(db) {
      addColumnIfMissing(db, "transactions", "originalCurrency", "TEXT");
      addColumnIfMissing(db, "transactions", "originalAmount", "DECIMAL");
      addColumnIfMissing(db, "transactions", "locationId", "TEXT");
      addColumnIfMissing(db, "transactions", "locationName", "TEXT");
    },
  },
  {
    version: "20260910_add_reimbursement_tables",
    description: "Create reimbursement tables: reimbursement forms generated from advance records",
    apply(db) {
      db.exec([
        \`CREATE TABLE IF NOT EXISTS "reimbursements" ("id" TEXT NOT NULL PRIMARY KEY, "householdId" TEXT NOT NULL, "title" TEXT NOT NULL, "counterpartyId" TEXT NOT NULL, "counterpartyName" TEXT NOT NULL, "status" TEXT NOT NULL DEFAULT 'pending', "totalAmount" DECIMAL NOT NULL, "reimbursedDate" DATETIME, "cashAccountId" TEXT, "cashAccountName" TEXT, "note" TEXT, "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, "deletedAt" DATETIME, CONSTRAINT "reimbursements_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "Household"("id") ON DELETE CASCADE ON UPDATE CASCADE)\`,
        \`CREATE INDEX IF NOT EXISTS "reimbursements_householdId_status_idx" ON "reimbursements"("householdId", "status")\`,
        \`CREATE INDEX IF NOT EXISTS "reimbursements_householdId_counterpartyId_status_idx" ON "reimbursements"("householdId", "counterpartyId", "status")\`,
        \`CREATE TABLE IF NOT EXISTS "reimbursement_items" ("id" TEXT NOT NULL PRIMARY KEY, "reimbursementId" TEXT NOT NULL, "txRecordId" TEXT NOT NULL, "advanceAccountId" TEXT NOT NULL, "amount" DECIMAL NOT NULL, "entryDate" DATETIME NOT NULL, "categoryName" TEXT, "note" TEXT, "invoiceCode" TEXT, "invoiceNumber" TEXT, "invoiceAmount" DECIMAL, "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "reimbursement_items_reimbursementId_fkey" FOREIGN KEY ("reimbursementId") REFERENCES "reimbursements"("id") ON DELETE CASCADE ON UPDATE CASCADE)\`,
        \`CREATE UNIQUE INDEX IF NOT EXISTS "reimbursement_items_txRecordId_key" ON "reimbursement_items"("txRecordId")\`,
        \`CREATE INDEX IF NOT EXISTS "reimbursement_items_reimbursementId_idx" ON "reimbursement_items"("reimbursementId")\`,
        \`CREATE INDEX IF NOT EXISTS "reimbursement_items_advanceAccountId_idx" ON "reimbursement_items"("advanceAccountId")\`,
      ].join(";"));
    },
  },
  {
    version: "20260921_add_counterparty_reimbursable",
    description: "Add Counterparty.isReimbursable for reimbursement entry points",
    apply(db) {
      if (tableExists(db, "Counterparty")) {
        addColumnIfMissing(db, "Counterparty", "isReimbursable", "BOOLEAN NOT NULL DEFAULT 0");
      }
    },
  },
  {
    version: "20260921_add_reimbursement_attachments_and_trip_legs",
    description: "Add reimbursement attachments and travel-leg fields",
    apply(db) {
      if (tableExists(db, "reimbursements")) {
        addColumnIfMissing(db, "reimbursements", "attachmentCount", "INTEGER");
      }
      if (tableExists(db, "reimbursement_items")) {
        addColumnIfMissing(db, "reimbursement_items", "fromPlace", "TEXT");
        addColumnIfMissing(db, "reimbursement_items", "toPlace", "TEXT");
        addColumnIfMissing(db, "reimbursement_items", "vehicle", "TEXT");
      }
    },
  },
  {
    version: "20260921_add_reimbursement_kind_and_travel",
    description: "Add reimbursement kind, travel fields, expense items, and nullable source links",
    apply(db) {
      if (tableExists(db, "reimbursements")) {
        addColumnIfMissing(db, "reimbursements", "kind", "TEXT NOT NULL DEFAULT 'advance'");
        addColumnIfMissing(db, "reimbursements", "travelStartDate", "DATETIME");
        addColumnIfMissing(db, "reimbursements", "travelEndDate", "DATETIME");
        addColumnIfMissing(db, "reimbursements", "travelReason", "TEXT");
      }
      if (tableExists(db, "reimbursement_items")) {
        addColumnIfMissing(db, "reimbursement_items", "expenseItem", "TEXT");
        rebuildReimbursementItemsNullableSources(db);
      }
    },
  },
  {
    version: "20260925_add_reimbursement_advance_account",
    description: "Add reimbursement advance account and safely backfill single-account documents",
    apply(db) {
      if (!tableExists(db, "reimbursements")) return;
      addColumnIfMissing(db, "reimbursements", "advanceAccountId", "TEXT");
      db.exec("CREATE INDEX IF NOT EXISTS reimbursements_householdId_advanceAccountId_status_idx ON reimbursements(householdId, advanceAccountId, status)");
      if (!tableExists(db, "reimbursement_items")) return;
      db.exec(
        "UPDATE reimbursements AS r SET advanceAccountId = (" +
          "SELECT MIN(ri.advanceAccountId) FROM reimbursement_items AS ri WHERE ri.reimbursementId = r.id" +
          ") WHERE r.advanceAccountId IS NULL AND EXISTS (" +
          "SELECT 1 FROM reimbursement_items AS ri WHERE ri.reimbursementId = r.id" +
          " GROUP BY ri.reimbursementId" +
          " HAVING COUNT(*) = COUNT(ri.advanceAccountId) AND COUNT(DISTINCT ri.advanceAccountId) = 1" +
          ")",
      );
    },
  },
  {
    version: "20260926_add_reimbursement_approved_amount",
    description: "Add optional approved amount to reimbursement documents",
    apply(db) {
      if (tableExists(db, "reimbursements")) {
        addColumnIfMissing(db, "reimbursements", "approvedAmount", "DECIMAL");
      }
    },
  },
  {
    version: "20260926_reimbursement_travel_amount_columns",
    description: "Add editable travel amount columns to reimbursement rows",
    apply(db) {
      if (!tableExists(db, "reimbursement_items")) return;
      addColumnIfMissing(db, "reimbursement_items", "outsideTransportAmount", "DECIMAL");
      addColumnIfMissing(db, "reimbursement_items", "cityTransportAmount", "DECIMAL");
      addColumnIfMissing(db, "reimbursement_items", "subsidyAmount", "DECIMAL");
      addColumnIfMissing(db, "reimbursement_items", "lodgingAmount", "DECIMAL");
      db.exec("UPDATE reimbursement_items SET outsideTransportAmount = amount WHERE expenseItem IN ('transport', 'ticketing', 'toll', 'refundFee', 'insurance') AND outsideTransportAmount IS NULL");
      db.exec("UPDATE reimbursement_items SET cityTransportAmount = amount WHERE expenseItem IN ('cityTransport', 'parking') AND cityTransportAmount IS NULL");
      db.exec("UPDATE reimbursement_items SET subsidyAmount = amount WHERE expenseItem IN ('subsidy', 'meal') AND subsidyAmount IS NULL");
      db.exec("UPDATE reimbursement_items SET lodgingAmount = amount WHERE expenseItem = 'lodging' AND lodgingAmount IS NULL");
    },
  },
  {
    version: "20260926_reimbursement_batches_settlements",
    description: "Create reimbursement batches, transaction links, and settlement records",
    apply(db) {
      if (!tableExists(db, "reimbursements")) return;
      db.exec([
        "CREATE TABLE IF NOT EXISTS reimbursement_batches (id TEXT NOT NULL PRIMARY KEY, householdId TEXT NOT NULL, advanceAccountId TEXT NOT NULL, title TEXT NOT NULL, createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY (householdId) REFERENCES Household(id) ON DELETE CASCADE ON UPDATE CASCADE)",
        "CREATE INDEX IF NOT EXISTS reimbursement_batches_householdId_advanceAccountId_createdAt_idx ON reimbursement_batches(householdId, advanceAccountId, createdAt)",
        "CREATE TABLE IF NOT EXISTS reimbursement_transactions (id TEXT NOT NULL PRIMARY KEY, reimbursementId TEXT NOT NULL, txRecordId TEXT NOT NULL, createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY (reimbursementId) REFERENCES reimbursements(id) ON DELETE CASCADE ON UPDATE CASCADE)",
        "CREATE UNIQUE INDEX IF NOT EXISTS reimbursement_transactions_txRecordId_key ON reimbursement_transactions(txRecordId)",
        "CREATE INDEX IF NOT EXISTS reimbursement_transactions_reimbursementId_idx ON reimbursement_transactions(reimbursementId)",
        "CREATE TABLE IF NOT EXISTS reimbursement_settlements (id TEXT NOT NULL PRIMARY KEY, reimbursementId TEXT NOT NULL, amount DECIMAL NOT NULL, feeAmount DECIMAL NOT NULL DEFAULT 0, writeOffAmount DECIMAL NOT NULL DEFAULT 0, date DATETIME NOT NULL, cashAccountId TEXT NOT NULL, cashAccountName TEXT NOT NULL, note TEXT, createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY (reimbursementId) REFERENCES reimbursements(id) ON DELETE CASCADE ON UPDATE CASCADE)",
        "CREATE INDEX IF NOT EXISTS reimbursement_settlements_reimbursementId_date_idx ON reimbursement_settlements(reimbursementId, date)",
      ].join(";"));
      addColumnIfMissing(db, "reimbursements", "batchId", "TEXT");
      db.exec(
        "INSERT INTO reimbursement_batches (id, householdId, advanceAccountId, title, createdAt, updatedAt) " +
          "SELECT CAST(X'72625f' AS TEXT) || r.id, r.householdId, COALESCE(r.advanceAccountId, CAST(X'' AS TEXT)), r.title, r.createdAt, r.updatedAt " +
          "FROM reimbursements r WHERE r.batchId IS NULL ON CONFLICT (id) DO NOTHING",
      );
      db.exec("UPDATE reimbursements SET batchId = CAST(X'72625f' AS TEXT) || id WHERE batchId IS NULL");
      db.exec("CREATE INDEX IF NOT EXISTS reimbursements_batchId_idx ON reimbursements(batchId)");
      addColumnIfMissing(db, "reimbursement_settlements", "note", "TEXT");
      if (tableExists(db, "reimbursement_items")) {
        db.exec(
          "INSERT INTO reimbursement_transactions (id, reimbursementId, txRecordId) " +
            "SELECT CAST(X'72745f' AS TEXT) || ri.id, ri.reimbursementId, ri.txRecordId FROM reimbursement_items ri " +
            "WHERE ri.txRecordId IS NOT NULL ON CONFLICT (txRecordId) DO NOTHING",
        );
      }
    },
  },
  {
    version: "20260926_reimbursement_item_days",
    description: "Add optional day count to reimbursement items",
    apply(db) {
      if (tableExists(db, "reimbursement_items")) {
        addColumnIfMissing(db, "reimbursement_items", "days", "INTEGER");
      }
    },
  },
  {
    version: "20260926_reimbursement_settlement_note",
    description: "Add optional note to reimbursement settlements",
    apply(db) {
      if (tableExists(db, "reimbursement_settlements")) {
        addColumnIfMissing(db, "reimbursement_settlements", "note", "TEXT");
      }
    },
  },
  {
    version: "20260927_reimbursement_approval_details",
    description: "Add reimbursement approval date and note",
    apply(db) {
      if (!tableExists(db, "reimbursements")) return;
      addColumnIfMissing(db, "reimbursements", "approvalDate", "DATETIME");
      addColumnIfMissing(db, "reimbursements", "approvalNote", "TEXT");
    },
  },
  {
    version: "20260927_add_reimbursement_settlement_fee",
    description: "Add settlement fee amount to reimbursement settlements",
    apply(db) {
      if (tableExists(db, "reimbursement_settlements")) {
        addColumnIfMissing(db, "reimbursement_settlements", "feeAmount", "DECIMAL NOT NULL DEFAULT 0");
      }
    },
  },
  {
    version: "20260927_reimbursement_settlement_transactions",
    description: "Track generated reimbursement settlement transactions and balance difference mode",
    apply(db) {
      if (!tableExists(db, "reimbursement_settlements")) return;
      if (tableExists(db, "reimbursements")) {
        addColumnIfMissing(db, "reimbursements", "paymentTxRecordId", "TEXT");
      }
      addColumnIfMissing(db, "reimbursement_settlements", "feeAmount", "DECIMAL NOT NULL DEFAULT 0");
      addColumnIfMissing(db, "reimbursement_settlements", "balanceDiffMode", "TEXT NOT NULL DEFAULT 'loss'");
      db.exec("UPDATE reimbursement_settlements SET balanceDiffMode = CASE WHEN writeOffAmount > 0 THEN 'loss' ELSE 'remain' END");
      db.exec([
        "CREATE TABLE IF NOT EXISTS reimbursement_settlement_transactions (id TEXT NOT NULL PRIMARY KEY, settlementId TEXT NOT NULL, txRecordId TEXT NOT NULL, createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY (settlementId) REFERENCES reimbursement_settlements(id) ON DELETE CASCADE ON UPDATE CASCADE, FOREIGN KEY (txRecordId) REFERENCES transactions(id) ON DELETE CASCADE ON UPDATE CASCADE)",
        "CREATE UNIQUE INDEX IF NOT EXISTS reimbursement_settlement_transactions_txRecordId_key ON reimbursement_settlement_transactions(txRecordId)",
        "CREATE INDEX IF NOT EXISTS reimbursement_settlement_transactions_settlementId_idx ON reimbursement_settlement_transactions(settlementId)",
      ].join(";"));
      db.exec(
        "UPDATE reimbursements SET paymentTxRecordId = (" +
          "SELECT rst.txRecordId FROM reimbursement_settlements rs " +
          "JOIN reimbursement_settlement_transactions rst ON rst.settlementId = rs.id " +
          "JOIN transactions tx ON tx.id = rst.txRecordId AND tx.deletedAt IS NULL " +
          "WHERE rs.reimbursementId = reimbursements.id " +
          "ORDER BY rs.date DESC, rs.createdAt DESC LIMIT 1" +
        ") WHERE paymentTxRecordId IS NULL",
      );
    },
  },
  {
    version: "20260927_reimbursement_payment_transaction",
    description: "Track the current payment transaction on each reimbursement",
    apply(db) {
      if (tableExists(db, "reimbursements")) {
        addColumnIfMissing(db, "reimbursements", "paymentTxRecordId", "TEXT");
        db.exec("CREATE UNIQUE INDEX IF NOT EXISTS reimbursements_paymentTxRecordId_key ON reimbursements(paymentTxRecordId)");
      }
    },
  },
  {
    version: "20260928_reimbursement_batch_fields",
    description: "Add editable reimbursement batch note and date range",
    apply(db) {
      if (!tableExists(db, "reimbursement_batches")) return;
      addColumnIfMissing(db, "reimbursement_batches", "note", "TEXT");
      addColumnIfMissing(db, "reimbursement_batches", "startDate", "DATETIME");
      addColumnIfMissing(db, "reimbursement_batches", "endDate", "DATETIME");
    },
  },
  {
    version: "20260903_add_fund_profile_trading_calendar",
    description: "Add fund-level NAV trading calendar to fund profiles",
    apply(db) {
      if (!tableExists(db, "FundProfile")) return;
      addColumnIfMissing(db, "FundProfile", "tradingCalendar", "TEXT");
      db.prepare(
        "UPDATE \\"FundProfile\\" SET \\"tradingCalendar\\" = CASE " +
          "WHEN \\"fundName\\" LIKE '%\\u9999\\u6E2F%' OR \\"fundName\\" LIKE '%\\u6E2F\\u80A1%' OR \\"fundName\\" LIKE '%Hang Seng%' OR \\"fundName\\" LIKE '%Hong Kong%' THEN 'hk_fund' " +
          "WHEN \\"fundName\\" LIKE '%\\u65E5\\u672C%' OR \\"fundName\\" LIKE '%Nikkei%' OR \\"fundName\\" LIKE '%TOPIX%' OR \\"fundName\\" LIKE '%Japan%' THEN 'jp_fund' " +
          "WHEN \\"fundName\\" LIKE '%QDII%' OR \\"fundName\\" LIKE '%\\u7F8E\\u56FD%' OR \\"fundName\\" LIKE '%\\u5168\\u7403%' OR \\"fundName\\" LIKE '%NASDAQ%' OR \\"fundName\\" LIKE '%USA%' THEN 'us_fund' " +
          "ELSE 'cn_fund' END WHERE \\"tradingCalendar\\" IS NULL",
      ).run();
    },
  },
  {
    version: "20260903_restore_fund_profile_company_code",
    description: "Restore FundProfile.fundCompanyCode for schema convergence",
    apply(db) {
      if (tableExists(db, "FundProfile")) {
        addColumnIfMissing(db, "FundProfile", "fundCompanyCode", "TEXT");
      }
    },
  },
  {
    version: "20260903_z_repair_investment_business_sources",
    description: "Recognize the Postgres-only investment business source repair migration",
    apply(db) {
      // This migration repairs historical rows in Postgres. SQLite-native packages
      // build their schema from schema.native.prisma, so no SQLite rewrite is needed.
    },
  },
  {
    version: "20260826_add_stock_latest_price_date",
    description: "Add StockHolding.latestPriceDate for latest stock valuation timestamps",
    apply(db) {
      if (tableExists(db, "stock_holdings")) {
        addColumnIfMissing(db, "stock_holdings", "latestPriceDate", "DATETIME");
      }
    },
  },
  {
    version: "20260828_add_fixed_asset_type",
    description: "Add fixed asset subtype fields to accounts and property assets",
    apply(db) {
      if (tableExists(db, "Account")) {
        addColumnIfMissing(db, "Account", "fixedAssetType", "TEXT");
      }
      if (tableExists(db, "property_assets")) {
        addColumnIfMissing(db, "property_assets", "assetType", "TEXT NOT NULL DEFAULT 'property'");
        addColumnIfMissing(db, "property_assets", "attributes", "TEXT");
      }
    },
  },
  {
    version: "20260829_add_credit_card_billing_day",
    description: "Add credit-card billing-day history table",
    apply(db) {
      createCreditCardBillingDayTable(db);
    },
  },
  {
    version: "20260910_add_deposit_maturity_action",
    description: "Add deposit maturity action fields for renewal tracking",
    apply(db) {
      if (tableExists(db, "transactions")) {
        addColumnIfMissing(db, "transactions", "depositMaturityAction", "TEXT");
      }
      if (tableExists(db, "deposit_transactions")) {
        addColumnIfMissing(db, "deposit_transactions", "maturityAction", "TEXT");
      }
    },
  },
  {
    version: "20260911_add_deposit_interest_payout",
    description: "Add deposit interest payout frequency fields",
    apply(db) {
      if (tableExists(db, "transactions")) {
        addColumnIfMissing(db, "transactions", "depositInterestPayoutFrequency", "TEXT");
      }
      if (tableExists(db, "deposit_transactions")) {
        addColumnIfMissing(db, "deposit_transactions", "interestPayoutFrequency", "TEXT");
      }
    },
  },
  {
    version: "20260911_add_debt_agreement",
    description: "Create DebtAgreement table: settlement loan terms (rate / term / due date) linked 1:1 to a transaction",
    apply(db) {
      // 全新安装时 native-init.sql 已按当前 schema 建出 accountId 形状，此时无需动作。
      // 仅当旧库从未建过该表时，才建立历史中间态；下一条迁移会无损重键为 accountId。
      if (!tableExists(db, "DebtAgreement")) {
        db.exec([
          \`CREATE TABLE IF NOT EXISTS "DebtAgreement" ("id" TEXT NOT NULL PRIMARY KEY, "householdId" TEXT NOT NULL, "entryId" TEXT NOT NULL, "annualRate" DECIMAL, "termValue" INTEGER, "termUnit" TEXT, "dueDate" DATETIME, "note" TEXT, "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "DebtAgreement_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "transactions"("id") ON DELETE CASCADE ON UPDATE CASCADE, CONSTRAINT "DebtAgreement_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "Household"("id") ON DELETE CASCADE ON UPDATE CASCADE)\`,
          \`CREATE UNIQUE INDEX IF NOT EXISTS "DebtAgreement_entryId_key" ON "DebtAgreement"("entryId")\`,
          \`CREATE INDEX IF NOT EXISTS "DebtAgreement_householdId_dueDate_idx" ON "DebtAgreement"("householdId", "dueDate")\`,
        ].join(";"));
      }
    },
  },
  {
    version: "20260911_rekey_debt_agreement_to_account",
    description: "DebtAgreement belongs to the settlement account (accountId), not a transaction",
    apply(db) {
      rebuildDebtAgreementToAccount(db);
    },
  },
  {
    version: "20260922_add_account_balance_recomputed_at",
    description: "Track the as-of day of the incrementally maintained Account.balance cache",
    apply(db) {
      if (tableExists(db, "Account")) {
        addColumnIfMissing(db, "Account", "balanceRecomputedAt", "DATETIME");
      }
    },
  },
  {
    version: "20260922_add_sponsor_tip_intents",
    description: "Record sponsor tip intents with user identity and contact email",
    apply(db) {
      db.exec([
        \`CREATE TABLE IF NOT EXISTS "SponsorTipIntent" (
          "id" TEXT NOT NULL PRIMARY KEY,
          "userId" TEXT NOT NULL,
          "householdId" TEXT,
          "email" TEXT NOT NULL,
          "amount" DECIMAL NOT NULL,
          "status" TEXT NOT NULL DEFAULT 'pending',
          "claimedAt" DATETIME,
          "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT "SponsorTipIntent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
          CONSTRAINT "SponsorTipIntent_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "Household"("id") ON DELETE SET NULL ON UPDATE CASCADE
        )\`,
        \`CREATE INDEX IF NOT EXISTS "SponsorTipIntent_userId_createdAt_idx" ON "SponsorTipIntent"("userId", "createdAt")\`,
        \`CREATE INDEX IF NOT EXISTS "SponsorTipIntent_householdId_createdAt_idx" ON "SponsorTipIntent"("householdId", "createdAt")\`,
        \`CREATE INDEX IF NOT EXISTS "SponsorTipIntent_email_idx" ON "SponsorTipIntent"("email")\`,
      ].join(";"));
    },
  },
  {
    version: "20260929_add_user_registration_principal",
    description: "Add User.registrationPrincipalId to store the mmh-registration principalId (registration identifier)",
    apply(db) {
      addColumnIfMissing(db, "User", "registrationPrincipalId", "TEXT");
    },
  },
  {
    version: "20260929_add_registration_code",
    description: "Create RegistrationCode table for email-verification registration",
    apply(db) {
      db.exec([
        \`CREATE TABLE IF NOT EXISTS "RegistrationCode" ("id" TEXT NOT NULL PRIMARY KEY, "targetUserId" TEXT NOT NULL, "email" TEXT NOT NULL, "codeHash" TEXT NOT NULL, "expiresAt" DATETIME NOT NULL, "usedAt" DATETIME, "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, "ip" TEXT, "userAgent" TEXT)\`,
        \`CREATE INDEX IF NOT EXISTS "RegistrationCode_targetUserId_email_idx" ON "RegistrationCode"("targetUserId", "email")\`,
        \`CREATE INDEX IF NOT EXISTS "RegistrationCode_targetUserId_createdAt_idx" ON "RegistrationCode"("targetUserId", "createdAt")\`,
      ].join(";"));
    },
  },
  {
    version: "20260929_add_user_fnos_uid",
    description: "Add fnosUid to User (fnOS UID bound per ledger, unique within a ledger)",
    apply(db) {
      // Use the shared guard, never a raw ALTER: a fresh install already builds fnosUid from
      // native-init.sql, so a bare ALTER throws "duplicate column name", the whole transaction
      // rolls back (including the unique index below), and the migration is retried and
      // re-warned on every boot because it never gets recorded in _mmh_native_schema.
      addColumnIfMissing(db, "User", "fnosUid", "TEXT");
      db.exec(\`CREATE UNIQUE INDEX IF NOT EXISTS "User_householdId_fnosUid_key" ON "User"("householdId", "fnosUid")\`);
    },
  },
  {
    version: "20260930_add_plan_group_actions",
    description: "Add plan-group and action metadata to RegularInvestPlan for deposit/bond lifecycle plans",
    apply(db) {
      if (tableExists(db, "RegularInvestPlan")) {
        addColumnIfMissing(db, "RegularInvestPlan", "planGroupId", "TEXT");
        addColumnIfMissing(db, "RegularInvestPlan", "planAction", "TEXT");
        db.exec(\`CREATE INDEX IF NOT EXISTS "RegularInvestPlan_planGroupId_idx" ON "RegularInvestPlan"("planGroupId")\`);
        db.exec(\`CREATE INDEX IF NOT EXISTS "RegularInvestPlan_planAction_idx" ON "RegularInvestPlan"("planAction")\`);
      }
    },
  },
  {
    version: "20260930_add_plan_manual_override",
    description: "Add RegularInvestPlan.manualOverride: user override for deposit system plans (depm_/depi_)",
    apply(db) {
      if (tableExists(db, "RegularInvestPlan")) {
        addColumnIfMissing(db, "RegularInvestPlan", "manualOverride", "BOOLEAN NOT NULL DEFAULT false");
      }
    },
  },
  {
    // 存款/债券到期日口径更正（2026-10-01）：旧实现把「算头不算尾」错用到到期日上
    // （2026-12-21 存 1 年 → 2027-12-20），现推回对年对月对日。
    // 不走 SQL 日期函数：Prisma 用 iso8601 字符串存 DateTime，date() 会改掉格式；
    // 这里读原值 → 用与 JS 侧 addCalendarYearsUtc 相同的口径判定 → 按原格式写回。
    // 幂等：迁移后到期日 == 周年，判定不再命中。
    version: "20261001_deposit_maturity_anniversary",
    description: "Shift deposit/bond maturity dates from anniversary-1day back to the calendar anniversary",
    apply(db) {
      // 用参数化查询：SQL 里既不带字符串字面量也不带反斜杠，
      // 避免在模板字符串里被二次转义（反斜杠加双引号会被模板吞成裸双引号而提前闭合字符串）。
      if (tableExists(db, "transactions")) {
        const rows = db
          .prepare(
            'SELECT id, "date" AS start, "fundArrivalDate" AS maturity FROM "transactions"' +
              ' WHERE "type" = ? AND "fundProductType" = ? AND "fundSubtype" = ?' +
              ' AND "deletedAt" IS NULL AND "fundArrivalDate" IS NOT NULL AND "date" IS NOT NULL',
          )
          .all("investment", "deposit", "buy");
        const update = db.prepare('UPDATE "transactions" SET "fundArrivalDate" = ? WHERE id = ?');
        for (const row of rows) {
          const next = shiftMaturityToAnniversary(row.maturity, row.start);
          if (next !== null) update.run(next, row.id);
        }
      }
      if (tableExists(db, "bond_transactions")) {
        const rows = db
          .prepare(
            'SELECT id, "tradeDate" AS start, "maturityDate" AS maturity FROM "bond_transactions"' +
              ' WHERE "action" = ? AND "deletedAt" IS NULL' +
              ' AND "maturityDate" IS NOT NULL AND "tradeDate" IS NOT NULL',
          )
          .all("buy");
        const update = db.prepare('UPDATE "bond_transactions" SET "maturityDate" = ? WHERE id = ?');
        for (const row of rows) {
          const next = shiftMaturityToAnniversary(row.maturity, row.start);
          if (next !== null) update.run(next, row.id);
        }
      }
    },
  },
  {
    // 2026-10-06 口径定版：贷款 = loan，往来款 = settlement，负债 = liability；
    // debt 这个名字在库中释放，留给未来真正的「债务」概念。全部为无损改名。
    version: "20261006_liability_terminology",
    description: "Rename debt* storage to liability semantics (columns / agreement table / source prefix / lender institution type)",
    apply(db) {
      const renameColumn = (table, from, to) => {
        if (!tableExists(db, table)) return;
        if (!columnExists(db, table, from) || columnExists(db, table, to)) return;
        db.exec("ALTER TABLE " + quoteIdent(table) + " RENAME COLUMN " + quoteIdent(from) + " TO " + quoteIdent(to));
      };
      renameColumn("Account", "debtDirection", "liabilityDirection");
      renameColumn("transactions", "debtPrincipalAmount", "principalAmount");
      renameColumn("transactions", "debtInterestAmount", "interestAmount");
      renameColumn("transactions", "debtFeeAmount", "feeAmount");
      if (tableExists(db, "DebtAgreement") && !tableExists(db, "SettlementAgreement")) {
        db.exec("ALTER TABLE " + quoteIdent("DebtAgreement") + " RENAME TO " + quoteIdent("SettlementAgreement"));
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
        db.prepare("UPDATE " + quoteIdent("Institution") + " SET type = 'lender' WHERE type = 'debt'").run();
      }
    },
  },
  {
    // 2026-10-07 贷款类别（LoanCategory）：贷款类型从固定枚举升级为可管理的类别主数据。
    // 全新安装由 native-init.sql 建表；这里给存量库建表 + 播种四个内置类别 + 映射存量贷款。
    // 注意：这里的字符串会被外层模板字面量求值，所以 SQL 文本一律用单引号 JS 字符串，
    // 其中的单引号 SQL 字面量全部走参数绑定，避免转义踩坑。
    version: "20261007_add_loan_category",
    description: "Add LoanCategory master data and Account.loanCategoryId, seed the four built-in loan categories",
    apply(db) {
      if (!tableExists(db, "LoanCategory")) {
        db.exec(
          "CREATE TABLE " + quoteIdent("LoanCategory") + " (" +
            '"id" TEXT NOT NULL PRIMARY KEY, ' +
            '"householdId" TEXT NOT NULL, ' +
            '"name" TEXT NOT NULL, ' +
            '"baseType" TEXT NOT NULL, ' +
            '"sortOrder" INTEGER NOT NULL DEFAULT 0, ' +
            '"isSystem" BOOLEAN NOT NULL DEFAULT false, ' +
            '"isActive" BOOLEAN NOT NULL DEFAULT true, ' +
            '"createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, ' +
            '"updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, ' +
            'CONSTRAINT "LoanCategory_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "Household"("id") ON DELETE CASCADE ON UPDATE CASCADE' +
            ")",
        );
      }
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS "LoanCategory_householdId_name_key" ON "LoanCategory"("householdId","name")');
      db.exec('CREATE INDEX IF NOT EXISTS "LoanCategory_householdId_sortOrder_idx" ON "LoanCategory"("householdId","sortOrder")');
      addColumnIfMissing(db, "Account", "loanCategoryId", "TEXT");
      db.exec('CREATE INDEX IF NOT EXISTS "Account_householdId_loanCategoryId_idx" ON "Account"("householdId","loanCategoryId")');
      if (tableExists(db, "Account")) {
        db.prepare(
          'UPDATE "Account" SET "loanType" = CASE WHEN "isConsumerLoan" = 1 THEN ? ELSE ? END WHERE "kind" = ? AND "loanType" IS NULL',
        ).run("consumer", "home", "loan");
      }
      if (tableExists(db, "Household") && tableExists(db, "LoanCategory")) {
        const insertCategory = db.prepare(
          'INSERT OR IGNORE INTO "LoanCategory" ("id","householdId","name","baseType","sortOrder","isSystem","isActive","createdAt","updatedAt")' +
            " VALUES (?, ?, ?, ?, ?, 1, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",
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
    },
  },
  {
    // 金属交易到账日（2026-10-17）：赎回的钱回到资金账户的日期，与基金/理财/债券/
    // 存款同口径；资金账户侧明细用它当「生效日」。可空，存量行无需回填：写入侧此前
    // 不落该字段（TxRecord.fundArrivalDate 被显式丢弃），读取时回退到 date。
    version: "20261017_add_metal_arrival_date",
    description: "Add precious_metal_transactions.arrivalDate: cash arrival date on the money side",
    apply(db) {
      if (tableExists(db, "precious_metal_transactions")) {
        addColumnIfMissing(db, "precious_metal_transactions", "arrivalDate", "DATETIME");
      }
    },
  },
  {
    // 多币种父账户（2026-10-18）：Account.parentId / isAggregate。
    // 父账户只参与统计、自身没有明细；子账户按币种拆分并承接全部流水。
    // 全新安装由 native-init.sql 依据 schema 建列，这里只补存量库。
    version: "20261018_add_account_parent",
    description: "Add Account.parentId / isAggregate: multi-currency parent (aggregate) accounts",
    apply(db) {
      if (!tableExists(db, "Account")) return;
      addColumnIfMissing(db, "Account", "parentId", "TEXT");
      addColumnIfMissing(db, "Account", "isAggregate", "BOOLEAN NOT NULL DEFAULT 0");
      db.exec('CREATE INDEX IF NOT EXISTS "Account_parentId_idx" ON "Account"("parentId")');
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS "Account_parentId_currency_key" ON "Account"("parentId","currency")');
    },
  },
  {
    // 基金确认日「人工锁定」标记（2026-10-18）：用户在「基金确认日」表里保存过之后置 true，
    // 此后 days / arrivalDays 只允许这张表再改，交易表单 / 定投 / 批量导入 / 初始化等
    // 自动写入路径一律跳过该行。全新安装由 native-init.sql 依据 schema 建列，这里只补存量库。
    version: "20261018_fund_confirm_rule_manual_override",
    description: "Add FundConfirmDays.manualOverride: after a manual save only the confirm-days table may change days",
    apply(db) {
      if (tableExists(db, "FundConfirmDays")) {
        addColumnIfMissing(db, "FundConfirmDays", "manualOverride", "BOOLEAN NOT NULL DEFAULT 0");
      }
    },
  },
  {
    // 账簿级显示/行为设置（2026-10-24）：设置项从 cookie-only 改为 HouseholdPreference
    // 入库，cookie 降为读缓存；时区、语言、日期格式需要服务端也读得到。
    // 全新安装由 native-init.sql 依据 schema 建表，这里只补存量库。
    version: "20261024_add_household_preference",
    description: "Add HouseholdPreference: household display/behavior settings become server-side",
    apply(db) {
      if (tableExists(db, "HouseholdPreference")) return;
      db.exec(
        [
          "CREATE TABLE \\"HouseholdPreference\\" (",
          "  \\"householdId\\" TEXT NOT NULL,",
          "  \\"sessionDays\\" INTEGER NOT NULL DEFAULT 30,",
          "  \\"fundUnitsDecimals\\" INTEGER NOT NULL DEFAULT 2,",
          "  \\"aiPanelEnabled\\" BOOLEAN NOT NULL DEFAULT 1,",
          "  \\"timeZone\\" TEXT NOT NULL DEFAULT 'Asia/Shanghai',",
          "  \\"colorScheme\\" TEXT NOT NULL DEFAULT 'red_up_green_down',",
          "  \\"creditCardLabelMode\\" TEXT NOT NULL DEFAULT 'short_last4',",
          "  \\"creditCardLabelTemplate\\" TEXT,",
          "  \\"creditCardSidebarLabelTemplate\\" TEXT,",
          "  \\"creditBillHideZero\\" BOOLEAN NOT NULL DEFAULT 0,",
          "  \\"creditBillHideSettled\\" BOOLEAN NOT NULL DEFAULT 0,",
          "  \\"creditBillShowRecentCycles\\" BOOLEAN NOT NULL DEFAULT 1,",
          "  \\"displayLanguage\\" TEXT NOT NULL DEFAULT 'zh-CN',",
          "  \\"dateDisplayFormat\\" TEXT NOT NULL DEFAULT 'yyyy-mm-dd',",
          "  \\"sidebarGroupBy\\" TEXT NOT NULL DEFAULT 'kind',",
          "  \\"sidebarHideZero\\" BOOLEAN NOT NULL DEFAULT 0,",
          "  \\"sidebarHideInitialData\\" BOOLEAN NOT NULL DEFAULT 0,",
          "  \\"sidebarShowFixedAssets\\" BOOLEAN NOT NULL DEFAULT 1,",
          "  \\"sidebarShowAllCashEntries\\" BOOLEAN NOT NULL DEFAULT 1,",
          "  \\"sidebarShowReimbursements\\" BOOLEAN NOT NULL DEFAULT 1,",
          "  \\"detailDateBackground\\" BOOLEAN NOT NULL DEFAULT 0,",
          "  \\"rowHeightMode\\" INTEGER NOT NULL DEFAULT 35,",
          "  \\"accountLabelFields\\" TEXT,",
          "  \\"accountDropdownRestrictType\\" BOOLEAN NOT NULL DEFAULT 1,",
          "  \\"createdAt\\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,",
          "  \\"updatedAt\\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,",
          "  CONSTRAINT \\"HouseholdPreference_pkey\\" PRIMARY KEY (\\"householdId\\"),",
          "  CONSTRAINT \\"HouseholdPreference_householdId_fkey\\" FOREIGN KEY (\\"householdId\\") REFERENCES \\"Household\\"(\\"id\\") ON DELETE CASCADE ON UPDATE CASCADE",
          ")",
        ].join("\\n"),
      );
    },
  },
  {
    // 账单日 / 还款日变更记录（2026-10-29）：银行改账单日时还款日通常一起改，
    // 所以记录行里同时存两种还款日表达（固定日 / 账单日后 N 天），都为空则回退账户级设置。
    // 全新安装由 native-init.sql 依据 schema 建列，这里只补存量库。
    version: "20261029_credit_billing_repayment_day",
    description: "Add CreditCardBillingDay.repaymentDay / repaymentOffsetDays: repayment day travels with the billing-day record",
    apply(db) {
      if (!tableExists(db, "CreditCardBillingDay")) return;
      addColumnIfMissing(db, "CreditCardBillingDay", "repaymentDay", "INTEGER");
      addColumnIfMissing(db, "CreditCardBillingDay", "repaymentOffsetDays", "INTEGER");
    },
  },
  {
    // Access Key 最近一次通过校验的时间（2026-10-31）：用来回答「这个 Key 还在用吗」，
    // 以及 Key 泄露后的可追溯性。可空且不回填 —— null 就是「这列上线后没用过」。
    // 全新安装由 native-init.sql 依据 schema 建列，这里只补存量库。
    version: "20261031_add_access_key_last_used_at",
    description: "Add AccessKey.lastUsedAt: last successful authentication time per API key",
    apply(db) {
      if (!tableExists(db, "AccessKey")) return;
      // Nullable, no default, no backfill: an old database keeps answering
      // "never used since this column shipped" instead of inventing a time.
      addColumnIfMissing(db, "AccessKey", "lastUsedAt", "DATETIME");
    },
  },
  {
    // 国债逆回购复用 bond_transactions 的「存单」语义（2026-11-02）：借出 = buy 行、
    // 到期回款 = redeem 子行，用 instrumentKind 把逆回购（repo）与债券（bond）分流，
    // 否则债券视图会把逆回购当成债券、逆回购视图也读不到自己的行。
    // 老数据全部是债券，默认值 'bond' 即为正确归属，无需回填。
    // 全新安装由 native-init.sql 依据 schema 建列，这里只补存量库。
    version: "20261102_add_bond_instrument_kind",
    description: "Add bond_transactions.instrumentKind: split treasury reverse repo (repo) from bonds (bond)",
    apply(db) {
      if (!tableExists(db, "bond_transactions")) return;
      addColumnIfMissing(db, "bond_transactions", "instrumentKind", "TEXT NOT NULL DEFAULT 'bond'");
    },
  },
  {
    // 投顾组合产品分家（2026-11-03）：WealthProduct.productType 区分 wealth / advisor，
    // 两类产品的下拉、创建与名称查重互相隔离。老数据默认 'wealth' 即正确归属；
    // 唯一需要回填的是「已被投顾账户交易引用过」的产品 —— 它们必须划归 advisor，
    // 否则用户测试期在投顾窗口建的产品会留在理财池里、投顾下拉再也选不到。
    // 全新安装由 native-init.sql 依据 schema 建列，这里只补存量库。
    version: "20261103_add_wealth_product_type",
    description: "Add WealthProduct.productType (wealth|advisor) and reclassify products already used by advisory accounts",
    apply(db) {
      if (!tableExists(db, "WealthProduct")) return;
      addColumnIfMissing(db, "WealthProduct", "productType", "TEXT NOT NULL DEFAULT 'wealth'");
      // 回填口径与 Postgres 迁移 20261103_add_wealth_product_type 完全一致。
      if (!tableExists(db, "wealth_transactions") || !tableExists(db, "Account")) return;
      // 标识符不带引号（SQLite 对大小写不敏感，这些名字也没有特殊字符），值走参数绑定，
      // 这样这段 SQL 里一个引号都不需要，模板转义不会出岔子。
      db.prepare("UPDATE WealthProduct SET productType = ? WHERE productType = ? AND EXISTS (SELECT 1 FROM wealth_transactions wt JOIN Account a ON a.id = wt.accountId WHERE wt.wealthProductId = WealthProduct.id AND a.investProductType = ?)").run("advisor", "wealth", "advisor");
    },
  },
  {
    // 逆回购自定义品种（2026-11-03）：交易所 GC/R- 清单是代码常量（src/lib/repo.ts，不入库），
    // 清单外的品种（券商专属代码、协议回购等）由用户自建，按 household 隔离，
    // 借出落账时与静态清单同口径解析（code → 期限/费率）。
    // 全新安装由 native-init.sql 依据 schema 建表，这里只补存量库。
    version: "20261103_repo_custom_products",
    description: "Create RepoProductCustom: household-scoped custom reverse-repo instruments",
    apply(db) {
      // 同上：全部单行、标识符不加引号，避免模板转义问题；表结构与 native-init.sql 一致。
      db.exec("CREATE TABLE IF NOT EXISTS RepoProductCustom (id TEXT NOT NULL, code TEXT NOT NULL, name TEXT NOT NULL, market TEXT NOT NULL, termDays INTEGER NOT NULL, feeRatePercent DECIMAL, note TEXT, householdId TEXT NOT NULL, createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT RepoProductCustom_pkey PRIMARY KEY (id), CONSTRAINT RepoProductCustom_householdId_fkey FOREIGN KEY (householdId) REFERENCES Household (id) ON DELETE CASCADE ON UPDATE CASCADE)");
      db.exec("CREATE UNIQUE INDEX IF NOT EXISTS RepoProductCustom_householdId_code_key ON RepoProductCustom(householdId, code)");
      db.exec("CREATE INDEX IF NOT EXISTS RepoProductCustom_householdId_idx ON RepoProductCustom(householdId)");
    },
  },
  {
    // 分类名称唯一性放宽（2026-11-05）：从「整本账唯一」改为「账本 + 收支类型内唯一」，
    // 与 Postgres 迁移 20261105_category_name_per_type 及 build-win-desktop.cjs 的
    // applyRuntimeMigrations 同义。旧索引是 Prisma 为 @@unique([householdId, name])
    // 生成的，留着会让「收入 棋牌 / 支出 棋牌」在写库时被唯一约束拒绝。
    version: "20261105_category_name_per_type",
    description: "Relax Category name uniqueness to (householdId, type, name)",
    apply(db) {
      if (!tableExists(db, "Category")) return;
      db.exec("DROP INDEX IF EXISTS Category_householdId_name_key");
      db.exec("CREATE UNIQUE INDEX IF NOT EXISTS Category_householdId_type_name_key ON Category(householdId, type, name)");
    },
  },
  {
    // 电子钱包 → 货币基金（2026-11-18 轻量模式）：钱包只记一个 6 位基金代码。
    // 旧的 linkedFundAccountId（钱包绑货基账户）旧模型已整体删除，这里不再建该列；
    // 已升级过的存量库残留该列不影响 Prisma 读取。
    version: "20261118_wallet_linked_money_fund",
    description: "Add Account.linkedFundCode for wallet→money-fund link",
    apply(db) {
      if (!tableExists(db, "Account")) return;
      addColumnIfMissing(db, "Account", "linkedFundCode", "TEXT");
    },
  },
  {
    // 轻量货基模式（2026-11-19 用户裁定）：钱包直接挂货基代码，每天按万份收益结息，
    // 不再建货基账户。可空列，存量钱包不绑定时行为不变。
    version: "20261119_wallet_money_fund_start_date",
    description: "Add Account.linkedFundStartDate for wallet-direct money fund accrual",
    apply(db) {
      if (!tableExists(db, "Account")) return;
      addColumnIfMissing(db, "Account", "linkedFundStartDate", "DATETIME");
    },
  },
  {
    // 2026-11-20 电子钱包货基收益一天只能有一条（与基金代码无关）。
    // 与 prisma/migrations/20261120_wallet_money_income_unique_day 及
    // build-win-desktop.cjs 的 applyRuntimeMigrations 同义：换绑基金后新旧两段区间只要
    // 有一天重叠就会结出两条收益（2026-11-20 用户报的重复收益）。代码层已按日期去重，
    // 这条部分唯一索引兜住并发双写；建索引前先清掉存量重复（SQLite 没有
    // DELETE ... USING，用 rowid 保留同一天最新一条）。
    version: "20261120_wallet_money_income_unique_day",
    description: "Unique wallet money-fund income per account and day",
    apply(db) {
      if (!tableExists(db, "transactions")) return;
      db.exec("DELETE FROM transactions WHERE source = 'money_fund_income' AND deletedAt IS NULL AND rowid NOT IN (SELECT MAX(rowid) FROM transactions WHERE source = 'money_fund_income' AND deletedAt IS NULL GROUP BY accountId, date)");
      db.exec("CREATE UNIQUE INDEX IF NOT EXISTS transactions_money_income_account_day_key ON transactions(accountId, date) WHERE source = 'money_fund_income' AND deletedAt IS NULL");
    },
  },
  {
    // 2026-11-20 钱包货基收益改为「收入」：type=investment 会让明细把它当基金赎回编辑，
    // 弹基金窗还要求选一个轻量模型里不存在的货币基金账户（用户报障）。
    // 与 prisma/migrations/20261120_wallet_money_income_as_income 及
    // build-win-desktop.cjs 的 applyRuntimeMigrations 同义。source 仍保留（幂等键 + 报表口径），
    // 旧口径镜像行带 fundSubtype=buy，不在此列。
    version: "20261120_wallet_money_income_as_income",
    description: "Reclassify wallet money-fund income rows from investment to income",
    apply(db) {
      if (!tableExists(db, "transactions")) return;
      db.exec("UPDATE transactions SET type = 'income' WHERE source = 'money_fund_income' AND type = 'investment'");
    },
  },
  {
    // 2026-11-20 承接上一条：老行的 categoryId 指向 investment 型的「基金买入」，
    // 改 type 后被触发器清空，编辑窗就没有默认分类了。这里只补 categoryId 为空的行，
    // 指回本账簿 income 型的「基金收益」（用户自己改过分类的不覆盖）。
    // 与 prisma/migrations/20261120_wallet_money_income_category_fix 及
    // build-win-desktop.cjs 的 applyRuntimeMigrations 同义。
    version: "20261120_wallet_money_income_category_fix",
    description: "Point wallet money-fund income rows at the income-typed fund profit category",
    apply(db) {
      if (!tableExists(db, "transactions")) return;
      if (tableExists(db, "Category")) {
        db.exec("UPDATE transactions SET categoryId = (SELECT id FROM Category WHERE householdId = transactions.householdId AND name = '基金收益' AND type = 'income' LIMIT 1), categoryName = '基金收益' WHERE source = 'money_fund_income' AND categoryId IS NULL AND EXISTS (SELECT 1 FROM Category WHERE householdId = transactions.householdId AND name = '基金收益' AND type = 'income')");
      }
      db.exec("UPDATE transactions SET type = 'income' WHERE source = 'money_fund_income' AND type = 'investment'");
    },
  },
  {
    // 2026-11-21 合并账单（同机构 + 同所有人）信用卡在侧边栏折叠成一条。
    // 与 prisma/migrations/20261121_add_sidebar_merge_consolidated_credit_cards
    // 及 build-win-desktop.cjs 的 applyRuntimeMigrations 同义。全新安装由
    // native-init.sql 按 schema 建列，这里只补存量库（默认关，保持原行为）。
    version: "20261121_add_sidebar_merge_consolidated_credit_cards",
    description: "Add HouseholdPreference.sidebarMergeConsolidatedCreditCards",
    apply(db) {
      if (!tableExists(db, "HouseholdPreference")) return;
      addColumnIfMissing(db, "HouseholdPreference", "sidebarMergeConsolidatedCreditCards", "BOOLEAN NOT NULL DEFAULT 0");
    },
  },
  {
    // 2026-11-22 附属卡：账单模式新增 supplementary，账户上新增「所有人」
    // （用户自定义填写的持卡人姓名）与「主卡」自关联。与
    // prisma/migrations/20261122_add_supplementary_card 及
    // build-win-desktop.cjs 的 applyRuntimeMigrations 同义。全新安装由
    // native-init.sql 按 schema 建列，这里只补存量库。
    version: "20261122_add_supplementary_card",
    description: "Add supplementary-card holder name and primary card link to Account",
    apply(db) {
      if (!tableExists(db, "Account")) return;
      addColumnIfMissing(db, "Account", "cardHolderName", "TEXT");
      addColumnIfMissing(db, "Account", "primaryCardId", "TEXT");
      db.exec('CREATE INDEX IF NOT EXISTS "Account_householdId_primaryCardId_idx" ON "Account"("householdId","primaryCardId")');
    },
  },
  {
    // 2026-11-22 卡别：与账单模式并存的「主卡 / 副卡」独立属性。
    // 存量账户仍是主卡，默认 'primary'；与 prisma/migrations/20261122_add_card_role
    // 及 build-win-desktop.cjs 的 applyRuntimeMigrations 同义。
    version: "20261122_add_card_role",
    description: "Add account card role (primary / supplementary) to Account",
    apply(db) {
      if (!tableExists(db, "Account")) return;
      addColumnIfMissing(db, "Account", "cardRole", "TEXT NOT NULL DEFAULT 'primary'");
    },
  },
  {
    // 2026-11-26 侧边栏显示位置：绑定了货币基金的电子钱包是否归入「投资」分组。
    // 与 prisma/migrations/20261126_add_sidebar_money_fund_wallets_as_investments
    // 及 build-win-desktop.cjs 的 applyRuntimeMigrations 同义。默认关，保持原行为。
    version: "20261126_add_sidebar_money_fund_wallets_as_investments",
    description: "Add HouseholdPreference.sidebarMoneyFundWalletsAsInvestments",
    apply(db) {
      if (!tableExists(db, "HouseholdPreference")) return;
      addColumnIfMissing(db, "HouseholdPreference", "sidebarMoneyFundWalletsAsInvestments", "BOOLEAN NOT NULL DEFAULT 0");
    },
  },
  {
    // 2026-12-11 场内基金（ETF/LOF/封闭式/REITs）：四张 exchange_fund_* 新表由
    // native-init.sql 的「只建缺失表」机制自动创建，这里只补存量库 entry_business_links
    // 上的关联列。与 prisma/migrations/20261211_add_exchange_fund 及
    // build-win-desktop.cjs 的 applyRuntimeMigrations 同义。
    version: "20261211_add_exchange_fund",
    description: "Add EntryBusinessLink.exchangeFundTransactionId for exchange-traded fund transactions",
    apply(db) {
      if (!tableExists(db, "entry_business_links")) return;
      addColumnIfMissing(db, "entry_business_links", "exchangeFundTransactionId", "TEXT");
      db.exec('CREATE INDEX IF NOT EXISTS "entry_business_links_exchangeFundTransactionId_idx" ON "entry_business_links"("exchangeFundTransactionId")');
    },
  },
  {
    // 2026-12-16 券 / 包收入腿（source=voucher）归属从到达账户改为资金流出账户：
    // 收入报表 / 全部收支按 accountId 归户，券包算作付款账户的收入。以
    // voucherSourceEntryId 指向的主交易为准，只更新归属不同的行（幂等）。
    // 与 prisma/migrations/20261216_voucher_account_outflow 及
    // build-win-desktop.cjs 的 applyRuntimeMigrations 同义。
    version: "20261216_voucher_account_outflow",
    description: "Re-attribute source=voucher income legs to the outflow (funding) account",
    apply(db) {
      if (!tableExists(db, "transactions")) return;
      if (!columnExists(db, "transactions", "voucherSourceEntryId")) return;
      db.exec("UPDATE transactions SET accountId = (SELECT m.accountId FROM transactions m WHERE m.id = transactions.voucherSourceEntryId), accountName = (SELECT m.accountName FROM transactions m WHERE m.id = transactions.voucherSourceEntryId) WHERE source = 'voucher' AND voucherSourceEntryId IS NOT NULL AND EXISTS (SELECT 1 FROM transactions m WHERE m.id = transactions.voucherSourceEntryId AND (transactions.accountId IS NOT m.accountId OR transactions.accountName IS NOT m.accountName))");
    },
  },
  {
    // 入账日期（postedAt）落库兜底（2026-12-16 用户裁定）：未填 postedAt 的历史行回填为
    // 交易日期 date（写库侧已统一保证 postedAt 缺失时按 date 落库；幂等）。
    // 与 prisma/migrations/20261216_backfill_posted_at 及
    // build-win-desktop.cjs 的 applyRuntimeMigrations 同义。
    version: "20261216_backfill_posted_at",
    description: "Backfill transactions.postedAt from date where postedAt is null",
    apply(db) {
      if (!tableExists(db, "transactions")) return;
      if (!columnExists(db, "transactions", "postedAt") || !columnExists(db, "transactions", "date")) return;
      db.exec("UPDATE transactions SET postedAt = date WHERE postedAt IS NULL AND date IS NOT NULL");
    },
  },
  {
    // 2026-12-18 信用卡额度变更记录：按生效日期记录历次额度调整，存量额度回填为
    // 1900-01-01 基线。与 prisma/migrations/20261218_add_credit_card_credit_limit 及
    // build-win-desktop.cjs 的 applyRuntimeMigrations 同义。
    version: "20261218_add_credit_card_credit_limit",
    description: "Add CreditCardCreditLimit history table and backfill baseline rows",
    apply(db) {
      createCreditCardCreditLimitTable(db);
    },
  },
  {
    // 2026-12-21 信用卡账单按币种分开：BillOverride 加 currency 与账务摘要五列，
    // 唯一键扩成 (accountId, statementMonth, currency)。存量行全部视为人民币账单。
    // 与 prisma/migrations/20261221_add_bill_override_currency 及
    // build-win-desktop.cjs 的 applyRuntimeMigrations 同义。
    version: "20261221_add_bill_override_currency",
    description: "Add BillOverride.currency and statement summary columns, unique per currency",
    apply(db) {
      rebuildBillOverrideCurrency(db);
    },
  },
  {
    version: "20261221_add_sponsor_tip_intent_link",
    description: "Link sponsor tips to tip-server intents (donor identity + confirmation timestamp)",
    apply(db) {
      if (tableExists(db, "SponsorTipIntent")) {
        addColumnIfMissing(db, "SponsorTipIntent", "confirmedAt", "DATETIME");
        addColumnIfMissing(db, "SponsorTipIntent", "tipIntentId", "TEXT");
        db.exec('CREATE UNIQUE INDEX IF NOT EXISTS "SponsorTipIntent_tipIntentId_key" ON "SponsorTipIntent"("tipIntentId")');
      }
    },
  },
  {
    // 2026-12-21 多币种信用卡开关：Account.allowForeignCurrency 默认开启，存量卡与升级前
    // 行为一致。与 prisma/migrations/20261221_add_account_allow_foreign_currency 及
    // build-win-desktop.cjs 的 applyRuntimeMigrations 同义。
    version: "20261221_account_allow_foreign_currency",
    description: "Add Account.allowForeignCurrency for multi-currency credit cards",
    apply(db) {
      if (tableExists(db, "Account")) {
        addColumnIfMissing(db, "Account", "allowForeignCurrency", "BOOLEAN NOT NULL DEFAULT 1");
      }
    },
  },
  {
    // 2026-12-22 多币种开关泛化：现金与信用卡默认多币种，其余默认本币。
    // 存量非现金/非信用卡单账户回填为关闭，历史多币种父/子账户保留开启。
    // 与 prisma/migrations/20261222_account_allow_foreign_currency_defaults 同义。
    version: "20261222_account_allow_foreign_currency_defaults",
    description: "Backfill Account.allowForeignCurrency for non-cash/non-credit accounts",
    apply(db) {
      if (tableExists(db, "Account")) {
        db.exec(
          "UPDATE \\\"Account\\\" SET \\\"allowForeignCurrency\\\" = 0 WHERE \\\"allowForeignCurrency\\\" = 1 AND \\\"kind\\\" NOT IN ('cash', 'bank_credit') AND \\\"isAggregate\\\" = 0 AND \\\"parentId\\\" IS NULL",
        );
      }
    },
  },
  {
    // 2026-12-25 「期初建账」按钮显示开关（默认显示，个性化里可关）。与 prisma/migrations/
    // 20261225_add_show_opening_setup_button 及 build-win-desktop.cjs 同义。
    version: "20261225_add_show_opening_setup_button",
    description: "Add HouseholdPreference.showOpeningSetupButton",
    apply(db) {
      if (!tableExists(db, "HouseholdPreference")) return;
      addColumnIfMissing(db, "HouseholdPreference", "showOpeningSetupButton", "BOOLEAN NOT NULL DEFAULT 1");
    },
  },
  {
    // 2026-12-25 「交易明细单击即复选」开关。household-preferences 走全列 findUnique，
    // 存量库缺列会让首屏/侧边栏抛 "no such column"。与 prisma/migrations/
    // 20261225_add_detail_select_on_row_click 及 build-win-desktop.cjs 同义。
    version: "20261225_add_detail_select_on_row_click",
    description: "Add HouseholdPreference.detailSelectOnRowClick",
    apply(db) {
      if (!tableExists(db, "HouseholdPreference")) return;
      addColumnIfMissing(db, "HouseholdPreference", "detailSelectOnRowClick", "BOOLEAN NOT NULL DEFAULT 1");
    },
  },
  {
    // 2026-12-28 「贷款欠款是否包含未付利息」口径开关。与 prisma/migrations/
    // 20261228_add_loan_debt_includes_unpaid_interest 及 build-win-desktop.cjs 同义。
    version: "20261228_add_loan_debt_includes_unpaid_interest",
    description: "Add HouseholdPreference.loanDebtIncludesUnpaidInterest",
    apply(db) {
      if (!tableExists(db, "HouseholdPreference")) return;
      addColumnIfMissing(db, "HouseholdPreference", "loanDebtIncludesUnpaidInterest", "BOOLEAN NOT NULL DEFAULT 0");
    },
  },
  {
    // 2027-01-01 理财产品赎回规则（随时可赎/现金管理/最短持有期/定期开放/封闭式）。
    // 与 prisma/migrations/20270101_add_wealth_product_liquidity 及 build-win-desktop.cjs 同义。
    version: "20270101_add_wealth_product_liquidity",
    description: "Add WealthProduct liquidity rules",
    apply(db) {
      if (!tableExists(db, "WealthProduct")) return;
      addColumnIfMissing(db, "WealthProduct", "liquidityType", "TEXT NOT NULL DEFAULT 'open'");
      addColumnIfMissing(db, "WealthProduct", "holdDays", "INTEGER");
      addColumnIfMissing(db, "WealthProduct", "openDayOfMonth", "INTEGER");
      addColumnIfMissing(db, "WealthProduct", "openEveryMonths", "INTEGER");
      addColumnIfMissing(db, "WealthProduct", "maturityDate", "DATETIME");
    },
  },
  {
    version: "20270101_report_snapshots",
    description: "Create the derived report store before installing change triggers",
    apply(db) {
      db.exec('CREATE TABLE IF NOT EXISTS ReportSnapshot (scope TEXT NOT NULL, slot TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(scope, slot))');
    },
  },
];

// 到期日「周年 − 1 天」→ 周年；返回 null 表示不是旧口径。
// 判定与 JS 侧 addCalendarYearsUtc 等价：到期日 +1 天正好落在「起存日 + N 整年」
// （N ≥ 1，闰日钳到月末）。比较按 UTC 年月日，兼容存成 UTC 零点 / 本地零点两种口径；
// 写回时沿用原值的存储格式（数字 unixepoch-ms、'YYYY-MM-DD HH:MM:SS' 或 ISO8601）。
function shiftMaturityToAnniversary(rawMaturity, rawStart) {
  if (rawMaturity === null || rawMaturity === undefined || rawStart === null || rawStart === undefined) return null;
  const parse = (value) => {
    if (typeof value === "number") return new Date(value);
    if (typeof value === "bigint") return new Date(Number(value));
    const text = String(value);
    const date = new Date(text.includes("T") ? text : text.replace(" ", "T") + "Z");
    return Number.isFinite(date.getTime()) ? date : null;
  };
  const format = (date, template) => {
    if (typeof template === "number") return date.getTime();
    if (typeof template === "bigint") return BigInt(date.getTime());
    const text = String(template);
    if (!text.includes("T")) return date.toISOString().slice(0, 19).replace("T", " ");
    const iso = date.toISOString();
    return text.endsWith("Z") ? iso : iso.replace("Z", "+00:00");
  };
  const start = parse(rawStart);
  const maturity = parse(rawMaturity);
  if (!start || !maturity) return null;
  const years = Math.round((maturity.getTime() - start.getTime()) / 86400000 / 365);
  if (years < 1) return null;
  const targetYear = start.getUTCFullYear() + years;
  const targetMonth = start.getUTCMonth();
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const anniversary = new Date(Date.UTC(targetYear, targetMonth, Math.min(start.getUTCDate(), lastDay)));
  const shifted = new Date(maturity.getTime() + 86400000);
  const sameYmd =
    shifted.getUTCFullYear() === anniversary.getUTCFullYear() &&
    shifted.getUTCMonth() === anniversary.getUTCMonth() &&
    shifted.getUTCDate() === anniversary.getUTCDate();
  return sameYmd ? format(shifted, rawMaturity) : null;
}

function rebuildDebtAgreementToAccount(db) {
  if (!tableExists(db, "DebtAgreement")) return;
  if (columnExists(db, "DebtAgreement", "accountId") && !columnExists(db, "DebtAgreement", "entryId")) return;

  const columns = db.prepare("PRAGMA table_info(" + quoteIdent("DebtAgreement") + ")").all().map((column) => column.name);
  if (!columns.length) return;

  db.exec("DROP TABLE IF EXISTS " + quoteIdent("DebtAgreement__account_fix"));
  db.exec("ALTER TABLE " + quoteIdent("DebtAgreement") + " RENAME TO " + quoteIdent("DebtAgreement__account_fix"));
  db.exec("CREATE TABLE " + quoteIdent("DebtAgreement") + " (" +
    '"id" TEXT NOT NULL PRIMARY KEY, ' +
    '"householdId" TEXT NOT NULL, ' +
    '"accountId" TEXT NOT NULL, ' +
    '"annualRate" DECIMAL, ' +
    '"termValue" INTEGER, ' +
    '"termUnit" TEXT, ' +
    '"dueDate" DATETIME, ' +
    '"note" TEXT, ' +
    '"createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, ' +
    '"updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, ' +
    'CONSTRAINT "DebtAgreement_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE, ' +
    'CONSTRAINT "DebtAgreement_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "Household"("id") ON DELETE CASCADE ON UPDATE CASCADE' +
  ')');

  const sourceColumns = columns.filter((column) => column !== "entryId" && column !== "accountId");
  const targetColumns = sourceColumns.concat("accountId");
  const selectParts = sourceColumns.map((column) => "d." + quoteIdent(column));
  selectParts.push("COALESCE(t." + quoteIdent("accountId") + ", '')");
  db.exec(
    "INSERT INTO " + quoteIdent("DebtAgreement") + " (" + targetColumns.map((column) => quoteIdent(column)).join(", ") + ") " +
    "SELECT " + selectParts.join(", ") + " FROM " + quoteIdent("DebtAgreement__account_fix") + " d " +
    "LEFT JOIN " + quoteIdent("transactions") + " t ON t." + quoteIdent("id") + " = d." + quoteIdent("entryId") +
  "");
  db.exec("DROP TABLE " + quoteIdent("DebtAgreement__account_fix"));
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS " + quoteIdent("DebtAgreement_accountId_key") + " ON " + quoteIdent("DebtAgreement") + "(" + quoteIdent("accountId") + ")");
  db.exec("CREATE INDEX IF NOT EXISTS " + quoteIdent("DebtAgreement_householdId_dueDate_idx") + " ON " + quoteIdent("DebtAgreement") + "(" + quoteIdent("householdId") + ", " + quoteIdent("dueDate") + ")");
}

function rebuildBillOverrideCurrency(db) {
  if (!tableExists(db, "BillOverride")) return;
  const columns = db.prepare("PRAGMA table_info(" + quoteIdent("BillOverride") + ")").all().map((column) => column.name);
  if (!columns.length) return;
  const requiredColumns = ["currency", "previousBalance", "paidAmount", "newCharges", "adjustments", "interest"];
  if (requiredColumns.every((column) => columns.includes(column))) return;

  for (const indexName of [
    "BillOverride_accountId_statementMonth_key",
    "BillOverride_accountId_statementMonth_currency_key",
    "BillOverride_accountId_idx",
    "BillOverride_statementMonth_idx",
  ]) {
    db.exec("DROP INDEX IF EXISTS " + quoteIdent(indexName));
  }
  db.exec("DROP TABLE IF EXISTS " + quoteIdent("BillOverride__currency_fix"));
  db.exec("ALTER TABLE " + quoteIdent("BillOverride") + " RENAME TO " + quoteIdent("BillOverride__currency_fix"));
  db.exec(
    "CREATE TABLE " + quoteIdent("BillOverride") + " (" +
      '"id" TEXT NOT NULL PRIMARY KEY, ' +
      '"accountId" TEXT NOT NULL, ' +
      '"statementMonth" TEXT NOT NULL, ' +
      '"currency" TEXT NOT NULL DEFAULT \\'CNY\\', ' +
      '"amount" DECIMAL NOT NULL, ' +
      '"previousBalance" DECIMAL, ' +
      '"paidAmount" DECIMAL, ' +
      '"newCharges" DECIMAL, ' +
      '"adjustments" DECIMAL, ' +
      '"interest" DECIMAL, ' +
      '"note" TEXT, ' +
      '"createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, ' +
      '"updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, ' +
      'CONSTRAINT "BillOverride_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE' +
    ")",
  );
  const targetColumns = [
    "id",
    "accountId",
    "statementMonth",
    "currency",
    "amount",
    "previousBalance",
    "paidAmount",
    "newCharges",
    "adjustments",
    "interest",
    "note",
    "createdAt",
    "updatedAt",
  ];
  const selectParts = targetColumns.map((column) => {
    if (column === "currency") return columns.includes("currency") ? quoteIdent("currency") : "'CNY'";
    if (columns.includes(column)) return quoteIdent(column);
    return "NULL";
  });
  const quotedColumns = targetColumns.map((column) => quoteIdent(column)).join(", ");
  db.exec(
    "INSERT INTO " + quoteIdent("BillOverride") + " (" + quotedColumns + ") " +
      "SELECT " + selectParts.join(", ") + " FROM " + quoteIdent("BillOverride__currency_fix"),
  );
  db.exec("DROP TABLE " + quoteIdent("BillOverride__currency_fix"));
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS " + quoteIdent("BillOverride_accountId_statementMonth_currency_key") + " ON " + quoteIdent("BillOverride") + "(" + quoteIdent("accountId") + ", " + quoteIdent("statementMonth") + ", " + quoteIdent("currency") + ")");
  db.exec("CREATE INDEX IF NOT EXISTS " + quoteIdent("BillOverride_accountId_idx") + " ON " + quoteIdent("BillOverride") + "(" + quoteIdent("accountId") + ")");
  db.exec("CREATE INDEX IF NOT EXISTS " + quoteIdent("BillOverride_statementMonth_idx") + " ON " + quoteIdent("BillOverride") + "(" + quoteIdent("statementMonth") + ")");
}

function rebuildReimbursementItemsNullableSources(db) {
  if (!tableExists(db, "reimbursement_items")) return;
  const columns = db.prepare("PRAGMA table_info(" + quoteIdent("reimbursement_items") + ")").all();
  const txRecordColumn = columns.find((column) => column.name === "txRecordId");
  const advanceAccountColumn = columns.find((column) => column.name === "advanceAccountId");
  if (!txRecordColumn || !advanceAccountColumn) return;
  if (!txRecordColumn.notnull && !advanceAccountColumn.notnull) return;

  const columnNames = columns.map((column) => column.name);
  for (const indexName of [
    "reimbursement_items_txRecordId_key",
    "reimbursement_items_reimbursementId_idx",
    "reimbursement_items_advanceAccountId_idx",
  ]) {
    db.exec("DROP INDEX IF EXISTS " + quoteIdent(indexName));
  }
  db.exec("DROP TABLE IF EXISTS " + quoteIdent("reimbursement_items__nullable_fix"));
  db.exec("ALTER TABLE " + quoteIdent("reimbursement_items") + " RENAME TO " + quoteIdent("reimbursement_items__nullable_fix"));
  db.exec(
    "CREATE TABLE " + quoteIdent("reimbursement_items") + " (" +
      '"id" TEXT NOT NULL PRIMARY KEY, ' +
      '"reimbursementId" TEXT NOT NULL, ' +
      '"txRecordId" TEXT, ' +
      '"advanceAccountId" TEXT, ' +
      '"amount" DECIMAL NOT NULL, ' +
      '"entryDate" DATETIME NOT NULL, ' +
      '"categoryName" TEXT, ' +
      '"expenseItem" TEXT, ' +
      '"fromPlace" TEXT, ' +
      '"toPlace" TEXT, ' +
      '"vehicle" TEXT, ' +
      '"note" TEXT, ' +
      '"invoiceCode" TEXT, ' +
      '"invoiceNumber" TEXT, ' +
      '"invoiceAmount" DECIMAL, ' +
      '"createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, ' +
      '"updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, ' +
      'CONSTRAINT "reimbursement_items_reimbursementId_fkey" FOREIGN KEY ("reimbursementId") REFERENCES "reimbursements"("id") ON DELETE CASCADE ON UPDATE CASCADE' +
    ")",
  );

  const targetColumns = [
    "id",
    "reimbursementId",
    "txRecordId",
    "advanceAccountId",
    "amount",
    "entryDate",
    "categoryName",
    "expenseItem",
    "fromPlace",
    "toPlace",
    "vehicle",
    "note",
    "invoiceCode",
    "invoiceNumber",
    "invoiceAmount",
    "createdAt",
    "updatedAt",
  ].filter((column) => columnNames.includes(column));
  const quotedColumns = targetColumns.map((column) => quoteIdent(column)).join(", ");
  db.exec(
    "INSERT INTO " + quoteIdent("reimbursement_items") + " (" + quotedColumns + ") " +
      "SELECT " + quotedColumns + " FROM " + quoteIdent("reimbursement_items__nullable_fix"),
  );
  db.exec("DROP TABLE " + quoteIdent("reimbursement_items__nullable_fix"));
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS " + quoteIdent("reimbursement_items_txRecordId_key") + " ON " + quoteIdent("reimbursement_items") + "(" + quoteIdent("txRecordId") + ")");
  db.exec("CREATE INDEX IF NOT EXISTS " + quoteIdent("reimbursement_items_reimbursementId_idx") + " ON " + quoteIdent("reimbursement_items") + "(" + quoteIdent("reimbursementId") + ")");
  db.exec("CREATE INDEX IF NOT EXISTS " + quoteIdent("reimbursement_items_advanceAccountId_idx") + " ON " + quoteIdent("reimbursement_items") + "(" + quoteIdent("advanceAccountId") + ")");
}

function databasePathFromUrl(value) {
  if (!value || !value.startsWith("file:")) {
    throw new Error("DATABASE_URL must be a SQLite file: URL.");
  }
  const rawPath = value.slice("file:".length);
  return path.resolve(decodeURIComponent(rawPath));
}

function quoteIdent(value) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    throw new Error("Unsafe SQLite identifier: " + value);
  }
  return '"' + value + '"';
}

function tableExists(db, tableName) {
  return Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName));
}

function columnExists(db, tableName, columnName) {
  return db.prepare("PRAGMA table_info(" + quoteIdent(tableName) + ")").all().some((column) => column.name === columnName);
}

function addColumnIfMissing(db, tableName, columnName, definition) {
  if (!tableExists(db, tableName)) {
    throw new Error("SQLite migration target table is missing: " + tableName);
  }
  if (columnExists(db, tableName, columnName)) return;
  db.exec("ALTER TABLE " + quoteIdent(tableName) + " ADD COLUMN " + quoteIdent(columnName) + " " + definition);
}

function addCategorySortOrder(db) {
  if (!tableExists(db, "Category")) return;
  addColumnIfMissing(db, "Category", "sortOrder", "INTEGER NOT NULL DEFAULT 0");

  const rows = db.prepare(
    "SELECT \\\"id\\\", \\\"householdId\\\", \\\"type\\\", \\\"parentId\\\", \\\"name\\\" FROM \\\"Category\\\" ORDER BY \\\"householdId\\\" ASC, \\\"type\\\" ASC, \\\"parentId\\\" ASC, \\\"name\\\" ASC, \\\"id\\\" ASC",
  ).all();
  const nextOrderByBucket = new Map();
  const update = db.prepare("UPDATE \\\"Category\\\" SET \\\"sortOrder\\\" = ? WHERE \\\"id\\\" = ?");
  for (const row of rows) {
    const bucketKey = [row.householdId ?? "", row.type ?? "", row.parentId ?? ""].join("\u001f");
    const nextOrder = nextOrderByBucket.get(bucketKey) ?? 0;
    update.run(nextOrder, row.id);
    nextOrderByBucket.set(bucketKey, nextOrder + 1);
  }

  db.exec("CREATE INDEX IF NOT EXISTS \\\"Category_householdId_type_parentId_sortOrder_idx\\\" ON \\\"Category\\\"(\\\"householdId\\\", \\\"type\\\", \\\"parentId\\\", \\\"sortOrder\\\")");
}

function createCreditCardBillingDayTable(db) {
  db.exec([
    "CREATE TABLE IF NOT EXISTS \\\"CreditCardBillingDay\\\" (\\\"id\\\" TEXT NOT NULL PRIMARY KEY, \\\"accountId\\\" TEXT NOT NULL, \\\"effectiveDate\\\" DATETIME NOT NULL, \\\"billingDay\\\" INTEGER NOT NULL, \\\"createdAt\\\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, \\\"updatedAt\\\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT \\\"CreditCardBillingDay_accountId_fkey\\\" FOREIGN KEY (\\\"accountId\\\") REFERENCES \\\"Account\\\"(\\\"id\\\") ON DELETE CASCADE ON UPDATE CASCADE)",
    "CREATE INDEX IF NOT EXISTS \\\"CreditCardBillingDay_accountId_idx\\\" ON \\\"CreditCardBillingDay\\\"(\\\"accountId\\\")",
    "CREATE UNIQUE INDEX IF NOT EXISTS \\\"CreditCardBillingDay_accountId_effectiveDate_key\\\" ON \\\"CreditCardBillingDay\\\"(\\\"accountId\\\", \\\"effectiveDate\\\")",
  ].join(";"));
  addColumnIfMissing(db, "CreditCardBillingDay", "updatedAt", "DATETIME NOT NULL DEFAULT '1970-01-01 00:00:00'");
  if (!tableExists(db, "Account")) return;
  db.exec("INSERT OR IGNORE INTO \\\"CreditCardBillingDay\\\" (\\\"id\\\", \\\"accountId\\\", \\\"effectiveDate\\\", \\\"billingDay\\\") SELECT 'ccbd_' || \\\"id\\\" || '_19000101', \\\"id\\\", '1900-01-01 00:00:00', \\\"billingDay\\\" FROM \\\"Account\\\" WHERE \\\"kind\\\" = 'bank_credit' AND \\\"billingDay\\\" IS NOT NULL");
}

function createCreditCardCreditLimitTable(db) {
  db.exec([
    "CREATE TABLE IF NOT EXISTS \\\"CreditCardCreditLimit\\\" (\\\"id\\\" TEXT NOT NULL PRIMARY KEY, \\\"accountId\\\" TEXT NOT NULL, \\\"effectiveDate\\\" DATETIME NOT NULL, \\\"creditLimit\\\" DECIMAL, \\\"createdAt\\\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, \\\"updatedAt\\\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT \\\"CreditCardCreditLimit_accountId_fkey\\\" FOREIGN KEY (\\\"accountId\\\") REFERENCES \\\"Account\\\"(\\\"id\\\") ON DELETE CASCADE ON UPDATE CASCADE)",
    "CREATE INDEX IF NOT EXISTS \\\"CreditCardCreditLimit_accountId_idx\\\" ON \\\"CreditCardCreditLimit\\\"(\\\"accountId\\\")",
    "CREATE UNIQUE INDEX IF NOT EXISTS \\\"CreditCardCreditLimit_accountId_effectiveDate_key\\\" ON \\\"CreditCardCreditLimit\\\"(\\\"accountId\\\", \\\"effectiveDate\\\")",
  ].join(";"));
  addColumnIfMissing(db, "CreditCardCreditLimit", "updatedAt", "DATETIME NOT NULL DEFAULT '1970-01-01 00:00:00'");
  if (!tableExists(db, "Account")) return;
  db.exec("INSERT OR IGNORE INTO \\\"CreditCardCreditLimit\\\" (\\\"id\\\", \\\"accountId\\\", \\\"effectiveDate\\\", \\\"creditLimit\\\") SELECT 'cccl_' || \\\"id\\\" || '_19000101', \\\"id\\\", '1900-01-01 00:00:00', \\\"creditLimit\\\" FROM \\\"Account\\\" WHERE \\\"kind\\\" = 'bank_credit' AND \\\"creditLimit\\\" IS NOT NULL");
}

function splitSqlStatements(sql) {
  const statements = [];
  let current = "";
  let quote = null;
  for (let i = 0; i < sql.length; i += 1) {
    const char = sql[i];
    const next = sql[i + 1];
    current += char;
    if (quote) {
      if (char === quote) {
        if (next === quote) {
          current += next;
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === ";") {
      const statement = current.slice(0, -1).trim();
      if (statement) statements.push(statement);
      current = "";
    }
  }
  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

function stripLeadingSqlComments(statement) {
  let value = statement.trim();
  while (value.startsWith("--")) {
    const newline = value.indexOf("\\n");
    if (newline < 0) return "";
    value = value.slice(newline + 1).trim();
  }
  return value;
}

function createTableNameFromStatement(statement) {
  const match = /^CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?"?([^"\\s(]+)"?/i.exec(statement.trim());
  return match ? match[1] : "";
}

function createIndexTableNameFromStatement(statement) {
  const match = /^CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?"?[^"\\s(]+"?\\s+ON\\s+"?([^"\\s(]+)"?/i.exec(statement.trim());
  return match ? match[1] : "";
}

function createIndexStatementIfMissing(statement) {
  const trimmed = statement.trim();
  if (/^CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+IF\\s+NOT\\s+EXISTS\\s+/i.test(trimmed)) return trimmed;
  if (/^CREATE\\s+UNIQUE\\s+INDEX\\s+/i.test(trimmed)) {
    return trimmed.replace(/^CREATE\\s+UNIQUE\\s+INDEX\\s+/i, "CREATE UNIQUE INDEX IF NOT EXISTS ");
  }
  return trimmed.replace(/^CREATE\\s+INDEX\\s+/i, "CREATE INDEX IF NOT EXISTS ");
}

function splitSqlListItems(value) {
  const items = [];
  let current = "";
  let quote = null;
  let depth = 0;
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i];
    const next = value[i + 1];
    if (quote) {
      current += char;
      if (char === quote) {
        if (next === quote) {
          current += next;
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (char === "(") {
      depth += 1;
      current += char;
      continue;
    }
    if (char === ")") {
      depth = Math.max(0, depth - 1);
      current += char;
      continue;
    }
    if (char === "," && depth === 0) {
      const item = current.trim();
      if (item) items.push(item);
      current = "";
      continue;
    }
    current += char;
  }
  const tail = current.trim();
  if (tail) items.push(tail);
  return items;
}

function createTableBodyFromStatement(statement) {
  const trimmed = statement.trim();
  const start = trimmed.indexOf("(");
  if (start < 0) return "";
  let body = "";
  let quote = null;
  let depth = 1;
  for (let i = start + 1; i < trimmed.length; i += 1) {
    const char = trimmed[i];
    const next = trimmed[i + 1];
    if (quote) {
      body += char;
      if (char === quote) {
        if (next === quote) {
          body += next;
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      body += char;
      continue;
    }
    if (char === "(") {
      depth += 1;
      body += char;
      continue;
    }
    if (char === ")") {
      depth -= 1;
      if (depth === 0) return body;
      body += char;
      continue;
    }
    body += char;
  }
  return "";
}

function createTableColumnDefinitionsFromStatement(statement) {
  const columns = [];
  for (const item of splitSqlListItems(createTableBodyFromStatement(statement))) {
    const trimmed = item.trim();
    if (!trimmed || /^(?:CONSTRAINT|PRIMARY|FOREIGN|UNIQUE|CHECK)\\b/i.test(trimmed)) continue;
    const quoted = /^"([^"]+)"\\s+([\\s\\S]+)$/.exec(trimmed);
    if (quoted) {
      columns.push({ name: quoted[1], definition: quoted[2].trim() });
      continue;
    }
    const bare = /^([A-Za-z_][A-Za-z0-9_]*)\\s+([\\s\\S]+)$/.exec(trimmed);
    if (bare) columns.push({ name: bare[1], definition: bare[2].trim() });
  }
  return columns;
}

function canAddColumnFromCreateTableDefinition(definition) {
  const upper = definition.toUpperCase();
  if (/\\bPRIMARY\\s+KEY\\b|\\bUNIQUE\\b/.test(upper)) return false;
  if (/\\bGENERATED\\b|\\bAS\\s*\\(/.test(upper)) return false;
  if (/\\bNOT\\s+NULL\\b/.test(upper) && !/\\bDEFAULT\\b/.test(upper)) return false;
  if (/\\bDEFAULT\\s+(?:CURRENT_TIME|CURRENT_DATE|CURRENT_TIMESTAMP)\\b/.test(upper)) return false;
  if (/\\bDEFAULT\\s*\\(/.test(upper)) return false;
  return true;
}

function applyMissingColumnsFromCreateTableStatement(db, statement) {
  const tableName = createTableNameFromStatement(statement);
  if (!tableName || !tableExists(db, tableName)) return;
  for (const column of createTableColumnDefinitionsFromStatement(statement)) {
    if (columnExists(db, tableName, column.name)) continue;
    if (!canAddColumnFromCreateTableDefinition(column.definition)) {
      console.warn("SQLite schema column skipped from native-init.sql because it cannot be safely added: " + tableName + "." + column.name);
      continue;
    }
    try {
      addColumnIfMissing(db, tableName, column.name, column.definition);
      console.log("SQLite schema column added from native-init.sql: " + tableName + "." + column.name);
    } catch (error) {
      console.warn("SQLite schema column skipped from native-init.sql for " + tableName + "." + column.name + ": " + (error && error.message ? error.message : String(error)));
    }
  }
}

function createIndexColumnNamesFromStatement(statement) {
  const match = /\\(([^()]*)\\)\\s*(?:WHERE\\s+.*)?$/i.exec(statement.trim());
  if (!match) return [];
  const names = [];
  for (const item of splitSqlListItems(match[1])) {
    const normalized = item.trim().replace(/\\s+(?:ASC|DESC)\\s*$/i, "");
    const quoted = /^"([^"]+)"$/.exec(normalized);
    if (quoted) {
      names.push(quoted[1]);
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(normalized)) {
      names.push(normalized);
      continue;
    }
    return [];
  }
  return names;
}

function indexColumnsExist(db, tableName, columnNames) {
  if (!columnNames.length) return true;
  const existingColumns = new Set(db.prepare("PRAGMA table_info(" + quoteIdent(tableName) + ")").all().map((column) => column.name));
  return columnNames.every((columnName) => existingColumns.has(columnName));
}

function applyMissingSchemaObjectsFromInitSql(db, sqlPath) {
  const statements = splitSqlStatements(fs.readFileSync(sqlPath, "utf8"));
  for (const rawStatement of statements) {
    const statement = stripLeadingSqlComments(rawStatement);
    if (!/^CREATE\\s+TABLE\\s+/i.test(statement)) continue;
    const tableName = createTableNameFromStatement(statement);
    if (!tableName || tableExists(db, tableName)) continue;
    db.exec(statement);
    console.log("SQLite schema table added from native-init.sql: " + tableName);
  }
  for (const rawStatement of statements) {
    const statement = stripLeadingSqlComments(rawStatement);
    if (!/^CREATE\\s+TABLE\\s+/i.test(statement)) continue;
    applyMissingColumnsFromCreateTableStatement(db, statement);
  }
  for (const rawStatement of statements) {
    const statement = stripLeadingSqlComments(rawStatement);
    if (!/^CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+/i.test(statement)) continue;
    const tableName = createIndexTableNameFromStatement(statement);
    if (!tableName || !tableExists(db, tableName)) continue;
    const columnNames = createIndexColumnNamesFromStatement(statement);
    if (!indexColumnsExist(db, tableName, columnNames)) {
      console.warn("SQLite schema index skipped from native-init.sql because columns are missing on " + tableName);
      continue;
    }
    try {
      db.exec(createIndexStatementIfMissing(statement));
    } catch (error) {
      console.warn("SQLite schema index skipped from native-init.sql for " + tableName + ": " + (error && error.message ? error.message : String(error)));
    }
  }
}

function createStockDomainTables(db) {
  db.exec([
    "CREATE TABLE IF NOT EXISTS \\"stock_securities\\" (\\"id\\" TEXT NOT NULL PRIMARY KEY, \\"householdId\\" TEXT NOT NULL, \\"market\\" TEXT NOT NULL, \\"stockCode\\" TEXT NOT NULL, \\"stockName\\" TEXT NOT NULL, \\"currency\\" TEXT NOT NULL DEFAULT 'CNY', \\"exchange\\" TEXT, \\"isActive\\" BOOLEAN NOT NULL DEFAULT true, \\"createdAt\\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, \\"updatedAt\\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT \\"stock_securities_householdId_fkey\\" FOREIGN KEY (\\"householdId\\") REFERENCES \\"Household\\"(\\"id\\") ON DELETE CASCADE ON UPDATE CASCADE)",
    "CREATE TABLE IF NOT EXISTS \\"stock_holdings\\" (\\"id\\" TEXT NOT NULL PRIMARY KEY, \\"householdId\\" TEXT NOT NULL, \\"accountId\\" TEXT NOT NULL, \\"securityId\\" TEXT NOT NULL, \\"market\\" TEXT NOT NULL, \\"stockCode\\" TEXT NOT NULL, \\"stockName\\" TEXT, \\"quantity\\" DECIMAL NOT NULL DEFAULT 0, \\"avgCost\\" DECIMAL NOT NULL DEFAULT 0, \\"cost\\" DECIMAL NOT NULL DEFAULT 0, \\"latestPrice\\" DECIMAL, \\"marketValue\\" DECIMAL NOT NULL DEFAULT 0, \\"historicalProfit\\" DECIMAL NOT NULL DEFAULT 0, \\"updatedAt\\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT \\"stock_holdings_householdId_fkey\\" FOREIGN KEY (\\"householdId\\") REFERENCES \\"Household\\"(\\"id\\") ON DELETE CASCADE ON UPDATE CASCADE, CONSTRAINT \\"stock_holdings_accountId_fkey\\" FOREIGN KEY (\\"accountId\\") REFERENCES \\"Account\\"(\\"id\\") ON DELETE CASCADE ON UPDATE CASCADE, CONSTRAINT \\"stock_holdings_securityId_fkey\\" FOREIGN KEY (\\"securityId\\") REFERENCES \\"stock_securities\\"(\\"id\\") ON DELETE CASCADE ON UPDATE CASCADE)",
    "CREATE TABLE IF NOT EXISTS \\"stock_transactions\\" (\\"id\\" TEXT NOT NULL PRIMARY KEY, \\"householdId\\" TEXT NOT NULL, \\"stockAccountId\\" TEXT NOT NULL, \\"cashAccountId\\" TEXT, \\"cashEntryId\\" TEXT, \\"securityId\\" TEXT, \\"market\\" TEXT NOT NULL, \\"stockCode\\" TEXT NOT NULL, \\"stockName\\" TEXT, \\"action\\" TEXT NOT NULL, \\"source\\" TEXT DEFAULT 'manual', \\"tradeDate\\" DATETIME NOT NULL, \\"settleDate\\" DATETIME, \\"grossAmount\\" DECIMAL NOT NULL, \\"netAmount\\" DECIMAL, \\"quantity\\" DECIMAL, \\"price\\" DECIMAL, \\"fee\\" DECIMAL, \\"commission\\" DECIMAL, \\"stampTax\\" DECIMAL, \\"transferFee\\" DECIMAL, \\"exchangeFee\\" DECIMAL, \\"regulatoryFee\\" DECIMAL, \\"otherFee\\" DECIMAL, \\"realizedProfit\\" DECIMAL, \\"externalLinkId\\" TEXT, \\"brokerTradeId\\" TEXT, \\"note\\" TEXT, \\"deletedAt\\" DATETIME, \\"createdAt\\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, \\"updatedAt\\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT \\"stock_transactions_householdId_fkey\\" FOREIGN KEY (\\"householdId\\") REFERENCES \\"Household\\"(\\"id\\") ON DELETE CASCADE ON UPDATE CASCADE, CONSTRAINT \\"stock_transactions_stockAccountId_fkey\\" FOREIGN KEY (\\"stockAccountId\\") REFERENCES \\"Account\\"(\\"id\\") ON DELETE CASCADE ON UPDATE CASCADE, CONSTRAINT \\"stock_transactions_cashAccountId_fkey\\" FOREIGN KEY (\\"cashAccountId\\") REFERENCES \\"Account\\"(\\"id\\") ON DELETE SET NULL ON UPDATE CASCADE, CONSTRAINT \\"stock_transactions_securityId_fkey\\" FOREIGN KEY (\\"securityId\\") REFERENCES \\"stock_securities\\"(\\"id\\") ON DELETE SET NULL ON UPDATE CASCADE)",
    "CREATE TABLE IF NOT EXISTS \\"stock_price_cache\\" (\\"id\\" TEXT NOT NULL PRIMARY KEY, \\"securityId\\" TEXT, \\"market\\" TEXT NOT NULL, \\"stockCode\\" TEXT NOT NULL, \\"priceDate\\" DATETIME NOT NULL, \\"closePrice\\" DECIMAL NOT NULL, \\"currency\\" TEXT NOT NULL DEFAULT 'CNY', \\"source\\" TEXT NOT NULL DEFAULT 'manual', \\"createdAt\\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, \\"updatedAt\\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT \\"stock_price_cache_securityId_fkey\\" FOREIGN KEY (\\"securityId\\") REFERENCES \\"stock_securities\\"(\\"id\\") ON DELETE SET NULL ON UPDATE CASCADE)",
    "CREATE TABLE IF NOT EXISTS \\"stock_fee_rules\\" (\\"id\\" TEXT NOT NULL PRIMARY KEY, \\"accountId\\" TEXT NOT NULL, \\"securityId\\" TEXT, \\"market\\" TEXT, \\"stockCode\\" TEXT, \\"feeType\\" TEXT NOT NULL, \\"direction\\" TEXT NOT NULL DEFAULT 'both', \\"rate\\" DECIMAL, \\"amount\\" DECIMAL, \\"minAmount\\" DECIMAL, \\"currency\\" TEXT NOT NULL DEFAULT 'CNY', \\"effectiveDate\\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, \\"source\\" TEXT NOT NULL DEFAULT 'manual', \\"note\\" TEXT, \\"createdAt\\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, \\"updatedAt\\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT \\"stock_fee_rules_accountId_fkey\\" FOREIGN KEY (\\"accountId\\") REFERENCES \\"Account\\"(\\"id\\") ON DELETE CASCADE ON UPDATE CASCADE, CONSTRAINT \\"stock_fee_rules_securityId_fkey\\" FOREIGN KEY (\\"securityId\\") REFERENCES \\"stock_securities\\"(\\"id\\") ON DELETE SET NULL ON UPDATE CASCADE)",
    "CREATE UNIQUE INDEX IF NOT EXISTS \\"stock_securities_householdId_market_stockCode_key\\" ON \\"stock_securities\\"(\\"householdId\\", \\"market\\", \\"stockCode\\")",
    "CREATE INDEX IF NOT EXISTS \\"stock_securities_householdId_stockName_idx\\" ON \\"stock_securities\\"(\\"householdId\\", \\"stockName\\")",
    "CREATE INDEX IF NOT EXISTS \\"stock_securities_market_stockCode_idx\\" ON \\"stock_securities\\"(\\"market\\", \\"stockCode\\")",
    "CREATE UNIQUE INDEX IF NOT EXISTS \\"stock_holdings_accountId_securityId_key\\" ON \\"stock_holdings\\"(\\"accountId\\", \\"securityId\\")",
    "CREATE INDEX IF NOT EXISTS \\"stock_holdings_householdId_accountId_idx\\" ON \\"stock_holdings\\"(\\"householdId\\", \\"accountId\\")",
    "CREATE INDEX IF NOT EXISTS \\"stock_holdings_accountId_idx\\" ON \\"stock_holdings\\"(\\"accountId\\")",
    "CREATE INDEX IF NOT EXISTS \\"stock_holdings_securityId_idx\\" ON \\"stock_holdings\\"(\\"securityId\\")",
    "CREATE INDEX IF NOT EXISTS \\"stock_holdings_market_stockCode_idx\\" ON \\"stock_holdings\\"(\\"market\\", \\"stockCode\\")",
    "CREATE UNIQUE INDEX IF NOT EXISTS \\"stock_transactions_cashEntryId_key\\" ON \\"stock_transactions\\"(\\"cashEntryId\\")",
    "CREATE UNIQUE INDEX IF NOT EXISTS \\"stock_transactions_householdId_stockAccountId_externalLinkId_key\\" ON \\"stock_transactions\\"(\\"householdId\\", \\"stockAccountId\\", \\"externalLinkId\\")",
    "CREATE INDEX IF NOT EXISTS \\"stock_transactions_householdId_stockAccountId_tradeDate_idx\\" ON \\"stock_transactions\\"(\\"householdId\\", \\"stockAccountId\\", \\"tradeDate\\")",
    "CREATE INDEX IF NOT EXISTS \\"stock_transactions_cashAccountId_tradeDate_idx\\" ON \\"stock_transactions\\"(\\"cashAccountId\\", \\"tradeDate\\")",
    "CREATE INDEX IF NOT EXISTS \\"stock_transactions_securityId_tradeDate_idx\\" ON \\"stock_transactions\\"(\\"securityId\\", \\"tradeDate\\")",
    "CREATE INDEX IF NOT EXISTS \\"stock_transactions_market_stockCode_tradeDate_idx\\" ON \\"stock_transactions\\"(\\"market\\", \\"stockCode\\", \\"tradeDate\\")",
    "CREATE INDEX IF NOT EXISTS \\"stock_transactions_brokerTradeId_idx\\" ON \\"stock_transactions\\"(\\"brokerTradeId\\")",
    "CREATE INDEX IF NOT EXISTS \\"stock_transactions_deletedAt_idx\\" ON \\"stock_transactions\\"(\\"deletedAt\\")",
    "CREATE UNIQUE INDEX IF NOT EXISTS \\"stock_price_cache_market_stockCode_priceDate_key\\" ON \\"stock_price_cache\\"(\\"market\\", \\"stockCode\\", \\"priceDate\\")",
    "CREATE INDEX IF NOT EXISTS \\"stock_price_cache_securityId_priceDate_idx\\" ON \\"stock_price_cache\\"(\\"securityId\\", \\"priceDate\\")",
    "CREATE INDEX IF NOT EXISTS \\"stock_price_cache_priceDate_idx\\" ON \\"stock_price_cache\\"(\\"priceDate\\")",
    "CREATE INDEX IF NOT EXISTS \\"stock_fee_rules_accountId_feeType_direction_idx\\" ON \\"stock_fee_rules\\"(\\"accountId\\", \\"feeType\\", \\"direction\\")",
    "CREATE INDEX IF NOT EXISTS \\"stock_fee_rules_accountId_securityId_feeType_direction_idx\\" ON \\"stock_fee_rules\\"(\\"accountId\\", \\"securityId\\", \\"feeType\\", \\"direction\\")",
    "CREATE INDEX IF NOT EXISTS \\"stock_fee_rules_accountId_market_stockCode_feeType_direction_idx\\" ON \\"stock_fee_rules\\"(\\"accountId\\", \\"market\\", \\"stockCode\\", \\"feeType\\", \\"direction\\")",
    "CREATE INDEX IF NOT EXISTS \\"stock_fee_rules_effectiveDate_idx\\" ON \\"stock_fee_rules\\"(\\"effectiveDate\\")",
  ].join(";"));
  addColumnIfMissing(db, "entry_business_links", "stockTransactionId", "TEXT");
  db.exec("CREATE INDEX IF NOT EXISTS \\"entry_business_links_stockTransactionId_idx\\" ON \\"entry_business_links\\"(\\"stockTransactionId\\")");
}

function createStockReferenceTables(db) {
  db.exec([
    "CREATE TABLE IF NOT EXISTS \\"stock_market_fee_rules\\" (\\"id\\" TEXT NOT NULL PRIMARY KEY, \\"householdId\\" TEXT, \\"market\\" TEXT NOT NULL, \\"stockCode\\" TEXT, \\"feeType\\" TEXT NOT NULL, \\"direction\\" TEXT NOT NULL DEFAULT 'both', \\"rate\\" DECIMAL, \\"amount\\" DECIMAL, \\"minAmount\\" DECIMAL, \\"currency\\" TEXT NOT NULL DEFAULT 'CNY', \\"effectiveDate\\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, \\"source\\" TEXT NOT NULL DEFAULT 'system', \\"sourceUrl\\" TEXT, \\"note\\" TEXT, \\"createdAt\\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, \\"updatedAt\\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT \\"stock_market_fee_rules_householdId_fkey\\" FOREIGN KEY (\\"householdId\\") REFERENCES \\"Household\\"(\\"id\\") ON DELETE CASCADE ON UPDATE CASCADE)",
    "CREATE TABLE IF NOT EXISTS \\"stock_brokerage_catalog\\" (\\"id\\" TEXT NOT NULL PRIMARY KEY, \\"name\\" TEXT NOT NULL, \\"shortName\\" TEXT, \\"aliases\\" TEXT, \\"registryCode\\" TEXT, \\"officialWebsite\\" TEXT, \\"source\\" TEXT NOT NULL DEFAULT 'manual', \\"sourceUrl\\" TEXT, \\"sourceUpdatedAt\\" DATETIME, \\"isActive\\" BOOLEAN NOT NULL DEFAULT true, \\"createdAt\\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, \\"updatedAt\\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)",
    "CREATE INDEX IF NOT EXISTS \\"stock_market_fee_rules_householdId_market_stockCode_feeType_direction_idx\\" ON \\"stock_market_fee_rules\\"(\\"householdId\\", \\"market\\", \\"stockCode\\", \\"feeType\\", \\"direction\\")",
    "CREATE INDEX IF NOT EXISTS \\"stock_market_fee_rules_market_stockCode_feeType_direction_idx\\" ON \\"stock_market_fee_rules\\"(\\"market\\", \\"stockCode\\", \\"feeType\\", \\"direction\\")",
    "CREATE INDEX IF NOT EXISTS \\"stock_market_fee_rules_effectiveDate_idx\\" ON \\"stock_market_fee_rules\\"(\\"effectiveDate\\")",
    "CREATE UNIQUE INDEX IF NOT EXISTS \\"stock_brokerage_catalog_name_key\\" ON \\"stock_brokerage_catalog\\"(\\"name\\")",
    "CREATE INDEX IF NOT EXISTS \\"stock_brokerage_catalog_shortName_idx\\" ON \\"stock_brokerage_catalog\\"(\\"shortName\\")",
    "CREATE INDEX IF NOT EXISTS \\"stock_brokerage_catalog_registryCode_idx\\" ON \\"stock_brokerage_catalog\\"(\\"registryCode\\")",
    "CREATE INDEX IF NOT EXISTS \\"stock_brokerage_catalog_isActive_idx\\" ON \\"stock_brokerage_catalog\\"(\\"isActive\\")",
  ].join(";"));
}

function createDepositProductTables(db) {
  db.exec([
    "CREATE TABLE IF NOT EXISTS \\"DepositProduct\\" (\\"id\\" TEXT NOT NULL PRIMARY KEY, \\"name\\" TEXT NOT NULL, \\"shortName\\" TEXT, \\"currency\\" TEXT NOT NULL DEFAULT 'CNY', \\"annualRate\\" DECIMAL, \\"termDays\\" INTEGER, \\"note\\" TEXT, \\"isActive\\" BOOLEAN NOT NULL DEFAULT true, \\"householdId\\" TEXT NOT NULL, \\"institutionId\\" TEXT, \\"createdAt\\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, \\"updatedAt\\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT \\"DepositProduct_householdId_fkey\\" FOREIGN KEY (\\"householdId\\") REFERENCES \\"Household\\"(\\"id\\") ON DELETE CASCADE ON UPDATE CASCADE, CONSTRAINT \\"DepositProduct_institutionId_fkey\\" FOREIGN KEY (\\"institutionId\\") REFERENCES \\"Institution\\"(\\"id\\") ON DELETE SET NULL ON UPDATE CASCADE)",
    "CREATE UNIQUE INDEX IF NOT EXISTS \\"DepositProduct_householdId_institutionId_name_key\\" ON \\"DepositProduct\\"(\\"householdId\\", \\"institutionId\\", \\"name\\")",
    "CREATE INDEX IF NOT EXISTS \\"DepositProduct_householdId_isActive_name_idx\\" ON \\"DepositProduct\\"(\\"householdId\\", \\"isActive\\", \\"name\\")",
    "CREATE INDEX IF NOT EXISTS \\"DepositProduct_institutionId_idx\\" ON \\"DepositProduct\\"(\\"institutionId\\")",
  ].join(";"));
  if (tableExists(db, "DepositProduct") && !columnExists(db, "DepositProduct", "institutionId")) {
    addColumnIfMissing(db, "DepositProduct", "institutionId", "TEXT");
  }
  db.exec("DROP INDEX IF EXISTS \\"DepositProduct_householdId_name_key\\"");
  if (tableExists(db, "transactions")) {
    addColumnIfMissing(db, "transactions", "depositProductId", "TEXT");
    db.exec("CREATE INDEX IF NOT EXISTS \\"transactions_depositProductId_idx\\" ON \\"transactions\\"(\\"depositProductId\\")");
  }
  if (tableExists(db, "deposit_transactions")) {
    addColumnIfMissing(db, "deposit_transactions", "depositProductId", "TEXT");
    db.exec("CREATE INDEX IF NOT EXISTS \\"deposit_transactions_depositProductId_idx\\" ON \\"deposit_transactions\\"(\\"depositProductId\\")");
  }
  backfillDepositProducts(db);
}

function backfillDepositProducts(db) {
  if (!tableExists(db, "DepositProduct") || !tableExists(db, "Account")) return;
  const crypto = require("node:crypto");
  if (!columnExists(db, "DepositProduct", "institutionId")) {
    addColumnIfMissing(db, "DepositProduct", "institutionId", "TEXT");
  }
  const sources = [
    {
      table: "deposit_transactions",
      extraWhere: "",
      accountIdSql: 't.\\"accountId\\"',
      nameSql: 't.\\"productName\\"',
    },
    {
      table: "transactions",
      extraWhere: " AND t.\\"fundProductType\\" = 'deposit'",
      accountIdSql: "CASE WHEN t.\\"fundSubtype\\" IN ('redeem', 'switch_out') THEN t.\\"accountId\\" ELSE COALESCE(t.\\"toAccountId\\", t.\\"accountId\\") END",
      nameSql: 't.\\"fundName\\"',
    },
  ];
  for (const source of sources) {
    if (!tableExists(db, source.table)) continue;
    const rows = db.prepare(
      "SELECT DISTINCT t.\\"householdId\\" AS householdId, acc.\\"institutionId\\" AS institutionId, " + source.nameSql + " AS productName FROM \\"" + source.table + "\\" t JOIN \\"Account\\" acc ON acc.\\"id\\" = " + source.accountIdSql + " WHERE t.\\"deletedAt\\" IS NULL AND t.\\"householdId\\" IS NOT NULL AND COALESCE(" + source.nameSql + ", '') <> ''" + source.extraWhere
    ).all();
    for (const row of rows) {
      const name = String(row.productName || "").trim();
      if (!name) continue;
      const institutionId = row.institutionId || null;
      let product = institutionId
        ? db.prepare("SELECT \\"id\\" FROM \\"DepositProduct\\" WHERE \\"householdId\\" = ? AND \\"institutionId\\" = ? AND \\"name\\" = ?").get(row.householdId, institutionId, name)
        : db.prepare("SELECT \\"id\\" FROM \\"DepositProduct\\" WHERE \\"householdId\\" = ? AND \\"institutionId\\" IS NULL AND \\"name\\" = ?").get(row.householdId, name);
      if (!product) {
        const id = "dprod_" + crypto.createHash("md5").update(String(row.householdId) + "\u001f" + String(institutionId || "") + "\u001f" + name).digest("hex");
        db.prepare("INSERT INTO \\"DepositProduct\\" (\\"id\\", \\"name\\", \\"currency\\", \\"isActive\\", \\"householdId\\", \\"institutionId\\", \\"createdAt\\", \\"updatedAt\\") VALUES (?, ?, 'CNY', 1, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)").run(id, name, row.householdId, institutionId);
        product = { id };
      }
      const updateSql = institutionId
        ? "UPDATE \\"" + source.table + "\\" SET \\"depositProductId\\" = ? WHERE \\"id\\" IN (SELECT t.\\"id\\" FROM \\"" + source.table + "\\" t JOIN \\"Account\\" acc ON acc.\\"id\\" = " + source.accountIdSql + " WHERE t.\\"householdId\\" = ? AND " + source.nameSql + " = ? AND acc.\\"institutionId\\" = ?" + source.extraWhere + ")"
        : "UPDATE \\"" + source.table + "\\" SET \\"depositProductId\\" = ? WHERE \\"id\\" IN (SELECT t.\\"id\\" FROM \\"" + source.table + "\\" t JOIN \\"Account\\" acc ON acc.\\"id\\" = " + source.accountIdSql + " WHERE t.\\"householdId\\" = ? AND " + source.nameSql + " = ? AND acc.\\"institutionId\\" IS NULL" + source.extraWhere + ")";
      if (institutionId) db.prepare(updateSql).run(product.id, row.householdId, name, institutionId);
      else db.prepare(updateSql).run(product.id, row.householdId, name);
    }
  }
}

function createStatementRecognitionRulesTable(db) {
  db.exec([
    "CREATE TABLE IF NOT EXISTS \\"statement_recognition_rules\\" (\\"id\\" TEXT NOT NULL PRIMARY KEY, \\"householdId\\" TEXT NOT NULL, \\"targetType\\" TEXT NOT NULL, \\"transactionType\\" TEXT NOT NULL DEFAULT 'any', \\"keyword\\" TEXT NOT NULL, \\"normalizedKeyword\\" TEXT NOT NULL, \\"categoryId\\" TEXT, \\"categoryName\\" TEXT, \\"institutionId\\" TEXT, \\"institutionName\\" TEXT, \\"fieldName\\" TEXT, \\"source\\" TEXT NOT NULL DEFAULT 'system_default', \\"priority\\" INTEGER NOT NULL DEFAULT 100, \\"isActive\\" BOOLEAN NOT NULL DEFAULT true, \\"hitCount\\" INTEGER NOT NULL DEFAULT 0, \\"lastSeenAt\\" DATETIME, \\"createdAt\\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, \\"updatedAt\\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT \\"statement_recognition_rules_householdId_fkey\\" FOREIGN KEY (\\"householdId\\") REFERENCES \\"Household\\"(\\"id\\") ON DELETE CASCADE ON UPDATE CASCADE, CONSTRAINT \\"statement_recognition_rules_categoryId_fkey\\" FOREIGN KEY (\\"categoryId\\") REFERENCES \\"Category\\"(\\"id\\") ON DELETE SET NULL ON UPDATE CASCADE, CONSTRAINT \\"statement_recognition_rules_institutionId_fkey\\" FOREIGN KEY (\\"institutionId\\") REFERENCES \\"Institution\\"(\\"id\\") ON DELETE SET NULL ON UPDATE CASCADE)",
    "CREATE UNIQUE INDEX IF NOT EXISTS \\"statement_recognition_rules_householdId_targetType_transactionType_normalizedKeyword_key\\" ON \\"statement_recognition_rules\\"(\\"householdId\\", \\"targetType\\", \\"transactionType\\", \\"normalizedKeyword\\")",
    "CREATE INDEX IF NOT EXISTS \\"statement_recognition_rules_householdId_targetType_idx\\" ON \\"statement_recognition_rules\\"(\\"householdId\\", \\"targetType\\")",
    "CREATE INDEX IF NOT EXISTS \\"statement_recognition_rules_categoryId_idx\\" ON \\"statement_recognition_rules\\"(\\"categoryId\\")",
    "CREATE INDEX IF NOT EXISTS \\"statement_recognition_rules_institutionId_idx\\" ON \\"statement_recognition_rules\\"(\\"institutionId\\")",
    "CREATE INDEX IF NOT EXISTS \\"statement_recognition_rules_isActive_idx\\" ON \\"statement_recognition_rules\\"(\\"isActive\\")",
  ].join(";"));
  addColumnIfMissing(db, "statement_recognition_rules", "fieldName", "TEXT");
}

function stripCompanySuffixValue(value) {
  const text = String(value || "").trim();
  for (const suffix of ["有限责任公司", "股份有限公司", "集团有限公司", "有限公司"]) {
    const index = text.indexOf(suffix);
    if (index > 0) return text.slice(0, index).trim();
  }
  return text;
}

function migrateLegacyStatementCategoryRules(db) {
  createStatementRecognitionRulesTable(db);
  if (tableExists(db, "statement_category_rules")) {
    const rows = db.prepare("SELECT * FROM \\"statement_category_rules\\" WHERE \\"type\\" IN ('income', 'expense') AND \\"categoryName\\" IS NOT NULL AND \\"matchText\\" IS NOT NULL AND \\"normalizedText\\" IS NOT NULL").all();
    const upsert = db.prepare(
      "INSERT INTO \\"statement_recognition_rules\\" (" +
        "\\"id\\", \\"householdId\\", \\"targetType\\", \\"transactionType\\", \\"keyword\\", \\"normalizedKeyword\\", " +
        "\\"categoryId\\", \\"categoryName\\", \\"institutionId\\", \\"institutionName\\", \\"fieldName\\", \\"source\\", \\"priority\\", " +
        "\\"isActive\\", \\"hitCount\\", \\"lastSeenAt\\", \\"createdAt\\", \\"updatedAt\\") " +
      "VALUES (@id, @householdId, 'category', @transactionType, @keyword, @normalizedKeyword, @categoryId, @categoryName, NULL, NULL, NULL, @source, @priority, true, @hitCount, @lastSeenAt, @createdAt, @updatedAt) " +
      "ON CONFLICT(\\"householdId\\", \\"targetType\\", \\"transactionType\\", \\"normalizedKeyword\\") DO UPDATE SET " +
        "\\"categoryId\\" = excluded.\\"categoryId\\", " +
        "\\"categoryName\\" = excluded.\\"categoryName\\", " +
        "\\"source\\" = excluded.\\"source\\", " +
        "\\"priority\\" = CASE WHEN \\"statement_recognition_rules\\".\\"priority\\" > excluded.\\"priority\\" THEN \\"statement_recognition_rules\\".\\"priority\\" ELSE excluded.\\"priority\\" END, " +
        "\\"isActive\\" = true, " +
        "\\"hitCount\\" = \\"statement_recognition_rules\\".\\"hitCount\\" + excluded.\\"hitCount\\", " +
        "\\"lastSeenAt\\" = COALESCE(excluded.\\"lastSeenAt\\", \\"statement_recognition_rules\\".\\"lastSeenAt\\"), " +
        "\\"updatedAt\\" = CURRENT_TIMESTAMP, " +
        "\\"keyword\\" = excluded.\\"keyword\\""
    );
    for (const row of rows) {
      const keyword = stripCompanySuffixValue(row.matchText);
      const normalizedKeyword = stripCompanySuffixValue(row.normalizedText);
      if (!keyword || !normalizedKeyword) continue;
      upsert.run({
        id: "recog_legacy_" + row.id,
        householdId: row.householdId,
        transactionType: row.type,
        keyword,
        normalizedKeyword,
        categoryId: row.categoryId,
        categoryName: row.categoryName,
        source: row.source,
        priority: row.source === "system_default" ? 100 : 230,
        hitCount: Number(row.hitCount || 0),
        lastSeenAt: row.lastSeenAt,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      });
    }
    db.exec("DROP TABLE IF EXISTS \\"statement_category_rules\\"");
  }
  cleanupStatementRecognitionRuleKeywords(db);
}

function rebuildPropertyTransactionsCashEntryFk(db) {
  if (!tableExists(db, "property_transactions")) return;
  const sqlRow = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'property_transactions'").get();
  const sql = String(sqlRow && sqlRow.sql ? sqlRow.sql : "");
  if (!/REFERENCES\\s+"TxRecord"\\s*\\(\\s*"id"\\s*\\)/i.test(sql)) return;
  const columns = db.prepare("PRAGMA table_info(\\"property_transactions\\")").all().map((column) => column.name);
  if (!columns.length) return;
  const quotedColumns = columns.map((column) => quoteIdent(column)).join(", ");
  db.exec("DROP TABLE IF EXISTS \\"property_transactions__txrecord_fk_fix\\"");
  db.exec("ALTER TABLE \\"property_transactions\\" RENAME TO \\"property_transactions__txrecord_fk_fix\\"");
  db.exec(\`CREATE TABLE "property_transactions" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "householdId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "cashAccountId" TEXT,
    "cashEntryId" TEXT,
    "propertyAssetId" TEXT NOT NULL,
    "action" TEXT NOT NULL DEFAULT 'purchase',
    "source" TEXT DEFAULT 'manual',
    "tradeDate" DATETIME NOT NULL,
    "settlementDate" DATETIME,
    "amount" DECIMAL NOT NULL,
    "fee" DECIMAL,
    "tax" DECIMAL,
    "realizedProfit" DECIMAL,
    "note" TEXT,
    "deletedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "property_transactions_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "Household"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "property_transactions_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "property_transactions_cashAccountId_fkey" FOREIGN KEY ("cashAccountId") REFERENCES "Account"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "property_transactions_propertyAssetId_fkey" FOREIGN KEY ("propertyAssetId") REFERENCES "property_assets"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "property_transactions_cashEntryId_fkey" FOREIGN KEY ("cashEntryId") REFERENCES "transactions"("id") ON DELETE SET NULL ON UPDATE CASCADE
  )\`);
  db.exec("INSERT INTO \\"property_transactions\\" (" + quotedColumns + ") SELECT " + quotedColumns + " FROM \\"property_transactions__txrecord_fk_fix\\"");
  db.exec("DROP TABLE \\"property_transactions__txrecord_fk_fix\\"");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS \\"property_transactions_cashEntryId_key\\" ON \\"property_transactions\\"(\\"cashEntryId\\") WHERE \\"cashEntryId\\" IS NOT NULL");
  db.exec("CREATE INDEX IF NOT EXISTS \\"property_transactions_householdId_accountId_tradeDate_idx\\" ON \\"property_transactions\\"(\\"householdId\\", \\"accountId\\", \\"tradeDate\\")");
  db.exec("CREATE INDEX IF NOT EXISTS \\"property_transactions_cashAccountId_tradeDate_idx\\" ON \\"property_transactions\\"(\\"cashAccountId\\", \\"tradeDate\\")");
  db.exec("CREATE INDEX IF NOT EXISTS \\"property_transactions_propertyAssetId_tradeDate_idx\\" ON \\"property_transactions\\"(\\"propertyAssetId\\", \\"tradeDate\\")");
  db.exec("CREATE INDEX IF NOT EXISTS \\"property_transactions_deletedAt_idx\\" ON \\"property_transactions\\"(\\"deletedAt\\")");
}

function cleanupStatementRecognitionRuleKeywords(db) {
  if (!tableExists(db, "statement_recognition_rules")) return;
  const rows = db.prepare("SELECT \\"id\\", \\"householdId\\", \\"targetType\\", \\"transactionType\\", \\"keyword\\", \\"normalizedKeyword\\", \\"hitCount\\" FROM \\"statement_recognition_rules\\" WHERE \\"keyword\\" LIKE '%有限公司%' OR \\"normalizedKeyword\\" LIKE '%有限公司%'").all();
  const findDuplicate = db.prepare("SELECT \\"id\\" FROM \\"statement_recognition_rules\\" WHERE \\"householdId\\" = ? AND \\"targetType\\" = ? AND \\"transactionType\\" = ? AND \\"normalizedKeyword\\" = ? AND \\"id\\" <> ? LIMIT 1");
  const mergeDuplicate = db.prepare("UPDATE \\"statement_recognition_rules\\" SET \\"hitCount\\" = \\"hitCount\\" + ?, \\"updatedAt\\" = CURRENT_TIMESTAMP WHERE \\"id\\" = ?");
  const deleteRule = db.prepare("DELETE FROM \\"statement_recognition_rules\\" WHERE \\"id\\" = ?");
  const updateRule = db.prepare("UPDATE \\"statement_recognition_rules\\" SET \\"keyword\\" = ?, \\"normalizedKeyword\\" = ?, \\"updatedAt\\" = CURRENT_TIMESTAMP WHERE \\"id\\" = ?");
  for (const row of rows) {
    const keyword = stripCompanySuffixValue(row.keyword);
    const normalizedKeyword = stripCompanySuffixValue(row.normalizedKeyword);
    if (!keyword || !normalizedKeyword) continue;
    const duplicate = findDuplicate.get(row.householdId, row.targetType, row.transactionType, normalizedKeyword, row.id);
    if (duplicate) {
      mergeDuplicate.run(Number(row.hitCount || 0), duplicate.id);
      deleteRule.run(row.id);
    } else {
      updateRule.run(keyword, normalizedKeyword, row.id);
    }
  }
}

function ensureMigrationTable(db) {
  db.exec("CREATE TABLE IF NOT EXISTS _mmh_native_schema (version TEXT NOT NULL PRIMARY KEY, appliedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)");
}

// 谁最后一次写过这个账本。旧版程序读到不认识的迁移时，靠它就能直接说出
// 「账本由 0.1.86 写入，请升级到 >= 0.1.86」，而不是让用户对着迁移名猜版本。
// 老账本没有这张表，守卫那边会退回到按迁移批次日期给提示。
function ensureSchemaMetaTable(db) {
  db.exec("CREATE TABLE IF NOT EXISTS _mmh_schema_meta (key TEXT NOT NULL PRIMARY KEY, value TEXT NOT NULL, updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)");
}

function recordWriterVersion(db) {
  const version = currentProgramVersion();
  if (!version) return;
  try {
    ensureSchemaMetaTable(db);
    db.prepare("INSERT INTO _mmh_schema_meta (key, value, updatedAt) VALUES ('writerVersion', ?, CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = CURRENT_TIMESTAMP").run(version);
  } catch (error) {
    console.error("MMH 记录写入版本失败（不影响本次启动）：" + (error && error.message ? error.message : String(error)));
  }
}

function readWriterVersion(db) {
  try {
    const row = db.prepare("SELECT value FROM _mmh_schema_meta WHERE key = 'writerVersion'").get();
    if (row && row.value) return String(row.value).trim();
  } catch (error) {
    // 老账本没有 _mmh_schema_meta，属于正常情况。
  }
  return "";
}

function migrationApplied(db, version) {
  return Boolean(db.prepare("SELECT version FROM _mmh_native_schema WHERE version = ?").get(version));
}

function markMigrationApplied(db, version) {
  db.prepare("INSERT OR IGNORE INTO _mmh_native_schema (version) VALUES (?)").run(version);
}

const MIGRATION_INTRODUCED_IN = MIGRATIONS.reduce((map, migration) => {
  if (migration.introducedIn) map[migration.version] = migration.introducedIn;
  return map;
}, {});

function startupDataDir() {
  const explicit = (process.env.MMH_DATA_DIR || "").trim();
  if (explicit) return explicit;
  return path.dirname(databasePathFromUrl(process.env.DATABASE_URL));
}

function currentProgramVersion() {
  const fromEnv = (process.env.MMH_APP_VERSION || "").trim();
  if (fromEnv) return fromEnv;
  try {
    const fromFile = fs.readFileSync(path.join(__dirname, "..", ".mmh-version"), "utf8").trim();
    if (fromFile) return fromFile;
  } catch (error) {
    // 没有版本文件不影响提示内容，后面退化成"未知"。
  }
  return "";
}

function describeMigration(version) {
  const introducedIn = MIGRATION_INTRODUCED_IN[version] || "";
  const dateMatch = /^(\\d{4})(\\d{2})(\\d{2})_/.exec(version);
  const dateText = dateMatch ? dateMatch[1] + "-" + dateMatch[2] + "-" + dateMatch[3] : "";
  if (introducedIn && dateText) return version + "（" + introducedIn + " 引入，批次 " + dateText + "）";
  if (introducedIn) return version + "（" + introducedIn + " 引入）";
  if (dateText) return version + "（批次 " + dateText + "）";
  return version;
}

function minimumRequiredVersion(unknownVersions) {
  const parsed = [];
  for (const version of unknownVersions) {
    const introducedIn = MIGRATION_INTRODUCED_IN[version];
    if (!introducedIn) continue;
    const parts = introducedIn.split(".").map((part) => Number.parseInt(part, 10) || 0);
    while (parts.length < 3) parts.push(0);
    parsed.push(parts);
  }
  if (!parsed.length) return "";
  parsed.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  return parsed[parsed.length - 1].join(".");
}

function compareVersions(left, right) {
  const parse = (value) => String(value || "").split(".").map((part) => Number.parseInt(part, 10) || 0);
  const a = parse(left);
  const b = parse(right);
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const diff = (a[index] || 0) - (b[index] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function writeStartupErrorFile(text) {
  const target = path.join(startupDataDir(), "STARTUP-ERROR.txt");
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text, "utf8");
    return target;
  } catch (error) {
    return "";
  }
}

function assertSchemaNotNewerThanBinary(db) {
  ensureMigrationTable(db);
  const known = new Set(MIGRATIONS.map((migration) => migration.version));
  known.add("0.1.0");
  const recorded = db.prepare("SELECT version FROM _mmh_native_schema").all().map((row) => String(row.version));
  const unknown = recorded.filter((version) => !known.has(version));
  if (unknown.length === 0) return;
  const currentVersion = currentProgramVersion();
  const writerVersion = readWriterVersion(db);
  const fromMigrations = minimumRequiredVersion(unknown);
  const required = compareVersions(writerVersion, fromMigrations) >= 0 ? writerVersion : fromMigrations;
  const upgradeHint = required ? required + " 或更新版本" : "最新版本";
  const lines = [];
  lines.push("MMH 未能启动：账本数据库是由更新版本的 MMH 写入的，当前安装的程序版本太旧。");
  lines.push("");
  lines.push("当前程序版本：" + (currentVersion || "未知"));
  lines.push("账本最近写入方：" + (writerVersion || "未记录（老账本）"));
  lines.push("账本要求版本：" + (required ? required + " 或更新" : "不低于写入该账本的版本"));
  lines.push("账本里当前程序不认识的数据库变更：");
  for (const version of unknown) lines.push("  - " + describeMigration(version));
  lines.push("");
  lines.push("为什么拒绝启动：旧程序读不懂新结构，继续运行可能误读或覆盖新版写入的数据，所以这里直接停下。账本数据没有被改动。");
  lines.push("");
  lines.push("怎么处理：");
  lines.push("  1. 打开飞牛应用中心，把 MMH 升级到 " + upgradeHint + "，然后点启动；");
  lines.push("  2. 暂时无法升级时，可从 /vol1/@appdata/mmh-upgrade-backups 里挑一份升级前的 mmh.db，替换 data/mmh.db 后重启应用。");
  lines.push("");
  lines.push("查看启动日志：/vol1/@appcenter/mmh/cmd/main log 50");
  lines.push("生成时间：" + new Date().toISOString());
  const target = writeStartupErrorFile(lines.join("\\n") + "\\n");
  console.error("MMH 拒绝启动：账本数据库由更新版本的 MMH 写入（" + unknown.join(", ") + "），当前程序 " + (currentVersion || "未知版本") + " 不认识这些变更。");
  console.error("拒绝启动是为了避免旧程序误读或覆盖新版数据，账本数据未被改动。请在飞牛应用中心把 MMH 升级到 " + upgradeHint + " 后重试。");
  if (target) {
    console.error("原因已写入 " + target + "（中文说明，可直接打开查看）。");
  }
  process.exit(78);
}

function applyRuntimeMigrations(db) {
  assertSchemaNotNewerThanBinary(db);
  for (const migration of MIGRATIONS) {
    if (migrationApplied(db, migration.version)) continue;
    try {
      db.transaction(() => {
        migration.apply(db);
        markMigrationApplied(db, migration.version);
      })();
      console.log("SQLite migration applied: " + migration.version + " - " + migration.description);
    } catch (error) {
      console.warn("SQLite migration skipped (transaction rolled back, data preserved): " + migration.version + " - " + (error && error.message ? error.message : String(error)));
    }
  }
}

const dbPath = databasePathFromUrl(process.env.DATABASE_URL);
const sqlPath = path.join(__dirname, "..", "prisma", "native-init.sql");
const verifyOnly = process.argv.includes("--verify-schema");
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const db = new Database(dbPath);
try {
  db.pragma("busy_timeout = 10000");
  if (verifyOnly) {
    const anyTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1").get();
    if (anyTable) assertSchemaNotNewerThanBinary(db);
    console.log("MMH schema check passed: the payload understands every migration recorded in " + dbPath);
    process.exit(0);
  }
  const existing = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1").get();
  if (!existing) {
    db.exec(fs.readFileSync(sqlPath, "utf8"));
    ensureMigrationTable(db);
    db.prepare("INSERT OR IGNORE INTO _mmh_native_schema (version) VALUES (?)").run("0.1.0");
    applyRuntimeMigrations(db);
    applyMissingSchemaObjectsFromInitSql(db, sqlPath);
    recordWriterVersion(db);
    console.log(\`SQLite database initialized at \${dbPath}\`);
  } else {
    assertSchemaNotNewerThanBinary(db);
    applyRuntimeMigrations(db);
    applyMissingSchemaObjectsFromInitSql(db, sqlPath);
    recordWriterVersion(db);
    console.log(\`SQLite database already initialized and migrated at \${dbPath}\`);
  }
  (${require("./report-snapshot-sqlite.cjs").toString()})(db);
} finally {
  db.close();
}
`);
  // 启动失败说明页：账本比程序新时它顶在网关 socket / 本地端口上，把中文原因
  // 直接摊给用户（脚本本身见 scripts/fnos/startup-error-page.cjs）。
  fs.copyFileSync(
    path.join(root, "scripts", "fnos", "startup-error-page.cjs"),
    path.join(stageDir, "app", "server", "scripts", "startup-error-page.cjs"),
  );
  for (const dependency of [
    "@prisma/client",
    "@prisma/adapter-better-sqlite3",
    "better-sqlite3",
    "bindings",
  ]) {
    copyRuntimeDependencyClosure(dependency);
  }
  materializeStandaloneSymlinks(path.join(stageDir, "app", "server", ".next", "node_modules"));
  for (const dependency of [
    "@img",
    "detect-libc",
    "node-abi",
    "prebuild-install",
    "semver",
    "sharp",
  ]) {
    removeRuntimeDependency(dependency);
  }
}

let stagedNodeBinDir = "";

if (nodeTarball) {
  requirePath(nodeTarball, `FNOS_NODE_TARBALL does not exist: ${nodeTarball}`);
  if (!path.basename(nodeTarball).includes(`linux-${target.nodeArch}`)) {
    throw new Error(`FNOS_NODE_TARBALL must match ${target.id}: expected a linux-${target.nodeArch} tarball.`);
  }
  const extract = run("tar", ["-xzf", nodeTarball, "-C", path.join(stageDir, "app", "bin"), "--strip-components=1"]);
  if (extract.status !== 0) {
    console.error(extract.stderr || extract.stdout || "Failed to extract FNOS_NODE_TARBALL.");
    process.exit(extract.status || 1);
  }
  stagedNodeBinDir = path.join(stageDir, "app", "bin", "bin");
}

const hasNode = fs.existsSync(path.join(stageDir, "app", "bin", "bin", "node"));
const stagedNodeRuntime = hasNode
  ? path.join(stageDir, "app", "bin", "bin", "node")
  : path.join(stageDir, "app", "bin", "node");
if (hasNode && stageOnly) {
  fs.renameSync(path.join(stageDir, "app", "bin", "bin", "node"), path.join(stageDir, "app", "bin", "node"));
  for (const entry of fs.readdirSync(path.join(stageDir, "app", "bin"))) {
    if (entry === "node") continue;
    fs.rmSync(path.join(stageDir, "app", "bin", entry), { recursive: true, force: true });
  }
}

makeFnosPackageEntriesReadable(stageDir);

console.log(`FNOS SQLite FPK source staged: ${path.relative(root, stageDir)}`);

if (stageOnly) {
  if (externalNode) {
    fs.rmSync(path.join(stageDir, "app", "bin"), { recursive: true, force: true });
  }
  const archive = path.join(outDir, fpkSourceArchiveName());
  const tar = run("tar", ["-czf", archive, "-C", stageDir, "."]);
  if (tar.status !== 0) {
    console.error(tar.stderr || tar.stdout || "tar failed");
    process.exit(tar.status || 1);
  }
  console.log(`FNOS SQLite stage-only archive: ${path.relative(root, archive)}`);
  process.exit(0);
}

try {
  if (!isLinux) {
    throw new Error("fnOS release packages must be built on Linux/fnOS so native Node modules match the target platform.");
  }
  if (process.arch !== target.processArch && process.env.FNOS_ALLOW_CROSS_ARCH !== "1") {
    throw new Error(`FNOS_TARGET_ARCH=${target.id} must be built on a Linux ${target.processArch} runner so native modules match the package architecture.`);
  }
  if (process.env.FNOS_SKIP_GLIBC_CHECK !== "1") {
    assertCompatibleGlibc();
  }
  requirePath(path.join(stageDir, "app", "server", "server.js"), "Run the fnOS standalone build before packaging: npm run build:fnos:app");
  requirePath(stagedNodeRuntime, `Provide a Linux ${target.nodeArch} Node runtime tarball via FNOS_NODE_TARBALL before building ${fpkAssetName()}.`);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

const stagedServerDir = path.join(stageDir, "app", "server");
// better-sqlite3 declares no install/postinstall hook and ships N-API prebuilds,
// so `npm rebuild` is a no-op and the binding npm ci produced is already the one
// the bundled runtime loads. Prove it loads instead of pretending to rebuild it;
// the bundled runtime's major is what has to satisfy the package's engines range.
assertBundledNodeSatisfiesEngines(stagedNodeRuntime, stagedServerDir);
const verifyNative = run(stagedNodeRuntime, [
  "-e",
  "const Database=require('better-sqlite3'); const db=new Database(':memory:'); if (db.prepare('select 1 as ok').get().ok !== 1) process.exit(1); db.close();",
], {
  cwd: stagedServerDir,
  stdio: "inherit",
});
if (verifyNative.status !== 0) {
  console.error("better-sqlite3 could not be loaded by the bundled Node runtime.");
  process.exit(verifyNative.status || 1);
}

// Trim the staged runtime down to the file set Next's standalone tracing
// produced (the Synology SPK ships exactly that set and runs fine on the same
// hosts). Everything the packaging step needs has already been copied in, so
// pruning here drops the ~75 MB of @prisma/client/runtime query-compiler WASM
// for the four database dialects this package never uses.
pruneRuntimeToStandalone(path.join(stageDir, "app", "server"));
trimForeignPrebuilds(path.join(stageDir, "app", "server"), target.nodeArch);
pruneSourceMaps(path.join(stageDir, "app", "server"));

// The native smoke test above runs before the prune, so prove the pruned tree
// still loads the SQLite binding. Cheap (in-memory) and catches a future
// standalone layout change that would make the reference set insufficient.
if (fs.existsSync(stagedNodeRuntime)) {
  const verifyPruned = run(stagedNodeRuntime, [
    "-e",
    "const Database=require('better-sqlite3'); const db=new Database(':memory:'); if (db.prepare('select 1 as ok').get().ok !== 1) process.exit(1); db.close();",
  ], {
    cwd: stagedServerDir,
    stdio: "inherit",
  });
  if (verifyPruned.status !== 0) {
    console.error("Pruned better-sqlite3 failed to load: the standalone reference set was not sufficient.");
    process.exit(verifyPruned.status || 1);
  }
}

if (hasNode && externalNode) {
  fs.rmSync(path.join(stageDir, "app", "bin"), { recursive: true, force: true });
} else if (!stageOnly && hasNode) {
  fs.renameSync(path.join(stageDir, "app", "bin", "bin", "node"), path.join(stageDir, "app", "bin", "node"));
  for (const entry of fs.readdirSync(path.join(stageDir, "app", "bin"))) {
    if (entry === "node") continue;
    fs.rmSync(path.join(stageDir, "app", "bin", entry), { recursive: true, force: true });
  }
}

if (manualFpk) {
  const appArchive = path.join(stageDir, "app.tgz");
  fs.rmSync(appArchive, { force: true });
  const appTar = run("tar", ["-czf", appArchive, "-C", path.join(stageDir, "app"), "."]);
  if (appTar.status !== 0) {
    console.error(appTar.stderr || appTar.stdout || "app.tgz packaging failed");
    process.exit(appTar.status || 1);
  }
  fs.rmSync(path.join(stageDir, "app"), { recursive: true, force: true });
  fs.appendFileSync(path.join(stageDir, "manifest"), `checksum=${hashFileMd5(appArchive)}\n`, "utf8");
  makeFnosPackageEntriesReadable(stageDir);
  const fpkPath = path.join(outDir, fpkAssetName());
  const fpkEntries = [
    "app.tgz",
    "cmd",
    "config",
    "wizard",
    "ICON.PNG",
    "ICON_256.PNG",
    "manifest",
  ];
  const fpkTar = run("tar", ["-czf", fpkPath, "-C", stageDir, ...fpkEntries]);
  if (fpkTar.status !== 0) {
    console.error(fpkTar.stderr || fpkTar.stdout || "manual .fpk packaging failed");
    process.exit(fpkTar.status || 1);
  }
  const primaryOutput = materializeFpkOutputs(fpkPath);
  console.log(`FNOS manual test FPK built: ${path.relative(root, primaryOutput)}`);
  process.exit(0);
}

if (!hasCommand("fnpack")) {
  console.error("fnpack was not found. Build the release .fpk on a fnOS packaging environment.");
  process.exit(1);
}

const build = run("fnpack", ["build"], { cwd: stageDir, stdio: "inherit" });
if (build.status !== 0) process.exit(build.status || 1);

const produced = path.join(stageDir, `${appName}.fpk`);
if (!fs.existsSync(produced)) {
  console.error(`fnpack completed but did not produce ${appName}.fpk.`);
  process.exit(1);
}

const primaryOutput = materializeFpkOutputs(produced);
console.log(`FNOS SQLite ${target.id} FPK built: ${path.relative(root, primaryOutput)}`);
