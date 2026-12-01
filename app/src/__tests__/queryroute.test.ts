import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/* Injector phase 2 (query-shape committed routes, config-gated): with
   the host's queryRoutes opt-in, zl:navHandle mints the opaque
   initial-navigation token into the query string, so the committed
   URL is <real path>?<real query>&zlNavh=<token>. window.location is
   LegacyUnforgeable, so only the committed-URL shape fixes pathname
   reads; these tests pin the differential contract (the committed
   URL parses natively exactly like the destination), the fail-closed
   seams (garbage tokens, engine-path collisions), the sender gate,
   the config-gated mint, the vloc history virtualization and the
   fetch-handler navigation arms. */

const transportMock = vi.hoisted(() => ({
  calls: 0,
  urls: [] as string[],
  queue: [] as Response[],
  inits: [] as Array<{ method?: string; headers?: Headers; body?: unknown } | undefined>,
}));

vi.mock("../transport", () => ({
  currentEngine: () => "libcurl",
  wispTransport: {
    ready: async () => {},
    fetch: async (url: string, init?: { method?: string; headers?: Headers; body?: unknown }) => {
      transportMock.calls++;
      transportMock.urls.push(url);
      transportMock.inits.push(init ? { method: init.method, headers: init.headers, body: init.body } : undefined);
      const queued = transportMock.queue.shift();
      if (queued) return queued;
      return new Response("mock", { headers: { "content-type": "text/html" } });
    },
  },
}));

import { handleFetch, routeReady } from "../request";
import { dispatchCore, type ControlMessage } from "../control";
import {
  b64uDecode,
  b64uEncode,
  buildNavSetUrl,
  buildQueryHandleUrl,
  cleanCommitTail,
  decodeClientUrl,
  decodeCommittedHandle,
  decodeNavHandle,
  encodeDest,
  encodeNavHandle,
  decodeExpiredNavHandle,
  decodeQueryHandle,
  NAVH_TTL_MS,
  queryHandleToken,
  rawQueryParam,
  setRouteKey,
  setScheme,
} from "../codec";

/* Stored-handle transport (#714 run-25 conviction): behind the queryRoutes
   opt-in the mint returns the navset route /zlsw/navset?h=<token>&u=
   <b64u clean tail>, and the SW answers it with a 302 to the clean tail
   plus a nav-store record instead of a tokened URL. Decode a minted
   navset URL. */
function navsetTail(url: string, origin: string): { token: string; tail: string } | null {
  const u = new URL(url, origin);
  if (u.pathname !== "/zlsw/navset") return null;
  const h = rawQueryParam(u.search, "h");
  const ut = rawQueryParam(u.search, "u");
  if (!h || !ut) return null;
  const b = b64uDecode(ut);
  if (!b) return null;
  return { token: h, tail: new TextDecoder().decode(b) };
}

import { senderIsHostPage, senderIsProxiedPath } from "../cpgate";
import { navStoreReset } from "../navstore";
import { setQueryRoutes } from "../swstate";
import { applyVloc } from "../bootstrap/vloc";

const ORIGIN = "https://engine.example";
const KEY = b64uEncode(new Uint8Array(16).map((_, i) => i));

const mkEvent = (routeUrl: string, mode: string, destination: string, method = "GET") => {
  const armed: Promise<Response>[] = [];
  const ev = {
    request: {
      url: routeUrl,
      method,
      mode,
      destination,
      credentials: "same-origin",
      referrer: "",
      body: null,
      headers: new Headers(),
    },
    clientId: "c-1",
    resultingClientId: "c-1-new",
    respondWith: (p: Promise<Response>) => void armed.push(p),
    waitUntil: () => {},
  } as unknown as FetchEvent;
  return { ev, armed };
};

