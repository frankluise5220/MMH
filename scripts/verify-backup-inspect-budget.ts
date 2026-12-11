/**
 * 远程备份体检的读取预算：一次「体检」到底会从远程拉多少东西。
 *
 * 体检要读整包字节才能判断容器/加密/账簿归属，而保留策略可能攒着几十个包。
 * 在 WebDAV/FTP/SMB 上是慢，在对象存储上还是真金白银的 GET 费用——所以远程
 * 加了两个闸门：最近 10 个、总读取 192MB。这个脚本用假目标验证闸门真的关上了：
 *
 *   1. 远程：30 个包只深解析最近 10 个，剩下 20 个照样列出来（名字/大小/时间），
 *      并标注「只列了文件信息」——列不出来等于骗人；
 *   2. 顺序：被解析的是 mtime 最新的那 10 个，不是列表顺序；
 *   3. 预算：一个大包吃掉预算后，后面的包不再下载，但仍在结果里；
 *   4. 大小未知（老目标不返回 sizeBytes）：不因预算判空，回退到单包 64MB 上限；
 *   5. 本地：没有传输成本，29 个包就该解析 29 个，闸门不能误伤本地。
 *
 * 用法：`npm run check:backup-inspect`（已接入 npm run check:backup）。
 */
import assert from "node:assert/strict";

import { encodeBackupPackage } from "@/lib/server/backup-package";
import {
  BackupFileTooLargeError,
  asBackupPathFailure,
  type BackupFileInfo,
  type BackupTarget,
} from "@/lib/server/backup-target";

const log = (message: string) => console.log(`[backup-inspect] ${message}`);
const KiB = 1024;
const MiB = 1024 * KiB;

type FakeEntry = {
  name: string;
  mtimeMs: number;
  sizeBytes?: number;
  /** true 表示 read 直接抛「超过解析上限」，模拟大包被单包闸门拦下。 */
  tooLarge?: boolean;
};

/** 造一个能过编码器的合法小包，内容是体检认得的最小 payload。 */
function samplePackage(): Buffer {
  return encodeBackupPackage({
    app: "MMH",
    formatVersion: 1,
    exportedAt: "2026-01-01T00:00:00.000Z",
    scope: { householdName: "测试账簿", backupScope: "household" },
    data: {},
  });
}

/** 假目标：只实现体检用得到的 list/read，其余方法调用即报错。 */
function makeTarget(entries: FakeEntry[], reads: string[]): BackupTarget {
  const bytes = samplePackage();
  return {
    location: "fake://target",
    probe: async () => {},
    write: async () => {
      throw new Error("体检不应写文件");
    },
    list: async (): Promise<BackupFileInfo[]> =>
      entries.map(({ name, mtimeMs, sizeBytes }) => ({ name, mtimeMs, sizeBytes })),
    read: async (fileName: string, maxBytes: number): Promise<Buffer> => {
      reads.push(fileName);
      const entry = entries.find((item) => item.name === fileName);
      if (!entry) throw new Error(`没有这个文件：${fileName}`);
      if (entry.tooLarge) {
        throw new BackupFileTooLargeError(entry.sizeBytes ?? null, maxBytes);
      }
      return bytes;
    },
    remove: async () => {
      throw new Error("体检不应删文件");
    },
    disk: async () => null,
  };
}

/** 生成 n 个包，mtime 越大越新（第 0 个最新）。 */
function makeEntries(n: number, sizeBytes?: number): FakeEntry[] {
  return Array.from({ length: n }, (_, index) => ({
    name: `mmh-backup-${String(n - index).padStart(3, "0")}.mmhbackup`,
    mtimeMs: Date.UTC(2026, 0, 1) + (n - index) * 60_000,
    sizeBytes,
  }));
}

