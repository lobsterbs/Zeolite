import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SiteRules } from "../siteconfig";

/* #wave2 serve-time seams: row 2 (sentinel globals pass on the
   /_/bscframe document's own scripts) and row 10 (import.meta
   destination-origin override armed synchronously around each wasm
   call). Both ride per-site keys, default off, fail-closed when the
   wasm exports are missing. */

const state = vi.hoisted(() => ({
  rules: {} as SiteRules,
  sentinel: [] as string[],
  metaDest: [] as Array<string | null>,
}));
vi.mock("../siteconfig", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../siteconfig")>()),
  siteRules: async () => state.rules,
}));
vi.mock("../rewriter_wasm/rewriter_wasm.js", () => ({
  default: async () => {},
  setImportMetaDest(dest: string | null) {
    state.metaDest.push(dest);
  },
  rewriteGlobalsSentinel(js: string) {
    state.sentinel.push(js);
    return js.replace(/\btop\b/g, "__zlAnc");
  },
  JsRewriter: class {
    set_location_policy(_m: string, _c: number) {}
    set_origin_pinning_skip(_on: boolean) {}
    set_literal_unescape(_on: boolean) {}
    set_eval_rewrite(_on: boolean) {}
    rewrite_script(source: string) {
      return source;
    }
    process(source: string) {
      return source;
    }
    finish() {
      return "";
    }
    take_location_events() {
      return "";
    }
    free() {}
  },
}));

import { initTransform, rewriteJsBody, rewriteStream } from "../transform";

beforeEach(() => {
  state.rules = {};
  state.sentinel = [];
  state.metaDest = [];
  vi.stubGlobal("self", { location: { origin: "https://engine.example", href: "https://engine.example/sw.js" } });
  initTransform({ routeReady: async () => {}, routeKey: () => null, fpScript: () => null,
    siteScript: async () => null, setDegraded: () => {}, lazyImages: () => false });
});
afterEach(() => vi.unstubAllGlobals());

describe("serve-time sentinel pass (#wave2 row 2)", () => {
  it("runs the sentinel variant on scripts owned by the bscframe doc when eval-rewrite is on", async () => {
    state.rules = { "accounts.google.com": { evalRewrite: "on" } };
    const out = await rewriteJsBody("if (top.location.href) {}", "https://www.gstatic.com/botguard.js", "https://accounts.google.com/_/bscframe");
    expect(state.sentinel).toHaveLength(1);
    expect(out).toContain("__zlAnc.location.href");
  });

  it("does not run it for ordinary pages or when eval-rewrite is off", async () => {
    state.rules = { "accounts.google.com": { evalRewrite: "on" } };
    await rewriteJsBody("if (top.location.href) {}", "https://www.gstatic.com/chunk.js", "https://accounts.google.com/signin");
    expect(state.sentinel).toHaveLength(0);
    state.rules = { "accounts.google.com": {} };
    await rewriteJsBody("if (top.location.href) {}", "https://www.gstatic.com/botguard.js", "https://accounts.google.com/_/bscframe");
    expect(state.sentinel).toHaveLength(0);
  });
});

describe("import.meta destination-origin override (#wave2 row 10)", () => {
  it("arms the destination origin around script-body wasm calls and clears it after", async () => {
    state.rules = { "accounts.google.com": { importMetaOrigin: "virtual" } };
    await rewriteJsBody("var u = import.meta.url;", "https://www.gstatic.com/m.js", "https://accounts.google.com/signin");
    expect(state.metaDest[0]).toBe("https://accounts.google.com");
    expect(state.metaDest[state.metaDest.length - 1]).toBeNull();
  });

  it("never arms it for other sites", async () => {
    state.rules = { "other.example": {} };
    await rewriteJsBody("var u = import.meta.url;", "https://cdn.example/m.js", "https://other.example/");
    expect(state.metaDest.length).toBeGreaterThan(0);
    expect(state.metaDest.every((d) => d === null)).toBe(true);
  });

  it("arms it around the streamed document rewrite for gated sites", async () => {
    const rule = { importMetaOrigin: "virtual" as const };
    const doc = "<!doctype html><script>var u = import.meta.url;</script>";
    await new Response(rewriteStream(new Response(doc).body!, "https://accounts.google.com/v3/signin", rule, [], "text/html", undefined, false)).text();
    expect(state.metaDest).toContain("https://accounts.google.com");
    expect(state.metaDest[state.metaDest.length - 1]).toBeNull();
  });
});
