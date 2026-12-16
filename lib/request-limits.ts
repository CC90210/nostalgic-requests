/**
 * Durable rate limits for the public routes that used to count in Worker memory,
 * keyed on `x-forwarded-for`: password sign-in, song-request drafts and Stripe
 * Checkout.
 *
 * Two defects, both fixed by reusing the reset flow's limiter:
 * - `x-forwarded-for` is whatever the caller sends, so each request could pick a
 *   fresh bucket. Only `cf-connecting-ip` is believed (lib/password-reset/network.ts:
 *   Cloudflare sets it at the edge and overwrites a client's value).
 * - A `Map` in memory belongs to one Worker isolate. Isolates come and go and run
 *   side by side, so the limit never held. The counts live in Turso
 *   (`auth_rate_limits`, migration nostalgic__001), bumped by one atomic statement.
 *
 * Sign-in has two buckets, one per network and one per account (the address typed,
 * normalised and hashed), never one for the pair: rotating networks does not reset
 * the account's count, and rotating addresses does not reset the network's.
 */
import type { Client } from "@libsql/client";
import { hitBuckets, sha256Hex, type BucketHit, type LimitRule } from "./password-reset/rate-limit";
import { clientIp, rateLimitNetwork } from "./password-reset/network";

const MINUTE = 60 * 1000;

/** Password sign-in attempts from one network (the old in-memory limit, now durable). */
export const LOGIN_PER_NETWORK: LimitRule = { limit: 10, windowMs: 5 * MINUTE };
/** Password sign-in attempts on one account, from any network. */
export const LOGIN_PER_ACCOUNT: LimitRule = { limit: 10, windowMs: 15 * MINUTE };
/** Song-request drafts from one network. */
export const DRAFT_PER_NETWORK: LimitRule = { limit: 10, windowMs: MINUTE };
/** Stripe Checkout sessions from one network. */
export const CHECKOUT_PER_NETWORK: LimitRule = { limit: 5, windowMs: MINUTE };

type HeaderSource = Pick<Headers, "get">;

const network = (headers: HeaderSource) => rateLimitNetwork(clientIp(headers));

/** The same address however it was typed: " DJ@Example.com " and "dj@example.com" share a bucket. */
export const normaliseEmail = (email: string) => email.trim().toLowerCase();

export const loginNetworkBucket = (net: string) => `login:ip:${net}`;
/** Keyed on a hash, so addresses a stranger typed are not stored in the table. */
export const loginAccountBucket = async (email: string) =>
  `login:email:${await sha256Hex(normaliseEmail(email))}`;
export const draftNetworkBucket = (net: string) => `draft:ip:${net}`;
export const checkoutNetworkBucket = (net: string) => `checkout:ip:${net}`;

export async function loginBuckets(headers: HeaderSource, email: string): Promise<BucketHit[]> {
  return [
    { bucket: loginNetworkBucket(network(headers)), rule: LOGIN_PER_NETWORK },
    { bucket: await loginAccountBucket(email), rule: LOGIN_PER_ACCOUNT },
  ];
}

export function draftBuckets(headers: HeaderSource): BucketHit[] {
  return [{ bucket: draftNetworkBucket(network(headers)), rule: DRAFT_PER_NETWORK }];
}

export function checkoutBuckets(headers: HeaderSource): BucketHit[] {
  return [{ bucket: checkoutNetworkBucket(network(headers)), rule: CHECKOUT_PER_NETWORK }];
}

/**
 * Count one hit on every bucket and say whether all of them are still within
 * their limits. Database errors propagate: a limiter that cannot count must not
 * wave requests through, so callers answer 503.
 */
export async function withinLimits(
  db: Pick<Client, "batch">,
  hits: BucketHit[],
  nowMs: number = Date.now(),
): Promise<boolean> {
  const results = await hitBuckets(db, hits, nowMs);
  return results.every(Boolean);
}
