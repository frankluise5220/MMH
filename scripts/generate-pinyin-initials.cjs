#!/usr/bin/env node
/**
 * 生成 `src/lib/pinyin-initials-data.ts`：GB2312 全部 6763 个汉字 → 拼音首字母表。
 *
 * 为什么用 pinyin-pro：它带有词库，多音字能给出全部读音（行 → xing/hang/heng），
 * 首字母表因此可以保留多套候选，运行时按「逐字候选」匹配，不需要再猜上下文。
 * pinyin-pro 只在生成数据时用（devDependency），浏览器端只加载生成出来的 ~27KB 表。
 *
 * 用法：npm run gen:pinyin-initials
 */
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const { pinyin } = require("pinyin-pro");

const OUT_FILE = path.join(__dirname, "..", "src", "lib", "pinyin-initials-data.ts");

function gb2312Hanzi() {
  const decoder = new TextDecoder("gbk");
  const chars = [];
  // GB2312 汉字区：0xB0A1–0xF7FE
  for (let lead = 0xb0; lead <= 0xf7; lead += 1) {
    for (let trail = 0xa1; trail <= 0xfe; trail += 1) {
      const char = decoder.decode(Uint8Array.from([lead, trail]));
      if (char.length === 1 && /[\u4e00-\u9fa5]/.test(char)) chars.push(char);
    }
  }
  return chars;
}

function main() {
  const chars = gb2312Hanzi();
  if (chars.length < 6000) throw new Error(`GB2312 汉字数量异常：${chars.length}`);

  let data = "";
  for (const char of chars) {
    const readings = pinyin(char, { multiple: true, toneType: "none", type: "array" });
    const initials = [...new Set(readings.map((reading) => reading[0]))]
      .filter((initial) => /^[a-z]$/.test(initial))
      .join("");
    if (!initials) throw new Error(`缺少拼音：${char}`);
    data += char + initials;
  }

  const source = `// 由 scripts/generate-pinyin-initials.cjs 生成，请勿手改。\n`
    + `// 格式：汉字 + 其全部读音的首字母（多音字按最常见读音排序）。\n`
    + `// 覆盖 GB2312 的 ${chars.length} 个汉字；表外汉字退回普通文本匹配。\n`
    + `export const PINYIN_INITIALS_DATA = ${JSON.stringify(data)};\n`;

  fs.writeFileSync(OUT_FILE, source, "utf8");
  const gzipBytes = zlib.gzipSync(Buffer.from(data)).length;
  console.log(
    `写入 ${path.relative(process.cwd(), OUT_FILE)}：${chars.length} 字，`
    + `${Buffer.byteLength(data)} 字节，gzip ${gzipBytes} 字节`,
  );
}

main();
