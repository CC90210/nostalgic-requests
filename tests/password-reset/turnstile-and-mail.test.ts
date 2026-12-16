/**
 * Turnstile Siteverify and the OASIS Mail send, against fake fetches.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  FORGOT_PASSWORD_ACTION,
  expectedTurnstileHostnames,
  verifyTurnstile,
} from "../../lib/password-reset/turnstile";
import {
  RESET_EMAIL_FROM,
  RESET_EMAIL_SUBJECT,
  buildResetEmail,
  mailConfig,
  resetEmailIdempotencyKey,
  sendResetEmail,
} from "../../lib/password-reset/mail";
import { captureLog, fakeFetch } from "./helpers";

const PROD = { NODE_ENV: "production", TURNSTILE_SECRET_KEY: "test-turnstile-secret" };
const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

function siteverify(result: Record<string, unknown>, status = 200) {
  return fakeFetch(() => new Response(JSON.stringify(result), { status, headers: { "content-type": "application/json" } }));
}

const GOOD = { success: true, action: FORGOT_PASSWORD_ACTION, hostname: "nostalgicrequests.com", "error-codes": [] };

describe("Turnstile Siteverify", () => {
  test("a good token passes, and the check sends secret, response and remoteip", async () => {
    const f = siteverify(GOOD);
    const verdict = await verifyTurnstile("tok-123", {
      action: FORGOT_PASSWORD_ACTION,
      remoteIp: "203.0.113.7",
      env: PROD,
      fetch: f.fetch,
      log: captureLog(),
    });
    assert.deepEqual(verdict, { ok: true, bypassed: false });
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].url, SITEVERIFY);
    assert.equal(f.calls[0].init.method, "POST");
    const form = new URLSearchParams(String(f.calls[0].init.body));
    assert.equal(form.get("secret"), "test-turnstile-secret");
    assert.equal(form.get("response"), "tok-123");
    assert.equal(form.get("remoteip"), "203.0.113.7");
    assert.ok(f.calls[0].init.signal, "the call has a timeout");
  });

  test("no secret: refused in production (503), skipped only under next dev", async () => {
    const f = siteverify(GOOD);
    const log = captureLog();
    const prod = await verifyTurnstile("tok", { action: FORGOT_PASSWORD_ACTION, remoteIp: null, env: { NODE_ENV: "production" }, fetch: f.fetch, log });
    assert.equal(prod.ok, false);
    assert.equal(!prod.ok && prod.status, 503);
    assert.equal(!prod.ok && prod.code, "turnstile_not_configured");
    assert.equal(log.errors.length, 1);
    const dev = await verifyTurnstile(null, { action: FORGOT_PASSWORD_ACTION, remoteIp: null, env: { NODE_ENV: "development" }, fetch: f.fetch, log });
    assert.deepEqual(dev, { ok: true, bypassed: true });
    assert.equal(f.calls.length, 0);
  });

  test("a missing or oversized token is refused without calling Siteverify", async () => {
    const f = siteverify(GOOD);
    for (const token of [null, "", "   ", "x".repeat(2049)]) {
      const v = await verifyTurnstile(token, { action: FORGOT_PASSWORD_ACTION, remoteIp: null, env: PROD, fetch: f.fetch, log: captureLog() });
      assert.equal(!v.ok && v.status, 403);
      assert.equal(!v.ok && v.code, "turnstile_required");
    }
    assert.equal(f.calls.length, 0);
  });

  test("success false, the wrong action, or a hostname off the list: 403", async () => {
    const cases: Record<string, unknown>[] = [
      { success: false, "error-codes": ["invalid-input-response"] },
      { success: false, "error-codes": ["timeout-or-duplicate"] },
      { ...GOOD, action: "login" },
      { ...GOOD, action: undefined },
      { ...GOOD, hostname: "attacker.example.com" },
      { ...GOOD, hostname: "localhost" },
      { ...GOOD, success: "true" },
    ];
    for (const result of cases) {
      const v = await verifyTurnstile("tok", { action: FORGOT_PASSWORD_ACTION, remoteIp: null, env: PROD, fetch: siteverify(result).fetch, log: captureLog() });
      assert.equal(!v.ok && v.status, 403, JSON.stringify(result));
      assert.equal(!v.ok && v.code, "turnstile_failed");
    }
  });

  test("Siteverify down, erroring or rejecting our secret: 503, failing closed", async () => {
    const down = fakeFetch(() => {
      throw new TypeError("network down");
    });
    const cases = [
      down.fetch,
      siteverify(GOOD, 500).fetch,
      fakeFetch(() => new Response("<html>", { status: 200 })).fetch,
      siteverify({ success: false, "error-codes": ["invalid-input-secret"] }).fetch,
    ];
    for (const fetchImpl of cases) {
      const log = captureLog();
      const v = await verifyTurnstile("tok", { action: FORGOT_PASSWORD_ACTION, remoteIp: null, env: PROD, fetch: fetchImpl, log });
      assert.equal(!v.ok && v.status, 503);
      assert.equal(log.errors.length, 1);
    }
  });

  test("hostname allowlist: fixed, localhost only under next dev", () => {
    // Both custom domains serve the app (www does not redirect), so a reset started on either one passes.
    assert.deepEqual([...expectedTurnstileHostnames({ NODE_ENV: "production" })], ["nostalgicrequests.com", "www.nostalgicrequests.com"]);
    assert.deepEqual(
      [...expectedTurnstileHostnames({ NODE_ENV: "production", TURNSTILE_HOSTNAMES: "nostalgicrequests.com, www.nostalgicrequests.com,localhost" })],
      ["nostalgicrequests.com", "www.nostalgicrequests.com"],
    );
    const dev = expectedTurnstileHostnames({ NODE_ENV: "development" });
    assert.ok(dev.has("localhost") && dev.has("127.0.0.1") && dev.has("nostalgicrequests.com"));
  });
});

describe("the reset email", () => {
  const link = "https://nostalgicrequests.com/reset-password?token=abc_DEF-123";

  test("from support@, the agreed subject, text and HTML, marked automatic", () => {
    const email = buildResetEmail("dj@example.com", link);
    assert.equal(email.from, "Nostalgic Requests <support@nostalgicrequests.com>");
    assert.equal(email.from, RESET_EMAIL_FROM);
    assert.equal(email.subject, "Reset your Nostalgic Requests password");
    assert.equal(email.subject, RESET_EMAIL_SUBJECT);
    assert.deepEqual(email.to, ["dj@example.com"]);
    assert.deepEqual(email.headers, { "Auto-Submitted": "auto-generated" });
    for (const part of [email.text, email.html]) {
      assert.ok(part.includes(link));
      assert.ok(part.includes("expires in 1 hour"));
      assert.ok(part.includes("you can ignore this email"));
    }
  });

  test("it asks OASIS Mail to keep only the headers in its Sent copy: the link must not stay in the mailbox", () => {
    assert.equal(buildResetEmail("dj@example.com", link).sent_copy, "headers_only");
  });

  test("the link is escaped in the HTML part", () => {
    const html = buildResetEmail("dj@example.com", 'https://nostalgicrequests.com/reset-password?token=a"><script>').html;
    assert.ok(!html.includes('"><script>'));
    assert.ok(html.includes("&quot;&gt;&lt;script&gt;"));
  });

  test("config: both variables, https only (http only under next dev)", () => {
    assert.deepEqual(mailConfig({}), { ok: false, reason: "OASIS_MAIL_URL is not set" });
    assert.deepEqual(mailConfig({ OASIS_MAIL_URL: "https://mail.example.com" }), { ok: false, reason: "OASIS_MAIL_SEND_TOKEN is not set" });
    assert.deepEqual(mailConfig({ OASIS_MAIL_URL: "not a url", OASIS_MAIL_SEND_TOKEN: "t" }), { ok: false, reason: "OASIS_MAIL_URL is not a URL" });
    assert.deepEqual(
      mailConfig({ NODE_ENV: "production", OASIS_MAIL_URL: "http://mail.example.com", OASIS_MAIL_SEND_TOKEN: "t" }),
      { ok: false, reason: "OASIS_MAIL_URL must be https" },
    );
    assert.deepEqual(mailConfig({ NODE_ENV: "development", OASIS_MAIL_URL: "http://localhost:3001", OASIS_MAIL_SEND_TOKEN: "t" }), {
      ok: true,
      config: { url: "http://localhost:3001/api/service/v1/send", token: "t" },
    });
    assert.deepEqual(mailConfig({ OASIS_MAIL_URL: " https://mail.example.com/ ", OASIS_MAIL_SEND_TOKEN: " t " }), {
      ok: true,
      config: { url: "https://mail.example.com/api/service/v1/send", token: "t" },
    });
  });

  const config = { url: "https://mail.example.com/api/service/v1/send", token: "test-send-credential" };

  test("one POST with the bearer credential, JSON body and the token's Idempotency-Key", async () => {
    const f = fakeFetch(() => new Response(JSON.stringify({ id: "x" }), { status: 202 }));
    const email = buildResetEmail("dj@example.com", link);
    const key = resetEmailIdempotencyKey("row-1");
    assert.equal(key, "nostalgic-password-reset-row-1");
    assert.deepEqual(await sendResetEmail(email, key, config, f.fetch), { kind: "sent", sentCopy: "full" });
    assert.equal(f.calls.length, 1);
    const { url, init } = f.calls[0];
    assert.equal(url, config.url);
    assert.equal(init.method, "POST");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("authorization"), "Bearer test-send-credential");
    assert.equal(headers.get("content-type"), "application/json");
    assert.equal(headers.get("idempotency-key"), key);
    assert.deepEqual(JSON.parse(String(init.body)), email);
  });

  test("a sent answer says whether OASIS Mail kept only the headers; anything else counts as the whole message kept", async () => {
    const email = buildResetEmail("dj@example.com", link);
    const answer = (body: string) => fakeFetch(() => new Response(body, { status: 200 })).fetch;
    const confirmed = JSON.stringify({ uid: 7, msg_id: "1", thread_id: "1", message_id: "<m@x>", sent_copy: "headers_only" });
    assert.deepEqual(await sendResetEmail(email, "k", config, answer(confirmed)), { kind: "sent", sentCopy: "headers_only" });
    // An OASIS Mail older than the option ignores the field and answers without it.
    assert.deepEqual(await sendResetEmail(email, "k", config, answer(JSON.stringify({ uid: 7 }))), { kind: "sent", sentCopy: "full" });
    assert.deepEqual(await sendResetEmail(email, "k", config, answer(JSON.stringify({ sent_copy: "full" }))), { kind: "sent", sentCopy: "full" });
    assert.deepEqual(await sendResetEmail(email, "k", config, answer("not json")), { kind: "sent", sentCopy: "full" });
  });

  test("4xx is a refusal (nothing went out); 5xx, 409 or no answer is unknown", async () => {
    const email = buildResetEmail("dj@example.com", link);
    const answer = (status: number, body: unknown = { error: { code: "some_code" } }) =>
      fakeFetch(() => new Response(JSON.stringify(body), { status })).fetch;
    assert.deepEqual(await sendResetEmail(email, "k", config, answer(422, { error: { code: "invalid_from" } })), {
      kind: "refused",
      status: 422,
      code: "invalid_from",
    });
    assert.deepEqual(await sendResetEmail(email, "k", config, answer(401, "nope")), { kind: "refused", status: 401, code: "refused" });
    assert.equal((await sendResetEmail(email, "k", config, answer(409))).kind, "unknown");
    assert.equal((await sendResetEmail(email, "k", config, answer(503))).kind, "unknown");
    const down = fakeFetch(() => {
      throw new TypeError("connection reset");
    });
    assert.deepEqual(await sendResetEmail(email, "k", config, down.fetch), { kind: "unknown", detail: "connection reset" });
  });
});
