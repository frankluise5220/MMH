import { Sidebar } from "@/components/layout/Sidebar";
import { AIPanel } from "@/components/layout/AIPanel";
import { BackgroundTaskStatusBar } from "@/components/BackgroundTaskStatusBar";
import { EntryConversionFallbackWatcher } from "@/components/EntryConversionFallbackWatcher";
import { FirstUseGuide } from "@/components/FirstUseGuide";
import { StatementMailAutoImportHost } from "@/components/StatementMailAutoImportHost";
import { MobileNavigation } from "@/components/layout/MobileNavigation";
import { MobilePullToRefresh } from "@/components/layout/MobilePullToRefresh";
import { MobileRouteSkeleton } from "@/components/mobile/MobileRouteSkeleton";
import { ViewSwitchOverlay } from "@/components/ViewSwitchOverlay";
import { getCurrentUser } from "@/lib/server/auth";
import { getDeviceKind } from "@/lib/server/device-kind";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { Suspense } from "react";

export const dynamic = "force-dynamic";

export default async function SidebarLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const currentUser = await getCurrentUser();
  if (!currentUser) redirect("/login");
  const cookieStore = await cookies();
  const aiPanelCollapsed = (() => {
    const value = cookieStore.get("mmh_ai_panel_collapsed")?.value;
    return value === "1" || value === "true";
  })();
  const sidebarCollapsed = cookieStore.get("sidebar_collapsed")?.value === "true";
  // 外壳形态跟设备走，不跟窗口宽度走：手机上永远是「底部导航 + 全屏内容」，
  // 桌面浏览器把窗口拉窄也还是「侧边栏 + 内容」，不会突然换成移动版。
  const deviceKind = await getDeviceKind();
  const isMobileDevice = deviceKind === "mobile";

  return (
    <div className="flex h-dvh overflow-x-hidden overflow-y-hidden" data-device={deviceKind}>
      <BackgroundTaskStatusBar />
      {/* 「转换」兜底：编辑窗里也能发起转换，而它可能挂在没有明细 Provider 的页面上
          （报表、计划投资等）。明细页自己的 Watcher 会先认领并负责提示，这里只补漏。 */}
      <EntryConversionFallbackWatcher />
      {/* 邮箱账单「下期自动导入」：通知栏点「打开导入」后在这里弹导入预览。 */}
      <StatementMailAutoImportHost />
      {/* 两层判断各管一件事：`isMobileDevice` 决定「有没有侧边栏这种形态」，
          `md:block` 只决定「这么窄的窗口还塞不塞得下 288px 侧边栏」。
          桌面浏览器把窗口拉到 390px 时侧边栏让位，但内容仍是桌面 panel/表格，
          不会因为变窄就换成手机的卡片列表。 */}
      {isMobileDevice ? null : (
        <div className="hidden h-dvh shrink-0 md:block">
          <Suspense
            fallback={
              <div
                className={
                  sidebarCollapsed
                    ? "h-dvh w-14 shrink-0 border-r border-foreground/5 bg-background"
                    : "h-dvh w-72 shrink-0 border-r border-foreground/5 bg-background"
                }
              />
            }
          >
            <Sidebar />
          </Suspense>
        </div>
      )}
      <main
        className={
          isMobileDevice
            ? "relative flex h-dvh min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-hidden bg-background pb-[calc(5.75rem+env(safe-area-inset-bottom))] pt-[env(safe-area-inset-top)]"
            : "relative flex h-dvh min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-hidden bg-background"
        }
      >
        {/* `{children}` 必须自己套一层 Suspense：本 layout 是 force-dynamic 且 await 了
            cookies()/getDeviceKind()/getCurrentUser()，按 Next 文档「Navigation blocks until
            the layout finishes rendering」—— 没有这层边界时 (sidebar)/loading.tsx 的骨架
            根本不会显示，跨路径导航会一直停在旧页面（见 loading.md 的 Good to know）。
            fallback 只在移动端给卡片骨架：桌面端侧边栏/AIPanel 已各自有 Suspense，
            再叠一层整页骨架反而会盖住已经渲染好的外壳。 */}
        <Suspense fallback={isMobileDevice ? <MobileRouteSkeleton variant="overview" /> : null}>
          <FirstUseGuide>{children}</FirstUseGuide>
        </Suspense>
        {/* 切账户 / 切视图是「同路由只换 query」的软导航，没有 loading.tsx 兜底：
            旧页面会一直挂到新数据回来。盖一层内容区遮罩，别让旧视图的加载文案
            被当成新视图的数字。 */}
        <ViewSwitchOverlay />
      </main>
      {isMobileDevice ? null : (
        <div className="hidden h-dvh shrink-0 xl:block">
          <AIPanel initialCollapsed={aiPanelCollapsed} />
        </div>
      )}
      {isMobileDevice ? (
        <Suspense fallback={null}>
          <MobilePullToRefresh />
          <MobileNavigation />
        </Suspense>
      ) : null}
    </div>
  );
}
