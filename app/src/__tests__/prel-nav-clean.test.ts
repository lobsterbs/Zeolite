import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/* URL fidelity for prel navigations (the Google sei reload class):
   a GET navigation that arrives on a __zl_prel__ tail under a NAVH
   parent decodes correctly, but the document would park on the
   opaque prel pathname with its query folded inside it, invisible
   to location.search, so session-refresh flows that reload once in
   a real browser re-trigger through the engine and the SPA state
   breaks. The SW answers the prel navigation with one same-origin
   302 to the visible handle form (token + real path + real query),
   the same shape the initial navigation minted (#144). */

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
      return new Response("mock", { headers: { "content-type": "text/plain" } });
    },
  },
}));

import { handleFetch, navhCleanFromPrel, routeReady } from "../request";
import { b64uDecode, b64uEncode, buildNavHandleUrl, decodeClientUrl, encodeDestLegacy, encodeNavHandle, setRouteKey, setScheme } from "../codec";
import { navPut, navStoreReset } from "../navstore";
import { realmOriginFor, realmOriginReset, setQueryRoutes } from "../swstate";

const ORIGIN = "https://engine.example";
const KEY = b64uEncode(new Uint8Array(16).map((_, i) => i));
const DEST = "https://www.google.com/search?q=what+is+a+hurricane";
const SEI_DEST = "https://www.google.com/search?q=what+is+a+hurricane&sei=SEI1";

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
     BEFORE the key is set: the NAVH token must decode on every test. */
  await routeReady;
  setScheme("/j/");
  setRouteKey(KEY);
  /* NAVH-path-form suite: the injector default is on, these tests
     pin the arm they assert; the query shape has its own describe. */
  setQueryRoutes(false);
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

describe("prel navigation redirect to the visible handle form", () => {
  it("redirects a GET navigation on a NAVH-parent prel tail (Google sei reload shape)", async () => {
    const base = buildNavHandleUrl(DEST)!;
    const parent = new URL(base, ORIGIN).pathname;
    const prel = parent + "/__zl_prel__/" + encodeURIComponent("/search?q=what+is+a+hurricane&sei=SEI1");
    const { ev, armed } = mkEvent(ORIGIN + prel, "navigate", "document");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(302);
    const loc = served.headers.get("location")!;
    /* #385: the clean form re-mints, so the token segment is fresh
       while the visible path and query stay identical */
    expect(loc.startsWith("/__zl_navh__/")).toBe(true);
    expect(loc.endsWith("/search?q=what+is+a+hurricane&sei=SEI1")).toBe(true);
    expect(loc.split("/")[2]).not.toBe(parent.split("/")[2]);
    /* the clean form decodes back to the exact same destination */
    expect(decodeClientUrl(new URL(loc, ORIGIN))).toBe(SEI_DEST);
    /* nothing went upstream on the prel request itself */
    expect(transportMock.calls).toBe(0);
  });

  it("keeps the prel decode for fetches (no redirect)", async () => {
    const base = buildNavHandleUrl(DEST)!;
    const parent = new URL(base, ORIGIN).pathname;
    const prel = parent + "/__zl_prel__/" + encodeURIComponent("/search?q=what+is+a+hurricane&sei=SEI1");
    transportMock.queue = [new Response("ok", { headers: { "content-type": "text/plain" } })];
    const { ev, armed } = mkEvent(ORIGIN + prel, "cors", "script");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(transportMock.urls[0]).toBe(SEI_DEST);
  });

  it("keeps the prel decode for POST navigations (a redirect would strip the body)", async () => {
    const base = buildNavHandleUrl(DEST)!;
    const parent = new URL(base, ORIGIN).pathname;
    const prel = parent + "/__zl_prel__/" + encodeURIComponent("/search?q=what+is+a+hurricane&sei=SEI1");
    transportMock.queue = [new Response("ok", { headers: { "content-type": "text/plain" } })];
    const { ev, armed } = mkEvent(ORIGIN + prel, "navigate", "document", "POST");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(transportMock.urls[0]).toBe(SEI_DEST);
  });

  it("redirects a non-NAVH-parent prel navigation to a fresh handle (#383)", async () => {
    const scheme = encodeDestLegacy("https://site.example/dir/page");
    const prel = scheme + "/__zl_prel__/" + encodeURIComponent("/x?y=1");
    const { ev, armed } = mkEvent(ORIGIN + prel, "navigate", "document");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(302);
    const loc = served.headers.get("location")!;
    expect(loc.startsWith("/__zl_navh__/")).toBe(true);
    expect(decodeClientUrl(new URL(loc, ORIGIN))).toBe("https://site.example/x?y=1");
    expect(transportMock.calls).toBe(0);
  });

  it("keeps a destination fragment on the clean form (#543)", () => {
    const clean = navhCleanFromPrel("/__zl_navh__/tok/x/__zl_prel__/%2Fx", "https://example.com/x#sec");
    expect(clean).not.toBeNull();
    expect(clean!.endsWith("/x#sec")).toBe(true);
  });

  it("escapes surplus leading slashes in the clean form and round-trips them (#202)", () => {
    const base = buildNavHandleUrl("https://www.google.com/dir/page")!;
    const parent = new URL(base, ORIGIN).pathname;
    const clean = navhCleanFromPrel(
      parent + "/__zl_prel__/" + encodeURIComponent("//b?c=1"),
      "https://www.google.com//b?c=1",
    );
    /* #385: the token is re-minted; the visible form stays identical */
    expect(clean!.endsWith("/%2Fb?c=1")).toBe(true);
    expect(clean!.split("/")[2]).not.toBe(parent.split("/")[2]);
    expect(decodeClientUrl(new URL(clean!, ORIGIN))).toBe("https://www.google.com//b?c=1");
  });

  it("mints a fresh handle for a non-NAVH parent (#383); an unparsable destination still fails closed", () => {
    const clean = navhCleanFromPrel("/not-a-route/__zl_prel__/%2Fx", "https://example.com/x");
    expect(clean).not.toBeNull();
    expect(clean!.startsWith("/__zl_navh__/")).toBe(true);
    expect(decodeClientUrl(new URL(clean!, ORIGIN))).toBe("https://example.com/x");
    expect(navhCleanFromPrel("/__zl_navh__/tok/search/__zl_prel__/%2Fx", "::not a url")).toBeNull();
  });
});

