/**
 * The reset email, sent through OASIS Mail's service API (POST /api/service/v1/send;
 * contract: oasis-mail-live docs/INTEGRATION.md section 2). Never another provider.
 *
 * Config, read at runtime:
 *   OASIS_MAIL_URL         the service's origin (https://mail.oasisai.work)
 *   OASIS_MAIL_SEND_TOKEN  a send-only service token allowed to send as
 *                          support@nostalgicrequests.com
 * Missing either, nothing is sent and the caller logs it (the email path fails closed).
 */

export const RESET_EMAIL_FROM = "Nostalgic Requests <support@nostalgicrequests.com>";
export const RESET_EMAIL_SUBJECT = "Reset your Nostalgic Requests password";
const SEND_PATH = "/api/service/v1/send";
export const SEND_TIMEOUT_MS = 10_000;

/** One key per token row: OASIS Mail sends at most once per key for 24 hours. */
export const resetEmailIdempotencyKey = (tokenRowId: string) => `nostalgic-password-reset-${tokenRowId}`;

export interface ResetEmail {
  from: string;
  to: string[];
  subject: string;
  text: string;
  html: string;
  headers: Record<string, string>;
  /**
   * What OASIS Mail keeps in support@'s Sent folder: only the headers, never the body that carries the link
   * (INTEGRATION.md, POST /send). An OASIS Mail older than this field ignores it and keeps the whole message;
   * its answer then lacks `"sent_copy":"headers_only"` (SendOutcome.sentCopy).
   */
  sent_copy: "headers_only";
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function buildResetEmail(to: string, link: string): ResetEmail {
  const text = [
    "Hi,",
    "",
    "We got a request to reset the password for your Nostalgic Requests account.",
    "",
    "Choose a new password here:",
    link,
    "",
    "This link expires in 1 hour and works once.",
    "",
    "If you didn't ask for this, you can ignore this email. Your password won't change.",
    "",
    "Nostalgic Requests",
  ].join("\n");

  const safeLink = escapeHtml(link);
  const html = `<!DOCTYPE html>
<html lang="en">
<body style="margin:0;padding:24px;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#18181b;">
  <div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:12px;padding:32px;">
    <p style="margin:0 0 16px;font-size:16px;">Hi,</p>
    <p style="margin:0 0 24px;font-size:16px;line-height:1.5;">We got a request to reset the password for your Nostalgic Requests account.</p>
    <p style="margin:0 0 24px;">
      <a href="${safeLink}" style="display:inline-block;background:#7c3aed;color:#ffffff;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:8px;">Choose a new password</a>
    </p>
    <p style="margin:0 0 8px;font-size:14px;color:#52525b;">Or paste this link into your browser:</p>
    <p style="margin:0 0 24px;font-size:13px;word-break:break-all;"><a href="${safeLink}" style="color:#7c3aed;">${safeLink}</a></p>
    <p style="margin:0 0 8px;font-size:14px;color:#52525b;">This link expires in 1 hour and works once.</p>
    <p style="margin:0 0 24px;font-size:14px;color:#52525b;">If you didn't ask for this, you can ignore this email. Your password won't change.</p>
    <p style="margin:0;font-size:14px;color:#52525b;">Nostalgic Requests</p>
  </div>
</body>
</html>`;

  return {
    from: RESET_EMAIL_FROM,
    to: [to],
    subject: RESET_EMAIL_SUBJECT,
    text,
    html,
    // RFC 3834: an automatic message, so out-of-office replies and the like stay quiet.
    headers: { "Auto-Submitted": "auto-generated" },
    // The link signs a DJ in: the copy OASIS Mail keeps holds the headers only.
    sent_copy: "headers_only",
  };
}

export type MailConfig = { url: string; token: string };

/** The send endpoint and token, or why there are none. */
export function mailConfig(
  env: Record<string, string | undefined>,
): { ok: true; config: MailConfig } | { ok: false; reason: string } {
  const origin = env.OASIS_MAIL_URL?.trim();
  const token = env.OASIS_MAIL_SEND_TOKEN?.trim();
  if (!origin) return { ok: false, reason: "OASIS_MAIL_URL is not set" };
  if (!token) return { ok: false, reason: "OASIS_MAIL_SEND_TOKEN is not set" };
  let url: URL;
  try {
    url = new URL(SEND_PATH, origin);
  } catch {
    return { ok: false, reason: "OASIS_MAIL_URL is not a URL" };
  }
  // The bearer token never travels in clear text, except to a local server under `next dev`.
  if (url.protocol !== "https:" && !(env.NODE_ENV === "development" && url.protocol === "http:")) {
    return { ok: false, reason: "OASIS_MAIL_URL must be https" };
  }
  return { ok: true, config: { url: url.toString(), token } };
}

export type SendOutcome =
  /** Sent. `sentCopy` is "headers_only" only when OASIS Mail's answer confirms it kept no body. */
  | { kind: "sent"; sentCopy: "headers_only" | "full" }
  /** OASIS Mail answered and did not send: nothing went out. */
  | { kind: "refused"; status: number; code: string }
  /** No answer, or one that does not settle it (5xx, 409 in flight): it may have gone out. */
  | { kind: "unknown"; detail: string };

/**
 * One POST to OASIS Mail. Not retried here: OASIS Mail is the authority on what
 * became of a send (GET /api/service/v1/sends/{key}), and the key makes a
 * deliberate retry safe.
 */
export async function sendResetEmail(
  email: ResetEmail,
  idempotencyKey: string,
  config: MailConfig,
  fetchImpl: typeof fetch,
  timeoutMs: number = SEND_TIMEOUT_MS,
): Promise<SendOutcome> {
  let res: Response;
  try {
    res = await fetchImpl(config.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.token}`,
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify(email),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return { kind: "unknown", detail: err instanceof Error ? err.message : String(err) };
  }
  if (res.ok) {
    let echoed: unknown;
    try {
      echoed = ((await res.json()) as { sent_copy?: unknown } | null)?.sent_copy;
    } catch {
      echoed = undefined;
    }
    return { kind: "sent", sentCopy: echoed === "headers_only" ? "headers_only" : "full" };
  }
  let code = "";
  try {
    const body = (await res.json()) as { error?: { code?: unknown } };
    code = typeof body?.error?.code === "string" ? body.error.code : "";
  } catch {
    code = "";
  }
  // 409 means a send under this key is still in flight: its outcome is not known yet.
  if (res.status >= 500 || res.status === 409) {
    return { kind: "unknown", detail: `HTTP ${res.status}${code ? ` ${code}` : ""}` };
  }
  return { kind: "refused", status: res.status, code: code || "refused" };
}
