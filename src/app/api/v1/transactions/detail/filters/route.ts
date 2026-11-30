import { NextResponse } from "next/server";
import { getApiHouseholdScope } from "@/lib/server/api-auth";
import { saveDetailFilterState } from "@/lib/server/detail-filter-state";

/**
 * 保存明细表头筛选（第三层结果集条件）。
 *
 * 用户裁定 2026-11-29：筛选条件不写 URL，改由这里落库，RSC 首屏从库里读。
 * body: { scopeKey: string, display: { [column]: string[] }, server: { [key]: string[] } }
 * 两套都为空 = 清空这一作用域。
 */
export async function PUT(req: Request) {
  try {
    const ctx = await getApiHouseholdScope(req);
    const body = await req.json().catch(() => null) as Record<string, unknown> | null;
    if (!body) {
      return NextResponse.json({ ok: false, error: "无效的请求体" }, { status: 400 });
    }
    const scopeKey = String(body.scopeKey ?? "").trim();
    if (!scopeKey || scopeKey.length > 200) {
      return NextResponse.json({ ok: false, error: "缺少 scopeKey" }, { status: 400 });
    }
    await saveDetailFilterState(
      // 与 RSC 读取侧同一口径（`loadDetailFilterState(ctx.user?.id ?? "", …)`）：
      // 换成一个「shared」之类的假 id 会让保存进去的行永远读不到。
      ctx.user?.id ?? "",
      ctx.householdId,
      scopeKey,
      {
        display: (body.display ?? {}) as Record<string, string[]>,
        server: (body.server ?? {}) as Record<string, string[]>,
      },
    );
    return NextResponse.json({ ok: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : "保存筛选失败";
    return NextResponse.json({ ok: false, error: message }, { status: 401 });
  }
}
