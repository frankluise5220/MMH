// MMH Windows desktop — file-level application update.
//
// Why this exists (2026-10-28, user requirement): updating through the NSIS
// installer means the app downloads a ~50 MB installer, then *runs an installer*
// after the restart. The user asked for "no install step after restart — just
// restart", and that is possible here because the whole Next.js runtime is
// `resources\app` (extraResources, NOT inside the asar): server.js + .next +
// node_modules + the SQLite bootstrap. Replacing that directory and relaunching
// Electron is the entire update.
//
// What it deliberately does NOT cover: MMH.exe itself (Electron/Chromium). The
// payload is only `resources\app` (the Next server), so a shell on the same Node
// runtime can still run it after a patch/minor Electron bump. The manifest
// therefore declares `electronMin` — a floor, not an exact pin — and only a
// payload that genuinely needs a newer runtime (or `requiresInstaller`) sends the
// user through the NSIS installer with the explicit "该版本必须重新安装" prompt.
// An exact `electron` field is still honoured when a feed carries one (legacy
// manifests or a deliberate pin), but the build never emits it: an exact match
// is what forced 0.1.92's 44.2.0 shell to reinstall for 0.1.93/0.1.94's 44.3.0
// payload even though that payload boots there (verified 2026-12-06).
//
// Invariants (do not break them):
//   * Nothing is destroyed until a verified extraction exists on disk. Every
//     failure path leaves the running install untouched.
//   * No file is ever deleted until the new payload has booted once. The old
//     `app` directory is renamed (not removed) to `app.old-<from>-<ts>`, and is
//     restored if the server fails to start after the swap.
//   * The caller stops every process running out of `app` BEFORE commitStaged is
//     called. Windows refuses to rename a directory that is a live process's
//     working directory (EBUSY) or that has a file open below it (EPERM) — the
//     bundled server has both (cwd = `app`, better_sqlite3.node mapped), so
//     swapping while it runs can only ever fail with
//     `EBUSY: resource busy or locked, rename '...\resources\app' -> '...app.old'`
//     (the 0.1.79 report).
//   * The runtime version lives in `resources\app\.mmh-version`, not in
//     `app.getVersion()` — the asar keeps the version of the shell that shipped
//     the installer, which stops matching once only the payload is replaced.

const fs = require("fs");
const path = require("path");
const https = require("https");
const http = require("http");
const crypto = require("crypto");
const { spawn } = require("child_process");

const MANIFEST_URL = "https://dl.floatingice.win/mmh-app-latest.json";
const APP_ID = "com.mmh.desktop";
const STATE_FILE = "app-update-state.json";
const BACKUP_PREFIX = "app.old-";
const BROKEN_PREFIX = "app.broken-";
const STAGE_PREFIX = ".app-new-";
// Next.js 的 production server 缺任何一个清单都会直接拒绝启动或运行中报错。
// 0.2.00 的事故里，一次失败的 rollback 把新 payload 的 .next 根层文件删掉了，
// 只留下 server/static，所以完整性校验与回滚都必须把这些文件当成载荷本体。
const PAYLOAD_REQUIRED_FILES = [
  "server.js",
  "package.json",
  path.join(".next", "BUILD_ID"),
  path.join(".next", "build-manifest.json"),
  path.join(".next", "routes-manifest.json"),
  path.join(".next", "required-server-files.json"),
];
// Below this the file cannot be a real book-keeping database (the schema alone
// is far larger); used when deciding whether a current database is empty.
const MIN_USEFUL_DB_BYTES = 64 * 1024;

function isUsablePayload(dir) {
  return PAYLOAD_REQUIRED_FILES.every((rel) => {
    try {
      return fs.statSync(path.join(dir, rel)).isFile();
    } catch {
      return false;
    }
  });
}

function readRuntimeVersion(appDir, fallback) {
  try {
    const value = fs.readFileSync(path.join(appDir, ".mmh-version"), "utf8").trim();
    if (/^\d+\.\d+\.\d+/.test(value)) return value.split(/\s+/)[0];
  } catch {
    // Older payloads have no .mmh-version; fall back to the shell version.
  }
  return fallback;
}

function compareVersions(a, b) {
  const parse = (v) => String(v || "").split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);
  const left = parse(a);
  const right = parse(b);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const diff = (left[index] || 0) - (right[index] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function readState(userDataDir) {
  try {
    const raw = fs.readFileSync(path.join(userDataDir, STATE_FILE), "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function writeState(userDataDir, state) {
  const file = path.join(userDataDir, STATE_FILE);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state, null, 2), "utf8");
  } catch {
    // The state file only guards rollback; a failed write must not abort.
  }
}

