"use client";

/**
 * 备份包体检页面
 *
 * 列出每个备份位置里的包：类型、大小、加密与否、属于哪本账簿，以及最关键的
 * ——能不能恢复到当前这套部署。
 *
 * 自动备份配了 WebDAV / FTP / SMB 时，同一个页面会把那边也扫一遍，
 * 本地和远程分成两张卡片，各自统计各自的问题。
 *
 * 纯只读。入口：设置 → 系统与维护 → 备份包体检（catalog id: backup-inspect）。
 */
import { useEffect, useMemo, useState } from "react";

import { withBasePath } from "@/lib/base-path";
import { useI18n } from "@/lib/i18n";

type Inspection = {
  name: string;
  sizeBytes: number;
  modifiedAt: string;
  packageType: string;
  container: string;
  encrypted: boolean;
  householdName: string;
  backupScope: string;
  exportedAt: string;
  restorableHere: boolean;
  parsed: boolean;
  reason: string;
};

type InspectionSource = {
  kind: "local" | "remote";
  destination: string;
  location: string;
  ok: boolean;
  error: string | null;
  files: Inspection[];
  totalBytes: number;
  restorableCount: number;
  unparsedCount: number;
};

type InspectScope = "all" | "local" | "remote";

type InspectResponse = {
  ok: boolean;
  engine?: string;
  scope?: string;
  sources?: InspectionSource[];
  error?: string;
  code?: string;
};

function destinationLabel(destination: string, localLabel: string) {
  switch (destination) {
    case "webdav":
      return "WebDAV";
    case "ftp":
      return "FTP";
    case "smb":
      return "SMB";
    default:
      return localLabel;
  }
}

function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

function formatTime(iso: string) {
  if (!iso) return "-";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, { hour12: false });
}

