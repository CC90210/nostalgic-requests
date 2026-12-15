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
import { useEffect, useRef } from "react";

type TurnstileApi = {
  render(container: HTMLElement, options: Record<string, unknown>): string | null | undefined;
  reset(widgetId: string): void;
  remove(widgetId: string): void;
};

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

const SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
let scriptLoad: Promise<TurnstileApi> | null = null;

function loadTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  scriptLoad ??= new Promise<TurnstileApi>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = SCRIPT_SRC;
    script.async = true;
    script.onload = () => (window.turnstile ? resolve(window.turnstile) : reject(new Error("Turnstile did not initialise")));
    script.onerror = () => {
      scriptLoad = null;
      reject(new Error("Turnstile script failed to load"));
    };
    document.head.appendChild(script);
  });
  return scriptLoad;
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
      });
    return () => {
      cancelled = true;
      if (widgetIdRef.current && window.turnstile) window.turnstile.remove(widgetIdRef.current);
      widgetIdRef.current = null;
    };
  }, [siteKey, action]);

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
  return <div ref={containerRef} className="min-h-[65px]" />;
}
