import { redirect } from "next/navigation";

import { InvestmentsAccountsView } from "@/components/investments/InvestmentsAccountsView";
import { getDeviceKind } from "@/lib/server/device-kind";

export const dynamic = "force-dynamic";

export default async function OtherPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  // 「其他」页只在移动端投资 tab 里提供；PC web 侧栏已无入口，直接访问也一并挡掉。
  if ((await getDeviceKind()) !== "mobile") redirect("/investments");
  return <InvestmentsAccountsView searchParams={searchParams} scope="other" />;
}
