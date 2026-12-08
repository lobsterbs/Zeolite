import { describe, expect, it } from "vitest";
import "../cosmetics-runtime";

/* #812 de-tell: the spliced cosmetics entry must not leave an
   enumerable engine global behind. The spliced call is a bare
   identifier, which resolves regardless of enumerability. */

describe("__zlCosmeticRun install shape (#812)", () => {
  it("is a function installed non-enumerable", () => {
    const G = globalThis as unknown as Record<string, unknown>;
    expect(typeof G.__zlCosmeticRun).toBe("function");
    const d = Object.getOwnPropertyDescriptor(globalThis, "__zlCosmeticRun")!;
    expect(d.enumerable).toBe(false);
    expect(d.writable).toBe(true);
    expect(d.configurable).toBe(true);
  });
});
