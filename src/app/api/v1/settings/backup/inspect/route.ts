/**
 * 备份包体检 API
 *
 * 扫描备份位置，逐个解析备份包的容器类型、加密状态和账簿归属，并判断它
 * 能不能恢复到当前这套部署。自动备份配置指向 WebDAV / FTP / SMB 时，同一个
 * 接口也会去那边列目录、拉包头解析。
 *
 * 为什么需要：恢复侧只有两条路——「替换磁盘上的 SQLite 文件」和「逐行导入」。
 * PostgreSQL 部署拿到 sqlite 整库快照会直接失败，而界面上在此之前没有任何
 * 地方能看出「这个包我这儿用不了」，用户只能上传之后撞报错。
 *
 * 只读：不写文件、不改配置、不触发任何备份或恢复。
 */
import { NextResponse } from "next/server";

import { getCurrentUser, isAdmin } from "@/lib/server/auth";
import { inspectBackupSources, type BackupInspectScope } from "@/lib/server/backup-inspect";

export const runtime = "nodejs";

function parseScope(value: string | null): BackupInspectScope {
  return value === "local" || value === "remote" ? value : "all";
}

export async function GET(request: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json(
      { ok: false, code: "UNAUTHORIZED", error: "Sign in required." },
      { status: 401 },
    );
  }
  if (!isAdmin(user)) {
    return NextResponse.json(
      { ok: false, code: "ADMIN_REQUIRED", error: "Only administrators can inspect backups." },
      { status: 403 },
    );
  }

  const scope = parseScope(new URL(request.url).searchParams.get("target"));
  try {
    const result = await inspectBackupSources(scope);
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    return NextResponse.json(
      {
        ok: false,
        code: "INSPECT_FAILED",
        error: `体检失败：${error instanceof Error ? error.message : "未知错误"}`,
      },
      { status: 500 },
    );
  }
}
