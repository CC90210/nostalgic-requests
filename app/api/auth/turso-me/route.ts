/** Who am I? — cookie-verified identity for the client AuthContext. */
import { NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE, tursoAuthActive, verifySessionAgainstDb } from "@/lib/turso-auth";
import { getTursoClient } from "@/lib/turso-client";

export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  if (!tursoAuthActive()) return NextResponse.json({ user: null }, { status: 404 });
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  if (!token) return NextResponse.json({ user: null });
  const db = getTursoClient();
  if (!db) {
    console.error("[auth] TURSO_DATABASE_URL / TURSO_AUTH_TOKEN are not set: no session can be checked.");
    return NextResponse.json({ user: null }, { status: 503 });
  }
  let session;
  try {
    // Signature AND account: a session issued before a password reset is refused here.
    session = await verifySessionAgainstDb(db, token);
  } catch (err) {
    console.error("[auth] session check failed:", err);
    return NextResponse.json({ user: null }, { status: 503 });
  }
  if (!session) {
    // A cookie that no longer signs anyone in (expired, tampered, or from before a
    // password reset) is cleared, so the browser stops sending it.
    const res = NextResponse.json({ user: null });
    res.cookies.set({ name: SESSION_COOKIE, value: "", path: "/", maxAge: 0 });
    return res;
  }
  return NextResponse.json({ user: { id: session.sub, email: session.email } });
}

export async function DELETE() {
  const res = NextResponse.json({ ok: true });
  res.cookies.set({ name: SESSION_COOKIE, value: "", path: "/", maxAge: 0 });
  return res;
}
