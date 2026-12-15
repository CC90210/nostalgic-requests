/**
 * /reset-password?token=… — the link in the reset email.
 *
 * The token is checked here, on the server (its hash, unused, not superseded,
 * not expired), before any form is shown. This page's URL holds a live token,
 * so next.config.ts gives it Referrer-Policy: no-referrer and an ENFORCED
 * Content-Security-Policy with no third-party origin (no analytics beacon or any
 * other outside script can run here), and the form takes the token out of the
 * address bar once it has loaded.
 */
import type { Metadata } from "next";
import Link from "next/link";
import { AuthShell } from "@/components/auth/AuthShell";
import { findRedeemableToken } from "@/lib/password-reset/store";
import { hashResetToken, isWellFormedResetToken } from "@/lib/password-reset/tokens";
import { getTursoClient } from "@/lib/turso-client";
import { tursoAuthMode } from "@/lib/turso-session";
import { ResetPasswordForm } from "./ResetPasswordForm";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Choose a new password",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

type LinkState = "missing" | "invalid" | "unavailable" | "ok";

async function linkState(token: string | null): Promise<LinkState> {
  if (!token) return "missing";
  if (!isWellFormedResetToken(token)) return "invalid";
  if (!tursoAuthMode()) return "unavailable";
  const db = getTursoClient();
  if (!db) {
    console.error("[password-reset] TURSO_DATABASE_URL / TURSO_AUTH_TOKEN are not set.");
    return "unavailable";
  }
  try {
    return (await findRedeemableToken(db, await hashResetToken(token), Date.now())) ? "ok" : "invalid";
  } catch (err) {
    console.error("[password-reset] could not check a reset link:", err);
    return "unavailable";
  }
}

function RequestNewLink() {
  return (
    <Link
      href="/forgot-password"
      className="block w-full text-center py-3.5 rounded-xl font-semibold text-white bg-gradient-to-r from-purple-600 to-pink-600 hover:from-purple-500 hover:to-pink-500 shadow-lg shadow-purple-500/25 transition-all"
    >
      Request a new link
    </Link>
  );
}

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

export default async function ResetPasswordPage({ searchParams }: Props) {
  const { token } = await searchParams;
  const raw = typeof token === "string" ? token : null;
  const state = await linkState(raw);

  if (state === "ok" && raw) {
    return (
      <AuthShell title="Choose a new password" intro="Pick a new password for your Nostalgic Requests account.">
        <ResetPasswordForm token={raw} />
      </AuthShell>
    );
  }
  if (state === "missing") {
    return (
      <AuthShell
        title="Open the link from your email"
        intro="This page needs the reset link from the email we sent you. Open it from the email again, or ask for a new one."
      >
        <RequestNewLink />
      </AuthShell>
    );
  }
  if (state === "invalid") {
    return (
      <AuthShell
        title="This link no longer works"
        intro="Reset links work once, for 1 hour. If you asked for more than one, only the newest email's link works."
      >
        <RequestNewLink />
      </AuthShell>
    );
  }
  return (
    <AuthShell title="Password reset is unavailable" intro="Something on our side isn't working. Please try again later.">
      <RequestNewLink />
    </AuthShell>
  );
}
