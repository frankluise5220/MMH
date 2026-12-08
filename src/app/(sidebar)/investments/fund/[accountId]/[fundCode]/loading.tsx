import { MobileRouteSkeleton } from "@/components/mobile/MobileRouteSkeleton";

/**
 * 基金详情页的骨架屏。这个页面是移动端专属入口（桌面走 /funds 工作台），
 * 所以不按设备分流，直接给移动端卡片骨架。
 *
 * 骨架的曲线占位高度与真实图表一致（h-52），recharts chunk 到位时不跳动。
 */
export default function MobileFundDetailLoading() {
  return <MobileRouteSkeleton variant="fundDetail" />;
}
