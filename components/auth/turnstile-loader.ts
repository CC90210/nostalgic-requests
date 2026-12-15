/**
 * Loads Cloudflare's Turnstile script once per page and hands back its API.
 * Browser-only (the widget calls it from an effect); the window and document are
 * passed in so the retry rules can be tested without a browser.
 */
export type TurnstileApi = {
  render(container: HTMLElement, options: Record<string, unknown>): string | null | undefined;
  reset(widgetId: string): void;
  remove(widgetId: string): void;
};

export const TURNSTILE_SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

export type LoaderWindow = { turnstile?: TurnstileApi };
export type LoaderDocument = Pick<Document, "createElement" | "head">;

/** One loader per page: concurrent callers share the request. */
export function turnstileLoader(win: LoaderWindow, doc: LoaderDocument): () => Promise<TurnstileApi> {
  let pending: Promise<TurnstileApi> | null = null;
  return function load(): Promise<TurnstileApi> {
    if (win.turnstile) return Promise.resolve(win.turnstile);
    pending ??= new Promise<TurnstileApi>((resolve, reject) => {
      const script = doc.createElement("script");
      script.src = TURNSTILE_SCRIPT_SRC;
      script.async = true;
      script.onload = () => {
        if (win.turnstile) return resolve(win.turnstile);
        pending = null; // a failed load never sticks: the next try requests the script again
        reject(new Error("Turnstile did not initialise"));
      };
      script.onerror = () => {
        pending = null;
        reject(new Error("Turnstile script failed to load"));
      };
      doc.head.appendChild(script);
    });
    return pending;
  };
}