function clearState(userDataDir) {
  try {
    fs.rmSync(path.join(userDataDir, STATE_FILE), { force: true });
  } catch {
    // ignore
  }
}

function request(url, { timeoutMs = 15000, headers } = {}) {
  const client = url.startsWith("http://") ? http : https;
  return new Promise((resolve, reject) => {
    const req = client.get(url, { headers, timeout: timeoutMs }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        resolve(request(new URL(res.headers.location, url).toString(), { timeoutMs, headers }));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error("HTTP " + res.statusCode + " for " + url));
        return;
      }
      resolve(res);
    });
    req.on("timeout", () => req.destroy(new Error("timeout for " + url)));
    req.on("error", reject);
  });
}

async function fetchManifest(options = {}) {
  const url = options.url || MANIFEST_URL;
  const res = await request(url, { timeoutMs: options.timeoutMs || 8000 });
  let body = "";
  await new Promise((resolve, reject) => {
    res.setEncoding("utf8");
    res.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1024 * 1024) {
        res.destroy();
        reject(new Error("manifest too large"));
      }
    });
    res.on("end", resolve);
    res.on("error", reject);
  });
  const manifest = JSON.parse(body);
  if (!manifest || typeof manifest !== "object" || !manifest.version) {
    throw new Error("manifest has no version");
  }
  return manifest;
}

/**
 * Decide how a manifest should be applied.
 * @returns {{ mode: "files" | "installer" | "latest" | "unusable", reason?: string }}
 */
function evaluateManifest({ manifest, runtimeVersion, electronVersion, appId }) {
  if (!manifest || !manifest.version) return { mode: "unusable", reason: "no version" };
  const target = String(manifest.version);
  if (manifest.appId && appId && manifest.appId !== appId) {
    return { mode: "unusable", reason: "appId mismatch" };
  }
  if (compareVersions(target, runtimeVersion) <= 0) return { mode: "latest" };
  if (manifest.requiresInstaller) return { mode: "installer", reason: "requiresInstaller" };
  // Legacy exact pin: honoured but never emitted by the build (see the header).
  if (manifest.electron && electronVersion && manifest.electron !== electronVersion) {
    return { mode: "installer", reason: "electron " + manifest.electron + " != " + electronVersion };
  }
  // Runtime floor: the payload needs at least this Electron (older shells lack
  // the Node runtime it was built against). A same-major patch/minor bump keeps
  // the Node runtime and N-API ABI, so it stays on the file-level path.
  if (
    manifest.electronMin &&
    electronVersion &&
    compareVersions(manifest.electronMin, electronVersion) > 0
  ) {
    return { mode: "installer", reason: "electron " + electronVersion + " < " + manifest.electronMin };
  }
  if (!manifest.url || !manifest.sha512) {
    return { mode: "installer", reason: "manifest without url/sha512" };
  }
  return { mode: "files" };
}

function sha512File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha512");
    const stream = fs.createReadStream(file);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // A locked leftover only wastes disk space; never fail the update over it.
  }
}

// Windows returns these while a directory is still busy. EBUSY is Node's
// mapping of ERROR_SHARING_VIOLATION (a live process has the directory as its
// cwd), EPERM/EACCES of ERROR_ACCESS_DENIED (a file below it is still open or
// mapped), ENOTEMPTY of a half-released tree. All of them are transient once
// the owning process has started dying: handles are released asynchronously,
// and an antivirus scan of the freshly extracted payload keeps a share lock for
// a moment after the process is gone.
const BUSY_CODES = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"]);

function isBusyError(error) {
  return Boolean(error && BUSY_CODES.has(String(error.code || "").toUpperCase()));
}

/**
 * Rename a directory, waiting out a busy tree.
 *
 * `fs.renameSync` is the right primitive (both paths live on the same volume, so
 * the swap is atomic and there is never a half-copied `app`), but it is the one
 * call in the update that has to compete with Windows' handle release. Eight
 * attempts with linear backoff cover roughly four seconds — long enough for a
 * killed process to be reaped and for Defender to finish, short enough that a
 * genuinely stuck directory (a second MMH instance) is reported instead of
 * hanging the update window.
 */
