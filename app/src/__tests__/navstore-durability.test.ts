import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { navGet, navGetSync, navPut, navStoreReset, type NavRec } from "../navstore";

/* #827: navPut keeps the memory map as the synchronous primary serve
   path, returns a never-rejecting promise for the IDB write-through,
   and the mint+302 hop awaits it so a worker restart right after the
   mint still resolves the clean-URL load from IDB. */

const rec = (n: number): NavRec => ({
  token: "tok" + n,
  exp: Date.now() + 60000,
  origin: "https://site.example",
  at: Date.now(),
});

beforeEach(() => navStoreReset());
afterEach(() => {
  vi.unstubAllGlobals();
  navStoreReset();
});

describe("#827 navPut durability", () => {
  it("memory serves synchronously before the write-through completes", async () => {
    const u = new URL("https://engine.example/dur-a");
    const p = navPut("c1", u, rec(1));
    expect(p).toBeInstanceOf(Promise);
    expect(navGetSync("c1", u)?.token).toBe("tok1");
    await p;
  });

  it("after the awaited write-through, a simulated worker restart still resolves from IDB", async () => {
    const u = new URL("https://engine.example/dur-b");
    await navPut("c2", u, rec(2));
    navStoreReset(); // memory gone, cached DB handle dropped: only IDB can answer now
    const hit = await navGet("c2", u);
    expect(hit?.token).toBe("tok2");
    expect(hit?.origin).toBe("https://site.example");
  });

  it("the write-through promise never rejects when IDB is unavailable; memory still serves", async () => {
    vi.stubGlobal("indexedDB", {
      open() {
        throw new Error("no idb");
      },
    });
    navStoreReset();
    const u = new URL("https://engine.example/dur-c");
    await expect(navPut("c3", u, rec(3))).resolves.toBeUndefined();
    /* memory is the primary path even with IDB broken */
    expect(navGetSync("c3", u)?.token).toBe("tok3");
    /* worker restart with broken IDB fails closed, never silently */
    navStoreReset();
    await expect(navGet("c3", u)).resolves.toBeNull();
  });
});
