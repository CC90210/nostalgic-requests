/**
 * POST /api/auth/reset-password — { token, password, confirm }. Sets the new
 * password through a live reset token, spends the token and every other open
 * token of the account, and ends every older session; the logic is in
 * lib/password-reset/reset.ts. On success the browser goes to sign in.
 */
import { NextRequest, NextResponse } from "next/server";
import { readBodyCapped } from "@/lib/read-body-capped";
import { SESSION_COOKIE, hashNewPassword, tursoAuthActive } from "@/lib/turso-auth";
import { getTursoClient } from "@/lib/turso-client";
import { clientIp } from "@/lib/password-reset/network";
import { handleResetPassword } from "@/lib/password-reset/reset";

export const runtime = "nodejs";

const MAX_BODY_BYTES = 4 * 1024;
const NO_STORE = { "Cache-Control": "no-store" };

const unavailable = () =>
  NextResponse.json(
    { ok: false, code: "unavailable", error: "Password reset is unavailable right now. Please try again later." },
    { status: 503, headers: NO_STORE },
  );

export async function POST(req: NextRequest) {
  if (!tursoAuthActive()) return NextResponse.json({ error: "not found" }, { status: 404, headers: NO_STORE });
  const db = getTursoClient();
  if (!db) {
    console.error("[password-reset] TURSO_DATABASE_URL / TURSO_AUTH_TOKEN are not set.");
    return unavailable();
  }

  const raw = await readBodyCapped(req, MAX_BODY_BYTES);
  if (!raw) return NextResponse.json({ ok: false, error: "request too large" }, { status: 413, headers: NO_STORE });
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return NextResponse.json({ ok: false, error: "invalid request" }, { status: 400, headers: NO_STORE });
  }

  let result;
  try {
    result = await handleResetPassword(
      { body, ip: clientIp(req.headers) },
      { db, now: Date.now, hashPassword: hashNewPassword },
    );
  } catch (err) {
    console.error("[password-reset] reset-password request failed:", err);
    return unavailable();
  }
  const res = NextResponse.json(result.body, { status: result.status, headers: NO_STORE });
  if (result.status === 200) {
    // Any session cookie in this browser predates the reset and no longer works;
    // clear it so the next page is a clean sign-in.
    res.cookies.set({ name: SESSION_COOKIE, value: "", path: "/", maxAge: 0 });
  }
  return res;
}
