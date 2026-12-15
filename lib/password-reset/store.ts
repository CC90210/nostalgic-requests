/**
 * Reset tokens in Turso (table password_reset_tokens, migration nostalgic__001).
 *
 * Every write here is one `batch(..., "write")`: a single round trip that runs as
 * one write transaction, so its statements see one consistent state and either
 * all apply or none do.
 */
import type { Client } from "@libsql/client";
import { resetTokenExpiresAt } from "./tokens";

/** An account a reset may touch: not deleted, not banned (sign-in's own rule). */
const ACTIVE_ACCOUNT = `"deleted_at" IS NULL AND ("banned_until" IS NULL OR "banned_until" < :now_iso)`;
/** A token that still works: unused, not superseded, before its expiry. */
const LIVE_TOKEN = `"used_at" IS NULL AND "invalidated_at" IS NULL AND "expires_at" > :now`;

/** Spent and expired tokens are kept this long for the record, then cleared. */
export const KEEP_TOKEN_ROWS_MS = 30 * 24 * 60 * 60 * 1000;

const isoAt = (ms: number) => new Date(ms).toISOString();

export interface IssueInput {
  /** Row id; also the OASIS Mail Idempotency-Key of the email for this token. */
  id: string;
  /** Normalized (trimmed, lower-case) address the request named. */
  email: string;
  tokenHash: string;
  network: string;
  nowMs: number;
}

/**
 * Issue a token for the account with this address, if there is one.
 *
 * The same three statements run whether or not the account exists; with no
 * matching account the UPDATE and INSERT simply touch no rows. That keeps the
 * database work, and so the response time, the same on both paths.
 *
 * Returns true when a token row was written.
 */
export async function issueResetToken(db: Pick<Client, "batch">, input: IssueInput): Promise<boolean> {
  const nowIso = isoAt(input.nowMs);
  const results = await db.batch(
    [
      {
        // A new request supersedes the account's earlier links.
        sql: `UPDATE "password_reset_tokens" SET "invalidated_at" = :now
              WHERE "user_id" IN (SELECT "id" FROM "_supabase_auth_users"
                                   WHERE lower("email") = :email AND ${ACTIVE_ACCOUNT})
                AND "used_at" IS NULL AND "invalidated_at" IS NULL`,
        args: { now: input.nowMs, email: input.email, now_iso: nowIso },
      },
      {
        sql: `INSERT INTO "password_reset_tokens"
                ("id", "user_id", "token_hash", "created_at", "expires_at", "request_network")
              SELECT :id, "id", :token_hash, :now, :expires_at, :network
                FROM "_supabase_auth_users"
               WHERE lower("email") = :email AND ${ACTIVE_ACCOUNT}
               LIMIT 1`,
        args: {
          id: input.id,
          token_hash: input.tokenHash,
          now: input.nowMs,
          expires_at: resetTokenExpiresAt(input.nowMs),
          network: input.network,
          email: input.email,
          now_iso: nowIso,
        },
      },
      {
        sql: `DELETE FROM "password_reset_tokens" WHERE "created_at" < :purge_before`,
        args: { purge_before: input.nowMs - KEEP_TOKEN_ROWS_MS },
      },
    ],
    "write",
  );
  return results[1].rowsAffected === 1;
}

/** The token row behind a link, when the link still works and its account is active. */
export async function findRedeemableToken(
  db: Pick<Client, "execute">,
  tokenHash: string,
  nowMs: number,
): Promise<{ id: string; userId: string } | null> {
  const res = await db.execute({
    sql: `SELECT t."id" AS "id", t."user_id" AS "user_id"
            FROM "password_reset_tokens" t
            JOIN "_supabase_auth_users" u ON u."id" = t."user_id"
           WHERE t."token_hash" = :token_hash
             AND t."used_at" IS NULL AND t."invalidated_at" IS NULL AND t."expires_at" > :now
             AND u."deleted_at" IS NULL AND (u."banned_until" IS NULL OR u."banned_until" < :now_iso)
           LIMIT 1`,
    args: { token_hash: tokenHash, now: nowMs, now_iso: isoAt(nowMs) },
  });
  const row = res.rows[0] as { id?: unknown; user_id?: unknown } | undefined;
  if (!row || typeof row.id !== "string" || typeof row.user_id !== "string") return null;
  return { id: row.id, userId: row.user_id };
}