describe("expired navigation handle re-mint (#385)", () => {
  it("redirects a GET navigation on an expired handle to a fresh handle", async () => {
    const expired = buildNavHandleUrl(DEST, -60_000)!;
    const parent = new URL(expired, ORIGIN).pathname;
    const { ev, armed } = mkEvent(
      ORIGIN + parent + "?q=what+is+a+hurricane",
      "navigate",
      "document",
    );
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(302);
    const loc = served.headers.get("location")!;
    /* the fresh location decodes back to the exact destination */
    expect(decodeClientUrl(new URL(loc, ORIGIN))).toBe(DEST);
    expect(loc.split("/")[2]).not.toBe(parent.split("/")[2]);
    expect(transportMock.calls).toBe(0);
  });

  it("fails closed for a tampered token (MAC does not verify, no re-mint)", async () => {
    const expired = buildNavHandleUrl(DEST, -60_000)!;
    const parts = new URL(expired, ORIGIN).pathname.split("/");
    const tok = parts[2]!;
    parts[2] = tok.slice(0, -1) + (tok.endsWith("A") ? "B" : "A");
    const { ev, armed } = mkEvent(ORIGIN + parts.join("/") + "?q=x", "navigate", "document");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(404);
    expect(transportMock.calls).toBe(0);
  });

  it("keeps the expiry for fetches on an expired handle (no re-mint)", async () => {
    const expired = buildNavHandleUrl(DEST, -60_000)!;
    const parent = new URL(expired, ORIGIN).pathname;
    const { ev, armed } = mkEvent(ORIGIN + parent, "cors", "empty");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(404);
    expect(transportMock.calls).toBe(0);
  });
});

