"use client";

import { useCallback, useEffect, useState } from "react";
import Image from "next/image";
import { CheckCircle2, Clock3, ExternalLink, Loader2, QrCode, RefreshCw } from "lucide-react";
import { withBasePath } from "@/lib/base-path";
import { useI18n } from "@/lib/i18n";

type TipStatus = "pending" | "claimed" | "confirmed" | "rejected" | "expired";
type TipChannel = "alipay" | "afdian";

type TipIntent = {
  id: string;
  channel?: TipChannel;
  tier: string;
  baseCents: number;
  payableCents: number;
  status: TipStatus;
  createdAt: number;
  expiresAt: number;
  confirmedAt: number | null;
  orderLink?: string;
};

type TipIntentResponse = TipIntent & { serverNow?: number };

export type TipChannels = { alipay: boolean; afdian: boolean };

const TIERS = [
  { id: "19.90", baseCents: 1990, labelKey: "settings.sponsor.amount19" },
  { id: "29.90", baseCents: 2990, labelKey: "settings.sponsor.amount29" },
  { id: "custom", baseCents: null, labelKey: "settings.sponsor.customAmountShort" },
] as const;

type TierId = (typeof TIERS)[number]["id"];

const AMOUNT_PATTERN = /^\d{1,5}(?:\.\d{1,2})?$/;

/** Upstream codes that only mean "no amount free right now". */
const BUSY_ERROR_CODES = new Set(["AMOUNTS_EXHAUSTED", "TOO_MANY_ACTIVE", "RATE_LIMITED"]);

function formatYuan(cents: number) {
  return (cents / 100).toFixed(2);
}

function isActiveStatus(status: TipStatus) {
  return status === "pending" || status === "claimed";
}

/**
 * Sponsor flow backed by the author-hosted tip service.
 *
 * Alipay: every tip gets a unique payable amount (price + 0.01-0.99) so the
 * incoming transfer can be matched automatically.
 * Afdian: the service returns a pay-what-you-want link that pre-fills the
 * exact amount and carries the intent id as custom_order_id, so the webhook
 * confirms the order without any amount juggling. Afdian charges it once and
 * never renews it automatically.
 *
 * Only rendered when `/api/v1/sponsor/tips/intent` reports the service as
 * configured; otherwise the panel keeps showing the fixed-amount QR codes.
 */
