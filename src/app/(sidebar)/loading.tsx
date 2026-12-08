import { getDeviceKind } from "@/lib/server/device-kind";
import { MobileRouteSkeleton } from "@/components/mobile/MobileRouteSkeleton";

/**
 * (sidebar) 段的通用骨架屏。跨路径导航（底部导航切 tab）时 Next 用它兜底。
 *
 * 按设备形态分流：桌面保留原来的「宽表头 + 表格行」骨架；手机换成卡片骨架，
 * 否则骨架与真实布局差太远，骨架消失瞬间整页会跳一下。
 *
 * `loading.js` 默认是 Server Component，可以 await —— 但它只在**目标段**还在流式渲染时
 * 显示；如果 `(sidebar)/layout.tsx` 自身阻塞（它是 force-dynamic 且 await cookies()），
 * 按 Next 文档这条 fallback 不会生效（见 node_modules/next/dist/docs/.../loading.md
 * 「If the layout accesses uncached or runtime data, loading.js will not show a fallback」）。
 * 真正保证移动端即时反馈的是 `MobileNavigation` 上的 pending 态（见该文件）。
 */
export default async function Loading() {
  const deviceKind = await getDeviceKind();
  if (deviceKind === "mobile") return <MobileRouteSkeleton variant="overview" />;
  return (
    <div className="flex-1 min-h-0 flex flex-col p-4 md:p-5 animate-pulse">
      {/* Header bar skeleton */}
      <div className="flex h-14 items-center justify-between px-4 md:px-5 mb-4">
        <div className="flex items-center gap-3">
          <div className="h-5 w-32 bg-slate-100 rounded" />
          <div className="h-5 w-24 bg-slate-50 rounded" />
        </div>
        <div className="flex items-center gap-2">
          <div className="h-8 w-16 bg-slate-100 rounded-lg" />
        </div>
      </div>

      {/* Content area skeleton */}
      <div className="panel-surface flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-slate-100">
        <div className="panel-header shrink-0 px-4 py-3 border-b border-slate-100">
          <div className="flex items-center gap-3">
            <div className="h-4 w-20 bg-slate-100 rounded" />
            <div className="h-4 w-32 bg-slate-50 rounded" />
          </div>
        </div>
        <div className="flex-1 p-4 space-y-3">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="flex items-center gap-4">
              <div className="h-3 w-24 bg-slate-50 rounded" />
              <div className="h-3 w-20 bg-slate-50 rounded" />
              <div className="h-3 flex-1 bg-slate-50 rounded" />
              <div className="h-3 w-16 bg-slate-50 rounded" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
