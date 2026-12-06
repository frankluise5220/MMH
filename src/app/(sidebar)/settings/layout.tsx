"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { ChevronRight, Loader2, Settings } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { useIsMobileDevice } from "@/components/DeviceKindProvider";
import { SettingsCatalogIcon } from "@/components/settings/SettingsCatalogIcon";
import { SettingsQuickSearch } from "@/components/settings/SettingsQuickSearch";
import { SettingsSearchContext } from "@/components/settings/SettingsSearchContext";
import { matchesSettingsFullPinyin, useSettingsPinyinMap } from "@/components/settings/useSettingsPinyin";
import {
  getBasicDataSearchItems,
  getSettingsItemsForSurface,
  isBasicDataSettingsPath,
  localizeSettingsItem,
  matchesSettingsSearch,
  mergeBasicDataNavItems,
  type SettingsCatalogItem,
} from "@/lib/settings/catalog";

const staticNavItems = mergeBasicDataNavItems(getSettingsItemsForSurface("web")).filter((item) => item.webHref);

export default function SettingsLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const [pendingHref, setPendingHref] = useState<string | null>(null);
  const [navItems, setNavItems] = useState<SettingsCatalogItem[]>(staticNavItems);
  const [navQuery, setNavQuery] = useState("");
  const { t } = useI18n();
  // 设置目录用「设备」决定形态：手机走「我的」目录页 + 子页返回条，
  // 桌面设备保留左侧导航（窗口窄也保留，不再退化成移动版）。
  const isMobileDevice = useIsMobileDevice();

  // Refresh the nav from the catalog API after mount so conditionally hidden
  // entries (e.g. the sponsor page) appear when the server unlocks them.
  useEffect(() => {
    let cancelled = false;
    fetch("/api/v1/settings/catalog?surface=web")
      .then((res) => res.json())
      .then((body: { ok?: boolean; data?: { groups?: { items?: SettingsCatalogItem[] }[] } }) => {
        if (cancelled || !body?.ok) return;
        const fetched = (body.data?.groups ?? [])
          .flatMap((group) => group.items ?? [])
          .filter((item) => item.webHref);
        if (fetched.length > 0) setNavItems(mergeBasicDataNavItems(fetched));
      })
      .catch(() => {
        // Keep the static list when the catalog fetch fails.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    setPendingHref(null);
    setNavQuery("");
  }, [pathname]);

  const localizedNavItems = useMemo(() => navItems.map((item) => localizeSettingsItem(t, item)), [navItems, t]);
  const basicDataItems = useMemo(() => getBasicDataSearchItems(t), [t]);
  const pinyinTexts = useMemo(
    () => [
      ...localizedNavItems.map((item) => item.label),
      ...basicDataItems.map((item) => item.label),
    ],
    [localizedNavItems, basicDataItems],
  );
  const pinyinMap = useSettingsPinyinMap(pinyinTexts);
  const filteredNavItems = useMemo(() => {
    const searching = navQuery.trim().length > 0;
    const matches = (item: SettingsCatalogItem) =>
      matchesSettingsSearch(navQuery, item.label) ||
      matchesSettingsFullPinyin(navQuery, [item.label], pinyinMap);

    return localizedNavItems.flatMap((item) => {
      if (searching && item.id === "basic-data") {
        const leaves = basicDataItems.filter(matches);
        return leaves.length > 0 ? leaves : matches(item) ? [item] : [];
      }
      return matches(item) ? [item] : [];
    });
  }, [localizedNavItems, basicDataItems, navQuery, pinyinMap]);
  const searchValue = useMemo(() => ({ query: navQuery, setQuery: setNavQuery }), [navQuery]);
  const searchItems = useMemo(
    () => [
      ...localizedNavItems.filter((item) => item.id !== "basic-data"),
      ...basicDataItems,
    ],
    [localizedNavItems, basicDataItems],
  );

  return (
    <SettingsSearchContext.Provider value={searchValue}>
      <div className="flex-1 flex min-h-0 min-w-0">
      {/* Left navigation：桌面形态专属，手机端用「我的」目录页代替 */}
      {isMobileDevice ? null : (
      <nav className="hidden w-44 shrink-0 flex-col border-r border-slate-200 bg-white md:flex">
        <div className="h-12 flex items-center px-4 border-b border-slate-100 shrink-0">
          <Settings className="w-4 h-4 text-slate-500 mr-2" />
          <span className="font-semibold text-sm text-slate-800">{t("nav.settings")}</span>
        </div>
        <div className="flex-1 overflow-y-auto py-2 px-2 space-y-0.5">
          {filteredNavItems.map((item) => {
            const href = item.webHref ?? "/settings";
            const pending = pendingHref === href && pathname !== href;
            const active =
              pathname === href ||
              pending ||
              (item.id === "basic-data" && isBasicDataSettingsPath(pathname));
            return (
              <Link
                key={item.id}
                href={href}
                prefetch={false}
                onClick={() => {
                  if (pathname !== href) setPendingHref(href);
                }}
                className={`h-9 px-3 rounded-md text-sm flex items-center gap-2.5 transition-colors ${
                  active
                    ? "bg-blue-50 text-blue-700 font-medium"
                    : "text-slate-600 hover:bg-slate-50 hover:text-slate-800"
                }`}
              >
                <SettingsCatalogIcon icon={item.icon} className={`w-4 h-4 shrink-0 ${active ? "text-blue-500" : "text-slate-400"}`} />
                <span className="truncate">{item.label}</span>
                {pending ? (
                  <Loader2 className="ml-auto h-3.5 w-3.5 animate-spin text-blue-400" />
                ) : active ? (
                  <ChevronRight className="w-3.5 h-3.5 ml-auto text-blue-400" />
                ) : null}
              </Link>
            );
          })}
          {filteredNavItems.length === 0 ? (
            <div className="px-3 py-6 text-center text-xs text-slate-400">{t("settings.searchNoResults")}</div>
          ) : null}
        </div>
      </nav>
      )}

      {/* Right content */}
      <div className="flex-1 min-w-0 flex flex-col bg-slate-50">
        <div className={`shrink-0 border-b border-slate-200 bg-white ${isMobileDevice ? "px-3 py-2" : "px-4 py-2.5"}`}>
          <SettingsQuickSearch items={searchItems} />
        </div>
        <div className="flex-1 min-h-0 overflow-auto">
          {/* h-full：让账户管理等 fillHeight 表格页拿到确定视口高度（内部滚动+虚拟化）；
              其余页面内容自然撑高时 overflow-auto 兜底滚动。 */}
          <div className={`flex h-full min-h-0 flex-col ${isMobileDevice ? "p-3" : "p-4"}`}>
            {children}
          </div>
        </div>
      </div>
      </div>
    </SettingsSearchContext.Provider>
  );
}