describe("queryRoutes clean form (Injector phase 2)", () => {
  beforeEach(() => {
    setQueryRoutes(false);
  });

  it("mints the navset route when queryRoutes is on (stored-handle transport)", () => {
    setQueryRoutes(true);
    const base = buildNavHandleUrl(DEST)!;
    const parent = new URL(base, ORIGIN).pathname;
    const clean = navhCleanFromPrel(
      parent + "/__zl_prel__/" + encodeURIComponent("/search?q=what+is+a+hurricane&sei=SEI1"),
      SEI_DEST,
    );
    expect(clean).not.toBeNull();
    expect(clean!.startsWith("/zlsw/navset?h=")).toBe(true);
    expect(clean!.includes("zlNavh=")).toBe(false);
    expect(clean!.includes("/__zl_navh__/")).toBe(false);
    /* the navset tail carries the clean committed path inside u */
    const ns = new URL(clean!, ORIGIN);
    const tailBytes = b64uDecode(ns.searchParams.get("u") || "");
    const tail = tailBytes ? new TextDecoder().decode(tailBytes) : null;
    expect(tail).toBe("/search?q=what+is+a+hurricane&sei=SEI1");
  });

  it("falls back to the NAVH path form on an engine-internal collision", () => {
    setQueryRoutes(true);
    const base = buildNavHandleUrl("https://www.google.com/")!;
    const parent = new URL(base, ORIGIN).pathname;
    const dest = "https://www.google.com/__zl_navh__/thing?q=1";
    const clean = navhCleanFromPrel(
      parent + "/__zl_prel__/" + encodeURIComponent("/__zl_navh__/thing?q=1"),
      dest,
    );
    expect(clean).not.toBeNull();
    expect(clean!.startsWith("/__zl_navh__/")).toBe(true);
    expect(clean!.includes("zlNavh=")).toBe(false);
    expect(decodeClientUrl(new URL(clean!, ORIGIN))).toBe(dest);
  });

  it("keeps the NAVH path form when queryRoutes is off", () => {
    const base = buildNavHandleUrl(DEST)!;
    const parent = new URL(base, ORIGIN).pathname;
    const clean = navhCleanFromPrel(
      parent + "/__zl_prel__/" + encodeURIComponent("/search?q=what+is+a+hurricane&sei=SEI1"),
      SEI_DEST,
    );
    expect(clean).not.toBeNull();
    expect(clean!.startsWith("/__zl_navh__/")).toBe(true);
    expect(clean!.includes("zlNavh=")).toBe(false);
  });
});

/* #708 sentinel class: the runtime iframe-src guard re-emits a
   root-relative input as <pane path>/__zl_prel__/<encoded>. When the
   pane committed on the stored-handle CLEAN form (queryRoutes), the
   parent path carries no token in its search, the requesting frame is
   a brand-new client with no virtual context, and the prel used to
   die at "zeolite: bad route" - the live run-19-32 strand
   /v3/signin/identifier/__zl_prel__/%2F_%2Fbscframe that left the
   /_/bscframe BotGuard sentinel unserved. The nav store holds the
   parent's MAC-verified handle; the decode recovers the origin and
   the tail resolves against it. */
describe("stored-handle bare-path commit records the realm origin (#708 vo lane)", () => {
  beforeEach(() => {
    setQueryRoutes(true);
    navStoreReset();
    realmOriginReset();
  });
  afterEach(() => {
    realmOriginReset();
  });

  it("records the origin for the committed client when the seam serves a bare path (pin-247 sentinel shape)", async () => {
    /* the navset 302 chain wrote the records for both clients */
    const token = encodeNavHandle("https://accounts.google.com")!;
    for (const cid of ["frame-1", "frame-1-new"]) {
      navPut(cid, new URL(ORIGIN + "/_/bscframe"), {
        token,
        exp: Date.now() + 60_000,
        origin: "https://accounts.google.com",
        at: Date.now(),
      });
    }
    const armed: Promise<Response>[] = [];
    const ev = {
      request: {
        url: ORIGIN + "/_/bscframe",
        method: "GET",
        mode: "navigate",
        destination: "iframe",
        credentials: "same-origin",
        referrer: ORIGIN + "/v3/signin/identifier?continue=x",
        body: null,
        headers: new Headers(),
      },
      clientId: "frame-1",
      resultingClientId: "frame-1-new",
      respondWith: (p: Promise<Response>) => void armed.push(p),
      waitUntil: () => {},
    } as unknown as FetchEvent;
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    /* the vo reply lane: senderOrigin fails on the clean path, the
       realm record answers accounts.google.com */
    expect(realmOriginFor("frame-1-new")).toBe("https://accounts.google.com");
  });

  it("does not record for a decodable commit (senderOrigin already answers)", async () => {
    setQueryRoutes(false);
    const base = buildNavHandleUrl(DEST)!;
    const parent = new URL(base, ORIGIN).pathname;
    transportMock.queue = [new Response("ok", { headers: { "content-type": "text/plain" } })];
    const armed: Promise<Response>[] = [];
    const ev = {
      request: {
        url: ORIGIN + parent,
        method: "GET",
        mode: "navigate",
        destination: "iframe",
        credentials: "same-origin",
        referrer: "",
        body: null,
        headers: new Headers(),
      },
      clientId: "frame-2",
      resultingClientId: "frame-2-new",
      respondWith: (p: Promise<Response>) => void armed.push(p),
      waitUntil: () => {},
    } as unknown as FetchEvent;
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(realmOriginFor("frame-2-new")).toBe(null);
  });
});

