/**
 * POST /api/auth/forgot-password — { email }, Turnstile token in the
 * `cf-turnstile-response` header. Answers the same neutral message whether or
 * not an account exists; the logic and its guarantees are in
 * lib/password-reset/forgot.ts. The email goes out after the response (after()
 * is the Worker's waitUntil under OpenNext).
 */
import { NextRequest, NextResponse, after } from "next/server";
import { readBodyCapped } from "@/lib/read-body-capped";
import { tursoAuthActive } from "@/lib/turso-auth";
import { getTursoClient } from "@/lib/turso-client";
import { handleForgotPassword } from "@/lib/password-reset/forgot";
import { clientIp } from "@/lib/password-reset/network";
import { TURNSTILE_HEADER } from "@/lib/password-reset/turnstile";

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

  try {
    const result = await handleForgotPassword(
      {
        body,
        turnstileToken: req.headers.get(TURNSTILE_HEADER),
        ip: clientIp(req.headers),
        requestOrigin: new URL(req.url).origin,
      },
      // A plain call, never a method call: Workers' native fetch refuses a foreign `this`.
      { db, env: process.env, fetch: (input, init) => fetch(input, init), now: Date.now, log: console },
    );
    if (result.background) {
      // Only addresses with an account get here, so a failure must not change the
      // answer (a 503 for them alone would reveal which addresses exist).
      try {
        after(result.background);
      } catch (err) {
        console.error("[password-reset] could not schedule the reset email; none was sent:", err);
      }
    }
    return NextResponse.json(result.body, { status: result.status, headers: NO_STORE });
  } catch (err) {
    // A database outage: the same answer for every address, so nothing leaks.
    console.error("[password-reset] forgot-password request failed:", err);
    return unavailable();
  }
}
