/**
 * The migrations and every database statement of the flow, on a throwaway
 * libSQL file shaped like production's _supabase_auth_users.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { Client } from "@libsql/client";
import {
  BEA_BLOCKED_PATTERNS,
  MIGRATION_FILES,
  addUser,
  freshDb,
  migrationStatements,
} from "./helpers";
import { FORGOT_PER_NETWORK, hitBuckets } from "../../lib/password-reset/rate-limit";
import {
  KEEP_TOKEN_ROWS_MS,
  findRedeemableToken,
  issueResetToken,
  redeemResetToken,
  withdrawResetToken,
} from "../../lib/password-reset/store";
import { RESET_TOKEN_TTL_MS, generateResetToken, hashResetToken } from "../../lib/password-reset/tokens";

const T0 = Date.UTC(2026, 11, 14, 12, 0, 0);
const HOUR = 3_600_000;

async function tokenRows(db: Client) {
  const res = await db.execute(
    `SELECT "id", "user_id", "token_hash", "created_at", "expires_at", "used_at", "invalidated_at", "request_network"
       FROM "password_reset_tokens" ORDER BY "created_at", "id"`,
  );
  return res.rows;
}

async function issue(db: Client, email: string, nowMs: number, id = crypto.randomUUID()) {
  const token = generateResetToken();
  const tokenHash = await hashResetToken(token);
  const issued = await issueResetToken(db, { id, email, tokenHash, network: "203.0.113.0/24", nowMs });
  return { id, token, tokenHash, issued };
}

async function user(db: Client, id: string) {
  const res = await db.execute({
    sql: `SELECT "encrypted_password", "session_version", "updated_at" FROM "_supabase_auth_users" WHERE "id" = ?`,
    args: [id],
  });
  return res.rows[0];
}

describe("migrations", () => {
  test("the BEA applier's splitter finds only CREATE/ALTER statements, none it would block", () => {
    for (const file of MIGRATION_FILES) {
      const statements = migrationStatements(file);
      assert.ok(statements.length > 0, file);
      for (const stmt of statements) {
        assert.match(stmt, /^(CREATE (UNIQUE )?(TABLE|INDEX) IF NOT EXISTS|ALTER TABLE "_supabase_auth_users" ADD COLUMN)/, stmt);
        for (const blocked of BEA_BLOCKED_PATTERNS) assert.doesNotMatch(stmt, blocked);
      }
    }
  });

  test("apply cleanly to production's table, and 001 is safe to run twice", async () => {
    const t = await freshDb({ migrate: false });
    try {
      await addUser(t.db, { id: "u-existing", email: "existing@example.com", passwordHash: "$2a$10$x" });
      for (const file of MIGRATION_FILES) for (const stmt of migrationStatements(file)) await t.db.execute(stmt);
      for (const stmt of migrationStatements(MIGRATION_FILES[0])) await t.db.execute(stmt);
      // Existing accounts start at session_version 0, which is what every old cookie carries.
      assert.equal(Number((await user(t.db, "u-existing")).session_version), 0);
      const idx = await t.db.execute(
        `SELECT "name" FROM sqlite_master WHERE "type" = 'index' AND "name" = 'idx_auth_users_email_lower'`,
      );
      assert.equal(idx.rows.length, 1, "production's own index is kept, not duplicated");
    } finally {
      t.close();
    }
  });

  test("create the address index where it does not exist yet", async () => {
    const t = await freshDb({ productionIndex: false });
    try {
      const idx = await t.db.execute(`SELECT "sql" FROM sqlite_master WHERE "name" = 'idx_auth_users_email_lower'`);
      assert.equal(idx.rows.length, 1);
      assert.match(String(idx.rows[0].sql), /UNIQUE INDEX/i);
    } finally {
      t.close();
    }
  });
});

describe("issuing tokens", () => {
  test("a known address gets exactly one live token; an unknown one gets nothing", async () => {
    const t = await freshDb();
    try {
      await addUser(t.db, { id: "u1", email: "DJ@Example.com" });
      const known = await issue(t.db, "dj@example.com", T0);
      assert.equal(known.issued, true);
      const unknown = await issue(t.db, "nobody@example.com", T0);
      assert.equal(unknown.issued, false);
      const rows = await tokenRows(t.db);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].user_id, "u1");
      assert.equal(rows[0].token_hash, known.tokenHash);
      assert.notEqual(rows[0].token_hash, known.token, "only the hash is stored");
      assert.equal(Number(rows[0].created_at), T0);
      assert.equal(Number(rows[0].expires_at), T0 + RESET_TOKEN_TTL_MS);
      assert.equal(rows[0].used_at, null);
      assert.equal(rows[0].request_network, "203.0.113.0/24");
    } finally {
      t.close();
    }
  });

  test("deleted and currently banned accounts get no token; an expired ban does", async () => {
    const t = await freshDb();
    try {
      await addUser(t.db, { id: "gone", email: "gone@example.com", deletedAt: "2026-01-01T00:00:00Z" });
      await addUser(t.db, { id: "banned", email: "banned@example.com", bannedUntil: "2999-01-01T00:00:00Z" });
      await addUser(t.db, { id: "was-banned", email: "was-banned@example.com", bannedUntil: "2020-01-01T00:00:00Z" });
      assert.equal((await issue(t.db, "gone@example.com", T0)).issued, false);
      assert.equal((await issue(t.db, "banned@example.com", T0)).issued, false);
      assert.equal((await issue(t.db, "was-banned@example.com", T0)).issued, true);
    } finally {
      t.close();
    }
  });

  test("a new request supersedes the account's earlier unused links, and only that account's", async () => {
    const t = await freshDb();
    try {
      await addUser(t.db, { id: "u1", email: "dj@example.com" });
      await addUser(t.db, { id: "u2", email: "other@example.com" });
      const first = await issue(t.db, "dj@example.com", T0);
      const other = await issue(t.db, "other@example.com", T0);
      const second = await issue(t.db, "dj@example.com", T0 + 60_000);
      assert.equal(await findRedeemableToken(t.db, first.tokenHash, T0 + 61_000), null);
      assert.deepEqual(await findRedeemableToken(t.db, second.tokenHash, T0 + 61_000), { id: second.id, userId: "u1" });
      assert.deepEqual(await findRedeemableToken(t.db, other.tokenHash, T0 + 61_000), { id: other.id, userId: "u2" });
    } finally {
      t.close();
    }
  });

  test("rows older than the retention window are cleared on the next issue", async () => {
    const t = await freshDb();
    try {
      await addUser(t.db, { id: "u1", email: "dj@example.com" });
      await issue(t.db, "dj@example.com", T0);
      await issue(t.db, "dj@example.com", T0 + KEEP_TOKEN_ROWS_MS + 1);
      const rows = await tokenRows(t.db);
      assert.equal(rows.length, 1);
      assert.equal(Number(rows[0].created_at), T0 + KEEP_TOKEN_ROWS_MS + 1);
    } finally {
      t.close();
    }
  });
});

describe("redeeming tokens", () => {
  test("sets the password, bumps session_version, spends the token: once", async () => {
    const t = await freshDb();
    try {
      await addUser(t.db, { id: "u1", email: "dj@example.com", passwordHash: "$2a$10$old" });
      const { tokenHash } = await issue(t.db, "dj@example.com", T0);
      assert.equal(await redeemResetToken(t.db, { tokenHash, passwordHash: "$2b$10$new", nowMs: T0 + 1_000 }), "reset");
      const after = await user(t.db, "u1");
      assert.equal(after.encrypted_password, "$2b$10$new");
      assert.equal(Number(after.session_version), 1);
      assert.equal(after.updated_at, new Date(T0 + 1_000).toISOString());
      const [row] = await tokenRows(t.db);
      assert.equal(Number(row.used_at), T0 + 1_000);

      assert.equal(await redeemResetToken(t.db, { tokenHash, passwordHash: "$2b$10$again", nowMs: T0 + 2_000 }), "invalid");
      const again = await user(t.db, "u1");
      assert.equal(again.encrypted_password, "$2b$10$new", "a spent token changes nothing");
      assert.equal(Number(again.session_version), 1);
      assert.equal(await findRedeemableToken(t.db, tokenHash, T0 + 2_000), null);
    } finally {
      t.close();
    }
  });

  test("an expired token changes nothing", async () => {
    const t = await freshDb();
    try {
      await addUser(t.db, { id: "u1", email: "dj@example.com", passwordHash: "$2a$10$old" });
      const { tokenHash } = await issue(t.db, "dj@example.com", T0);
      const late = T0 + RESET_TOKEN_TTL_MS;
      assert.equal(await findRedeemableToken(t.db, tokenHash, late), null);
      assert.equal(await redeemResetToken(t.db, { tokenHash, passwordHash: "$2b$10$new", nowMs: late }), "invalid");
      assert.equal((await user(t.db, "u1")).encrypted_password, "$2a$10$old");
      assert.equal(Number((await user(t.db, "u1")).session_version), 0);
    } finally {
      t.close();
    }
  });

  test("an unknown token changes nothing", async () => {
    const t = await freshDb();
    try {
      await addUser(t.db, { id: "u1", email: "dj@example.com", passwordHash: "$2a$10$old" });
      await issue(t.db, "dj@example.com", T0);
      const stranger = await hashResetToken(generateResetToken());
      assert.equal(await redeemResetToken(t.db, { tokenHash: stranger, passwordHash: "$2b$10$new", nowMs: T0 + 1 }), "invalid");
      assert.equal((await user(t.db, "u1")).encrypted_password, "$2a$10$old");
      const rows = await tokenRows(t.db);
      assert.equal(rows[0].used_at, null);
      assert.equal(rows[0].invalidated_at, null, "a failed redemption leaves other links alone");
    } finally {
      t.close();
    }
  });

  test("a successful reset kills every other open link of the account", async () => {
    const t = await freshDb();
    try {
      await addUser(t.db, { id: "u1", email: "dj@example.com" });
      const a = await issue(t.db, "dj@example.com", T0);
      // A second live row for the same account (as two racing requests could leave).
      const b = generateResetToken();
      const bHash = await hashResetToken(b);
      await t.db.execute({
        sql: `INSERT INTO "password_reset_tokens" ("id", "user_id", "token_hash", "created_at", "expires_at", "request_network")
              VALUES ('b', 'u1', ?, ?, ?, 'unknown')`,
        args: [bHash, T0, T0 + RESET_TOKEN_TTL_MS],
      });
      assert.equal(await redeemResetToken(t.db, { tokenHash: a.tokenHash, passwordHash: "$2b$10$new", nowMs: T0 + 5 }), "reset");
      assert.equal(await findRedeemableToken(t.db, bHash, T0 + 6), null);
      assert.equal(await redeemResetToken(t.db, { tokenHash: bHash, passwordHash: "$2b$10$evil", nowMs: T0 + 7 }), "invalid");
      assert.equal((await user(t.db, "u1")).encrypted_password, "$2b$10$new");
    } finally {
      t.close();
    }
  });

  test("two redemptions of one token racing from two connections: exactly one wins", async () => {
    const t = await freshDb({ shared: true });
    try {
      await addUser(t.db, { id: "u1", email: "dj@example.com" });
      const { tokenHash } = await issue(t.db, "dj@example.com", T0);
      const other = t.open();
      const outcomes = await Promise.all([
        redeemResetToken(t.db, { tokenHash, passwordHash: "$2b$10$first", nowMs: T0 + 10 }),
        redeemResetToken(other, { tokenHash, passwordHash: "$2b$10$second", nowMs: T0 + 10 }),
      ]);
      assert.deepEqual([...outcomes].sort(), ["invalid", "reset"]);
      assert.equal(Number((await user(t.db, "u1")).session_version), 1);
    } finally {
      t.close();
    }
  });

  test("a deleted or banned account cannot be reset with a token issued before", async () => {
    const t = await freshDb();
    try {
      await addUser(t.db, { id: "u1", email: "dj@example.com", passwordHash: "$2a$10$old" });
      const { tokenHash } = await issue(t.db, "dj@example.com", T0);
      await t.db.execute(`UPDATE "_supabase_auth_users" SET "banned_until" = '2999-01-01T00:00:00Z' WHERE "id" = 'u1'`);
      assert.equal(await findRedeemableToken(t.db, tokenHash, T0 + 1), null);
      assert.equal(await redeemResetToken(t.db, { tokenHash, passwordHash: "$2b$10$new", nowMs: T0 + 1 }), "invalid");
      assert.equal((await user(t.db, "u1")).encrypted_password, "$2a$10$old");
    } finally {
      t.close();
    }
  });

  test("a reset refused for the account's state spends no link: it works again once the ban ends", async () => {
    const t = await freshDb();
    try {
      await addUser(t.db, { id: "u1", email: "dj@example.com", passwordHash: "$2a$10$old" });
      const { tokenHash } = await issue(t.db, "dj@example.com", T0);
      // A second open link of the same account, which a refused redemption must leave alone too.
      const bHash = await hashResetToken(generateResetToken());
      await t.db.execute({
        sql: `INSERT INTO "password_reset_tokens" ("id", "user_id", "token_hash", "created_at", "expires_at", "request_network")
              VALUES ('b', 'u1', ?, ?, ?, 'unknown')`,
        args: [bHash, T0, T0 + RESET_TOKEN_TTL_MS],
      });
      // Banned for one minute after the link went out (as it could be between the page's check and the submit).
      const banEnds = T0 + 60_000;
      await t.db.execute({
        sql: `UPDATE "_supabase_auth_users" SET "banned_until" = ? WHERE "id" = 'u1'`,
        args: [new Date(banEnds).toISOString()],
      });

      assert.equal(await redeemResetToken(t.db, { tokenHash, passwordHash: "$2b$10$new", nowMs: T0 + 1 }), "invalid");
      assert.equal((await user(t.db, "u1")).encrypted_password, "$2a$10$old");
      for (const row of await tokenRows(t.db)) {
        assert.equal(row.used_at, null, `link ${row.id} was spent by a redemption that changed nothing`);
        assert.equal(row.invalidated_at, null, `link ${row.id} was killed by a redemption that changed nothing`);
      }

      assert.equal(await redeemResetToken(t.db, { tokenHash, passwordHash: "$2b$10$new", nowMs: banEnds + 1 }), "reset");
      assert.equal((await user(t.db, "u1")).encrypted_password, "$2b$10$new");
    } finally {
      t.close();
    }
  });

  test("withdrawing a token (its email was refused) kills it", async () => {
    const t = await freshDb();
    try {
      await addUser(t.db, { id: "u1", email: "dj@example.com" });
      const { id, tokenHash } = await issue(t.db, "dj@example.com", T0);
      await withdrawResetToken(t.db, id, T0 + 1);
      assert.equal(await findRedeemableToken(t.db, tokenHash, T0 + 2), null);
    } finally {
      t.close();
    }
  });
});

describe("rate limits in the database", () => {
  test("count per bucket, refuse past the limit, and start over when the window ends", async () => {
    const t = await freshDb();
    try {
      const hit = async (bucket: string, nowMs: number) =>
        (await hitBuckets(t.db, [{ bucket, rule: FORGOT_PER_NETWORK }], nowMs))[0];
      const results: boolean[] = [];
      for (let i = 0; i < 7; i++) results.push(await hit("forgot:ip:203.0.113.7", T0 + i));
      assert.deepEqual(results, [true, true, true, true, true, false, false]);
      assert.equal(await hit("forgot:ip:198.51.100.1", T0 + 10), true, "another network has its own bucket");
      assert.equal(await hit("forgot:ip:203.0.113.7", T0 + HOUR - 1), false, "still inside the window");
      assert.equal(await hit("forgot:ip:203.0.113.7", T0 + HOUR), true, "a new window starts at 1");
      const row = await t.db.execute(`SELECT "hits", "window_start" FROM "auth_rate_limits" WHERE "bucket" = 'forgot:ip:203.0.113.7'`);
      assert.equal(Number(row.rows[0].hits), 1);
      assert.equal(Number(row.rows[0].window_start), T0 + HOUR);
    } finally {
      t.close();
    }
  });

  test("hits from two connections at once are all counted", async () => {
    const t = await freshDb({ shared: true });
    try {
      const other = t.open();
      const rule = { limit: 5, windowMs: HOUR };
      const all = await Promise.all(
        Array.from({ length: 20 }, (_, i) => hitBuckets(i % 2 ? t.db : other, [{ bucket: "b", rule }], T0)),
      );
      assert.equal(all.filter(([ok]) => ok).length, 5);
      const row = await t.db.execute(`SELECT "hits" FROM "auth_rate_limits" WHERE "bucket" = 'b'`);
      assert.equal(Number(row.rows[0].hits), 20);
    } finally {
      t.close();
    }
  });

  test("buckets idle for a day are cleared", async () => {
    const t = await freshDb();
    try {
      const rule = { limit: 5, windowMs: HOUR };
      await hitBuckets(t.db, [{ bucket: "old", rule }], T0);
      await hitBuckets(t.db, [{ bucket: "new", rule }], T0 + 25 * HOUR);
      const rows = await t.db.execute(`SELECT "bucket" FROM "auth_rate_limits" ORDER BY "bucket"`);
      assert.deepEqual(rows.rows.map((r) => r.bucket), ["new"]);
    } finally {
      t.close();
    }
  });

  test("a database error propagates instead of letting the request through", async () => {
    const t = await freshDb({ migrate: false });
    try {
      await assert.rejects(hitBuckets(t.db, [{ bucket: "b", rule: FORGOT_PER_NETWORK }], T0));
    } finally {
      t.close();
    }
  });
});
