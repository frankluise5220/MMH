/**
 * 守卫：下拉搜索的拼音首字母匹配（src/lib/pinyin-initials.ts）。
 *
 * 口径：分类等下拉的搜索框除了文本包含，还要能用拼音首字母命中，
 * 例如「银行分期」→ yhfq / yhf / yh；多音字（行 xing/hang）两种读音都算命中。
 * 表外汉字退回文本匹配，不能把前后两字拼出假命中。
 *
 * 运行：npm run check:pinyin
 */
import { findPinyinInitialMatch, matchesPinyinInitials } from "../src/lib/pinyin-initials";

let failed = 0;
function check(label: string, ok: boolean) {
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);
}

const cases: Array<[string, string, boolean]> = [
  ["银行分期", "yhfq", true],
  ["银行分期", "yhf", true],
  ["银行分期", "yh", true],
  ["银行分期", "fq", true],
  ["银行分期", "yxf", true],
  ["银行分期", "zz", false],
  ["金融保险", "jrbx", true],
  ["娱乐", "yl", true],
  ["还款", "hk", true],
  ["信用卡", "xyk", true],
  ["餐饮", "cy", true],
  ["2024年账单", "2024", true],
  ["ABC基金", "abc", true],
  ["银行 信用卡", "yhxyk", true],
  ["银行分期", "YHFQ", true],
  ["银行分期", "y h f", true],
  ["银行分期", "qfyh", false],
  ["日期月份", "rqyf", true],
];

for (const [text, query, expected] of cases) {
  const actual = matchesPinyinInitials(text, query);
  check(`${text} ← ${query} → ${expected}`, actual === expected);
}

check("中文查询不参与拼音匹配", matchesPinyinInitials("银行分期", "银行") === false);

// 命中范围用于在列表里给命中字符加外框：必须是原文字符下标（含前导空白、跳过的标点）。
const range = findPinyinInitialMatch("银行分期", "yhf");
check("命中范围：银行分", range?.start === 0 && range?.end === 3);
const indented = findPinyinInitialMatch("\u3000\u3000银行分期", "fq");
check("命中范围：跳过前导缩进", indented?.start === 4 && indented?.end === 6);
const spaced = findPinyinInitialMatch("信用卡 银行分期", "yhf");
check("命中范围：跳过中间空格", spaced?.start === 4 && spaced?.end === 7);
const latin = findPinyinInitialMatch("ABC基金", "abc");
check("命中范围：拉丁字母", latin?.start === 0 && latin?.end === 3);
check("未命中时没有范围", findPinyinInitialMatch("银行分期", "zz") === null);

if (failed > 0) {
  console.error(`\n${failed} 项失败`);
  process.exit(1);
}
console.log("\n全部通过");
