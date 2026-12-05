import { afterEach, describe, expect, it } from "vitest";
import { swShimApply } from "../swshim";
import { swc } from "../bootstrap/siteid";

/* #708: navigator.serviceWorker.controller leaked the engine origin in
   virtualized page realms (scriptURL https://<engine>/zlsw/sw.js) while
   a direct load of the same site shows null. The sw shim now shadows
   the container's controller to null once the page's virtual base
   resolves off the engine origin, and publishes the captured worker as
   the non-enumerable __zlSwCtl handle for the engine's own seams
   (siteid.swc). */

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
    /* the page-facing getter is null, the engine seam still gets the worker */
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
