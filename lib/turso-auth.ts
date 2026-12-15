/**
 * turso-auth â€” Supabase Auth replacement for the password login path.
 *
 * WHY THIS IS SAFE TO SWAP. Supabase Auth's password flow is: bcrypt-verify the
 * password against auth.users.encrypted_password, then issue a signed session
 * cookie. Both halves are replaceable with primitives we fully control:
 *   - the SAME bcrypt hashes were preserved into _supabase_auth_users during
 *     the migration (users keep their exact passwords â€” no resets, no emails)
 *   - the session becomes an HMAC-SHA256-signed HttpOnly cookie minted here
 *
 * All 12 of this app's users are password users (auth-method census
 * 2026-08-05: zero OAuth identities), so this module covers 100% of logins.
 *
 * Env:
 *   AUTH_SESSION_SECRET   64+ chars random. Signing key for session cookies.
 *                         Rotating it logs everyone out (that is the kill switch).
 *   EMPIRE_AUTH_BACKEND   "turso" activates this path in middleware/login.
 *
 * Threat notes: timing-safe HMAC comparison; constant-shape errors from login
 * (no user-enumeration); session carries user id + email + expiry only â€” no
 * roles baked in, authorization stays in the route layer where it already is.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { compare, hash } from "bcryptjs";
import type { Client } from "@libsql/client";

export const SESSION_COOKIE = "nostalgic_session";
const SESSION_TTL_S = 60 * 60 * 24 * 7; // 7 days, matching Supabase's default refresh window

/**
 * bcrypt cost for new password hashes: the cost every stored hash uses
 * (production census 2026-12-14: five $2a$10$, one $2b$10$; compare() reads both).
 */
export const BCRYPT_COST = 10;

export function hashNewPassword(password: string): Promise<string> {
  return hash(password, BCRYPT_COST);
}

export interface TursoSession {
  sub: string;      // auth user id (same uuid as auth.users.id â€” FK-compatible)
  email: string;
  exp: number;      // unix seconds
  /**
   * The account's session_version when this session was issued. A password
   * reset raises the account's version, and verifySessionAgainstDb refuses any
   * session that carries an older one. Cookies minted before the field existed
   * read as 0, the column's starting value, so adding it signed nobody out.
   */
  ver: number;
}

function secret(): string {
  const s = process.env.AUTH_SESSION_SECRET;
  if (!s || s.length < 32) {
    throw new Error(
      "AUTH_SESSION_SECRET missing/short â€” refusing to mint or verify sessions. "
      + "Set a 64-char random value (vercel_env_tool set-random).");
  }
  return s;
}

const b64u = (buf: Buffer) => buf.toString("base64url");

export function signSession(payload: TursoSession): string {
  const body = b64u(Buffer.from(JSON.stringify(payload), "utf8"));
  const mac = b64u(createHmac("sha256", secret()).update(body).digest());
  return `${body}.${mac}`;
}

export function verifySession(token: string | undefined | null): TursoSession | null {
  if (!token) return null;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const mac = token.slice(dot + 1);
  const expect = b64u(createHmac("sha256", secret()).update(body).digest());
  const a = Buffer.from(mac);
  const b = Buffer.from(expect);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Partial<TursoSession>;
    if (typeof payload.exp !== "number" || payload.exp * 1000 < Date.now()) return null;
    if (typeof payload.sub !== "string" || typeof payload.email !== "string") return null;
    const ver = payload.ver === undefined ? 0 : payload.ver;
    if (typeof ver !== "number" || !Number.isSafeInteger(ver) || ver < 0) return null;
    return { sub: payload.sub, email: payload.email, exp: payload.exp, ver };
  } catch {
    return null;
  }
}

/**
 * The full session check: a valid signature AND an account that is still active
 * and still on the session_version this cookie was issued with. Every
 * server-side identity path uses this (lib/turso-session.ts getTursoUser, which
 * resolveUser/requireUser build on, and /api/auth/turso-me), so a password reset
 * ends every older session. Middleware runs at the edge without the database and
 * keeps checking the signature only; the pages and routes behind it check this.
 *
 * Database errors propagate on purpose: an outage must not read as "signed in",
 * and a quiet "signed out" would hide it.
 */
export async function verifySessionAgainstDb(
  client: Pick<Client, "execute">,
  token: string | undefined | null,
): Promise<TursoSession | null> {
  const session = verifySession(token);
  if (!session) return null;
  const res = await client.execute({
    sql: `SELECT "email", "session_version" FROM "_supabase_auth_users"
          WHERE "id" = :id AND "deleted_at" IS NULL
            AND ("banned_until" IS NULL OR "banned_until" < :now_iso)
          LIMIT 1`,
    args: { id: session.sub, now_iso: new Date().toISOString() },
  });
  const row = res.rows[0] as { email?: unknown; session_version?: unknown } | undefined;
  if (!row || typeof row.email !== "string") return null;
  const current = Number(row.session_version ?? 0);
  if (!Number.isSafeInteger(current) || current !== session.ver) return null;
  return { ...session, email: row.email };
}

/**
 * Verify email+password against the preserved Supabase hashes.
 * Returns a session payload on success, null on ANY failure (same shape/time
 * profile for wrong-email and wrong-password â€” no enumeration).
 */
export async function verifyPassword(
  client: Client, email: string, password: string,
): Promise<TursoSession | null> {
  const norm = email.trim().toLowerCase();
  const res = await client.execute({
    sql: `SELECT id, email, encrypted_password, session_version FROM "_supabase_auth_users"
          WHERE lower(email) = ? AND encrypted_password IS NOT NULL
            AND encrypted_password <> '' AND (banned_until IS NULL OR banned_until < ?)
            AND deleted_at IS NULL LIMIT 1`,
    args: [norm, new Date().toISOString()],
  });
  // Constant-work fallback: verify against a burner hash when no row matches,
  // so response timing does not reveal whether the account exists.
  const BURNER = "$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy";
  const row = res.rows[0] as
    | { id?: string; email?: string; encrypted_password?: string; session_version?: unknown }
    | undefined;
  const ok = await compare(password, String(row?.encrypted_password ?? BURNER));
  if (!row || !ok) return null;
  const ver = Number(row.session_version ?? 0);
  if (!Number.isSafeInteger(ver) || ver < 0) return null;
  return {
    sub: String(row.id),
    email: String(row.email),
    exp: Math.floor(Date.now() / 1000) + SESSION_TTL_S,
    ver,
  };
}

export function tursoAuthActive(): boolean {
  return process.env.EMPIRE_AUTH_BACKEND === "turso" && !!process.env.AUTH_SESSION_SECRET;
}

