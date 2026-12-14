#!/usr/bin/env node
/**
 * Windows 桌面端发布形态（2026-12-14 用户裁定，对齐群晖 SPK 的整十规则）：
 *
 *   - 小版本（补丁号非整十）只发文件级小包：
 *       mmh-app-v<ver>-x64.zip + mmh-app-latest.json
 *     已装 0.1.80+ 的客户端继续走「下载 → 重启」，不需要下载/运行安装包。
 *   - 整十版本（补丁号 % 10 === 0）额外发大包：
 *       mmh-win-setup-v<ver>-x64.exe + .blockmap + latest.yml
 *     供新装、0.1.79 及更早只能走 NSIS 的老客户端使用。
 *   - 确实必须换安装包时，非整十版本也发大包：
 *       1) MMH_REQUIRES_INSTALLER=1（清单声明 requiresInstaller，小包换不掉坏壳）
 *       2) 有效 electronMin 高于 package.json 声明的 Electron 版本
 *       3) electron/ 或 electron-builder.yml 自上一个发布 tag 起有改动
 *          （文件级小包只替换 resources\app，换不了 MMH.exe / 壳代码 / 安装器）
 *   - 显式覆盖：MMH_WIN_RELEASE_VARIANT=installer|files（本地验证 / 逃生口）。
 *
 * 规则生效前的版本（< 0.1.100）都发过整包，历史版本巡检继续按 installer 处理。
 *
 * 构建（build-win-desktop.cjs）、上传（upload-win-feed.cjs）、draft 自检
 * （check-draft-ready.cjs）和发布闸门（release-publish.cjs）共用这一份判定，
 * 避免各自写一套 % 10 逻辑后漂移。
 */
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const INSTALLER_PATCH_MODULUS = 10;
const SMALL_RELEASE_MIN_VERSION = [0, 1, 100];
const DEFAULT_MIN_ELECTRON = "44.2.0";

