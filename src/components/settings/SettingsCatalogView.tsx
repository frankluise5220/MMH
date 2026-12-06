"use client";

import Link from "next/link";
import { useMemo } from "react";

import { SettingsCatalogIcon } from "@/components/settings/SettingsCatalogIcon";
import { useSettingsSearch } from "@/components/settings/SettingsSearchContext";
import { matchesSettingsFullPinyin, useSettingsPinyinMap } from "@/components/settings/useSettingsPinyin";
import { useI18n } from "@/lib/i18n";
import { matchesSettingsSearch, getBasicDataSearchItems, type SettingsCatalogItem } from "@/lib/settings/catalog";

type SettingsCatalogGroupView = {
  id: string;
  label: string;
  description: string;
  items: SettingsCatalogItem[];
};

type SettingsCatalogViewProps = {
  title: string;
  groups: SettingsCatalogGroupView[];
  hideDescriptions: boolean;
};

export function SettingsCatalogView({ title, groups, hideDescriptions }: SettingsCatalogViewProps) {
  const { t } = useI18n();
  const { query } = useSettingsSearch();
  const searching = query.trim().length > 0;
  const basicDataItems = useMemo(() => getBasicDataSearchItems(t), [t]);

  const pinyinTexts = useMemo(
    () => [
      ...groups.flatMap((group) => group.items.map((item) => item.label)),
      ...basicDataItems.map((item) => item.label),
    ],
    [groups, basicDataItems],
  );
  const pinyinMap = useSettingsPinyinMap(pinyinTexts);

  const filteredGroups = useMemo(
    () =>
      groups
        .map((group) => ({
          ...group,
          items: group.items.flatMap((item) => {
            const matches = (candidate: SettingsCatalogItem) =>
              matchesSettingsSearch(query, candidate.label) ||
              matchesSettingsFullPinyin(query, [candidate.label], pinyinMap);

            if (searching && item.id === "basic-data") {
              const leaves = basicDataItems.filter(matches);
              return leaves.length > 0 ? leaves : matches(item) ? [item] : [];
            }
            return matches(item) ? [item] : [];
          }),
        }))
        .filter((group) => group.items.length > 0),
    [groups, query, pinyinMap, basicDataItems, searching],
  );

  return (
    <>
      <div className="h-full overflow-y-auto bg-slate-100 px-3 py-2 desktop:hidden">
        <div className="space-y-3 pb-4">
          <section className="rounded-2xl bg-gradient-to-br from-slate-950 to-indigo-700 px-4 py-4 text-white shadow-sm">
            <div className="text-lg font-semibold">{t("mobileNav.profile")}</div>
            {hideDescriptions ? null : <div className="mt-1 text-xs leading-5 text-indigo-100">{t("settings.catalogDescription")}</div>}
          </section>

          {searching && filteredGroups.length === 0 ? (
            <div className="rounded-2xl bg-white px-4 py-6 text-center text-sm text-slate-500 shadow-sm ring-1 ring-slate-200">
              {t("settings.searchNoResults")}
            </div>
          ) : null}

          {filteredGroups.map((group) => (
            <section key={group.id} className="overflow-hidden rounded-2xl bg-white shadow-sm ring-1 ring-slate-200">
              <div className="border-b border-slate-100 px-3 py-2.5" title={hideDescriptions ? group.description : undefined}>
                <h3 className="text-sm font-semibold text-slate-950">{group.label}</h3>
              </div>
              <div className="divide-y divide-slate-100">
                {group.items.map((item) => {
                  if (!item.webHref) return null;
                  return (
                    <Link
                      key={item.id}
                      href={item.webHref}
                      prefetch={false}
                      className="flex min-h-14 items-center gap-3 px-3 py-2.5 active:bg-slate-50"
                    >
                      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-slate-100 text-slate-600">
                        <SettingsCatalogIcon icon={item.icon} className="h-4 w-4" />
                      </span>
                      <span className="min-w-0 flex-1" title={hideDescriptions ? item.description : undefined}>
                        <span className="block truncate text-sm font-medium text-slate-900">{item.label}</span>
                        {hideDescriptions ? null : <span className="mt-0.5 block truncate text-xs text-slate-500">{item.description}</span>}
                      </span>
                    </Link>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      </div>

      <div className="mx-auto hidden max-w-4xl space-y-3 desktop:block md:space-y-4">
        <div className="rounded-xl border border-slate-200 bg-white px-4 py-4">
          <h2 className="text-sm font-semibold text-slate-800">{title}</h2>
          {hideDescriptions ? null : <p className="mt-1 text-xs text-slate-500">
            {t("settings.catalogDescription")}
          </p>}
        </div>

        {searching && filteredGroups.length === 0 ? (
          <div className="rounded-xl border border-slate-200 bg-white px-4 py-6 text-center text-sm text-slate-500">
            {t("settings.searchNoResults")}
          </div>
        ) : null}

        {filteredGroups.map((group) => (
          <section key={group.id} className="space-y-2">
            <div className="px-1" title={hideDescriptions ? group.description : undefined}>
              <h3 className="text-xs font-semibold text-slate-700">{group.label}</h3>
              {hideDescriptions ? null : <p className="mt-0.5 text-[11px] text-slate-500">{group.description}</p>}
            </div>
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
              {group.items.map((item) => {
                if (!item.webHref) return null;
                return (
                  <Link
                    key={item.id}
                    href={item.webHref}
                    prefetch={false}
                    className="group rounded-xl border border-slate-200 bg-white px-4 py-3 transition-colors hover:border-blue-200 hover:bg-blue-50/40"
                  >
                    <div className="flex items-center gap-3">
                      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-500 transition-colors group-hover:bg-blue-100 group-hover:text-blue-600">
                        <SettingsCatalogIcon icon={item.icon} className="h-4 w-4" />
                      </span>
                      <span className="min-w-0" title={hideDescriptions ? item.description : undefined}>
                        <span className="block text-sm font-medium text-slate-800">{item.label}</span>
                        {hideDescriptions ? null : <span className="mt-0.5 block truncate text-xs text-slate-500">{item.description}</span>}
                      </span>
                    </div>
                  </Link>
                );
              })}
            </div>
          </section>
        ))}
      </div>
    </>
  );
}
