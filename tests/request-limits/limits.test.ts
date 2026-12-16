/**
 * Durable limits for sign-in, song-request drafts and Stripe Checkout
 * (lib/request-limits.ts), on a throwaway libSQL database with the real
 * migrations, plus a guard that no route reads `x-forwarded-for` or keeps its
 * counts in Worker memory again.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { freshDb } from "../password-reset/helpers";
import {
  CHECKOUT_PER_NETWORK,
  DRAFT_PER_NETWORK,
  LOGIN_PER_ACCOUNT,
  LOGIN_PER_NETWORK,
  checkoutBuckets,
  draftBuckets,
  loginBuckets,
  withinLimits,
} from "../../lib/request-limits";

const T0 = Date.UTC(2026, 11, 16, 6, 0, 0);
const MINUTE = 60_000;

const from = (ip: string, extra: Record<string, string> = {}) => new Headers({ "cf-connecting-ip": ip, ...extra });

/** Hit the same buckets `n` times at `nowMs`; returns the answers in order. */
async function hammer(
  db: Parameters<typeof withinLimits>[0],
  make: () => Promise<Parameters<typeof withinLimits>[1]> | Parameters<typeof withinLimits>[1],
  n: number,
  nowMs = T0,
): Promise<boolean[]> {
  const out: boolean[] = [];
  for (let i = 0; i < n; i++) out.push(await withinLimits(db, await make(), nowMs));
  return out;
}

describe("sign-in limits", () => {
  test("a forged x-forwarded-for does not give a fresh bucket: only cf-connecting-ip counts", async () => {
    const t = await freshDb();
    try {
      let i = 0;
      const answers = await hammer(
        t.db,
        // Same network, a different forged x-forwarded-for and a different address every time.
        () => loginBuckets(from("203.0.113.7", { "x-forwarded-for": `198.51.100.${i++}` }), `dj${i}@example.com`),
        LOGIN_PER_NETWORK.limit + 1,
      );
      assert.deepEqual(answers.slice(0, LOGIN_PER_NETWORK.limit), new Array(LOGIN_PER_NETWORK.limit).fill(true));
      assert.equal(answers[LOGIN_PER_NETWORK.limit], false, "the 11th attempt from one network is refused");
    } finally {
      t.close();
    }
  });

  test("one account is limited across networks: rotating addresses does not reset it", async () => {
    const t = await freshDb();
    try {
      let n = 0;
      const answers = await hammer(
        t.db,
        () => loginBuckets(from(`192.0.2.${++n}`), "dj@example.com"),
        LOGIN_PER_ACCOUNT.limit + 1,
      );
      assert.equal(answers.filter(Boolean).length, LOGIN_PER_ACCOUNT.limit);
      assert.equal(answers.at(-1), false, "attempt 11 on one account is refused even from a new network");
    } finally {
      t.close();
    }
  });

  test("the account bucket ignores case and spaces, and keeps no address in clear", async () => {
    const t = await freshDb();
    try {
      const a = await loginBuckets(from("192.0.2.1"), " DJ@Example.com ");
      const b = await loginBuckets(from("192.0.2.2"), "dj@example.com");
      assert.equal(a[1].bucket, b[1].bucket);
      assert.doesNotMatch(a[1].bucket, /example/i);
      assert.match(a[1].bucket, /^login:email:[0-9a-f]{64}$/);
    } finally {
      t.close();
    }
  });

  test("an IPv6 client is limited on its /64, not per address", async () => {
    const a = await loginBuckets(from("2001:db8:1:2::1"), "x@example.com");
    const b = await loginBuckets(from("2001:db8:1:2:ffff:ffff:ffff:ffff"), "x@example.com");
    assert.equal(a[0].bucket, b[0].bucket);
  });

  test("the window ends: after the limit's window a network can try again", async () => {
    const t = await freshDb();
    try {
      // A different address each time, so only the network's count is in play.
      let n = 0;
      const make = () => loginBuckets(from("203.0.113.9"), `someone${++n}@example.com`);
      await hammer(t.db, make, LOGIN_PER_NETWORK.limit + 1, T0);
      assert.equal(await withinLimits(t.db, await make(), T0 + LOGIN_PER_NETWORK.windowMs - 1), false);
      assert.equal(await withinLimits(t.db, await make(), T0 + 2 * LOGIN_PER_NETWORK.windowMs), true);
    } finally {
      t.close();
    }
  });

  test("the account's count outlasts the network's: a locked account stays locked for its own window", async () => {
    const t = await freshDb();
    try {
      let n = 0;
      const make = () => loginBuckets(from(`198.51.100.${++n}`), "dj@example.com");
      await hammer(t.db, make, LOGIN_PER_ACCOUNT.limit + 1, T0);
      assert.equal(await withinLimits(t.db, await make(), T0 + LOGIN_PER_NETWORK.windowMs * 2), false);
      assert.equal(await withinLimits(t.db, await make(), T0 + LOGIN_PER_ACCOUNT.windowMs * 2), true);
    } finally {
      t.close();
    }
  });
});

