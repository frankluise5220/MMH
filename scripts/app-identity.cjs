#!/usr/bin/env node
"use strict";

/**
 * 应用身份（id + 各语言显示名）的唯一来源。
 *
 * 正典写在 package.json 的 `mmhAppIdentity` 里：渠道文案的正典本来就是 package.json
 * （mmhReleaseNotes / mmhReleaseNotesI18n / mmhFnosManifestChangelog 同一套做法），
 * 这里不再另开一份常量文件。
 *
 * 为什么必须收口：软仓卡片读 `name`、FnDepot 读 `display_name`、fnOS 应用中心与群晖
 * 套件中心读 manifest / INFO 里的 displayname，各处的字段名和落点都不同。以前每个
 * 落点各写一份字符串，结果软仓一直显示「MMH」，其它渠道是「MMH 记账」（2026-12-11
 * 用户发现）。现在构建脚本从这里取值，静态 JSON 由 scripts/sync-app-name.cjs 同步，
 * `npm run check:app-name` 负责在发布前把它们对平。
 *
 * `appname` / 镜像 tag / 安装目录仍然是 `mmh`，不随显示名变化。
 */
const fs = require("node:fs");
const path = require("node:path");

const REPO_ROOT = path.resolve(__dirname, "..");
const PACKAGE_JSON = path.join(REPO_ROOT, "package.json");
const DEFAULT_LOCALE = "zh-CN";

function readAppIdentity() {
  const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON, "utf8"));
  const identity = pkg.mmhAppIdentity;
  if (!identity || typeof identity !== "object") {
    throw new Error("package.json 缺少 mmhAppIdentity（应用 id 与各语言显示名的唯一来源）");
  }
  const id = String(identity.id || "").trim();
  if (!id) throw new Error("package.json 的 mmhAppIdentity.id 不能为空");
  const displayName = identity.displayName || {};
  if (!displayName[DEFAULT_LOCALE]) {
    throw new Error(`package.json 的 mmhAppIdentity.displayName 缺少 ${DEFAULT_LOCALE}`);
  }
  return { id, displayName: { ...displayName } };
}

/** 取某个语言的显示名；没配该语言时回落到默认语言（zh-CN）。 */
function displayNameFor(identity, locale) {
  return identity.displayName[locale] || identity.displayName[DEFAULT_LOCALE];
}

module.exports = { REPO_ROOT, DEFAULT_LOCALE, readAppIdentity, displayNameFor };
