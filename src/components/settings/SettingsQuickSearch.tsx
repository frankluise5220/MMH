"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, Search, X } from "lucide-react";

import { SettingsCatalogIcon } from "@/components/settings/SettingsCatalogIcon";
import { useSettingsSearch } from "@/components/settings/SettingsSearchContext";
import { matchesSettingsFullPinyin, useSettingsPinyinMap } from "@/components/settings/useSettingsPinyin";
import { useI18n } from "@/lib/i18n";
import { matchesSettingsSearch, type SettingsCatalogItem } from "@/lib/settings/catalog";
import { DISPLAY_SETTING_SEARCH_ENTRIES } from "@/lib/settings/display-entries";

type SettingsQuickSearchProps = {
  items: SettingsCatalogItem[];
};

/**
 * Persistent settings search shown above every settings page. Typing filters
 * the left navigation (via shared context) and opens a jump list of matching
 * entries, so the search stays useful on pages like /settings/categories.
 */
export function SettingsQuickSearch({ items }: SettingsQuickSearchProps) {
  const { t } = useI18n();
  const { query, setQuery } = useSettingsSearch();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  // In-page rows of /settings/display, indexed by the same matcher as page
  // entries so words like「合并」find the row directly (anchor jump).
  const displayEntries = useMemo<SettingsCatalogItem[]>(
    () =>
      DISPLAY_SETTING_SEARCH_ENTRIES.map((entry) => ({
        id: `display-row:${entry.id}`,
        label: t(entry.titleKey),
        description: t(entry.descKey),
        icon: "settings",
        surfaces: ["web"] as const,
        webHref: `/settings/display#${entry.id}`,
      })),
    [t],
  );

  const pinyinTexts = useMemo(
    () => [...items.map((item) => item.label), ...displayEntries.map((item) => item.label)],
    [items, displayEntries],
  );
  const pinyinMap = useSettingsPinyinMap(pinyinTexts);

  const results = useMemo(() => {
    if (!query.trim()) return [];
    const pool = [...items, ...displayEntries];
    return pool.filter(
      (item) =>
        matchesSettingsSearch(query, item.label) ||
        matchesSettingsFullPinyin(query, [item.label], pinyinMap),
    );
  }, [items, displayEntries, query, pinyinMap]);

  useEffect(() => {
    function onPointerDown(event: PointerEvent) {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  const placeholder = t("settings.searchPlaceholder");
  const showResults = open && query.trim().length > 0;

  return (
    <div ref={rootRef} className="relative w-full max-w-md">
      <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
      <input
        type="text"
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        placeholder={placeholder}
        aria-label={placeholder}
        className="h-[var(--field-h-compact)] w-full rounded-md border border-slate-200 bg-white pl-8 pr-7 text-sm text-slate-800 outline-none transition-colors placeholder:text-slate-400 hover:border-slate-300 focus:border-blue-400 focus:ring-2 focus:ring-blue-100"
      />
      {query ? (
        <button
          type="button"
          onClick={() => {
            setQuery("");
            setOpen(false);
          }}
          aria-label={t("settings.searchClear")}
          className="absolute right-1.5 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      ) : null}

      {showResults ? (
        <div className="absolute left-0 right-0 top-[calc(100%+6px)] z-50 max-h-[60vh] overflow-y-auto rounded-xl border border-slate-200 bg-white p-1 shadow-xl">
          {results.length === 0 ? (
            <div className="px-3 py-6 text-center text-xs text-slate-400">{t("settings.searchNoResults")}</div>
          ) : (
            results.map((item) => (
              <Link
                key={item.id}
                href={item.webHref ?? "/settings"}
                prefetch={false}
                onClick={() => {
                  setOpen(false);
                  setQuery("");
                }}
                className="flex items-center gap-2.5 rounded-lg px-2.5 py-2 transition-colors hover:bg-slate-50"
              >
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-500">
                  <SettingsCatalogIcon icon={item.icon} className="h-4 w-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-slate-800">{item.label}</span>
                  <span className="mt-0.5 block truncate text-xs text-slate-500">{item.description}</span>
                </span>
                <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-300" />
              </Link>
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}
