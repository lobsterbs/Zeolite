import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";


vi.mock("../transport", () => ({
  currentEngine: () => "libcurl",
}));

import {
  VCTX,
  VCTX_PENDING,
  armVctxPending,
  awaitVctxPending,
  settleVctxPending,
  vctxPendingReset,
} from "../swstate";
import { establishContext, resolveRelative } from "../vctx";



const DOC = "https://site.example/app/page.html";

afterEach(() => {
  VCTX.clear();
  vctxPendingReset();
});

describe("VCTX pending promise (#831)", () => {
  it("a subresource racing the document serve resolves to the document's VCTX, not the fallback", async () => {
    armVctxPending("c1");
    expect(VCTX_PENDING.has("c1")).toBe(true);
    
    expect(resolveRelative(VCTX, "c1", "/chunk.js")).toBeNull();
    
    const serve = (async () => {
      await new Promise((r) => setTimeout(r, 20));
      settleVctxPending("c1", establishContext(VCTX, "c1", DOC));
    })();
    await awaitVctxPending("c1", 1000);
    await serve;
    expect(resolveRelative(VCTX, "c1", "/chunk.js")).toBe("https://site.example/chunk.js");
    expect(resolveRelative(VCTX, "c1", "img/x.png")).toBe("https://site.example/app/img/x.png");
    expect(VCTX_PENDING.has("c1")).toBe(false);
  });

  it("settle with no context resolves undefined and clears the entry (fail-closed)", async () => {
    armVctxPending("c2");
    settleVctxPending("c2", null);
    expect(VCTX_PENDING.has("c2")).toBe(false);
    await awaitVctxPending("c2", 1000);
    expect(resolveRelative(VCTX, "c2", "/x")).toBeNull();
  });

  it("awaitVctxPending returns immediately when no navigation is in flight", async () => {
    await awaitVctxPending("nope", 50);
    await awaitVctxPending(undefined, 50);
  });

  it("awaitVctxPending is bounded when the serve never settles", async () => {
    armVctxPending("c3");
    const t0 = Date.now();
    await awaitVctxPending("c3", 30);
    expect(Date.now() - t0).toBeLessThan(1000);
    
    expect(VCTX_PENDING.has("c3")).toBe(true);
  });

  it("arming is a no-op once the context exists or is already pending", () => {
    establishContext(VCTX, "c4", DOC);
    armVctxPending("c4");
    expect(VCTX_PENDING.has("c4")).toBe(false);
    armVctxPending("c5");
    armVctxPending("c5");
    armVctxPending(undefined);
    expect(VCTX_PENDING.size).toBe(1);
  });
});
