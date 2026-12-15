/**
 * Durable rate limits for the reset flow, kept in Turso (table auth_rate_limits,
 * migration nostalgic__001).
 *
 * Each bucket is one row, bumped by ONE statement that returns the new count, so
 * two requests on different Worker isolates cannot both read "4" and both pass a
 * limit of 5. There is one bucket per network and one per address, never one for
 * the pair: rotating either alone does not reset the other.
 */
import type { Client } from "@libsql/client";

export type LimitRule = { limit: number; windowMs: number };

const HOUR = 60 * 60 * 1000;

/** "Forgot password" requests: per network, and per email address. */
export const FORGOT_PER_NETWORK: LimitRule = { limit: 5, windowMs: HOUR };
export const FORGOT_PER_EMAIL: LimitRule = { limit: 3, windowMs: HOUR };
/** New-password submissions, per network. */
export const RESET_PER_NETWORK: LimitRule = { limit: 10, windowMs: HOUR };

/** Rows whose window began this long ago are long expired and are cleared. */
const STALE_AFTER_MS = 24 * HOUR;

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  let hex = "";
  for (const b of new Uint8Array(digest)) hex += b.toString(16).padStart(2, "0");
  return hex;
}

export const forgotNetworkBucket = (network: string) => `forgot:ip:${network}`;
/** Keyed on a hash: addresses a stranger typed are not kept in this table. */
export const forgotEmailBucket = async (email: string) => `forgot:email:${await sha256Hex(email)}`;
export const resetNetworkBucket = (network: string) => `reset:ip:${network}`;

/** Within the limit means: this hit is number `hits`, and `hits` is at most `limit`. */
export function withinLimit(hits: number, rule: LimitRule): boolean {
  return Number.isFinite(hits) && hits >= 1 && hits <= rule.limit;
}

/**
 * The counter's one statement. A bucket's window starts at its first hit; once
 * the window is over, the next hit starts a new one at 1. SQLite evaluates every
 * SET expression against the row as it was, so both CASEs see the old window.
 */
export const BUMP_SQL = `INSERT INTO "auth_rate_limits" ("bucket", "window_start", "hits")
VALUES (:bucket, :now, 1)
ON CONFLICT ("bucket") DO UPDATE SET
  "hits" = CASE WHEN "auth_rate_limits"."window_start" <= :now - :window_ms THEN 1
                ELSE "auth_rate_limits"."hits" + 1 END,
  "window_start" = CASE WHEN "auth_rate_limits"."window_start" <= :now - :window_ms THEN :now
                        ELSE "auth_rate_limits"."window_start" END
RETURNING "hits"`;

export const PURGE_SQL = `DELETE FROM "auth_rate_limits" WHERE "window_start" < :stale_before`;

export type BucketHit = { bucket: string; rule: LimitRule };

/**
 * Count one hit on each bucket, atomically and in one round trip, and say for
 * each whether it is still within its limit. Hits are counted even when over the
 * limit, so hammering keeps the bucket full. Database errors propagate: a limiter
 * that cannot count must not wave requests through.
 */
export async function hitBuckets(
  db: Pick<Client, "batch">,
  hits: BucketHit[],
  nowMs: number,
): Promise<boolean[]> {
  const results = await db.batch(
    [
      ...hits.map((h) => ({
        sql: BUMP_SQL,
        args: { bucket: h.bucket, now: nowMs, window_ms: h.rule.windowMs },
      })),
      { sql: PURGE_SQL, args: { stale_before: nowMs - STALE_AFTER_MS } },
    ],
    "write",
  );
  return hits.map((h, i) => withinLimit(Number(results[i].rows[0]?.hits), h.rule));
}
