/**
 * Client for the external mmh-registration service.
 *
 * The mmh-registration service is a standalone Node process that issues the
 * global, platform-independent principalId for MMH. It is intentionally kept
 * separate from the MMH app: it does not authenticate MMH users and does not
 * store ledger data. This module only needs to create a principal plus an
 * email login identity so the local user can be tied to a central identity.
 *
 * API contract (verified against the deployed service):
 *   POST {baseUrl}/v1/registrations
 *     body: { displayName?, identity?:{ provider, issuer?, subject, displayName? },
 *             installation?:{ platform, deviceName?, publicKey } }
 *     -> 201 { ok:true, data:{ principalId, identityId, installationId, createdAt } }
 *     -> error { ok:false, code, error } (401 UNAUTHORIZED, 400 VALIDATION_ERROR,
 *        409 IDENTITY_ALREADY_BOUND / INSTALLATION_ALREADY_BOUND, ...)
 * All /v1 endpoints require `Authorization: Bearer <token>`.
 *
 * Ledger inventory report. Deployments are independent self-hosted instances, so
 * the central service cannot discover on its own how many ledger users an MMH
 * account is bound to; the app pushes a snapshot on bind/unbind, ledger change
 * and a 6-hour heartbeat.
 *   POST {baseUrl}/v1/installations
 *     body: { installationId, platform, reportedAt, installation?:{ platform, publicKey },
 *             households: [{ householdId, createdAt, memberCount, mmhMemberCount,
 *                            mmhBindings:[{ principalId, userCount }] }],
 *             principals: [{ principalId, userCount, householdIds[] }] }
 *     -> any 2xx is accepted (empty body is fine)
 *     -> error { ok:false, code, error } (401 UNAUTHORIZED, 400 VALIDATION_ERROR);
 *        an explicit `ok:false` is honored even on a 2xx
 *   Semantics: upsert the deployment's WHOLE inventory keyed by
 *   `installationId` — every call replaces the previous snapshot, so repeats
 *   are idempotent and a missed call self-heals on the next one. No ledger or
 *   member names are sent, only ids and counts.
 *   Until the endpoint exists the app logs a warning and continues.
 */

import "@/lib/net/prefer-ipv4";
import {
  getInstallationPublicKey,
  rememberCentralInstallationId,
} from "@/lib/server/installation-id";

/**
 * The registration service answers in English with machine codes. Map the
 * user-facing ones to Chinese so the MMH UI never leaks raw English — the code
 * is the stable contract, the message is presentation. Anything not mapped
 * falls back to the caller's own localized copy, never the raw English string.
 */
const REGISTRATION_ERROR_MESSAGES: Record<string, string> = {
  PRINCIPAL_NOT_FOUND: "该邮箱未注册 MMH 账户",
  IDENTITY_ALREADY_BOUND: "该邮箱已注册 MMH 账户",
  INVALID_CREDENTIALS: "邮箱或密码错误",
  PASSWORD_NOT_SET: "该账户尚未设置密码",
  PRINCIPAL_DISABLED: "该账户已被禁用",
  INSTALLATION_ALREADY_BOUND: "该设备已注册",
};

/** Localizes a registration-service error code to Chinese, else returns null. */
function localizeRegistrationError(code: string | undefined): string | null {
  if (!code) return null;
  return REGISTRATION_ERROR_MESSAGES[code] ?? null;
}

interface RegistrationConfig {
  baseUrl: string;
  apiToken: string;
}

/**
 * Built-in defaults for the official mmh-registration service.
 *
 * MMH membership is platform-independent by design: the same central service
 * backs fnOS, Synology, Docker and Windows desktop installs alike, and nothing
 * in this module branches on the channel. What used to be platform-dependent
 * was only *where the defaults came from* — the Synology and fnOS package
 * builders baked these two values into the env file they generate, while the
 * Docker image and the desktop installer shipped nothing at all, so those
 * installs could never use MMH sign-in (every attempt failed with
 * REGISTRATION_NOT_CONFIGURED). Keeping the fallback in the one module that
 * reads the config makes every channel behave the same out of the box.
 *
 * Env vars still win, so a private registration service remains a one-line
 * change. To switch MMH off entirely — a self-hosted or offline install that
 * must never call out to the central service — set
 * MMH_REGISTRATION_DISABLED=1 rather than blanking the two values.
 */
