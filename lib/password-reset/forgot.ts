/**
 * "Forgot password": the whole request, minus the HTTP plumbing (that is
 * app/api/auth/forgot-password/route.ts). Dependencies come in as arguments so
 * the flow runs the same in tests as on the Worker.
 *
 * What the caller can learn: nothing about whether an account exists. Every
 * request that passes the input and Turnstile checks gets the same 200 and the
 * same body, whether the address has an account, is over a rate limit, or email
 * is not configured. The database does the same statements for an address with
 * an account and one without, and the email goes out after the response
 * (Next's after(), the Worker's waitUntil), so the answer comes back on the
 * same clock either way.
 */
import type { Client } from "@libsql/client";
import { rateLimitNetwork, recordedNetwork } from "./network";
import { NEUTRAL_RESET_MESSAGE, linkOrigin, normalizeEmail, resetLink } from "./policy";
import {
  FORGOT_PER_EMAIL,
  FORGOT_PER_NETWORK,
  forgotEmailBucket,
  forgotNetworkBucket,
  hitBuckets,
} from "./rate-limit";
import { issueResetToken, withdrawResetToken } from "./store";
import { generateResetToken, hashResetToken } from "./tokens";
import { FORGOT_PASSWORD_ACTION, verifyTurnstile } from "./turnstile";
import { buildResetEmail, mailConfig, resetEmailIdempotencyKey, sendResetEmail } from "./mail";

export interface HandlerResult {
  status: number;
  body: Record<string, unknown>;
  /** Work to run after the response is sent (the email). */
  background?: () => Promise<void>;
}

export interface ForgotInput {
  /** The parsed JSON body. */
  body: unknown;
  /** The `cf-turnstile-response` header. */
  turnstileToken: string | null;
  /** `cf-connecting-ip`. */
  ip: string | null;
  /** Used for the link only under `next dev`. */
  requestOrigin: string;
}

export interface ForgotDeps {
  db: Pick<Client, "batch" | "execute">;
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  now: () => number;
  log: Pick<Console, "error" | "warn">;
}

/** The one answer every accepted request gets. */
export function neutralResponse(): HandlerResult {
  return { status: 200, body: { ok: true, message: NEUTRAL_RESET_MESSAGE } };
}

/**
 * Whether to issue a link. The response does not depend on it: whatever this
 * returns, the caller answers neutralResponse().
 */
export function shouldIssueLink(state: { networkOk: boolean; emailOk: boolean; mailConfigured: boolean }): boolean {
  return state.networkOk && state.emailOk && state.mailConfigured;
}

export async function handleForgotPassword(input: ForgotInput, deps: ForgotDeps): Promise<HandlerResult> {
  const email = normalizeEmail((input.body as { email?: unknown } | null)?.email);
  if (!email) {
    return { status: 400, body: { ok: false, code: "invalid_email", error: "Enter a valid email address." } };
  }

  const verdict = await verifyTurnstile(input.turnstileToken, {
    action: FORGOT_PASSWORD_ACTION,
    remoteIp: input.ip,
    env: deps.env,
    fetch: deps.fetch,
    log: deps.log,
  });
  if (!verdict.ok) {
    return { status: verdict.status, body: { ok: false, code: verdict.code, error: verdict.error } };
  }

  const nowMs = deps.now();
  const [networkOk, emailOk] = await hitBuckets(
    deps.db,
    [
      { bucket: forgotNetworkBucket(rateLimitNetwork(input.ip)), rule: FORGOT_PER_NETWORK },
      { bucket: await forgotEmailBucket(email), rule: FORGOT_PER_EMAIL },
    ],
    nowMs,
  );

  const mail = mailConfig(deps.env);
  if (!mail.ok) {
    deps.log.error(`[password-reset] email is not configured (${mail.reason}); no reset link was issued or sent.`);
  }
  if (!shouldIssueLink({ networkOk, emailOk, mailConfigured: mail.ok }) || !mail.ok) {
    return neutralResponse();
  }

  const token = generateResetToken();
  const id = crypto.randomUUID();
  const issued = await issueResetToken(deps.db, {
    id,
    email,
    tokenHash: await hashResetToken(token),
    network: recordedNetwork(input.ip),
    nowMs,
  });
  if (!issued) return neutralResponse();

  const link = resetLink(linkOrigin(deps.env.NODE_ENV, input.requestOrigin), token);
  const config = mail.config;
  return {
    ...neutralResponse(),
    background: async () => {
      // Logged by row id only: never the address, the link or the token.
      const key = resetEmailIdempotencyKey(id);
      try {
        const outcome = await sendResetEmail(buildResetEmail(email, link), key, config, deps.fetch);
        if (outcome.kind === "sent") return;
        if (outcome.kind === "refused") {
          // Nothing went out, so the link is withdrawn rather than left live and unsent.
          await withdrawResetToken(deps.db, id, deps.now());
          deps.log.error(
            `[password-reset] OASIS Mail refused reset email ${key} (HTTP ${outcome.status} ${outcome.code}); ` +
              "its link was withdrawn.",
          );
          return;
        }
        deps.log.error(
          `[password-reset] reset email ${key}: outcome unknown (${outcome.detail}). The link stays valid in ` +
            `case it arrived; OASIS Mail answers GET /api/service/v1/sends/${key} with what happened.`,
        );
      } catch (err) {
        deps.log.error(`[password-reset] reset email ${key} failed after the response:`, err);
      }
    },
  };
}
