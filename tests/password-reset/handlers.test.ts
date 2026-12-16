/**
 * The two requests end to end (minus HTTP), the session cut-off after a reset,
 * and an index check on every statement the flow sends.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { compare, hash } from "bcryptjs";
import type { Client, InArgs } from "@libsql/client";
import { addUser, captureLog, fakeFetch, freshDb, recording, type TestDb } from "./helpers";
import { handleForgotPassword, type ForgotDeps, type HandlerResult } from "../../lib/password-reset/forgot";
import { handleResetPassword, INVALID_LINK_MESSAGE } from "../../lib/password-reset/reset";
import { FORGOT_RATE_LIMITED_ERROR, NEUTRAL_RESET_MESSAGE, RESET_UNAVAILABLE_ERROR } from "../../lib/password-reset/policy";
import { RESET_PER_NETWORK } from "../../lib/password-reset/rate-limit";
import { findRedeemableToken, issueResetToken } from "../../lib/password-reset/store";
import { generateResetToken, hashResetToken } from "../../lib/password-reset/tokens";
import {
  BCRYPT_COST,
  hashNewPassword,
  signSession,
  verifyPassword,
  verifySession,
  verifySessionAgainstDb,
  type TursoSession,
} from "../../lib/turso-auth";

// A throwaway signing key for this test process only.
process.env.AUTH_SESSION_SECRET = "test-only-session-signing-key-".padEnd(64, "x");

const T0 = Date.UTC(2026, 11, 14, 12, 0, 0);
const ENV = {
  NODE_ENV: "production",
  TURNSTILE_SECRET_KEY: "test-turnstile-secret",
  OASIS_MAIL_URL: "https://mail.example.com",
  OASIS_MAIL_SEND_TOKEN: "test-send-credential",
};
const MAIL_URL = "https://mail.example.com/api/service/v1/send";
const LINK_PREFIX = "https://nostalgicrequests.com/reset-password?token=";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Siteverify always passes; OASIS Mail answers `mailStatus`, confirming a headers-only Sent copy unless told not to. */
function services(mailStatus = 202, confirmsHeadersOnly = true) {
  return fakeFetch((url) => {
    if (url.startsWith("https://challenges.cloudflare.com/")) {
      return json({ success: true, action: "forgot_password", hostname: "nostalgicrequests.com" });
    }
    if (url === MAIL_URL) {
      return json({ ok: mailStatus < 400, ...(mailStatus < 400 && confirmsHeadersOnly ? { sent_copy: "headers_only" } : {}) }, mailStatus);
    }
    throw new Error(`unexpected fetch ${url}`);
  });
}

function forgotDeps(db: ForgotDeps["db"], f: ReturnType<typeof fakeFetch>, extra: Partial<ForgotDeps> = {}): ForgotDeps {
  return { db, env: ENV, fetch: f.fetch, now: () => T0, log: captureLog(), ...extra };
}

const ask = (email: string, ip = "203.0.113.7") => ({
  body: { email },
  turnstileToken: "turnstile-ok",
  ip,
  requestOrigin: "https://attacker.example.com",
});

const mailCalls = (f: ReturnType<typeof fakeFetch>) => f.calls.filter((c) => c.url === MAIL_URL);

async function count(db: Client, table: string) {
  return Number((await db.execute(`SELECT count(*) AS n FROM "${table}"`)).rows[0].n);
}

async function withDb(fn: (t: TestDb) => Promise<void>) {
  const t = await freshDb();
  try {
    await fn(t);
  } finally {
    t.close();
  }
}

