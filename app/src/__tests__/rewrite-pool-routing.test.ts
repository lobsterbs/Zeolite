import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";



const poolState = vi.hoisted(() => ({ calls: [] as any[], result: null as any }));
vi.mock("../rewrite-pool", () => ({
  POOL_MIN_BYTES: 128 * 1024,
  poolRewrite: (job: any) => {
    poolState.calls.push(job);
    return Promise.resolve(poolState.result);
  },
}));

const cfg = vi.hoisted(() => ({ rules: {} as any }));
vi.mock("../siteconfig", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../siteconfig")>()),
  siteRules: async () => cfg.rules,
}));

const wasmState = vi.hoisted(() => ({ seen: [] as string[], freed: 0 }));
vi.mock("../rewriter_wasm/rewriter_wasm.js", () => ({
  default: async () => {},
  JsRewriter: class {
    constructor(public origin: string, public base: string) {}
    set_location_policy() {}
    rewrite_script(s: string) {
      wasmState.seen.push(this.base);
      return s;
    }
    take_location_events() {
      return "";
    }
    free() {
      wasmState.freed++;
    }
  },
}));

import { initTransform, rewriteJsBody } from "../transform";

beforeEach(() => {
  poolState.calls = [];
  poolState.result = null;
  cfg.rules = {};
  wasmState.seen = [];
  wasmState.freed = 0;
  vi.stubGlobal("self", { location: { origin: "https://engine.example", href: "https://engine.example/sw.js" } });
  initTransform({
    routeReady: async () => {},
    routeKey: () => null,
    fpScript: () => null,
    siteScript: async () => null,
    setDegraded: () => {},
    lazyImages: () => false,
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("#818 rewriteJsBody pool routing", () => {
  it("routes a body at the pool threshold through the pool", async () => {
    poolState.result = { out: "POOLED", events: "", globalsFailed: -1 };
    const out = await rewriteJsBody("x".repeat(128 * 1024), "https://cdn.example/big.js", "https://page.example/");
    expect(out).toBe("POOLED");
    expect(poolState.calls.length).toBe(1);
    expect(poolState.calls[0].base).toBe("https://cdn.example/big.js");
    expect(poolState.calls[0].origin).toBe("https://engine.example");
    expect(poolState.calls[0].prefix).toBe("/j/");
    expect(poolState.calls[0].scheme).toBe("b64u");
    expect(wasmState.seen).toEqual([]);
  });

  it("keeps small bodies in-SW", async () => {
    const src = "location.pathname;";
    const out = await rewriteJsBody(src, "https://cdn.example/small.js", "https://page.example/");
    expect(out).toBe(src);
    expect(poolState.calls).toEqual([]);
    expect(wasmState.seen).toEqual(["https://cdn.example/small.js"]);
    expect(wasmState.freed).toBe(1);
  });

  it("falls back in-SW when the pool is saturated (null result)", async () => {
    poolState.result = null;
    const src = "y".repeat(200 * 1024);
    const out = await rewriteJsBody(src, "https://cdn.example/big.js");
    expect(out).toBe(src);
    expect(poolState.calls.length).toBe(1);
    expect(wasmState.seen).toEqual(["https://cdn.example/big.js"]);
  });

  it("carries the site-rule flags and import.meta override into the pool job", async () => {
    cfg.rules = {
      "page.example": {
        evalRewrite: "on",
        literalSplit: "off",
        literalUnescape: "on",
        antiframeComputed: "on",
        importMetaOrigin: "virtual",
      },
    };
    poolState.result = { out: "P", events: "", globalsFailed: -1 };
    await rewriteJsBody("x".repeat(200 * 1024), "https://cdn.example/big.js", "https://page.example/p");
    const f = poolState.calls[0].flags;
    expect(f.evalRewrite).toBe(true);
    expect(f.literalSplitOff).toBe(true);
    expect(f.literalUnescape).toBe(true);
    expect(f.antiframeComputed).toBe(true);
    expect(f.metaDest).toBe("https://page.example");
  });

  it("#714 gsign-b11: the frame flag reaches pooled bodies", async () => {
    poolState.result = { out: "P", events: "", globalsFailed: -1 };
    await rewriteJsBody("x".repeat(200 * 1024), "https://cdn.example/big.js", "https://page.example/p", false, true);
    expect(poolState.calls[0].flags.frameGlobals).toBe(true);
    await rewriteJsBody("x".repeat(200 * 1024), "https://cdn.example/big.js", "https://page.example/p");
    expect(poolState.calls[1].flags.frameGlobals).toBe(false);
  });
});
