import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { clearEmbedderOrigin, loadEmbedderOrigin, saveEmbedderOrigin } from "../embedderstore";

describe("embedderstore (durable zl-embedder origin record)", () => {
  it("returns empty on first boot", async () => {
    expect(await loadEmbedderOrigin()).toBe("");
  });
  it("round-trips a valid https origin", async () => {
    await saveEmbedderOrigin("https://app.example");
    expect(await loadEmbedderOrigin()).toBe("https://app.example");
  });
  it("refuses non-https or path-carrying values without clobbering", async () => {
    await saveEmbedderOrigin("https://app.example");
    await saveEmbedderOrigin("http://app.example");
    await saveEmbedderOrigin("https://app.example/path");
    await saveEmbedderOrigin("javascript:alert(1)");
    expect(await loadEmbedderOrigin()).toBe("https://app.example");
  });
  it("clears the record", async () => {
    await saveEmbedderOrigin("https://app.example");
    await clearEmbedderOrigin();
    expect(await loadEmbedderOrigin()).toBe("");
  });
});
