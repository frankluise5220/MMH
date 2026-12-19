#!/usr/bin/env node
/**
 * 把当版发布产物上传到 Gitee 仓库的 Release（只放 Release 附件，不做代码同步）。
 *
 * 背景：用户提供一个私有 Gitee 仓库（frankluise5220/MMH）专门存放产出文件，
 * 国内上传/下载比 GitHub 快；仓库里的代码不更新、不同步，只建 Release + 附件。
 *
 * 产物来源（与发布产物目录约定一致，不新建目录）：
 *   - release-artifacts/fnos/mmh-fnos-v<ver>-*.fpk
 *   - release-artifacts/synology/mmh-synology-v<ver>-*.spk
 *   - release-artifacts/win/dist/ 下按 win-release-shape 判定的二进制产物
 *     （小版本只有 mmh-app-v<ver>-x64.zip；整十/换壳版本含 exe 与 .blockmap）
 * 清单 json / yml 属于更新源清单，不作为 Release 附件上传。
 *
 * 凭据按序自解：① GITEE_TOKEN / GITEE_ACCESS_TOKEN 环境变量；
 * ② `ssh fnvps cat /etc/mmh-admin/gitee-token`（与 github-token 同处，chmod 600）。
 * 令牌绝不写进仓库或日志。
 *
 * 用法：
 *   node scripts/upload-gitee-release.cjs [--version 0.2.05] [--repo frankluise5220/MMH]
 *   node scripts/upload-gitee-release.cjs --dry-run
 *   node scripts/upload-gitee-release.cjs --files a.fpk,b.spk   # 显式指定文件
 *
 * 幂等：Release 已存在则复用并同步正文；附件同名同大小跳过，同名不同大小先删后传。
 */

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { detectWinReleaseShape, filesForRelease } = require("./lib/win-release-shape.cjs");

const root = path.resolve(__dirname, "..");
const API = "https://gitee.com/api/v5";
const DEFAULT_REPO = "frankluise5220/MMH";

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}

function die(message) {
  console.error(`upload-gitee-release: ${message}`);
  process.exit(1);
}