describe("forgot password", () => {
  test("an address with an account and one without get the same answer from the same statements", async () => {
    await withDb(async (t) => {
      await addUser(t.db, { id: "u1", email: "dj@example.com" });
      const f = services();

      const knownDb = recording(t.db);
      const known = await handleForgotPassword(ask("DJ@example.com"), forgotDeps(knownDb.db, f));
      const unknownDb = recording(t.db);
      const unknown = await handleForgotPassword(ask("nobody@example.com", "198.51.100.1"), forgotDeps(unknownDb.db, f));

      assert.equal(known.status, 200);
      assert.equal(unknown.status, known.status);
      assert.deepEqual(unknown.body, known.body);
      assert.deepEqual(known.body, { ok: true, message: NEUTRAL_RESET_MESSAGE });
      assert.deepEqual(
        unknownDb.statements.map((s) => s.sql),
        knownDb.statements.map((s) => s.sql),
        "the database work does not depend on whether the account exists",
      );
      assert.equal(unknown.background, undefined);
      assert.equal(mailCalls(f).length, 0, "nothing is sent before the response");
    });
  });

  test("the email goes out after the response: one send, keyed on the token, linking to production", async () => {
    await withDb(async (t) => {
      await addUser(t.db, { id: "u1", email: "dj@example.com" });
      const f = services();
      const log = captureLog();
      const result = await handleForgotPassword(ask("dj@example.com"), forgotDeps(t.db, f, { log }));
      assert.ok(result.background);
      await result.background();
      assert.deepEqual(log.errors, [], "a confirmed headers-only send logs nothing");

      const sends = mailCalls(f);
      assert.equal(sends.length, 1);
      assert.equal(JSON.parse(String(sends[0].init.body)).sent_copy, "headers_only");
      const headers = new Headers(sends[0].init.headers);
      const [row] = (await t.db.execute(`SELECT "id", "token_hash", "request_network" FROM "password_reset_tokens"`)).rows;
      assert.equal(headers.get("idempotency-key"), `nostalgic-password-reset-${String(row.id)}`);
      assert.equal(headers.get("authorization"), "Bearer test-send-credential");
      assert.equal(row.request_network, "203.0.113.0/24");

      const sent = JSON.parse(String(sends[0].init.body)) as { to: string[]; from: string; subject: string; text: string; html: string; headers: Record<string, string> };
      assert.deepEqual(sent.to, ["dj@example.com"]);
      assert.equal(sent.from, "Nostalgic Requests <support@nostalgicrequests.com>");
      assert.equal(sent.subject, "Reset your Nostalgic Requests password");
      assert.equal(sent.headers["Auto-Submitted"], "auto-generated");
      const link = sent.text.split("\n").find((l) => l.startsWith(LINK_PREFIX));
      assert.ok(link, "the link uses the fixed production origin, not the request's");
      const token = link.slice(LINK_PREFIX.length);
      assert.equal(await hashResetToken(token), row.token_hash, "the emailed token is the one stored as a hash");
    });
  });

  test("3 requests per address per hour; past that, the same answer and nothing sent", async () => {
    await withDb(async (t) => {
      await addUser(t.db, { id: "u1", email: "dj@example.com" });
      const f = services();
      const ips = ["203.0.113.1", "203.0.113.2", "203.0.113.3", "203.0.113.4", "203.0.113.5"];
      const results: HandlerResult[] = [];
      for (const ip of ips) results.push(await handleForgotPassword(ask("dj@example.com", ip), forgotDeps(t.db, f)));
      for (const r of results) assert.deepEqual({ status: r.status, body: r.body }, { status: 200, body: { ok: true, message: NEUTRAL_RESET_MESSAGE } });
      assert.deepEqual(results.map((r) => Boolean(r.background)), [true, true, true, false, false]);
      assert.equal(await count(t.db, "password_reset_tokens"), 3);
    });
  });

  test("5 requests per network per hour, whatever the addresses; past that, a 429 that says so", async () => {
    await withDb(async (t) => {
      const f = services();
      for (let i = 0; i < 7; i++) await addUser(t.db, { id: `u${i}`, email: `dj${i}@example.com` });
      const results: HandlerResult[] = [];
      for (let i = 0; i < 7; i++) results.push(await handleForgotPassword(ask(`dj${i}@example.com`), forgotDeps(t.db, f)));
      // The network's limit does not depend on any address, so saying so reveals nothing about accounts.
      assert.deepEqual(results.map((r) => r.status), [200, 200, 200, 200, 200, 429, 429]);
      assert.deepEqual(results.map((r) => Boolean(r.background)), [true, true, true, true, true, false, false]);
      assert.deepEqual(results[5].body, { ok: false, code: "rate_limited", error: FORGOT_RATE_LIMITED_ERROR });
      // The same network over IPv6: any address in one /64 shares the bucket.
      const v6: HandlerResult[] = [];
      for (let i = 0; i < 6; i++) v6.push(await handleForgotPassword(ask(`dj${i}@example.com`, `2001:db8:1:2::${i + 1}`), forgotDeps(t.db, f, { now: () => T0 + 2 * 3_600_000 })));
      assert.deepEqual(v6.map((r) => Boolean(r.background)), [true, true, true, true, true, false]);
      assert.equal(v6[5].status, 429);
    });
  });

  test("a request refused for its network spends nothing of the address's own limit", async () => {
    await withDb(async (t) => {
      const f = services();
      await addUser(t.db, { id: "dj", email: "dj@example.com" });
      for (let i = 0; i < 5; i++) await addUser(t.db, { id: `u${i}`, email: `dj${i}@example.com` });
      // Venue Wi-Fi: five other DJs use up the shared network's hour.
      for (let i = 0; i < 5; i++) await handleForgotPassword(ask(`dj${i}@example.com`), forgotDeps(t.db, f));
      // This DJ retries three times and is told each time to wait.
      for (let i = 0; i < 3; i++) {
        assert.equal((await handleForgotPassword(ask("dj@example.com"), forgotDeps(t.db, f))).status, 429);
      }
      // From another network the link is sent: the refused tries did not use up the address's three.
      const fromHome = await handleForgotPassword(ask("dj@example.com", "198.51.100.9"), forgotDeps(t.db, f));
      assert.equal(fromHome.status, 200);
      assert.ok(fromHome.background, "a link is issued, not the silent answer");
    });
  });

  test("email not configured: a 503 that says reset is unavailable, before any count or token, and a logged error", async () => {
    await withDb(async (t) => {
      await addUser(t.db, { id: "u1", email: "dj@example.com" });
      const f = services();
      for (const env of [{ ...ENV, OASIS_MAIL_URL: undefined }, { ...ENV, OASIS_MAIL_SEND_TOKEN: "" }]) {
        for (const address of ["dj@example.com", "nobody@example.com"]) {
          const log = captureLog();
          const r = await handleForgotPassword(ask(address), forgotDeps(t.db, f, { env, log }));
          // The same answer for an address with an account and one without: it depends only on the setup.
          assert.deepEqual(
            { status: r.status, body: r.body },
            { status: 503, body: { ok: false, code: "reset_unavailable", error: RESET_UNAVAILABLE_ERROR } },
          );
          assert.equal(r.background, undefined);
          assert.equal(log.errors.length, 1);
          assert.match(String(log.errors[0][0]), /email is not configured \(OASIS_MAIL_(URL|SEND_TOKEN) is not set\)/);
        }
      }
      assert.equal(await count(t.db, "auth_rate_limits"), 0, "a request that cannot be served spends no one's limit");
      assert.equal(await count(t.db, "password_reset_tokens"), 0);
      assert.equal(mailCalls(f).length, 0);
    });
  });

  test("a failed Turnstile check is refused before any database work", async () => {
    await withDb(async (t) => {
      await addUser(t.db, { id: "u1", email: "dj@example.com" });
      const f = fakeFetch(() => json({ success: false, "error-codes": ["timeout-or-duplicate"] }));
      const r = await handleForgotPassword(ask("dj@example.com"), forgotDeps(t.db, f));
      assert.equal(r.status, 403);
      assert.equal(r.body.code, "turnstile_failed");
      assert.equal(await count(t.db, "auth_rate_limits"), 0);
      assert.equal(await count(t.db, "password_reset_tokens"), 0);
    });
  });

  test("a malformed address is refused before Turnstile or the database", async () => {
    await withDb(async (t) => {
      const f = services();
      for (const body of [{ email: "not-an-address" }, {}, null, { email: ["dj@example.com"] }]) {
        const r = await handleForgotPassword({ ...ask("x"), body }, forgotDeps(t.db, f));
        assert.equal(r.status, 400);
        assert.equal(r.body.code, "invalid_email");
      }
      assert.equal(f.calls.length, 0);
      assert.equal(await count(t.db, "auth_rate_limits"), 0);
    });
  });

  test("OASIS Mail refuses the send: the link is withdrawn and the error logged (address not logged)", async () => {
    await withDb(async (t) => {
      await addUser(t.db, { id: "u1", email: "dj@example.com" });
      const f = services(422);
      const log = captureLog();
      const r = await handleForgotPassword(ask("dj@example.com"), forgotDeps(t.db, f, { log }));
      await r.background?.();
      const [row] = (await t.db.execute(`SELECT "token_hash", "invalidated_at" FROM "password_reset_tokens"`)).rows;
      assert.notEqual(row.invalidated_at, null);
      assert.equal(log.errors.length, 1);
      assert.match(String(log.errors[0][0]), /refused/);
      assert.ok(!JSON.stringify(log.errors).includes("dj@example.com"));
    });
  });

  test("sent, but OASIS Mail did not confirm a headers-only copy: logged by row id (no address, no link), link kept", async () => {
    await withDb(async (t) => {
      await addUser(t.db, { id: "u1", email: "dj@example.com" });
      const f = services(200, false);
      const log = captureLog();
      const r = await handleForgotPassword(ask("dj@example.com"), forgotDeps(t.db, f, { log }));
      await r.background?.();
      const [row] = (await t.db.execute(`SELECT "token_hash" FROM "password_reset_tokens"`)).rows;
      assert.ok(await findRedeemableToken(t.db, String(row.token_hash), T0 + 1), "it was sent, so the link stays valid");
      assert.equal(log.errors.length, 1);
      assert.match(String(log.errors[0][0]), /nostalgic-password-reset-.*whole message/);
      const logged = JSON.stringify(log.errors);
      assert.ok(!logged.includes("dj@example.com") && !logged.includes(LINK_PREFIX));
    });
  });

  test("OASIS Mail's outcome unknown (5xx): the link stays valid and the log says where to look", async () => {
    await withDb(async (t) => {
      await addUser(t.db, { id: "u1", email: "dj@example.com" });
      const f = services(503);
      const log = captureLog();
      const r = await handleForgotPassword(ask("dj@example.com"), forgotDeps(t.db, f, { log }));
      await r.background?.();
      const [row] = (await t.db.execute(`SELECT "token_hash" FROM "password_reset_tokens"`)).rows;
      assert.ok(await findRedeemableToken(t.db, String(row.token_hash), T0 + 1));
      assert.match(String(log.errors[0][0]), /outcome unknown.*\/api\/service\/v1\/sends\/nostalgic-password-reset-/);
    });
  });
});

