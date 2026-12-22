import { prisma } from "@/lib/db/prisma";

/**
 * MMH <-> tip-server data link for sponsor tips.
 *
 * The tip-server is an independent, author-hosted service with its own SQLite
 * file. To "recognise the donor", MMH passes the signed-in user id when it
 * creates an intent (the id comes from the server session, never from the
 * browser). Once the author reconciles the Alipay statement and the intent is
 * confirmed, MMH polls the intent and writes the confirmation back onto the
 * local SponsorTipIntent that carries the same userId.
 *
 * The service is optional: every helper degrades silently when it is not
 * configured or unreachable, so the static-QR / manual flow keeps working.
 */

const UPSTREAM_TIMEOUT_MS = 10_000;
const INTENT_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/;

function tipServerBase(): string | null {
  const raw = process.env.MMH_TIP_SERVER_URL?.trim();
  if (!raw) return null;
  return raw.replace(/\/+$/, "");
}

export type TipIntentState = {
  id: string;
  status: string;
  confirmedAt: number | null;
};

export type CreateTipIntentInput = {
  amountCents: number;
  email: string;
  mmhUserId: string;
  tier?: string;
};

function parseIntentState(data: unknown): TipIntentState | null {
  if (!data || typeof data !== "object") return null;
  const record = data as Record<string, unknown>;
  if (typeof record.id !== "string" || !INTENT_ID_PATTERN.test(record.id)) return null;
  return {
    id: record.id,
    status: typeof record.status === "string" ? record.status : "pending",
    confirmedAt: typeof record.confirmedAt === "number" ? record.confirmedAt : null,
  };
}

/** Creates a tip intent carrying the MMH user id. Returns null on any failure. */
export async function createTipIntent(input: CreateTipIntentInput): Promise<TipIntentState | null> {
  const base = tipServerBase();
  if (!base) return null;
  try {
    const response = await fetch(`${base}/api/intents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        amountCents: input.amountCents,
        email: input.email,
        mmhUserId: input.mmhUserId,
        tier: input.tier ?? "custom",
        source: "mmh",
      }),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      cache: "no-store",
    });
    if (!response.ok) return null;
    const json = await response.json().catch(() => null);
    return parseIntentState(json?.data);
  } catch {
    return null;
  }
}

/** Reads one intent's current state. Returns null on any failure. */
export async function getTipIntent(id: string): Promise<TipIntentState | null> {
  const base = tipServerBase();
  if (!base || !INTENT_ID_PATTERN.test(id)) return null;
  try {
    const response = await fetch(`${base}/api/intents/${encodeURIComponent(id)}`, {
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      cache: "no-store",
    });
    if (!response.ok) return null;
    const json = await response.json().catch(() => null);
    return parseIntentState(json?.data);
  } catch {
    return null;
  }
}

/**
 * Pulls confirmed intents from the tip-server and writes the confirmation back
 * onto matching local SponsorTipIntent rows. Called from the system task loop,
 * so a confirmation is reflected without any UI interaction.
 */
export async function syncSponsorTipsFromTipServer(): Promise<{ checked: number; confirmed: number }> {
  if (!tipServerBase()) return { checked: 0, confirmed: 0 };

  const pending = await prisma.sponsorTipIntent.findMany({
    where: { tipIntentId: { not: null }, status: { in: ["pending", "claimed"] } },
    select: { id: true, tipIntentId: true },
    take: 200,
  });

  let confirmed = 0;
  for (const row of pending) {
    if (!row.tipIntentId) continue;
    const intent = await getTipIntent(row.tipIntentId);
    if (intent?.status !== "confirmed") continue;
    await prisma.sponsorTipIntent.update({
      where: { id: row.id },
      data: {
        status: "confirmed",
        confirmedAt: intent.confirmedAt ? new Date(intent.confirmedAt) : new Date(),
      },
    });
    confirmed += 1;
  }
  return { checked: pending.length, confirmed };
}
