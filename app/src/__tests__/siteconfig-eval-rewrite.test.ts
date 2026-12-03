import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SiteRules } from "../siteconfig";

/* #726/#708: Google's botguard VM evals generated programs that
   read local bindings and the virtual origin. The scope-breaking
   eval Proxy (pin-230) is disarmed; the replacement lane is the
   AST call-site wrap: the rewriter turns eval(a, ...rest) into
   eval(__zlRG(a), ...rest) (the call stays a DIRECT eval, local
   scope kept) and the page's fail-closed __zlRG renames the
   program at runtime. This pins the siteconfig key parse, the
   wasm wiring on both serve paths, and the off-by-default
   boundary. */

const state = vi.hoisted(() => ({
  rules: {} as SiteRules,
  evalRewrite: [] as Array<boolean>,
}));
vi.mock("../siteconfig", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../siteconfig")>()),
  siteRules: async () => state.rules,
}));
vi.mock("../rewriter_wasm/rewriter_wasm.js", () => ({
  default: async () => {},
  JsRewriter: class {
    set_location_policy(_m: string, _c: number) {}
    set_origin_pinning_skip(_on: boolean) {}
    set_literal_unescape(_on: boolean) {}
    set_eval_rewrite(on: boolean) {
      state.evalRewrite.push(on);
    }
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

import { parseKdl } from "../kdl";
import { rulesFromNodes } from "../siteconfig";
import { initTransform, rewriteJsBody, rewriteStream } from "../transform";

beforeEach(() => {
  state.rules = {};
  state.evalRewrite = [];
  vi.stubGlobal("self", { location: { origin: "https://engine.example", href: "https://engine.example/sw.js" } });
  initTransform({ routeReady: async () => {}, routeKey: () => null, fpScript: () => null,
    siteScript: async () => null, setDegraded: () => {}, lazyImages: () => false });
});
afterEach(() => vi.unstubAllGlobals());

describe("eval-rewrite siteconfig key (#726/#708)", () => {
  it("parses on/off into the rule and defaults to unset", () => {
    const rules = rulesFromNodes(parseKdl([
      'site "accounts.google.com" { eval-rewrite "on" }',
      'site "off.example" { eval-rewrite "off" }',
      'site "plain.example" { block "ads.example" }',
    ].join("\n")));
    expect(rules["accounts.google.com"].evalRewrite).toBe("on");
    expect(rules["off.example"].evalRewrite).toBe("off");
    expect(rules["plain.example"].evalRewrite).toBeUndefined();
    // garbage values must not arm the pass
    const bad = rulesFromNodes(parseKdl('site "bad.example" { eval-rewrite "sometimes" }'));
    expect(bad["bad.example"].evalRewrite).toBeUndefined();
  });

  it("arms the streamed document rewrite only when the rule is on", async () => {
    const doc = "<script>eval(x);</script>";
    state.rules = { "accounts.google.com": { evalRewrite: "on" } };
    const body = new Response(doc).body!;
    await new Response(rewriteStream(body, "https://accounts.google.com/v3/signin/identifier", state.rules["accounts.google.com"], [], "text/html", undefined, false)).text();
    expect(state.evalRewrite).toEqual([true]);
  });

  it("never arms the pass for other sites", async () => {
    const doc = "<script>eval(x);</script>";
    state.rules = { "other.example": {} };
    const body = new Response(doc).body!;
    await new Response(rewriteStream(body, "https://other.example/", state.rules["other.example"], [], "text/html", undefined, false)).text();
    expect(state.evalRewrite).toEqual([]);
  });

  it("arms the external script body pass from the owner page rule", async () => {
    state.rules = { "accounts.google.com": { evalRewrite: "on" } };
    await rewriteJsBody("var x = 1;", "https://www.gstatic.com/chunk.js", "https://accounts.google.com/signup");
    expect(state.evalRewrite).toEqual([true]);
    state.evalRewrite = [];
    await rewriteJsBody("var x = 1;", "https://www.gstatic.com/chunk.js", "https://other.example/");
    expect(state.evalRewrite).toEqual([]);
  });
});
