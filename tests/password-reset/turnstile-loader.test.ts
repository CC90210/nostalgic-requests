/**
 * The Turnstile script loader's retry rules (components/auth/turnstile-loader.ts),
 * on a fake page: a failed load must never stick, or the reset form stays blocked
 * until the DJ reloads the page.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  TURNSTILE_SCRIPT_SRC,
  turnstileLoader,
  type LoaderDocument,
  type LoaderWindow,
  type TurnstileApi,
} from "../../components/auth/turnstile-loader";

type FakeScript = { src: string; async: boolean; onload: (() => void) | null; onerror: (() => void) | null };

function fakePage() {
  const win: LoaderWindow = {};
  const scripts: FakeScript[] = [];
  const doc = {
    createElement: () => ({ src: "", async: false, onload: null, onerror: null }) as FakeScript,
    head: { appendChild: (node: FakeScript) => scripts.push(node) },
  } as unknown as LoaderDocument;
  return { win, doc, scripts };
}

const api: TurnstileApi = { render: () => "w1", reset: () => {}, remove: () => {} };

describe("Turnstile script loader", () => {
  test("loads the script once for callers that ask together, and resolves with the API", async () => {
    const { win, doc, scripts } = fakePage();
    const load = turnstileLoader(win, doc);
    const first = load();
    const second = load();
    assert.equal(scripts.length, 1);
    assert.equal(scripts[0].src, TURNSTILE_SCRIPT_SRC);
    win.turnstile = api;
    scripts[0].onload?.();
    assert.equal(await first, api);
    assert.equal(await second, api);
  });

  test("after the script fails to load, the next try requests it again", async () => {
    const { win, doc, scripts } = fakePage();
    const load = turnstileLoader(win, doc);
    const failed = load();
    scripts[0].onerror?.();
    await assert.rejects(failed, /failed to load/);

    const retry = load();
    assert.equal(scripts.length, 2, "a retry must request the script again");
    win.turnstile = api;
    scripts[1].onload?.();
    assert.equal(await retry, api);
  });

  test("after the script loads but Turnstile does not start, the next try requests it again", async () => {
    const { win, doc, scripts } = fakePage();
    const load = turnstileLoader(win, doc);
    const failed = load();
    scripts[0].onload?.();
    await assert.rejects(failed, /did not initialise/);

    const retry = load();
    assert.equal(scripts.length, 2, "a retry must not get the same failed load back");
    win.turnstile = api;
    scripts[1].onload?.();
    assert.equal(await retry, api);
  });
});
