import { afterEach, describe, expect, it, vi } from "vitest";
import { applyPageErrors } from "../bootstrap/pageerr";

/* The page-realm reporter: errors and rejections reach the held
   controller as zl:pageError, capped per page, never throwing. */
describe("applyPageErrors", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("posts an error and a rejection, ignores message-less errors, caps at 30", () => {
    const sent: unknown[] = [];
    vi.stubGlobal("__zlSwCtl", { postMessage: (m: unknown) => sent.push(m) });
    const t = new EventTarget();
    applyPageErrors(t as unknown as Window);
    t.dispatchEvent(Object.assign(new Event("error"), { message: "boom", filename: "a.js", lineno: 3, colno: 9, error: { stack: "S" } }));
    t.dispatchEvent(Object.assign(new Event("error"), { message: "", filename: "", lineno: 0, colno: 0 }));
    t.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: new Error("nope") }));
    expect(sent).toEqual([
      { type: "zl:pageError", k: "error", m: "boom", at: "a.js:3:9", st: "S" },
      expect.objectContaining({ type: "zl:pageError", k: "rejection", m: "nope" }),
    ]);
    for (let i = 0; i < 50; i++) t.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: "x" }));
    expect(sent).toHaveLength(30);
  });

  it("does nothing without a controller", () => {
    const t = new EventTarget();
    applyPageErrors(t as unknown as Window);
    expect(() => t.dispatchEvent(Object.assign(new Event("error"), { message: "m", filename: "", lineno: 0, colno: 0 }))).not.toThrow();
  });
});
