import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SiteRules } from "../siteconfig";

/* #745 (x.com black screen): the keyed literal split routes mint a
   different string for a JS URL literal than the html attribute pass
   mints for the same destination, and the boot loader compares the
   two before injecting its entry bundle. This pins the siteconfig key
   parse, the wasm wiring on both serve paths, and the
   split-by-default boundary (TikTok #732 must not regress).

   The Rust behavior lives in crates/rewriter (html/mod.rs
   enc_final) and the browser E2E marker is the next live run's
   hydrated x.com login shell. */

const state = vi.hoisted(() => ({
  rules: {} as SiteRules,
  literalSplit: [] as Array<boolean>,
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
    set_literal_split(on: boolean) {
      state.literalSplit.push(on);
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
  state.literalSplit = [];
  vi.stubGlobal("self", { location: { origin: "https://engine.example", href: "https://engine.example/sw.js" } });
  initTransform({ routeReady: async () => {}, routeKey: () => null, fpScript: () => null,
    siteScript: async () => null, setDegraded: () => {}, lazyImages: () => false });
});
afterEach(() => vi.unstubAllGlobals());

describe("js-literal-split siteconfig key (#745)", () => {
  it("parses on/off into the rule and defaults to unset", () => {
    const rules = rulesFromNodes(parseKdl([
      'site "x.com" { js-literal-split "off" }',
      'site "on.example" { js-literal-split "on" }',
      'site "plain.example" { block "ads.example" }',
    ].join("\n")));
    expect(rules["x.com"].literalSplit).toBe("off");
    expect(rules["on.example"].literalSplit).toBe("on");
    expect(rules["plain.example"].literalSplit).toBeUndefined();
    // garbage values must not disarm the split
    const bad = rulesFromNodes(parseKdl('site "bad.example" { js-literal-split "sometimes" }'));
    expect(bad["bad.example"].literalSplit).toBeUndefined();
  });

  it("disarms the streamed document rewrite only when the rule is off", async () => {
    const doc = '<script>var h="https://abs.twimg.com/x-web/assets/styles.css";</script>';
    state.rules = { "x.com": { literalSplit: "off" } };
    const body = new Response(doc).body!;
    await new Response(rewriteStream(body, "https://x.com/i/flow/login", state.rules["x.com"], [], "text/html", undefined, false)).text();
    expect(state.literalSplit).toEqual([false]);
  });

  it("keeps the split armed when the rule is on or unset", async () => {
    const doc = '<script>var h="https://abs.twimg.com/x-web/assets/styles.css";</script>';
    state.rules = { "on.example": { literalSplit: "on" }, "plain.example": {} };
    for (const site of ["on.example", "plain.example"]) {
      state.literalSplit = [];
      const body = new Response(doc).body!;
      await new Response(rewriteStream(body, "https://" + site + "/", state.rules[site], [], "text/html", undefined, false)).text();
      expect(state.literalSplit).toEqual([]);
    }
  });

  it("arms the external script body pass from the owner page rule", async () => {
    state.rules = { "x.com": { literalSplit: "off" } };
    await rewriteJsBody("var x = 1;", "https://abs.twimg.com/chunk.js", "https://x.com/i/flow/login");
    expect(state.literalSplit).toEqual([false]);
    state.literalSplit = [];
    await rewriteJsBody("var x = 1;", "https://abs.twimg.com/chunk.js", "https://other.example/");
    expect(state.literalSplit).toEqual([]);
  });
});

/* #811 (login.live.com white password page): the key-parse tests
   above prove the wiring; this pins the shipped production data
   so the rule cannot silently disappear from siteconfig.kdl. */
describe("shipped siteconfig.kdl", () => {
  it("disarms the literal split for login.live.com (#811)", () => {
    const kdl = readFileSync(new URL("../../public/siteconfig.kdl", import.meta.url), "utf8");
    const rules = rulesFromNodes(parseKdl(kdl));
    expect(rules["login.live.com"].literalSplit).toBe("off");
  });
});
