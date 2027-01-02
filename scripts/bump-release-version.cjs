#!/usr/bin/env node

const fs = require("node:fs");
const path = require("node:path");

const { fnosFpkAssetName, parseVersion } = require("./lib/release-version.cjs");

const root = path.resolve(__dirname, "..");

// MMH 应用截图统一挂在 Gitee 仓库树（国内 raw 比 GitHub 快且稳），编号 01–08。
// 与 deploy/fnos/repository/api/apps 的 screenshots、fnpack.json 的 preview_urls 保持一致。
const MMH_SCREENSHOTS = Array.from({ length: 8 }, (_, i) =>
  `https://gitee.com/frankluise5220/MMH/raw/main/public/screenshots/${String(i + 1).padStart(2, "0")}.png`,
);

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function requireVersion(version) {
  const parsed = parseVersion(version);
  if (!parsed) {
    throw new Error(`Release version must use x.y.z format, got ${version || "(empty)"}.`);
  }
  return parsed;
}

function requestedVersion(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--version") return String(argv[index + 1] || "");
    if (!token.startsWith("--")) return token;
  }
  return "";
}

function nextVersion(current) {
  const currentParts = requireVersion(current);
  const requested = requestedVersion(process.argv.slice(2));
  if (requested) {
    const nextParts = requireVersion(requested);
    const cmp = nextParts[0] - currentParts[0] || nextParts[1] - currentParts[1] || nextParts[2] - currentParts[2];
    if (cmp <= 0) {
      throw new Error(`Release version ${requested} must be newer than current ${current}.`);
    }
    return String(requested).trim().replace(/^v(?=\d)/, "");
  }
  return `${currentParts[0]}.${currentParts[1]}.${currentParts[2] + 1}`;
}

function todayDate() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

// 2026-11-18 起公开 Release 只发布轻量变体（external-node，不内置 Node.js）。
// 资产名因此带 `-external-node` 后缀；bundled（内置 Node.js 22）退为手动兜底，
// 不再随 Release 发布，清单里也就不能指向它。阈值保持与 check-release-version /
// sync-fndepot-source 一致，避免三处约定漂移。
function fnosVpsX86Url(version) {
  return `http://fnapp.floatingice.win/apps/mmh-${version}.fpk`;
}

function fnosDownloadUrls(version) {
  // 2026-12-19：arm64 直链改走 Gitee Release 镜像（国内下载更快），与
  // sync-fndepot-source.cjs / check-release-version.cjs 保持同一套约定。
  const base = `https://gitee.com/frankluise5220/MMH/releases/download/v${version}`;
  return {
    x86_64: fnosVpsX86Url(version),
    arm64: `${base}/${fnosFpkAssetName(version, "arm64")}`,
  };
}

function updatePackageJson(version) {
  const file = path.join(root, "package.json");
  const pkg = readJson(file);
  pkg.version = version;
  // Force every release to write a fresh short App Center changelog. An empty
  // value makes the built-fpk verify fail instead of silently shipping the
  // previous release's one-line manifest summary.
  pkg.mmhFnosManifestChangelog = "";
  writeJson(file, pkg);
}

function updatePackageLock(version) {
  const file = path.join(root, "package-lock.json");
  const lock = readJson(file);
  lock.version = version;
  if (lock.packages?.[""]) lock.packages[""].version = version;
  writeJson(file, lock);
}

function updateFnosRepositoryJson(version, file, rootKey, manifestChangelog) {
  const fullPath = path.join(root, file);
  const payload = readJson(fullPath);
  const apps = Array.isArray(rootKey ? payload[rootKey] : payload.data)
    ? (rootKey ? payload[rootKey] : payload.data)
    : [];
  for (const app of apps) {
    if (app.id !== "mmh") continue;
    app.version = version;
    app.platform = "x86";
    app.platforms = ["x86", "arm"];
    app.download_url = fnosDownloadUrls(version).x86_64;
    app.download_urls = fnosDownloadUrls(version);
    if (typeof app.icon === "string") {
      app.icon = app.icon.replace(/([?&]v=)[^&]+/, `$1${version}`);
    }
    app.changelog = manifestChangelog;
    app.type = "原生";
    app.updated_at = todayDate();
    if (!Array.isArray(app.screenshots) || app.screenshots.length === 0) {
      app.screenshots = MMH_SCREENSHOTS;
    }
  }
  writeJson(fullPath, payload);
}

// NOTE: `deploy/fnos/repository/fnpack.json`（FnDepot 外部源）故意不在这里写。
// 该文件会被 FnDepot 每小时镜像一次，bump 时就写入条目会让「还没发布的版本」
// 提前出现在用户的应用源里，下载必然 404（FnDepot 会报「Range 探测返回 HTTP 404」）。
// release 条目改由 `release: published` 触发的
// `.github/workflows/fnos-fndepot-sync.yml` → `scripts/sync-fndepot-source.cjs` 创建并回填
// sha256/size；不在源里的版本 = 尚未发布，这是预期状态。

function updateLegacyFnosAppstore(version, manifestChangelog) {
  const file = path.join(root, "fn-appstores.json");
  const payload = readJson(file);
  for (const app of Array.isArray(payload) ? payload : []) {
    if (app.id !== "mmh" || !app._manual) continue;
    app._manual.version = version;
    app._manual.platform = "x86";
    app._manual.platforms = ["x86", "arm"];
    app._manual.download_url = fnosDownloadUrls(version).x86_64;
    app._manual.download_urls = fnosDownloadUrls(version);
    if (typeof app._manual.icon === "string") {
      app._manual.icon = app._manual.icon.replace(/([?&]v=)[^&]+/, `$1${version}`);
    }
    app._manual.changelog = manifestChangelog;
  }
  writeJson(file, payload);
}

const pkg = readJson(path.join(root, "package.json"));
const version = nextVersion(pkg.version);
const manifestChangelog = "";

updatePackageJson(version);
updatePackageLock(version);
updateFnosRepositoryJson(version, path.join("deploy", "fnos", "repository", "apps.example.json"), "apps", manifestChangelog);
updateFnosRepositoryJson(version, path.join("deploy", "fnos", "repository", "api", "apps"), undefined, manifestChangelog);
// deploy/fnos/repository/fnpack.json 不在这里更新（见上方 NOTE）：
// 它的 release 条目由 release: published 的 sync workflow 创建并回填。
updateLegacyFnosAppstore(version, manifestChangelog);
// 渠道显示名是 package.json 里的单一变量（mmhAppIdentity），顺手把各落地文件对齐：
// 新建条目、改过名、或有人手改了某个渠道都能在这里纠回来。
require("./sync-app-name.cjs").run({ write: true });

console.log(`MMH release version bumped to ${version}.`);
