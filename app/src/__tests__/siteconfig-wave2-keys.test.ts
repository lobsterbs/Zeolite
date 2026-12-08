import { describe, expect, it, vi } from "vitest";

import { parseKdl } from "../kdl";
import { rulesFromNodes, ruleFor } from "../siteconfig";



function rules(kdl: string) {
  return rulesFromNodes(parseKdl(kdl));
}

describe("siteconfig wave2 keys", () => {
  it("parses import-meta-origin and perf-stack for the gated site", () => {
    const r = rules(`site "accounts.google.com" {
  import-meta-origin "virtual"
  perf-stack "on"
}`);
    const rule = ruleFor(r, "https://accounts.google.com/signin");
    expect(rule.importMetaOrigin).toBe("virtual");
    expect(rule.perfStack).toBe("on");
  });

  it("defaults both keys off for every other site", () => {
    const r = rules(`site "accounts.google.com" {
  import-meta-origin "virtual"
  perf-stack "on"
}`);
    const rule = ruleFor(r, "https://example.com/");
    expect(rule.importMetaOrigin).toBeUndefined();
    expect(rule.perfStack).toBeUndefined();
  });

  it("rejects garbage values (fail-closed to off)", () => {
    const r = rules(`site "x.example" {
  import-meta-origin "banana"
  perf-stack "yes"
}`);
    const rule = ruleFor(r, "https://x.example/");
    expect(rule.importMetaOrigin).toBeUndefined();
    expect(rule.perfStack).toBeUndefined();
  });

  it("accepts the explicit off/native spellings", () => {
    const r = rules(`site "x.example" {
  import-meta-origin "native"
  perf-stack "off"
}`);
    const rule = ruleFor(r, "https://x.example/");
    expect(rule.importMetaOrigin).toBe("native");
    expect(rule.perfStack).toBe("off");
  });

  
  it("merges the new keys from the TS parse when the seam wasm omits them", async () => {
    vi.resetModules();
    vi.doMock("../seam", () => ({
      activeSeam: () => ({
        parseSiteconfigKdl: (body: string) => {
          
          const ts = rulesFromNodes(parseKdl(body));
          const out: Record<string, Record<string, unknown>> = {};
          for (const k of Object.keys(ts)) {
            const { importMetaOrigin, perfStack, ...rest } = ts[k] as Record<string, unknown>;
            void importMetaOrigin; void perfStack;
            out[k] = rest;
          }
          return JSON.stringify(out);
        },
      }),
    }));
    const kdl = 'site "accounts.google.com" {\n  location-origin "virtual"\n  import-meta-origin "virtual"\n  perf-stack "on"\n}';
    vi.stubGlobal("fetch", async () => ({ ok: true, status: 200, text: async () => kdl }));
    const mod = await import("../siteconfig");
    const r = await mod.siteRules();
    expect(r["accounts.google.com"].locationOrigin).toBe("virtual");
    expect(r["accounts.google.com"].importMetaOrigin).toBe("virtual");
    expect(r["accounts.google.com"].perfStack).toBe("on");
    vi.doUnmock("../seam");
    vi.unstubAllGlobals();
  });

  
  it("merges antiframe-computed from the TS parse when the seam wasm omits it", async () => {
    vi.resetModules();
    vi.doMock("../seam", () => ({
      activeSeam: () => ({
        parseSiteconfigKdl: (body: string) => {
          
          const ts = rulesFromNodes(parseKdl(body));
          const out: Record<string, Record<string, unknown>> = {};
          for (const k of Object.keys(ts)) {
            const { antiframeComputed, ...rest } = ts[k] as Record<string, unknown>;
            void antiframeComputed;
            out[k] = rest;
          }
          return JSON.stringify(out);
        },
      }),
    }));
    const kdl = 'site "x.com" {\n  antiframe-computed "on"\n}';
    vi.stubGlobal("fetch", async () => ({ ok: true, status: 200, text: async () => kdl }));
    const mod = await import("../siteconfig");
    const r = await mod.siteRules();
    expect(r["x.com"].antiframeComputed).toBe("on");
    vi.doUnmock("../seam");
    vi.unstubAllGlobals();
  });
});
