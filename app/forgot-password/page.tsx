import type { Metadata } from "next";
import { AuthShell } from "@/components/auth/AuthShell";
import { tursoAuthMode } from "@/lib/turso-session";
import { ForgotPasswordForm } from "./ForgotPasswordForm";

// Rendered per request: the Turnstile site key is read from the Worker's
// environment now, not baked in at build time.
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Forgot password",
  robots: { index: false, follow: false },
};

export default function ForgotPasswordPage() {
  const siteKey = process.env.TURNSTILE_SITE_KEY?.trim() || null;
  const checkBypassed = !siteKey && process.env.NODE_ENV === "development";
  return (
    <AuthShell
      title="Forgot your password?"
      intro="Enter the email you sign in with, and we'll send you a link to choose a new password."
    >
      {tursoAuthMode() ? (
        <ForgotPasswordForm siteKey={siteKey} checkBypassed={checkBypassed} />
      ) : (
        <p role="alert" className="text-sm text-red-400">
          Password reset is unavailable right now. Please try again later.
        </p>
      )}
    </AuthShell>
  );
}
