import { NextResponse } from "next/server";
import { SERVER_EXTRA_CATALOGS } from "@/lib/server/i18n-catalogs";

/**
 * Serves one non-default message catalog as a tiny bootstrap script:
 *
 *   self.__MMH_I18N__ = Object.assign(self.__MMH_I18N__ || {}, { "en-US": {...} });
 *
 * The root layout loads it with `strategy="beforeInteractive"` only for en-US /
 * ja-JP users, so the first client render already has the catalog and matches
 * the server HTML. zh-CN users never request this route.
 *
 * The path is intentionally under /api/v1/i18n (public, like /api/v1/auth): the
 * login page also renders translated copy and has no session yet.
 *
 * Cache: the body is immutable for a given language+version, and the layout
 * appends `?v=<running version>` so an upgrade always busts the browser cache.
 */
export const dynamic = "force-dynamic";

const INSTALL_SCRIPTS: Record<string, string> = Object.fromEntries(
  Object.entries(SERVER_EXTRA_CATALOGS).map(([language, catalog]) => [
    language,
    `self.__MMH_I18N__=Object.assign(self.__MMH_I18N__||{},{${JSON.stringify(language)}:${JSON.stringify(catalog)}});`,
  ]),
);

export async function GET(request: Request) {
  const language = new URL(request.url).searchParams.get("lang") ?? "";
  const body = INSTALL_SCRIPTS[language];

  if (!body) {
    return new NextResponse("/* unknown language */\n", {
      status: 404,
      headers: { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" },
    });
  }

  return new NextResponse(body, {
    headers: {
      "Content-Type": "application/javascript; charset=utf-8",
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
}
