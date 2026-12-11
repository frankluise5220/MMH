import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { Client } from "basic-ftp";
import { createClient, type FileStat } from "webdav";

type SmbClient = import("smb3-client").Client;
let smbModulePromise: Promise<typeof import("smb3-client")> | null = null;

/**
 * `smb3-client` is ESM-only (`exports` has an "import" condition but no
 * "require"). Next server chunks and tsx scripts are CommonJS, where a normal
 * `import()` is rewritten to `require()` and fails. A native dynamic import
 * keeps ESM resolution while `outputFileTracingIncludes` makes sure the
 * package is copied into the standalone image.
 */
function loadSmbClient(): Promise<typeof import("smb3-client")> {
  if (!smbModulePromise) {
    const nativeImport = new Function("specifier", "return import(specifier)") as (
      specifier: string,
    ) => Promise<typeof import("smb3-client")>;
    smbModulePromise = nativeImport("smb3-client");
  }
  return smbModulePromise;
}

/**
 * Where automatic backups are written.
 *
 * Local targets use the filesystem (the legacy path). Network targets connect
 * out from the app process (WebDAV / FTP / SMB), so a Docker deployment does
 * not need a host bind mount or host-side ACL changes: the user only enters an
 * address, a directory and credentials in the settings page.
 *
 * Clients are borrowed from MIT-licensed projects instead of hand-rolling
 * protocol code: perry-mitchell/webdav-client, patrickjuchli/basic-ftp and
 * euricojardim/smb3-client (pure TypeScript SMB3 over TCP/445, Node 20+).
 * smb3-client is 0.2.x / alpha, so SMB support is experimental.
 */
export type BackupDestination = "local" | "webdav" | "ftp" | "smb";

export type RemoteBackupSettings = {
  /** WebDAV: URL or host:port; FTP: host; SMB: host, smb://... or \\host\share */
  url: string;
  /** FTP control port (21) / SMB port (445); ignored for WebDAV */
  port: number;
  username: string;
  password: string;
  /** WebDAV path / FTP login-relative dir / SMB "share/subdir" (first part is the share) */
  directory: string;
  /** WebDAV: default to HTTPS when no scheme; FTP: FTPS; ignored for SMB */
  secure: boolean;
  /** SMB NTLM domain / workgroup; leave empty for local accounts */
  domain: string;
};

export const DEFAULT_REMOTE_BACKUP_SETTINGS: RemoteBackupSettings = {
  url: "",
  port: 21,
  username: "",
  password: "",
  directory: "",
  secure: true,
  domain: "",
};

export type DiskInfo = {
  freeBytes: number;
  totalBytes: number;
};

export type BackupFileInfo = {
  name: string;
  mtimeMs: number;
  /**
   * 文件大小。列目录时顺手拿到（各协议都有），供体检在下载前就判断
   * 「这个包太大不值当拉」，省掉一次几百 MB 的无效传输。
   * 拿不到时留空，不代表 0。
   */
  sizeBytes?: number;
};

/**
 * 体检要读整包字节才能判断容器类型/加密/账簿归属，但备份包动辄几百 MB。
 * 超过上限时抛这个错，让调用方把该文件降级成「只报元信息」，而不是
 * 让整页扫描失败——一个超大包不该拖垮整次体检。
 */
export class BackupFileTooLargeError extends Error {
  readonly sizeBytes: number | null;

  constructor(sizeBytes: number | null, maxBytes: number) {
    super(
      `文件${sizeBytes == null ? "大小未知" : ` ${sizeBytes} 字节`}，超过解析上限 ${maxBytes} 字节`,
    );
    this.name = "BackupFileTooLargeError";
    this.sizeBytes = sizeBytes;
  }
}

