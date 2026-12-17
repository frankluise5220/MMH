"use client";

import { useEffect } from "react";
import { applyRemotePreferences, markRemotePreferencesSettled } from "@/lib/client/appPreferences";
import { cleanupLegacyDetailPreferenceCookies } from "@/lib/detail-pagination-preference";

/**
 * 把数据库中的账簿设置同步到本机 cookie 镜像。
 *
 * 客户端组件是同步读 `getXxxPreference()` 的，所以必须有这层镜像；
 * 但镜像只在这台设备上有效，换设备后由这里拉回真值。
 */
export default function PreferencesSync() {
  useEffect(() => {
    // 旧版本按账户各写一个 `mmh_detail_pagination_*`（一年有效），账户一多就会
    // 把 Cookie 头撑过 Node 的 16KB 上限、整站 431。新写入已改为单个 cookie，
    // 这里把遗留的一并删掉，不必让用户手动清站点数据。
    cleanupLegacyDetailPreferenceCookies();
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch("/api/v1/settings/app-preferences", { cache: "no-store" });
        if (!res.ok) return;
        const data = await res.json();
        // 未登录时不覆盖：此时拿到的是默认值，覆盖会把用户本机设置冲掉。
        if (cancelled || !data?.ok || data.authenticated === false) return;
        applyRemotePreferences(data);
      } catch {
        // 离线或接口不可用：继续沿用本地镜像。
      } finally {
        if (!cancelled) markRemotePreferencesSettled();
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  return null;
}
