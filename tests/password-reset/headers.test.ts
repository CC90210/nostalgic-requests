/**
 * The headers /reset-password ends up with. Next.js and OpenNext both apply every
 * matching rule in order, so for one header name the LAST matching rule wins;
 * this replays that over next.config.ts's own rules.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import nextConfig from "../../next.config";

/** Next's `source` patterns used here: literal paths, `:param*`, and regex groups like `/(.*)`. */
function matches(source: string, pathname: string): boolean {
  const pattern = source
    .split(/(:\w+\*|\(\.\*\))/)
    .map((part) => (part === "(.*)" || /^:\w+\*$/.test(part) ? ".*" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`^${pattern}$`).test(pathname);
}

async function effectiveHeaders(pathname: string): Promise<Map<string, string>> {
  assert.ok(nextConfig.headers, "next.config.ts defines headers()");
  const rules = await nextConfig.headers();
  const out = new Map<string, string>();
  for (const rule of rules) {
    if (!matches(rule.source, pathname)) continue;
    for (const h of rule.headers) out.set(h.key.toLowerCase(), h.value);
  }
  return out;
}

test("/reset-password: no referrer, and an enforced policy that runs no third-party script", async () => {
  const headers = await effectiveHeaders("/reset-password");
  assert.equal(headers.get("referrer-policy"), "no-referrer");
  const csp = headers.get("content-security-policy") ?? "";
  const directive = (name: string) =>
    csp.split(";").map((d) => d.trim()).find((d) => d.startsWith(`${name} `)) ?? "";
  assert.equal(directive("script-src").includes("http"), false, directive("script-src"));
  assert.match(directive("default-src"), /^default-src 'self'$/);
  assert.match(directive("frame-src"), /^frame-src 'none'$/);
  assert.match(directive("frame-ancestors"), /^frame-ancestors 'none'$/);
  assert.match(directive("form-action"), /^form-action 'self'$/);
});

test("other pages keep the site-wide referrer policy", async () => {
  const headers = await effectiveHeaders("/login");
  assert.notEqual(headers.get("referrer-policy"), "no-referrer");
  assert.ok(headers.get("referrer-policy"));
});
