import { cookies } from "next/headers";

import { SettingsCatalogView } from "@/components/settings/SettingsCatalogView";
import { localizeSettingsCatalog, type SettingsCatalogItem } from "@/lib/settings/catalog";
import { getServerT } from "@/lib/server/i18n";
import { shouldShowSponsor } from "@/lib/server/sponsor-visibility";

export default async function SettingsPage() {
  const t = await getServerT();
  const cookieStore = await cookies();
  const hideDescriptions = cookieStore.get("sidebar_hide_initial_data")?.value === "true";
  const showSponsor = await shouldShowSponsor();
  // localizeSettingsCatalog already folds the four basic-data entries into one
  // "基本资料" entry for web.
  const catalog = localizeSettingsCatalog(t, "web", showSponsor ? ["sponsor"] : undefined);

  // Desktop-app-only group. The /settings/desktop page and /api/desktop/config
  // only exist for the Windows Electron build; hide it on web/NAS/mobile.
  const isWindowsDesktop = process.env.MMH_DEPLOY_TARGET === "windows";
  const desktopLanItem: SettingsCatalogItem = {
    id: "desktop-lan",
    label: t("settings.desktop.title"),
    description: t("settings.desktop.allowLanDesc"),
    icon: "globe",
    surfaces: ["web"],
    webHref: "/settings/desktop",
  };
  const groupsWithDesktop = isWindowsDesktop
    ? [
        ...catalog.groups,
        {
          id: "desktop",
          label: t("settings.group.desktop"),
          description: t("settings.group.desktop.desc"),
          items: [desktopLanItem],
        },
      ]
    : catalog.groups;

  return <SettingsCatalogView title={catalog.title} groups={groupsWithDesktop} hideDescriptions={hideDescriptions} />;
}