export type BackupTarget = {
  /** Human-readable location, also used in error messages. Never contains a password. */
  location: string;
  probe(): Promise<void>;
  write(fileName: string, bytes: Buffer): Promise<void>;
  list(): Promise<BackupFileInfo[]>;
  /**
   * 只读取回整包字节，供体检解析用。写侧的 write 只能正向，恢复流程不走这里。
   * 超过 maxBytes 抛 BackupFileTooLargeError（带可得的大小）。
   */
  read(fileName: string, maxBytes: number): Promise<Buffer>;
  remove(fileName: string): Promise<void>;
  disk(): Promise<DiskInfo | null>;
};

export type BackupTargetConfig = {
  destination: BackupDestination;
  path: string;
  remote: RemoteBackupSettings;
};

export type BackupPathFailureCode = "BACKUP_PATH_NOT_WRITABLE" | "BACKUP_PATH_NOT_PERSISTENT";

export type BackupPathFailure = Error & { code: BackupPathFailureCode; dir: string };

function backupPathFailureCode(error: unknown): BackupPathFailureCode {
  // `code` is also where Node puts errno strings ("EACCES", "ENOENT"), so only
  // the explicit non-persistent marker passes through.
  return (error as { code?: unknown } | null)?.code === "BACKUP_PATH_NOT_PERSISTENT"
    ? "BACKUP_PATH_NOT_PERSISTENT"
    : "BACKUP_PATH_NOT_WRITABLE";
}

/**
 * Filesystem / protocol errors carry the failing target only in their message.
 * Tagging them lets the settings page show a specific hint instead of a bare
 * `EACCES: mkdir ...` or an opaque FTP/WebDAV status line.
 */
export function asBackupPathFailure(dir: string, error: unknown): BackupPathFailure {
  // 在原错误上打标签，而不是 new Error(message) 再造一个：
  // 克隆会丢掉子类，而 BackupFileTooLargeError 的 sizeBytes 就是靠 instanceof
  // 读出来的——被克隆一次，体检就再也认不出「这只是太大」，只能报成读取失败。
  const failure =
    error instanceof Error
      ? (error as BackupPathFailure)
      : (new Error(String(error)) as BackupPathFailure);
  failure.code = backupPathFailureCode(error);
  failure.dir = dir;
  return failure;
}

async function guarded<T>(location: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw asBackupPathFailure(location, error);
  }
}

export function defaultAutoBackupDir(): string {
  const dataDir = process.env.MMH_DATA_DIR || path.join(process.cwd(), "data");
  return path.join(dataDir, "backups");
}

/** Data volume root that survives a container being recreated (`MMH_DATA_DIR`). */
export function persistentDataRoot(): string {
  const dataDir = process.env.MMH_DATA_DIR || path.join(process.cwd(), "data");
  return path.resolve(dataDir);
}

/**
 * True inside Docker / Podman. The container's own writable layer is thrown
 * away by every image update, so a local backup path that no mount backs is
 * silent data loss, not a permission problem — the user sees "saved" and
 * "backup finished" while the files are one `docker compose up` away from
 * disappearing.
 */
export function isRunningInContainer(): boolean {
  if (process.env.MMH_CONTAINER === "1") return true;
  try {
    return fs.existsSync("/.dockerenv") || fs.existsSync("/run/.containerenv");
  } catch {
    return false;
  }
}

/**
 * Filesystems inside a container that never persist: the writable overlay and
 * the kernel's synthetic filesystems. `tmpfs` also covers `/dev/shm`, so a
 * backup written there is equally lost on restart.
 */
const NON_PERSISTENT_FS = new Set([
  "overlay",
  "proc",
  "sysfs",
  "devpts",
  "devtmpfs",
  "tmpfs",
  "shm",
  "mqueue",
  "cgroup",
  "cgroup2",
  "securityfs",
  "debugfs",
  "tracefs",
  "pstore",
  "bpf",
  "nsfs",
  "configfs",
  "ramfs",
  "autofs",
  "fusectl",
  "fuse.lxcfs",
]);

/** `/proc/mounts` escapes space and friends as octal (`\040`). */
function decodeMountPath(raw: string): string {
  return raw.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
}