type ResetDb = Parameters<typeof handleResetPassword>[1]["db"];
const deps = (db: ResetDb, now = T0 + 60_000) => ({ db, now: () => now, hashPassword: hashNewPassword });

describe("reset password", () => {
  async function setup(t: TestDb) {
    await addUser(t.db, { id: "u1", email: "dj@example.com", passwordHash: await hash("old-password", 4) });
    const token = generateResetToken();
    await issueResetToken(t.db, { id: "row-1", email: "dj@example.com", tokenHash: await hashResetToken(token), network: "unknown", nowMs: T0 });
    return token;
  }

  test("sets a bcrypt hash at the existing cost that sign-in accepts, and the link then dies", async () => {
    await withDb(async (t) => {
      const token = await setup(t);
      const r = await handleResetPassword({ body: { token, password: "new-password", confirm: "new-password" }, ip: "203.0.113.7" }, deps(t.db));
      assert.deepEqual(r, { status: 200, body: { ok: true } });

      const stored = String((await t.db.execute(`SELECT "encrypted_password" FROM "_supabase_auth_users" WHERE "id" = 'u1'`)).rows[0].encrypted_password);
      assert.equal(BCRYPT_COST, 10);
      assert.match(stored, /^\$2[ab]\$10\$/);
      assert.equal(await compare("new-password", stored), true);
      assert.ok(await verifyPassword(t.db, "DJ@example.com", "new-password"), "sign-in accepts the new password");
      assert.equal(await verifyPassword(t.db, "dj@example.com", "old-password"), null, "and no longer the old one");

      const again = await handleResetPassword({ body: { token, password: "another-one", confirm: "another-one" }, ip: "203.0.113.7" }, deps(t.db));
      assert.deepEqual(again, { status: 400, body: { ok: false, code: "invalid_token", error: INVALID_LINK_MESSAGE } });
    });
  });

  test("sessions issued before the reset stop working; new sign-ins work", async () => {
    await withDb(async (t) => {
      const token = await setup(t);
      const before = await verifyPassword(t.db, "dj@example.com", "old-password");
      assert.ok(before);
      assert.equal(before.ver, 0);
      const oldCookie = signSession(before);
      assert.ok(await verifySessionAgainstDb(t.db, oldCookie));
      // A cookie minted before session versions existed reads as version 0.
      const legacy = signSession({ sub: "u1", email: "dj@example.com", exp: before.exp } as TursoSession);
      assert.equal(verifySession(legacy)?.ver, 0);
      assert.ok(await verifySessionAgainstDb(t.db, legacy));

      await handleResetPassword({ body: { token, password: "new-password", confirm: "new-password" }, ip: null }, deps(t.db));

      assert.equal(verifySession(oldCookie)?.sub, "u1", "the signature alone still checks out (middleware)");
      assert.equal(await verifySessionAgainstDb(t.db, oldCookie), null, "but the server refuses it");
      assert.equal(await verifySessionAgainstDb(t.db, legacy), null);
      const after = await verifyPassword(t.db, "dj@example.com", "new-password");
      assert.equal(after?.ver, 1);
      assert.ok(after && (await verifySessionAgainstDb(t.db, signSession(after))));
    });
  });

  test("bad input is refused without spending the link", async () => {
    await withDb(async (t) => {
      const token = await setup(t);
      const cases: [Record<string, unknown>, string][] = [
        [{ token, password: "short", confirm: "short" }, "password_too_short"],
        [{ token, password: "new-password", confirm: "new-passwort" }, "password_mismatch"],
        [{ token, password: "x".repeat(73), confirm: "x".repeat(73) }, "password_too_long"],
        [{ token: "not-a-token", password: "new-password", confirm: "new-password" }, "invalid_token"],
        [{ token: generateResetToken(), password: "new-password", confirm: "new-password" }, "invalid_token"],
      ];
      for (const [body, code] of cases) {
        const r = await handleResetPassword({ body, ip: "203.0.113.7" }, deps(t.db));
        assert.equal(r.status, 400);
        assert.equal(r.body.code, code);
      }
      assert.ok(await findRedeemableToken(t.db, await hashResetToken(token), T0 + 60_000), "the real link still works");
    });
  });

  test("an expired link is refused", async () => {
    await withDb(async (t) => {
      const token = await setup(t);
      const r = await handleResetPassword({ body: { token, password: "new-password", confirm: "new-password" }, ip: null }, deps(t.db, T0 + 3_600_000));
      assert.equal(r.body.code, "invalid_token");
    });
  });

  test("submissions are limited per network, valid or not", async () => {
    await withDb(async (t) => {
      const token = await setup(t);
      const junk = { token: "nope", password: "new-password", confirm: "new-password" };
      for (let i = 0; i < RESET_PER_NETWORK.limit; i++) {
        assert.equal((await handleResetPassword({ body: junk, ip: "203.0.113.7" }, deps(t.db))).status, 400);
      }
      const limited = await handleResetPassword({ body: { token, password: "new-password", confirm: "new-password" }, ip: "203.0.113.7" }, deps(t.db));
      assert.equal(limited.status, 429);
      assert.equal(limited.body.code, "rate_limited");
      const elsewhere = await handleResetPassword({ body: { token, password: "new-password", confirm: "new-password" }, ip: "198.51.100.1" }, deps(t.db));
      assert.equal(elsewhere.status, 200);
    });
  });
});

