import { PINYIN_INITIALS_DATA } from "./pinyin-initials-data";

/**
 * 拼音首字母匹配（用于下拉搜索）。
 *
 * - 汉字按「全部读音的首字母」建候选：行 → hx（hang/xing），重 → zc（zhong/chong），
 *   因此「银行」既能用 yh 命中，按其它读音写的词也不会漏。
 * - 拉丁字母和数字按原字符逐个参与匹配，所以「2024」「ABC」这类标签照常可搜。
 * - 匹配是「候选序列中包含查询」：yhfq / yhf 命中「银行分期」，fq 也能命中。
 *   原有文本包含匹配不变，拼音只是追加一种命中方式。
 */

const MAX_SEGMENT_CACHE = 4000;

type PinyinSegment = {
  /** 该字可用的首字母（多音字有多个），空串表示表外汉字，永不命中。 */
  letters: string;
  /** 该字在原文里的起始下标，用于把命中范围还原成可高亮的字符区间。 */
  start: number;
  length: number;
};

let initialsByChar: Map<string, string> | null = null;
const segmentCache = new Map<string, PinyinSegment[]>();

function getInitialsTable() {
  if (initialsByChar) return initialsByChar;
  const table = new Map<string, string>();
  for (const match of PINYIN_INITIALS_DATA.matchAll(/([\u4e00-\u9fa5])([a-z]+)/g)) {
    table.set(match[1], match[2]);
  }
  initialsByChar = table;
  return table;
}

/**
 * 把一段展示文本拆成「逐字候选」：每个汉字是它的首字母集合（如 "hx"），
 * 每个字母/数字是它自身；空格、标点不占位，表外汉字占位但永不命中。
 */
function pinyinSegments(text: string): PinyinSegment[] {
  const cached = segmentCache.get(text);
  if (cached) return cached;

  const table = getInitialsTable();
  const segments: PinyinSegment[] = [];
  let index = 0;
  for (const char of text) {
    if (/[a-z0-9]/i.test(char)) {
      segments.push({ letters: char.toLowerCase(), start: index, length: char.length });
    } else if (/[\u4e00-\u9fa5]/.test(char)) {
      // 表外汉字保留一个空占位，避免查询跨过它把前后两字拼成假命中。
      segments.push({ letters: table.get(char) ?? "", start: index, length: char.length });
    }
    index += char.length;
  }

  if (segmentCache.size >= MAX_SEGMENT_CACHE) segmentCache.clear();
  segmentCache.set(text, segments);
  return segments;
}

/** 命中的字符区间（原文字符下标，start 含、end 不含），用于给命中字符加外框。 */
export type PinyinInitialMatch = { start: number; end: number };

export function findPinyinInitialMatch(text: string, rawQuery: string): PinyinInitialMatch | null {
  const query = rawQuery.replace(/\s+/g, "").toLowerCase();
  if (!query || !/^[a-z0-9]+$/.test(query)) return null;

  const segments = pinyinSegments(text);
  if (query.length > segments.length) return null;

  for (let start = 0; start + query.length <= segments.length; start += 1) {
    let matched = true;
    for (let offset = 0; offset < query.length; offset += 1) {
      if (!segments[start + offset].letters.includes(query[offset])) {
        matched = false;
        break;
      }
    }
    if (matched) {
      const first = segments[start];
      const last = segments[start + query.length - 1];
      return { start: first.start, end: last.start + last.length };
    }
  }
  return null;
}

export function matchesPinyinInitials(text: string, rawQuery: string): boolean {
  return findPinyinInitialMatch(text, rawQuery) !== null;
}
