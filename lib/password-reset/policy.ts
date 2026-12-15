/**
 * The rules of the reset flow that the browser and the server must agree on.
 * No server imports: the forms import this file to check input before sending,
 * and the API routes run the same checks again.
 */

/** The one answer to every accepted "forgot password" request, account or not. */
export const NEUTRAL_RESET_MESSAGE = "If an account exists for that email, a reset link is on its way.";

/**
 * Past the network's limit. It counts requests from the network whatever the
 * addresses, so saying so reveals nothing about any account.
 */
export const FORGOT_RATE_LIMITED_ERROR = "Too many reset requests. Wait a while, then try again.";

/**
 * Email is not set up on this deployment, so no one could get a link: the page
 * says so instead of promising one. It depends only on the setup, never on the address.
 */
export const RESET_UNAVAILABLE_ERROR =
  "Password reset isn't available right now. Please try again later, or email support@nostalgicrequests.com.";

/**
 * Sign-up's rule (app/(auth)/login and app/signup: "Password must be at least 6
 * characters"), so a reset cannot set a password sign-up would refuse.
 */
export const MIN_PASSWORD_LENGTH = 6;
/**
 * bcrypt reads only the first 72 bytes of a password; anything after them would
 * be silently ignored at sign-in. Longer passwords are refused instead.
 */
export const MAX_PASSWORD_BYTES = 72;

export type PasswordCheck =
  | { ok: true }
  | { ok: false; code: "password_too_short" | "password_too_long" | "password_mismatch"; error: string };

export function checkNewPassword(password: unknown, confirm: unknown): PasswordCheck {
  if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) {
    return { ok: false, code: "password_too_short", error: `Use at least ${MIN_PASSWORD_LENGTH} characters.` };
  }
  if (new TextEncoder().encode(password).length > MAX_PASSWORD_BYTES) {
    // The limit is in bytes, not characters: 37 "é" are 74 bytes and 25 "漢" are 75, so say which characters take more.
    return {
      ok: false,
      code: "password_too_long",
      error:
        `Use at most ${MAX_PASSWORD_BYTES} bytes. A plain letter or number is 1 byte; accented letters, ` +
        "characters from other languages and emoji are 2 to 4 bytes each.",
    };
  }
  if (password !== confirm) {
    return { ok: false, code: "password_mismatch", error: "The two passwords don't match." };
  }
  return { ok: true };
}

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Trimmed and lower-cased (how sign-in matches addresses), or null when it is not an address. */
export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const email = raw.trim().toLowerCase();
  if (email.length < 3 || email.length > 254 || !EMAIL_SHAPE.test(email)) return null;
  return email;
}

/** Where every reset link points. Fixed, never taken from the request's Host. */
export const PRODUCTION_ORIGIN = "https://nostalgicrequests.com";

/**
 * The origin to build a link on. Production always uses the fixed origin: a
 * link built from the request's Host (or an X-Forwarded-Host a client chose)
 * would let anyone have our email send a victim's live token to their server.
 * Only `next dev` links back to the machine it runs on.
 */
export function linkOrigin(nodeEnv: string | undefined, requestOrigin: string): string {
  return nodeEnv === "development" ? requestOrigin : PRODUCTION_ORIGIN;
}

export function resetLink(origin: string, token: string): string {
  const url = new URL("/reset-password", origin);
  url.searchParams.set("token", token);
  return url.toString();
}
