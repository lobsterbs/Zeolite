import { afterEach, describe, expect, it } from "vitest";
import { swShimApply } from "../swshim";
import { swc } from "../bootstrap/siteid";



const ENGINE = "https://engine.example";

function mkStore(): { get(): string | null; set(v: string): void; clear(): void } {
  let v: string | null = null;
  return { get: () => v, set: (x: string) => { v = x; }, clear: () => { v = null; } };
}

afterEach(() => {
  delete (globalThis as unknown as Record<string, unknown>).__zlSwCtl;
});

describe("swshim controller virtualization (#708)", () => {
  it("reads the real worker on the engine route, null once virtualized", () => {
    const real = { postMessage: () => undefined };
    const c: Record<string, unknown> = { controller: real };
    let base = ENGINE + "/j/base";
    swShimApply(c, mkStore(), () => base, { engineOrigin: ENGINE });
    expect(c.controller).toBe(real);
    base = "https://accounts.google.com/v3/signin/identifier";
    expect(c.controller).toBeNull();
    base = ENGINE + "/j/base";
    expect(c.controller).toBe(real);
  });

  it("publishes the captured worker as a non-enumerable __zlSwCtl handle", () => {
    const real = { postMessage: () => undefined };
    const c: Record<string, unknown> = { controller: real };
    swShimApply(c, mkStore(), () => "https://accounts.google.com/x", { engineOrigin: ENGINE });
    const g = globalThis as unknown as Record<string, unknown>;
    expect(g.__zlSwCtl).toBe(real);
    expect(Object.prototype.propertyIsEnumerable.call(globalThis, "__zlSwCtl")).toBe(false);
    
    expect(c.controller).toBeNull();
    expect(swc()).toBe(real);
  });

  it("fails open to native when no engineOrigin is supplied", () => {
    const real = { postMessage: () => undefined };
    const c: Record<string, unknown> = { controller: real };
    swShimApply(c, mkStore(), () => "https://a.example/x");
    expect(c.controller).toBe(real);
  });

  it("keeps register forwarding while controller reads null", async () => {
    const real = { postMessage: () => undefined };
    const c: Record<string, unknown> = { controller: real };
    const forwarded: unknown[] = [];
    swShimApply(c, mkStore(), () => "https://accounts.google.com/x", {
      engineOrigin: ENGINE,
      forwardRegister: async (p) => { forwarded.push(p); return { ok: true }; },
    });
    expect(c.controller).toBeNull();
    await (c.register as (u: string) => Promise<unknown>)("sw.js");
    expect(forwarded.length).toBe(1);
    const f = forwarded[0] as { type: string; scriptURL: string };
    expect(f.type).toBe("zl:guestRegister");
    expect(f.scriptURL).toContain("https://accounts.google.com/");
  });
});

describe("#833: controllerchange recapture", () => {
  it("follows a simulated worker swap: __zlSwCtl and swc() track the live controller", () => {
    let live: unknown = { postMessage: () => undefined, tag: "v1" };
    const listeners: Array<() => void> = [];
    class FakeContainer {
      get controller() {
        return live;
      }
      addEventListener(_t: string, l: () => void) {
        listeners.push(l);
      }
    }
    const c = new FakeContainer() as unknown as Record<string, unknown>;
    swShimApply(c, mkStore(), () => "https://accounts.google.com/x", { engineOrigin: ENGINE });
    const g = globalThis as unknown as Record<string, unknown>;
    expect(g.__zlSwCtl).toBe(live);
    expect((g.__zlSwCtl as { tag: string }).tag).toBe("v1");
    expect(swc()).toBe(live);
    expect(listeners.length).toBe(1);
    
    live = { postMessage: () => undefined, tag: "v2" };
    for (const l of listeners) l();
    expect((g.__zlSwCtl as { tag: string }).tag).toBe("v2");
    expect(swc()).toBe(live);
    
    expect(c.controller).toBeNull();
    expect(swc()).toBe(live);
  });

  it("keeps the old handle when the swap reads no worker", () => {
    let live: unknown = { postMessage: () => undefined };
    const listeners: Array<() => void> = [];
    class FakeContainer {
      get controller() {
        return live;
      }
      addEventListener(_t: string, l: () => void) {
        listeners.push(l);
      }
    }
    const c = new FakeContainer() as unknown as Record<string, unknown>;
    swShimApply(c, mkStore(), () => "https://accounts.google.com/x", { engineOrigin: ENGINE });
    const g = globalThis as unknown as Record<string, unknown>;
    const before = g.__zlSwCtl;
    live = null;
    for (const l of listeners) l();
    expect(g.__zlSwCtl).toBe(before);
  });
});
