'use strict';

/**
 * 发布版本的统一解析/比较（0.2.00 起版本号不再写死 0.1.x）。
 *
 * 历史阈值仍按 semver 比较保留原口径：
 *   - fnOS 公开 Release 自 0.1.87 起只发 external-node（轻量变体），更早是 bundled。
 */

const RELEASE_VERSION_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)$/;
const EXTERNAL_NODE_SINCE_VERSION = [0, 1, 87];

function parseVersion(value) {
  const match = RELEASE_VERSION_PATTERN.exec(String(value || "").trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isReleaseVersion(value) {
  return parseVersion(value) !== null;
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

function usesExternalNode(version) {
  const parsed = parseVersion(version);
  if (!parsed) return false;
  return compareVersionArrays(parsed, EXTERNAL_NODE_SINCE_VERSION) >= 0;
}

function fnosFpkAssetName(version, assetSuffix) {
  const variant = usesExternalNode(version) ? "-external-node" : "";
  return `mmh-fnos-v${version}-${assetSuffix}${variant}.fpk`;
}

module.exports = {
  EXTERNAL_NODE_SINCE_VERSION,
  RELEASE_VERSION_PATTERN,
  compareVersionArrays,
  compareVersions,
  fnosFpkAssetName,
  isReleaseVersion,
  parseVersion,
  usesExternalNode,
};