describe("session checks", () => {
  test("a forged, expired or malformed version is refused", () => {
    const exp = Math.floor(Date.now() / 1000) + 600;
    const good = signSession({ sub: "u1", email: "dj@example.com", exp, ver: 3 });
    assert.equal(verifySession(good)?.ver, 3);
    const [body] = good.split(".");
    assert.equal(verifySession(`${body}.AAAA`), null);
    assert.equal(verifySession(signSession({ sub: "u1", email: "dj@example.com", exp: exp - 1200, ver: 0 })), null);
    for (const ver of [-1, 1.5, "1", null]) {
      assert.equal(verifySession(signSession({ sub: "u1", email: "dj@example.com", exp, ver } as unknown as TursoSession)), null, String(ver));
    }
  });

  test("deleted and banned accounts lose their sessions; a database error is not 'signed out'", async () => {
    await withDb(async (t) => {
      await addUser(t.db, { id: "u1", email: "dj@example.com" });
      const cookie = signSession({ sub: "u1", email: "dj@example.com", exp: Math.floor(Date.now() / 1000) + 600, ver: 0 });
      assert.equal((await verifySessionAgainstDb(t.db, cookie))?.sub, "u1");
      await t.db.execute(`UPDATE "_supabase_auth_users" SET "banned_until" = '2999-01-01T00:00:00Z' WHERE "id" = 'u1'`);
      assert.equal(await verifySessionAgainstDb(t.db, cookie), null);
      await t.db.execute(`UPDATE "_supabase_auth_users" SET "banned_until" = NULL, "deleted_at" = '2026-01-01T00:00:00Z' WHERE "id" = 'u1'`);
      assert.equal(await verifySessionAgainstDb(t.db, cookie), null);
      const broken = { execute: async () => Promise.reject(new Error("database down")) } as unknown as Pick<Client, "execute">;
      await assert.rejects(verifySessionAgainstDb(broken, cookie), /database down/);
    });
  });
});

