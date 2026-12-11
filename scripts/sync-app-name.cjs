#!/usr/bin/env node
"use strict";

/**
 * 把 package.json 的 `mmhAppIdentity.displayName` 同步到各渠道的静态落地文件，并校验一致。
 *
 *   node scripts/sync-app-name.cjs --check   # 只比对，不一致退出 1（发布闸门用）
 *   node scripts/sync-app-name.cjs --write   # 改写落地文件（版本 bump / 手工对齐用）
 *
 * 覆盖的落点（字段名各不相同，所以只能逐个写）：
 *   fn-appstores.json                        软仓旧形态 _manual.name
 *   deploy/fnos/repository/apps.example.json name + display_name
 *   deploy/fnos/repository/api/apps          name
 *   deploy/fnos/repository/fnpack.json       display_name + i18n 各语言
 *   deploy/fnos/selfhosted-source/data/fn-appstores.json  线上源数据（未入库，存在才改）
 *   android/app/src/main/res/values/strings.xml           Android 应用名（只做一致性校验与改写）
 *
 * 不在本脚本范围：fnOS 应用中心 / 群晖套件的 manifest 由构建脚本直接读
 * scripts/app-identity.cjs；Docker 镜像 title 与 electron productName 是技术标识
 * （安装目录、镜像名），保持 `MMH`。
 */
const fs = require("node:fs");
const path = require("node:path");

const { REPO_ROOT, DEFAULT_LOCALE, readAppIdentity, displayNameFor } = require("./app-identity.cjs");

function run({ write }) {
  const identity = readAppIdentity();
  const displayName = displayNameFor(identity);
  const names = {
    "zh-CN": displayNameFor(identity, "zh-CN"),
    "zh-TW": displayNameFor(identity, "zh-TW"),
    "en-US": displayNameFor(identity, "en-US"),
    "ja-JP": displayNameFor(identity, "ja-JP"),
  };

  const mismatches = [];
  const changed = [];

  function expect(current, wanted, where) {
    if (current === wanted) return false;
    mismatches.push(`${where}：「${current ?? "(空)"}」应为「${wanted}」`);
    return true;
  }

  function applyJson(file, mutate) {
    const abs = path.join(REPO_ROOT, file);
    if (!fs.existsSync(abs)) return;
    const json = JSON.parse(fs.readFileSync(abs, "utf8"));
    const dirty = mutate(json);
    if (write && dirty) {
      fs.writeFileSync(abs, `${JSON.stringify(json, null, 2)}\n`, "utf8");
      changed.push(file);
    }
  }

  // 软仓旧形态：[{ id: "mmh", _manual: { name, ... } }]
  applyJson("fn-appstores.json", (json) => {
    let dirty = false;
    for (const app of Array.isArray(json) ? json : []) {
      if (!app || app.id !== identity.id || !app._manual || typeof app._manual !== "object") continue;
      dirty = expect(app._manual.name, names[DEFAULT_LOCALE], "fn-appstores.json _manual.name") || dirty;
      app._manual.name = names[DEFAULT_LOCALE];
    }
    return dirty;
  });

  // 软仓模板：{ apps: [{ id, name, display_name }] }
  applyJson("deploy/fnos/repository/apps.example.json", (json) => {
    let dirty = false;
    for (const app of json.apps || []) {
      if (app?.id !== identity.id) continue;
      dirty = expect(app.name, names[DEFAULT_LOCALE], "apps.example.json name") || dirty;
      dirty = expect(app.display_name, names[DEFAULT_LOCALE], "apps.example.json display_name") || dirty;
      app.name = names[DEFAULT_LOCALE];
      app.display_name = names[DEFAULT_LOCALE];
    }
    return dirty;
  });

  // 软仓聚合接口快照：{ data: [{ id, name }] }
  applyJson("deploy/fnos/repository/api/apps", (json) => {
    let dirty = false;
    for (const app of json.data || []) {
      if (app?.id !== identity.id) continue;
      dirty = expect(app.name, names[DEFAULT_LOCALE], "api/apps name") || dirty;
      app.name = names[DEFAULT_LOCALE];
    }
    return dirty;
  });

  // FnDepot 外部源：apps[id].display_name + i18n.<locale>.display_name
  applyJson("deploy/fnos/repository/fnpack.json", (json) => {
    const app = json.apps?.[identity.id];
    if (!app) return false;
    let dirty = false;
    dirty = expect(app.display_name, names[DEFAULT_LOCALE], "fnpack.json display_name") || dirty;
    app.display_name = names[DEFAULT_LOCALE];
    const i18n = app.i18n && typeof app.i18n === "object" ? app.i18n : null;
    for (const locale of Object.keys(i18n || {})) {
      const wanted = names[locale];
      if (!wanted) continue;
      dirty = expect(i18n[locale]?.display_name, wanted, `fnpack.json i18n.${locale}.display_name`) || dirty;
      if (i18n[locale] && typeof i18n[locale] === "object") i18n[locale].display_name = wanted;
    }
    return dirty;
  });

  // 线上自建源的数据文件（deploy 时从这里拷到 VPS，本仓库 .gitignore 忽略）
  applyJson("deploy/fnos/selfhosted-source/data/fn-appstores.json", (json) => {
    let dirty = false;
    for (const app of Array.isArray(json) ? json : []) {
      if (!app || app.id !== identity.id) continue;
      dirty = expect(app.name, displayName, "selfhosted-source/data/fn-appstores.json name") || dirty;
      app.name = displayName;
    }
    return dirty;
  });

  // Android：没有构建期注入，只能校验 + 就地改写 app_name
  const androidStrings = path.join(REPO_ROOT, "android", "app", "src", "main", "res", "values", "strings.xml");
  if (fs.existsSync(androidStrings)) {
    const source = fs.readFileSync(androidStrings, "utf8");
    const match = source.match(/(<string name="app_name">)([^<]*)(<\/string>)/);
    if (!match) {
      mismatches.push("android strings.xml：找不到 <string name=\"app_name\">");
    } else if (expect(match[2], displayName, "android strings.xml app_name") && write) {
      fs.writeFileSync(androidStrings, source.replace(match[0], `${match[1]}${displayName}${match[3]}`), "utf8");
      changed.push("android/app/src/main/res/values/strings.xml");
    }
  }

  if (write) {
    for (const file of changed) console.log(`[write] ${file}`);
    console.log(changed.length ? `[done] 已按「${displayName}」同步 ${changed.length} 处` : "[done] 各渠道名称已一致，无需改写");
    return 0;
  }
  if (mismatches.length) {
    console.error("[FAIL] 渠道显示名与 package.json 的 mmhAppIdentity 不一致：");
    for (const item of mismatches) console.error(`  - ${item}`);
    console.error("  修复：npm run sync:app-name（然后提交改动）");
    return 1;
  }
  console.log(`[ok] 各渠道显示名一致：${displayName}`);
  return 0;
}

if (require.main === module) {
  process.exit(run({ write: process.argv.includes("--write") }));
}

module.exports = { run };
