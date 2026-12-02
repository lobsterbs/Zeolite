import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SiteRules } from "../siteconfig";

/* #714 token-diff: the accounts.google.com CheckConnection handshake
   URL literal (ds:5 AF_initDataCallback jsdata) carries JSON-style
   \uXXXX escapes, so the default literal pass kept it verbatim and the
   page's own postMessage origin comparison dropped the iframe reply
   (MI613e args[23][0] = ""). This pins the siteconfig key parse, the
   wasm wiring on both serve paths, and the off-by-default boundary.

   The Rust behavior lives in crates/rewriter (js/literals.rs) and the
   browser E2E marker is the next live run's decoded MI613e body. */

const state = vi.hoisted(() => ({
  rules: {} as SiteRules,
  literalUnescape: [] as Array<boolean>,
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
    set_literal_unescape(on: boolean) {
      state.literalUnescape.push(on);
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
  state.literalUnescape = [];
  vi.stubGlobal("self", { location: { origin: "https://engine.example", href: "https://engine.example/sw.js" } });
  initTransform({ routeReady: async () => {}, routeKey: () => null, fpScript: () => null,
    siteScript: async () => null, setDegraded: () => {}, lazyImages: () => false });
});
afterEach(() => vi.unstubAllGlobals());

describe("js-literal-unescape siteconfig key (#714)", () => {
  it("parses on/off into the rule and defaults to unset", () => {
    const rules = rulesFromNodes(parseKdl([
      'site "accounts.google.com" { js-literal-unescape "on" }',
      'site "off.example" { js-literal-unescape "off" }',
      'site "plain.example" { block "ads.example" }',
    ].join("\n")));
    expect(rules["accounts.google.com"].literalUnescape).toBe("on");
    expect(rules["off.example"].literalUnescape).toBe("off");
    expect(rules["plain.example"].literalUnescape).toBeUndefined();
    // garbage values must not arm the pass
    const bad = rulesFromNodes(parseKdl('site "bad.example" { js-literal-unescape "sometimes" }'));
    expect(bad["bad.example"].literalUnescape).toBeUndefined();
  });

  it("arms the streamed document rewrite only when the rule is on", async () => {
    const doc = `<script class="ds:5">AF_initDataCallback({key: 'ds:5', data:[["https://accounts.youtube.com/x","youtube"]]});</script>`;
    state.rules = { "accounts.google.com": { literalUnescape: "on" } };
    const body = new Response(doc).body!;
    await new Response(rewriteStream(body, "https://accounts.google.com/v3/signin/identifier", state.rules["accounts.google.com"], [], "text/html", undefined, false)).text();
    expect(state.literalUnescape).toEqual([true]);
  });

  it("never arms the pass for other sites", async () => {
    const doc = "<script>location.hostname</script>";
    state.rules = { "other.example": {} };
    const body = new Response(doc).body!;
    await new Response(rewriteStream(body, "https://other.example/", state.rules["other.example"], [], "text/html", undefined, false)).text();
    expect(state.literalUnescape).toEqual([]);
  });

  it("arms the external script body pass from the owner page rule", async () => {
    state.rules = { "accounts.google.com": { literalUnescape: "on" } };
    await rewriteJsBody("var x = 1;", "https://www.gstatic.com/chunk.js", "https://accounts.google.com/signup");
    expect(state.literalUnescape).toEqual([true]);
    state.literalUnescape = [];
    await rewriteJsBody("var x = 1;", "https://www.gstatic.com/chunk.js", "https://other.example/");
    expect(state.literalUnescape).toEqual([]);
  });
});
