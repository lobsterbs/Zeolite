import { describe, expect, it } from "vitest";
import { makeRel } from "../bootstrap/navguard";

describe("navguard bscframe strand shape (live run-19-32 match)", () => {
  it("emits the exact run-19-32 strand URL for a clean /v3/signin/identifier parent", () => {
    const rel = makeRel("/v3/signin/identifier", "https://lobsterbrowse-content-t189.onrender.com", null);
    expect(rel("/_/bscframe")).toBe(
      "/v3/signin/identifier/__zl_prel__/%2F_%2Fbscframe",
    );
  });
  it("refuses to anchor at the bare root (the run-30 raw-escape shape)", () => {
    const rel = makeRel("/", "https://lobsterbrowse-content-t189.onrender.com", null);
    expect(rel("/_/bscframe")).toBeNull();
  });
});
