"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { CheckCircle2, Download, ExternalLink, Loader2, RefreshCw, XCircle } from "lucide-react";
import {
  APP_PREFS_EVENT,
  getTimeZonePreference,
  type DisplayLanguage,
} from "@/lib/client/appPreferences";
import {
  getDesktopBridge,
  type DesktopUpdateStatus,
  type MmhDesktopBridge,
} from "@/lib/client/desktop-bridge";
import { clearCachedUpdateNotice } from "@/lib/client/update-notice";
import { useI18n } from "@/lib/i18n";
import { RELEASE_HISTORY } from "@/lib/release-notes-history";

type VersionInfo = {
  ok: boolean;
  deploymentTarget?: "docker" | "fnos" | "synology" | "windows" | "standalone";
  isDocker?: boolean;
  isFnos?: boolean;
  isSynology?: boolean;
  isWindows?: boolean;
  updaterEnabled?: boolean;
  updateMode?: "git" | "fnos" | "synology" | "desktop";
  versionSource?: "git" | "env";
  localVersion: string;
  localCommit: string;
  localCommitMsg: string;
  localCommitDate: string;
  githubUrl?: string;
  githubCommit?: string;
  githubCommitMsg?: string;
  githubCommitDate?: string;
  githubCanCheck?: boolean;
  githubFetchError?: string;
  remoteName?: string;
  remoteBranch?: string;
  remoteUrl?: string;
  remoteVersion?: string;
  remoteCommit: string;
  remoteCommitMsg: string;
  remoteCommitDate?: string;
  needsUpdate: boolean;
  canCheckUpdate?: boolean;
  imageSourceConfig?: ImageSourceConfig | null;
  localReleaseNotes?: string;
  localReleaseNotesI18n?: Partial<Record<DisplayLanguage, string>>;
  fetchError?: string;
  error?: string;
};

type StepStatus = "pending" | "running" | "completed" | "failed";

type StepState = {
  key: string;
  label: string;
  status: StepStatus;
  output: string;
};

type ImageSourceConfig = {
  source: string;
  appImage: string;
  updaterImage: string;
  customAppImage: string;
  customUpdaterImage: string;
  options: Array<{ value: string; label: string; appImage?: string; updaterImage?: string }>;
};

type ImageSourceDraft = {
  source: string;
  customAppImage: string;
  customUpdaterImage: string;
};

type ImageSpeedResult = {
  source: string;
  image?: string;
  ok: boolean;
  ms?: number;
  version?: {
    digest?: string;
    digestShort?: string;
    revision?: string;
    commit?: string;
    created?: string;
    message?: string;
    version?: string;
  };
  error?: string;
};

// Step keys are matched against the step names emitted by the update API (data, not UI copy).
const UPDATE_STEPS = ["拉取代码", "安装依赖", "生成 Prisma Client", "同步数据库", "构建项目"];
const DOCKER_UPDATE_STEPS = ["更新前快照", "同步部署文件", "检测镜像源", "拉取应用镜像", "重启服务"];

function updateStepLabel(key: string, t: (key: string) => string) {
  switch (key) {
    case "拉取代码": return t("settings.systemUpdate.step.pullCode");
    case "安装依赖": return t("settings.systemUpdate.step.installDeps");
    case "生成 Prisma Client": return t("settings.systemUpdate.step.generatePrisma");
    case "同步数据库": return t("settings.systemUpdate.step.syncDb");
    case "构建项目": return t("settings.systemUpdate.step.build");
    case "更新前快照": return t("settings.systemUpdate.step.takeSnapshot");
    case "同步部署文件": return t("settings.systemUpdate.step.syncFiles");
    case "检测镜像源": return t("settings.systemUpdate.step.detectMirror");
    case "拉取应用镜像": return t("settings.systemUpdate.step.pullImage");
    case "重启服务": return t("settings.systemUpdate.step.restartService");
    default: return key;
  }
}
const FIXED_IMAGE_SOURCE_OPTIONS = [
  { value: "auto", label: "", appImage: "", updaterImage: "" },
  { value: "ghcr", label: "GHCR", appImage: "ghcr.io/frankluise5220/mmh:latest", updaterImage: "ghcr.io/frankluise5220/mmh-updater:latest" },
  { value: "dockerproxy", label: "dockerproxy", appImage: "ghcr.dockerproxy.net/frankluise5220/mmh:latest", updaterImage: "ghcr.dockerproxy.net/frankluise5220/mmh-updater:latest" },
  { value: "nju", label: "NJU", appImage: "ghcr.nju.edu.cn/frankluise5220/mmh:latest", updaterImage: "ghcr.nju.edu.cn/frankluise5220/mmh-updater:latest" },
  { value: "daocloud", label: "DaoCloud", appImage: "ghcr.m.daocloud.io/frankluise5220/mmh:latest", updaterImage: "ghcr.m.daocloud.io/frankluise5220/mmh-updater:latest" },
  { value: "fnvps", label: "FN VPS", appImage: "fnapp.floatingice.win:5000/frankluise5220/mmh:latest", updaterImage: "fnapp.floatingice.win:5000/frankluise5220/mmh-updater:latest" },
];

function formatVersionDate(value: string | undefined, timeZone: string) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const options: Intl.DateTimeFormatOptions = {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  };
  options.timeZone = timeZone;
  return new Intl.DateTimeFormat("zh-CN", options).format(date).replace(/\//g, "-");
}

function cleanVersionPart(value: string | undefined) {
  const text = String(value ?? "").trim();
  return text && text !== "unknown" ? text : "";
}

function formatVersionLine(
  version: string | undefined,
  commit: string | undefined,
  date: string | undefined,
  timeZone: string,
) {
  const head = [
    cleanVersionPart(version),
    cleanVersionPart(commit),
  ].filter(Boolean).join(" ");
  return [head, formatVersionDate(date, timeZone)].filter(Boolean).join(" · ");
}

/**
 * 写剪贴板。`navigator.clipboard` 只在安全上下文（https / localhost）里存在，
 * 而 NAS 用户大多用 http://192.168.x.x:port 打开，那里它是 undefined，
 * 直接调用只会抛错并被 catch 吞掉——「复制日志」按钮于是毫无反应。
 * 所以这里退回到 execCommand，非安全上下文里它仍然有效。
 */
async function writeClipboard(text: string) {
  if (typeof navigator !== "undefined" && window.isSecureContext && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 权限被拒或用户手势已失效，继续走兜底。
    }
  }
  if (typeof document === "undefined") return false;
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.top = "-1000px";
  area.style.opacity = "0";
  document.body.appendChild(area);
  const selection = document.getSelection();
  const previousRange = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
  let ok = false;
  try {
    area.select();
    area.setSelectionRange(0, text.length);
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  } finally {
    document.body.removeChild(area);
    if (selection && previousRange) {
      selection.removeAllRanges();
      selection.addRange(previousRange);
    }
  }
  return ok;
}

function formatImageVersion(result: ImageSpeedResult | undefined, timeZone: string, t: (key: string) => string) {
  if (!result) return "";
  if (!result.ok) return result.error || t("settings.systemUpdate.failed");
  const version = result.version?.version || "";
  const commit = result.version?.commit || "";
  const digest = result.version?.digestShort || "";
  const date = formatVersionDate(result.version?.created, timeZone);
  const versionAndCommit = [version, commit].filter(Boolean).join(" ");
  if (versionAndCommit && date) return `${versionAndCommit} · ${date}`;
  if (versionAndCommit) return versionAndCommit;
  if (digest) return `digest ${digest}`;
  return t("settings.systemUpdate.versionUnread");
}

function imageSourceOptionLabel(option: { value: string; label: string }, t: (key: string) => string) {
  return option.value === "auto" ? t("settings.systemUpdate.autoSelect") : option.label;
}

function stripMarkdownEmphasis(value: string) {
  return value.replace(/^\*\*(.+)\*\*$/, "$1").trim();
}

