import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/* #819: the wasm prefetch drain wiring in rewriteStream. The Rust
   collection itself is pinned in crates/rewriter (html::tests
   prefetch_*); here the glue is mocked to pin the TS contract: arming
   when onPrefetch is passed, per-pass drains, JSON parsing, and that a
   malformed drain never breaks the served stream. */

const state = vi.hoisted(() => ({
  armed: [] as Array<boolean>,
  drains: 0,
  next: '[["https://engine.example/j/abc","script"]]',
}));
vi.mock("../rewriter_wasm/rewriter_wasm.js", () => ({
  default: async () => {},
  JsRewriter: class {
    set_location_policy(_m: string, _c: number) {}
    set_prefetch_collect(on: boolean) { state.armed.push(on); }
    take_prefetch_urls() { state.drains++; const v = state.next; state.next = "[]"; return v; }
    process(source: string) { return source; }
    finish() { return ""; }
    free() {}
  },
}));

import { initTransform, rewriteStream } from "../transform";

beforeEach(() => {
  state.armed = [];
  state.drains = 0;
  state.next = '[["https://engine.example/j/abc","script"]]';
  vi.stubGlobal("self", { location: { origin: "https://engine.example", href: "https://engine.example/sw.js" } });
  initTransform({ routeReady: async () => {}, routeKey: () => null, fpScript: () => null,
    siteScript: async () => null, setDegraded: () => {}, lazyImages: () => false });
});
afterEach(() => vi.unstubAllGlobals());

const drain = (onPrefetch?: (items: Array<[string, string]>) => void) => {
  const body = new Response("<html><body>x</body></html>").body!;
  return new Response(rewriteStream(body, "https://target.example/page", {}, [], "text/html",
    undefined, false, undefined, undefined, undefined, undefined, undefined, undefined, onPrefetch)).text();
};

describe("rewriteStream prefetch drain (#819)", () => {
  it("arms collection and drains parsed pairs through onPrefetch", async () => {
    const items: Array<[string, string]> = [];
    const out = await drain((it) => items.push(...it));
    expect(state.armed).toEqual([true]);
    expect(state.drains).toBeGreaterThan(0);
    expect(items).toEqual([["https://engine.example/j/abc", "script"]]);
    expect(out).toContain("<html>");
  });

  it("never arms without onPrefetch", async () => {
    const out = await drain(undefined);
    expect(state.armed).toEqual([]);
    expect(state.drains).toBe(0);
    expect(out).toContain("<html>");
  });

  it("a malformed drain never breaks the stream", async () => {
    state.next = "{oops";
    const items: Array<[string, string]> = [];
    const out = await drain((it) => items.push(...it));
    expect(items).toEqual([]);
    expect(out).toContain("<html>");
  });
});
