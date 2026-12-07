successfully downloaded text file (SHA: c850741e1cec469e7b06318afda96b09e3a6a4ef)import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseKdl } from "../kdl";
import { rulesFromNodes, ruleFor, locationPolicy, ruleProfile } from "../siteconfig";

describe("location rewrite policy (#456)", () => {
  it("preserves legacy behavior unless configured", () => {
    expect(locationPolicy({})).toEqual({ mode: "legacy", maxBytes: 2097152 });
  });
  it("parses bounded hybrid and off controls using the owning page rule", () => {
    const rules = rulesFromNodes(parseKdl('site "example.com" { location-rewrite "hybrid" max-bytes=65536 }\nsite "private.example.com" { location-rewrite "off" }'));
    expect(locationPolicy(ruleFor(rules, "https://example.com/page"))).toEqual({ mode: "hybrid", maxBytes: 65536 });
    expect(locationPolicy(ruleFor(rules, "https://private.example.com/page")).mode).toBe("off");
    expect(locationPolicy(ruleFor(rules, "https://cdn.other/script.js")).mode).toBe("legacy");
  });
  it("rejects invalid modes and caps instead of silently enabling a policy", () => {
    for (const spec of ['"auto"', '"hybrid" max-bytes=0', '"hybrid" max-bytes=4194305', '"hybrid" max-bytes=1.5']) {
      const rules = rulesFromNodes(parseKdl('site "example.com" { location-rewrite ' + spec + ' }'));
      expect(locationPolicy(ruleFor(rules, "https://example.com")).mode).toBe("legacy");
    }
  });
  it("ships hybrid for the #432 play2048.co class only (#456 Wave 2)", () => {
    const kdl = readFileSync(new URL("../../public/siteconfig.kdl", import.meta.url), "utf8");
    const rules = rulesFromNodes(parseKdl(kdl));
    /* #744: poki.com ships its own row too. */
    /* #811: login.live.com ships the literal-split opt-out too. */
    expect(Object.keys(rules)).toEqual(["play2048.co", "accounts.google.com", "x.com", "creepjs.org", "poki.com", "login.live.com"]);
    /* #724: creepjs.org ships only the literal-rewrite opt-out. */
    expect(ruleFor(rules, "https://creepjs.org/").literalRewrite).toBe("off");
    expect(ruleFor(rules, "https://www.creepjs.org/").literalRewrite).toBe("off");
    /* #745: the x.com row carries only the literal-split opt-out. */
    expect(ruleFor(rules, "https://x.com/").literalSplit).toBe("off");
    expect(ruleFor(rules, "https://x.com/").evalShim).toBeUndefined();
  /* #812: x.com ships virtual-origin reporting + perf-stack for
     the castle request-token lane (the begin_login hard reject). */
  expect(ruleFor(rules, "https://x.com/").locationOrigin).toBe("virtual");
  expect(ruleFor(rules, "https://jf.x.com/").locationOrigin).toBe("virtual");
  expect(ruleFor(rules, "https://x.com/").perfStack).toBe("on");
  /* #812: the fingerprint arm pins the page identity to the wire
     persona so the castle token cannot contradict the request. */
  const xfp = ruleProfile(ruleFor(rules, "https://x.com/"), "epoxy");
  expect(xfp?.userAgent).toBe("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36");
  expect(xfp?.platform).toBe("Win32");
  expect(xfp?.languages).toEqual(["en-US", "en"]);
  expect(xfp?.webglRenderer).toContain("ANGLE (NVIDIA");
  expect(ruleProfile(ruleFor(rules, "https://jf.x.com/"), "epoxy")?.userAgent).toBe(xfp?.userAgent);
    expect(locationPolicy(ruleFor(rules, "https://play2048.co/"))).toEqual({ mode: "hybrid", maxBytes: 4 * 1024 * 1024 });
    expect(locationPolicy(ruleFor(rules, "https://www.play2048.co/game"))).toEqual({ mode: "hybrid", maxBytes: 4 * 1024 * 1024 });
    /* Every other origin keeps the legacy default. */
    expect(locationPolicy(ruleFor(rules, "https://example.com/")).mode).toBe("legacy");
    /* #725: virtual-origin reporting ships for the Google sign-in
       and x.com origins. */
    expect(ruleFor(rules, "https://accounts.google.com/").locationOrigin).toBe("virtual");
    expect(ruleFor(rules, "https://www.accounts.google.com/signin").locationOrigin).toBe("virtual");
    expect(ruleFor(rules, "https://play2048.co/").locationOrigin).toBeUndefined();
    expect(ruleFor(rules, "https://example.com/").locationOrigin).toBeUndefined();
    /* #726 run 24: the eval-shim lane reads "off" again - the
       run-23 scoped re-arm still broke the operator's identifier
       UI, and the seams share the key, so the lane waits on a
       per-seam bisect before any re-arm. */
    expect(ruleFor(rules, "https://accounts.google.com/").evalShim).toBe("off");
    expect(ruleFor(rules, "https://www.accounts.google.com/signin").evalShim).toBe("off");
    expect(ruleFor(rules, "https://play2048.co/").evalShim).toBeUndefined();
  });

  it("parses and rejects location-origin modes (#725)", () => {
    const rules = rulesFromNodes(parseKdl('site "a.com" { location-origin "virtual" }\nsite "b.org" { location-origin "native" }\nsite "c.io" { location-origin "bogus" }'));
    expect(ruleFor(rules, "https://a.com/").locationOrigin).toBe("virtual");
    expect(ruleFor(rules, "https://b.org/").locationOrigin).toBe("native");
    /* A bad mode skips the child, never a silently enabled one. */
    expect(ruleFor(rules, "https://c.io/").locationOrigin).toBeUndefined();
  });
});