export interface RedeemInput {
  tokenHash: string;
  /** bcrypt hash of the new password. */
  passwordHash: string;
  nowMs: number;
}

/**
 * Set the new password and spend the token, in one write transaction.
 *
 * 1. The password changes only through a live token, and the account's
 *    session_version goes up by one, so every session issued before now stops
 *    working (lib/turso-auth.ts verifySessionAgainstDb).
 * 2. The token is spent under the same guard. Inside one write transaction both
 *    statements see the same token state, so they succeed together or not at
 *    all; a second redemption, concurrent or later, finds the token spent.
 * 3. Every other open token of the account dies with it.
 */
export async function redeemResetToken(
  db: Pick<Client, "batch">,
  input: RedeemInput,
): Promise<"reset" | "invalid"> {
  const results = await db.batch(
    [
      {
        sql: `UPDATE "_supabase_auth_users"
                 SET "encrypted_password" = :password_hash,
                     "updated_at" = :now_iso,
                     "session_version" = "session_version" + 1
               WHERE "id" = (SELECT "user_id" FROM "password_reset_tokens"
                              WHERE "token_hash" = :token_hash AND ${LIVE_TOKEN})
                 AND ${ACTIVE_ACCOUNT}`,
        args: {
          password_hash: input.passwordHash,
          now_iso: isoAt(input.nowMs),
          token_hash: input.tokenHash,
          now: input.nowMs,
        },
      },
      {
        // The password update's own guards, so the two succeed or fail together: a zero-row UPDATE is not an
        // error and rolls nothing back, and a link refused for its account's state (banned, deleted) must stay
        // usable for when that ends instead of being spent on a reset that changed nothing.
        // EXISTS on the token's own user is a key lookup; an IN-list of every active user would scan the table.
        sql: `UPDATE "password_reset_tokens" SET "used_at" = :now
               WHERE "token_hash" = :token_hash AND ${LIVE_TOKEN}
                 AND EXISTS (SELECT 1 FROM "_supabase_auth_users"
                              WHERE "_supabase_auth_users"."id" = "password_reset_tokens"."user_id" AND ${ACTIVE_ACCOUNT})`,
        args: { now: input.nowMs, token_hash: input.tokenHash, now_iso: isoAt(input.nowMs) },
      },
      {
        // Only after a spend in this same transaction (used_at = :now): a failed
        // redemption leaves every other link of the account as it was.
        sql: `UPDATE "password_reset_tokens" SET "invalidated_at" = :now
               WHERE "user_id" = (SELECT "user_id" FROM "password_reset_tokens"
                                   WHERE "token_hash" = :token_hash AND "used_at" = :now)
                 AND "used_at" IS NULL AND "invalidated_at" IS NULL`,
        args: { now: input.nowMs, token_hash: input.tokenHash },
      },
    ],
    "write",
  );
  const passwordSet = results[0].rowsAffected === 1;
  const tokenSpent = results[1].rowsAffected === 1;
  return passwordSet && tokenSpent ? "reset" : "invalid";
}

/**
 * Withdraw one token, for a link whose email certainly did not go out: an
 * undelivered secret should not stay live in the table.
 */
export async function withdrawResetToken(db: Pick<Client, "execute">, id: string, nowMs: number): Promise<void> {
  await db.execute({
    sql: `UPDATE "password_reset_tokens" SET "invalidated_at" = :now
           WHERE "id" = :id AND "used_at" IS NULL AND "invalidated_at" IS NULL`,
    args: { now: nowMs, id },
  });
}