async function renameWithRetry(from, to, options = {}) {
  const attempts = Math.max(1, Number(options.attempts) || 8);
  const baseDelayMs = Math.max(10, Number(options.baseDelayMs) || 150);
  const maxDelayMs = Math.max(baseDelayMs, Number(options.maxDelayMs) || 1200);
  const log = typeof options.log === "function" ? options.log : () => {};
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return { ok: true, attempts: attempt };
    } catch (error) {
      lastError = error;
      if (!isBusyError(error) || attempt === attempts) break;
      const wait = Math.min(maxDelayMs, baseDelayMs * attempt);
      log("Rename of " + from + " blocked (" + error.code + "); retry " + attempt + "/" + attempts + " in " + wait + "ms");
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
  return { ok: false, error: lastError };
}

function describeRenameFailure(error) {
  const code = String((error && error.code) || "");
  const message = (error && error.message) || String(error);
  if (BUSY_CODES.has(code)) {
    return (
      message +
      "（程序目录仍被占用：请确认没有其他 MMH 进程在运行，并暂时关闭安全软件的实时扫描后重试）"
    );
  }
  return message;
}

async function downloadToFile(url, destFile, { onProgress, isCancelled, timeoutMs = 30000 }) {
  const res = await request(url, { timeoutMs });
  const total = Number(res.headers["content-length"] || 0);
  let transferred = 0;
  let lastReport = 0;
  const startedAt = Date.now();
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(destFile);
    res.on("data", (chunk) => {
      transferred += chunk.length;
      const now = Date.now();
      if (now - lastReport >= 250) {
        lastReport = now;
        const elapsed = Math.max(1, now - startedAt) / 1000;
        if (typeof onProgress === "function") {
          onProgress({
            transferred,
            total,
            percent: total > 0 ? Math.min(100, Math.round((transferred / total) * 100)) : 0,
            bytesPerSecond: Math.round(transferred / elapsed),
          });
        }
      }
      if (typeof isCancelled === "function" && isCancelled()) {
        res.destroy();
        out.destroy();
        reject(Object.assign(new Error("cancelled"), { cancelled: true }));
        return;
      }
      out.write(chunk);
    });
    res.on("end", () => out.end(resolve));
    res.on("error", (error) => {
      out.destroy();
      reject(error);
    });
    out.on("error", reject);
  });
  return { transferred, total };
}

function run(command, args) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (error) => resolve({ ok: false, output: error.message }));
    child.on("close", (code) => resolve({ ok: code === 0, output: stderr.trim() }));
  });
}

/**
 * Extract a zip with the always-present Windows tooling.
 * `tar.exe` (bsdtar, Windows 10 1803+) is used first because it is fast and
 * handles dotfiles; PowerShell's Expand-Archive is the fallback.
 */
async function extractZip(zipFile, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const tar = await run("tar", ["-xf", zipFile, "-C", destDir]);
  if (tar.ok) return { ok: true };
  const ps = await run("powershell", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    "Expand-Archive -LiteralPath " +
      JSON.stringify(zipFile) +
      " -DestinationPath " +
      JSON.stringify(destDir) +
      " -Force",
  ]);
  if (ps.ok) return { ok: true };
  return { ok: false, error: (tar.output || "") + " " + (ps.output || "") };
}

/** Remove leftover staging dirs / archives from an interrupted update. */
function cleanupStale(resourcesDir, keepStageDir) {
  let entries = [];
  try {
    entries = fs.readdirSync(resourcesDir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.startsWith(STAGE_PREFIX)) continue;
    const full = path.join(resourcesDir, name);
    if (keepStageDir && path.resolve(full) === path.resolve(keepStageDir)) continue;
    removeDir(full);
  }
}

function listBackups(resourcesDir) {
  try {
    return fs
      .readdirSync(resourcesDir)
      .filter((name) => name.startsWith(BACKUP_PREFIX))
      .map((name) => path.join(resourcesDir, name));
  } catch {
    return [];
  }
}

/**
 * Download + verify + extract into `resources\.app-new-<version>`.
 * Returns the staging directory; nothing outside it is touched.
 */