/** Directory mount points that survive a container recreation. */
function containerMountRoots(): string[] {
  let raw: string;
  try {
    raw = fs.readFileSync("/proc/mounts", "utf8");
  } catch {
    return [];
  }
  const roots: string[] = [];
  for (const line of raw.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3) continue;
    const mountPoint = decodeMountPath(parts[1] ?? "");
    const fsType = parts[2] ?? "";
    // "/" itself cannot count: in a container it *is* the writable layer.
    if (!mountPoint || mountPoint === "/") continue;
    if (NON_PERSISTENT_FS.has(fsType)) continue;
    if (/^\/(proc|sys|dev)(\/|$)/.test(mountPoint)) continue;
    try {
      if (!fs.statSync(mountPoint).isDirectory()) continue;
    } catch {
      continue;
    }
    roots.push(mountPoint);
  }
  return roots;
}

/** Directories whose contents outlive the container. */
export function persistentLocalRoots(): string[] {
  const roots = new Set<string>([persistentDataRoot()]);
  if (isRunningInContainer()) {
    for (const mountPoint of containerMountRoots()) roots.add(mountPoint);
  }
  return [...roots];
}

/**
 * Is `dir` safe to write backups into?
 *
 * Outside a container every disk on the machine persists, so the check is a
 * no-op there (desktop app, fnOS / SPK packages). Inside a container only the
 * data volume and explicit mounts qualify.
 */
export function isPersistentLocalPath(dir: string): boolean {
  if (!isRunningInContainer()) return true;
  const resolved = path.resolve(dir);
  return persistentLocalRoots().some((root) => {
    const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
    return resolved === root || resolved.startsWith(prefix);
  });
}

function nonPersistentPathError(dir: string): BackupPathFailure {
  const suggested = defaultAutoBackupDir();
  return Object.assign(
    new Error(
      `Backup directory is not inside a persistent volume: ${dir}. ` +
        `The container's writable layer is discarded when the container is recreated, so these files would be lost. ` +
        `Use the default directory (${suggested}) or switch the destination to SMB / FTP / WebDAV.`,
    ),
    { code: "BACKUP_PATH_NOT_PERSISTENT" as const, dir },
  );
}

/** Reject `..` and NUL in user-entered remote directories; keep leading `/`. */
export function normalizeRemoteDirectory(raw: string): string {
  const trimmed = String(raw ?? "").trim().replace(/\\/g, "/");
  if (!trimmed || trimmed.includes("\0")) return "";
  const parts = trimmed.split("/").filter((part) => part && part !== "." && part !== "..");
  if (parts.length === 0) return "";
  const joined = parts.join("/");
  return trimmed.startsWith("/") ? `/${joined}` : joined;
}

export function normalizeRemoteBackupSettings(raw: unknown): RemoteBackupSettings {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  let port = Number(obj.port ?? DEFAULT_REMOTE_BACKUP_SETTINGS.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) port = DEFAULT_REMOTE_BACKUP_SETTINGS.port;
  return {
    url: String(obj.url ?? "").trim(),
    port,
    username: String(obj.username ?? "").trim(),
    // A password may legitimately contain leading/trailing spaces: do not trim.
    password: typeof obj.password === "string" ? obj.password : "",
    directory: normalizeRemoteDirectory(String(obj.directory ?? "")),
    secure: obj.secure !== false,
    domain: String(obj.domain ?? "").trim(),
  };
}

function safeRemoteFileName(fileName: string): string {
  const base = path.posix.basename(String(fileName ?? ""));
  if (!base || base === "." || base === ".." || base.includes("\0")) {
    throw new Error(`invalid backup file name: ${fileName}`);
  }
  return base;
}

function nearestExistingDir(target: string): string {
  let current = path.resolve(target);
  for (let i = 0; i < 64; i++) {
    try {
      if (fs.statSync(current).isDirectory()) return current;
    } catch {
      // keep walking up
    }
    const parent = path.dirname(current);
    if (parent === current) return current;
    current = parent;
  }
  return current;
}