describe("draft and checkout limits", () => {
  test("drafts: 10 a minute per network, whatever x-forwarded-for says", async () => {
    const t = await freshDb();
    try {
      let i = 0;
      const answers = await hammer(
        t.db,
        () => draftBuckets(from("203.0.113.20", { "x-forwarded-for": `10.0.0.${i++}` })),
        DRAFT_PER_NETWORK.limit + 1,
      );
      assert.equal(answers.filter(Boolean).length, DRAFT_PER_NETWORK.limit);
      assert.equal(answers.at(-1), false);
      // Another network is unaffected.
      assert.equal(await withinLimits(t.db, draftBuckets(from("203.0.113.21")), T0), true);
      // And the next minute starts again.
      assert.equal(await withinLimits(t.db, draftBuckets(from("203.0.113.20")), T0 + MINUTE + 1), true);
    } finally {
      t.close();
    }
  });

  test("checkout: 5 a minute per network", async () => {
    const t = await freshDb();
    try {
      const answers = await hammer(t.db, () => checkoutBuckets(from("203.0.113.30")), CHECKOUT_PER_NETWORK.limit + 1);
      assert.equal(answers.filter(Boolean).length, CHECKOUT_PER_NETWORK.limit);
      assert.equal(answers.at(-1), false);
    } finally {
      t.close();
    }
  });

  test("draft, checkout and sign-in counts never share a bucket", async () => {
    const h = from("203.0.113.40");
    const names = [draftBuckets(h)[0].bucket, checkoutBuckets(h)[0].bucket, (await loginBuckets(h, "a@b.co"))[0].bucket];
    assert.equal(new Set(names).size, 3);
  });

  test("a database that cannot count refuses instead of waving requests through", async () => {
    const broken = { batch: async () => { throw new Error("Turso is down"); } } as unknown as Parameters<typeof withinLimits>[0];
    await assert.rejects(withinLimits(broken, draftBuckets(from("203.0.113.50")), T0), /Turso is down/);
  });
});

describe("no route counts in memory or believes x-forwarded-for", () => {
  const ROOTS = ["app", "lib"].map((d) => path.join(process.cwd(), d));
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = path.join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|tsx|js|mjs)$/.test(name)) files.push(p);
    }
  };
  ROOTS.forEach(walk);
  // Comments may name the header (to say why it is not read); code may not read it.
  const code = (p: string) =>
    readFileSync(p, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/.*$/gm, "$1");

  test("nothing in app/ or lib/ reads the x-forwarded-for header", () => {
    const offenders = files.filter((p) => /x-forwarded-for/i.test(code(p)));
    assert.deepEqual(offenders.map((p) => path.relative(process.cwd(), p)), []);
  });

  test("the in-memory limiter is gone and no API route keeps a Map of counts", () => {
    const offenders = files.filter((p) => {
      const c = code(p);
      return /from\s+["']@\/lib\/rate-limit["']/.test(c) || (p.includes(`${path.sep}api${path.sep}`) && /new Map</.test(c));
    });
    assert.deepEqual(offenders.map((p) => path.relative(process.cwd(), p)), []);
  });
});
