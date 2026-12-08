/* Issue #37: virtual browser API isolation beyond storage/cookies.
   Node-env tests against plain fake windows/stores - no DOM, no real
   BroadcastChannel/StorageEvent constructors, so the duck-typed
   fallbacks in isolation.ts are what these tests exercise. The
   browser E2E suite covers the real constructors. */

import { describe, expect, it, vi } from "vitest";
import { applyStorage } from "../bootstrap/storage";
import { applyIsolation } from "../bootstrap/isolation";

/* #812: the cookieStore install-shape test needs a facade; the real
   module is covered by bootstrap-cookiestore.test.ts. */
vi.mock("../bootstrap/cookiestore", () => ({ applyCookieStore: vi.fn() }));

/* A minimal Storage over a Map, with the same read semantics the
   engine shims rely on. */
function fakeStore(): { store: Storage; map: Map<string, string> } {
  const map = new Map<string, string>();
  const s = {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => (map.has(k) ? map.get(k) : null),
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => {
      map.delete(k);
    },
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
    },
  };
  return { store: s as unknown as Storage, map };
}

type Fn = (...a: unknown[]) => unknown;

/* A minimal window: plain object, own add/removeEventListener that a
   test can inspect so the REAL listener applyIsolation registers is
   reachable. */
function fakeWindow(local?: Storage, session?: Storage) {
  const listeners: { t: string; l: Fn }[] = [];
  class FakeBC {
    static built: string[] = [];
    static sent: unknown[][] = [];
    onmessage: Fn | null = null;
    onmessageerror: Fn | null = null;
    /* #269: the shim subclasses this ctor and shadows .name with the
       page-visible spelling; record the internal identity instead. */
    private readonly chan: string;
    constructor(name: string) {
      this.chan = name;
      FakeBC.built.push(name);
    }
    postMessage(m: unknown) {
      FakeBC.sent.push([this.chan, m]);
    }
    close() {}
    addEventListener() {}
    removeEventListener() {}
    dispatchEvent() {
      return true;
    }
  }
  const w: Record<string, unknown> = {
    localStorage: local,
    sessionStorage: session,
    cookieStore: { get: () => null },
    location: { href: "https://engine.example/route" },
    addEventListener: (t: string, l: Fn) => {
      listeners.push({ t, l });
    },
    removeEventListener: (t: string, l: Fn) => {
      const i = listeners.findIndex((e) => e.t === t && e.l === l);
      if (i >= 0) listeners.splice(i, 1);
    },
    BroadcastChannel: FakeBC,
  };
  return { w, listeners, FakeBC };
}

function isolate(w: Record<string, unknown>, P: string) {
  const st = applyStorage(w, P);
  applyIsolation(w, P, st);
  return st;
}

/* The single real "storage" listener applyIsolation installs (it uses
   the ORIGINAL addEventListener, so it is the last one in the list
   the fake window recorded). */
function realStorageListener(listeners: { t: string; l: Fn }[]): Fn {
  const all = listeners.filter((e) => e.t === "storage");
  const l = all[all.length - 1];
  if (!l) throw new Error("no real storage listener installed");
  return l.l;
}

const ev = (key: string | null, area: unknown) =>
  ({ key, newValue: "1", oldValue: null, storageArea: area }) as unknown;

