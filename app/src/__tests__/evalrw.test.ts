import { describe, expect, it, vi } from "vitest";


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
    
    expect(Object.getOwnPropertyDescriptor(g, "__zlRG")?.enumerable).toBe(false);
    const rg = g.__zlRG as (js: string, frame?: boolean) => string;
    
    expect(rg("prog")).toBe("top:prog");
    expect(rg("prog", false)).toBe("top:prog");
    expect(rg("prog", true)).toBe("frame:prog");
    
    mocks.rewriteGlobals.mockImplementationOnce(() => {
      throw new Error("wasm");
    });
    expect(rg("prog")).toBe("prog");
  });
});
