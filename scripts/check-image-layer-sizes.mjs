#!/usr/bin/env node
// 发布前的镜像层体积门禁。
//
// 国内镜像站按**单个 blob** 断线：层下到 100% 后校验失败，或干脆不落盘。
// 2026-11-06 复测（148 与 5.149 两台独立网络的机器，NJU 与 GHCR 直连）：
// 8.75 MB 的层同样停在 "Download complete" 之后，900 秒也不推进 —— 早先
// 「≤11.48 MB 能过、10 MB 阈值安全」的结论不成立。阈值收紧到 4.5 MB。
//
// 因此「镜像发布成功」不等于「用户能升级」：0.1.81 的执行器是耦合拉取
// （compose pull updater app），任何一个超线层都会让整次升级卡死。
//
// 关键口径：**基础镜像层不算风险**。node:20-bookworm 的 201.75 MB 层、docker:28-cli
// 的 20.74 MB 层在 0.1.81 用户的本地存储里已经存在，按 blob digest 直接跳过。
// 只有「相对存量用户正在跑的版本新增/变更的层」才会被真正下载。所以按绝对体积
// 报红会把 app 镜像永久判红（基础层改不动），门禁必须用 --since 比对差集。
//
// 用法：
//   node scripts/check-image-layer-sizes.mjs --tag 0.1.82 --since 0.1.81   # 发布门禁
//   node scripts/check-image-layer-sizes.mjs --tag 0.1.82                  # 无基线：只报告
//   node scripts/check-image-layer-sizes.mjs --repo mmh-updater --tag latest
//   node scripts/check-image-layer-sizes.mjs --tag 0.1.83 --max-mb 4.5     # 显式阈值
//
// 多架构：--arch 指定审计哪个平台子 manifest（默认 amd64）。arm64 的基线不一定是
// 同仓库 tag（updater 的底座是 Docker Hub 的 docker:28.5.2-cli），所以基线除了
// --since <tag> 之外还支持 --since-image <任意 registry 引用>。
//
// 退出码 1 表示存在超线的**新增**层，不要发布（或不要把 latest 指向它）。

const OWNER = process.env.MMH_IMAGE_OWNER || "frankluise5220";
const DEFAULT_REPOS = ["mmh", "mmh-updater"];
// 8.75 MB 实测会卡，取 4.5 MB 留余量。
const HARD_LIMIT_MB = 4.5;
// overlay2 的硬上限是 128 层。0.1.89 因为「每版把差异文件叠到上一版镜像上」
// 长到了 135 层，`docker pull` 直接 max depth exceeded，整版 Docker 渠道报废。
// 所以层数是结构约束，不是提示：镜像必须由固定的底座 + 固定数量的桶组成。
const MAX_TOTAL_LAYERS = 120;
// 桶数上限 96，再加 1 层收尾校验（RUN test）——超过就说明又多出了计划外的层，
// 层数会重新开始累积。0.1.82 第一版把 19 层放大到 38 层，就是这条路。
const MAX_FRESH_LAYERS = 100;
// 新增层的总体积不设上限：桶结构下最多 96 层 × 4.5 MB，已经被这两个硬约束封死。
// 切到桶结构的首版会让用户完整下载一次应用文件（约 250 MB），这是结构性迁移的
// 一次性成本，用层数上限去拦它没有意义——拦的是"层数失控"，不是"下载量"。

function parseArgs(argv) {
  const args = {
    only: null,
    tag: "latest",
    since: null,
    sinceImage: null,
    arch: "amd64",
    maxMb: HARD_LIMIT_MB,
    reportOnly: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === "--repo") {
      args.only = value;
      i += 1;
    } else if (key === "--tag") {
      args.tag = value;
      i += 1;
    } else if (key === "--since") {
      args.since = value;
      i += 1;
    } else if (key === "--since-image") {
      args.sinceImage = value;
      i += 1;
    } else if (key === "--arch") {
      args.arch = value;
      i += 1;
    } else if (key === "--max-mb") {
      args.maxMb = Number(value);
      i += 1;
    } else if (key === "--report-only") {
      args.reportOnly = true;
    }
  }
  return args;
}

async function withRetry(label, task, attempts = 4) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await task();
    } catch (error) {
      lastError = error;
      if (attempt === attempts) break;
      // 刚从 CI push 上去的 manifest 有短暂的可见性延迟，等几秒再问。
      await new Promise((resolve) => setTimeout(resolve, 4000 * attempt));
    }
  }
  throw new Error(`${label} 重试 ${attempts} 次仍失败：${lastError?.message || lastError}`);
}