export async function getPathDiskInfo(target: string): Promise<DiskInfo | null> {
  try {
    const stats = await fs.promises.statfs(nearestExistingDir(target));
    return {
      freeBytes: Number(stats.bavail ?? stats.bfree) * Number(stats.bsize),
      totalBytes: Number(stats.blocks) * Number(stats.bsize),
    };
  } catch {
    return null;
  }
}

export function formatDiskBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

function safeUrlDisplay(raw: string, defaultProtocol: string): string {
  // UNC paths (\\host\share\dir) are common for SMB; normalise them so URL
  // parsing can still extract a host without ever echoing credentials.
  const value = String(raw ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+/, "");
  if (!value) return "?";
  try {
    const parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `${defaultProtocol}${value}`);
    parsed.username = "";
    parsed.password = "";
    return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return "?";
  }
}

export function describeBackupTarget(config: BackupTargetConfig): string {
  if (config.destination === "local") return config.path || defaultAutoBackupDir();
  const remote = config.remote;
  const dir = normalizeRemoteDirectory(remote.directory);
  const suffix = dir ? (dir.startsWith("/") ? dir : `/${dir}`) : "";
  const defaultProtocol = config.destination === "ftp" ? "ftp://" : config.destination === "smb" ? "smb://" : "https://";
  return `${config.destination.toUpperCase()} ${safeUrlDisplay(remote.url, defaultProtocol)}${suffix}`;
}

function localTarget(dir: string): BackupTarget {
  const location = dir || defaultAutoBackupDir();
  const assertPersistent = () => {
    if (!isPersistentLocalPath(location)) throw nonPersistentPathError(location);
  };
  return {
    location,
    probe: () =>
      guarded(location, async () => {
        assertPersistent();
        await fs.promises.mkdir(location, { recursive: true });
        const probeName = `.mmh-probe-${crypto.randomUUID()}.tmp`;
        await fs.promises.writeFile(path.join(location, probeName), Buffer.alloc(0), { mode: 0o600 });
        await fs.promises.rm(path.join(location, probeName), { force: true });
      }),
    write: (fileName, bytes) =>
      guarded(location, async () => {
        assertPersistent();
        await fs.promises.mkdir(location, { recursive: true });
        await fs.promises.writeFile(path.join(location, safeRemoteFileName(fileName)), bytes, { mode: 0o600 });
      }),
    list: () =>
      guarded(location, async () => {
        const entries = await fs.promises.readdir(location, { withFileTypes: true });
        const files: BackupFileInfo[] = [];
        for (const entry of entries) {
          if (!entry.isFile()) continue;
          try {
            const stat = await fs.promises.stat(path.join(location, entry.name));
            files.push({ name: entry.name, mtimeMs: stat.mtimeMs, sizeBytes: stat.size });
          } catch {
            files.push({ name: entry.name, mtimeMs: 0 });
          }
        }
        return files;
      }),
    read: (fileName, maxBytes) =>
      guarded(location, async () => {
        const fullPath = path.join(location, safeRemoteFileName(fileName));
        const stat = await fs.promises.stat(fullPath);
        if (stat.size > maxBytes) throw new BackupFileTooLargeError(stat.size, maxBytes);
        return fs.promises.readFile(fullPath);
      }),
    remove: (fileName) => guarded(location, () => fs.promises.rm(path.join(location, safeRemoteFileName(fileName)))),
    disk: () => getPathDiskInfo(location),
  };
}

function parseEndpoint(rawUrl: string, defaultProtocol: string, allowedProtocols: string[]): URL {
  const url = String(rawUrl ?? "").trim();
  if (!url) throw new Error("远程备份服务器地址不能为空");
  const parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `${defaultProtocol}${url}`);
  if (!allowedProtocols.includes(parsed.protocol)) throw new Error("远程备份服务器地址协议不支持");
  if (parsed.username || parsed.password) throw new Error("请把用户名和口令填在单独字段，不要写在地址里");
  return parsed;
}

