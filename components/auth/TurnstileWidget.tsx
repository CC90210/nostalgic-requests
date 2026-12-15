"use client";

/**
 * Cloudflare Turnstile widget (explicit rendering), after PropFlow's
 * src/components/security/TurnstileWidget.tsx.
 *
 * The form keeps the token this reports, sends it in the `cf-turnstile-response`
 * header, and bumps `resetKey` after every submit attempt: a token is redeemed
 * once, so a retry needs a fresh one. The server decides; this only collects.
 *
 * The site key comes from the server page at request time (TURNSTILE_SITE_KEY),
 * not from a NEXT_PUBLIC_ variable, so setting it needs no rebuild. Without one
 * the widget cannot render: under `next dev` that is allowed (the server skips
 * the check there); anywhere else the form says so and stays disabled.
 */
import { useEffect, useRef, useState } from "react";
import { turnstileLoader, type TurnstileApi } from "./turnstile-loader";

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

let pageLoader: (() => Promise<TurnstileApi>) | null = null;

/** Created on first use, in the browser: the module also loads on the server. */
function loadTurnstile(): Promise<TurnstileApi> {
  pageLoader ??= turnstileLoader(window, document);
  return pageLoader();
}

type Props = {
  siteKey: string | null;
  action: string;
  /** A fresh token, or null when there is none (expired, errored or reset). */
  onToken: (token: string | null) => void;
  /** Bump after each submit attempt to get a new single-use token. */
  resetKey?: number;
  /** True under `next dev` with no site key: nothing to render, nothing required. */
  bypassed?: boolean;
};

export function TurnstileWidget({ siteKey, action, onToken, resetKey = 0, bypassed = false }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const widgetIdRef = useRef<string | null>(null);
  const onTokenRef = useRef(onToken);
  // A failed script load is offered a retry here: the form cannot submit without a token, so without one the
  // DJ would be stuck until a page reload. Bumping `attempt` re-runs the load effect.
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    onTokenRef.current = onToken;
  }, [onToken]);

  useEffect(() => {
    if (!siteKey) return;
    let cancelled = false;
    loadTurnstile()
      .then((turnstile) => {
        if (cancelled || !containerRef.current) return;
        widgetIdRef.current =
          turnstile.render(containerRef.current, {
            sitekey: siteKey,
            action,
            theme: "dark",
            callback: (token: string) => onTokenRef.current(token),
            "expired-callback": () => onTokenRef.current(null),
            "error-callback": () => onTokenRef.current(null),
          }) ?? null;
      })
      .catch((err) => {
        console.error("Turnstile could not load:", err);
        onTokenRef.current(null);
        if (!cancelled) setLoadFailed(true);
      });
    return () => {
      cancelled = true;
      if (widgetIdRef.current && window.turnstile) window.turnstile.remove(widgetIdRef.current);
      widgetIdRef.current = null;
    };
  }, [siteKey, action, attempt]);

  useEffect(() => {
    if (resetKey === 0 || !widgetIdRef.current || !window.turnstile) return;
    window.turnstile.reset(widgetIdRef.current);
    onTokenRef.current(null);
  }, [resetKey]);

  if (!siteKey) {
    return bypassed ? null : (
      <p role="alert" className="text-sm text-red-400">
        The security check is not configured, so this form is turned off. Please contact support.
      </p>
    );
  }
  return (
    <div>
      <div ref={containerRef} className={loadFailed ? undefined : "min-h-[65px]"} />
      {loadFailed && (
        <p role="alert" className="text-sm text-red-400">
          The security check didn&apos;t load. Check your connection, then{" "}
          <button
            type="button"
            className="underline underline-offset-2 hover:text-red-300"
            onClick={() => {
              setLoadFailed(false);
              setAttempt((n) => n + 1);
            }}
          >
            try again
          </button>
          .
        </p>
      )}
    </div>
  );
}
