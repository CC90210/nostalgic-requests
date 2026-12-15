/**
 * Setting the new password: the whole request, minus the HTTP plumbing (that is
 * app/api/auth/reset-password/route.ts).
 */
import type { Client } from "@libsql/client";
import { rateLimitNetwork } from "./network";
import { checkNewPassword } from "./policy";
import { RESET_PER_NETWORK, hitBuckets, resetNetworkBucket } from "./rate-limit";
import { findRedeemableToken, redeemResetToken } from "./store";
import { hashResetToken, isWellFormedResetToken } from "./tokens";
import type { HandlerResult } from "./forgot";

export interface ResetInput {
  /** The parsed JSON body: { token, password, confirm }. */
  body: unknown;
  /** `cf-connecting-ip`. */
  ip: string | null;
}

export interface ResetDeps {
  db: Pick<Client, "batch" | "execute">;
  now: () => number;
  /** bcrypt at the cost the existing hashes use (lib/turso-auth.ts hashNewPassword). */
  hashPassword: (password: string) => Promise<string>;
}

export const INVALID_LINK_MESSAGE = "This reset link is invalid or has expired. Request a new one.";

const invalidLink = (): HandlerResult => ({
  status: 400,
  body: { ok: false, code: "invalid_token", error: INVALID_LINK_MESSAGE },
});

export async function handleResetPassword(input: ResetInput, deps: ResetDeps): Promise<HandlerResult> {
  // Every submission counts, valid or not.
  const [networkOk] = await hitBuckets(
    deps.db,
    [{ bucket: resetNetworkBucket(rateLimitNetwork(input.ip)), rule: RESET_PER_NETWORK }],
    deps.now(),
  );
  if (!networkOk) {
    return {
      status: 429,
      body: { ok: false, code: "rate_limited", error: "Too many attempts. Wait a while, then try again." },
    };
  }

  const body = (input.body ?? {}) as { token?: unknown; password?: unknown; confirm?: unknown };
  if (!isWellFormedResetToken(body.token)) return invalidLink();
  const check = checkNewPassword(body.password, body.confirm);
  if (!check.ok) return { status: 400, body: { ok: false, code: check.code, error: check.error } };

  const tokenHash = await hashResetToken(body.token);
  // Cheap check first, so a dead link costs no bcrypt work. The write below
  // checks again; this read only saves effort, it guards nothing.
  if (!(await findRedeemableToken(deps.db, tokenHash, deps.now()))) return invalidLink();

  const passwordHash = await deps.hashPassword(body.password as string);
  const outcome = await redeemResetToken(deps.db, { tokenHash, passwordHash, nowMs: deps.now() });
  if (outcome !== "reset") return invalidLink();
  return { status: 200, body: { ok: true } };
}
