import { describe, expect, it } from "vitest";
import { initCookiesWasmGlue } from "../cookieswasm";


describe("cookies wasm loader fail-safe contract (#614)", () => {
  it("rejects when the wasm cannot initialize", async () => {
    await expect(initCookiesWasmGlue()).rejects.toBeTruthy();
  });
});
