import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";



vi.mock("../transport", () => ({
  currentEngine: () => "libcurl",
  wispTransport: { ready: async () => {} },
  altRegister: () => {},
}));

vi.mock("../ws-runtime", () => ({
  wsBridge: { open: () => {}, closeAll: () => {} },
}));

vi.mock("../request", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../request")>();
  return { ...mod, pageCacheClear: async () => {} };
});

import { applyAnchorShim } from "../bootstrap/anchorshim";
import { applyNavGuard } from "../bootstrap/navguard";
import { b64uEncode } from "../codec";

const ENGINE = "https://engine.host";
const LOC = ENGINE + "/j/abc";


const tok = (dest: string) => b64uEncode(new TextEncoder().encode(dest));


function makeClass(prop: string) {
  const store = new WeakMap<object, string>();
  const proto: Record<string, any> = {
    setAttribute(this: any, n: string, v: string) {
      (this._attrs ?? (this._attrs = {}))[n] = v;
    },
    getAttribute(this: any, n: string) {
      return (this._attrs ?? {})[n] ?? null;
    },
  };
  Object.defineProperty(proto, prop, {
    configurable: true,
    get(this: any) {
      return store.get(this);
    },
    set(this: any, v: string) {
      store.set(this, v);
    },
  });
  return {
    proto,
    make() {
      return Object.create(proto) as Record<string, any>;
    },
    set(el: any, v: string) {
      store.set(el, v);
    },
  };
}


function makeElemProto() {
  const proto: Record<string, any> = {
    getAttribute(this: any, n: string) {
      return (this._attrs ?? {})[n] ?? null;
    },
  };
  return proto;
}


function stubController(reply?: (routes: string[]) => unknown[]) {
  const calls: Array<{ m: any; port: any }> = [];
  vi.stubGlobal("navigator", {
    serviceWorker: {
      controller: {
        postMessage: (m: any, tr: any[]) => {
          const port = tr?.[0];
          calls.push({ m, port });
          if (reply) port.postMessage({ ok: true, dests: reply(m.routes) });
        },
      },
    },
  });
  return { calls };
}


function instrumentChannels() {
  const recs: Array<Record<string, any>> = [];
  const Real = MessageChannel;
  const Fake = function (this: any) {
    const real = new Real();
    const rec: Record<string, any> = { c1: false, c2: false };
    const k1 = real.port1.close.bind(real.port1);
    real.port1.close = () => {
      rec.c1 = true;
      k1();
    };
    const k2 = real.port2.close.bind(real.port2);
    real.port2.close = () => {
      rec.c2 = true;
      k2();
    };
    rec.detached = () => real.port1.onmessage == null;
    recs.push(rec);
    this.port1 = real.port1;
    this.port2 = real.port2;
  } as any;
  vi.stubGlobal("MessageChannel", Fake);
  return recs;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function poll(cond: () => boolean, ms: number): Promise<boolean> {
  for (let t = 0; t < ms && !cond(); t += 25) await sleep(25);
  return cond();
}


function makeDoc(n: number, tag: string) {
  const anchor = makeClass("href");
  const elemProto = makeElemProto();
  const byRoute = new Map<string, string>();
  const anchors: any[] = [];
  const dests: string[] = [];
  const attrs: string[] = [];
  const nodes: any[] = [];
  for (let i = 0; i < n; i++) {
    const dest = "https://" + tag + ".example/p" + i;
    const attr = "/j/" + tok(dest);
    dests.push(dest);
    attrs.push(attr);
    byRoute.set(attr, dest);
    byRoute.set(ENGINE + attr, dest);
    const el = anchor.make();
    el.tagName = "A";
    anchor.set(el, ENGINE + attr);
    el._attrs = { href: attr };
    anchors.push(el);
    nodes.push(el);
  }
  const mkElem = (i: number) => {
    const e = Object.create(elemProto);
    e.tagName = "A";
    e._attrs = { href: attrs[i] };
    return e;
  };
  
  const gEvict = mkElem(0);
  const gLast = mkElem(n - 1);
  nodes.unshift(gEvict);
  nodes.push(gLast);
  const w: Record<string, any> = {
    HTMLAnchorElement: { prototype: anchor.proto },
    Element: { prototype: elemProto },
    document: { readyState: "complete", querySelectorAll: () => nodes },
    location: { href: LOC },
  };
  applyNavGuard(w, LOC, ENGINE);
  applyAnchorShim(w);
  return { anchors, gEvict, gLast, byRoute, dests, attrs };
}

describe("scan convergence and eviction (#488)", () => {
  let shared: ReturnType<typeof makeDoc> | null = null;

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it(
    "converges a 600-route document past the memo LRU bound without a rescan storm",
    async () => {
      const doc = makeDoc(600, "conv");
      shared = doc;
      const { calls } = stubController((routes: string[]) =>
        routes.map((r) => doc.byRoute.get(r) ?? null),
      );
      
      const ok = await poll(
        () =>
          doc.anchors[599].href === doc.dests[599] &&
          doc.gLast.getAttribute("href") === doc.dests[599],
        25000,
      );
      expect(ok).toBe(true);
      /* every batch respects the decode bound */
      for (const c of calls) expect(c.m.routes.length).toBeLessThanOrEqual(64);
      
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.length).toBeLessThanOrEqual(30);
      /* quiet after convergence: no further decode rounds */
      const quiet = calls.length;
      await sleep(700);
      expect(calls.length).toBe(quiet);
    },
    30000,
  );

  it(
    "an evicted string memo does not strand reads: elMemo answers, the read refreshes",
    async () => {
      expect(shared).not.toBeNull();
      const doc = shared!;
      const { calls } = stubController((routes: string[]) =>
        routes.map((r) => doc.byRoute.get(r) ?? null),
      );
      
      expect(doc.gEvict.getAttribute("href")).toBe(doc.dests[0]);
      expect(calls.length).toBe(0);
      
      const first = doc.anchors[0].href;
      expect(first).toBe(ENGINE + doc.attrs[0]);
      expect(first).not.toBe(doc.dests[0]);
      
      const ok = await poll(() => doc.anchors[0].href === doc.dests[0], 5000);
      expect(ok).toBe(true);
      expect(doc.gEvict.getAttribute("href")).toBe(doc.dests[0]);
      /* one refresh, not a storm */
      const after = calls.length;
      expect(after).toBeGreaterThanOrEqual(1);
      expect(after).toBeLessThanOrEqual(2);
      await sleep(500);
      expect(calls.length).toBe(after);
    },
    15000,
  );
});