beforeEach(async () => {
  /* the module-eval routeRestore can replace the key set after this
     file first awaits (a fresh idb mints a new key), so let it settle
     BEFORE the key is set: the token must decode on every test. */
  await routeReady;
  setScheme("/j/");
  setRouteKey(KEY);
  setQueryRoutes(false);
  navStoreReset();
  transportMock.calls = 0;
  transportMock.urls = [];
  transportMock.inits = [];
  transportMock.queue = [];
  vi.stubGlobal("self", {
    location: { origin: ORIGIN },
    registration: { scope: ORIGIN + "/" },
    clients: { get: async () => null },
  });
  /* no cache storage: the cache-first lookup misses, the store warns once */
  vi.stubGlobal("caches", {
    open: async () => {
      throw new Error("no cache storage");
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("query-route codec (Injector phase 2)", () => {
  /* Differential corpus: plain, deep, query forms, percent-encoded
     params (byte fidelity vs URLSearchParams re-encoding), unicode
     paths, hashes. The hash rides the committed URL only; the decoded
     destination keeps none (matching buildNavHandleUrl). */
  const CORPUS = [
    ["https://search.brave.com/search?q=what+is+a+hurricane", "https://search.brave.com/search?q=what+is+a+hurricane"],
    ["https://example.com/", "https://example.com/"],
    ["https://example.com/a/b/c/deep/path/", "https://example.com/a/b/c/deep/path/"],
    ["https://example.com/p?a=1&b=two&c=", "https://example.com/p?a=1&b=two&c="],
    ["https://example.com/p?x=a%20b&y=%2Fslash", "https://example.com/p?x=a%20b&y=%2Fslash"],
    ["https://example.com/caf%C3%A9/stra%C3%9Fe?flt=1", "https://example.com/caf%C3%A9/stra%C3%9Fe?flt=1"],
    ["https://example.com/h#frag", "https://example.com/h"],
    ["https://example.com/p?q=1#f2", "https://example.com/p?q=1"],
  ] as const;

  it("the committed URL parses natively like the destination (differential)", () => {
    for (const [dest, expectedDest] of CORPUS) {
      const committed = buildQueryHandleUrl(dest)!;
      expect(committed).toBeTruthy();
      const cu = new URL(committed, ORIGIN);
      const du = new URL(dest);
      /* THE point of the shape: the native pathname read is the real
         destination path, with no shim in the path. */
      expect(cu.pathname).toBe(du.pathname);
      /* the search minus the token component is byte-identical to
         the destination search (raw strip, no re-encode) */
      const stripped = queryHandleToken(cu.search);
      expect(stripped).not.toBeNull();
      const cleaned = cu.search
        .replace(/^[?]/, "")
        .split("&")
        .filter((p) => !p.startsWith("zlNavh="))
        .join("&");
      expect(cleaned).toBe(du.search.replace(/^[?]/, ""));
      /* the hash rides the committed URL natively */
      expect(cu.hash).toBe(du.hash);
      /* decode round-trip: the token payload is the byte-exact
         network target (fragment-free); the page-visible read joins
         the committed fragment (#543) */
      expect(decodeQueryHandle(cu)?.destination).toBe(expectedDest);
      expect(decodeClientUrl(cu)).toBe(expectedDest + du.hash);
    }
  });

  it("an impostor zlNavh param stays page data; only the verified token strips", () => {
    const dest = "https://example.com/p?zlNavh=pagevalue&x=1";
    const committed = buildQueryHandleUrl(dest)!;
    const cu = new URL(committed, ORIGIN);
    expect(decodeQueryHandle(cu)?.destination).toBe(dest);
  });

  it("never decodes a route-shaped pathname: the path arm owns it (Google /zl/ 404 class)", () => {
    const committed = buildQueryHandleUrl("https://www.google.com/search?q=1")!;
    const token = queryHandleToken(new URL(committed, ORIGIN).search)!;
    /* a live, MAC-valid token copied by page JS onto engine-owned
       pathnames (subresource and navigation URLs the page builds) */
    const SHAPED = [
      "/j/" + "a".repeat(40),
      "/__zl_navh__/" + "a".repeat(40),
      "/__zl_prel__/x",
      "/__zl_nav__/x",
      "/wisp/endpoint",
      "/zl-ext/x",
      "/zl-cs/x",
      "/sw.js",
    ];
    for (const path of SHAPED) {
      expect(decodeQueryHandle(new URL(path + "?x=1&zlNavh=" + token, ORIGIN))).toBeNull();
    }
    /* the ordinary contract is unchanged on a page pathname */
    expect(decodeQueryHandle(new URL(committed, ORIGIN))?.destination).toBe(
      "https://www.google.com/search?q=1",
    );
  });

  it("fails closed on garbage, expired and empty tokens", () => {
    const garbage = new URL("/search?q=1&zlNavh=notatoken", ORIGIN);
    expect(queryHandleToken(garbage.search)).toBe("notatoken");
    expect(decodeQueryHandle(garbage)).toBeNull();
    /* not an engine path either: the shared client decode is null,
       never a guess */
    expect(decodeClientUrl(garbage)).toBeNull();

    const expired = buildQueryHandleUrl("https://example.com/e?k=1", -1)!;
    const expiredUrl = new URL(expired, ORIGIN);
    expect(decodeQueryHandle(expiredUrl)).toBeNull();
    expect(decodeClientUrl(expiredUrl)).toBeNull();
    /* the #385 recovery arm still sees the verified expiry */
    /* the query token's payload names the origin only; the committed
       path and query carry the real tail */
    expect(decodeExpiredNavHandle(queryHandleToken(expiredUrl.search)!)?.destination).toBe(
      "https://example.com",
    );

    expect(queryHandleToken("")).toBeNull();
    expect(queryHandleToken("?")).toBeNull();
  });

  it("refuses minting onto the engine's own path vocabulary", () => {
    expect(buildQueryHandleUrl("https://example.com/sw.js")).toBeNull();
    expect(buildQueryHandleUrl("https://example.com/index.html")).toBeNull();
    expect(buildQueryHandleUrl("https://example.com/j/abc")).toBeNull();
    expect(buildQueryHandleUrl("https://example.com/__zl_navh__/x")).toBeNull();
    expect(buildQueryHandleUrl("https://example.com/__zl_prel__/x")).toBeNull();
    expect(buildQueryHandleUrl("https://example.com/__zl_nav__/x")).toBeNull();
    expect(buildQueryHandleUrl("https://example.com/wisp/endpoint")).toBeNull();
    expect(buildQueryHandleUrl("https://example.com/zl-ext/x")).toBeNull();
    expect(buildQueryHandleUrl("https://example.com/zl-cs/x")).toBeNull();
    /* a plain site path still mints */
    expect(buildQueryHandleUrl("https://example.com/normal/path")).not.toBeNull();
  });
});

describe("sender gate (cpgate) query-shape arms", () => {
  it("classifies a query-shape sender as proxied, never host", () => {
    expect(senderIsProxiedPath("/whatever", "?zlNavh=anything")).toBe(true);
    expect(senderIsProxiedPath("/whatever", "")).toBe(false);
    expect(senderIsProxiedPath("/j/abc")).toBe(true);
    /* a host pathname with the token is NOT a host page: the engine
       never mints the param for host pages, so presence fails closed */
    expect(senderIsHostPage(ORIGIN + "/?zlNavh=t", ORIGIN)).toBe(false);
    expect(senderIsHostPage(ORIGIN + "/index.html?zlNavh=t", ORIGIN)).toBe(false);
    /* unchanged host classifications */
    expect(senderIsHostPage(ORIGIN + "/", ORIGIN)).toBe(true);
    expect(senderIsHostPage(ORIGIN + "/index.html", ORIGIN)).toBe(true);
  });
});

describe("config-gated mint (zl:config / zl:navHandle)", () => {
  const mkReplies = () => {
    const replies: unknown[] = [];
    return { replies, reply: (payload: unknown) => replies.push(payload) };
  };
  const mkMsgEvent = (sourceUrl: string, msg: ControlMessage) => {
    const ev = {
      data: msg,
      ports: [{ postMessage: () => {}, close: () => {} }],
      source: { url: sourceUrl, id: "c1" },
    } as unknown as ExtendableMessageEvent;
    return ev;
  };
  const ctx = (ev: ExtendableMessageEvent, reply: (p: unknown) => void) => ({
    e: ev,
    reply,
    port: { postMessage: () => {}, close: () => {} },
    persistRoute: async () => {},
  });

  it("mints the query shape only behind the queryRoutes opt-in", async () => {
    const before = mkReplies();
    await dispatchCore(
      { type: "zl:navHandle", dest: "https://s.example/page?q=1" } as unknown as ControlMessage,
      ctx(mkMsgEvent(ORIGIN + "/", { type: "zl:navHandle" } as unknown as ControlMessage), before.reply),
    );
    /* default OFF: the NAVH form */
    expect((before.replies[0] as { url: string }).url.startsWith("/__zl_navh__/")).toBe(true);

    const cfg = mkReplies();
    await dispatchCore(
      { type: "zl:config", prefix: "/j/", queryRoutes: true } as unknown as ControlMessage,
      ctx(mkMsgEvent(ORIGIN + "/", { type: "zl:config" } as unknown as ControlMessage), cfg.reply),
    );
    expect((cfg.replies[0] as { ok: boolean; queryRoutes?: boolean }).queryRoutes).toBe(true);

    const after = mkReplies();
    await dispatchCore(
      { type: "zl:navHandle", dest: "https://s.example/page?q=1" } as unknown as ControlMessage,
      ctx(mkMsgEvent(ORIGIN + "/", { type: "zl:navHandle" } as unknown as ControlMessage), after.reply),
    );
    const url = (after.replies[0] as { url: string }).url;
    /* cookie transport: the navset mint route, token in h, clean tail
       (no token in the committed URL) in u */
    const ns = navsetTail(url, ORIGIN);
    expect(ns).not.toBeNull();
    expect(decodeNavHandle(ns!.token)).toBe("https://s.example");
    expect(ns!.tail).toBe("/page?q=1");

    /* zl:ping echoes the live opt-in */
    const ping = mkReplies();
    await dispatchCore(
      { type: "zl:ping" } as unknown as ControlMessage,
      ctx(mkMsgEvent(ORIGIN + "/", { type: "zl:ping" } as unknown as ControlMessage), ping.reply),
    );
    expect((ping.replies[0] as { queryRoutes?: boolean }).queryRoutes).toBe(true);
    /* imageLazy parity with the zl:config ack (the LB debug readout
       reads ping). */
    expect((ping.replies[0] as { imageLazy?: boolean }).imageLazy).toBe(true);
  });

  it("falls back to the NAVH form when the query mint refuses an engine path", async () => {
    const replies = mkReplies();
    await dispatchCore(
      { type: "zl:config", prefix: "/j/", queryRoutes: true } as unknown as ControlMessage,
      ctx(mkMsgEvent(ORIGIN + "/", { type: "zl:config" } as unknown as ControlMessage), replies.reply),
    );
    const nav = mkReplies();
    await dispatchCore(
      { type: "zl:navHandle", dest: "https://s.example/sw.js" } as unknown as ControlMessage,
      ctx(mkMsgEvent(ORIGIN + "/", { type: "zl:navHandle" } as unknown as ControlMessage), nav.reply),
    );
    expect((nav.replies[0] as { url: string }).url.startsWith("/__zl_navh__/")).toBe(true);
  });

  /* #511 absolute-write seam: the same opt-in gates zl:mint, the verb
     the bootstrap nav guard uses for absolute location/href writes. A
     pathname-routed SPA (Blooket /:gameId/play/:playerId) commits the
     minted route as its location; the query shape keeps
     location.pathname the real path, the path form left it opaque
     (/zl/<keyed>) and the SPA fell into its catch-all. */
  it("mints the query shape only behind the queryRoutes opt-in (zl:mint)", async () => {
    const before = mkReplies();
    await dispatchCore(
      { type: "zl:mint", nav: true, dest: "https://b.example/6ae3/play/42" } as unknown as ControlMessage,
      ctx(mkMsgEvent(ORIGIN + "/", { type: "zl:mint" } as unknown as ControlMessage), before.reply),
    );
    /* default OFF: the path-form scheme route */
    expect((before.replies[0] as { route: string }).route.startsWith("/j/")).toBe(true);

    const cfg = mkReplies();
    await dispatchCore(
      { type: "zl:config", prefix: "/j/", queryRoutes: true } as unknown as ControlMessage,
      ctx(mkMsgEvent(ORIGIN + "/", { type: "zl:config" } as unknown as ControlMessage), cfg.reply),
    );

    const after = mkReplies();
    await dispatchCore(
      { type: "zl:mint", nav: true, dest: "https://b.example/6ae3/play/42" } as unknown as ControlMessage,
      ctx(mkMsgEvent(ORIGIN + "/", { type: "zl:mint" } as unknown as ControlMessage), after.reply),
    );
    const route = (after.replies[0] as { route: string }).route;
    const ns = navsetTail(route, ORIGIN);
    expect(ns).not.toBeNull();
    expect(decodeNavHandle(ns!.token)).toBe("https://b.example");
    expect(ns!.tail).toBe("/6ae3/play/42");
  });

  it("keeps the re-emission mint path-formed behind the queryRoutes opt-in (zl:mint)", async () => {
    const cfg = mkReplies();
    await dispatchCore(
      { type: "zl:config", prefix: "/j/", queryRoutes: true } as unknown as ControlMessage,
      ctx(mkMsgEvent(ORIGIN + "/", { type: "zl:config" } as unknown as ControlMessage), cfg.reply),
    );
    const re = mkReplies();
    await dispatchCore(
      { type: "zl:mint", dest: "https://b.example/6ae3/play/42" } as unknown as ControlMessage,
      ctx(mkMsgEvent(ORIGIN + "/", { type: "zl:mint" } as unknown as ControlMessage), re.reply),
    );
    /* a nav-less mint feeds fetch/beacon/XHR re-emission: the opaque
       path form keeps the real path and query out of the browser-
       visible request records, so queryRoutes must not reshape it */
    expect((re.replies[0] as { route: string }).route.startsWith("/j/")).toBe(true);
  });

  it("keeps the fragment off the handle token and the network target; the read joins it (#543)", async () => {
    const cfg = mkReplies();
    await dispatchCore(
      { type: "zl:config", prefix: "/j/", queryRoutes: true } as unknown as ControlMessage,
      ctx(mkMsgEvent(ORIGIN + "/", { type: "zl:config" } as unknown as ControlMessage), cfg.reply),
    );
    const frag = mkReplies();
    await dispatchCore(
      { type: "zl:mint", nav: true, dest: "https://b.example/p?a=1#f2" } as unknown as ControlMessage,
      ctx(mkMsgEvent(ORIGIN + "/", { type: "zl:mint" } as unknown as ControlMessage), frag.reply),
    );
    const route = (frag.replies[0] as { route: string }).route;
    /* the fragment rides inside the navset tail (u), never as a token */
    const ns = navsetTail(route, ORIGIN);
    expect(ns).not.toBeNull();
    expect(decodeNavHandle(ns!.token)).toBe("https://b.example");
    expect(ns!.tail).toBe("/p?a=1#f2");
  });

  it("falls back to the path-form route when the query mint refuses an engine path (zl:mint)", async () => {
    const cfg = mkReplies();
    await dispatchCore(
      { type: "zl:config", prefix: "/j/", queryRoutes: true } as unknown as ControlMessage,
      ctx(mkMsgEvent(ORIGIN + "/", { type: "zl:config" } as unknown as ControlMessage), cfg.reply),
    );
    const nav = mkReplies();
    await dispatchCore(
      { type: "zl:mint", nav: true, dest: "https://s.example/sw.js" } as unknown as ControlMessage,
      ctx(mkMsgEvent(ORIGIN + "/", { type: "zl:mint" } as unknown as ControlMessage), nav.reply),
    );
    expect((nav.replies[0] as { route: string }).route.startsWith("/j/")).toBe(true);
  });
});

describe("query-route navigation (handleFetch arms)", () => {
  it("serves the destination for a live query route (query kept, token never upstream)", async () => {
    const committed = buildQueryHandleUrl("https://www.google.com/search?q=what+is+a+hurricane")!;
    transportMock.queue = [new Response("ok", { headers: { "content-type": "text/plain" } })];
    const { ev, armed } = mkEvent(ORIGIN + committed, "navigate", "document");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(transportMock.urls[0]).toBe("https://www.google.com/search?q=what+is+a+hurricane");
  });

  it("re-mints an expired query handle on a GET navigation (#385 mirror)", async () => {
    const expired = buildQueryHandleUrl("https://www.google.com/search?q=sei", -1)!;
    const { ev, armed } = mkEvent(ORIGIN + expired, "navigate", "document");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(302);
    const loc = served.headers.get("location")!;
    /* cookie transport: the re-mint 302s to the navset route; the origin
       server lands the clean tail + HttpOnly cookie on the next hop */
    const ns = navsetTail(loc, ORIGIN);
    expect(ns).not.toBeNull();
    expect(decodeNavHandle(ns!.token)).toBe("https://www.google.com");
    expect(ns!.tail).toBe("/search?q=sei");
    /* nothing went upstream on the expired request itself */
    expect(transportMock.calls).toBe(0);
  });

  it("escapes a leading // run at mint and restores it on decode (#410)", () => {
    const minted = buildQueryHandleUrl("https://host.tld//p?q=1")!;
    expect(minted.startsWith("/%2Fp?q=1&zlNavh=")).toBe(true);
    const dec = decodeQueryHandle(new URL(minted, ORIGIN))!;
    expect(dec.destination).toBe("https://host.tld//p?q=1");
    expect(decodeClientUrl(new URL(minted, ORIGIN))).toBe("https://host.tld//p?q=1");
  });

  it("re-mints an expired query handle with the // run restored and re-escaped (#410)", async () => {
    const expired = buildQueryHandleUrl("https://host.tld//p?q=1", -1)!;
    const { ev, armed } = mkEvent(ORIGIN + expired, "navigate", "document");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(302);
    const loc = served.headers.get("location")!;
    const ns = navsetTail(loc, ORIGIN);
    expect(ns).not.toBeNull();
    expect(decodeNavHandle(ns!.token)).toBe("https://host.tld");
    expect(ns!.tail).toBe("/%2Fp?q=1");
    expect(transportMock.calls).toBe(0);
  });

  it("a keyed engine route with a copied zlNavh param serves the keyed destination (Google /zl/ 404)", async () => {
    /* the page was committed query-shape, so its JS copies the
       live zlNavh onto every URL it builds - including keyed
       in-page routes. The path arm must own the request. */
    const committed = buildQueryHandleUrl("https://www.google.com/search?q=1")!;
    const token = queryHandleToken(new URL(committed, ORIGIN).search)!;
    const keyed = encodeDest("https://www.google.com/gen_204?atyp=i&zx=1");
    transportMock.queue = [new Response("ok", { headers: { "content-type": "text/plain" } })];
    const { ev, armed } = mkEvent(
      ORIGIN + keyed + "?zx=2&zlNavh=" + token,
      "no-cors",
      "empty",
    );
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(transportMock.urls[0].startsWith("https://www.google.com/gen_204")).toBe(true);
    expect(transportMock.urls[0].includes("/j/")).toBe(false);
  });

  it("a garbage token does not shadow the honest route strand", async () => {
    const { ev, armed } = mkEvent(ORIGIN + "/j/" + "a".repeat(40) + "?zlNavh=zzz", "navigate", "document");
    handleFetch(ev);
    const served = await armed[0]!;
    /* the ordinary chain keeps the engine-route verdict: a garbage
       param never widens or strands the route classification */
    expect(served.status).toBe(404);
  });
});

describe("vloc query-shape history virtualization", () => {
  function makeWin(href: string) {
    const state = { href };
    const u = () => new URL(state.href);
    const nat = {
      get href() {
        return state.href;
      },
      get hash() {
        return u().hash;
      },
      set hash(v: string) {
        const n = u();
        n.hash = v;
        state.href = n.href;
      },
      get origin() {
        return u().origin;
      },
      assign(x: string) {
        state.href = new URL(x, state.href).href;
      },
      replace(x: string) {
        state.href = new URL(x, state.href).href;
      },
      reload() {},
    };
    const hist = {
      pushState(_s: unknown, _t: string, x?: string | null) {
        if (x != null) state.href = new URL(x, state.href).href;
      },
      replaceState(_s: unknown, _t: string, x?: string | null) {
        if (x != null) state.href = new URL(x, state.href).href;
      },
    };
    const w: Record<string, unknown> = { location: nat, history: hist, addEventListener: () => {} };
    return w;
  }

  it("serves the real path and query from the native URL", () => {
    const w = makeWin(ORIGIN + "/ask?q=hi&zlNavh=tok123");
    applyVloc(w, undefined);
    const zl = w.__zl as { pathname: string; search: string; href: string };
    expect(zl.pathname).toBe("/ask");
    expect(zl.search).toBe("?q=hi");
    expect(zl.href).toBe(ORIGIN + "/ask?q=hi");
  });

  it("pushState commits the real path natively and keeps the token", () => {
    const w = makeWin(ORIGIN + "/ask?q=hi&zlNavh=tok123");
    applyVloc(w, undefined);
    (w.history as { pushState: (s: unknown, t: string, u?: string | null) => void }).pushState(
      null,
      "",
      "/conv/42?x=1",
    );
    const href = (w.location as { href: string }).href;
    expect(href).toBe(ORIGIN + "/conv/42?x=1&zlNavh=tok123");
    /* native fidelity: the committed pathname IS the real path */
    expect(new URL(href).pathname).toBe("/conv/42");
    const zl = w.__zl as { search: string };
    expect(zl.search).toBe("?x=1");
  });

  it("installs for a root query page (entry length 1)", () => {
    const w = makeWin(ORIGIN + "/?zlNavh=tok123");
    applyVloc(w, undefined);
    expect((w.__zl as { pathname: string }).pathname).toBe("/");
  });
});

describe("stored-handle transport (#714 run-25 conviction, #728 residual)", () => {
  it("the navset mint route is answered by the SW itself: 302 to the clean tail, no passthrough", async () => {
    const ns = buildNavSetUrl("https://s.example/page?q=1")!;
    const { ev, armed } = mkEvent(ORIGIN + ns.url, "navigate", "document");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(302);
    expect(served.headers.get("location")).toBe("/page?q=1");
    expect(transportMock.calls).toBe(0);
  });

  it("the navset route fails closed on a forged handle token", async () => {
    const tail = b64uEncode(new TextEncoder().encode("/page?q=1"));
    const { ev, armed } = mkEvent(ORIGIN + "/zlsw/navset?h=forgedtoken&u=" + tail, "navigate", "document");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(404);
    expect(transportMock.calls).toBe(0);
  });

  it("a clean committed URL serves through the nav store, keyed by client", async () => {
    const ns = buildNavSetUrl("https://s.example/storepage?q=1")!;
    const first = mkEvent(ORIGIN + ns.url, "navigate", "document");
    handleFetch(first.ev);
    await first.armed[0]!;
    transportMock.queue = [new Response("ok", { headers: { "content-type": "text/plain" } })];
    const { ev, armed } = mkEvent(ORIGIN + "/storepage?q=1", "navigate", "document");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(transportMock.urls[0]).toBe("https://s.example/storepage?q=1");
  });

  it("a fresh client (deep link) resolves via the global path key", async () => {
    const ns = buildNavSetUrl("https://s.example/deep?q=2")!;
    const first = mkEvent(ORIGIN + ns.url, "navigate", "document");
    handleFetch(first.ev);
    await first.armed[0]!;
    transportMock.queue = [new Response("ok", { headers: { "content-type": "text/plain" } })];
    /* a brand-new page: different clientId, no context - the global
       path record still resolves the clean URL */
    const ev2 = {
      request: { url: ORIGIN + "/deep?q=2", method: "GET", mode: "navigate", destination: "document", credentials: "same-origin", referrer: "", body: null, headers: new Headers() },
      clientId: "c-999",
      resultingClientId: "c-999-new",
      respondWith: (p: Promise<Response>) => void armed2.push(p),
      waitUntil: () => {},
    } as unknown as FetchEvent;
    const armed2: Promise<Response>[] = [];
    handleFetch(ev2);
    const served = await armed2[0]!;
    expect(served.status).toBe(200);
    expect(transportMock.urls[0]).toBe("https://s.example/deep?q=2");
  });

  it("an ambiguous global path (two origins, same engine path) fails closed for fresh clients", async () => {
    const nsA = buildNavSetUrl("https://a.example/same")!;
    const a = mkEvent(ORIGIN + nsA.url, "navigate", "document");
    handleFetch(a.ev);
    await a.armed[0]!;
    const nsB = buildNavSetUrl("https://b.example/same")!;
    const b = mkEvent(ORIGIN + nsB.url, "navigate", "document");
    handleFetch(b.ev);
    await b.armed[0]!;
    transportMock.calls = 0;
    const ev2 = {
      request: { url: ORIGIN + "/same", method: "GET", mode: "navigate", destination: "document", credentials: "same-origin", referrer: "", body: null, headers: new Headers() },
      clientId: "c-777",
      resultingClientId: "c-777-new",
      respondWith: (p: Promise<Response>) => void armed2.push(p),
      waitUntil: () => {},
    } as unknown as FetchEvent;
    const armed2: Promise<Response>[] = [];
    handleFetch(ev2);
    await armed2[0]!;
    expect(transportMock.calls).toBe(0);
  });

  it("a clean URL without a stored handle is not a proxied serve", async () => {
    const { ev, armed } = mkEvent(ORIGIN + "/nostore?q=1", "navigate", "document");
    handleFetch(ev);
    await armed[0]!;
    expect(transportMock.calls).toBe(0);
  });

  it("codec: cleanCommitTail strips engine tokens; decodeCommittedHandle fail-closes", () => {
    const live = buildQueryHandleUrl("https://s.example/p?a=1")!;
    const tok = queryHandleToken(new URL(live, ORIGIN).search)!;
    /* a destination that rode through a decode carries the old token;
       the clean tail strips it */
    const dest = "https://s.example/p?a=1&zlNavh=" + tok;
    expect(cleanCommitTail(dest)).toBe("/p?a=1");
    const good = encodeNavHandle("https://s.example", NAVH_TTL_MS);
    const u = new URL(ORIGIN + "/p?a=1");
    expect(decodeCommittedHandle(u, good!)?.destination).toBe("https://s.example/p?a=1");
    expect(decodeCommittedHandle(u, "garbage")).toBeNull();
    /* an expired stored token does not serve (committed decode live-only) */
    const exp = encodeNavHandle("https://s.example", -1)!;
    expect(decodeCommittedHandle(u, exp)).toBeNull();
    expect(decodeCommittedHandle(u, exp, { expired: true })?.destination).toBe("https://s.example/p?a=1");
  });
});