function parseVersion(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(value || "").trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareVersionArrays(left, right) {
  for (let index = 0; index < 3; index += 1) {
    const a = left[index] || 0;
    const b = right[index] || 0;
    if (a !== b) return a < b ? -1 : 1;
  }
  return 0;
}

function compareVersions(left, right) {
  const a = typeof left === "string" ? parseVersion(left) : left;
  const b = typeof right === "string" ? parseVersion(right) : right;
  if (!a || !b) return 0;
  return compareVersionArrays(a, b);
}

function isTruthy(value) {
  return /^(1|true|yes)$/i.test(String(value || "").trim());
}

function electronSpecOf(pkg) {
  const dev = pkg && pkg.devDependencies && pkg.devDependencies.electron;
  const dep = pkg && pkg.dependencies && pkg.dependencies.electron;
  return String(dev || dep || "").trim();
}

function payloadZipName(version) {
  return `mmh-app-v${version}-x64.zip`;
}

function installerExeName(version) {
  return `mmh-win-setup-v${version}-x64.exe`;
}

/**
 * electron-builder 读 package.json 后会用 semver.clean 规范化版本号（0.2.00 -> 0.2.0），
 * 它写出的 `latest.yml` 的 version 由 electron-updater 按严格 semver 解析，必须保持规范化
 * 形式；但发布资产文件名仍沿用项目版本号原样（mmh-win-setup-v0.2.00-x64.exe）。
 * 构建脚本据此找回 electron-builder 的产物并改名，同时改写 latest.yml 里的文件名。
 */
function electronBuilderVersion(version) {
  const parsed = parseVersion(version);
  if (!parsed) {
    throw new Error(`win-release-shape: invalid version "${version}"`);
  }
  return `${parsed[0]}.${parsed[1]}.${parsed[2]}`;
}

/**
 * 某形态下需要构建/上传的文件（顺序与旧版五件套一致，便于测试通道和公开源保持同一批）。
 * 小包始终都在（包括整十版本，0.1.80+ 客户端照常走文件级更新）。
 */
function filesForRelease(version, variant) {
  const payloadFiles = [payloadZipName(version), "mmh-app-latest.json"];
  if (variant !== "installer") return payloadFiles;
  const exe = installerExeName(version);
  return [exe, `${exe}.blockmap`, payloadFiles[0], "latest.yml", payloadFiles[1]];
}

function primaryArtifactName(version, variant) {
  return variant === "installer" ? installerExeName(version) : payloadZipName(version);
}

/**
 * 纯判定（无 IO）：显式覆盖 → requiresInstaller → 整十版本 → Electron 下限/壳改动 → 小版本。
 * @returns {{ variant: "files" | "installer", reason: string, patch: number }}
 */
function resolveWinReleaseShape({ version, env = {}, electronSpec = "", shellChanges = [], previousTag = "" } = {}) {
  const parsed = parseVersion(version);
  if (!parsed) {
    throw new Error(`win-release-shape: invalid version "${version}"`);
  }
  const patch = parsed[2];

  const rawOverride = String(env.MMH_WIN_RELEASE_VARIANT || "").trim().toLowerCase();
  if (rawOverride) {
    if (rawOverride === "installer" || rawOverride === "full" || rawOverride === "big") {
      return { variant: "installer", reason: `显式覆盖 MMH_WIN_RELEASE_VARIANT=${rawOverride}`, patch };
    }
    if (rawOverride === "files" || rawOverride === "payload" || rawOverride === "small") {
      return { variant: "files", reason: `显式覆盖 MMH_WIN_RELEASE_VARIANT=${rawOverride}`, patch };
    }
    throw new Error(`MMH_WIN_RELEASE_VARIANT must be installer or files, got "${rawOverride}".`);
  }

  if (isTruthy(env.MMH_REQUIRES_INSTALLER)) {
    return { variant: "installer", reason: "MMH_REQUIRES_INSTALLER=1（清单要求走安装包）", patch };
  }

  if (compareVersionArrays(parsed, SMALL_RELEASE_MIN_VERSION) < 0) {
    return { variant: "installer", reason: "规则生效前的版本（< 0.1.100）继续发整包", patch };
  }

  if (patch % INSTALLER_PATCH_MODULUS === 0) {
    return { variant: "installer", reason: `整十版本（补丁号 ${patch} 能被 ${INSTALLER_PATCH_MODULUS} 整除）`, patch };
  }

  const stripRange = (value) => String(value || "").trim().replace(/^[^\d]*/, "");
  const electronMin = String(env.MMH_MIN_ELECTRON || DEFAULT_MIN_ELECTRON).trim() || DEFAULT_MIN_ELECTRON;
  const electronPkg = parseVersion(stripRange(electronSpec));
  const minParsed = parseVersion(stripRange(electronMin));
  if (electronPkg && minParsed && compareVersionArrays(minParsed, electronPkg) > 0) {
    return {
      variant: "installer",
      reason: `MMH_MIN_ELECTRON ${electronMin} 高于外壳 Electron ${electronSpec}，小包无法换壳`,
      patch,
    };
  }

  if (Array.isArray(shellChanges) && shellChanges.length > 0) {
    return {
      variant: "installer",
      reason: `壳文件自 ${previousTag || "上一发布"} 起有改动: ${shellChanges.join(", ")}`,
      patch,
    };
  }

  return { variant: "files", reason: `小版本（补丁号 ${patch} 非整十）且壳未变，只发文件级小包`, patch };
}

function listReleaseTags(root) {
  try {
    return execFileSync("git", ["-C", root, "tag", "--list", "v*"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** 上一个发布 tag = 版本号严格小于当前版本的 semver 最大 tag（0.1.99 < 0.1.100 按数值比）。 */
function previousReleaseTag(root, version) {
  const current = parseVersion(version);
  if (!current) return "";
  let best = "";
  let bestParsed = null;
  for (const tag of listReleaseTags(root)) {
    const parsed = parseVersion(tag);
    if (!parsed) continue;
    if (compareVersionArrays(parsed, current) >= 0) continue;
    if (!bestParsed || compareVersionArrays(parsed, bestParsed) > 0) {
      best = tag;
      bestParsed = parsed;
    }
  }
  return best;
}

function shellChangesSince(root, previousTag, currentElectronSpec) {
  const changes = [];
  if (!previousTag) return changes;
  try {
    const diff = execFileSync(
      "git",
      ["-C", root, "diff", "--name-only", previousTag, "--", "electron", "electron-builder.yml"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    for (const line of diff.split(/\r?\n/)) {
      const name = line.trim();
      if (name) changes.push(name);
    }
  } catch {
    // 非 git 工作区或缺少 tag 时只能依据版本规则
  }
  try {
    const untracked = execFileSync(
      "git",
      ["-C", root, "ls-files", "--others", "--exclude-standard", "--", "electron", "electron-builder.yml"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    for (const line of untracked.split(/\r?\n/)) {
      const name = line.trim();
      if (name) changes.push(name);
    }
  } catch {
    // ignore
  }
  try {
    const previousPkg = JSON.parse(
      execFileSync("git", ["-C", root, "show", `${previousTag}:package.json`], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }),
    );
    if (electronSpecOf(previousPkg) !== currentElectronSpec) changes.push("package.json:electron");
  } catch {
    // ignore
  }
  return [...new Set(changes)];
}

/** 读仓库现场（package.json + git tag/壳改动）后做判定。 */
function detectWinReleaseShape({ root, version, env = process.env } = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const localVersion = String(pkg.version || "").trim();
  const resolvedVersion = String(version || localVersion).trim();
  const electronSpec = electronSpecOf(pkg);
  const previousTag = previousReleaseTag(root, resolvedVersion);
  // 只有核对当前工作区版本时才拿工作区 diff 判壳改动；用 --version 巡检其它版本
  // 时工作区里的后续提交不属于那个版本，只看版本号规则。
  const shellChanges =
    resolvedVersion === localVersion ? shellChangesSince(root, previousTag, electronSpec) : [];
  const shape = resolveWinReleaseShape({ version: resolvedVersion, env, electronSpec, shellChanges, previousTag });
  return { ...shape, version: resolvedVersion, previousTag, shellChanges };
}

module.exports = {
  INSTALLER_PATCH_MODULUS,
  SMALL_RELEASE_MIN_VERSION,
  DEFAULT_MIN_ELECTRON,
  parseVersion,
  compareVersions,
  isTruthy,
  electronSpecOf,
  payloadZipName,
  installerExeName,
  electronBuilderVersion,
  filesForRelease,
  primaryArtifactName,
  resolveWinReleaseShape,
  previousReleaseTag,
  shellChangesSince,
  detectWinReleaseShape,
};
