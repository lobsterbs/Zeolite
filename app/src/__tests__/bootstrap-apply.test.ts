import { afterEach, describe, expect, it, vi } from "vitest";
import { runShim } from "../bootstrap/apply";

/* #825: runShim installs each bootstrap shim independently - a throw is
   reported (zl:shimError to the worker, console.warn fallback), returns
   undefined, and the next shim still runs. */

const posted: any[] = [];
const ctl = () => {
  (globalThis as any).__zlSwCtl = { postMessage: (m: any) => posted.push(m) };
};
afterEach(() => {
  vi.unstubAllGlobals();
  delete (globalThis as any).__zlSwCtl;
  posted.length = 0;
});

describe("runShim (#825)", () => {
  it("returns the shim result on success and posts nothing", () => {
    ctl();
    expect(runShim("add", (a: number, b: number) => a + b, 2, 3)).toBe(5);
    expect(posted).toEqual([]);
  });

  it("a throwing shim returns undefined, posts zl:shimError naming it, and the next shim still installs", () => {
    ctl();
    const order: string[] = [];
    expect(
      runShim("boom", () => {
        order.push("boom");
        throw new Error("kaput");
      }),
    ).toBeUndefined();
    runShim("next", () => {
      order.push("next");
    });
    expect(order).toEqual(["boom", "next"]);
    expect(posted).toEqual([{ type: "zl:shimError", n: "boom", m: "Error: kaput" }]);
  });

  it("without a worker channel it still never throws", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(
      runShim("x", () => {
        throw new Error("y");
      }),
    ).toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][0]).toBe("[zl] shim install failed: x");
    warn.mockRestore();
  });
});
