import { describe, expect, it } from "vitest";
import { hideInitMark } from "../bootstrap/siteid";

/* #812 de-tell: the init mark must not appear in window
   enumeration, matching a real page realm. */

describe("hideInitMark (#812)", () => {
  it("re-installs an enumerable mark non-enumerable", () => {
    const w: Record<string, unknown> = {};
    w.__ZL = { site: "abc" };
    expect(Object.keys(w)).toContain("__ZL");
    hideInitMark(w);
    expect(Object.keys(w)).not.toContain("__ZL");
    expect((w.__ZL as { site: string }).site).toBe("abc");
    const d = Object.getOwnPropertyDescriptor(w, "__ZL")!;
    expect(d.enumerable).toBe(false);
    expect(d.writable).toBe(true);
    expect(d.configurable).toBe(true);
  });

  it("leaves a non-configurable mark untouched (documented fallback)", () => {
    const w: Record<string, unknown> = {};
    Object.defineProperty(w, "__ZL", {
      value: { site: "x" },
      configurable: false,
      writable: false,
      enumerable: true,
    });
    hideInitMark(w);
    expect(Object.keys(w)).toContain("__ZL");
    expect((w.__ZL as { site: string }).site).toBe("x");
  });

  it("no-ops when the mark is absent", () => {
    const w: Record<string, unknown> = {};
    hideInitMark(w);
    expect(w.__ZL).toBeUndefined();
    expect(Object.keys(w)).toEqual([]);
  });
});
