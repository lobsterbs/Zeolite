import { describe, expect, it } from "vitest";
import { parseKdl } from "../kdl";
import { rulesFromNodes, ruleFor } from "../siteconfig";

/* #265: siteconfig rule keys were compared case-sensitively and
   malformed hosts (URLs, patterns, empty labels) could survive parse
   and shadow a real rule. Keys are now normalized at parse time. */

describe("siteconfig host key normalization (#265)", () => {
  it("lowercases mixed-case site keys so ruleFor matches", () => {
    const rules = rulesFromNodes(parseKdl('site "Coherent.Example" { block "ads.example" }'));
    expect(Object.keys(rules)).toEqual(["coherent.example"]);
    expect(ruleFor(rules, "https://www.coherent.example/x")).toEqual({
      block: ["ads.example"],
    });
  });

  it("rejects non-host keys instead of keeping dead entries", () => {
    const rules = rulesFromNodes(
      parseKdl([
        'site "https://evil.example/" { inject "x.js" }',
        'site "*.wildcard.example" { inject "y.js" }',
        'site "ok.example" { block "b" }',
        'site "" { block "never" }',
        'site "-leadingdash.example" { block "never" }',
      ].join("\n")),
    );
    expect(Object.keys(rules)).toEqual(["ok.example"]);
  });

  it("matches a trailing-dot target host (#621)", () => {
    const rules = rulesFromNodes(parseKdl('site "ok.example" { block "b" }'));
    expect(ruleFor(rules, "https://ok.example./x")).toEqual({ block: ["b"] });
    expect(ruleFor(rules, "https://sub.ok.example./x")).toEqual({ block: ["b"] });
  });
});

/* #726 run 18: the eval-shim siteconfig key arms the runtime
   eval wrapper per site; it ships disarmed (default off, no site
   sets it) after the run-17 ring convicted the renamer wasm 404
   (the renamer never armed) and the direct-eval scope break. */
describe("siteconfig eval-shim key (#726 run 18)", () => {
  it("parses on/off and ignores anything else", () => {
    const rules = rulesFromNodes(
      parseKdl([
        'site "on.example" { eval-shim "on" }',
        'site "off.example" { eval-shim "off" }',
        'site "bad.example" { eval-shim "maybe" }',
      ].join("\n")),
    );
    expect(rules["on.example"]?.evalShim).toBe("on");
    expect(rules["off.example"]?.evalShim).toBe("off");
    expect(rules["bad.example"]?.evalShim).toBeUndefined();
  });

  it("parses the per-seam split keys (#708 run 28)", () => {
    const rules = rulesFromNodes(
      parseKdl([
        'site "split.example" {',
        '  eval-shim-renamer "on"',
        '  eval-shim-proxy "on"',
        '}',
        'site "bad.example" {',
        '  eval-shim-renamer "maybe"',
        '  eval-shim-proxy "nope"',
        '}',
      ].join("\n")),
    );
    expect(rules["split.example"]?.evalShimRenamer).toBe("on");
    expect(rules["split.example"]?.evalShimProxy).toBe("on");
    expect(rules["split.example"]?.evalShim).toBeUndefined();
    expect(rules["bad.example"]?.evalShimRenamer).toBeUndefined();
    expect(rules["bad.example"]?.evalShimProxy).toBeUndefined();
  });
});
