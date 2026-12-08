import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { navGet, navGetSync, navPut, navStoreReset, type NavRec } from "../navstore";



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
    navStoreReset(); 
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
    
    expect(navGetSync("c3", u)?.token).toBe("tok3");
    
    navStoreReset();
    await expect(navGet("c3", u)).resolves.toBeNull();
  });
});