function webDavTarget(remote: RemoteBackupSettings): BackupTarget {
  const parsed = parseEndpoint(remote.url, remote.secure ? "https://" : "http://", ["http:", "https:"]);
  const baseUrl = `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}${parsed.search}`;
  const client = createClient(baseUrl, {
    username: remote.username || undefined,
    password: remote.password || undefined,
  });
  const dir = normalizeRemoteDirectory(remote.directory);
  const dirPath = dir ? (dir.startsWith("/") ? dir : `/${dir}`) : "/";
  const location = `WebDAV ${baseUrl}${dirPath === "/" ? "/" : dirPath}`;
  const filePath = (fileName: string) => `${dirPath === "/" ? "" : dirPath}/${safeRemoteFileName(fileName)}`;
  const ensureDir = async () => {
    if (dirPath !== "/") await client.createDirectory(dirPath, { recursive: true });
  };

  return {
    location,
    probe: () =>
      guarded(location, async () => {
        await ensureDir();
        const probeName = filePath(`.mmh-probe-${crypto.randomUUID()}.tmp`);
        await client.putFileContents(probeName, Buffer.from("mmh"));
        await client.deleteFile(probeName);
      }),
    write: (fileName, bytes) =>
      guarded(location, async () => {
        await ensureDir();
        await client.putFileContents(filePath(fileName), bytes, { overwrite: true });
      }),
    list: () =>
      guarded(location, async () => {
        const items = (await client.getDirectoryContents(dirPath)) as FileStat[];
        return items
          .filter((item) => item.type === "file")
          .map((item) => ({
            name: item.basename,
            mtimeMs: Date.parse(item.lastmod) || 0,
            sizeBytes: Number(item.size ?? 0),
          }));
      }),
    read: (fileName, maxBytes) =>
      guarded(location, async () => {
        const target = filePath(fileName);
        // 先 stat 再拉内容：WebDAV 没有 Range 语义保证，硬拉一个 500MB 的包
        // 会把内存和带宽一起吃掉。
        const stat = (await client.stat(target)) as FileStat;
        const size = Number(stat.size ?? 0);
        if (size > maxBytes) throw new BackupFileTooLargeError(size, maxBytes);
        const data = (await client.getFileContents(target, { format: "binary" })) as
          | Buffer
          | ArrayBuffer
          | Uint8Array;
        return Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      }),
    remove: (fileName) => guarded(location, () => client.deleteFile(filePath(fileName))),
    disk: () => Promise.resolve(null),
  };
}

type FtpEndpoint = { host: string; port: number; secure: boolean };

function parseFtpEndpoint(remote: RemoteBackupSettings): FtpEndpoint {
  const raw = String(remote.url ?? "").trim();
  if (!raw) throw new Error("远程备份服务器地址不能为空");
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `ftp://${raw}`;
  const parsed = new URL(withScheme);
  if (parsed.username || parsed.password) throw new Error("请把用户名和口令填在单独字段，不要写在地址里");
  if (!parsed.hostname) throw new Error("远程备份服务器地址格式不正确");
  const port = remote.port || Number(parsed.port) || 21;
  return { host: parsed.hostname, port, secure: remote.secure };
}