describe("indexes", () => {
  test("every statement the flow sends is an index lookup, never a table scan", async () => {
    await withDb(async (t) => {
      await addUser(t.db, { id: "u1", email: "dj@example.com", passwordHash: await hash("old-password", 4) });
      // Enough rows that a planner would notice a scan.
      for (let i = 0; i < 50; i++) await addUser(t.db, { id: `x${i}`, email: `x${i}@example.com` });
      const rec = recording(t.db);
      const f = services();
      const forgot = await handleForgotPassword(ask("dj@example.com"), forgotDeps(rec.db, f));
      await forgot.background?.();
      await handleForgotPassword(ask("nobody@example.com"), forgotDeps(rec.db, f));
      const sent = JSON.parse(String(mailCalls(f)[0].init.body)) as { text: string };
      const token = sent.text.split("\n").find((l) => l.startsWith(LINK_PREFIX))?.slice(LINK_PREFIX.length) ?? "";
      await findRedeemableToken(rec.db, await hashResetToken(token), T0 + 1);
      await handleResetPassword({ body: { token, password: "new-password", confirm: "new-password" }, ip: "203.0.113.7" }, deps(rec.db));
      // Sign-in (verifyPassword only calls execute) and the session check.
      const session = await verifyPassword(rec.db as unknown as Client, "dj@example.com", "new-password");
      assert.ok(session);
      await verifySessionAgainstDb(rec.db, signSession(session));

      const statements = rec.statements;
      assert.ok(statements.length >= 15, `recorded ${statements.length} statements`);
      for (const s of statements) {
        const plan = await t.db.execute({ sql: `EXPLAIN QUERY PLAN ${s.sql}`, args: s.args as InArgs });
        const details = plan.rows.map((r) => String(r.detail));
        const scans = details.filter((d) => /^SCAN /.test(d) && !/^SCAN CONSTANT ROW/.test(d));
        assert.deepEqual(scans, [], `${s.sql}\n${details.join("\n")}`);
      }
    });
  });
});
