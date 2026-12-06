"use client";

import { useEffect, useRef, useState } from "react";

const PINYIN_DICTIONARY_KEY_SEPARATOR = "\u0000";
const LATIN_OR_DIGIT = /[^a-z0-9]/g;

function normalizePinyin(value: string): string {
  return value.replace(LATIN_OR_DIGIT, "");
}

/**
 * Builds a "full pinyin" map for the given display texts, e.g. 数据库 →
 * "shujuku". pinyin-pro carries a ~300 KB dictionary, so it is imported on
 * demand after the settings page mounts instead of shipping with the first
 * chunk. Until the map is ready, callers still match literal text and pinyin
 * initials.
 */
export function useSettingsPinyinMap(texts: string[]): Map<string, string> | null {
  const [map, setMap] = useState<Map<string, string> | null>(null);
  const textsRef = useRef(texts);
  textsRef.current = texts;
  const key = texts.join(PINYIN_DICTIONARY_KEY_SEPARATOR);

  useEffect(() => {
    let cancelled = false;
    const uniqueTexts = [...new Set(textsRef.current.filter(Boolean))];
    if (uniqueTexts.length === 0) {
      setMap(new Map());
      return;
    }
    import("pinyin-pro")
      .then(({ pinyin }) => {
        if (cancelled) return;
        const next = new Map<string, string>();
        for (const text of uniqueTexts) {
          const syllables = pinyin(text, { toneType: "none", type: "array" });
          next.set(text, normalizePinyin(syllables.join("")));
        }
        setMap(next);
      })
      .catch(() => {
        // Keep text/initials matching when the dictionary cannot be loaded.
      });
    return () => {
      cancelled = true;
    };
  }, [key]);

  return map;
}

/**
 * Full-pinyin counterpart of `matchesSettingsSearch`: tokens are matched
 * inside one field's pinyin form, so "shu ju" and "shujuku" both find
 * 数据库 while unrelated syllables from different fields do not combine.
 */
export function matchesSettingsFullPinyin(
  query: string,
  fields: (string | undefined)[],
  pinyinMap: Map<string, string> | null,
): boolean {
  if (!pinyinMap) return false;
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .map(normalizePinyin)
    .filter(Boolean);
  if (tokens.length === 0) return false;
  const haystacks = fields
    .filter((field): field is string => Boolean(field))
    .map((field) => pinyinMap.get(field))
    .filter((value): value is string => Boolean(value));
  return haystacks.some((value) => tokens.every((token) => value.includes(token)));
}
