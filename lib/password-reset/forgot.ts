/**
 * "Forgot password": the whole request, minus the HTTP plumbing (that is
 * app/api/auth/forgot-password/route.ts). Dependencies come in as arguments so
 * the flow runs the same in tests as on the Worker.
 *
 * What the caller can learn: nothing about whether an account exists. Past the
 * input and Turnstile checks, the answer depends only on things no address
 * decides: email not set up on this deployment is a 503, and the network's
 * limit is a 429, both said plainly so a DJ is never told a link is coming when
 * none can be. Everything else gets the same 200 and the same body, whether the
 * address has an account or is over its own limit (that one stays silent, so no
 * answer hints at what was asked about an address). The database does the same
 * statements for an address with an account and one without, and the email goes
 * out after the response (Next's after(), the Worker's waitUntil), so the answer
 * comes back on the same clock either way.
 */
import type { Client } from "@libsql/client";
import { rateLimitNetwork, recordedNetwork } from "./network";
import {
  FORGOT_RATE_LIMITED_ERROR,
  NEUTRAL_RESET_MESSAGE,
  RESET_UNAVAILABLE_ERROR,
  linkOrigin,
  normalizeEmail,
  resetLink,
} from "./policy";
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
 * What to do once both limits are counted. The network's limit is said plainly
 * (it does not depend on any address); the address's own limit is silent and
 * answers neutralResponse() like any other accepted request.
 */
export function forgotDecision(state: { networkOk: boolean; emailOk: boolean }): "issue" | "rate_limited" | "silent" {
  if (!state.networkOk) return "rate_limited";
  return state.emailOk ? "issue" : "silent";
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

  // Checked before the limits are counted: a request no one can serve spends no one's limit.
  const mail = mailConfig(deps.env);
  if (!mail.ok) {
    deps.log.error(`[password-reset] email is not configured (${mail.reason}); no reset link was issued or sent.`);
    return { status: 503, body: { ok: false, code: "reset_unavailable", error: RESET_UNAVAILABLE_ERROR } };
  }

  const nowMs = deps.now();
  const [networkOk] = await hitBuckets(
    deps.db,
    [{ bucket: forgotNetworkBucket(rateLimitNetwork(input.ip)), rule: FORGOT_PER_NETWORK }],
    nowMs,
  );
  // The address's own limit is counted only for a request its network allows. A request refused for its
  // network must not spend it, or a DJ retrying on busy venue Wi-Fi would later get the silent answer
  // and no email.
  const [emailOk] = networkOk
    ? await hitBuckets(deps.db, [{ bucket: await forgotEmailBucket(email), rule: FORGOT_PER_EMAIL }], nowMs)
    : [false];
  const decision = forgotDecision({ networkOk, emailOk });
  if (decision === "rate_limited") {
    return { status: 429, body: { ok: false, code: "rate_limited", error: FORGOT_RATE_LIMITED_ERROR } };
  }
  if (decision === "silent") return neutralResponse();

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
        if (outcome.kind === "sent") {
          if (outcome.sentCopy !== "headers_only") {
            deps.log.error(
              `[password-reset] reset email ${key} was sent, but OASIS Mail did not confirm a headers-only Sent copy: ` +
                "support@'s Sent folder keeps the whole message, link included, until it expires (an OASIS Mail older " +
                "than sent_copy?).",
            );
          }
          return;
        }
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