function ftpTarget(remote: RemoteBackupSettings): BackupTarget {
  const endpoint = parseFtpEndpoint(remote);
  const dir = normalizeRemoteDirectory(remote.directory);
  const location = `FTP ${endpoint.host}:${endpoint.port}${dir ? (dir.startsWith("/") ? dir : `/${dir}`) : "/"}`;

  async function withFtp<T>(fn: (client: Client) => Promise<T>): Promise<T> {
    const client = new Client(30_000);
    try {
      await client.access({
        host: endpoint.host,
        port: endpoint.port,
        user: remote.username,
        password: remote.password,
        secure: endpoint.secure,
      });
      if (dir) await client.ensureDir(dir);
      return await fn(client);
    } finally {
      client.close();
    }
  }

  return {
    location,
    probe: () =>
      guarded(location, () =>
        withFtp(async (client) => {
          const probeName = `.mmh-probe-${crypto.randomUUID()}.tmp`;
          await client.uploadFrom(Readable.from([Buffer.from("mmh")]), probeName);
          await client.remove(probeName);
        }),
      ),
    write: (fileName, bytes) =>
      guarded(location, async () => {
        await withFtp((client) => client.uploadFrom(Readable.from([bytes]), safeRemoteFileName(fileName)));
      }),
    list: () =>
      guarded(location, () =>
        withFtp(async (client) => {
          const items = await client.list();
          return items
            .filter((item) => item.isFile)
            .map((item) => ({
              name: item.name,
              mtimeMs: item.modifiedAt instanceof Date ? item.modifiedAt.getTime() : 0,
              sizeBytes: item.size,
            }));
        }),
      ),
    read: (fileName, maxBytes) =>
      guarded(location, () =>
        withFtp(async (client) => {
          const name = safeRemoteFileName(fileName);
          // SIZE 不是所有 FTP 服务器都支持（老服务、部分 NAS 会直接 502）。
          // 拿不到就往下走，真正的闸门是下面按字节累计的那道。
          const size = await client.size(name).catch(() => null);
          if (size != null && size > maxBytes) {
            throw new BackupFileTooLargeError(size, maxBytes);
          }
          const chunks: Buffer[] = [];
          let total = 0;
          const sink = new Writable({
            write(chunk, _encoding, callback) {
              const buffer = Buffer.from(chunk as Buffer);
              total += buffer.length;
              if (total > maxBytes) {
                // 主动中断下载：已经超了还接着收，只会把内存吃光。
                chunks.length = 0;
                callback(new BackupFileTooLargeError(total, maxBytes));
                return;
              }
              chunks.push(buffer);
              callback();
            },
          });
          try {
            await client.downloadTo(sink, name);
          } catch (error) {
            // downloadTo 会把 sink 的错误包一层，原始类型藏在 cause 里。
            const cause = (error as { cause?: unknown } | null)?.cause;
            if (error instanceof BackupFileTooLargeError) throw error;
            if (cause instanceof BackupFileTooLargeError) throw cause;
            throw error;
          }
          return Buffer.concat(chunks);
        }),
      ),
    remove: (fileName) =>
      guarded(location, async () => {
        await withFtp((client) => client.remove(safeRemoteFileName(fileName)));
      }),
    disk: () => Promise.resolve(null),
  };
}

type SmbEndpoint = { host: string; port: number; directory: string };

