/** Server-component session resolution under Turso auth mode. */
import "server-only";
import { cookies } from "next/headers";
import { SESSION_COOKIE, verifySessionAgainstDb } from "./turso-auth";
import { getTursoClient } from "./turso-client";

/**
 * The signed-in DJ, or null. Checks the cookie's signature and then the account:
 * still active, and still on the session_version the cookie was issued with, so
 * a password reset signs out every older session (lib/turso-auth.ts).
 */
export async function getTursoUser(): Promise<{ id: string; email: string } | null> {
  if (process.env.EMPIRE_AUTH_BACKEND !== "turso" || !process.env.AUTH_SESSION_SECRET) {
    return null;
  }
  const store = await cookies();
  const token = store.get(SESSION_COOKIE)?.value;
  if (!token) return null;
  const db = getTursoClient();
  if (!db) {
    console.error("[auth] TURSO_DATABASE_URL / TURSO_AUTH_TOKEN are not set: no session can be checked, so none is accepted.");
    return null;
  }
  const session = await verifySessionAgainstDb(db, token);
  return session ? { id: session.sub, email: session.email } : null;
}

export function tursoAuthMode(): boolean {
  return process.env.EMPIRE_AUTH_BACKEND === "turso" && !!process.env.AUTH_SESSION_SECRET;
}