describe("decode channel teardown (#489)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const setup = (dest: string) => {
    const anchor = makeClass("href");
    const elemProto = makeElemProto();
    const attr = "/j/" + tok(dest);
    const abs = ENGINE + attr;
    const el = anchor.make();
    el.tagName = "A";
    anchor.set(el, abs);
    el._attrs = { href: attr };
    return { anchor, elemProto, attr, abs, el, dest };
  };

  it(
    "closes the held port and detaches the listener on a successful reply",
    async () => {
      const recs = instrumentChannels();
      const s = setup("https://teardown1.example/page");
      const ports: any[] = [];
      vi.stubGlobal("navigator", {
        serviceWorker: {
          controller: { postMessage: (_m: any, tr: any[]) => ports.push(tr[0]) },
        },
      });
      const w: Record<string, any> = {
        HTMLAnchorElement: { prototype: s.anchor.proto },
        Element: { prototype: s.elemProto },
        document: { readyState: "complete", querySelectorAll: () => [s.el] },
        location: { href: LOC },
      };
      applyNavGuard(w, LOC, ENGINE);
      applyAnchorShim(w);
      expect(await poll(() => ports.length === 1, 3000)).toBe(true);
      ports[0].postMessage({ ok: true, dests: [s.dest, s.dest] });
      expect(
        await poll(() => recs[recs.length - 1].c1 && recs[recs.length - 1].detached(), 2000),
      ).toBe(true);
      expect(s.el.href).toBe(s.dest);
    },
    10000,
  );

  it(
    "settles on an invalid reply, stays retryable on a fresh channel",
    async () => {
      const recs = instrumentChannels();
      const s = setup("https://teardown2.example/page");
      const ports: any[] = [];
      vi.stubGlobal("navigator", {
        serviceWorker: {
          controller: { postMessage: (_m: any, tr: any[]) => ports.push(tr[0]) },
        },
      });
      const w: Record<string, any> = {
        HTMLAnchorElement: { prototype: s.anchor.proto },
        Element: { prototype: s.elemProto },
        document: { readyState: "complete", querySelectorAll: () => [s.el] },
        location: { href: LOC },
      };
      applyNavGuard(w, LOC, ENGINE);
      applyAnchorShim(w);
      expect(await poll(() => ports.length === 1, 3000)).toBe(true);
      ports[0].postMessage({ ok: false });
      expect(await poll(() => recs[0].c1 && recs[0].detached(), 2000)).toBe(true);
      /* honest degrade: the read stays native and retryable */
      expect(s.el.href).toBe(s.abs);
      /* the read miss re-asks on a fresh channel */
      expect(await poll(() => ports.length === 2, 4000)).toBe(true);
      ports[1].postMessage({ ok: true, dests: [s.dest, s.dest] });
      expect(await poll(() => s.el.href === s.dest, 3000)).toBe(true);
      expect(recs[1].c1).toBe(true);
      expect(recs[1].detached()).toBe(true);
    },
    15000,
  );

  it(
    "closes both held endpoints when the synchronous send throws",
    async () => {
      const recs = instrumentChannels();
      const s = setup("https://teardown3.example/page");
      const ge = Object.create(s.elemProto);
      ge.tagName = "A";
      ge._attrs = { href: s.attr };
      vi.stubGlobal("navigator", {
        serviceWorker: {
          controller: {
            postMessage: () => {
              throw new Error("dead controller");
            },
          },
        },
      });
      const w: Record<string, any> = {
        HTMLAnchorElement: { prototype: s.anchor.proto },
        Element: { prototype: s.elemProto },
        document: { readyState: "complete", querySelectorAll: () => [s.el, ge] },
        location: { href: LOC },
      };
      applyNavGuard(w, LOC, ENGINE);
      applyAnchorShim(w);
      expect(
        await poll(
          () => recs.length === 1 && recs[0].c1 && recs[0].c2 && recs[0].detached(),
          3000,
        ),
      ).toBe(true);
      
      expect(s.el.href).toBe(s.abs);
      expect(ge.getAttribute("href")).toBe(s.attr);
    },
    10000,
  );
});

