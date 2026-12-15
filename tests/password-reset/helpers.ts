/**
 * Test fixtures: a throwaway libSQL database shaped like production, with the
 * repo's migrations applied the way Business-Empire-Agent's applier applies them.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient, type Client, type InStatement } from "@libsql/client";

/** Production's table, verbatim (sqlite_master, nostalgic-requests, 2026-12-14). */
export const PRODUCTION_AUTH_USERS_DDL =
  'CREATE TABLE "_supabase_auth_users" ("id" TEXT, "email" TEXT, "phone" TEXT, "encrypted_password" TEXT, ' +
  '"email_confirmed_at" TEXT, "phone_confirmed_at" TEXT, "invited_at" TEXT, "confirmation_sent_at" TEXT, ' +
  '"recovery_sent_at" TEXT, "last_sign_in_at" TEXT, "raw_app_meta_data" TEXT, "raw_user_meta_data" TEXT, ' +
  '"is_super_admin" TEXT, "created_at" TEXT, "updated_at" TEXT, "banned_until" TEXT, "deleted_at" TEXT, ' +
  '"is_anonymous" TEXT, PRIMARY KEY ("id"))';
/** Production's address index, verbatim; it exists there outside any migration. */
export const PRODUCTION_EMAIL_INDEX =
  'CREATE UNIQUE INDEX "idx_auth_users_email_lower" ON "_supabase_auth_users" (lower (email))';

export const MIGRATION_DIR = path.join(process.cwd(), "database", "turso");
export const MIGRATION_FILES = ["nostalgic__001_password_reset.sql", "nostalgic__002_auth_session_version.sql"];

/** Business-Empire-Agent scripts/apply_turso_migration.py split_statements(), line for line. */
export function splitLikeBeaApplier(sql: string): string[] {
  const out: string[] = [];
  let buf: string[] = [];
  let depth = 0;
  const flush = () => {
    const stmt = buf.join("\n").trim().replace(/;+$/, "").trim();
    if (stmt) out.push(stmt);
    buf = [];
  };
  for (const line of sql.split(/\r?\n/)) {
    const stripped = line.trim();
    if (!stripped || stripped.startsWith("--")) continue;
    buf.push(line);
    const upper = stripped.toUpperCase();
    if (/\bBEGIN\b/.test(upper)) depth += 1;
    if (/\bEND\s*;/.test(upper)) {
      depth = Math.max(0, depth - 1);
      if (depth === 0) {
        flush();
        continue;
      }
    }
    if (depth === 0 && stripped.endsWith(";")) flush();
  }
  flush();
  return out;
}

/** The applier's BLOCKED_PATTERNS: statements it refuses to run. */
export const BEA_BLOCKED_PATTERNS = [
  /\bDROP\s+TABLE\b/i,
  /\bDROP\s+DATABASE\b/i,
  /\bTRUNCATE\b/i,
  /\bDELETE\s+FROM\s+\S+\s*(;|$)/i,
  /\bDROP\s+COLUMN\b/i,
];

export function migrationStatements(file: string): string[] {
  return splitLikeBeaApplier(readFileSync(path.join(MIGRATION_DIR, file), "utf8"));
}

export interface TestDb {
  db: Client;
  /** A second, independent client on the same database (needs `shared: true`). */
  open(): Client;
  close(): void;
}

/** File-backed test databases live here; folders a previous run could not delete are swept after an hour. */
const SHARED_ROOT = path.join(tmpdir(), "nostalgic-reset-tests");
mkdirSync(SHARED_ROOT, { recursive: true });
for (const name of readdirSync(SHARED_ROOT)) {
  const dir = path.join(SHARED_ROOT, name);
  try {
    if (Date.now() - statSync(dir).mtimeMs > 60 * 60 * 1000) rmSync(dir, { recursive: true, force: true });
  } catch {
    // Still held open by a running test process; the next run sweeps it.
  }
}

/**
 * A database shaped like production's. In memory by default; `shared: true`
 * puts it in a file so a second connection can open it (the race tests).
 */
export async function freshDb(
  opts: { productionIndex?: boolean; migrate?: boolean; shared?: boolean } = {},
): Promise<TestDb> {
  const dir = opts.shared ? mkdtempSync(path.join(SHARED_ROOT, "db-")) : null;
  const url = dir ? `file:${path.join(dir, "test.db").replace(/\\/g, "/")}` : ":memory:";
  const clients: Client[] = [];
  const open = () => {
    if (!dir && clients.length > 0) throw new Error("a second connection needs freshDb({ shared: true })");
    const c = createClient({ url });
    clients.push(c);
    return c;
  };
  const db = open();
  await db.execute(PRODUCTION_AUTH_USERS_DDL);
  if (opts.productionIndex !== false) await db.execute(PRODUCTION_EMAIL_INDEX);
  if (opts.migrate !== false) {
    for (const f of MIGRATION_FILES) for (const stmt of migrationStatements(f)) await db.execute(stmt);
  }
  return {
    db,
    open,
    close: () => {
      for (const c of clients) c.close();
      if (!dir) return;
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Windows keeps a just-closed libSQL file locked until the process exits;
        // the sweep above removes the folder on a later run.
      }
    },
  };
}

export async function addUser(
  db: Client,
  user: { id: string; email: string; passwordHash?: string | null; deletedAt?: string | null; bannedUntil?: string | null },
): Promise<void> {
  await db.execute({
    sql: `INSERT INTO "_supabase_auth_users"
            ("id", "email", "encrypted_password", "created_at", "updated_at", "deleted_at", "banned_until")
          VALUES (?, ?, ?, '2025-12-30 12:00:00.000000+00', '2025-12-30 12:00:00.000000+00', ?, ?)`,
    args: [user.id, user.email, user.passwordHash ?? null, user.deletedAt ?? null, user.bannedUntil ?? null],
  });
}

type Recorded = { sql: string; args: unknown };

/** Wraps a client and records every statement sent through it. */
export function recording(db: Client) {
  const statements: Recorded[] = [];
  const note = (s: InStatement) =>
    statements.push(typeof s === "string" ? { sql: s, args: [] } : { sql: s.sql, args: s.args ?? [] });
  const wrapped: Pick<Client, "execute" | "batch"> = {
    execute: ((stmt: InStatement) => {
      note(stmt);
      return db.execute(stmt);
    }) as Client["execute"],
    batch: ((stmts: InStatement[], mode?: Parameters<Client["batch"]>[1]) => {
      for (const s of stmts) note(s);
      return db.batch(stmts, mode);
    }) as Client["batch"],
  };
  return { db: wrapped, statements };
}

/** A fetch stand-in that records calls and answers from `handler`. */
export function fakeFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    return handler(url, init ?? {});
  }) as typeof fetch;
  return { fetch: fn, calls };
}

export function captureLog() {
  const errors: unknown[][] = [];
  const warns: unknown[][] = [];
  return {
    errors,
    warns,
    error: (...args: unknown[]) => void errors.push(args),
    warn: (...args: unknown[]) => void warns.push(args),
  };
}
