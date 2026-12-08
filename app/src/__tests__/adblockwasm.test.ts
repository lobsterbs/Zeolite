import { describe, expect, it } from "vitest";
import { initAdblockWasm } from "../adblockwasm";


describe("adblock wasm loader fail-safe contract (#613)", () => {
  it("rejects when the wasm cannot initialize", async () => {
    await expect(initAdblockWasm()).rejects.toBeTruthy();
  });
});