function parseSmbEndpoint(remote: RemoteBackupSettings): SmbEndpoint {
  const raw = String(remote.url ?? "").trim();
  if (!raw) throw new Error("SMB 服务器地址不能为空");
  let host = "";
  let directory = normalizeRemoteDirectory(remote.directory);
  let urlPort = 445;
  if (raw.startsWith("\\\\")) {
    const parts = raw.replace(/\\/g, "/").split("/").filter(Boolean);
    host = parts.shift() ?? "";
    const rest = parts.join("/");
    if (rest) directory = normalizeRemoteDirectory(rest);
  } else {
    const parsed = new URL(/^smb:\/\//i.test(raw) ? raw : `smb://${raw}`);
    if (parsed.username || parsed.password) throw new Error("请把用户名和口令填在单独字段，不要写在地址里");
    host = parsed.hostname;
    urlPort = Number(parsed.port) || 445;
    if (parsed.pathname && parsed.pathname !== "/") {
      directory = normalizeRemoteDirectory(decodeURIComponent(parsed.pathname));
    }
  }
  // SMB paths are "share/subdir": a leading slash would make the first
  // segment empty and break tree connect.
  directory = directory.replace(/^\/+/, "");
  if (!host) throw new Error("SMB 服务器地址格式不正确");
  if (!directory) throw new Error("请填写 SMB 共享名/目录（如 FTP/mmh-test-backups）");
  // The shared settings object defaults `port` to 21 (FTP); do not silently
  // use that for SMB unless the user explicitly changed it.
  const configuredPort = remote.port > 0 && remote.port !== DEFAULT_REMOTE_BACKUP_SETTINGS.port ? remote.port : 0;
  return { host, port: configuredPort || urlPort, directory };
}

function smbTarget(remote: RemoteBackupSettings): BackupTarget {
  const endpoint = parseSmbEndpoint(remote);
  const dir = endpoint.directory;
  const location = `SMB \\\\${endpoint.host}\\${dir.replace(/\//g, "\\")}`;
  const filePath = (fileName: string) => `${dir}/${safeRemoteFileName(fileName)}`;

  async function ensureDir(client: SmbClient): Promise<void> {
    const parts = dir.split("/").filter(Boolean);
    let current = parts[0];
    for (const part of parts.slice(1)) {
      current += `/${part}`;
      try {
        await client.mkdir(current);
      } catch (error) {
        if ((error as { code?: string } | null)?.code !== "EEXIST") throw error;
      }
    }
  }

  async function withSmb<T>(fn: (client: SmbClient) => Promise<T>): Promise<T> {
    const { Client: SmbClientCtor } = await loadSmbClient();
    const client = new SmbClientCtor({
      host: endpoint.host,
      port: endpoint.port,
      domain: remote.domain || "",
      username: remote.username,
      password: remote.password,
      connectTimeout: 10_000,
      requestTimeout: 30_000,
      signing: "if-offered",
      encryption: "if-offered",
    });
    try {
      await client.connect();
      await ensureDir(client);
      return await fn(client);
    } finally {
      try {
        await client.close();
      } catch {
        // Never let a teardown error mask the original failure.
      }
    }
  }

  return {
    location,
    probe: () =>
      guarded(location, () =>
        withSmb(async (client) => {
          const probeName = filePath(`.mmh-probe-${crypto.randomUUID()}.tmp`);
          await client.writeFile(probeName, Buffer.from("mmh"));
          await client.rm(probeName);
        }),
      ),
    write: (fileName, bytes) => guarded(location, () => withSmb((client) => client.writeFile(filePath(fileName), bytes))),
    list: () =>
      guarded(location, () =>
        withSmb(async (client) => {
          const entries = await client.readdir(dir, { withFileTypes: true });
          const files: BackupFileInfo[] = [];
          for (const entry of entries) {
            if (!entry.isFile()) continue;
            try {
              const stat = await client.stat(`${dir}/${entry.name}`);
              files.push({
                name: entry.name,
                mtimeMs: stat.mtime instanceof Date ? stat.mtime.getTime() : 0,
                sizeBytes: Number(stat.size ?? 0),
              });
            } catch {
              files.push({ name: entry.name, mtimeMs: 0 });
            }
          }
          return files;
        }),
      ),
    read: (fileName, maxBytes) =>
      guarded(location, () =>
        withSmb(async (client) => {
          const target = filePath(fileName);
          const stat = await client.stat(target);
          const size = Number(stat.size ?? 0);
          if (size > maxBytes) throw new BackupFileTooLargeError(size, maxBytes);
          return Buffer.from(await client.readFile(target));
        }),
      ),
    remove: (fileName) => guarded(location, () => withSmb((client) => client.rm(filePath(fileName)))),
    disk: () => Promise.resolve(null),
  };
}

export function createBackupTarget(config: BackupTargetConfig): BackupTarget {
  switch (config.destination) {
    case "webdav":
      return webDavTarget(config.remote);
    case "ftp":
      return ftpTarget(config.remote);
    case "smb":
      return smbTarget(config.remote);
    default:
      return localTarget(config.path);
  }
}
