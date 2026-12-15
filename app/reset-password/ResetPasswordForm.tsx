"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { CheckCircle2, Loader2, Lock } from "lucide-react";
import { MIN_PASSWORD_LENGTH, checkNewPassword } from "@/lib/password-reset/policy";

const inputClass =
  "w-full pl-11 pr-4 py-3 bg-[#0A0A0B] border border-[#2D2D2D] rounded-xl text-white placeholder-gray-500 focus:outline-none focus:border-purple-500 focus:ring-2 focus:ring-purple-500/20 transition-all";

export function ResetPasswordForm({ token }: { token: string }) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [linkDead, setLinkDead] = useState(false);

  // The token stays in this component's memory; take it out of the address bar
  // and the history entry, where it would otherwise sit while the link is live.
  useEffect(() => {
    window.history.replaceState(null, "", "/reset-password");
  }, []);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (saving) return;
    setError(null);
    const check = checkNewPassword(password, confirm);
    if (!check.ok) {
      setError(check.error);
      return;
    }
    setSaving(true);
    try {
      const res = await fetch("/api/auth/reset-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, password, confirm }),
      });
      const data = (await res.json().catch(() => ({}))) as { code?: string; error?: string };
      if (res.ok) {
        setDone(true);
        // A full page load, not router.replace: the app-wide auth state may still
        // hold the session this reset just ended, and /login would bounce a
        // "signed-in" visitor to the dashboard before the toast shows.
        window.location.replace(new URL("/login?reset=done", window.location.origin).toString());
        return;
      }
      if (data.code === "invalid_token") {
        setLinkDead(true);
        return;
      }
      setError(data.error || "Something went wrong. Please try again.");
    } catch {
      setError("Couldn't reach the server. Check your connection and try again.");
    } finally {
      setSaving(false);
    }
  }

  if (done) {
    return (
      <div className="flex items-start gap-3 rounded-xl border border-green-500/30 bg-green-500/10 p-4" role="status">
        <CheckCircle2 className="w-5 h-5 text-green-400 shrink-0 mt-0.5" />
        <p className="text-sm text-gray-200">Your password is changed. Taking you to sign in...</p>
      </div>
    );
  }

  if (linkDead) {
    return (
      <div className="space-y-4" role="alert">
        <p className="text-sm text-gray-200">
          This link has expired or was already used. Reset links work once, for 1 hour.
        </p>
        <Link href="/forgot-password" className="inline-block text-sm font-medium text-purple-400 hover:text-purple-300">
          Request a new link
        </Link>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4" noValidate>
      <div>
        <label htmlFor="new-password" className="block text-sm font-medium text-gray-300 mb-2">
          New password
        </label>
        <div className="relative">
          <Lock className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-gray-500" />
          <input
            id="new-password"
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className={inputClass}
            minLength={MIN_PASSWORD_LENGTH}
            required
            disabled={saving}
          />
        </div>
        <p className="text-gray-500 text-xs mt-2">At least {MIN_PASSWORD_LENGTH} characters</p>
      </div>

      <div>
        <label htmlFor="confirm-password" className="block text-sm font-medium text-gray-300 mb-2">
          Confirm new password
        </label>
        <div className="relative">
          <Lock className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-gray-500" />
          <input
            id="confirm-password"
            type="password"
            autoComplete="new-password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            className={inputClass}
            minLength={MIN_PASSWORD_LENGTH}
            required
            disabled={saving}
          />
        </div>
      </div>

      {error && (
        <p role="alert" className="text-sm text-red-400">
          {error}
        </p>
      )}

      <button
        type="submit"
        disabled={saving}
        className={`w-full py-3.5 rounded-xl font-semibold text-white transition-all ${
          saving
            ? "bg-gray-600 cursor-not-allowed"
            : "bg-gradient-to-r from-purple-600 to-pink-600 hover:from-purple-500 hover:to-pink-500 shadow-lg shadow-purple-500/25 hover:shadow-purple-500/40"
        }`}
      >
        {saving ? (
          <span className="flex items-center justify-center gap-2">
            <Loader2 className="w-5 h-5 animate-spin" />
            Saving...
          </span>
        ) : (
          "Save new password"
        )}
      </button>
    </form>
  );
}