describe("prel under a clean stored-handle parent (nav-store fallback, #708)", () => {
  const PARENT_DEST = "https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Faccounts.google.com%2F";
  const PARENT_CLEAN = "/v3/signin/identifier?continue=https%3A%2F%2Faccounts.google.com%2F";
  const TAIL = encodeURIComponent("/_/bscframe");

  const mkNavEvent = (url: string, mode: string, destination: string, referrer: string, method = "GET") => {
    const armed: Promise<Response>[] = [];
    const ev = {
      request: {
        url,
        method,
        mode,
        destination,
        credentials: "same-origin",
        referrer,
        body: null,
        headers: new Headers(),
      },
      clientId: "frame-1",
      resultingClientId: "frame-1-new",
      respondWith: (p: Promise<Response>) => void armed.push(p),
      waitUntil: () => {},
    } as unknown as FetchEvent;
    return { ev, armed };
  };

  beforeEach(() => {
    setQueryRoutes(true);
    navStoreReset();
  });

  it("resolves a bscframe-shaped prel against the pane's stored handle (was: 404 bad route)", async () => {
    const token = encodeNavHandle(PARENT_DEST)!;
    expect(token).not.toBeNull();
    navPut("pane-1", new URL(ORIGIN + PARENT_CLEAN), {
      token,
      exp: Date.now() + 60_000,
      origin: "https://accounts.google.com",
      at: Date.now(),
    });
    /* the frame's client id is NOT the minting client: the global
       path key (with the referrer's own search) serves it */
    const { ev, armed } = mkNavEvent(
      ORIGIN + "/v3/signin/identifier/__zl_prel__/" + TAIL,
      "navigate",
      "iframe",
      ORIGIN + PARENT_CLEAN,
    );
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(302);
    const loc = served.headers.get("location")!;
    /* queryRoutes on: the visible form is the navset route; its u
       param carries the b64u clean committed path */
    const lu = new URL(loc, ORIGIN);
    expect(lu.pathname).toBe("/zlsw/navset");
    const tail = new TextDecoder().decode(b64uDecode(lu.searchParams.get("u") || "") || new Uint8Array());
    expect(tail).toBe("/_/bscframe");
    expect(transportMock.calls).toBe(0);
  });

  it("keeps the prel decode for non-navigation fetches through the store", async () => {
    const token = encodeNavHandle(PARENT_DEST)!;
    navPut("pane-1", new URL(ORIGIN + PARENT_CLEAN), {
      token,
      exp: Date.now() + 60_000,
      origin: "https://accounts.google.com",
      at: Date.now(),
    });
    transportMock.queue = [new Response("ok", { headers: { "content-type": "text/plain" } })];
    const { ev, armed } = mkNavEvent(
      ORIGIN + "/v3/signin/identifier/__zl_prel__/" + TAIL,
      "cors",
      "iframe",
      ORIGIN + PARENT_CLEAN,
    );
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(transportMock.urls[0]).toBe("https://accounts.google.com/_/bscframe");
  });

  it("fails closed on a tampered store token (MAC does not verify)", async () => {
    const token = encodeNavHandle(PARENT_DEST)!;
    navPut("pane-1", new URL(ORIGIN + PARENT_CLEAN), {
      token: token.slice(0, -1) + (token.endsWith("A") ? "B" : "A"),
      exp: Date.now() + 60_000,
      origin: "https://accounts.google.com",
      at: Date.now(),
    });
    const { ev, armed } = mkNavEvent(
      ORIGIN + "/v3/signin/identifier/__zl_prel__/" + TAIL,
      "navigate",
      "iframe",
      ORIGIN + PARENT_CLEAN,
    );
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(404);
    expect(transportMock.calls).toBe(0);
  });

  it("keeps the 404 when no store record exists (no widening)", async () => {
    const { ev, armed } = mkNavEvent(
      ORIGIN + "/v3/signin/identifier/__zl_prel__/" + TAIL,
      "navigate",
      "iframe",
      ORIGIN + PARENT_CLEAN,
    );
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(404);
    expect(transportMock.calls).toBe(0);
  });
});