const DEFAULT_REGISTRATION_BASE_URL = "https://fnapp.floatingice.win:10101";
const DEFAULT_REGISTRATION_API_TOKEN = "3f91f7ff3e2dd134b66f08c69cc4ec43e84bb0b268729f0a1ee846ee23c7919e";

/** Reads an env var as trimmed text; a missing or blank value reads as "". */
function readRegistrationEnv(key: string): string {
  return (process.env[key] ?? "").trim();
}

/** Explicit opt-out, because blanking the two values now falls back to defaults. */
function isRegistrationDisabled(): boolean {
  const raw = readRegistrationEnv("MMH_REGISTRATION_DISABLED").toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

function getRegistrationConfig(): RegistrationConfig {
  if (isRegistrationDisabled()) return { baseUrl: "", apiToken: "" };
  const baseUrl = (readRegistrationEnv("MMH_REGISTRATION_API_URL") || DEFAULT_REGISTRATION_BASE_URL).replace(/\/+$/, "");
  const apiToken = readRegistrationEnv("MMH_REGISTRATION_API_TOKEN") || DEFAULT_REGISTRATION_API_TOKEN;
  return { baseUrl, apiToken };
}

/** True only when both the URL and the bearer token are configured. */
export function isRegistrationConfigured(): boolean {
  const { baseUrl, apiToken } = getRegistrationConfig();
  return baseUrl.length > 0 && apiToken.length > 0;
}

interface RegisterEmailPrincipalResult {
  ok: boolean;
  principalId?: string;
  identityId?: string | null;
  createdAt?: string;
  /**
   * Installation id ASSIGNED BY THE SERVICE for this deployment, present when the
   * request carried an `installation` block. The service only knows an
   * installation once a registration has registered it, and ledger-inventory
   * reports are keyed by this value — so it is what the inventory must report
   * against, not the locally generated fallback.
   */
  installationId?: string | null;
  status?: number;
  code?: string;
  error?: string;
}

/** MMH_DEPLOY_TARGET (fnos / windows / ...) when provided, else the Node platform. */
export function mmhDeploymentPlatform(): string {
  const target = readRegistrationEnv("MMH_DEPLOY_TARGET").toLowerCase();
  return target || process.platform;
}

/**
 * Creates a principal with an email login identity in the registration service.
 *
 * The identity uses provider="email", issuer="mmh", subject=<email>, so the
 * same email can only be bound once across all MMH deployments that share the
 * registration service. Both the principal and the identity use the normalized
 * email as their display name: an MMH account's username IS its email, so the
 * directory list can never drift from the address that actually signs in.
 *
 * The request also registers THIS deployment with the service (`installation`
 * block, carrying the persisted deployment public key). That is what makes the
 * service willing to accept later `POST /v1/installations` inventory reports —
 * it refuses them with `VALIDATION_ERROR: installation.publicKey is required`
 * for any installation it has not seen, and answering an id it does not know
 * with a complaint about the key is misleading enough to cost hours. It also
 * allocates the installation id the reports must be keyed by, returned here.
 */
export async function registerEmailPrincipal(params: {
  email: string;
}): Promise<RegisterEmailPrincipalResult> {
  const { baseUrl, apiToken } = getRegistrationConfig();
  if (!baseUrl || !apiToken) {
    return {
      ok: false,
      status: 503,
      code: "REGISTRATION_NOT_CONFIGURED",
      error: "本部署未启用 MMH 账号服务。",
    };
  }

  const email = params.email.trim().toLowerCase();
  const publicKey = await getInstallationPublicKey();
  const body = {
    displayName: email,
    identity: {
      provider: "email",
      issuer: "mmh",
      subject: email,
      displayName: email,
    },
    ...(publicKey
      ? { installation: { platform: mmhDeploymentPlatform(), publicKey } }
      : {}),
  };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);

  let response: Response;
  try {
    response = await fetch(`${baseUrl}/v1/registrations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiToken}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (error) {
    clearTimeout(timeout);
    const timedOut = error instanceof Error && error.name === "AbortError";
    const detail = error instanceof Error && error.message && error.message !== "fetch failed"
      ? ` (${error.message})`
      : "";
    return {
      ok: false,
      status: 503,
      code: "REGISTRATION_SERVICE_UNREACHABLE",
      error: timedOut
        ? "The MMH registration service timed out after 8 seconds. Check DNS, HTTPS egress, and proxy settings."
        : `The MMH registration service is unreachable${detail}. Check DNS, HTTPS egress, and proxy settings.`,
    };
  }
  clearTimeout(timeout);

  interface RegistrationPayload {
    ok?: boolean;
    data?: { principalId?: string; identityId?: string; installationId?: string; createdAt?: string };
    code?: string;
    error?: string;
  }

  let payload: RegistrationPayload | null = null;
  try {
    const raw = (await response.json()) as unknown;
    if (raw && typeof raw === "object") payload = raw as RegistrationPayload;
  } catch {
    payload = null;
  }

  if (!response.ok || !payload?.ok) {
    return {
      ok: false,
      status: response.status,
      code: typeof payload?.code === "string" ? payload.code : "REGISTRATION_SERVICE_ERROR",
      error: localizeRegistrationError(typeof payload?.code === "string" ? payload.code : undefined)
        ?? (typeof payload?.error === "string" ? payload.error : `Registration service returned HTTP ${response.status}.`),
    };
  }

  const centralInstallationId = typeof payload.data?.installationId === "string"
    ? payload.data.installationId.trim() || null
    : null;
  // Persist it before returning: inventory reports are keyed by the service's id
  // for this deployment, and the caller's next step (binding) may be what
  // triggers the first report.
  if (centralInstallationId) {
    await rememberCentralInstallationId(centralInstallationId);
  }

  return {
    ok: true,
    principalId: typeof payload.data?.principalId === "string" ? payload.data.principalId : undefined,
    identityId: typeof payload.data?.identityId === "string" ? payload.data.identityId : null,
    installationId: centralInstallationId,
    createdAt: typeof payload.data?.createdAt === "string" ? payload.data.createdAt : undefined,
  };
}

interface VerifyEmailPrincipalResult {
  ok: boolean;
  principalId?: string;
  status?: number;
  code?: string;
  error?: string;
}

async function postRegistrationAuth(
  endpoint: "verify" | "set-password",
  params: { email: string; password: string },
): Promise<VerifyEmailPrincipalResult> {
  const { baseUrl, apiToken } = getRegistrationConfig();
  if (!baseUrl || !apiToken) {
    return {
      ok: false,
      status: 503,
      code: "REGISTRATION_NOT_CONFIGURED",
      error: "本部署未启用 MMH 账号服务。",
    };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);

  let response: Response;
  try {
    response = await fetch(`${baseUrl}/v1/auth/${endpoint}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiToken}`,
      },
      body: JSON.stringify({
        email: params.email.trim().toLowerCase(),
        password: params.password,
      }),
      signal: controller.signal,
    });
  } catch (error) {
    clearTimeout(timeout);
    const timedOut = error instanceof Error && error.name === "AbortError";
    return {
      ok: false,
      status: 503,
      code: "REGISTRATION_SERVICE_UNREACHABLE",
      error: timedOut
        ? "连接 MMH 账号服务超时（8 秒），请检查 DNS、HTTPS 出口与代理设置。"
        : "无法连接 MMH 账号服务，请检查 DNS、HTTPS 出口与代理设置。",
    };
  }
  clearTimeout(timeout);

  interface AuthPayload {
    ok?: boolean;
    data?: { principalId?: string };
    code?: string;
    error?: string;
  }

  let payload: AuthPayload | null = null;
  try {
    const raw = (await response.json()) as unknown;
    if (raw && typeof raw === "object") payload = raw as AuthPayload;
  } catch {
    payload = null;
  }

  if (!response.ok || !payload?.ok) {
    return {
      ok: false,
      status: response.status,
      code: typeof payload?.code === "string" ? payload.code : "REGISTRATION_SERVICE_ERROR",
      error: localizeRegistrationError(typeof payload?.code === "string" ? payload.code : undefined)
        ?? (typeof payload?.error === "string" ? payload.error : `Registration service returned HTTP ${response.status}.`),
    };
  }

  return {
    ok: true,
    principalId: typeof payload.data?.principalId === "string" ? payload.data.principalId : undefined,
  };
}

/**
 * Verifies an email + password against the central MMH registration service and
 * returns the principalId when the credentials are correct. This is the only
 * authoritative way to bind an existing MMH membership account — the password
 * is never compared against a local ledger password hash.
 */
export async function verifyEmailPrincipal(params: {
  email: string;
  password: string;
}): Promise<VerifyEmailPrincipalResult> {
  return postRegistrationAuth("verify", params);
}

/**
 * Sets (or rotates) the password for an existing email-bound MMH principal.
 * Used when an MMH account is first bound, or to reset a forgotten password
 * after an out-of-band verification.
 */
export async function setEmailPrincipalPassword(params: {
  email: string;
  password: string;
}): Promise<VerifyEmailPrincipalResult> {
  return postRegistrationAuth("set-password", params);
}

type RegistrationCodePurpose = "registration" | "password-reset";

/**
 * Maps the MMH display-language cookie value (`zh-CN` / `en-US` / `ja-JP`,
 * or any other / missing) to the registration service's template language.
 * Only zh and en exist as mail template languages, so ja-JP and anything
 * unknown fall back to en (the registration service would fall back to its
 * own default if lang were omitted; passing en keeps the preference explicit).
 */
export function resolveTemplateLang(displayLanguage: string | undefined | null): "zh" | "en" {
  return displayLanguage === "zh-CN" ? "zh" : "en";
}

interface RegistrationCodeResult {
  ok: boolean;
  status?: number;
  code?: string;
  error?: string;
}

async function postRegistrationCode(
  endpoint: "send-code" | "verify-code",
  params: { email: string; purpose: RegistrationCodePurpose; code?: string; lang?: "zh" | "en" },
): Promise<RegistrationCodeResult> {
  const { baseUrl, apiToken } = getRegistrationConfig();
  if (!baseUrl || !apiToken) {
    return {
      ok: false,
      status: 503,
      code: "REGISTRATION_NOT_CONFIGURED",
      error: "本部署未启用 MMH 账号服务。",
    };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);

  let response: Response;
  try {
    response = await fetch(`${baseUrl}/v1/auth/${endpoint}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiToken}`,
      },
      body: JSON.stringify({
        email: params.email.trim().toLowerCase(),
        purpose: params.purpose,
        ...(params.code ? { code: params.code } : {}),
        ...(params.lang ? { lang: params.lang } : {}),
      }),
      signal: controller.signal,
    });
  } catch (error) {
    clearTimeout(timeout);
    const timedOut = error instanceof Error && error.name === "AbortError";
    return {
      ok: false,
      status: 503,
      code: "REGISTRATION_SERVICE_UNREACHABLE",
      error: timedOut
        ? "连接 MMH 账号服务超时（8 秒），请检查 DNS、HTTPS 出口与代理设置。"
        : "无法连接 MMH 账号服务，请检查 DNS、HTTPS 出口与代理设置。",
    };
  }
  clearTimeout(timeout);

  interface CodePayload {
    ok?: boolean;
    code?: string;
    error?: string;
  }

  let payload: CodePayload | null = null;
  try {
    const raw = (await response.json()) as unknown;
    if (raw && typeof raw === "object") payload = raw as CodePayload;
  } catch {
    payload = null;
  }

  if (!response.ok || !payload?.ok) {
    return {
      ok: false,
      status: response.status,
      code: typeof payload?.code === "string" ? payload.code : "REGISTRATION_SERVICE_ERROR",
      error: localizeRegistrationError(typeof payload?.code === "string" ? payload.code : undefined)
        ?? (typeof payload?.error === "string" ? payload.error : `Registration service returned HTTP ${response.status}.`),
    };
  }

  return { ok: true };
}

/**
 * Asks the registration service to generate and deliver a verification code to
 * `email`. The code is generated, stored (hashed), and emailed entirely by the
 * registration service through its local Postfix — the MMH app never sees the
 * plaintext code and no longer mints or sends these emails itself.
 */
export async function sendRegistrationCode(params: {
  email: string;
  purpose: RegistrationCodePurpose;
  /** Preferred template language; omitted lets the registration service use its default. */
  lang?: "zh" | "en";
}): Promise<RegistrationCodeResult> {
  return postRegistrationCode("send-code", params);
}

/**
 * Verifies a code against the registration service. On success the code is
 * consumed (single-use); the MMH app only learns pass/fail, never the code.
 */
export async function verifyRegistrationCode(params: {
  email: string;
  purpose: RegistrationCodePurpose;
  code: string;
}): Promise<RegistrationCodeResult> {
  return postRegistrationCode("verify-code", params);
}

/** One ledger inside an installation inventory report. Ids and counts only. */
interface InstallationInventoryHousehold {
  /** Household.id — the user-facing ledger name is deliberately never sent. */
  householdId: string;
  createdAt: string;
  /** Members owned by the ledger (the global system user is excluded). */
  memberCount: number;
  /** Distinct MMH accounts bound inside this ledger (the "accounts" view). */
  mmhMemberCount: number;
  /**
   * Per-account binding detail for this ledger: how many of its users carry each
   * MMH account. The "users" view — one account bound to three users here is
   * three, so a bind/unbind moves this by one.
   */
  mmhBindings: Array<{ principalId: string; userCount: number }>;
}

/**
 * Whole-deployment snapshot. Sent as a replacement, never as a delta, so the
 * registration service can answer "this MMH account is bound to N ledgers"
 * without the app having to track unbinds and deletions itself.
 */
export interface InstallationInventory {
  installationId: string;
  /** MMH_DEPLOY_TARGET when set (fnos / windows / ...), else the Node platform. */
  platform: string;
  /**
   * Deployment identity required by the service.
   *
   * A report without it is refused with `VALIDATION_ERROR: installation.publicKey
   * is required`, so it is sent on every call. The key is generated once per
   * deployment and persisted (see `getInstallationPublicKey`) — it has to stay
   * the same value across reports, because the service records it against the
   * installation.
   */
  installation?: {
    platform: string;
    publicKey: string;
  };
  reportedAt: string;
  households: InstallationInventoryHousehold[];
  /**
   * Account-centric totals for the deployment: for every MMH account, how many
   * ledger users carry it and in which ledgers.
   *
   * Reported as a first-class list rather than leaving the service to aggregate
   * `households[].mmhBindings`, so "how many users does this MMH account have
   * bound" is answered by data the app actually has, not by a join it would have
   * to invent. Rebinding the same account to a different local user still moves
   * `userCount` by one; unbind subtracts one.
   */
  principals: Array<{ principalId: string; userCount: number; householdIds: string[] }>;
}

interface InstallationReportResult {
  ok: boolean;
  status?: number;
  code?: string;
  error?: string;
}

/**
 * Pushes the deployment's ledger/member inventory to the registration service.
 * Best-effort by contract: callers (`ledger-inventory.ts`) run it in the
 * background and ignore failures, so a missing endpoint or an offline central
 * service can never block binding, ledger creation or login.
 */
export async function reportInstallationInventory(
  inventory: InstallationInventory,
): Promise<InstallationReportResult> {
  const { baseUrl, apiToken } = getRegistrationConfig();
  if (!baseUrl || !apiToken) {
    return {
      ok: false,
      status: 503,
      code: "REGISTRATION_NOT_CONFIGURED",
      error: "本部署未启用 MMH 账号服务。",
    };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);

  let response: Response;
  try {
    response = await fetch(`${baseUrl}/v1/installations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiToken}`,
      },
      body: JSON.stringify(inventory),
      signal: controller.signal,
    });
  } catch (error) {
    clearTimeout(timeout);
    const timedOut = error instanceof Error && error.name === "AbortError";
    return {
      ok: false,
      status: 503,
      code: "REGISTRATION_SERVICE_UNREACHABLE",
      error: timedOut
        ? "The MMH registration service timed out after 5 seconds."
        : "The MMH registration service is unreachable.",
    };
  }
  clearTimeout(timeout);

  interface ReportPayload {
    ok?: boolean;
    code?: string;
    error?: string;
  }

  let payload: ReportPayload | null = null;
  try {
    const raw = (await response.json()) as unknown;
    if (raw && typeof raw === "object") payload = raw as ReportPayload;
  } catch {
    payload = null;
  }

  if (!response.ok || payload?.ok === false) {
    return {
      ok: false,
      status: response.status,
      code: typeof payload?.code === "string" ? payload.code : "REGISTRATION_SERVICE_ERROR",
      error: localizeRegistrationError(typeof payload?.code === "string" ? payload.code : undefined)
        ?? (typeof payload?.error === "string" ? payload.error : `Registration service returned HTTP ${response.status}.`),
    };
  }

  return { ok: true, status: response.status };
}
