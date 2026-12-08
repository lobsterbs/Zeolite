import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applySetCookie,
  cookieHeaderFor,
  cookiesResetForTests,
  jarLoad,
  jarSnapshot,
  registerOrigin,
  withJarChain,
} from "../cookies";

/* #834: the shared jar is one structure sharded into per-origin
   buckets; concurrent admissions from different origins must land
   only in their own jar, and same-origin work must serialize through
   the per-origin chain. */

beforeEach(() => cookiesResetForTests());
afterEach(() => cookiesResetForTests());

function resp(headers: string[]): Headers {
  const h = new Headers();
  for (const c of headers) h.append("set-cookie", c);
  return h;
}

describe("#834: cross-origin jar isolation under concurrent admissions", () => {
  it("interleaved set-cookie admissions from two origins land only in their own jar", async () => {
    const p1 = Promise.resolve().then(() => applySetCookie("https://a.example/x", resp(["a1=1; Path=/", "a2=2; Path=/"])));
    const p2 = Promise.resolve().then(() => applySetCookie("https://b.example/y", resp(["b1=9; Path=/"])));
    const p3 = Promise.resolve().then(() => applySetCookie("https://a.example/z", resp(["a3=3; Path=/"])));
    const p4 = Promise.resolve().then(() => applySetCookie("https://b.example/w", resp(["b2=8; Path=/", "a1=evil; Path=/"])));
    const results = await Promise.all([p1, p2, p3, p4]);
    expect(results.flat().every((r) => r.stored)).toBe(true);
    const aView = cookieHeaderFor("https://a.example/x");
    const bView = cookieHeaderFor("https://b.example/y");
    expect(aView).toContain("a1=1");
    expect(aView).toContain("a2=2");
    expect(aView).toContain("a3=3");
    expect(aView).not.toContain("b1");
    expect(aView).not.toContain("b2");
    expect(bView).toContain("b1=9");
    expect(bView).toContain("b2=8");
    expect(bView).not.toContain("a1=1");
    expect(bView).not.toContain("a2");
    /* the forged cross-origin write (a1 from b.example) stayed in b's jar only */
    expect(bView).toContain("a1=evil");
    expect(aView).not.toContain("evil");
    /* bucket sharding: each origin id has exactly its own cookies */
    const snap = jarSnapshot();
    const aId = registerOrigin("https://a.example").id;
    const bId = registerOrigin("https://b.example").id;
    const aCookies = [...snap.entries()].filter(([k]) => k.endsWith(aId)).flatMap(([, v]) => v.map((c) => c.name));
    const bCookies = [...snap.entries()].filter(([k]) => k.endsWith(bId)).flatMap(([, v]) => v.map((c) => c.name));
    expect(aCookies.sort()).toEqual(["a1", "a2", "a3"]);
    expect(bCookies.sort()).toEqual(["a1", "b1", "b2"]);
  });

  it("withJarChain serializes per origin but not across origins", async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const a1 = withJarChain("https://a.example", async () => {
      await gate;
      order.push("a1");
    });
    const a2 = withJarChain("https://a.example", async () => {
      order.push("a2");
    });
    const b1 = withJarChain("https://b.example", async () => {
      order.push("b1");
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(order).toEqual(["b1"]);
    release();
    await Promise.all([a1, a2, b1]);
    expect(order).toEqual(["b1", "a1", "a2"]);
  });

  it("same-origin admissions keep call order through the chain", async () => {
    applySetCookie("https://a.example/", resp(["x=1; Path=/"]));
    await withJarChain("https://a.example", async () => {
      await Promise.resolve();
      applySetCookie("https://a.example/", resp(["x=2; Path=/"]));
    });
    expect(cookieHeaderFor("https://a.example/")).toBe("x=2");
  });

  it("jarLoad preserves cookies admitted while the restore was reading storage", async () => {
    applySetCookie("https://live.example/", resp(["fresh=1; Path=/"]));
    /* empty IDB: the restore replays nothing, but must not wipe the
       live bucket admitted during the read window */
    await jarLoad();
    expect(cookieHeaderFor("https://live.example/")).toBe("fresh=1");
  });
});
