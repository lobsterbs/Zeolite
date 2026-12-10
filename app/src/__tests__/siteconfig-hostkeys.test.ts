import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { parseKdl } from "../kdl";
import { rulesFromNodes, ruleFor } from "../siteconfig";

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

describe("shipped siteconfig.kdl", () => {
  it("arms the sentinel-scoped eval proxy for accounts.google.com", () => {
    const kdl = readFileSync(new URL("../../public/siteconfig.kdl", import.meta.url), "utf8");
    const rules = rulesFromNodes(parseKdl(kdl));
    const r = rules["accounts.google.com"];
    expect(r?.evalShim).toBe("off");
    expect(r?.evalShimProxy).toBe("on");
    expect(r?.evalShimRenamer).toBe("on");
    expect(r?.evalRewrite).toBe("on");
  });
});
