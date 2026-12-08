import { describe, expect, it } from "vitest";
import { activeSeam, initSeamWasm } from "../seam";
import { redactSecrets } from "../diag";


describe("seam wasm fail-safe contract", () => {
  it("stays on the TS fallbacks when the wasm cannot initialize", async () => {
    expect(activeSeam()).toBeNull();
    await expect(initSeamWasm()).rejects.toBeTruthy();
    expect(activeSeam()).toBeNull();
    expect(redactSecrets("https://u:p@x.test/")).toBe("https://[redacted]@x.test/");
  });
});
