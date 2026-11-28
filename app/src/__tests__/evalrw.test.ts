import { describe, expect, it, vi } from "vitest";

/* #726 run 17: the renamer publish. The wasm module is mocked: the
   assertions cover the callable surface, not the pass itself (the
   pass has its own Rust suite). */
const mocks = vi.hoisted(() => ({
  init: vi.fn(() => Promise.resolve()),
  rewriteGlobals: vi.fn((js: string) => "top:" + js),
  rewriteGlobalsFrame: vi.fn((js: string) => "frame:" + js),
}));

vi.mock("../rewriter_wasm/rewriter_wasm.js", () => ({
  default: mocks.init,
  rewriteGlobals: mocks.rewriteGlobals,
  rewriteGlobalsFrame: mocks.rewriteGlobalsFrame,
}));

describe("evalrw renamer publish (#726)", () => {
  it("publishes a non-enumerable, frame-aware, fail-closed __zlRG", async () => {
    const g = globalThis as Record<string, unknown>;
    delete g.__zlRG;
    await import("../evalrw");
    await vi.waitFor(() => expect(g.__zlRG).toBeInstanceOf(Function));
    /* an enumerable alien global would surface in Object.keys(window):
       no real browser has one (the run-16 fingerprint-tell fix). */
    expect(Object.getOwnPropertyDescriptor(g, "__zlRG")?.enumerable).toBe(false);
    const rg = g.__zlRG as (js: string, frame?: boolean) => string;
    /* top mode is the default; the shim's frame flag selects the
       frame pass (top/parent.location reads stay native). */
    expect(rg("prog")).toBe("top:prog");
    expect(rg("prog", false)).toBe("top:prog");
    expect(rg("prog", true)).toBe("frame:prog");
    /* fail closed: a renamer throw returns the original bytes */
    mocks.rewriteGlobals.mockImplementationOnce(() => {
      throw new Error("wasm");
    });
    expect(rg("prog")).toBe("prog");
  });
});
