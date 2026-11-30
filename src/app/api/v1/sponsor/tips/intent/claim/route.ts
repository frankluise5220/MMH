import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/server/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const INTENT_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/;
const UPSTREAM_TIMEOUT_MS = 10_000;

function tipServerBase(): string | null {
  const raw = process.env.MMH_TIP_SERVER_URL?.trim();
  if (!raw) return null;
  return raw.replace(/\/+$/, "");
}

/**
 * "I have paid" — marks the intent as claimed at the tip service. The amount
 * stays reserved; the statement import still decides whether money arrived.
 */
export async function POST(req: NextRequest) {
  const base = tipServerBase();
  if (!base) {
    return NextResponse.json(
      { ok: false, code: "TIP_SERVICE_UNAVAILABLE", error: "Tip service is not configured." },
      { status: 503 },
    );
  }

  const currentUser = await getCurrentUser();
  if (!currentUser) {
    return NextResponse.json({ ok: false, code: "UNAUTHORIZED", error: "Authentication is required." }, { status: 401 });
  }

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const id = typeof body?.id === "string" ? body.id.trim() : "";
  const email = typeof body?.email === "string" ? body.email.trim() : "";
  if (!INTENT_ID_PATTERN.test(id)) {
    return NextResponse.json({ ok: false, code: "INVALID_INTENT_ID", error: "Invalid tip id." }, { status: 400 });
  }

  try {
    const response = await fetch(`${base}/api/intents/${encodeURIComponent(id)}/claim`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: email || undefined }),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      cache: "no-store",
    });
    const payload = await response.json().catch(() => null);
    if (payload && typeof payload === "object") {
      return NextResponse.json(payload, { status: response.status });
    }
    return NextResponse.json(
      { ok: false, code: "TIP_SERVICE_ERROR", error: "Unexpected response from tip service." },
      { status: 502 },
    );
  } catch {
    return NextResponse.json(
      { ok: false, code: "TIP_SERVICE_UNREACHABLE", error: "Tip service is unreachable." },
      { status: 502 },
    );
  }
}
