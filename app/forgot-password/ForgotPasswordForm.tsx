"use client";

import { useCallback, useState } from "react";
import Link from "next/link";
import { Loader2, Mail, MailCheck } from "lucide-react";
import { TurnstileWidget } from "@/components/auth/TurnstileWidget";
import { NEUTRAL_RESET_MESSAGE, normalizeEmail } from "@/lib/password-reset/policy";
import { FORGOT_PASSWORD_ACTION, TURNSTILE_HEADER } from "@/lib/password-reset/turnstile-shared";

type Props = {
  siteKey: string | null;
  /** `next dev` without a site key: the server skips Turnstile, so the form does too. */
  checkBypassed: boolean;
};

export function ForgotPasswordForm({ siteKey, checkBypassed }: Props) {
  const [email, setEmail] = useState("");
  const [token, setToken] = useState<string | null>(null);
  const [resetKey, setResetKey] = useState(0);
  const [sending, setSending] = useState(false);
  const [sentMessage, setSentMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const onToken = useCallback((t: string | null) => setToken(t), []);
  const checkReady = checkBypassed || !!token;
  const formUsable = checkBypassed || !!siteKey;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (sending) return;
    setError(null);
    if (!normalizeEmail(email)) {
      setError("Enter a valid email address.");
      return;
    }
    if (!checkReady) {
      setError("Complete the security check first.");
      return;
    }
    setSending(true);
    try {
      const res = await fetch("/api/auth/forgot-password", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(token ? { [TURNSTILE_HEADER]: token } : {}) },
        body: JSON.stringify({ email }),
      });
      const data = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
      if (res.ok) {
        setSentMessage(data.message || NEUTRAL_RESET_MESSAGE);
        return;
      }
      setError(data.error || "Something went wrong. Please try again.");
    } catch {
      setError("Couldn't reach the server. Check your connection and try again.");
    } finally {
      setSending(false);
      // A Turnstile token works once: every attempt needs a fresh one.
      setToken(null);
      setResetKey((k) => k + 1);
    }
  }

  if (sentMessage) {
    return (
      <div className="space-y-4" role="status">
        <div className="flex items-start gap-3 rounded-xl border border-purple-500/30 bg-purple-500/10 p-4">
          <MailCheck className="w-5 h-5 text-purple-300 shrink-0 mt-0.5" />
          <p className="text-sm text-gray-200">{sentMessage}</p>
        </div>
        <p className="text-sm text-gray-400">
          The link works for 1 hour. It can take a minute or two to arrive, so check your spam folder too.
        </p>
        <Link href="/login" className="inline-block text-sm font-medium text-purple-400 hover:text-purple-300">
          Back to sign in
        </Link>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4" noValidate>
      <div>
        <label htmlFor="email" className="block text-sm font-medium text-gray-300 mb-2">
          Email
        </label>
        <div className="relative">
          <Mail className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-gray-500" />
          <input
            id="email"
            type="email"
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="dj@example.com"
            className="w-full pl-11 pr-4 py-3 bg-[#0A0A0B] border border-[#2D2D2D] rounded-xl text-white placeholder-gray-500 focus:outline-none focus:border-purple-500 focus:ring-2 focus:ring-purple-500/20 transition-all"
            required
            disabled={sending}
          />
        </div>
      </div>

      <TurnstileWidget
        siteKey={siteKey}
        action={FORGOT_PASSWORD_ACTION}
        onToken={onToken}
        resetKey={resetKey}
        bypassed={checkBypassed}
      />

      {error && (
        <p role="alert" className="text-sm text-red-400">
          {error}
        </p>
      )}

      <button
        type="submit"
        disabled={sending || !formUsable}
        className={`w-full py-3.5 rounded-xl font-semibold text-white transition-all ${
          sending || !formUsable
            ? "bg-gray-600 cursor-not-allowed"
            : "bg-gradient-to-r from-purple-600 to-pink-600 hover:from-purple-500 hover:to-pink-500 shadow-lg shadow-purple-500/25 hover:shadow-purple-500/40"
        }`}
      >
        {sending ? (
          <span className="flex items-center justify-center gap-2">
            <Loader2 className="w-5 h-5 animate-spin" />
            Sending...
          </span>
        ) : (
          "Send reset link"
        )}
      </button>
    </form>
  );
}
