-- nostalgic__002 - a password reset signs the account out everywhere else.
--
-- Each session cookie now carries the account's session_version at sign-in, and every
-- server-side session check compares it with this column. A reset adds one, so every
-- cookie issued before it stops working. Cookies issued before this column existed
-- count as version 0, which is every row's starting value: applying this signs nobody
-- out.
--
-- Apply BEFORE deploying the code that reads it (sign-in selects this column).
-- ALTER TABLE ... ADD COLUMN cannot say IF NOT EXISTS, which is why this is its own
-- one-statement file: it either applies whole or not at all, and the applier's ledger
-- stops it from running twice.

ALTER TABLE "_supabase_auth_users" ADD COLUMN "session_version" INTEGER NOT NULL DEFAULT 0;