async function stageUpdate({ manifest, resourcesDir, onProgress, isCancelled }) {
  const version = String(manifest.version);
  const stageDir = path.join(resourcesDir, STAGE_PREFIX + version);
  const zipFile = stageDir + ".zip";
  try {
    // Download first, verify second, touch the staging dir last: a retry that
    // fails verification must leave an already staged payload intact instead of
    // turning a good update into "更新包已丢失".
    removeDir(zipFile);
    await downloadToFile(manifest.url, zipFile, { onProgress, isCancelled });
    const digest = await sha512File(zipFile);
    const expected = String(manifest.sha512 || "").toLowerCase();
    if (expected && digest.toLowerCase() !== expected) {
      removeDir(zipFile);
      return { ok: false, error: "下载文件校验失败（sha512 不匹配）" };
    }
    removeDir(stageDir);
    const extracted = await extractZip(zipFile, stageDir);
    if (!extracted.ok) {
      removeDir(stageDir);
      removeDir(zipFile);
      return { ok: false, error: "解压失败：" + (extracted.error || "").slice(0, 300) };
    }
    // The payload must at least look like a complete Next build, otherwise a
    // bad zip would brick the install the moment we swap directories.
    if (!isUsablePayload(stageDir)) {
      removeDir(stageDir);
      removeDir(zipFile);
      return { ok: false, error: "更新包内容不完整（缺少 server.js 或 .next 构建文件）" };
    }
    const stagedVersion = readRuntimeVersion(stageDir, "");
    if (stagedVersion && compareVersions(stagedVersion, version) !== 0) {
      removeDir(stageDir);
      removeDir(zipFile);
      return { ok: false, error: "更新包版本不匹配（" + stagedVersion + "）" };
    }
    removeDir(zipFile);
    return { ok: true, stageDir, version };
  } catch (error) {
    removeDir(stageDir);
    removeDir(zipFile);
    if (error && error.cancelled) return { ok: false, cancelled: true };
    return { ok: false, error: error && error.message ? error.message : String(error) };
  }
}

/**
 * Swap the staged payload in. Both steps are directory renames on the same
 * volume, so there is no window where a half-copied `app` exists: either the old
 * directory or the new one is in place.
 *
 * Async because a busy directory is waited out (see renameWithRetry). The caller
 * must have stopped every process that runs out of `app` first — main.cjs does
 * that in stopServerForUpdate(); renaming a directory that is a live process's
 * cwd (or that has a mapped .node below it) can only fail.
 */
async function commitStaged({ resourcesDir, stageDir, fromVersion, toVersion, userDataDir, log, retry }) {
  const appDir = path.join(resourcesDir, "app");
  const backupDir = path.join(resourcesDir, BACKUP_PREFIX + fromVersion + "-" + Date.now());
  if (!isUsablePayload(stageDir)) {
    return { ok: false, error: "更新包已丢失或内容不完整，请重新下载" };
  }
  const moved = await renameWithRetry(appDir, backupDir, { ...(retry || {}), log });
  if (!moved.ok) {
    return { ok: false, error: "无法替换安装文件：" + describeRenameFailure(moved.error) };
  }
  const applied = await renameWithRetry(stageDir, appDir, { ...(retry || {}), log });
  if (!applied.ok) {
    const restored = await renameWithRetry(backupDir, appDir, { ...(retry || {}), log });
    // Nothing more we can do in-process; recoverOnBoot handles a missing app.
    return {
      ok: false,
      error:
        "无法启用新版本：" +
        describeRenameFailure(applied.error) +
        (restored.ok ? "" : "（旧版本未能复位，重启应用会自动修复）"),
    };
  }
  writeState(userDataDir, {
    phase: "applied",
    fromVersion,
    toVersion,
    backupDir,
    at: new Date().toISOString(),
  });
  return { ok: true, backupDir };
}

/**
 * Startup repair, run before the server is spawned.
 *
 * `restored` means the previous swap was incomplete and the old payload is back
 * in place; the caller should still start normally.
 */
async function recoverOnBoot({ resourcesDir, userDataDir, runtimeVersion, log }) {
  const emit = typeof log === "function" ? log : () => {};
  const appDir = path.join(resourcesDir, "app");
  const state = readState(userDataDir);
  cleanupStale(resourcesDir, null);

  // Crash between the two renames, a damaged payload, or a failed rollback that
  // left an app directory without a usable Next build: put the newest intact
  // backup back. Never delete the damaged tree — move it aside for diagnosis.
  if (!isUsablePayload(appDir)) {
    const backups = listBackups(resourcesDir)
      .filter((dir) => isUsablePayload(dir))
      .map((dir) => {
        try {
          return { dir, mtime: fs.statSync(dir).mtimeMs };
        } catch {
          return { dir, mtime: 0 };
        }
      })
      .sort((a, b) => a.mtime - b.mtime);
    const newest = backups.length ? backups[backups.length - 1].dir : "";
    if (newest) {
      let damagedDir = null;
      if (fs.existsSync(appDir)) {
        damagedDir = path.join(resourcesDir, BROKEN_PREFIX + "recovered-" + Date.now());
        const moved = await renameWithRetry(appDir, damagedDir, { log: emit });
        if (!moved.ok) {
          emit("App payload recovery failed: could not move aside damaged app: " + describeRenameFailure(moved.error));
          return { restored: false };
        }
      }
      const installed = await renameWithRetry(newest, appDir, { log: emit });
      if (installed.ok) {
        emit("Recovered app payload from " + newest);
        return {
          restored: true,
          version: readRuntimeVersion(appDir, runtimeVersion),
          damagedDir: damagedDir || undefined,
        };
      }
      if (damagedDir) await renameWithRetry(damagedDir, appDir, { log: emit });
      emit("App payload recovery failed: " + describeRenameFailure(installed.error));
      return { restored: false };
    }
    return { restored: false };
  }

  if (state && state.phase === "applied") {
    if (state.toVersion && compareVersions(runtimeVersion, state.toVersion) >= 0) {
      // The new payload is in place but has not booted yet: keep the backup
      // until the server is ready (finalizeBoot deletes it).
      emit("Update " + state.toVersion + " staged in place, waiting for a clean boot");
    } else {
      // The swap never took effect; do not keep a stale pending state around.
      emit("Discarding stale update state (running " + runtimeVersion + ")");
      clearState(userDataDir);
    }
  }
  return { restored: false };
}