export function SponsorAutoPay({ channels }: { channels: TipChannels }) {
  const { t } = useI18n();
  const [channel, setChannel] = useState<TipChannel>(channels.alipay ? "alipay" : "afdian");
  const [tier, setTier] = useState<TierId>("19.90");
  const [customAmount, setCustomAmount] = useState("");
  const [email, setEmail] = useState("");
  const [intent, setIntent] = useState<TipIntent | null>(null);
  const [skewMs, setSkewMs] = useState(0);
  const [now, setNow] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const channelChoices = (["alipay", "afdian"] as const).filter((choice) => channels[choice]);

  useEffect(() => {
    if (channel === "alipay" && !channels.alipay && channels.afdian) setChannel("afdian");
    if (channel === "afdian" && !channels.afdian && channels.alipay) setChannel("alipay");
  }, [channels, channel]);

  const applyIntent = useCallback((data: TipIntentResponse) => {
    setIntent(data);
    if (Number.isFinite(data.serverNow)) {
      setSkewMs(Number(data.serverNow) - Date.now());
    }
    setNow(Date.now());
  }, []);

  const refresh = useCallback(
    async (id: string) => {
      try {
        const res = await fetch(`/api/v1/sponsor/tips/intent?id=${encodeURIComponent(id)}`, { cache: "no-store" });
        const json = await res.json().catch(() => null);
        if (json?.ok && json.data?.id) applyIntent(json.data as TipIntentResponse);
      } catch {
        // polling is best-effort; the manual refresh button covers failures
      }
    },
    [applyIntent],
  );

  useEffect(() => {
    if (!intent || !isActiveStatus(intent.status)) return;
    const timer = window.setInterval(() => void refresh(intent.id), 5000);
    return () => window.clearInterval(timer);
  }, [intent, refresh]);

  useEffect(() => {
    if (!intent || !isActiveStatus(intent.status)) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [intent]);

  const customAmountValid =
    tier !== "custom" || (AMOUNT_PATTERN.test(customAmount.trim()) && Number(customAmount) > 0);

  async function createIntent() {
    if (busy) return;
    if (!customAmountValid) {
      setError(t("settings.sponsor.customAmountInvalid"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/v1/sponsor/tips/intent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          channel,
          tier,
          amount: tier === "custom" ? customAmount.trim() : undefined,
          email: email.trim() || undefined,
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.ok) {
        setError(BUSY_ERROR_CODES.has(json?.code) ? t("settings.sponsor.auto.busy") : t("settings.sponsor.auto.failed"));
        return;
      }
      applyIntent(json.data as TipIntentResponse);
    } catch {
      setError(t("settings.sponsor.auto.failed"));
    } finally {
      setBusy(false);
    }
  }

  async function claimPaid() {
    if (!intent || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/v1/sponsor/tips/intent/claim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: intent.id, email: email.trim() || undefined }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.ok) {
        setError(t("settings.sponsor.auto.failed"));
        return;
      }
      applyIntent(json.data as TipIntentResponse);
    } catch {
      setError(t("settings.sponsor.auto.failed"));
    } finally {
      setBusy(false);
    }
  }

  const serverNow = now > 0 ? now + skewMs : 0;
  const expired = intent
    ? intent.status === "expired" ||
      (isActiveStatus(intent.status) && serverNow > 0 && serverNow >= intent.expiresAt)
    : false;
  const remainingSeconds =
    intent && serverNow > 0 ? Math.max(0, Math.ceil((intent.expiresAt - serverNow) / 1000)) : 0;
  const payable = intent ? formatYuan(intent.payableCents) : "";
  const confirmed = intent?.status === "confirmed";
  const claimed = intent?.status === "claimed";
  const intentChannel: TipChannel = intent?.channel ?? channel;
  const isAfdian = intentChannel === "afdian";

  return (
    <div className="mt-3 space-y-3">
      {channelChoices.length > 1 ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-slate-500">{t("settings.sponsor.auto.channelHint")}</span>
          <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5">
            {channelChoices.map((choice) => {
              const active = choice === channel;
              return (
                <button
                  key={choice}
                  type="button"
                  disabled={Boolean(intent)}
                  onClick={() => {
                    setChannel(choice);
                    setError(null);
                  }}
                  className={`rounded-md px-3 py-1 text-xs font-medium transition-colors disabled:opacity-60 ${
                    active ? "bg-white text-amber-700 shadow-sm" : "text-slate-600 hover:text-slate-800"
                  }`}
                >
                  {t(choice === "afdian" ? "settings.sponsor.auto.channelAfdian" : "settings.sponsor.auto.channelAlipay")}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        {TIERS.map((option) => {
          const active = option.id === tier;
          const displayAmount =
            option.baseCents === null ? t("settings.sponsor.customAmountShort") : `¥${formatYuan(option.baseCents)}`;
          return (
            <button
              key={option.id}
              type="button"
              disabled={Boolean(intent)}
              onClick={() => {
                setTier(option.id);
                setError(null);
              }}
              className={`rounded-lg border px-3 py-2 text-left transition-colors disabled:opacity-60 ${
                active ? "border-amber-300 bg-amber-50/60" : "border-slate-200 bg-white hover:border-amber-200"
              }`}
            >
              <span className="block text-sm font-semibold text-slate-900">{displayAmount}</span>
              <span className="mt-0.5 block text-xs text-slate-600">{t(option.labelKey)}</span>
            </button>
          );
        })}
      </div>

      {tier === "custom" && !intent ? (
        <label className="block text-xs text-slate-600">
          {t("settings.sponsor.auto.customLabel")}
          <input
            value={customAmount}
            onChange={(event) => setCustomAmount(event.target.value)}
            inputMode="decimal"
            placeholder={t("settings.sponsor.customAmountPlaceholder")}
            className="mt-1 w-full rounded-md border border-slate-200 px-3 py-2 text-sm text-slate-800"
          />
        </label>
      ) : null}

      {!intent ? (
        <div className="space-y-2">
          {channel === "alipay" ? (
            <>
              <label className="block text-xs text-slate-600">
                {t("settings.sponsor.auto.emailLabel")}
                <input
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  inputMode="email"
                  placeholder={t("settings.sponsor.emailPlaceholder")}
                  className="mt-1 w-full rounded-md border border-slate-200 px-3 py-2 text-sm text-slate-800"
                />
              </label>
              <p className="text-[11px] leading-4 text-slate-500">{t("settings.sponsor.auto.emailHint")}</p>
            </>
          ) : (
            <p className="text-[11px] leading-4 text-slate-500">{t("settings.sponsor.auto.afdianPayHint")}</p>
          )}
          <button
            type="button"
            onClick={() => void createIntent()}
            disabled={busy || !customAmountValid}
            className="inline-flex items-center gap-1.5 rounded-md bg-amber-500 px-3 py-2 text-sm font-medium text-white transition-colors hover:bg-amber-600 disabled:opacity-60"
          >
            {busy ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : channel === "afdian" ? (
              <ExternalLink className="h-4 w-4" />
            ) : (
              <QrCode className="h-4 w-4" />
            )}
            {t(channel === "afdian" ? "settings.sponsor.auto.afdianGenerate" : "settings.sponsor.auto.generate")}
          </button>
        </div>
      ) : (
        <div
          className={`grid grid-cols-1 gap-3 ${
            isAfdian ? "" : "md:grid-cols-[minmax(0,1fr)_180px]"
          }`}
        >
          <div className="min-w-0">
            <div className="flex flex-wrap items-baseline gap-2">
              <span className="text-2xl font-semibold text-slate-900">¥{payable}</span>
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                  confirmed
                    ? "bg-emerald-50 text-emerald-700"
                    : expired
                      ? "bg-slate-100 text-slate-500"
                      : "bg-amber-50 text-amber-700"
                }`}
              >
                {confirmed ? (
                  <CheckCircle2 className="h-3 w-3" />
                ) : expired ? null : (
                  <Clock3 className="h-3 w-3" />
                )}
                {confirmed
                  ? t("settings.sponsor.auto.confirmed")
                  : expired
                    ? t("settings.sponsor.auto.expired")
                    : claimed
                      ? t("settings.sponsor.auto.claimed")
                      : t("settings.sponsor.auto.pending")}
              </span>
            </div>

            {confirmed ? (
              <p className="mt-2 text-xs leading-5 text-emerald-700">{t("settings.sponsor.auto.confirmedThanks")}</p>
            ) : expired ? (
              <p className="mt-2 text-xs leading-5 text-slate-500">{t("settings.sponsor.auto.expiredHint")}</p>
            ) : (
              <>
                <p className="mt-2 text-sm font-medium text-slate-800">
                  {t("settings.sponsor.auto.payAmount", { amount: payable })}
                </p>
                <p className="mt-1 text-[11px] leading-4 text-slate-500">
                  {t(isAfdian ? "settings.sponsor.auto.afdianWaiting" : "settings.sponsor.auto.payHint")}
                </p>
                {remainingSeconds > 0 ? (
                  <p className="mt-1 text-[11px] text-slate-400">
                    {t("settings.sponsor.auto.expiresIn", {
                      minutes: Math.floor(remainingSeconds / 60),
                      seconds: remainingSeconds % 60,
                    })}
                  </p>
                ) : null}
              </>
            )}

            {isAfdian && !confirmed && !expired ? (
              intent.orderLink ? (
                <a
                  href={intent.orderLink}
                  target="_blank"
                  rel="noreferrer"
                  className="mt-3 inline-flex items-center gap-1.5 rounded-md bg-amber-500 px-3 py-2 text-sm font-medium text-white transition-colors hover:bg-amber-600"
                >
                  <ExternalLink className="h-4 w-4" />
                  {t("settings.sponsor.auto.afdianOpen", { amount: payable })}
                </a>
              ) : (
                <p className="mt-3 text-xs text-rose-600">{t("settings.sponsor.auto.afdianLinkMissing")}</p>
              )
            ) : null}

            <div className="mt-3 flex flex-wrap gap-2">
              {!isAfdian && !confirmed && !expired ? (
                <button
                  type="button"
                  onClick={() => void claimPaid()}
                  disabled={busy}
                  className="inline-flex items-center gap-1.5 rounded-md border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-medium text-amber-800 transition-colors hover:bg-amber-100 disabled:opacity-60"
                >
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  {t("settings.sponsor.auto.claim")}
                </button>
              ) : null}
              {!confirmed && !expired ? (
                <button
                  type="button"
                  onClick={() => void refresh(intent.id)}
                  disabled={busy}
                  className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 px-3 py-1.5 text-xs text-slate-600 transition-colors hover:bg-slate-50 disabled:opacity-60"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  {t("settings.sponsor.auto.refresh")}
                </button>
              ) : null}
              {confirmed || expired ? (
                <button
                  type="button"
                  onClick={() => {
                    setIntent(null);
                    setError(null);
                  }}
                  className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 px-3 py-1.5 text-xs text-slate-600 transition-colors hover:bg-slate-50"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  {t("settings.sponsor.auto.regenerate")}
                </button>
              ) : null}
            </div>
          </div>

          {!isAfdian && !confirmed && !expired ? (
            <div className="rounded-lg border border-slate-200 p-2">
              <span className="relative block aspect-square w-full">
                <Image
                  src={withBasePath("/reward/alipay-custom.jpg")}
                  alt={t("settings.sponsor.auto.qrHint", { amount: payable })}
                  fill
                  sizes="180px"
                  unoptimized
                  className="object-contain"
                />
              </span>
              <p className="mt-2 text-center text-[11px] leading-4 text-slate-500">
                {t("settings.sponsor.auto.qrHint", { amount: payable })}
              </p>
            </div>
          ) : null}
        </div>
      )}

      {error ? <p className="text-xs text-rose-600">{error}</p> : null}
      {tier === "29.90" ? (
        <p className="rounded-md border border-amber-200 bg-amber-50/70 px-2.5 py-2 text-[11px] leading-4 text-amber-800">
          {t("settings.sponsor.amount29Benefit")}
        </p>
      ) : null}
    </div>
  );
}
