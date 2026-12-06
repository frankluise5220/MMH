"use client";

import { createContext, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  APP_PREFS_EVENT,
  getDisplayLanguagePreference,
  type DisplayLanguage,
} from "@/lib/client/appPreferences";
import { getCatalog, loadCatalog, translateFrom, type Catalog } from "@/lib/i18n-core";

type I18nValue = {
  language: DisplayLanguage;
  t: (key: string, params?: Record<string, string | number>) => string;
};

export const I18nContext = createContext<I18nValue | null>(null);

/**
 * Client provider seeded with the server-resolved display language and, for
 * en-US / ja-JP, with that language's catalog as a prop.
 *
 * Only the zh-CN table is part of the client bundle. The other two are ~520 KB
 * each, so the root layout ships just the one the request asks for; handing it
 * over as a prop (instead of a client-side fetch) is what keeps the very first
 * client render identical to the SSR HTML — no Chinese flash, no hydration
 * mismatch. Switching the language in 设置 → 显示 lazily imports the target
 * table and keeps it cached for the rest of the session.
 */
export function I18nProvider({
  initialLanguage,
  initialCatalog,
  children,
}: {
  initialLanguage: DisplayLanguage;
  initialCatalog?: Catalog;
  children: ReactNode;
}) {
  const [language, setLanguage] = useState<DisplayLanguage>(initialLanguage);
  // The catalog state remembers which language it belongs to, so a switch can
  // never pair the old table with the new language for even one render.
  const [loaded, setLoaded] = useState<{ language: DisplayLanguage; catalog?: Catalog }>({
    language: initialLanguage,
    catalog: initialCatalog,
  });

  useEffect(() => {
    function syncLanguage() {
      const next = getDisplayLanguagePreference();
      setLanguage(next);
      // 语言没变时绝不能重写 loaded：首屏那份是 layout 传进来的 prop，
      // 运行期注册表里还没有它，覆盖掉会让客户端白下载一次字典 chunk。
      setLoaded((prev) => (prev.language === next ? prev : { language: next, catalog: getCatalog(next) }));
      document.documentElement.lang = next;
    }
    syncLanguage();
    window.addEventListener(APP_PREFS_EVENT, syncLanguage);
    return () => window.removeEventListener(APP_PREFS_EVENT, syncLanguage);
  }, []);

  // A switch that was not preloaded (e.g. another tab, or a preference synced
  // from the server) renders with the zh-CN fallback until this resolves.
  useEffect(() => {
    if (language === "zh-CN" || (loaded.language === language && loaded.catalog)) return;
    let cancelled = false;
    void loadCatalog(language).then((catalog) => {
      if (!cancelled && catalog) setLoaded({ language, catalog });
    });
    return () => {
      cancelled = true;
    };
  }, [language, loaded]);

  const activeCatalog = loaded.language === language ? loaded.catalog : undefined;

  const value = useMemo<I18nValue>(
    () => ({
      language,
      t: (key: string, params?: Record<string, string | number>) => translateFrom(activeCatalog, key, params),
    }),
    [language, activeCatalog],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}