/** Server booted: the new payload works, drop the previous one. */
function finalizeBoot({ resourcesDir, userDataDir, log }) {
  const state = readState(userDataDir);
  for (const backup of listBackups(resourcesDir)) {
    removeDir(backup);
  }
  try {
    for (const name of fs.readdirSync(resourcesDir)) {
      if (name.startsWith(BROKEN_PREFIX)) removeDir(path.join(resourcesDir, name));
    }
  } catch {
    // A leftover broken tree only wastes disk; boot must not fail over it.
  }
  if (state) {
    log("Update to " + (state.toVersion || "?") + " booted; previous payload removed");
    clearState(userDataDir);
  }
}

/**
 * Server failed to boot right after a swap: put the previous payload back.
 *
 * The old implementation called removeDir(appDir) before renaming the backup
 * into place. On Windows that recursive delete can partially wipe the new
 * payload (it removed every root-level .next manifest, leaving server/static)
 * and then fail on a locked file; the following rename then failed with EPERM
 * and left neither payload usable. Swap by rename only: the broken tree is
 * moved aside as app.broken-*, never deleted, and the backup is restored.
 */
async function rollback({ resourcesDir, userDataDir, log, retry }) {
  const emit = typeof log === "function" ? log : () => {};
  const state = readState(userDataDir);
  if (!state || state.phase !== "applied" || !state.backupDir) return { rolledBack: false };
  if (!isUsablePayload(state.backupDir)) {
    emit("Rollback skipped: backup payload at " + state.backupDir + " is incomplete");
    return { rolledBack: false, error: "backup payload is incomplete" };
  }
  const appDir = path.join(resourcesDir, "app");
  let damagedDir = null;
  if (fs.existsSync(appDir)) {
    damagedDir = path.join(resourcesDir, BROKEN_PREFIX + (state.toVersion || "unknown") + "-" + Date.now());
    const moved = await renameWithRetry(appDir, damagedDir, { ...(retry || {}), log: emit });
    if (!moved.ok) {
      const message = describeRenameFailure(moved.error);
      emit("Rollback failed: could not move aside the new payload: " + message);
      return { rolledBack: false, error: message };
    }
  }
  const restored = await renameWithRetry(state.backupDir, appDir, { ...(retry || {}), log: emit });
  if (!restored.ok) {
    const message = describeRenameFailure(restored.error);
    if (damagedDir) await renameWithRetry(damagedDir, appDir, { ...(retry || {}), log: emit });
    emit("Rollback failed: " + message);
    return { rolledBack: false, error: message };
  }
  writeState(userDataDir, { ...state, phase: "rolledBack", at: new Date().toISOString() });
  emit("Rolled back to the previous payload after a failed start");
  return {
    rolledBack: true,
    version: readRuntimeVersion(appDir, state.fromVersion),
    damagedDir: damagedDir || undefined,
  };
}

module.exports = {
  MANIFEST_URL,
  APP_ID,
  MIN_USEFUL_DB_BYTES,
  BUSY_CODES,
  BROKEN_PREFIX,
  PAYLOAD_REQUIRED_FILES,
  compareVersions,
  isUsablePayload,
  readRuntimeVersion,
  readState,
  isBusyError,
  renameWithRetry,
  fetchManifest,
  evaluateManifest,
  stageUpdate,
  commitStaged,
  recoverOnBoot,
  finalizeBoot,
  rollback,
  cleanupStale,
};
