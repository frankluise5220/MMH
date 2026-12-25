"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";
import { clearRouteNavigation, markLeavingNavigationFromLink } from "@/lib/client/route-url-sync";
import { getSidebarHideInitialDataPreference } from "@/lib/client/appPreferences";
import { isFirstUseGuideDismissedToday } from "@/lib/client/onboardingGuide";

// 新账簿没有账户时根路由会 307 到 /overview，所以自动进入向导必须同时认这两个入口。
function canAutoOpenGuide(pathname: string | null) {
  return pathname === "/" || pathname === "/overview";
}

export function FirstUseGuide({ children }: { children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const redirectedRef = useRef(false);

  // 首次使用直接进入独立向导页；用户点过「完成」当天不再打扰。
  useEffect(() => {
    if (!canAutoOpenGuide(pathname) || redirectedRef.current) return;
    if (getSidebarHideInitialDataPreference()) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/v1/onboarding/status", { cache: "no-store" });
        const data = await res.json() as { ok?: boolean; data?: { householdId?: string; shouldShowGuide?: boolean } };
        if (cancelled || !data.ok || !data.data?.shouldShowGuide || !data.data.householdId) return;
        if (isFirstUseGuideDismissedToday(data.data.householdId)) return;
        redirectedRef.current = true;
        router.replace("/guide");
      } catch {
        // Non-fatal: onboarding should never block the ledger workspace.
      }
    })();
    return () => { cancelled = true; };
  }, [pathname, router]);

  // The shell stays mounted across client-side route changes, so it is the right
  // place to record "we are leaving this pathname" before Next starts the
  // navigation. The old page (dashboard detail / fund / bill views) keeps
  // mirroring its view state into the address bar while /settings is compiling
  // in dev; one such history.replaceState cancels the navigation and bounces
  // the user back to the account view. See src/lib/client/route-url-sync.ts.
  useEffect(() => {
    const onCapture = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      if (!(event.target instanceof Element)) return;
      const anchor = event.target.closest("a[href]");
      if (!anchor) return;
      const href = anchor.getAttribute("href");
      if (!href || !href.startsWith("/") || href.startsWith("//")) return;
      // Downloads / API links do not navigate the app router.
      if (href.startsWith("/api/") || anchor.hasAttribute("download")) return;
      const target = anchor.getAttribute("target");
      if (target && target !== "_self") return;
      markLeavingNavigationFromLink(href);
    };
    document.addEventListener("click", onCapture, true);
    return () => document.removeEventListener("click", onCapture, true);
  }, []);

  useEffect(() => {
    clearRouteNavigation();
  }, [pathname]);

  return <>{children}</>;
}
