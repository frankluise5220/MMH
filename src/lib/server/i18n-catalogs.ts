import "server-only";
import { registerCatalog } from "@/lib/i18n-core";
import enUS from "@/lib/i18n/en-US";
import jaJP from "@/lib/i18n/ja-JP";

/**
 * Server-side registration of the non-default message catalogs.
 *
 * `src/lib/i18n-core.ts` only bundles zh-CN, because the client must not carry
 * three languages (≈1.5 MB) just to show one. The server, however, renders in
 * whichever language the request asks for, so it registers en-US / ja-JP here
 * once per process. Anything imported before the first render keeps SSR copy in
 * the right language.
 *
 * Do not import this from a client component: it would drag both tables back
 * into the browser bundle. The browser gets the active language from the
 * I18nProvider prop (see src/app/layout.tsx) or from loadCatalog().
 */
registerCatalog("en-US", enUS);
registerCatalog("ja-JP", jaJP);

export const SERVER_EXTRA_CATALOGS = {
  "en-US": enUS,
  "ja-JP": jaJP,
} as const;