function readToken() {
  const fromEnv = String(process.env.GITEE_TOKEN || process.env.GITEE_ACCESS_TOKEN || "").trim();
  if (fromEnv) return fromEnv;
  try {
    return execFileSync("ssh", ["fnvps", "cat /etc/mmh-admin/gitee-token"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

const repo = String(arg("repo", DEFAULT_REPO)).replace(/^\/+|\/+$/g, "");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const version = String(arg("version", pkg.version || "")).trim();
if (!/^\d+\.\d+\.\d+$/.test(version)) die(`invalid --version "${version}"`);
const tag = `v${version}`;
const dryRun = hasFlag("dry-run");
const token = readToken();
if (!token && !dryRun) die("缺少 Gitee 令牌（GITEE_TOKEN 或 fnvps:/etc/mmh-admin/gitee-token）");

function collectArtifacts() {
  const explicit = arg("files", "");
  if (explicit) {
    return explicit
      .split(",")
      .map((item) => path.resolve(root, item.trim()))
      .filter((file) => file && fs.existsSync(file));
  }

  const found = [];
  const addDir = (dir, matcher) => {
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir)) {
      if (matcher(name) && fs.statSync(path.join(dir, name)).isFile()) {
        found.push(path.join(dir, name));
      }
    }
  };

  addDir(path.join(root, "release-artifacts", "fnos"), (name) => name.startsWith(`mmh-fnos-${tag}-`) && name.endsWith(".fpk"));
  addDir(path.join(root, "release-artifacts", "synology"), (name) => name.startsWith(`mmh-synology-${tag}-`) && name.endsWith(".spk"));

  try {
    const shape = detectWinReleaseShape({ root, version });
    const winDir = path.join(root, "release-artifacts", "win", "dist");
    for (const name of filesForRelease(version, shape.variant)) {
      if (!/\.(zip|exe|blockmap)$/i.test(name)) continue;
      const abs = path.join(winDir, name);
      if (fs.existsSync(abs)) found.push(abs);
    }
  } catch {
    // Windows 产物缺失不影响其它渠道上传
  }

  return found;
}

async function api(pathname, options = {}) {
  const url = new URL(`${API}${pathname}`);
  if (options.query) {
    for (const [key, value] of Object.entries(options.query)) url.searchParams.set(key, String(value));
  }
  const headers = { "user-agent": "mmh-upload-gitee-release", ...(options.headers || {}) };
  if (options.auth !== false) headers.authorization = `token ${token}`;
  // GitHub Actions runner 到 Gitee 偶发连接超时（undici 默认 connect timeout 10s），
  // 读/删类请求重试几次；上传大文件不在这里重试，失败后整条命令再跑时按同名不同大小重传。
  const retries = options.retries ?? 3;
  let res;
  for (let attempt = 1; ; attempt += 1) {
    try {
      res = await fetch(url, { method: options.method || "GET", headers, body: options.body });
      break;
    } catch (error) {
      const cause = error && error.cause ? `${error.cause.code || ""} ${error.cause.message || ""}`.trim() : "";
      const detail = `${error && error.message ? error.message : String(error)}${cause ? ` (${cause})` : ""}`;
      if (attempt >= retries) throw new Error(`请求 Gitee 失败 ${url.pathname}: ${detail}`);
      console.warn(`  warn: 请求 Gitee 失败（第 ${attempt}/${retries} 次）${detail}，稍后重试`);
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
    }
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

async function findRelease() {
  const res = await api(`/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`, { query: { access_token: token } });
  if (res.status === 200 && res.data && res.data.id) return res.data;
  return null;
}

async function createRelease() {
  const body = String(pkg.mmhReleaseNotes || "");
  const res = await api(`/repos/${repo}/releases`, {
    method: "POST",
    query: { access_token: token },
    headers: { "content-type": "application/json;charset=UTF-8" },
    body: JSON.stringify({
      tag_name: tag,
      target_commitish: arg("target-commitish", "main"),
      name: `MMH ${tag}`,
      body,
      prerelease: false,
    }),
  });
  if (res.status < 200 || res.status >= 300 || !res.data || !res.data.id) {
    throw new Error(`创建 Gitee Release 失败 HTTP ${res.status}: ${JSON.stringify(res.data).slice(0, 300)}`);
  }
  return res.data;
}

async function updateRelease(release) {
  const body = String(pkg.mmhReleaseNotes || "");
  const name = `MMH ${tag}`;
  if (release.body === body && release.name === name) return release;
  const res = await api(`/repos/${repo}/releases/${release.id}`, {
    method: "PATCH",
    query: { access_token: token },
    headers: { "content-type": "application/json;charset=UTF-8" },
    body: JSON.stringify({ name, body }),
  });
  if (res.status >= 200 && res.status < 300 && res.data && res.data.id) return res.data;
  console.warn(`  warn: 更新 Release 正文失败 HTTP ${res.status}，继续上传附件`);
  return release;
}

async function deleteAsset(releaseId, assetId) {
  const res = await api(`/repos/${repo}/releases/${releaseId}/attach_files/${assetId}`, {
    method: "DELETE",
    query: { access_token: token },
  });
  return res.status >= 200 && res.status < 300;
}

/** Release 对象里的 assets 只有 name/browser_download_url，没有 id 和 size，必须单独查附件列表。 */
async function listAttachments(releaseId) {
  const all = [];
  for (let page = 1; page <= 20; page += 1) {
    const res = await api(`/repos/${repo}/releases/${releaseId}/attach_files`, {
      query: { access_token: token, per_page: 100, page },
    });
    if (res.status !== 200 || !Array.isArray(res.data)) break;
    all.push(...res.data);
    if (res.data.length < 100) break;
  }
  return all;
}

async function uploadAsset(releaseId, file) {
  const name = path.basename(file);
  const buffer = fs.readFileSync(file);
  const form = new FormData();
  form.append("file", new Blob([buffer], { type: "application/octet-stream" }), name);
  const res = await api(`/repos/${repo}/releases/${releaseId}/attach_files`, {
    method: "POST",
    query: { access_token: token },
    body: form,
    retries: 1,
  });
  if (res.status < 200 || res.status >= 300) {
    return { ok: false, status: res.status, detail: JSON.stringify(res.data).slice(0, 300) };
  }
  return { ok: true, asset: res.data };
}

async function main() {
  const files = collectArtifacts();
  if (!files.length) die(`没有找到 ${tag} 的发布产物（release-artifacts/）`);
  console.log(`upload-gitee-release  repo=${repo}  version=${version}  files=${files.length}${dryRun ? "  [dry-run]" : ""}`);
  for (const file of files) {
    console.log(`  file: ${path.relative(root, file)}  ${fs.statSync(file).size} bytes`);
  }
  if (dryRun) return;

  let release = await findRelease();
  if (release) {
    if (hasFlag("no-body-sync")) {
      console.log(`  release: 已存在 id=${release.id}（--no-body-sync，跳过正文同步）`);
    } else {
      console.log(`  release: 已存在 id=${release.id}，同步正文`);
      release = await updateRelease(release);
    }
  } else {
    // 多个 CI job（fnos x86/arm、synology x86/arm）可能同时创建同一个 Release，
    // 撞车时对方已经建好，等几秒重新查一次即可。
    let lastError = null;
    for (let attempt = 1; attempt <= 5 && !release; attempt += 1) {
      try {
        release = await createRelease();
        console.log(`  release: 已创建 id=${release.id} tag=${tag}`);
      } catch (error) {
        lastError = error;
        await new Promise((resolve) => setTimeout(resolve, 3000));
        release = await findRelease();
      }
    }
    if (!release) die(lastError ? lastError.message : "创建 Gitee Release 失败");
  }

  const attachments = await listAttachments(release.id);
  const existing = new Map();
  for (const asset of attachments) {
    if (!asset || !asset.name) continue;
    const list = existing.get(asset.name) || [];
    list.push(asset);
    existing.set(asset.name, list);
  }

  let failed = 0;
  for (const file of files) {
    const name = path.basename(file);
    const size = fs.statSync(file).size;
    const prevList = existing.get(name) || [];
    const same = prevList.find((asset) => Number(asset.size) === size);
    if (same) {
      // 同名同大小已存在：跳过，并把历史上误传的重复附件清掉
      for (const extra of prevList) {
        if (extra.id === same.id) continue;
        if (await deleteAsset(release.id, extra.id)) {
          console.log(`  dedupe: ${name} 删除重复附件 id=${extra.id}`);
        }
      }
      console.log(`  skip : ${name}（已存在且大小一致 ${size}）`);
      continue;
    }
    if (prevList.length) {
      console.log(`  replace: ${name}（已有 ${prevList.map((a) => a.size).join("/")} bytes，删除后重传）`);
      for (const old of prevList) await deleteAsset(release.id, old.id);
    }
    process.stdout.write(`  upload: ${name} (${size} bytes) ... `);
    const started = Date.now();
    const result = await uploadAsset(release.id, file);
    if (!result.ok) {
      console.log(`FAIL HTTP ${result.status} ${result.detail}`);
      failed += 1;
      continue;
    }
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    console.log(`ok (${seconds}s) ${(result.asset && result.asset.browser_download_url) || ""}`);
  }

  if (failed > 0) die(`${failed} 个附件上传失败`);
  console.log(`done: https://gitee.com/${repo}/releases/tag/${encodeURIComponent(tag)}`);
}

main().catch((error) => die(error && error.message ? error.message : String(error)));
