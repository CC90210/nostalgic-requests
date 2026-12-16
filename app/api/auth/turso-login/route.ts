/** Password login against the migrated auth store (Turso). See breeze-portal
 * for the annotated original; 5-user app, same guarantees. */
import { NextRequest, NextResponse } from "next/server";
import { getTursoClient } from "@/lib/turso-client";
import { loginBuckets, withinLimits } from "@/lib/request-limits";
import { SESSION_COOKIE, signSession, tursoAuthActive, verifyPassword } from "@/lib/turso-auth";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  if (!tursoAuthActive()) return NextResponse.json({ error: "not found" }, { status: 404 });
  let body: { email?: string; password?: string };
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: "invalid request" }, { status: 400 });
  }
  if (typeof body.email !== "string" || typeof body.password !== "string") {
    return NextResponse.json({ error: "invalid request" }, { status: 400 });
  }
  const db = getTursoClient();
  if (!db) return NextResponse.json({ error: "auth backend unavailable" }, { status: 503 });
  // One count per network (cf-connecting-ip) and one per account, kept in Turso
  // (lib/request-limits.ts). A limiter that cannot count refuses.
  let allowed: boolean;
  try {
    allowed = await withinLimits(db, await loginBuckets(req.headers, body.email));
  } catch (err) {
    console.error("[turso-login] rate limit check failed; refusing:", err);
    return NextResponse.json({ error: "auth backend unavailable" }, { status: 503 });
  }
  if (!allowed) return NextResponse.json({ error: "too many attempts" }, { status: 429 });
  const session = await verifyPassword(db, body.email, body.password);
  if (!session) return NextResponse.json({ error: "invalid credentials" }, { status: 401 });
  const res = NextResponse.json({ ok: true, user: { id: session.sub, email: session.email } });
  res.cookies.set({
    name: SESSION_COOKIE, value: signSession(session),
    httpOnly: true, secure: process.env.NODE_ENV === "production",
    sameSite: "lax", path: "/", maxAge: 60 * 60 * 24 * 7,
  });
  return res;
}