describe("#37 isolation", () => {
  it("storage events: only this site's keys, prefix stripped, scoped area", () => {
    const { w, listeners } = fakeWindow(fakeStore().store, fakeStore().store);
    const P = "zl:aaa:";
    const st = isolate(w, P);
    const seen: unknown[] = [];
    (w.addEventListener as Fn)("storage", (e: unknown) => seen.push(e));
    const fire = realStorageListener(listeners);

    // Another virtual site's key: dropped.
    fire(ev("zl:bbb:k", null));
    expect(seen).toHaveLength(0);
    // Engine-own key: dropped.
    fire(ev("enginekey", null));
    expect(seen).toHaveLength(0);

    // Own key: delivered exactly once, prefix stripped, scoped area.
    fire(ev(P + "k", st.realLocal));
    expect(seen).toHaveLength(1);
    const e = seen[0] as { key: string | null; storageArea: unknown; type: string };
    expect(e.key).toBe("k");
    expect(e.type).toBe("storage");
    expect(e.storageArea).toBe(st.scopedLocal);
  });

  it("storage events: session writes map to the scoped session store", () => {
    const { w, listeners } = fakeWindow(fakeStore().store, fakeStore().store);
    const P = "zl:aaa:";
    const st = isolate(w, P);
    let got: unknown = null;
    (w.addEventListener as Fn)("storage", (e: unknown) => {
      got = e;
    });
    realStorageListener(listeners)(ev(P + "k", st.realSession));
    expect((got as { storageArea: Storage }).storageArea).toBe(st.scopedSession);
  });

  it("storage events: removeEventListener stops delivery; other types pass through", () => {
    const { w, listeners } = fakeWindow(fakeStore().store, fakeStore().store);
    const P = "zl:aaa:";
    const st = isolate(w, P);
    const seen: unknown[] = [];
    const h = (e: unknown) => seen.push(e);
    (w.addEventListener as Fn)("storage", h);
    (w.addEventListener as Fn)("click", h);
    (w.removeEventListener as Fn)("storage", h);
    realStorageListener(listeners)(ev(P + "k", st.realLocal));
    expect(seen).toHaveLength(0);
    // Non-storage registrations reached the real addEventListener.
    expect(listeners.some((e) => e.t === "click")).toBe(true);
  });

  it("storage events: onstorage gets the filtered event", () => {
    const { w, listeners } = fakeWindow(fakeStore().store, fakeStore().store);
    const P = "zl:aaa:";
    const st = isolate(w, P);
    let got: unknown = null;
    (w as { onstorage: unknown }).onstorage = (e: unknown) => {
      got = e;
    };
    realStorageListener(listeners)(ev(P + "k", st.realLocal));
    expect((got as { key: string }).key).toBe("k");
    expect((got as { storageArea: Storage }).storageArea).toBe(st.scopedLocal);
  });
  it("storage events: object-style listeners are filtered too, and removal works (#266)", () => {
    const { w, listeners } = fakeWindow(fakeStore().store, fakeStore().store);
    const P = "zl:aaa:";
    const st = isolate(w, P);
    const seen: unknown[] = [];
    const obj = { handleEvent: (e: unknown) => seen.push(e) };
    (w.addEventListener as Fn)("storage", obj);
    // Another virtual site's key: dropped for object listeners as well.
    realStorageListener(listeners)(ev("zl:bbb:k", null));
    expect(seen).toHaveLength(0);
    // Own key: delivered through handleEvent, prefix stripped.
    realStorageListener(listeners)(ev(P + "k", st.realLocal));
    expect(seen).toHaveLength(1);
    expect((seen[0] as { key: string }).key).toBe("k");
    // removeEventListener finds the object registration and stops delivery.
    (w.removeEventListener as Fn)("storage", obj);
    realStorageListener(listeners)(ev(P + "k", st.realLocal));
    expect(seen).toHaveLength(1);
  });

  it("window.name is scoped per site and survives same-site reloads", () => {
    const session = fakeStore();
    const a1 = fakeWindow(undefined, session.store);
    const P = "zl:aaa:";
    isolate(a1.w, P);
    (a1.w as { name: unknown }).name = "alpha";
    expect((a1.w as { name: unknown }).name).toBe("alpha");
    // Same site, fresh context: restored from the scoped session store.
    const a2 = fakeWindow(undefined, session.store);
    isolate(a2.w, P);
    expect((a2.w as { name: unknown }).name).toBe("alpha");
    // Another virtual site sharing the real session store: empty.
    const b = fakeWindow(undefined, session.store);
    isolate(b.w, "zl:bbb:");
    expect((b.w as { name: unknown }).name).toBe("");
  });

  it("window.name seeds from frameElement on a fresh context (#132)", () => {
    const session = fakeStore();
    const P = "zl:aaa:";
    const el = {
      getAttribute: (n: string) => (n === "name" ? "c-7f3a" : null),
    };
    const a1 = fakeWindow(undefined, session.store);
    a1.w.frameElement = el;
    isolate(a1.w, P);
    expect((a1.w as { name: unknown }).name).toBe("c-7f3a");
    // Same site, fresh context: restored from the scoped store.
    const a2 = fakeWindow(undefined, session.store);
    a2.w.frameElement = el;
    isolate(a2.w, P);
    expect((a2.w as { name: unknown }).name).toBe("c-7f3a");
    // Page writes still win and persist.
    (a2.w as { name: unknown }).name = "renamed";
    expect((a2.w as { name: unknown }).name).toBe("renamed");
    // No frame element (top-level): empty start.
    const top = fakeWindow(undefined, fakeStore().store);
    isolate(top.w, P);
    expect((top.w as { name: unknown }).name).toBe("");
    // A fresh store for another site seeds from its own frame element.
    const bel = {
      getAttribute: (n: string) => (n === "name" ? "a-1b2c" : null),
    };
    const b = fakeWindow(undefined, fakeStore().store);
    b.w.frameElement = bel;
    isolate(b.w, "zl:bbb:");
    expect((b.w as { name: unknown }).name).toBe("a-1b2c");
  });

  it("BroadcastChannel moves to a prefixed real name, page spelling kept", () => {
    const a = fakeWindow();
    const b = fakeWindow();
    const BCa = a.FakeBC;
    const BCb = b.FakeBC;
    isolate(a.w, "zl:aaa:");
    isolate(b.w, "zl:bbb:");
    const Ctor = (x: Record<string, unknown>) =>
      x.BroadcastChannel as unknown as new (
        n: string,
      ) => { name: string; postMessage(m: unknown): void };
    const ca = new (Ctor(a.w))("chan");
    const cb = new (Ctor(b.w))("chan");
    expect(ca.name).toBe("chan");
    expect(cb.name).toBe("chan");
    // The real constructed names differ per site.
    expect(BCa.built[BCa.built.length - 1]).toBe("zl:aaa:chan");
    expect(BCb.built[BCb.built.length - 1]).toBe("zl:bbb:chan");
    ca.postMessage("m");
    expect(BCa.sent[BCa.sent.length - 1]).toEqual(["zl:aaa:chan", "m"]);
  });

  it("channels are real instances, new-only, and keep the visible name (#269)", () => {
    const a = fakeWindow();
    isolate(a.w, "zl:aaa:");
    const BC = a.w.BroadcastChannel as unknown as {
      new (n: string): { name: string };
    };
    const ch = new BC("c");
    expect(ch instanceof BC).toBe(true);
    expect(ch.name).toBe("c");
    expect(() => (BC as unknown as (n: string) => unknown)("c")).toThrow();
    /* the internal channel got the prefixed name */
    expect(a.FakeBC.built[a.FakeBC.built.length - 1]).toBe("zl:aaa:c");
  });

  it("cookieStore is removed, not faked", () => {
    const { w } = fakeWindow();
    isolate(w, "zl:aaa:");
    expect(w.cookieStore).toBeUndefined();
  });

  it("storage stays scoped across two virtual sites sharing one engine store", () => {
    const local = fakeStore();
    const a = fakeWindow(local.store, fakeStore().store);
    const b = fakeWindow(local.store, fakeStore().store);
    isolate(a.w, "zl:aaa:");
    isolate(b.w, "zl:bbb:");
    (a.w.localStorage as Storage).setItem("k", "a");
    (b.w.localStorage as Storage).setItem("k", "b");
    expect((a.w.localStorage as Storage).getItem("k")).toBe("a");
    expect((b.w.localStorage as Storage).getItem("k")).toBe("b");
    // The real store holds both, each under its own prefix.
    expect(local.map.get("zl:aaa:k")).toBe("a");
    expect(local.map.get("zl:bbb:k")).toBe("b");
  });

  it("installed is false when a store is missing", () => {
    const { w } = fakeWindow(undefined, fakeStore().store);
    const st = applyStorage(w, "zl:aaa:");
    expect(st.installed).toBe(false);
    expect(st.scopedSession).toBeDefined();
    expect(st.scopedLocal).toBeUndefined();
  });
});