async function ghcrToken(repo) {
  return withRetry(`获取 GHCR token（${repo}）`, async () => {
    const res = await fetch(
      `https://ghcr.io/token?scope=repository:${repo}:pull&service=ghcr.io`,
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    if (!body?.token) throw new Error("响应里没有 token");
    return body.token;
  });
}

async function fetchManifest(repo, reference, token, accept) {
  return withRetry(`读取 ${repo}:${reference}`, async () => {
    const res = await fetch(`https://ghcr.io/v2/${repo}/manifests/${reference}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: accept.join(","),
      },
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`HTTP ${res.status} ${text.slice(0, 200)}`);
    }
    return res.json();
  });
}

const INDEX_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
];
const MANIFEST_ACCEPT = [
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
];

function pickPlatformLayers(manifest, label, arch) {
  if (!Array.isArray(manifest.manifests)) {
    return {
      digest: "(single-arch manifest)",
      childDigest: null,
      layers: Array.isArray(manifest.layers) ? manifest.layers : [],
    };
  }
  const child = manifest.manifests.find(
    (entry) => entry?.platform?.architecture === arch && entry?.platform?.os === "linux",
  );
  if (!child) throw new Error(`${label} 没有 linux/${arch} 的 manifest`);
  return { digest: child.digest, childDigest: child.digest, layers: [] };
}

async function resolveLayers(name, tag, arch = "amd64") {
  const repo = `${OWNER}/${name}`;
  const token = await ghcrToken(repo);
  const manifest = await fetchManifest(repo, tag, token, INDEX_ACCEPT);
  const picked = pickPlatformLayers(manifest, `${repo}:${tag}`, arch);
  if (!picked.childDigest) return { repo, digest: picked.digest, layers: picked.layers };
  const child = await fetchManifest(repo, picked.childDigest, token, MANIFEST_ACCEPT);
  return { repo, digest: picked.digest, layers: Array.isArray(child.layers) ? child.layers : [] };
}

// 外部基线（例如 Docker Hub 的 docker:28.5.2-cli，updater 的底座）。
function parseImageReference(ref) {
  let rest = String(ref || "").trim();
  if (!rest) throw new Error("空的镜像引用");
  let reference = "latest";
  const at = rest.indexOf("@");
  if (at > 0) {
    reference = rest.slice(at + 1);
    rest = rest.slice(0, at);
  }
  const lastColon = rest.lastIndexOf(":");
  if (lastColon > rest.lastIndexOf("/")) {
    reference = rest.slice(lastColon + 1);
    rest = rest.slice(0, lastColon);
  }
  const parts = rest.split("/").filter(Boolean);
  let host = "docker.io";
  if (parts.length > 1 && (/[.:]/.test(parts[0]) || parts[0] === "localhost")) {
    host = parts.shift();
  }
  let repo = parts.join("/");
  if (host === "docker.io" || host === "registry-1.docker.io") {
    host = "docker.io";
    if (!repo.includes("/")) repo = `library/${repo}`;
  }
  if (!repo) throw new Error(`无法解析镜像引用：${ref}`);
  return { host, repo, reference };
}

async function resolveImageRefLayers(ref, arch = "amd64") {
  const parsed = parseImageReference(ref);
  let base;
  let tokenUrl;
  if (parsed.host === "ghcr.io") {
    base = "https://ghcr.io";
    tokenUrl = `https://ghcr.io/token?scope=repository:${parsed.repo}:pull&service=ghcr.io`;
  } else if (parsed.host === "docker.io") {
    base = "https://registry-1.docker.io";
    tokenUrl = `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${parsed.repo}:pull`;
  } else {
    throw new Error(`不支持的基线 registry：${parsed.host}`);
  }
  const token = await withRetry(`获取 ${parsed.host} token（${parsed.repo}）`, async () => {
    const res = await fetch(tokenUrl);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    if (!body?.token) throw new Error("响应里没有 token");
    return body.token;
  });
  const fetchAt = async (reference, accept) =>
    withRetry(`读取 ${parsed.host}/${parsed.repo}:${reference}`, async () => {
      const res = await fetch(`${base}/v2/${parsed.repo}/manifests/${reference}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: accept.join(",") },
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`HTTP ${res.status} ${text.slice(0, 200)}`);
      }
      return res.json();
    });
  const manifest = await fetchAt(parsed.reference, INDEX_ACCEPT);
  const label = `${parsed.host}/${parsed.repo}:${parsed.reference}`;
  const picked = pickPlatformLayers(manifest, label, arch);
  if (!picked.childDigest) return { repo: label, digest: picked.digest, layers: picked.layers };
  const child = await fetchAt(picked.childDigest, MANIFEST_ACCEPT);
  return { repo: label, digest: picked.digest, layers: Array.isArray(child.layers) ? child.layers : [] };
}

function formatMb(bytes) {
  return (bytes / (1024 * 1024)).toFixed(2);
}

function summarize(layers) {
  return {
    count: layers.length,
    total: layers.reduce((sum, layer) => sum + layer.size, 0),
    max: layers.reduce((value, layer) => Math.max(value, layer.size), 0),
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const repos = args.only ? [args.only] : DEFAULT_REPOS;
  const maxBytes = args.maxMb * 1024 * 1024;
  let failed = false;

  for (const name of repos) {
    let result;
    try {
      result = await resolveLayers(name, args.tag, args.arch);
    } catch (error) {
      console.error(`\n✗ ${name}:${args.tag} [linux/${args.arch}] 读取失败`);
      console.error(`  ${error.message}`);
      console.error("  发布前必须能从 GHCR 读到 manifest；读不到就不要发布。");
      failed = true;
      continue;
    }

    const { layers } = result;
    const all = summarize(layers);
    const baselineLabel = args.sinceImage || args.since;
    console.log(`\n${name}:${args.tag} [linux/${args.arch}]  (${result.digest.slice(0, 19)}…)`);
    console.log(
      `  全量：layers=${all.count}/${MAX_TOTAL_LAYERS}  total=${formatMb(all.total)} MB  max=${formatMb(all.max)} MB` +
        "（含基础镜像层，存量用户本地已有，不用再下载）",
    );
    // 层数是结构约束：超过 overlay2 的上限，镜像根本落不了盘，
    // 和层大小是两回事——0.1.89 每一层都不大，但 135 层照样全军覆没。
    if (all.count > MAX_TOTAL_LAYERS) {
      console.error(
        `  ✗ ${all.count} 层超过 overlay2 的可用上限（${MAX_TOTAL_LAYERS}，硬限 128）：` +
          "用户会 failed to register layer: max depth exceeded，整版 Docker 渠道不可用。",
      );
      console.error("    修法：底座与桶数都是固定值，不要为了让某版少传文件而临时叠层。");
      failed = true;
    }

    let baseline = null;
    if (args.sinceImage) {
      try {
        baseline = await resolveImageRefLayers(args.sinceImage, args.arch);
      } catch (error) {
        console.warn(`  ! 基线 ${args.sinceImage} 读取失败，退化成全量报告：${error.message}`);
      }
    } else if (args.since) {
      try {
        baseline = await resolveLayers(name, args.since, args.arch);
      } catch (error) {
        console.warn(`  ! 基线 ${name}:${args.since} 读取失败，退化成全量报告：${error.message}`);
      }
    }

    if (!baseline) {
      // 没有基线就没法区分「用户已有的基础层」和「本次新增的层」，只报不判定。
      console.log(`  增量：无基线（${baselineLabel ? `基线 ${baselineLabel} 不可用` : "未指定 --since / --since-image"}），跳过判定`);
      layers
        .map((layer, index) => ({ index: index + 1, size: layer.size, digest: layer.digest }))
        .filter((layer) => layer.size > maxBytes)
        .forEach((layer) => {
          console.log(`  #${String(layer.index).padStart(2, "0")} ${String(formatMb(layer.size)).padStart(8)} MB  ${layer.digest.slice(7, 19)}  （超 ${args.maxMb} MB，未判定）`);
        });
      continue;
    }

    const reused = new Set(baseline.layers.map((layer) => layer.digest));
    const fresh = layers
      .map((layer, index) => ({ index: index + 1, size: layer.size, digest: layer.digest }))
      .filter((layer) => !reused.has(layer.digest));
    const freshSummary = summarize(fresh);
    const keptSummary = summarize(layers.filter((layer) => reused.has(layer.digest)));
    const oversized = fresh.filter((layer) => layer.size > maxBytes);

    console.log(
      `  增量（vs ${baselineLabel}）：${freshSummary.count} 层  ${formatMb(freshSummary.total)} MB  最大 ${formatMb(freshSummary.max)} MB` +
        `；复用 ${keptSummary.count} 层 ${formatMb(keptSummary.total)} MB`,
    );
    for (const layer of [...fresh].sort((a, b) => b.size - a.size)) {
      const flag = layer.size > maxBytes ? "  ✗" : "";
      console.log(
        `  #${String(layer.index).padStart(2, "0")} ${String(formatMb(layer.size)).padStart(8)} MB  ${layer.digest.slice(7, 19)}${flag}`,
      );
    }

    // updater 用 12 个 2.44 MB 分块取代一个大 node 运行时层，新增层数天然更多。
    const maxFreshLayers = name === "mmh" ? MAX_FRESH_LAYERS : 24;
    const tooManyFresh = fresh.length > maxFreshLayers;
    if (oversized.length > 0 || tooManyFresh) {
      failed = true;
      if (oversized.length > 0) {
        console.error(
          `  ✗ 本次新增/变更层里有 ${oversized.length} 层超过 ${args.maxMb} MB：镜像站会在下到 100% 后卡住，存量用户会卡在"拉取镜像"。`,
        );
      }
      if (tooManyFresh) {
        console.error(
          `  ✗ 相对 ${baselineLabel} 新增 ${fresh.length} 层，超过 ${maxFreshLayers} 层：说明又多出了计划外的层，层数会重新开始累积。`,
        );
      }
      console.error("    修法：层的内容应由文件路径决定（固定桶），不要按「这版改了什么」临时叠层。");
    } else if (args.reportOnly) {
      console.log(`  · 报告模式：新增层最大 ${formatMb(freshSummary.max)} MB，不做判定`);
    } else {
      console.log(`  ✓ 新增/变更层均 ≤ ${args.maxMb} MB`);
    }
  }

  if (failed) {
    process.exitCode = 1;
    console.error("\n镜像层体积门禁未通过。");
    return;
  }
  console.log("\n镜像层体积门禁通过。");
}

main().catch((error) => {
  console.error(`镜像层体积检查异常：${error?.stack || error}`);
  process.exitCode = 1;
});
