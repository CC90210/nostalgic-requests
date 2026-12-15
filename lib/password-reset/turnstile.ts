/**
 * Cloudflare Turnstile, server side: Siteverify for the "forgot password" form.
 *
 * Contract (Cloudflare's canonical Siteverify, as PropFlow's src/lib/turnstile.ts):
 *  - the browser sends the widget's token in the `cf-turnstile-response` header;
 *  - the server POSTs it once, with TURNSTILE_SECRET_KEY, to Siteverify (10 s
 *    timeout; a token is single-use, so a retry needs a fresh token);
 *  - it requires success === true, the action this form's widget declares, and a
 *    hostname on a FIXED allowlist.
 *
 * The allowlist is fixed rather than read from the request on purpose: OpenNext
 * takes the request's host from a client-supplied X-Forwarded-Host, so "the host
 * this was posted to" can be anything a caller writes. A fixed list also keeps a
 * token solved on localhost out of production.
 *
 * Fails closed. No secret: 503, except under `next dev`, which skips the check so
 * local work runs without keys. Siteverify unreachable or malformed, or the
 * secret rejected: 503. A missing, bad, expired or reused token: 403.
 */

export { FORGOT_PASSWORD_ACTION, TURNSTILE_HEADER } from "./turnstile-shared";

/**
 * The hostnames that serve the app: both Worker custom domains (Cloudflare's list for the
 * nostalgic-requests Worker, 2026-12-15). www does not redirect, so a reset started there must pass too.
 */
export const DEFAULT_TURNSTILE_HOSTNAMES = ["nostalgicrequests.com", "www.nostalgicrequests.com"];

const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const MAX_TOKEN_LENGTH = 2048; // Cloudflare's documented maximum
export const SITEVERIFY_TIMEOUT_MS = 10_000;

const LOCAL_HOSTS = ["localhost", "127.0.0.1"];

type Env = Record<string, string | undefined>;

export type TurnstileVerdict =
  | { ok: true; bypassed: boolean }
  | { ok: false; status: 403 | 503; code: string; error: string };

/**
 * Hostnames a token may come from. TURNSTILE_HOSTNAMES (comma-separated)
 * replaces the default; localhost is allowed under `next dev` and never anywhere
 * else, whatever the variable says.
 */
export function expectedTurnstileHostnames(env: Env): Set<string> {
  const configured = (env.TURNSTILE_HOSTNAMES ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  const hosts = new Set(configured.length ? configured : DEFAULT_TURNSTILE_HOSTNAMES);
  for (const local of LOCAL_HOSTS) {
    if (env.NODE_ENV === "development") hosts.add(local);
    else hosts.delete(local);
  }
  return hosts;
}

const NOT_CONFIGURED = "The security check is not configured. Please try again later.";
const FAILED = "The security check failed. Please try it again.";

function refuse(status: 403 | 503, code: string, error: string): TurnstileVerdict {
  return { ok: false, status, code, error };
}

export interface TurnstileOptions {
  action: string;
  remoteIp: string | null;
  env: Env;
  fetch: typeof fetch;
  timeoutMs?: number;
  log?: Pick<Console, "error" | "warn">;
}

export async function verifyTurnstile(token: string | null, opts: TurnstileOptions): Promise<TurnstileVerdict> {
  const log = opts.log ?? console;
  const secret = opts.env.TURNSTILE_SECRET_KEY?.trim();
  if (!secret) {
    if (opts.env.NODE_ENV === "development") return { ok: true, bypassed: true };
    log.error("[turnstile] TURNSTILE_SECRET_KEY is not set; refusing every protected request until it is.");
    return refuse(503, "turnstile_not_configured", NOT_CONFIGURED);
  }

  const response = token?.trim() ?? "";
  if (!response || response.length > MAX_TOKEN_LENGTH) {
    return refuse(403, "turnstile_required", "Complete the security check, then try again.");
  }

  const form = new URLSearchParams({ secret, response });
  if (opts.remoteIp) form.set("remoteip", opts.remoteIp);

  let result: { success?: unknown; action?: unknown; hostname?: unknown; "error-codes"?: unknown };
  try {
    const res = await opts.fetch(SITEVERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form,
      signal: AbortSignal.timeout(opts.timeoutMs ?? SITEVERIFY_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Siteverify answered HTTP ${res.status}`);
    result = (await res.json()) as typeof result;
    if (!result || typeof result !== "object") throw new Error("Siteverify answered a non-object");
  } catch (err) {
    log.error("[turnstile] Siteverify unreachable or malformed; failing closed:", err);
    return refuse(503, "turnstile_unavailable", "The security check could not be completed. Please try again.");
  }

  if (result.success !== true) {
    const codes = Array.isArray(result["error-codes"]) ? (result["error-codes"] as unknown[]) : [];
    if (codes.includes("missing-input-secret") || codes.includes("invalid-input-secret")) {
      log.error("[turnstile] Siteverify rejected TURNSTILE_SECRET_KEY:", codes);
      return refuse(503, "turnstile_not_configured", NOT_CONFIGURED);
    }
    return refuse(403, "turnstile_failed", FAILED);
  }

  const hostname = typeof result.hostname === "string" ? result.hostname.toLowerCase() : "";
  if (result.action !== opts.action || !expectedTurnstileHostnames(opts.env).has(hostname)) {
    log.warn(
      `[turnstile] refused a token for action=${String(result.action)} hostname=${String(result.hostname)} ` +
        `(expected action=${opts.action})`,
    );
    return refuse(403, "turnstile_failed", FAILED);
  }
  return { ok: true, bypassed: false };
}