/* #475: storage listener registration identity - keyed by
   (listener, capture), with once and AbortSignal honored. */
describe("storage listener registration identity (#475)", () => {
  it("a capture-flag remove drops only that variant; the bubble registration survives", () => {
    const { w, listeners } = fakeWindow(fakeStore().store, fakeStore().store);
    const P = "zl:aaa:";
    const st = isolate(w, P);
    const seen: unknown[] = [];
    const h = (e: unknown) => seen.push(e);
    (w.addEventListener as Fn)("storage", h, { capture: true });
    (w.addEventListener as Fn)("storage", h); /* the bubble variant */
    (w.removeEventListener as Fn)("storage", h, { capture: true });
    const fire = realStorageListener(listeners);
    fire(ev(P + "k", st.realLocal));
    expect(seen).toHaveLength(1); /* the bubble registration survived */
    (w.removeEventListener as Fn)("storage", h);
    fire(ev(P + "k", st.realLocal));
    expect(seen).toHaveLength(1); /* both variants are gone now */
  });

  it("an once storage listener is dropped after its first delivery (#475)", () => {
    const { w, listeners } = fakeWindow(fakeStore().store, fakeStore().store);
    const P = "zl:aaa:";
    const st = isolate(w, P);
    const seen: unknown[] = [];
    const h = (e: unknown) => seen.push(e);
    (w.addEventListener as Fn)("storage", h, { once: true });
    const fire = realStorageListener(listeners);
    fire(ev(P + "k", st.realLocal));
    fire(ev(P + "k", st.realLocal));
    expect(seen).toHaveLength(1); /* delivered once, then dropped */
  });

  it("an AbortSignal removes its storage listener on abort (#475)", () => {
    const { w, listeners } = fakeWindow(fakeStore().store, fakeStore().store);
    const P = "zl:aaa:";
    const st = isolate(w, P);
    const seen: unknown[] = [];
    const h = (e: unknown) => seen.push(e);
    const ac = new AbortController();
    (w.addEventListener as Fn)("storage", h, { signal: ac.signal });
    ac.abort();
    realStorageListener(listeners)(ev(P + "k", st.realLocal));
    expect(seen).toHaveLength(0); /* the abort dropped the registration */
  });
});


describe("cookieStore install shape (#812)", () => {
  it("installs as an enumerable readonly accessor", async () => {
    const mod = await import("../bootstrap/cookiestore");
    const fake = { getAll: () => [] };
    (mod.applyCookieStore as unknown as { mockReturnValue: (v: unknown) => void }).mockReturnValue(fake);
    const local = fakeStore();
    const session = fakeStore();
    const { w } = fakeWindow(local.store, session.store);
    isolate(w, "zl:p1:");
    expect(w.cookieStore).toBe(fake);
    expect(Object.keys(w).includes("cookieStore")).toBe(true);
    const d = Object.getOwnPropertyDescriptor(w, "cookieStore")!;
    expect(d.enumerable).toBe(true);
    expect(typeof d.get).toBe("function");
    expect(typeof d.set).toBe("function");
    (w as Record<string, unknown>).cookieStore = { other: true };
    expect(w.cookieStore).toBe(fake);
  });
});
