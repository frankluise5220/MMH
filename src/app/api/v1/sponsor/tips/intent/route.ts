import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/server/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Tiers offered on the sponsor page; the value is the base price in cents. */
const TIER_BASE_CENTS: Record<string, number> = {
  "9.90": 990,
  "19.90": 1990,
  "29.90": 2990,
};

const AMOUNT_PATTERN = /^\d{1,5}(?:\.\d{1,2})?$/;
const MAX_AMOUNT = 99999.99;
const MIN_AMOUNT_CENTS = 100;
const INTENT_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/;
const UPSTREAM_TIMEOUT_MS = 10_000;

/**
 * Author-hosted tip service. Kept server-side on purpose: the browser never
 * learns the service address, and the instance can keep working (falling back
 * to the fixed-amount QR codes) when the variable is not configured.
 */
function tipServerBase(): string | null {
  const raw = process.env.MMH_TIP_SERVER_URL?.trim();
  if (!raw) return null;
  return raw.replace(/\/+$/, "");
}

function unavailable() {
  return NextResponse.json(
    { ok: false, code: "TIP_SERVICE_UNAVAILABLE", error: "Tip service is not configured." },
    { status: 503 },
  );
}

async function upstream(path: string, init?: RequestInit) {
  const base = tipServerBase();
  if (!base) return null;
  const response = await fetch(`${base}${path}`, {
    ...init,
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
    cache: "no-store",
  });
  const payload = await response.json().catch(() => null);
  return { status: response.status, payload };
}

function forward(result: { status: number; payload: unknown }) {
  if (result.payload && typeof result.payload === "object") {
    return NextResponse.json(result.payload, { status: result.status });
  }
  return NextResponse.json(
    { ok: false, code: "TIP_SERVICE_ERROR", error: "Unexpected response from tip service." },
    { status: 502 },
  );
}

/** GET returns availability, or the current state of one intent when `id` is set. */
export async function GET(req: NextRequest) {
  const id = req.nextUrl.searchParams.get("id");
  if (!id) {
    if (!tipServerBase()) {
      return NextResponse.json({ ok: true, data: { available: false, channels: { alipay: false, afdian: false } } });
    }
    try {
      const result = await upstream("/api/channels");
      const data = (result?.payload as {
        data?: { alipay?: { enabled?: boolean }; afdian?: { enabled?: boolean } };
      } | null)?.data;
      const alipay = Boolean(data?.alipay?.enabled);
      const afdian = Boolean(data?.afdian?.enabled);
      return NextResponse.json({ ok: true, data: { available: alipay || afdian, channels: { alipay, afdian } } });
    } catch {
      // An unreachable service must fall back to the fixed-amount QR codes
      // instead of leaving the panel with a channel that cannot create intents.
      return NextResponse.json({ ok: true, data: { available: false, channels: { alipay: false, afdian: false } } });
    }
  }
  if (!INTENT_ID_PATTERN.test(id)) {
    return NextResponse.json({ ok: false, code: "INVALID_INTENT_ID", error: "Invalid tip id." }, { status: 400 });
  }
  try {
    const result = await upstream(`/api/intents/${encodeURIComponent(id)}`);
    if (!result) return unavailable();
    return forward(result);
  } catch {
    return NextResponse.json(
      { ok: false, code: "TIP_SERVICE_UNREACHABLE", error: "Tip service is unreachable." },
      { status: 502 },
    );
  }
}

/**
 * POST creates a tip intent: the service picks a unique payable amount (base
 * price plus a 0.01-0.99 tail) so the incoming transfer can be matched later.
 */
export async function POST(req: NextRequest) {
  if (!tipServerBase()) return unavailable();

  const currentUser = await getCurrentUser();
  if (!currentUser) {
    return NextResponse.json({ ok: false, code: "UNAUTHORIZED", error: "Authentication is required." }, { status: 401 });
  }

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const tier = typeof body?.tier === "string" ? body.tier.trim() : "";
  const email = typeof body?.email === "string" ? body.email.trim() : "";
  const rawChannel = typeof body?.channel === "string" ? body.channel.trim() : "";
  if (rawChannel && rawChannel !== "alipay" && rawChannel !== "afdian") {
    return NextResponse.json({ ok: false, code: "INVALID_CHANNEL", error: "Unknown tip channel." }, { status: 400 });
  }
  const channel = rawChannel === "afdian" ? "afdian" : "alipay";

  let baseCents: number;
  if (tier === "custom") {
    const amount = typeof body?.amount === "string" ? body.amount.trim() : "";
    if (!AMOUNT_PATTERN.test(amount)) {
      return NextResponse.json(
        { ok: false, code: "INVALID_AMOUNT", error: "Enter a valid amount with up to 2 decimals." },
        { status: 400 },
      );
    }
    const numeric = Number(amount);
    if (!Number.isFinite(numeric) || numeric <= 0 || numeric > MAX_AMOUNT) {
      return NextResponse.json({ ok: false, code: "INVALID_AMOUNT", error: "Amount is out of range." }, { status: 400 });
    }
    baseCents = Math.round(numeric * 100);
    if (baseCents < MIN_AMOUNT_CENTS) {
      return NextResponse.json({ ok: false, code: "INVALID_AMOUNT", error: "Amount is too small." }, { status: 400 });
    }
  } else {
    const known = TIER_BASE_CENTS[tier];
    if (!known) {
      return NextResponse.json({ ok: false, code: "INVALID_TIER", error: "Unknown tip tier." }, { status: 400 });
    }
    baseCents = known;
  }

  try {
    const result = await upstream("/api/intents", {
      method: "POST",
      body: JSON.stringify({ amountCents: baseCents, tier: tier || "custom", channel, email: email || undefined, source: "mmh" }),
    });
    if (!result) return unavailable();
    return forward(result);
  } catch {
    return NextResponse.json(
      { ok: false, code: "TIP_SERVICE_UNREACHABLE", error: "Tip service is unreachable." },
      { status: 502 },
    );
  }
}