/* The live run-21-39 shape (pin 246): the pane's record is keyed with
   its full committed search (?continue=...&dsh=...&hl=en), but the
   strand's parent is the BARE pathname (the iframe-src guard emits no
   search) and the sentinel frame sends no referrer - both exact keys
   missed and the nav-store fallback returned null. The pathname scope
   (written alongside every commit) recovers the record. */
describe("prel pathname scope (search-less parent, #708 run 21-39)", () => {
  const PARENT_DEST = "https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Faccounts.google.com%2F&dsh=S606709447%3A1796247575861402&hl=en";
  const PARENT_CLEAN = "/v3/signin/identifier?continue=https%3A%2F%2Faccounts.google.com%2F&dsh=S606709447%3A1796247575861402&hl=en";
  const STRAND = "/v3/signin/identifier/__zl_prel__/" + encodeURIComponent("/_/bscframe");

  const putParent = (token: string) =>
    navPut("pane-1", new URL(ORIGIN + PARENT_CLEAN), {
      token,
      exp: Date.now() + 60_000,
      origin: "https://accounts.google.com",
      at: Date.now(),
    });

  const mkStrand = (mode: string, destination: string, referrer = "") => {
    const armed: Promise<Response>[] = [];
    const ev = {
      request: {
        url: ORIGIN + STRAND,
        method: "GET",
        mode,
        destination,
        credentials: "same-origin",
        referrer,
        body: null,
        headers: new Headers(),
      },
      clientId: "frame-1",
      resultingClientId: "frame-1-new",
      respondWith: (p: Promise<Response>) => void armed.push(p),
      waitUntil: () => {},
    } as unknown as FetchEvent;
    return { ev, armed };
  };

  beforeEach(() => {
    setQueryRoutes(true);
    navStoreReset();
  });

  it("recovers a search-keyed parent record through the pathname scope (no referrer, live shape)", async () => {
    putParent(encodeNavHandle(PARENT_DEST)!);
    const { ev, armed } = mkStrand("navigate", "iframe");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(302);
    const lu = new URL(served.headers.get("location")!, ORIGIN);
    expect(lu.pathname).toBe("/zlsw/navset");
    const tail = new TextDecoder().decode(b64uDecode(lu.searchParams.get("u") || "") || new Uint8Array());
    expect(tail).toBe("/_/bscframe");
    expect(transportMock.calls).toBe(0);
  });

  it("marks the pathname scope ambiguous across origins and fails closed", async () => {
    putParent(encodeNavHandle(PARENT_DEST)!);
    navPut("pane-2", new URL(ORIGIN + "/v3/signin/identifier?other=1"), {
      token: encodeNavHandle("https://mail.example.com/v3/signin/identifier?other=1")!,
      exp: Date.now() + 60_000,
      origin: "https://mail.example.com",
      at: Date.now(),
    });
    const { ev, armed } = mkStrand("navigate", "iframe");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(404);
    expect(transportMock.calls).toBe(0);
  });

  it("fails closed on a tampered pathname-scope token", async () => {
    const tok = encodeNavHandle(PARENT_DEST)!;
    putParent(tok.slice(0, -1) + (tok.endsWith("A") ? "B" : "A"));
    const { ev, armed } = mkStrand("navigate", "iframe");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(404);
    expect(transportMock.calls).toBe(0);
  });
});
