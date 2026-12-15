/**
 * The pure rules of the reset flow: token shape and hash, expiry and single use,
 * networks, input rules, link building, and limiter decisions.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  RESET_TOKEN_BYTES,
  RESET_TOKEN_TTL_MS,
  generateResetToken,
  hashResetToken,
  isResetTokenRedeemable,
  isWellFormedResetToken,
  resetTokenExpiresAt,
} from "../../lib/password-reset/tokens";
import { UNKNOWN_NETWORK, clientIp, rateLimitNetwork, recordedNetwork } from "../../lib/password-reset/network";
import {
  MAX_PASSWORD_BYTES,
  MIN_PASSWORD_LENGTH,
  NEUTRAL_RESET_MESSAGE,
  PRODUCTION_ORIGIN,
  checkNewPassword,
  linkOrigin,
  normalizeEmail,
  resetLink,
} from "../../lib/password-reset/policy";
import {
  FORGOT_PER_EMAIL,
  FORGOT_PER_NETWORK,
  RESET_PER_NETWORK,
  forgotEmailBucket,
  forgotNetworkBucket,
  resetNetworkBucket,
  withinLimit,
} from "../../lib/password-reset/rate-limit";
import { forgotDecision, neutralResponse } from "../../lib/password-reset/forgot";

describe("reset token", () => {
  test("is 32 random bytes as 43 characters of base64url", () => {
    const t = generateResetToken();
    assert.equal(t.length, 43);
    assert.match(t, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(Buffer.from(t, "base64url").length, RESET_TOKEN_BYTES);
    assert.equal(RESET_TOKEN_BYTES, 32);
  });

  test("does not repeat", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i++) seen.add(generateResetToken());
    assert.equal(seen.size, 2000);
  });

  test("shape check accepts only what we issue", () => {
    assert.equal(isWellFormedResetToken(generateResetToken()), true);
    assert.equal(isWellFormedResetToken("a".repeat(42)), false);
    assert.equal(isWellFormedResetToken("a".repeat(44)), false);
    assert.equal(isWellFormedResetToken(`${"a".repeat(42)}=`), false);
    assert.equal(isWellFormedResetToken(`${"a".repeat(42)}+`), false);
    assert.equal(isWellFormedResetToken(`${"a".repeat(42)}'`), false);
    assert.equal(isWellFormedResetToken(null), false);
    assert.equal(isWellFormedResetToken(12345), false);
    assert.equal(isWellFormedResetToken(["a".repeat(43)]), false);
  });

  test("the stored value is the SHA-256 hex of the token, never the token", async () => {
    // FIPS 180-2 test vector.
    assert.equal(await hashResetToken("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    const t = generateResetToken();
    const h = await hashResetToken(t);
    assert.match(h, /^[0-9a-f]{64}$/);
    assert.notEqual(h, t);
    assert.equal(await hashResetToken(t), h);
  });

  test("expires one hour after it is issued", () => {
    assert.equal(RESET_TOKEN_TTL_MS, 3_600_000);
    assert.equal(resetTokenExpiresAt(1_000), 3_601_000);
  });

  test("works only unused, not superseded, and before its expiry", () => {
    const live = { expires_at: 10_000, used_at: null, invalidated_at: null };
    assert.equal(isResetTokenRedeemable(live, 9_999), true);
    assert.equal(isResetTokenRedeemable(live, 10_000), false, "expiry instant is already expired");
    assert.equal(isResetTokenRedeemable(live, 10_001), false);
    assert.equal(isResetTokenRedeemable({ ...live, used_at: 5_000 }, 6_000), false, "single use");
    assert.equal(isResetTokenRedeemable({ ...live, invalidated_at: 5_000 }, 6_000), false, "superseded");
  });
});

describe("networks", () => {
  test("IPv4: exact address for limits, /24 on the token", () => {
    assert.equal(rateLimitNetwork("203.0.113.7"), "203.0.113.7");
    assert.equal(recordedNetwork("203.0.113.7"), "203.0.113.0/24");
    assert.equal(rateLimitNetwork(" 198.51.100.200 "), "198.51.100.200");
  });

  test("IPv6: /64 for limits (one subscriber), /48 on the token", () => {
    assert.equal(rateLimitNetwork("2001:db8:abcd:12:1:2:3:4"), "2001:db8:abcd:12::/64");
    assert.equal(rateLimitNetwork("2001:DB8:ABCD:12:ffff:ffff:ffff:ffff"), "2001:db8:abcd:12::/64");
    assert.equal(recordedNetwork("2001:db8:abcd:12:1:2:3:4"), "2001:db8:abcd::/48");
    assert.equal(rateLimitNetwork("2001:db8::1"), "2001:db8:0:0::/64");
    assert.equal(recordedNetwork("2001:db8::1"), "2001:db8:0::/48");
    assert.equal(rateLimitNetwork("fe80::1%eth0"), "fe80:0:0:0::/64");
    assert.equal(rateLimitNetwork("::1"), "0:0:0:0::/64");
  });

  test("IPv4-mapped IPv6 counts as the IPv4 client", () => {
    assert.equal(rateLimitNetwork("::ffff:203.0.113.7"), "203.0.113.7");
    assert.equal(recordedNetwork("::ffff:203.0.113.7"), "203.0.113.0/24");
  });

  test("anything else is the one 'unknown' network", () => {
    for (const bad of [null, undefined, "", "   ", "999.1.1.1", "1.2.3", "1.2.3.4.5", "garbage", "1::2::3", "12345::", "2001:db8:1:2:3:4:5:6:7"]) {
      assert.equal(rateLimitNetwork(bad), UNKNOWN_NETWORK, String(bad));
      assert.equal(recordedNetwork(bad), UNKNOWN_NETWORK, String(bad));
    }
  });

  test("only cf-connecting-ip is believed, never x-forwarded-for", () => {
    assert.equal(clientIp(new Headers({ "cf-connecting-ip": " 203.0.113.7 ", "x-forwarded-for": "198.51.100.1" })), "203.0.113.7");
    assert.equal(clientIp(new Headers({ "x-forwarded-for": "198.51.100.1" })), null);
    assert.equal(clientIp(new Headers()), null);
  });
});

describe("input rules", () => {
  test("new password: sign-up's minimum, bcrypt's 72-byte maximum, and a matching confirmation", () => {
    assert.equal(MIN_PASSWORD_LENGTH, 6);
    assert.deepEqual(checkNewPassword("abcdef", "abcdef"), { ok: true });
    assert.equal(checkNewPassword("abcde", "abcde").ok, false);
    const short = checkNewPassword("abcde", "abcde");
    assert.equal(!short.ok && short.code, "password_too_short");
    assert.equal(checkNewPassword(undefined, undefined).ok, false);
    assert.equal(checkNewPassword(123456, 123456).ok, false);

    const max = "a".repeat(MAX_PASSWORD_BYTES);
    assert.deepEqual(checkNewPassword(max, max), { ok: true });
    const long = checkNewPassword(`${max}a`, `${max}a`);
    assert.equal(!long.ok && long.code, "password_too_long");
    // 37 characters, 74 bytes: bcrypt would silently drop the tail.
    const wide = "é".repeat(37);
    const multibyte = checkNewPassword(wide, wide);
    assert.equal(!multibyte.ok && multibyte.code, "password_too_long");
    // It is under 72 characters, so the message states the limit in bytes and says which characters take more.
    const message = !multibyte.ok ? multibyte.error : "";
    assert.match(message, /^Use at most 72 bytes\./);
    assert.match(message, /accented letters, characters from other languages and emoji are 2 to 4 bytes each/);
    // Not only accented letters: "漢" is 3 bytes, so 24 of them fit exactly and 25 (75 bytes) do not.
    const kanji24 = "漢".repeat(24);
    assert.deepEqual(checkNewPassword(kanji24, kanji24), { ok: true });
    const kanji25 = checkNewPassword("漢".repeat(25), "漢".repeat(25));
    assert.equal(!kanji25.ok && kanji25.code, "password_too_long");

    const mismatch = checkNewPassword("abcdef", "abcdeg");
    assert.equal(!mismatch.ok && mismatch.code, "password_mismatch");
  });

  test("email: trimmed and lower-cased like sign-in, or refused", () => {
    assert.equal(normalizeEmail("  DJ@Example.COM "), "dj@example.com");
    assert.equal(normalizeEmail("dj@example.com"), "dj@example.com");
    for (const bad of ["", "dj", "dj@", "@example.com", "dj@example", "d j@example.com", null, 42, {}, `${"a".repeat(250)}@example.com`]) {
      assert.equal(normalizeEmail(bad), null, String(bad));
    }
  });

  test("the link always points at production, whatever Host the request claimed", () => {
    assert.equal(PRODUCTION_ORIGIN, "https://nostalgicrequests.com");
    assert.equal(linkOrigin("production", "https://attacker.example.com"), PRODUCTION_ORIGIN);
    assert.equal(linkOrigin(undefined, "https://attacker.example.com"), PRODUCTION_ORIGIN);
    assert.equal(linkOrigin("test", "https://attacker.example.com"), PRODUCTION_ORIGIN);
    assert.equal(linkOrigin("development", "http://localhost:3000"), "http://localhost:3000");
    const t = generateResetToken();
    assert.equal(resetLink(PRODUCTION_ORIGIN, t), `https://nostalgicrequests.com/reset-password?token=${t}`);
  });
});

describe("limiter decisions and the neutral answer", () => {
  test("the configured limits", () => {
    assert.deepEqual(FORGOT_PER_NETWORK, { limit: 5, windowMs: 3_600_000 });
    assert.deepEqual(FORGOT_PER_EMAIL, { limit: 3, windowMs: 3_600_000 });
    assert.equal(RESET_PER_NETWORK.windowMs, 3_600_000);
    assert.ok(RESET_PER_NETWORK.limit > 0);
  });

  test("hit number n passes while n <= limit", () => {
    assert.equal(withinLimit(1, FORGOT_PER_EMAIL), true);
    assert.equal(withinLimit(3, FORGOT_PER_EMAIL), true);
    assert.equal(withinLimit(4, FORGOT_PER_EMAIL), false);
    assert.equal(withinLimit(0, FORGOT_PER_EMAIL), false);
    assert.equal(withinLimit(Number.NaN, FORGOT_PER_EMAIL), false, "an unreadable count fails closed");
  });

  test("buckets: one per network, one per address (hashed), one per network for submissions", async () => {
    assert.equal(forgotNetworkBucket("203.0.113.7"), "forgot:ip:203.0.113.7");
    assert.equal(resetNetworkBucket("203.0.113.7"), "reset:ip:203.0.113.7");
    const bucket = await forgotEmailBucket("dj@example.com");
    assert.match(bucket, /^forgot:email:[0-9a-f]{64}$/);
    assert.ok(!bucket.includes("example.com"), "the address itself is not stored");
  });

  test("a link is issued only when both limits pass; the network's limit is said, the address's is silent", () => {
    assert.equal(forgotDecision({ networkOk: true, emailOk: true }), "issue");
    assert.equal(forgotDecision({ networkOk: false, emailOk: true }), "rate_limited");
    assert.equal(forgotDecision({ networkOk: false, emailOk: false }), "rate_limited");
    assert.equal(forgotDecision({ networkOk: true, emailOk: false }), "silent");
  });

  test("the neutral answer", () => {
    assert.equal(NEUTRAL_RESET_MESSAGE, "If an account exists for that email, a reset link is on its way.");
    assert.deepEqual(neutralResponse(), { status: 200, body: { ok: true, message: NEUTRAL_RESET_MESSAGE } });
  });
});
