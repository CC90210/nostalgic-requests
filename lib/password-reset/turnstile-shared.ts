/**
 * Turnstile names shared by the browser widget and the server check. No server
 * code here: the forgot-password form bundles this file.
 */

/** The request header the form sends its Turnstile token in. */
export const TURNSTILE_HEADER = "cf-turnstile-response";
/** The action the forgot-password widget declares; Siteverify must return it. */
export const FORGOT_PASSWORD_ACTION = "forgot_password";
