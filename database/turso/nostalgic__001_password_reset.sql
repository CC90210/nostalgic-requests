-- nostalgic__001 - password reset by email: reset tokens and durable rate limits.
--
-- Apply to the nostalgic-requests Turso database with Business-Empire-Agent's applier,
-- which records it in schema_migrations next to nostalgic__000_master_schema.sql:
--   python scripts/apply_turso_migration.py <path to this file> --target-project nostalgic
-- Apply nostalgic__002_auth_session_version.sql as well, and both BEFORE the code that
-- needs them is deployed. Both are additive: the code running today ignores them.
--
-- Every statement is idempotent (IF NOT EXISTS), so a partial run can be re-run.
-- Times in the new tables are epoch milliseconds (INTEGER), not text: expiry checks
-- compare numbers, never two differently formatted date strings.

-- One row per reset link. The link's token itself is never stored: token_hash is the
-- hex SHA-256 of it, so a copy of this table cannot be turned into a working link.
-- A row is redeemable while used_at and invalidated_at are NULL and expires_at is in
-- the future. id is also the OASIS Mail Idempotency-Key of the email that carries it.
CREATE TABLE IF NOT EXISTS "password_reset_tokens" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL REFERENCES "_supabase_auth_users" ("id") ON DELETE CASCADE,
  "token_hash" TEXT NOT NULL,
  "created_at" INTEGER NOT NULL,
  "expires_at" INTEGER NOT NULL,
  "used_at" INTEGER,
  "invalidated_at" INTEGER,
  "request_network" TEXT
);

-- Redeeming and checking a link: WHERE token_hash = ?
CREATE UNIQUE INDEX IF NOT EXISTS "idx_password_reset_tokens_token_hash" ON "password_reset_tokens" ("token_hash");

-- Superseding an account's earlier links: WHERE user_id = ? (or IN (...))
CREATE INDEX IF NOT EXISTS "idx_password_reset_tokens_user_id" ON "password_reset_tokens" ("user_id");

-- Housekeeping: WHERE created_at < ?
CREATE INDEX IF NOT EXISTS "idx_password_reset_tokens_created_at" ON "password_reset_tokens" ("created_at");

-- Durable rate-limit counters, one row per bucket (for example "forgot:ip:<network>").
-- A request bumps its bucket in ONE statement (an upsert that returns the new count),
-- so concurrent requests on any Worker isolate cannot both slip under the limit.
-- The window starts at the bucket's first hit and restarts once it is older than the
-- window length.
CREATE TABLE IF NOT EXISTS "auth_rate_limits" (
  "bucket" TEXT NOT NULL PRIMARY KEY,
  "window_start" INTEGER NOT NULL,
  "hits" INTEGER NOT NULL
);

-- Housekeeping: WHERE window_start < ?
CREATE INDEX IF NOT EXISTS "idx_auth_rate_limits_window_start" ON "auth_rate_limits" ("window_start");

-- Looking an account up by address: WHERE lower(email) = ?
-- Production already has this exact index (created outside the repo); this records it,
-- and is a no-op there.
CREATE UNIQUE INDEX IF NOT EXISTS "idx_auth_users_email_lower" ON "_supabase_auth_users" (lower("email"));