function ReleaseNotesText({ value }: { value: string }) {
  const blocks = value
    .split(/\r?\n/)
    .map((line) => line.trimEnd());

  return (
    <div className="min-w-0 space-y-2 text-slate-700">
      {blocks.map((line, index) => {
        const key = `${index}-${line}`;
        const trimmed = line.trim();
        if (!trimmed) return <div key={key} className="h-1" aria-hidden="true" />;

        const heading = trimmed.match(/^(#{2,4})\s+(.+)$/);
        if (heading) {
          const level = heading[1].length;
          return (
            <div
              key={key}
              className={`${level === 2 ? "pt-1 text-sm" : "text-xs"} font-semibold text-slate-900`}
            >
              {stripMarkdownEmphasis(heading[2])}
            </div>
          );
        }

        if (trimmed.startsWith(">")) {
          return (
            <div key={key} className="border-l-2 border-blue-200 pl-3 text-xs leading-5 text-slate-600">
              {stripMarkdownEmphasis(trimmed.replace(/^>\s*/, ""))}
            </div>
          );
        }

        const bullet = trimmed.match(/^-\s+(.+)$/);
        if (bullet) {
          return (
            <div key={key} className="flex min-w-0 gap-2 text-xs leading-5 text-slate-700">
              <span className="mt-2 h-1 w-1 shrink-0 rounded-full bg-slate-400" />
              <span className="min-w-0 break-words">{stripMarkdownEmphasis(bullet[1])}</span>
            </div>
          );
        }

        return <div key={key} className="break-words text-xs leading-5 text-slate-700">{stripMarkdownEmphasis(trimmed)}</div>;
      })}
    </div>
  );
}

/**
 * 「历史更新」页签：把各版本说明整段搬到这里，版本信息页只留版本号与查询入口。
 *
 * 数据来自 `src/lib/release-notes-history.ts`（构建期由 `scripts/gen-release-history.cjs`
 * 从各 git tag 的 package.json 生成），不联网、不受 GitHub API 限流影响。
 * 当前版本用 `currentVersion` 打标记，方便升级后一眼看到自己停在哪。
 */
function ReleaseHistoryPanel({ currentVersion }: { currentVersion?: string }) {
  const { t, language } = useI18n();
  const noteKey: "zh-CN" | "en-US" = language === "en-US" ? "en-US" : "zh-CN";
  const current = String(currentVersion || "").trim();

  if (RELEASE_HISTORY.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-slate-200 bg-slate-50/80 px-4 py-6 text-center text-sm text-slate-500">
        {t("settings.systemUpdate.history.empty")}
      </div>
    );
  }

  return (
    <section className="rounded-lg border border-slate-200 bg-white p-4">
      <div className="divide-y divide-slate-100">
        {RELEASE_HISTORY.map((entry) => {
          const body = entry.notes[noteKey] || entry.notes["zh-CN"] || "";
          return (
            <article key={entry.version} className="py-4 first:pt-0 last:pb-0">
              <header className="mb-2 flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold text-slate-900">v{entry.version}</span>
                {entry.version === current ? (
                  <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[11px] font-medium text-emerald-700">
                    {t("settings.systemUpdate.history.current")}
                  </span>
                ) : null}
                {entry.date ? <span className="text-xs text-slate-400">{entry.date}</span> : null}
              </header>
              {body ? (
                <ReleaseNotesText value={body} />
              ) : (
                <div className="text-xs text-slate-400">{t("settings.systemUpdate.history.empty")}</div>
              )}
            </article>
          );
        })}
      </div>
    </section>
  );
}

// 用户经常把文档里的占位符连尖括号一起粘进来（`repo/mmh:<0.1.87>`）：那个地址在
// registry 里并不存在，只会在「检查更新」里表现成"镜像版本检查失败"，从现象很难
// 联想到是输入多打了两个字符。镜像引用本身不含空白和尖括号，所以直接清掉。
function normalizeImageRef(value: string) {
  return value.replace(/[<>\s]/g, "").trim();
}

// The updater image lives in the same registry as the app image with the repo
// name `mmh-updater`, so the custom source only needs the app image address.
function deriveUpdaterImage(appImage: string) {
  const value = normalizeImageRef(appImage);
  if (!value) return "";
  return value.replace(/\/(mmh)(?=[:@]|$)/, "/mmh-updater");
}

export default function SystemUpdatePage() {
  const { t } = useI18n();
  // 两个页签：「版本信息」只放版本号与查询/升级入口，「历史更新」放各版本说明正文。
  const [activeTab, setActiveTab] = useState<"version" | "history">("version");
  const [versionInfo, setVersionInfo] = useState<VersionInfo | null>(null);
  const [loadingVersion, setLoadingVersion] = useState(true);
  const [updating, setUpdating] = useState(false);
  const [steps, setSteps] = useState<StepState[]>([]);
  const [updateDone, setUpdateDone] = useState(false);
  const [updateOk, setUpdateOk] = useState(false);
  const [updateError, setUpdateError] = useState("");
  // Docker updates are executed by the host updater; the console panel mirrors
  // its full log (commands included) so the page shows what actually ran
  // instead of only a step label.
  const [consoleLines, setConsoleLines] = useState<string[]>([]);
  const [imageSourceDraft, setImageSourceDraft] = useState<ImageSourceDraft>({
    source: "auto",
    customAppImage: "",
    customUpdaterImage: "",
  });
  const [savingImageSource, setSavingImageSource] = useState(false);
  const [imageSourceMessage, setImageSourceMessage] = useState("");
  // Synchronous guard so rapid row clicks cannot start overlapping saves.
  const imageSourceSaveInFlightRef = useRef(false);
  const customImageSourceIncomplete = imageSourceDraft.source === "custom"
    && !imageSourceDraft.customAppImage.trim();
  const [testingImageSource, setTestingImageSource] = useState(false);
  const [imageSpeedResults, setImageSpeedResults] = useState<Record<string, ImageSpeedResult>>({});
  const [timeZone, setTimeZone] = useState("Asia/Shanghai");

  // Windows 桌面版自更新（Electron）。这条通道和下面的 git / 镜像更新完全独立：
  // 页面只发指令（检查 / 下载 / 重启），实际下载由主进程的更新窗口负责。
  const [bridge, setBridge] = useState<MmhDesktopBridge | null>(null);
  const [desktopVersion, setDesktopVersion] = useState("");
  const [desktopPhase, setDesktopPhase] = useState<
    "idle" | "checking" | "available" | "upToDate" | "downloading" | "downloaded" | "error"
  >("idle");
  const [desktopAvailable, setDesktopAvailable] = useState("");
  const [desktopPercent, setDesktopPercent] = useState(0);
  // A release that changes the Electron runtime cannot be delivered by replacing
  // resources\app: the app must be reinstalled and the page has to say so.
  const [desktopRequiresInstaller, setDesktopRequiresInstaller] = useState(false);

  // 版本信息主链路整支失败（服务端 500 / 网络断了）时的兜底：只问那条仅依赖
  // 本地 updater 的换源通道，拼一份「版本未知但能换源」的最低限度结果。
  // 没有它，DNS 一挂用户就看到「读取版本信息失败」，连带失去把镜像源改回来的
  // 唯一入口——而那正是最需要换源的时刻（2026-11-20 5.148）。
  const loadImageSourceFallback = useCallback(async (): Promise<VersionInfo | null> => {
    try {
      const res = await fetch("/api/v1/settings/system-update?imageSource=1", { cache: "no-store" });
      const data = await res.json().catch(() => null) as {
        deploymentTarget?: VersionInfo["deploymentTarget"];
        isDocker?: boolean;
        updaterEnabled?: boolean;
        config?: ImageSourceConfig | null;
      } | null;
      if (!data) return null;
      if (data.config) {
        setImageSourceDraft({
          source: data.config.source || "auto",
          customAppImage: data.config.customAppImage || "",
          customUpdaterImage: deriveUpdaterImage(data.config.customAppImage || ""),
        });
      }
      return {
        ok: true,
        deploymentTarget: data.deploymentTarget,
        isDocker: Boolean(data.isDocker),
        updaterEnabled: Boolean(data.updaterEnabled),
        imageSourceConfig: data.config ?? null,
        localVersion: "unknown",
        localCommit: "unknown",
        localCommitMsg: "",
        localCommitDate: "",
        remoteCommit: "unknown",
        remoteCommitMsg: "",
        needsUpdate: false,
        canCheckUpdate: false,
        fetchError: t("settings.systemUpdate.fetchInfoFailed"),
      };
    } catch {
      return null;
    }
  }, [t]);

  const loadVersionInfo = useCallback(async (options?: { checkRemote?: boolean }) => {
    setLoadingVersion(true);
    try {
      const query = options?.checkRemote ? "?check=1" : "";
      const res = await fetch(`/api/v1/settings/system-update${query}`, { cache: "no-store" });
      if (!res.ok) {
        const fallback = await loadImageSourceFallback();
        setVersionInfo(fallback);
        return fallback;
      }
      const data = await res.json() as VersionInfo;
      setVersionInfo(data);
      if (data?.imageSourceConfig) {
        setImageSourceDraft({
          source: data.imageSourceConfig.source || "auto",
          customAppImage: data.imageSourceConfig.customAppImage || "",
          customUpdaterImage: deriveUpdaterImage(data.imageSourceConfig.customAppImage || ""),
        });
      }
      return data;
    } catch {
      const fallback = await loadImageSourceFallback();
      setVersionInfo(fallback);
      return fallback;
    } finally {
      setLoadingVersion(false);
    }
  }, [loadImageSourceFallback]);

  // 首屏就带 `?check=1`：Docker / 飞牛 / 群晖没有别的更新提示通道（没有桌面端的
  // 启动自检），只查本地版本的话首屏永远停在「未获取」，用户根本看不到有更新。
  // 先读一次本地信息确认部署形态，只有 Docker / 包版才自动发起远端检查，避免
  // 源码部署在进页面时白白跑一次 git fetch。
  const autoRemoteCheckRef = useRef(false);
  useEffect(() => {
    if (autoRemoteCheckRef.current) return;
    autoRemoteCheckRef.current = true;
    void (async () => {
      const local = await loadVersionInfo();
      // 服务端已经把通知栏缓存的远端结论带回来了（canCheckUpdate=true），
      // 就不再重复跑一次 check=1；只有缓存没查到时才补一次完整检查。
      const hasRemoteVersion = Boolean(cleanVersionPart(local?.remoteVersion) || (
        local?.remoteCommit && local.remoteCommit !== "unknown"
      ));
      if (local?.ok && local.canCheckUpdate !== false && hasRemoteVersion) return;
      if (local?.ok && (local.isDocker || local.isFnos || local.isSynology)) {
        await loadVersionInfo({ checkRemote: true });
      }
    })();
  }, [loadVersionInfo]);

  useEffect(() => {
    function syncTimeZonePreference() {
      setTimeZone(getTimeZonePreference());
    }
    syncTimeZonePreference();
    window.addEventListener(APP_PREFS_EVENT, syncTimeZonePreference);
    return () => window.removeEventListener(APP_PREFS_EVENT, syncTimeZonePreference);
  }, []);

  // Desktop bridge: one mount-time subscription. `progress` events arrive from
  // the download window, so this page's state follows a download started
  // anywhere in the app (startup check, 桌面端 page, update window itself).
  useEffect(() => {
    const current = getDesktopBridge();
    if (!current) return;
    setBridge(current);
    let unsub: (() => void) | undefined;
    current
      .getVersion()
      .then((value) => {
        if (value) setDesktopVersion(value);
      })
      .catch(() => {});
    unsub = current.onUpdateStatus((status: DesktopUpdateStatus) => {
      if (status.type === "available") {
        setDesktopAvailable(status.version);
        setDesktopPhase((prev) =>
          prev === "downloading" || prev === "downloaded" ? prev : "available",
        );
      } else if (status.type === "not-available") {
        setDesktopPhase((prev) =>
          prev === "downloading" || prev === "downloaded" ? prev : "upToDate",
        );
      } else if (status.type === "progress") {
        setDesktopPercent(status.percent);
        setDesktopPhase("downloading");
      } else if (status.type === "downloaded") {
        setDesktopAvailable(status.version);
        setDesktopPhase("downloaded");
      } else if (status.type === "error") {
        setDesktopPhase((prev) => (prev === "downloading" ? "error" : prev));
      }
    });
    return () => unsub && unsub();
  }, []);

  async function checkDesktopUpdate() {
    if (!bridge || desktopPhase === "checking" || desktopPhase === "downloading") return;
    setDesktopPhase("checking");
    try {
      const result = await bridge.checkForUpdates();
      if (!result.ok) {
        setDesktopPhase("error");
      } else if (result.upToDate) {
        setDesktopRequiresInstaller(false);
        setDesktopPhase("upToDate");
      } else {
        setDesktopRequiresInstaller(Boolean(result.requiresInstaller));
        if (result.version) setDesktopAvailable(result.version);
        setDesktopPhase("available");
      }
    } catch {
      setDesktopPhase("error");
    }
  }

  // The main process re-checks, then opens the download window and streams
  // progress into it; this page only mirrors the phase.
  async function downloadDesktopUpdate() {
    if (!bridge) return;
    setDesktopPhase("downloading");
    setDesktopPercent(0);
    try {
      const result = await bridge.downloadUpdate();
      if (result.upToDate) {
        setDesktopPhase("upToDate");
        return;
      }
      if (!result.ok) {
        setDesktopPhase("error");
        return;
      }
      setDesktopRequiresInstaller(Boolean(result.requiresInstaller));
      if (result.version) setDesktopAvailable(result.version);
    } catch {
      setDesktopPhase("error");
    }
  }

  function initSteps() {
    return UPDATE_STEPS.map((key) => ({ key, label: updateStepLabel(key, t), status: "pending" as StepStatus, output: "" }));
  }

  async function saveImageSource(draftOverride?: ImageSourceDraft) {
    setSavingImageSource(true);
    setImageSourceMessage("");
    const raw = draftOverride ?? imageSourceDraft;
    const draft: ImageSourceDraft = {
      ...raw,
      customAppImage: normalizeImageRef(raw.customAppImage),
      customUpdaterImage: normalizeImageRef(raw.customUpdaterImage),
    };
    try {
      const res = await fetch("/api/v1/settings/system-update?config=1", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(draft),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || t("settings.systemUpdate.saveFailed"));
      }
      setImageSourceDraft(draft);
      setVersionInfo((prev) => prev ? { ...prev, imageSourceConfig: data.config } : prev);
      setImageSourceMessage(t("settings.systemUpdate.saved"));
      return true;
    } catch (e) {
      setImageSourceMessage(e instanceof Error ? e.message : t("settings.systemUpdate.saveFailed"));
      return false;
    } finally {
      setSavingImageSource(false);
    }
  }

  async function testImageSourceSpeed(source?: string) {
    setTestingImageSource(true);
    setImageSourceMessage("");
    try {
      const res = await fetch("/api/v1/settings/system-update?speed=1", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source,
          customAppImage: imageSourceDraft.customAppImage,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || t("settings.systemUpdate.speedTestFailed"));
      }
      const next = { ...imageSpeedResults };
      for (const result of data.results as ImageSpeedResult[]) {
        next[result.source] = result;
      }
      setImageSpeedResults(next);
      setImageSourceMessage(t("settings.systemUpdate.speedTestDone"));
    } catch (e) {
      setImageSourceMessage(e instanceof Error ? e.message : t("settings.systemUpdate.speedTestFailed"));
    } finally {
      setTestingImageSource(false);
    }
  }

  async function startUpdate() {
    setUpdating(true);
    setUpdateDone(false);
    setUpdateOk(false);
    setUpdateError("");
    setConsoleLines([]);
    setSteps(versionInfo?.isDocker ? DOCKER_UPDATE_STEPS.map((key) => ({ key, label: updateStepLabel(key, t), status: "pending" as StepStatus, output: "" })) : initSteps());

    // The image source list is a draft until saved, but the updater only reads
    // the persisted config. Persist the visible selection before updating so
    // the update uses exactly the source the user sees selected.
    const savedConfig = versionInfo?.imageSourceConfig;
    if (savedConfig) {
      const draft = imageSourceDraft;
      const customImageChanged = draft.source === "custom"
        && (savedConfig.customAppImage || "") !== (draft.customAppImage || "");
      if (savedConfig.source !== draft.source || customImageChanged) {
        const saved = await saveImageSource();
        if (!saved) {
          setUpdateDone(true);
          setUpdateOk(false);
          setUpdateError(t("settings.systemUpdate.saveFailed"));
          setUpdating(false);
          return;
        }
      }
    }

    try {
      const res = await fetch("/api/v1/settings/system-update?mode=update", { method: "POST" });
      if (!res.ok || !res.body) {
        const errData = await res.json().catch(() => null);
        setUpdateDone(true);
        setUpdateOk(false);
        setUpdateError(errData?.error || t("settings.systemUpdate.updateUnavailable"));
        setUpdating(false);
        return;
      }

      if (versionInfo?.isDocker) {
        pollDockerUpdate();
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          const dataLine = line.trim();
          if (!dataLine.startsWith("data: ")) continue;
          try {
            const event = JSON.parse(dataLine.slice(6));
            if (event.type === "done") {
              setUpdateDone(true);
              setUpdateOk(Boolean(event.ok));
              setUpdateError(event.error || "");
              setUpdating(false);
              // 更新成功就得把通知栏那份「有新版本」的缓存作废，否则重新加载后
              // 还是旧结论，提示一直挂着。
              if (event.ok) clearCachedUpdateNotice();
              // 服务端那份通知判定有 30 分钟缓存，刚更新完必须强制重查，
              // 否则设置页又会显示更新前的「可更新」。
              if (event.ok) void loadVersionInfo({ checkRemote: true });
            } else if (event.step) {
              setSteps((prev) =>
                prev.map((s) =>
                  s.key === event.step
                    ? { ...s, status: event.status as StepStatus, output: event.output || s.output }
                    : s,
                ),
              );
            }
          } catch {
            // Ignore malformed stream chunks.
          }
        }
      }
    } catch (e) {
      setUpdateDone(true);
      setUpdateOk(false);
      setUpdateError(e instanceof Error ? e.message : t("settings.systemUpdate.networkError"));
      setUpdating(false);
    }
  }

  async function pollDockerUpdate() {
    let shouldContinue = true;
    let statusFetchFailures = 0;
    let lastCurrentStep = "";
    let restartWaitStartedAt: number | null = null;
    // The updater recreates itself after the app is restarted (sleep 3s, then
    // compose up --force-recreate updater), so for ~10-20s the app answers
    // while app→updater /status fails. Count that window by total elapsed time
    // instead of failing after a few polls, otherwise a finished update gets
    // reported as failed while the executor is simply swapping containers.
    let updaterWaitStartedAt: number | null = null;
    // While the app container restarts, this page cannot reach the app and
    // fetch failures are expected. On low-power NAS devices a cold start
    // (compat migration + Prisma sync + Next.js boot) can take over a minute,
    // so the restart wait budget is measured by total consecutive downtime
    // rather than by the number of failures.
    const RESTART_MAX_WAIT_MS = 8 * 60 * 1000;
    const UPDATER_MAX_WAIT_MS = 3 * 60 * 1000;
    const STATUS_FETCH_TIMEOUT_MS = 20 * 1000;
    const MAX_UPSTREAM_ERRORS = 5;
    while (shouldContinue) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), STATUS_FETCH_TIMEOUT_MS);
        const res = await fetch("/api/v1/settings/system-update?status=1", {
          method: "POST",
          cache: "no-store",
          signal: controller.signal,
        }).finally(() => clearTimeout(timer));
        const data = await res.json().catch(() => null) as {
          ok?: boolean;
          code?: string;
          error?: string;
          task?: {
            status?: string;
            currentStep?: string;
            logs?: string[];
            error?: string;
            rollback?: { attempted?: boolean; appRestored?: boolean; dbRestored?: boolean; error?: string } | null;
          };
        } | null;
        if (!data || (data.ok === false && data.code === "UPDATE_STATUS_QUERY_FAILED")) {
          if (updaterWaitStartedAt === null) updaterWaitStartedAt = Date.now();
          const waitedMs = Date.now() - updaterWaitStartedAt;
          if (waitedMs < UPDATER_MAX_WAIT_MS) {
            setSteps((prev) =>
              prev.map((step) =>
                step.key === "重启服务"
                  ? { ...step, status: "running", output: t("settings.systemUpdate.reconnecting", { seconds: Math.round(waitedMs / 1000) }) }
                  : step,
              ),
            );
            await new Promise((resolve) => setTimeout(resolve, 1500));
            continue;
          }
          setUpdateDone(true);
          setUpdateOk(false);
          setUpdateError(
            t("settings.systemUpdate.updaterQueryFailed", {
              message: data?.error || t("settings.systemUpdate.statusQueryFailed"),
            }),
          );
          setUpdating(false);
          shouldContinue = false;
          break;
        }
        if (!data.ok) throw new Error(data.error || t("settings.systemUpdate.statusQueryFailed"));
        updaterWaitStartedAt = null;
        statusFetchFailures = 0;
        const task = data.task ?? {};
        const current = task.currentStep || "";
        lastCurrentStep = current || lastCurrentStep;
        // The updater echoes every command it runs, so the console panel shows
        // the whole sequence instead of the last few lines of the current step.
        const logs = Array.isArray(task.logs) ? task.logs : [];
        setConsoleLines(logs);
        const currentIndex = DOCKER_UPDATE_STEPS.indexOf(current);
        setSteps((prev) =>
          prev.map((step) => {
            if (step.key === current) return { ...step, status: "running" };
            if (currentIndex >= 0 && DOCKER_UPDATE_STEPS.indexOf(step.key) < currentIndex) return { ...step, status: "completed" };
            return step;
          }),
        );
        // The updater recreates itself after the app is restarted. Older updater
        // images keep task state only in memory, so the first successful status
        // response after reconnect can be `idle` instead of `completed`.
        const updaterRestartedAfterApp = task.status === "idle" && lastCurrentStep === "重启服务";
        if (task.status === "completed" || updaterRestartedAfterApp) {
          setSteps((prev) => prev.map((step) => ({ ...step, status: "completed" })));
          setUpdateDone(true);
          setUpdateOk(true);
          setUpdating(false);
          shouldContinue = false;
          // 同 streamed 版本：作废通知栏缓存里的「有新版本」，重新加载后不再提示。
          clearCachedUpdateNotice();
          // No auto-reload here on purpose: reloading would wipe the console
          // panel the operator just asked for. The update action slot turns
          // into a manual reload button instead.
        } else if (task.status === "rolledback") {
          // The updater restored the previous application image and the database
          // snapshot, so the service this page is talking to is the old version
          // again. Report it as a failed update that was rolled back rather than
          // leaving the progress list spinning on a status it will never reach.
          setSteps((prev) => prev.map((step) => (
            step.status === "running" ? { ...step, status: "failed" } : step
          )));
          setUpdateDone(true);
          setUpdateOk(false);
          setUpdateError(
            task.rollback?.dbRestored === false
              ? t("settings.systemUpdate.rolledBackPartial")
              : t("settings.systemUpdate.rolledBack"),
          );
          setUpdating(false);
          shouldContinue = false;
        } else if (task.status === "failed") {
          const rollbackError = task.rollback?.error;
          setUpdateDone(true);
          setUpdateOk(false);
          setUpdateError(
            rollbackError
              ? t("settings.systemUpdate.rollbackFailed", { message: rollbackError })
              : task.error || t("settings.systemUpdate.updateFailed"),
          );
          setUpdating(false);
          shouldContinue = false;
        } else {
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }
      } catch (e) {
        const message = e instanceof Error ? e.message : t("settings.systemUpdate.statusQueryFailed");
        const isNetworkFailure =
          e instanceof TypeError ||
          (typeof DOMException !== "undefined" && e instanceof DOMException && e.name === "AbortError");
        if (isNetworkFailure) {
          // The app is unreachable: its container is restarting or has not
          // finished booting. This is normal during the restart phase, so give
          // enough total wait budget instead of reporting a slow restart as a
          // failed update.
          if (restartWaitStartedAt === null) restartWaitStartedAt = Date.now();
          const waitedMs = Date.now() - restartWaitStartedAt;
          if (waitedMs < RESTART_MAX_WAIT_MS) {
            setSteps((prev) =>
              prev.map((step) =>
                step.key === "重启服务"
                  ? { ...step, status: "running", output: t("settings.systemUpdate.reconnecting", { seconds: Math.round(waitedMs / 1000) }) }
                  : step,
              ),
            );
            await new Promise((resolve) => setTimeout(resolve, 1500));
            continue;
          }
          setUpdateDone(true);
          setUpdateOk(false);
          setUpdateError(
            t("settings.systemUpdate.restartTimeout", { seconds: Math.round(waitedMs / 1000) }),
          );
          setUpdating(false);
          shouldContinue = false;
        } else {
          // The app is reachable but the update executor status query failed
          // (for example the executor is rebuilding or crashed).
          statusFetchFailures += 1;
          if (statusFetchFailures >= MAX_UPSTREAM_ERRORS) {
            setUpdateDone(true);
            setUpdateOk(false);
            setUpdateError(
              t("settings.systemUpdate.updaterQueryFailed", { message }),
            );
            setUpdating(false);
            shouldContinue = false;
          } else {
            await new Promise((resolve) => setTimeout(resolve, 1500));
          }
        }
      }
    }
  }

  function StepIcon({ status }: { status: StepStatus }) {
    switch (status) {
      case "completed":
        return <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-500" />;
      case "running":
        return <Loader2 className="h-4 w-4 shrink-0 animate-spin text-blue-500" />;
      case "failed":
        return <XCircle className="h-4 w-4 shrink-0 text-red-500" />;
      case "pending":
        return <span className="mt-1 h-2.5 w-2.5 shrink-0 rounded-full bg-slate-200" />;
    }
  }

  const hasResolvedRemoteCommit = Boolean(
    versionInfo?.remoteCommit && versionInfo.remoteCommit !== "unknown",
  );
  // 飞牛 / 群晖安装包里没有 git 检出，远端只能拿到 Release 版本号，commit 可能是
  // unknown；此时按版本号（remoteVersion）也算已确认远端版本。
  const hasResolvedRemoteVersion = Boolean(cleanVersionPart(versionInfo?.remoteVersion));
  const canCheckUpdate =
    versionInfo?.ok
    && versionInfo.canCheckUpdate !== false
    && (hasResolvedRemoteCommit || hasResolvedRemoteVersion);
  const isLatest = versionInfo?.ok && canCheckUpdate && !versionInfo.needsUpdate;
  const needsUpdate = versionInfo?.ok && canCheckUpdate && versionInfo.needsUpdate;
  const dockerManaged = Boolean(versionInfo?.isDocker);
  const synologyManaged = Boolean(versionInfo?.isSynology || versionInfo?.deploymentTarget === "synology");
  const fnosManaged = Boolean(versionInfo?.isFnos || versionInfo?.deploymentTarget === "fnos");
  const packageManaged = fnosManaged || synologyManaged;
  // Windows 桌面版：自更新由 Electron 负责。本页在这条通道上只做遥控器，
  // git / 镜像那套（远端 commit、更新步骤、镜像源、控制台）一律不出现。
  const windowsManaged = Boolean(versionInfo?.isWindows || versionInfo?.deploymentTarget === "windows");
  const packageLabel = synologyManaged ? "SPK" : "FNOS";
  const currentVersionText = windowsManaged
    ? cleanVersionPart(desktopVersion) || cleanVersionPart(versionInfo?.localVersion) || "unknown"
    : packageManaged
      ? `${cleanVersionPart(versionInfo?.localVersion) || "unknown"} ${packageLabel}`
      : formatVersionLine(versionInfo?.localVersion, versionInfo?.localCommit, versionInfo?.localCommitDate, timeZone);
  const availableVersionText = formatVersionLine(
    versionInfo?.remoteVersion,
    versionInfo?.remoteCommit,
    versionInfo?.remoteCommitDate,
    timeZone,
  );
  const remoteSourceText = [
    versionInfo?.remoteName,
    versionInfo?.remoteUrl,
  ].filter(Boolean).join(" · ");
  const githubProjectUrl = (versionInfo?.githubUrl || "https://github.com/frankluise5220/MMH").replace(/\.git$/, "");
  const githubReleaseUrl = versionInfo?.localVersion && versionInfo.localVersion !== "unknown"
    ? `${githubProjectUrl}/releases/tag/v${versionInfo.localVersion}`
    : `${githubProjectUrl}/releases`;
  const updateStatusText = needsUpdate
    ? t("settings.systemUpdate.updateAvailable")
    : isLatest
      ? t("settings.systemUpdate.isLatest")
      : t("settings.systemUpdate.unconfirmed");
  const canStartUpdate = !packageManaged && needsUpdate && (!dockerManaged || versionInfo.updaterEnabled);
  // 更新结束（成功或失败）后，刷新按钮接替「更新」按钮的位置，不再另放在进度卡片里。
  const updateSlotShowsReload = Boolean(versionInfo?.ok) && !packageManaged && !windowsManaged && !isLatest && updateDone;
  // Gated on !windowsManaged: that build has no remote git commit to compare, so
  // the generic branch below would only ever say "无法确认远端版本".
  const updateActionPanel = !windowsManaged && !updating && !updateDone && versionInfo?.ok && !canStartUpdate ? (
    <div className="border-t border-slate-100 pt-3">
      {isLatest ? (
        <div className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm font-medium text-emerald-700">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          {t("settings.systemUpdate.currentIsLatest")}
        </div>
      ) : needsUpdate && !canStartUpdate && dockerManaged ? (
        <div className="rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          {t("settings.systemUpdate.dockerUpdaterDisabled")}
          <div className="mt-2 space-y-2 text-xs">
            <div>
              <div className="text-amber-900/80">{t("settings.systemUpdate.dockerUpdaterEnableHint")}</div>
              <pre className="mt-1 overflow-x-auto rounded bg-white/70 px-3 py-2 font-mono text-slate-700">{`cd ~/mmh
grep -qE '^MMH_UPDATE_TOKEN=..*' .env || echo 'MMH_UPDATE_TOKEN="'$(openssl rand -hex 24)'"' >> .env
sudo docker compose -p mmh up -d app updater`}</pre>
            </div>
            <div>
              <div className="text-amber-900/80">{t("settings.systemUpdate.dockerUpdaterManualHint")}</div>
              <pre className="mt-1 overflow-x-auto rounded bg-white/70 px-3 py-2 font-mono text-slate-700">{`cd ~/mmh
sudo docker compose -p mmh pull app updater
sudo docker compose -p mmh up -d app updater`}</pre>
            </div>
            <div className="text-amber-900/80">{t("settings.systemUpdate.dockerUpdaterImageSourceHint")}</div>
          </div>
        </div>
      ) : !canCheckUpdate ? (
        <div className="rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-700">
          {loadingVersion
            ? t("settings.systemUpdate.checkingRemote")
            : t("settings.systemUpdate.cannotCheckRemote")}
        </div>
      ) : null}
    </div>
  ) : null;

  // Windows 桌面版更新面板。检查 / 下载 / 重启三件事都在 Electron 主进程里完成：
  // 「下载」会打开独立的更新窗口（进度、速率、取消），下载完成后在这个窗口点重启。
  const desktopStatusText =
    desktopPhase === "checking"
      ? t("settings.desktop.update.checking")
      : desktopPhase === "available"
        ? t("settings.desktop.update.available", { version: desktopAvailable })
        : desktopPhase === "upToDate"
          ? t("settings.desktop.update.upToDate")
          : desktopPhase === "downloading"
            ? t("settings.systemUpdate.downloadingPercent", { percent: desktopPercent })
            : desktopPhase === "downloaded"
              ? t("settings.desktop.update.downloaded")
              : desktopPhase === "error"
                ? t("settings.desktop.update.error")
                : "";
  const desktopStatusClass =
    desktopPhase === "error"
      ? "text-red-600"
      : desktopPhase === "available"
        ? "text-amber-700"
        : desktopPhase === "downloaded" || desktopPhase === "upToDate"
          ? "text-emerald-600"
          : "text-slate-500";
  const windowsUpdatePanel = windowsManaged ? (
    <div className="rounded-md border border-slate-200 bg-slate-50/70 px-4 py-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-sm font-medium text-slate-800">{t("settings.systemUpdate.softwareUpdate")}</div>
          <p className="mt-1 text-xs leading-5 text-slate-500">{t("settings.systemUpdate.desktopUpdateHint")}</p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {desktopPhase === "available" ? (
            <button
              type="button"
              onClick={downloadDesktopUpdate}
              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-blue-600 px-3 text-xs font-medium text-white hover:bg-blue-700"
            >
              <Download className="h-3.5 w-3.5" />
              {t("settings.systemUpdate.downloadUpdate")}
            </button>
          ) : null}
          {desktopPhase === "downloading" ? (
            <button
              type="button"
              onClick={() => void bridge?.showDownloadWindow()}
              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-blue-600 px-3 text-xs font-medium text-white hover:bg-blue-700"
            >
              <Download className="h-3.5 w-3.5" />
              {t("settings.systemUpdate.showDownload", { percent: desktopPercent })}
            </button>
          ) : null}
          {desktopPhase === "downloaded" ? (
            <button
              type="button"
              onClick={() => void bridge?.installUpdate()}
              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-emerald-600 px-3 text-xs font-medium text-white hover:bg-emerald-700"
            >
              {t("settings.systemUpdate.restartToInstall")}
            </button>
          ) : null}
          <button
            type="button"
            onClick={checkDesktopUpdate}
            disabled={!bridge || desktopPhase === "checking" || desktopPhase === "downloading"}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 text-xs text-slate-600 hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${desktopPhase === "checking" ? "animate-spin" : ""}`} />
            {t("settings.desktop.update.check")}
          </button>
        </div>
      </div>
      {desktopStatusText ? (
        <div className={`mt-2 text-xs ${desktopStatusClass}`}>{desktopStatusText}</div>
      ) : (
        <div className="mt-2 text-xs text-slate-500">{t("settings.systemUpdate.desktopIdleHint")}</div>
      )}
      {desktopRequiresInstaller ? (
        <div className="mt-2 rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-5 text-amber-800">
          {t("settings.systemUpdate.requiresInstallerHint")}
        </div>
      ) : null}
    </div>
  ) : null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-sm font-semibold text-slate-800">{t("settings.systemUpdate.title")}</h2>
        <div
          role="tablist"
          aria-label={t("settings.systemUpdate.title")}
          className="inline-flex items-center gap-0.5 rounded-md border border-slate-200 bg-white p-0.5"
        >
          {(["version", "history"] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              role="tab"
              aria-selected={activeTab === tab}
              onClick={() => setActiveTab(tab)}
              className={`h-7 rounded px-3 text-xs font-medium transition-colors ${
                activeTab === tab ? "bg-slate-900 text-white" : "text-slate-600 hover:bg-slate-50"
              }`}
            >
              {t(tab === "version" ? "settings.systemUpdate.tab.version" : "settings.systemUpdate.tab.history")}
            </button>
          ))}
        </div>
      </div>

      {activeTab === "history" ? (
        <ReleaseHistoryPanel currentVersion={versionInfo?.localVersion} />
      ) : (
        <>
      <section className="rounded-lg border border-slate-200 bg-white p-4">
        <div className="mb-3 flex items-center justify-between gap-3">
          <div className="text-sm font-medium text-slate-800">
            {packageManaged ? t("settings.systemUpdate.versionInfo") : dockerManaged ? t("settings.systemUpdate.softwareUpdateImage") : t("settings.systemUpdate.softwareUpdate")}
          </div>
          <button
            onClick={() => loadVersionInfo({ checkRemote: true })}
            disabled={loadingVersion || updating}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 text-xs text-slate-600 hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingVersion ? "animate-spin" : ""}`} />
            {t("settings.systemUpdate.refresh")}
          </button>
        </div>

        {!loadingVersion && !versionInfo ? (
          <div className="rounded-md border border-dashed border-slate-200 bg-slate-50/80 px-4 py-6 text-center text-sm text-slate-500">
            {packageManaged ? t("settings.systemUpdate.readFailedFnos") : t("settings.systemUpdate.readFailed")}
          </div>
        ) : loadingVersion && !versionInfo ? (
          <div className="flex items-center gap-2 text-xs text-slate-500">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            {t("settings.systemUpdate.readingVersion")}
          </div>
        ) : versionInfo?.ok ? (
          <div className="space-y-3 text-sm">
            <div className="grid gap-2 md:grid-cols-[104px_1fr]">
              <div className="text-slate-500">{t("settings.systemUpdate.currentVersion")}</div>
              <div className="min-w-0">
                <span className="font-semibold text-slate-900">{currentVersionText || "unknown"}</span>
                {packageManaged ? (
                  <span className="ml-2 rounded bg-slate-100 px-2 py-0.5 text-xs text-slate-600">{synologyManaged ? t("settings.systemUpdate.synologyPackage") : t("settings.systemUpdate.fnosPackage")}</span>
                ) : versionInfo.localCommitMsg ? (
                  <span className="ml-2 text-xs text-slate-500">{versionInfo.localCommitMsg}</span>
                ) : null}
              </div>

              <div className="text-slate-500">{t("settings.systemUpdate.projectUrl")}</div>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                  <a
                    href={githubProjectUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 font-medium text-blue-600 hover:text-blue-700"
                  >
                    {t("settings.systemUpdate.githubHome")}
                    <ExternalLink className="h-3.5 w-3.5" />
                  </a>
                  <a
                    href={githubReleaseUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-slate-600 hover:text-slate-800"
                  >
                    {t("settings.systemUpdate.currentRelease")}
                    <ExternalLink className="h-3.5 w-3.5" />
                  </a>
                </div>
              </div>

              <div className="text-slate-500">{packageManaged || windowsManaged ? t("settings.systemUpdate.updateMethod") : needsUpdate ? t("settings.systemUpdate.availableVersion") : t("settings.systemUpdate.remoteVersion")}</div>
              <div className="min-w-0">
                {packageManaged ? (
                  <>
                    <span className="text-slate-600">{synologyManaged ? t("settings.systemUpdate.managedBySynology") : t("settings.systemUpdate.managedByFnos")}</span>
                    {canCheckUpdate && versionInfo.remoteVersion ? (
                      <span className="ml-2 text-xs text-slate-500">
                        {t("settings.systemUpdate.latestVersion", { version: versionInfo.remoteVersion })}
                      </span>
                    ) : null}
                  </>
                ) : windowsManaged ? (
                  <span className="text-slate-600">{t("settings.systemUpdate.managedByDesktop")}</span>
                ) : canCheckUpdate ? (
                  <>
                    <span className="font-semibold text-slate-900">{availableVersionText || versionInfo.remoteCommit}</span>
                    {versionInfo.remoteCommitMsg ? (
                      <span className="ml-2 text-xs text-slate-500">{versionInfo.remoteCommitMsg}</span>
                    ) : null}
                  </>
                ) : (
                  <span className="text-amber-600">{t("settings.systemUpdate.notFetched")}</span>
                )}
              </div>

              {canCheckUpdate && remoteSourceText ? (
                <>
                  <div className="text-slate-500">{t("settings.systemUpdate.versionSource")}</div>
                  <div className="min-w-0 truncate text-xs text-slate-500" title={remoteSourceText}>
                    {remoteSourceText}
                  </div>
                </>
              ) : null}
            </div>

            {packageManaged ? (
              <>
                {needsUpdate ? (
                  <div className="rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
                    <div className="font-medium">
                      {t("settings.systemUpdate.packageUpdateAvailable", {
                        version: versionInfo.remoteVersion || versionInfo.remoteCommit,
                      })}
                    </div>
                    <div className="mt-1 text-xs leading-5 text-amber-700">
                      {synologyManaged
                        ? t("settings.systemUpdate.synologyPackageUpdateHint")
                        : t("settings.systemUpdate.fnosPackageUpdateHint")}
                    </div>
                  </div>
                ) : isLatest ? (
                  <div className="flex items-center gap-2 rounded-md border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm font-medium text-emerald-700">
                    <CheckCircle2 className="h-4 w-4 shrink-0" />
                    {t("settings.systemUpdate.currentIsLatest")}
                  </div>
                ) : null}
                <div className="rounded-md border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-800">
                  {synologyManaged ? t("settings.systemUpdate.synologyManagedInfo") : t("settings.systemUpdate.fnosManagedInfo")}
                </div>
              </>
            ) : null}

            {windowsUpdatePanel}

            {!packageManaged && !windowsManaged && !isLatest ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                {!updateDone ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`rounded px-2 py-0.5 text-xs ${
                        needsUpdate
                          ? "bg-amber-50 text-amber-700"
                          : "bg-slate-100 text-slate-600"
                      }`}
                    >
                      {updateStatusText}
                    </span>
                    {needsUpdate ? (
                      <span className="text-xs text-slate-500">
                        {dockerManaged ? t("settings.systemUpdate.willPullImage") : t("settings.systemUpdate.willUpdateTo", { version: availableVersionText || versionInfo.remoteCommit })}
                      </span>
                    ) : null}
                  </div>
                ) : null}
                {updateDone ? (
                  <button
                    type="button"
                    onClick={() => window.location.reload()}
                    className={`ml-auto inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-xs font-medium ${
                      updateOk
                        ? "bg-emerald-600 text-white hover:bg-emerald-700"
                        : "border border-red-300 bg-white text-red-700 hover:bg-red-50"
                    }`}
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    {t("settings.systemUpdate.reloadPage")}
                  </button>
                ) : !updating && canStartUpdate ? (
                  <button
                    onClick={startUpdate}
                    className="inline-flex h-8 items-center gap-1.5 rounded-md bg-blue-600 px-3 text-xs font-medium text-white hover:bg-blue-700"
                  >
                    <Download className="h-3.5 w-3.5" />
                    {t("settings.systemUpdate.update")}
                  </button>
                ) : null}
              </div>
            ) : null}

            {!windowsManaged && !canCheckUpdate && (versionInfo.fetchError || versionInfo.githubFetchError) ? (
              <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-700">
                {t("settings.systemUpdate.fetchRemoteFailed", { error: versionInfo.fetchError || versionInfo.githubFetchError || "" })}
              </div>
            ) : null}

            {!packageManaged && canCheckUpdate && versionInfo.remoteName?.startsWith("image:") && versionInfo.githubFetchError ? (
              <div className="rounded-md border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-700">
                {t("settings.systemUpdate.githubFallback")}
              </div>
            ) : null}

            {!packageManaged ? updateActionPanel : null}

            {!packageManaged && dockerManaged && versionInfo.imageSourceConfig ? (
              <div className="border-t border-slate-100 pt-3">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <div className="text-slate-500">{t("settings.systemUpdate.imageSource")}</div>
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => testImageSourceSpeed()}
                      disabled={testingImageSource || savingImageSource || updating}
                      className="h-8 rounded-md border border-slate-200 bg-white px-3 text-xs text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                    >
                      {testingImageSource ? t("settings.systemUpdate.speedTesting") : t("settings.systemUpdate.testSpeed")}
                    </button>
                    <button
                      onClick={() => saveImageSource()}
                      disabled={savingImageSource || updating || customImageSourceIncomplete}
                      className="h-8 rounded-md bg-slate-800 px-3 text-xs text-white hover:bg-slate-700 disabled:opacity-50"
                    >
                      {savingImageSource ? t("settings.systemUpdate.saving") : t("common.save")}
                    </button>
                  </div>
                </div>

                <div className="overflow-hidden rounded-md border border-slate-200">
                  {[
                    ...FIXED_IMAGE_SOURCE_OPTIONS,
                    ...(versionInfo.imageSourceConfig.options ?? []).filter((option) => option.value === "custom"),
                  ].map((option) => {
                    const selected = imageSourceDraft.source === option.value;
                    const speed = imageSpeedResults[option.value];
                    const appImage =
                      option.value === "custom"
                        ? imageSourceDraft.customAppImage || option.appImage || t("settings.systemUpdate.notFilled")
                        : option.appImage || "";
                    return (
                      <label
                        key={option.value}
                        onClick={() => {
                          if (imageSourceSaveInFlightRef.current || updating) return;
                          if (imageSourceDraft.source === option.value) return;
                          // Selecting a source takes effect immediately: persist
                          // the new draft instead of waiting for the Save button.
                          const nextDraft = { ...imageSourceDraft, source: option.value };
                          setImageSourceDraft(nextDraft);
                          setImageSourceMessage("");
                          // Custom needs an image address before it can be
                          // saved; it is persisted by Save or on update.
                          if (option.value === "custom") return;
                          imageSourceSaveInFlightRef.current = true;
                          void saveImageSource(nextDraft).finally(() => {
                            imageSourceSaveInFlightRef.current = false;
                          });
                        }}
                        className={`grid cursor-pointer grid-cols-[28px_92px_minmax(0,1fr)_180px] items-center gap-2 border-b border-slate-100 px-3 py-2 text-xs last:border-b-0 hover:bg-slate-50 ${
                          selected ? "bg-blue-50/60" : ""
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={selected}
                          readOnly
                          disabled={savingImageSource || updating}
                          className="h-4 w-4 rounded border-slate-300 text-blue-600"
                        />
                        <span className="font-medium text-slate-800">{imageSourceOptionLabel(option, t)}</span>
                        <span className="min-w-0 truncate font-mono text-slate-500">{appImage || t("settings.systemUpdate.autoDetect")}</span>
                        <span
                          className={`min-w-0 text-right ${
                            speed?.ok ? "text-emerald-600" : speed ? "text-red-600" : "text-slate-400"
                          }`}
                          title={speed ? formatImageVersion(speed, timeZone, t) : ""}
                        >
                          {speed ? (
                            speed.ok ? (
                              <span className="flex min-w-0 flex-col items-end leading-tight">
                                <span>{speed.ms}ms</span>
                                <span className="max-w-full truncate text-[10px] text-slate-500">
                                  {formatImageVersion(speed, timeZone, t)}
                                </span>
                              </span>
                            ) : t("settings.systemUpdate.failed")
                          ) : option.value === "auto" ? t("settings.systemUpdate.auto") : t("settings.systemUpdate.notTested")}
                        </span>
                      </label>
                    );
                  })}
                </div>

                {imageSourceDraft.source === "custom" ? (
                  <div className="mt-2 space-y-2">
                    <div className="grid gap-2 md:grid-cols-[104px_1fr]">
                      <div className="text-xs text-slate-500">{t("settings.systemUpdate.appImage")}</div>
                      <input
                        value={imageSourceDraft.customAppImage}
                        required
                        onChange={(event) => {
                          const value = event.target.value;
                          setImageSourceDraft((draft) => ({
                            ...draft,
                            customAppImage: value,
                            customUpdaterImage: deriveUpdaterImage(value),
                          }));
                        }}
                        disabled={savingImageSource || updating}
                        className="h-8 rounded-md border border-slate-200 px-2 text-sm text-slate-700 outline-none focus:border-blue-400 disabled:opacity-50"
                        placeholder="registry.example.com/frankluise5220/mmh:latest"
                      />
                    </div>
                    <div className="grid gap-2 md:grid-cols-[104px_1fr]">
                      <div className="text-xs text-slate-500">{t("settings.systemUpdate.updaterImage")}</div>
                      <div className="min-w-0 truncate font-mono text-xs text-slate-500">
                        {deriveUpdaterImage(imageSourceDraft.customAppImage) || t("settings.systemUpdate.notFilled")}
                      </div>
                    </div>
                    <div className="text-xs text-slate-400">{t("settings.systemUpdate.updaterDerived")}</div>
                  </div>
                ) : null}

                <div className="mt-1 min-h-4 text-xs text-slate-500">
                  {imageSourceMessage || t("settings.systemUpdate.speedTestHint")}
                </div>
              </div>
            ) : null}
          </div>
        ) : (
          <div className="text-xs text-red-600">{t("settings.systemUpdate.fetchInfoFailed")}</div>
        )}
      </section>

      {!windowsManaged && (updating || updateDone) && steps.length > 0 ? (
        <section className="rounded-lg border border-slate-200 bg-white p-4">
          {updateDone ? (
            <div className="mb-3">
              {updateOk ? (
                <div className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3">
                  <CheckCircle2 className="h-5 w-5 shrink-0 text-emerald-500" />
                  <div className="text-sm font-medium text-emerald-800">{t("settings.systemUpdate.updateComplete")}</div>
                  {!updateSlotShowsReload ? (
                    <button
                      onClick={() => window.location.reload()}
                      className="ml-auto h-8 rounded-md bg-emerald-600 px-3 text-xs text-white hover:bg-emerald-700"
                    >
                      {t("settings.systemUpdate.reloadPage")}
                    </button>
                  ) : null}
                </div>
              ) : (
                <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3">
                  <XCircle className="mt-0.5 h-5 w-5 shrink-0 text-red-500" />
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium text-red-800">{t("settings.systemUpdate.updateFailed")}</div>
                    {updateError ? <div className="mt-1 break-all text-xs text-red-600">{updateError}</div> : null}
                  </div>
                  {!updateSlotShowsReload ? (
                    <button
                      onClick={() => window.location.reload()}
                      className="ml-auto h-8 shrink-0 rounded-md border border-red-300 px-3 text-xs text-red-700 hover:bg-red-100"
                    >
                      {t("settings.systemUpdate.reloadPage")}
                    </button>
                  ) : null}
                </div>
              )}
            </div>
          ) : null}
          <div className="mb-3 text-sm font-medium text-slate-800">{t("settings.systemUpdate.updateProgress")}</div>

          <div className="space-y-2">
            {steps.map((s) => (
              <div key={s.label} className="flex items-start gap-2.5">
                <StepIcon status={s.status} />
                <div className="min-w-0 flex-1">
                  <div
                    className={`text-sm ${
                      s.status === "completed"
                        ? "font-medium text-emerald-700"
                        : s.status === "running"
                          ? "font-medium text-blue-700"
                          : s.status === "failed"
                            ? "font-medium text-red-700"
                            : "text-slate-500"
                    }`}
                  >
                    {s.label}
                    {s.status === "running" ? t("settings.systemUpdate.inProgress") : ""}
                  </div>
                  {s.output && s.status !== "pending" ? (
                    <div
                      className={`mt-0.5 break-all text-xs ${
                        s.status === "failed" ? "text-red-600" : "text-slate-500"
                      }`}
                    >
                      {s.output.length > 240 ? `${s.output.slice(0, 240)}...` : s.output}
                    </div>
                  ) : null}
                </div>
              </div>
            ))}
          </div>

          {dockerManaged && (updating || consoleLines.length > 0) ? (
            <div className="mt-4">
              <UpdateConsole lines={consoleLines} running={updating} t={t} />
            </div>
          ) : null}
        </section>
      ) : null}
        </>
      )}
    </div>
  );
}

/** `[2026-10-27T01:07:41.638Z] 拉取应用镜像` → timestamp + message. */
function splitConsoleLine(line: string) {
  const match = /^\[([^\]]+)\]\s?([\s\S]*)$/.exec(line);
  return match ? { time: match[1], text: match[2] } : { time: "", text: line };
}

/** Cheap log highlighting: command echo, step boundaries, failures, warnings. */
function consoleLineClass(text: string) {
  if (text.startsWith("$ ")) return "text-cyan-300";
  if (text.startsWith("开始")) return "text-sky-300";
  if (/^完成|更新完成|已就绪|已保存|已回滚/.test(text)) return "text-emerald-300";
  if (/失败|错误|fatal/i.test(text)) return "text-red-300";
  if (/警告|warn/i.test(text)) return "text-amber-300";
  return "text-slate-300";
}

/**
 * Terminal window for the host updater log.
 *
 * `docker pull` emits its progress as CR-separated frames; the updater replays
 * them with terminal semantics (CR repaints the current line) so what arrives is
 * a clean line list. The window adds what a raw <pre> could not: a viewport that
 * stops auto-following while the operator scrolls back, and an expanded mode for
 * long runs.
 */
function UpdateConsole({
  lines,
  running,
  t,
}: {
  lines: string[];
  running: boolean;
  t: (key: string, params?: Record<string, string | number>) => string;
}) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [follow, setFollow] = useState(true);
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const node = viewportRef.current;
    if (!node || !follow) return;
    node.scrollTop = node.scrollHeight;
  }, [lines, follow, expanded]);

  useEffect(() => {
    if (!expanded) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setExpanded(false);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [expanded]);

  function handleScroll() {
    const node = viewportRef.current;
    if (!node) return;
    // Auto-scroll only while the operator is already at the bottom: scrolling
    // up to read an earlier command must not be yanked back by the next line.
    const atBottom = node.scrollHeight - node.scrollTop - node.clientHeight <= 24;
    setFollow(atBottom);
  }

  function scrollToBottom() {
    const node = viewportRef.current;
    if (!node) return;
    node.scrollTop = node.scrollHeight;
    setFollow(true);
  }

  async function copyLog() {
    if (!lines.length) return;
    const ok = await writeClipboard(lines.join("\n"));
    if (!ok) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  const header = (
    <div className="flex h-9 shrink-0 items-center gap-2 border-b border-slate-700/80 bg-slate-800/80 px-3">
      <span className={`h-2 w-2 shrink-0 rounded-full ${running ? "animate-pulse bg-emerald-400" : "bg-slate-500"}`} />
      <span className="text-xs font-medium text-slate-200">{t("settings.systemUpdate.console")}</span>
      <span className="text-[11px] text-slate-400">
        {t("settings.systemUpdate.consoleLineCount", { count: lines.length })}
      </span>
      <div className="ml-auto flex items-center gap-1.5">
        {!follow ? (
          <button
            type="button"
            onClick={scrollToBottom}
            className="rounded border border-slate-600 px-2 py-0.5 text-[11px] text-slate-200 hover:bg-slate-700"
          >
            {t("settings.systemUpdate.consoleBottom")}
          </button>
        ) : null}
        <button
          type="button"
          onClick={() => setFollow(!follow)}
          className={`rounded border px-2 py-0.5 text-[11px] ${
            follow
              ? "border-emerald-500/60 bg-emerald-500/10 text-emerald-300"
              : "border-slate-600 text-slate-300 hover:bg-slate-700"
          }`}
        >
          {t("settings.systemUpdate.consoleFollow")}
        </button>
        <button
          type="button"
          onClick={copyLog}
          disabled={!lines.length}
          className="rounded border border-slate-600 px-2 py-0.5 text-[11px] text-slate-200 hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-40"
        >
          {copied ? t("settings.systemUpdate.consoleCopied") : t("settings.systemUpdate.consoleCopy")}
        </button>
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          className="rounded border border-slate-600 px-2 py-0.5 text-[11px] text-slate-200 hover:bg-slate-700"
        >
          {expanded ? t("settings.systemUpdate.consoleCollapse") : t("settings.systemUpdate.consoleExpand")}
        </button>
      </div>
    </div>
  );

  const viewport = (
    <div
      ref={viewportRef}
      onScroll={handleScroll}
      className={`min-h-0 overflow-auto whitespace-pre-wrap break-all px-3 py-2 font-mono text-[11px] leading-relaxed ${
        expanded ? "flex-1" : "h-72"
      }`}
    >
      {lines.length ? (
        lines.map((line, index) => {
          const { time, text } = splitConsoleLine(line);
          return (
            <div key={index} className="flex gap-2">
              {time ? <span className="shrink-0 text-slate-500">{time}</span> : null}
              <span className={`min-w-0 ${consoleLineClass(text)}`}>{text}</span>
            </div>
          );
        })
      ) : (
        <div className="text-slate-500">{t("settings.systemUpdate.consoleEmpty")}</div>
      )}
    </div>
  );

  if (expanded) {
    return (
      <div className="fixed inset-0 z-[60] flex flex-col bg-slate-950/70 p-3 sm:p-6">
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-slate-700 bg-slate-900 shadow-2xl">
          {header}
          {viewport}
        </div>
      </div>
    );
  }

  return (
    <div className="overflow-hidden rounded-md border border-slate-700 bg-slate-900">
      {header}
      {viewport}
    </div>
  );
}