async function main() {
  // 体检逻辑本身不碰数据库，但 import 链会经 auto-backup 摸到 Prisma client 的
  // 模块初始化，没 DATABASE_URL 就直接抛。这里只是给客户端一个能初始化的占位值，
  // 一遍 SQL 都不会发出去（驱动适配器按 URL 前缀选，所以必须和 prisma schema
  // 的 provider 对上；跑 sqlite 模式时自己 export 一个 file: URL）。
  process.env.DATABASE_URL ||= "postgresql://mmh:mmh@127.0.0.1:5432/mmh_check";
  const { MAX_INSPECT_BYTES, inspectTarget } = await import("@/lib/server/backup-inspect");

  // 1 + 2：远程只深解析最近 10 个
  {
    const entries = makeEntries(30, 12 * KiB);
    const reads: string[] = [];
    const source = await inspectTarget(makeTarget(entries, reads), "remote", "webdav");
    assert.equal(source.ok, true);
    assert.equal(source.files.length, 30, "30 个包都要出现在结果里");
    assert.equal(reads.length, 10, `远程只该下载 10 个包，实际下了 ${reads.length} 个`);
    assert.equal(
      source.files.filter((file) => file.parsed).length,
      10,
      "被下载的 10 个都应该解析成功",
    );
    assert.deepEqual(
      reads,
      [...entries]
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, 10)
        .map((entry) => entry.name),
      "被解析的必须是 mtime 最新的 10 个",
    );
    const shallow = source.files.filter((file) => !file.parsed);
    assert.equal(shallow.length, 20);
    assert.ok(
      shallow.every((file) => file.reason.includes("只列了文件信息")),
      "没解析的包要说明原因，不能静悄悄留空",
    );
    assert.ok(
      shallow.every((file) => file.sizeBytes === 12 * KiB),
      "没解析的包也要带上 list 拿到的大小",
    );
    assert.equal(source.totalBytes, 30 * 12 * KiB, "totalBytes 要把未解析的包算进去");
    assert.equal(source.unparsedCount, 20);
    log(`远程 30 个包 → 下载 ${reads.length} 个，列全 ${source.files.length} 个`);
  }

  // 3：预算被大包吃掉后，后面的包不再下载
  {
    const entries: FakeEntry[] = [
      { name: "big-new.mmhbackup", mtimeMs: 3_000, sizeBytes: 150 * MiB, tooLarge: true },
      { name: "next.mmhbackup", mtimeMs: 2_000, sizeBytes: 150 * MiB },
      { name: "last.mmhbackup", mtimeMs: 1_000, sizeBytes: 50 * MiB },
    ];
    const reads: string[] = [];
    const source = await inspectTarget(makeTarget(entries, reads), "remote", "webdav");
    assert.equal(reads.length, 1, "预算用完后不该再下载");
    assert.equal(reads[0], "big-new.mmhbackup");
    assert.equal(source.files.length, 3, "被预算拦下的包仍要列出来");
    const [big, next, last] = source.files;
    assert.equal(big.sizeBytes, 150 * MiB);
    assert.ok(big.reason.includes("超过"), "大包要说明是单包上限拦下的");
    assert.ok(next.reason.includes("预算"), "预算不足的包要说明是预算拦下的");
    assert.ok(last.reason.includes("预算"));
    assert.equal(source.unparsedCount, 3);
    log("大包吃掉预算后停止下载，其余包降级为文件信息");
  }

  // 4：大小未知的老目标，不该被预算判空
  {
    const entries = makeEntries(5);
    const reads: string[] = [];
    const source = await inspectTarget(makeTarget(entries, reads), "remote", "ftp");
    assert.equal(reads.length, 5, "大小未知时回退到单包上限，5 个小包都该读");
    assert.equal(source.files.filter((file) => file.parsed).length, 5);
    assert.ok(MAX_INSPECT_BYTES > 0);
    log("sizeBytes 缺失时不误伤，回退到单包上限");
  }

  // 5：本地不受闸门约束
  {
    const entries = makeEntries(29, 12 * KiB);
    const reads: string[] = [];
    const source = await inspectTarget(makeTarget(entries, reads), "local", "local");
    assert.equal(reads.length, 29, "本地没有传输成本，不该有 10 个的上限");
    assert.equal(source.files.filter((file) => file.parsed).length, 29);
    log("本地 29 个包全部解析，闸门只管远程");
  }

  // 6：错误打标签不能把「太大」这个类型抹掉
  {
    const original = new BackupFileTooLargeError(150 * MiB, MAX_INSPECT_BYTES);
    const wrapped = asBackupPathFailure("fake://target", original);
    assert.ok(
      wrapped instanceof BackupFileTooLargeError,
      "guarded() 打标签要保留原错误类型，否则体检认不出「只是太大」",
    );
    assert.equal(wrapped.sizeBytes, 150 * MiB);
    assert.equal(wrapped.dir, "fake://target");
    assert.equal(wrapped.code, "BACKUP_PATH_NOT_WRITABLE");
    log("错误打标签保留类型：TooLarge 仍是 TooLarge");
  }

  log("OK：远程体检的读取闸门符合预期");
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
