/**
 * A raw libSQL client for the auth tables, which take hand-written SQL rather
 * than the PostgREST-style builder in lib/supabase-admin.ts.
 *
 * Made per call, like app/api/auth/turso-login: the web client holds no
 * connection, so this is only an object, and nothing is shared across requests
 * on a Worker isolate.
 */
import "server-only";
import { createClient, type Client } from "@libsql/client/web";

/** null when TURSO_DATABASE_URL or TURSO_AUTH_TOKEN is missing; callers fail closed. */
export function getTursoClient(): Client | null {
  const url = process.env.TURSO_DATABASE_URL;
  const authToken = process.env.TURSO_AUTH_TOKEN;
  if (!url || !authToken) return null;
  return createClient({ url, authToken });
}