describe("component getters and stringifier (#490)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it(
    "component reads agree with the virtual href once decoded; setters stay native",
    async () => {
      const store = new WeakMap<object, string>();
      const raw = (el: any) => store.get(el) ?? "";
      const proto: Record<string, any> = {
        setAttribute(this: any, n: string, v: string) {
          (this._attrs ?? (this._attrs = {}))[n] = v;
        },
        getAttribute(this: any, n: string) {
          return (this._attrs ?? {})[n] ?? null;
        },
        toString(this: any) {
          return raw(this);
        },
      };
      Object.defineProperty(proto, "href", {
        configurable: true,
        enumerable: true,
        get(this: any) {
          return store.get(this);
        },
        set(this: any, v: string) {
          store.set(this, v);
        },
      });
      for (const c of ["protocol", "host", "hostname", "port", "search", "hash"]) {
        Object.defineProperty(proto, c, {
          configurable: true,
          enumerable: true,
          get(this: any) {
            try {
              return (new URL(raw(this)) as any)[c];
            } catch {
              return "";
            }
          },
        });
      }
      
      Object.defineProperty(proto, "pathname", {
        configurable: true,
        enumerable: true,
        get(this: any) {
          try {
            return new URL(raw(this)).pathname;
          } catch {
            return "";
          }
        },
        set(this: any, v: string) {
          try {
            const u = new URL(raw(this));
            u.pathname = v;
            store.set(this, u.href);
          } catch {
            /* unparseable: no-op */
          }
        },
      });
      Object.defineProperty(proto, "origin", {
        configurable: true,
        enumerable: true,
        get(this: any) {
          try {
            return new URL(raw(this)).origin;
          } catch {
            return "";
          }
        },
      });

      const dest = "https://real2.site:8443/app/page?q=1#f";
      const attr = "/j/" + tok(dest);
      const abs = ENGINE + attr;
      const el = Object.create(proto);
      el.tagName = "A";
      store.set(el, abs);
      el._attrs = { href: attr };
      const elemProto = makeElemProto();
      const ports: any[] = [];
      vi.stubGlobal("navigator", {
        serviceWorker: {
          controller: { postMessage: (_m: any, tr: any[]) => ports.push(tr[0]) },
        },
      });
      const w: Record<string, any> = {
        HTMLAnchorElement: { prototype: proto },
        Element: { prototype: elemProto },
        document: { readyState: "complete", querySelectorAll: () => [el] },
        location: { href: LOC },
      };
      applyNavGuard(w, LOC, ENGINE);
      applyAnchorShim(w);
      
      expect(el.hostname).toBe("engine.host");
      expect(await poll(() => ports.length === 1, 3000)).toBe(true);
      ports[0].postMessage({ ok: true, dests: [dest, dest] });
      expect(await poll(() => el.href === dest, 3000)).toBe(true);
      /* every component now derives from the virtual href */
      expect(el.protocol).toBe("https:");
      expect(el.host).toBe("real2.site:8443");
      expect(el.hostname).toBe("real2.site");
      expect(el.port).toBe("8443");
      expect(el.pathname).toBe("/app/page");
      expect(el.search).toBe("?q=1");
      expect(el.hash).toBe("#f");
      expect(el.origin).toBe("https://real2.site:8443");
      expect(String(el)).toBe(dest);
      /* the component setter keeps the browser's own mutation */
      el.pathname = "/native-write";
      expect(raw(el)).toBe("https://engine.host/native-write");
    },
    10000,
  );
});