function SourceCard({ source }: { source: InspectionSource }) {
  const { t } = useI18n();
  // 未解析的包不进「不可恢复」：不是恢复不了，是还没看（远程只解析最近几个）。
  // 把它们算进分母会让人以为远程的包大半坏了。
  const unrestorable = source.files.filter((file) => file.parsed && !file.restorableHere).length;

  function packageTypeLabel(file: Inspection) {
    if (!file.parsed) return t("settings.backupInspect.typeUnparsed");
    if (file.container === "sqlite-snapshot") return t("settings.backupInspect.typeSnapshot");
    if (file.packageType.includes("sqlite")) return t("settings.backupInspect.typeSnapshot");
    if (file.packageType === "unknown") return t("settings.backupInspect.typeUnknown");
    return t("settings.backupInspect.typeRow");
  }

  return (
    <section className="rounded-2xl bg-white shadow-sm ring-1 ring-slate-200">
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-slate-100 px-4 py-2.5">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-sm font-semibold text-slate-950">
            {source.kind === "remote"
              ? destinationLabel(source.destination, t("settings.backupInspect.destinationLocal"))
              : t("settings.backupInspect.destinationLocal")}
            <span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[11px] font-normal text-slate-600">
              {t("settings.backupInspect.cardFiles", {
                count: source.files.length,
                size: formatBytes(source.totalBytes),
              })}
            </span>
            {source.unparsedCount > 0 ? (
              <span className="rounded-md bg-amber-50 px-1.5 py-0.5 text-[11px] font-normal text-amber-700">
                {t("settings.backupInspect.cardUnparsed", { count: source.unparsedCount })}
              </span>
            ) : null}
          </div>
          <div className="mt-0.5 break-all text-[11px] text-slate-500">{source.location}</div>
        </div>
        {source.ok ? (
          <div className="flex shrink-0 items-center gap-2 text-[11px]">
            <span className="text-emerald-700">
              {t("settings.backupInspect.cardRestorable", { count: source.restorableCount })}
            </span>
            <span className="text-slate-400">/</span>
            <span className={unrestorable > 0 ? "text-rose-600" : "text-slate-400"}>
              {t("settings.backupInspect.cardUnrestorable", { count: unrestorable })}
            </span>
          </div>
        ) : null}
      </div>

      {!source.ok ? (
        <div className="px-4 py-4 text-[12px] leading-5 text-rose-700">{source.error}</div>
      ) : source.files.length === 0 ? (
        <div className="px-4 py-5 text-sm text-slate-500">{t("settings.backupInspect.empty")}</div>
      ) : (
        <div className="divide-y divide-slate-100">
          {source.files.map((file) => (
            <div key={file.name} className="px-4 py-2.5">
              <div className="flex flex-wrap items-start justify-between gap-1.5">
                <div className="min-w-0 break-all font-mono text-[12px] text-slate-800">
                  {file.name}
                </div>
                {!file.parsed ? (
                  <span className="shrink-0 rounded-md bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-600">
                    {t("settings.backupInspect.statusUnparsed")}
                  </span>
                ) : file.restorableHere ? (
                  <span className="shrink-0 rounded-md bg-emerald-50 px-1.5 py-0.5 text-[11px] font-medium text-emerald-700">
                    {t("settings.backupInspect.statusRestorable")}
                  </span>
                ) : (
                  <span className="shrink-0 rounded-md bg-rose-50 px-1.5 py-0.5 text-[11px] font-medium text-rose-700">
                    {t("settings.backupInspect.statusUnrestorable")}
                  </span>
                )}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-slate-500">
                <span>{formatBytes(file.sizeBytes)}</span>
                <span>·</span>
                <span>{formatTime(file.modifiedAt)}</span>
                <span>·</span>
                <span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-slate-700">
                  {packageTypeLabel(file)}
                </span>
                {file.encrypted ? (
                  <span className="rounded-md bg-amber-50 px-1.5 py-0.5 text-amber-700">
                    {t("settings.backupInspect.encrypted")}
                  </span>
                ) : null}
                {file.householdName ? (
                  <span>
                    {t("settings.backupInspect.colHousehold")}：{file.householdName}
                  </span>
                ) : null}
              </div>
              <div className="mt-1 text-[11px] leading-5 text-slate-600">{file.reason}</div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

export default function BackupInspectPage() {
  const { t } = useI18n();
  const [scope, setScope] = useState<InspectScope>("all");
  const [data, setData] = useState<InspectResponse | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    fetch(withBasePath(`/api/v1/settings/backup/inspect?target=${scope}`), { cache: "no-store" })
      .then(async (response) => {
        const json = (await response.json()) as InspectResponse;
        if (cancelled) return;
        if (json.ok) {
          setData(json);
        } else {
          setData(null);
          setError(json.error ?? t("settings.backupInspect.loadFailedHttp", { status: response.status }));
        }
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setData(null);
          setError(cause instanceof Error ? cause.message : t("settings.backupInspect.loadFailed"));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [scope, t]);

  const scopeOptions: { value: InspectScope; label: string }[] = [
    { value: "all", label: t("settings.backupInspect.scopeAll") },
    { value: "local", label: t("settings.backupInspect.scopeLocal") },
    { value: "remote", label: t("settings.backupInspect.scopeRemote") },
  ];

  const sources = useMemo(() => data?.sources ?? [], [data]);
  const files = useMemo(() => sources.flatMap((source) => source.files), [sources]);
  const restorable = files.filter((file) => file.restorableHere).length;
  // 未解析的包既不算可恢复也不算不可恢复：多半只是超过解析上限或读失败，
  // 把它们混进「不可恢复」会让红字失去意义。
  const blocked = files.filter((file) => file.parsed && !file.restorableHere).length;
  const unparsed = files.filter((file) => !file.parsed).length;
  const failedSources = sources.filter((source) => !source.ok);

  return (
    <div className="h-full overflow-y-auto bg-slate-100 px-3 py-3">
      <div className="mx-auto max-w-5xl space-y-3 pb-6">
        <section className="rounded-2xl bg-gradient-to-br from-slate-950 to-indigo-700 px-4 py-4 text-white shadow-sm">
          <div className="text-lg font-semibold">{t("settings.backupInspect.title")}</div>
          <div className="mt-1 text-xs leading-5 text-indigo-100">
            {t("settings.backupInspect.subtitle")}
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            {scopeOptions.map((option) => (
              <button
                key={option.value}
                type="button"
                onClick={() => setScope(option.value)}
                className={`rounded-lg px-2.5 py-1 text-[11px] transition ${
                  scope === option.value
                    ? "bg-white text-slate-900"
                    : "bg-white/10 text-indigo-50 hover:bg-white/20"
                }`}
              >
                {option.label}
              </button>
            ))}
            {data?.engine ? (
              <span className="ml-1 text-[11px] text-indigo-200">
                {t("settings.backupInspect.engine", { engine: data.engine })}
              </span>
            ) : null}
          </div>
        </section>

        {loading ? (
          <section className="rounded-2xl bg-white px-4 py-6 text-sm text-slate-500 shadow-sm ring-1 ring-slate-200">
            {t("settings.backupInspect.loading")}
          </section>
        ) : null}

        {error ? (
          <section className="rounded-2xl bg-rose-50 px-4 py-4 text-sm text-rose-700 shadow-sm ring-1 ring-rose-200">
            {error}
          </section>
        ) : null}

        {data?.ok ? (
          <section className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <div className="rounded-xl bg-white px-3 py-2.5 shadow-sm ring-1 ring-slate-200">
              <div className="text-[11px] text-slate-500">{t("settings.backupInspect.statPackages")}</div>
              <div className="mt-0.5 text-lg font-semibold text-slate-900">{files.length}</div>
            </div>
            <div className="rounded-xl bg-white px-3 py-2.5 shadow-sm ring-1 ring-slate-200">
              <div className="text-[11px] text-slate-500">{t("settings.backupInspect.statRestorable")}</div>
              <div className="mt-0.5 text-lg font-semibold text-emerald-600">{restorable}</div>
            </div>
            <div className="rounded-xl bg-white px-3 py-2.5 shadow-sm ring-1 ring-slate-200">
              <div className="text-[11px] text-slate-500">{t("settings.backupInspect.statUnrestorable")}</div>
              <div className={`mt-0.5 text-lg font-semibold ${blocked > 0 ? "text-rose-600" : "text-slate-400"}`}>
                {blocked}
              </div>
            </div>
            <div className="rounded-xl bg-white px-3 py-2.5 shadow-sm ring-1 ring-slate-200">
              <div className="text-[11px] text-slate-500">{t("settings.backupInspect.statUnparsed")}</div>
              <div className={`mt-0.5 text-lg font-semibold ${unparsed > 0 ? "text-amber-600" : "text-slate-400"}`}>
                {unparsed}
              </div>
            </div>
          </section>
        ) : null}

        {data?.ok && sources.length === 0 ? (
          <section className="rounded-2xl bg-white px-4 py-6 text-sm text-slate-500 shadow-sm ring-1 ring-slate-200">
            {t("settings.backupInspect.noRemote")}
          </section>
        ) : null}

        {failedSources.length > 0 ? (
          <section className="rounded-2xl bg-amber-50 px-4 py-3 text-[12px] leading-5 text-amber-800 shadow-sm ring-1 ring-amber-200">
            {t("settings.backupInspect.failedSources", { count: failedSources.length })}
            {failedSources.some((source) => source.kind === "remote")
              ? ` ${t("settings.backupInspect.failedRemoteHint")}`
              : ""}
          </section>
        ) : null}

        {sources.map((source) => (
          <SourceCard key={`${source.kind}-${source.destination}-${source.location}`} source={source} />
        ))}

        {data?.ok ? (
          <div className="px-1 text-[11px] leading-5 text-slate-500">
            {t("settings.backupInspect.manualHint")}
          </div>
        ) : null}
      </div>
    </div>
  );
}
