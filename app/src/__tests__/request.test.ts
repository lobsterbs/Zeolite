import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { navLoopResetForTests } from "../navloop";

/* #745 follow-up breaker: the navloop ring is module-global, so reset it
   before every test like the other worker-global rings. */
beforeEach(() => {
  navLoopResetForTests();
});

/* The request lifecycle moved out of sw.ts (issue #82): the engine
   module no longer registers the service worker, so its seams are
   directly importable under vitest (the entrypoint stays
   unimportable here by design: its module body wires the worker).
   The transport module is mocked the way control.test.ts mocks it:
   the vendored libcurl bundle is a browser/wasm artifact, and these
   tests pin classification and pass-through, not transport. */

const transportMock = vi.hoisted(() => ({
  calls: 0,
  gate: undefined as undefined | Promise<void>,
  urls: [] as string[],
  queue: [] as Response[],
  inits: [] as Array<{ method?: string; headers?: Headers; body?: unknown } | undefined>,
}));

/* The transport fetch is controllable: the stale-cache tests gate the
   upstream round trip and count calls (dedup coverage). */
vi.mock("../transport", () => ({
  currentEngine: () => "libcurl",
  wispTransport: {
    ready: async () => {},
    fetch: async (url: string, init?: { method?: string; headers?: Headers; body?: unknown }) => {
      transportMock.calls++;
      transportMock.urls.push(url);
      /* snapshot: the hop loop mutates one shared Headers object across hops (the cross-origin Authorization drop), so a live reference would show hop N state at hop 0 */
      transportMock.inits.push(init ? { method: init.method, headers: new Headers(init.headers), body: init.body } : undefined);
      if (transportMock.gate) await transportMock.gate;
      const queued = transportMock.queue.shift();
      if (queued) return queued;
      return new Response("mock", { headers: { "content-type": "text/html" } });
    },
  },
}));

import { classifyRtype, forwardedHeaders, handleFetch, mergeRouteSearch, pageCacheMatch, pageCacheStore, reqDest, scheduleJarClientPrune, stripCrossOriginHopHeaders, withDeadline } from "../request";
import { setFingerprint, setSiteEnabled } from "../swstate";
import { establishContext, resolveRelative } from "../vctx";
import { VCTX } from "../swstate";
import { b64uDecodeText, b64uEncode, decodeClientUrl, decodeNavHandle, encodeDestLegacy, setScheme } from "../codec";

describe("reqDest (#82 seam)", () => {
  it("falls back to sec-fetch-dest when destination is empty (Firefox, #40)", () => {
    const req = new Request("https://e.example/x", {
      headers: { "sec-fetch-dest": "document" },
    });
    expect(reqDest(req)).toBe("document");
  });

  it("maps an absent header to the honest empty destination", () => {
    expect(reqDest(new Request("https://e.example/x"))).toBe("empty");
  });

  it("lowercases the header value", () => {
    const req = new Request("https://e.example/x", {
      headers: { "sec-fetch-dest": "IFRAME" },
    });
    expect(reqDest(req)).toBe("iframe");
  });
});

describe("classifyRtype (#82 seam)", () => {
  it("classifies by destination first, content type second, OTHER last", () => {
    expect(classifyRtype("document", "")).toBe("DOCUMENT");
    expect(classifyRtype("style", "")).toBe("STYLE");
    expect(classifyRtype("", "text/css")).toBe("STYLE");
    expect(classifyRtype("script", "text/plain")).toBe("SCRIPT");
    expect(classifyRtype("", "text/javascript;charset=utf-8")).toBe("SCRIPT");
    expect(classifyRtype("image", "")).toBe("IMAGE");
    expect(classifyRtype("", "image/webp")).toBe("IMAGE");
    expect(classifyRtype("font", "")).toBe("FONT");
    expect(classifyRtype("", "font/woff2")).toBe("FONT");
    expect(classifyRtype("audio", "")).toBe("MEDIA");
    expect(classifyRtype("", "video/mp4")).toBe("MEDIA");
    expect(classifyRtype("worker", "")).toBe("WORKER");
    expect(classifyRtype("sharedworker", "")).toBe("WORKER");
    expect(classifyRtype("serviceworker", "")).toBe("WORKER");
    expect(classifyRtype("manifest", "")).toBe("MANIFEST");
    expect(classifyRtype("websocket", "")).toBe("WEBSOCKET");
    expect(classifyRtype("eventsource", "")).toBe("EVENTSOURCE");
    expect(classifyRtype("", "application/wasm")).toBe("WASM");
    expect(classifyRtype("empty", "text/plain")).toBe("FETCH");
    expect(classifyRtype("audioworklet", "text/plain")).toBe("OTHER");
  });
});

describe("handleFetch synchronous pass-through checks (#82 seam)", () => {
  it("leaves opaque-scheme URLs to the browser without arming respondWith", () => {
    const armed: unknown[] = [];
    const ev = {
      request: new Request("data:text/plain,hi"),
      respondWith: (p: unknown) => void armed.push(p),
    } as unknown as FetchEvent;
    handleFetch(ev);
    expect(armed).toEqual([]);
  });

  it("leaves blob: URLs to the browser without arming respondWith", () => {
    const armed: unknown[] = [];
    const ev = {
      request: new Request("blob:https://e.example/1"),
      respondWith: (p: unknown) => void armed.push(p),
    } as unknown as FetchEvent;
    handleFetch(ev);
    expect(armed).toEqual([]);
  });
});


describe("classifyRtype document destinations (#103)", () => {
  it("classifies iframe/frame/fencedframe/embed/object/xslt as DOCUMENT", () => {
    for (const d of ["iframe", "frame", "fencedframe", "embed", "object", "xslt"]) {
      expect(classifyRtype(d, "")).toBe("DOCUMENT");
    }
    expect(classifyRtype("document", "")).toBe("DOCUMENT");
  });

  it("destination still wins over content type; empty stays FETCH", () => {
    expect(classifyRtype("iframe", "text/html")).toBe("DOCUMENT");
    expect(classifyRtype("style", "text/html")).toBe("STYLE");
    expect(classifyRtype("empty", "")).toBe("FETCH");
  });
});

describe("withDeadline (#107)", () => {
  it("returns the settled value or rejection inside the deadline", async () => {
    await expect(withDeadline(Promise.resolve(7), 5000, "x")).resolves.toBe(7);
    await expect(
      withDeadline(Promise.reject(new Error("upstream")), 5000, "x"),
    ).rejects.toThrow("upstream");
  });

  it("rejects with the deadline message when the upstream never answers", async () => {
    const never = new Promise<string>(() => {});
    await expect(withDeadline(never, 25, "no first byte")).rejects.toThrow(
      "no first byte",
    );
  });

  it("a non-positive deadline passes the promise through untouched", async () => {
    const p = Promise.resolve("ok");
    expect(withDeadline(p, 0, "x")).toBe(p);
  });
});

describe("pageCacheMatch stale-while-revalidate dedup", () => {
  /* A Map-backed cache bucket: pageCacheMatch only needs
     open/match/put/delete/keys on the one bucket. */
  const pagesStub = (urls: string[]) => {
    const store = new Map(urls.map((u) => [u, staleEntry()] as const));
    const cache = {
      match: async (req: Request) => store.get(req.url),
      put: async (req: Request, resp: Response) => void store.set(req.url, resp),
      delete: async (req: Request) => store.delete(req.url),
      keys: async () => [...store.keys()].map((u) => new Request(u)),
    };
    return { open: async () => cache };
  };

  /* No cache-control header: the default 10-minute TTL applies, so a
     cached-at 20 minutes old is stale. */
  const staleEntry = (): Response =>
    new Response("<html></html>", {
      headers: {
        "content-type": "text/html",
        "x-zl-cached-at": String(Date.now() - 20 * 60 * 1000),
      },
    });

  const PAGES = [
    "https://e.example/page",
    "https://e.example/other",
    "https://e.example/again",
    "https://e.example/hop",
  ];

  beforeEach(() => {
    transportMock.calls = 0;
    transportMock.gate = undefined;
    vi.stubGlobal("caches", pagesStub(PAGES));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("serves the stale hit without waiting on the upstream refresh", async () => {
    transportMock.gate = new Promise(() => {}); /* never settles */
    const kept: Promise<unknown>[] = [];
    const hit = await pageCacheMatch(new Request(PAGES[0]), (p) => {
      kept.push(p);
    });
    expect(hit?.status).toBe(200);
    /* the refresh rides waitUntil, it must not block the response */
    expect(kept.length).toBe(1);
    await vi.waitFor(() => expect(transportMock.calls).toBe(1));
  });

  it("coalesces concurrent stale hits into one upstream fetch", async () => {
    let release!: () => void;
    transportMock.gate = new Promise<void>((res) => {
      release = res;
    });
    const hits = await Promise.all([
      pageCacheMatch(new Request(PAGES[1])),
      pageCacheMatch(new Request(PAGES[1])),
      pageCacheMatch(new Request(PAGES[1])),
    ]);
    expect(hits.every((h) => h?.status === 200)).toBe(true);
    await vi.waitFor(() => expect(transportMock.calls).toBe(1));
    release();
  });

  it("starts a new refresh once the in-flight one has settled", async () => {
    let release!: () => void;
    transportMock.gate = new Promise<void>((res) => {
      release = res;
    });
    const kept: Promise<unknown>[] = [];
    await pageCacheMatch(new Request(PAGES[2]), (p) => {
      kept.push(p);
    });
    await vi.waitFor(() => expect(transportMock.calls).toBe(1));
    release();
    await Promise.all(kept);
    transportMock.gate = undefined;
    await pageCacheMatch(new Request(PAGES[2]), (p) => {
      kept.push(p);
    });
    await vi.waitFor(() => expect(transportMock.calls).toBe(2));
  });

  it("runs refresh redirect hops through the live-path upgrade gate (#376)", async () => {
    transportMock.queue = [
      new Response(null, { status: 302, headers: { location: "http://tracker.example/x" } }),
    ];
    const base = transportMock.urls.length;
    const kept: Promise<unknown>[] = [];
    const hit = await pageCacheMatch(new Request(PAGES[3]), (p) => {
      kept.push(p);
    });
    expect(hit?.status).toBe(200);
    await Promise.all(kept);
    /* the http: redirect target is upgraded before the next hop, like
       the live path */
    expect(transportMock.urls[base + 1]).toBe("https://tracker.example/x");
  });
});

/* #110: a navigation the hop chain redirects must leave the client's
   virtual context on the final destination, or every relative URL the
   page builds resolves against the pre-redirect origin (google.com vs
   www.google.com: the apex 404s /async/hpba where www serves the AI
   Mode panel batch). Plain-object requests/events like the pass-through
   tests above: mode "navigate" is constructor-illegal on a node Request,
   and the navigation path reads FetchEvent fields only. */
describe("redirect finalization updates the client virtual context (#110)", () => {
  const ORIGIN = "https://w.example.org";

  const mkEvent = (routeUrl: string, clientId: string, mode: string, destination: string) => {
    const armed: Promise<Response>[] = [];
    const ev = {
      request: {
        url: routeUrl,
        method: "GET",
        mode,
        destination,
        credentials: "same-origin",
        referrer: "",
        body: null,
        headers: new Headers(),
      },
      clientId,
      resultingClientId: clientId + "-new",
      respondWith: (p: Promise<Response>) => void armed.push(p),
      waitUntil: () => {},
    } as unknown as FetchEvent;
    return { ev, armed };
  };

  beforeEach(() => {
    transportMock.calls = 0;
    transportMock.gate = undefined;
    transportMock.urls = [];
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

  it("replaces the context with the post-redirect destination after a 301", async () => {
    transportMock.queue = [
      new Response(null, {
        status: 301,
        headers: { location: "https://www.site.example/" },
      }),
      new Response("ok", { headers: { "content-type": "text/plain" } }),
    ];
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy("https://site.example/"), "nav-1", "navigate", "document");
    handleFetch(ev);
    expect(armed.length).toBe(1);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(transportMock.urls).toEqual(["https://site.example/", "https://www.site.example/"]);
    expect(resolveRelative(VCTX, "nav-1-new", "/async/hpba?yv=3")).toBe(
      "https://www.site.example/async/hpba?yv=3",
    );
  });

  it("keeps the pre-redirect target when the chain does not redirect", async () => {
    transportMock.queue = [new Response("ok", { headers: { "content-type": "text/plain" } })];
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy("https://site.example/"), "nav-2", "navigate", "document");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(transportMock.urls).toEqual(["https://site.example/"]);
    expect(resolveRelative(VCTX, "nav-2-new", "/x")).toBe("https://site.example/x");
  });

  it("never rewrites the document context from a subresource redirect", async () => {
    establishContext(VCTX, "doc-1", "https://site.example/");
    transportMock.queue = [
      new Response(null, { status: 302, headers: { location: "https://cdn.site.example/m.js" } }),
      new Response("js", { headers: { "content-type": "text/plain" } }),
    ];
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy("https://site.example/lib.js"), "doc-1", "cors", "script");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(resolveRelative(VCTX, "doc-1", "/y")).toBe("https://site.example/y");
  });

  it("re-anchors a same-origin path-changing 301 navigation to the final destination (#787)", async () => {
    transportMock.queue = [
      new Response(null, { status: 301, headers: { location: "/MotionMark1.3.2/" } }),
      new Response("<html></html>", { headers: { "content-type": "text/html" } }),
    ];
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy("https://site.example/MotionMark1.3.2"), "nav-787a", "navigate", "document");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(transportMock.urls).toEqual(["https://site.example/MotionMark1.3.2", "https://site.example/MotionMark1.3.2/"]);
    expect(served.status).toBe(302);
    const loc = served.headers.get("location")!;
    expect(loc).toBeTruthy();
    /* stored-handle transport: the navset mint route carries the clean
       tail; the NAVH path form carries it visibly. Either way the
       re-anchored document owns the slashed final path. */
    if (loc.startsWith("/zlsw/navset?")) {
      const u = new URL(loc, ORIGIN).searchParams.get("u")!;
      expect(b64uDecodeText(u)).toBe("/MotionMark1.3.2/");
    } else {
      expect(loc).toContain("/MotionMark1.3.2/");
    }
  });

  it("re-anchors a same-origin path-changing 301 pane (iframe) navigation to the final destination (#787)", async () => {
    transportMock.queue = [
      new Response(null, { status: 301, headers: { location: "/MotionMark1.3.2/" } }),
      new Response("<html></html>", { headers: { "content-type": "text/html" } }),
    ];
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy("https://site.example/MotionMark1.3.2"), "nav-787a-iframe", "navigate", "iframe");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(transportMock.urls).toEqual(["https://site.example/MotionMark1.3.2", "https://site.example/MotionMark1.3.2/"]);
    expect(served.status).toBe(302);
    const loc = served.headers.get("location")!;
    expect(loc).toBeTruthy();
    if (loc.startsWith("/zlsw/navset?")) {
      const u = new URL(loc, ORIGIN).searchParams.get("u")!;
      expect(b64uDecodeText(u)).toBe("/MotionMark1.3.2/");
    } else {
      expect(loc).toContain("/MotionMark1.3.2/");
    }  });

  it("keeps the in-place serve for a query-only hop (#787)", async () => {
    transportMock.queue = [
      new Response(null, { status: 302, headers: { location: "https://site.example/page?x=1" } }),
      new Response("<html></html>", { headers: { "content-type": "text/html" } }),
    ];
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy("https://site.example/page"), "nav-787b", "navigate", "document");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(transportMock.urls).toEqual(["https://site.example/page", "https://site.example/page?x=1"]);
  });

  it("keeps the in-place serve for a same-origin subresource redirect (#787)", async () => {
    transportMock.queue = [
      new Response(null, { status: 301, headers: { location: "/lib.js" } }),
      new Response("js", { headers: { "content-type": "text/javascript" } }),
    ];
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy("https://site.example/app/lib.js"), "doc-787", "cors", "script");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(transportMock.urls).toEqual(["https://site.example/app/lib.js", "https://site.example/lib.js"]);
  });
});


/* 2026-10-14 report: the hop chain buffers a stream body once before
   the loop, so 307/308 (and any body-carrying hop) replay it; the
   remaining one-shot case is an announced Content-Length over the
   cap, which surfaces the redirect to the page per spec. */
describe("redirect body replay (307/308, cap, Authorization)", () => {
  const ORIGIN = "https://w.example.org";

  const streamBody = (parts: string[]) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        const enc = new TextEncoder();
        for (const p of parts) c.enqueue(enc.encode(p));
        c.close();
      },
    });

  const mkPostEvent = (target: string, body: unknown, headers: Headers) => {
    const armed: Promise<Response>[] = [];
    const ev = {
      request: {
        url: ORIGIN + encodeDestLegacy(target),
        method: "POST",
        mode: "navigate",
        destination: "document",
        credentials: "same-origin",
        referrer: "",
        body,
        headers,
      },
      clientId: "post-1",
      resultingClientId: "post-1-new",
      respondWith: (p: Promise<Response>) => void armed.push(p),
      waitUntil: () => {},
    } as unknown as FetchEvent;
    return { ev, armed };
  };

  const bytesOf = (b: unknown) =>
    new TextDecoder().decode(new Uint8Array(b as ArrayBuffer));

  beforeEach(() => {
    transportMock.calls = 0;
    transportMock.gate = undefined;
    transportMock.urls = [];
    transportMock.queue = [];
    transportMock.inits = [];
    vi.stubGlobal("self", {
      location: { origin: ORIGIN },
      registration: { scope: ORIGIN + "/" },
      clients: { get: async () => null },
    });
    vi.stubGlobal("caches", {
      open: async () => {
        throw new Error("no cache storage");
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("replays a streamed POST body on a 307 hop", async () => {
    transportMock.queue = [
      new Response(null, { status: 307, headers: { location: "https://site.example/next" } }),
      new Response("ok", { headers: { "content-type": "text/plain" } }),
    ];
    const { ev, armed } = mkPostEvent("https://site.example/form", streamBody(["he", "llo=1"]), new Headers());
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(transportMock.urls).toEqual(["https://site.example/form", "https://site.example/next"]);
    expect(transportMock.inits.map((i) => i?.method)).toEqual(["POST", "POST"]);
    expect(transportMock.inits[0]?.body).toBeInstanceOf(ArrayBuffer);
    expect(bytesOf(transportMock.inits[0]?.body)).toBe("hello=1");
    expect(bytesOf(transportMock.inits[1]?.body)).toBe("hello=1");
  });

  it("replays a streamed POST body on a 308 hop", async () => {
    transportMock.queue = [
      new Response(null, { status: 308, headers: { location: "https://site.example/next" } }),
      new Response("ok", { headers: { "content-type": "text/plain" } }),
    ];
    const { ev, armed } = mkPostEvent("https://site.example/form", streamBody(["a", "=2"]), new Headers());
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(transportMock.urls).toEqual(["https://site.example/form", "https://site.example/next"]);
    expect(bytesOf(transportMock.inits[1]?.body)).toBe("a=2");
  });

  it("surfaces the 307 when the announced body is over the replay cap", async () => {
    const headers = new Headers({ "content-length": String(33 * 1024 * 1024) });
    transportMock.queue = [
      new Response(null, { status: 307, headers: { location: "https://site.example/next" } }),
    ];
    const { ev, armed } = mkPostEvent("https://site.example/form", streamBody(["x"]), headers);
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(307);
    expect(transportMock.calls).toBe(1);
  });

  it("drops Authorization on a cross-origin hop, keeps it same-origin", async () => {
    transportMock.queue = [
      new Response(null, { status: 307, headers: { location: "https://other.example/x" } }),
      new Response("ok", { headers: { "content-type": "text/plain" } }),
    ];
    const { ev, armed } = mkPostEvent(
      "https://site.example/form",
      streamBody(["a"]),
      new Headers({ authorization: "Bearer tok" }),
    );
    handleFetch(ev);
    await armed[0]!;
    expect(transportMock.inits[0]?.headers?.get("authorization")).toBe("Bearer tok");
    expect(transportMock.inits[1]?.headers?.get("authorization")).toBe(null);

    transportMock.queue = [
      new Response(null, { status: 307, headers: { location: "https://site.example/next" } }),
      new Response("ok", { headers: { "content-type": "text/plain" } }),
    ];
    transportMock.inits = [];
    const second = mkPostEvent(
      "https://site.example/form",
      streamBody(["a"]),
      new Headers({ authorization: "Bearer tok" }),
    );
    handleFetch(second.ev);
    await second.armed[0]!;
    expect(transportMock.inits[1]?.headers?.get("authorization")).toBe("Bearer tok");
  });

  it("withDeadline aborts the upstream controller when the deadline fires", async () => {
    const ctl = new AbortController();
    const never = new Promise<string>(() => {});
    await expect(withDeadline(never, 25, "no first byte", ctl)).rejects.toThrow(
      "no first byte",
    );
    expect(ctl.signal.aborted).toBe(true);
  });
});

/* Storage Access Headers ship in Chrome 133: the persona claim decides
   whether Sec-Fetch-Storage-Access rides a credentialed cross-site
   fetch (the physical browser's value is never forwarded). */
describe("Sec-Fetch-Storage-Access persona synthesis (Chrome 133+)", () => {
  const UA149 =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";
  const UA124 =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

  const req = (credentials: RequestCredentials) =>
    ({
      method: "GET",
      mode: "cors",
      destination: "script",
      credentials,
      headers: new Headers(),
      referrer: "",
    }) as unknown as Request;

  afterEach(() => {
    setFingerprint(null);
  });

  it("synthesizes none for a 133+ persona on a credentialed cross-site fetch", () => {
    expect(setFingerprint({ userAgent: UA149 }).ok).toBe(true);
    const out = forwardedHeaders(req("include"), "https://cdn.other.example/x.js", "https://site.example/");
    expect(out.get("sec-fetch-site")).toBe("cross-site");
    expect(out.get("sec-fetch-storage-access")).toBe("none");
  });

  it("omits it for a pre-133 persona, same-site targets and credential-less fetches", () => {
    expect(setFingerprint({ userAgent: UA124 }).ok).toBe(true);
    expect(
      forwardedHeaders(req("include"), "https://cdn.other.example/x.js", "https://site.example/").get(
        "sec-fetch-storage-access",
      ),
    ).toBe(null);
    expect(setFingerprint({ userAgent: UA149 }).ok).toBe(true);
    expect(
      forwardedHeaders(req("include"), "https://site.example/x.js", "https://site.example/").get(
        "sec-fetch-storage-access",
      ),
    ).toBe(null);
    expect(
      forwardedHeaders(req("omit"), "https://cdn.other.example/x.js", "https://site.example/").get(
        "sec-fetch-storage-access",
      ),
    ).toBe(null);
  });
});

/* #186: the engine-side hop chain runs the request gates for every
   hop target, not only the first. #194: a cross-origin hop drops the
   page-minted Referer and the headers injected for the previous
   host. */
describe("redirect hop gates and cross-origin header scoping (#186, #194)", () => {
  const ORIGIN = "https://w.example.org";

  const mkEvent = (routeUrl: string, clientId: string, referrer: string) => {
    const armed: Promise<Response>[] = [];
    const ev = {
      request: {
        url: routeUrl,
        method: "GET",
        mode: "navigate",
        destination: "document",
        credentials: "same-origin",
        referrer,
        body: null,
        headers: new Headers(),
      },
      clientId,
      resultingClientId: clientId + "-new",
      respondWith: (p: Promise<Response>) => void armed.push(p),
      waitUntil: () => {},
    } as unknown as FetchEvent;
    return { ev, armed };
  };

  beforeEach(() => {
    transportMock.calls = 0;
    transportMock.gate = undefined;
    transportMock.urls = [];
    transportMock.queue = [];
    transportMock.inits = [];
    vi.stubGlobal("self", {
      location: { origin: ORIGIN },
      registration: { scope: ORIGIN + "/" },
      clients: { get: async () => null },
    });
    vi.stubGlobal("caches", {
      open: async () => {
        throw new Error("no cache storage");
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    setSiteEnabled("blocked.example", true);
  });

  it("keeps profile UA and requested hints together, with native opt-out (#429/#437)", async () => {
    const nativeUa = "Mozilla/5.0 (X11; CrOS x86_64 16123.0.0) AppleWebKit/537.36 Chrome/154.0.0.0 Safari/537.36";
    const profileUa = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/149.0.7827.12 Safari/537.36";
    try {
      for (const matchUserAgent of [false, true]) {
        expect(setFingerprint({ userAgent: profileUa, matchUserAgent }).ok).toBe(true);
        transportMock.inits = [];
        transportMock.queue = [new Response("ok", { headers: { "content-type": "text/plain" } })];
        const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy("https://site.example/identity-" + matchUserAgent), "identity-437", "");
        (ev.request as any).headers = new Headers({ "user-agent": nativeUa, "sec-ch-ua-platform": '"Chrome OS"',
          "sec-ch-ua-full-version": '"154.0.1234.2"', "sec-ch-ua-model": '"physical-device"' });
        handleFetch(ev);
        expect((await armed[0]!).status).toBe(200);
        const sent = transportMock.inits[0]?.headers!;
        expect(sent.get("user-agent")).toBe(matchUserAgent ? profileUa : nativeUa);
        expect(sent.get("sec-ch-ua-platform")).toBe(matchUserAgent ? '"Windows"' : '"Chrome OS"');
        expect(sent.get("sec-ch-ua-full-version")).toBe(matchUserAgent ? '"149.0.7827.12"' : '"154.0.1234.2"');
        expect(sent.get("sec-ch-ua-model")).toBe(matchUserAgent ? '""' : '"physical-device"');
      }
    } finally { setFingerprint(null); }
  });

  it("blocks a redirect hop to a disabled site (#186)", async () => {
    setSiteEnabled("blocked.example", false);
    transportMock.queue = [
      new Response(null, { status: 302, headers: { location: "https://blocked.example/x" } }),
      new Response("no", { headers: { "content-type": "text/plain" } }),
    ];
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy("https://site.example/"), "hop-186", "");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(403);
    expect(transportMock.calls).toBe(1);
    expect(transportMock.urls).toEqual(["https://site.example/"]);
  });

  it("allows a same-origin hop to a disabled site of another host (#186 control)", async () => {
    setSiteEnabled("blocked.example", false);
    transportMock.queue = [
      new Response(null, { status: 302, headers: { location: "https://site.example/next" } }),
      new Response("ok", { headers: { "content-type": "text/plain" } }),
    ];
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy("https://site.example/"), "hop-186b", "");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(transportMock.calls).toBe(2);
  });

  it("drops the Referer on a cross-origin hop, keeps it same-origin (#194)", async () => {
    transportMock.queue = [
      new Response(null, { status: 302, headers: { location: "https://other.example/x" } }),
      new Response("ok", { headers: { "content-type": "text/plain" } }),
    ];
    const ref = ORIGIN + encodeDestLegacy("https://page.example/a");
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy("https://site.example/"), "hop-194", ref);
    handleFetch(ev);
    await armed[0]!;
    expect(transportMock.inits[0]?.headers?.get("referer")).toBe("https://page.example/a");
    expect(transportMock.inits[1]?.headers?.get("referer")).toBe(null);

    transportMock.queue = [
      new Response(null, { status: 302, headers: { location: "https://site.example/next" } }),
      new Response("ok", { headers: { "content-type": "text/plain" } }),
    ];
    transportMock.inits = [];
    const second = mkEvent(ORIGIN + encodeDestLegacy("https://site.example/"), "hop-194b", ref);
    handleFetch(second.ev);
    await second.armed[0]!;
    expect(transportMock.inits[1]?.headers?.get("referer")).toBe("https://page.example/a");
  });

  it("strips referer and injected keys, keeps the rest (#194 unit)", () => {
    const h = new Headers({
      referer: "https://a.example/x",
      "x-inject": "1",
      "x-mine": "2",
      authorization: "Bearer t",
    });
    stripCrossOriginHopHeaders(h, ["x-inject"]);
    expect(h.get("referer")).toBe(null);
    expect(h.get("x-inject")).toBe(null);
    expect(h.get("x-mine")).toBe("2");
    expect(h.get("authorization")).toBe("Bearer t");
  });
});


/* 2026-10-16 live strand (Brave Ask): a JS-literal mint encodes the
   full destination - query inside the token. The Ask SPA then does a
   query-only relative navigation ("?q=..."), so the route search must
   REPLACE the token-encoded query (browser "?x" resolution), never
   concatenate it ("...?a=1?b=2" strands the new question upstream). */
describe("route search joins a token-encoded query (Brave Ask / MSAL strands)", () => {
  const ORIGIN = "https://w.example.org";

  const mkEvent = (routeUrl: string, clientId: string) => {
    const armed: Promise<Response>[] = [];
    const ev = {
      request: {
        url: routeUrl,
        method: "GET",
        mode: "navigate",
        destination: "document",
        credentials: "same-origin",
        referrer: "",
        body: null,
        headers: new Headers(),
      },
      clientId,
      resultingClientId: clientId + "-new",
      respondWith: (p: Promise<Response>) => void armed.push(p),
      waitUntil: () => {},
    } as unknown as FetchEvent;
    return { ev, armed };
  };

  beforeEach(() => {
    transportMock.calls = 0;
    transportMock.gate = undefined;
    transportMock.urls = [];
    transportMock.queue = [];
    vi.stubGlobal("self", {
      location: { origin: ORIGIN },
      registration: { scope: ORIGIN + "/" },
      clients: { get: async () => null },
    });
    vi.stubGlobal("caches", {
      open: async () => {
        throw new Error("no cache storage");
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("joins the route search onto the token-encoded query, outer winning per key", async () => {
    transportMock.queue = [new Response("ok", { headers: { "content-type": "text/plain" } })];
    const route =
      ORIGIN + encodeDestLegacy("https://site.example/ask?q=old+question&source=web");
    const { ev, armed } = mkEvent(route + "?q=new+question&conversation=", "ask-1");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(transportMock.urls).toEqual([
      "https://site.example/ask?q=new+question&source=web&conversation=",
    ]);
  });

  it("keeps the token-encoded query when page JS appends a runtime param with the wrong separator (MSAL AADSTS900144 strand)", async () => {
    transportMock.queue = [new Response("ok", { headers: { "content-type": "text/plain" } })];
    const token =
      "https://login.microsoftonline.com/common/oauth2/v2.0/authorize" +
      "?client_id=9199bf20-a13f-4107-85dc-02114787ef48" +
      "&redirect_uri=https%3A%2F%2Foutlook.office.com%2Fmail%2F" +
      "&response_type=code";
    const route = ORIGIN + encodeDestLegacy(token);
    const { ev, armed } = mkEvent(route + "?iframe-request-id=cf4f4f92", "ask-4");
    handleFetch(ev);
    await armed[0]!;
    expect(transportMock.urls).toEqual([token + "&iframe-request-id=cf4f4f92"]);
  });

  it("keeps the token-encoded query when the route carries no search", async () => {
    transportMock.queue = [new Response("ok", { headers: { "content-type": "text/plain" } })];
    const route =
      ORIGIN + encodeDestLegacy("https://site.example/ask?q=old+question&source=web");
    const { ev, armed } = mkEvent(route, "ask-2");
    handleFetch(ev);
    await armed[0]!;
    expect(transportMock.urls).toEqual([
      "https://site.example/ask?q=old+question&source=web",
    ]);
  });

  it("appends the route search onto a query-free decode (#38 shape)", async () => {
    transportMock.queue = [new Response("ok", { headers: { "content-type": "text/plain" } })];
    const route = ORIGIN + encodeDestLegacy("https://site.example/ask") + "?q=x";
    const { ev, armed } = mkEvent(route, "ask-3");
    handleFetch(ev);
    await armed[0]!;
    expect(transportMock.urls).toEqual(["https://site.example/ask?q=x"]);
  });

  it("mergeRouteSearch unit: union, per-key override, and no-op shapes", () => {
    expect(mergeRouteSearch("https://s.example/a?b=1", "?c=2")).toBe("https://s.example/a?b=1&c=2");
    expect(mergeRouteSearch("https://s.example/a", "?c=2")).toBe("https://s.example/a?c=2");
    expect(mergeRouteSearch("https://s.example/a?b=1", "")).toBe("https://s.example/a?b=1");
    expect(mergeRouteSearch("https://s.example/a?b=1&d=2", "?b=9")).toBe("https://s.example/a?b=9&d=2");
    expect(mergeRouteSearch("https://s.example/a?", "?c=2")).toBe("https://s.example/a?c=2");
  });
});

/* #366: the prune matchAll must count worker and shared-worker clients,
   or their jar-root bindings are pruned every 128 fetches. */
describe("jar client prune options (#366)", () => {
  const ORIGIN = "https://pr.example";

  it("prunes with includeUncontrolled and type all", async () => {
    let seen: Record<string, unknown> | null = null;
    vi.stubGlobal("self", {
      location: { origin: ORIGIN },
      registration: { scope: ORIGIN + "/" },
      clients: {
        get: async () => null,
        matchAll: async (o: Record<string, unknown>) => {
          seen = o;
          return [];
        },
      },
    });
    /* scheduleJarClientPrune fires every 128th call; the module counter
       is shared with the tests above, so drive a full window. */
    for (let i = 0; i < 128; i++) scheduleJarClientPrune();
    await new Promise((r) => setTimeout(r, 0));
    expect(seen).toEqual({ includeUncontrolled: true, type: "all" });
  });
});

/* #389: a route-shaped same-origin path nothing decodes must be
   answered by the engine, never passed to the origin: LB answers a
   /zl/ hit with a misleading 503 "Engine offline". */
describe("escape seam fails closed on route-shaped paths (#389)", () => {
  const ORIGIN = "https://esc.example";

  const mkEvent = (routeUrl: string, clientId: string) => {
    const armed: Promise<Response>[] = [];
    const ev = {
      request: {
        url: routeUrl,
        method: "GET",
        mode: "cors",
        destination: "empty",
        credentials: "same-origin",
        referrer: "",
        body: null,
        headers: new Headers(),
      },
      clientId,
      resultingClientId: clientId + "-new",
      respondWith: (p: Promise<Response>) => void armed.push(p),
      waitUntil: () => {},
    } as unknown as FetchEvent;
    return { ev, armed };
  };

  beforeEach(() => {
    transportMock.calls = 0;
    vi.stubGlobal("self", {
      location: { origin: ORIGIN },
      registration: { scope: ORIGIN + "/" },
      clients: { get: async () => null },
    });
    vi.stubGlobal("caches", { open: async () => { throw new Error("no cache storage"); } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("answers an undecodable /zl/ tail from the engine, not the origin", async () => {
    const { ev, armed } = mkEvent(ORIGIN + "/zl/w44garbg", "esc-1");
    handleFetch(ev);
    expect(armed.length).toBe(1);
    const served = await armed[0]!;
    expect(served.status).toBe(404);
    expect(transportMock.calls).toBe(0);
  });

  it("keeps the #101 passthrough for non-route-shaped paths", async () => {
    vi.stubGlobal("fetch", async () => new Response("origin-asset", { status: 200 }));
    const { ev, armed } = mkEvent(ORIGIN + "/assets/index-9f2.js", "esc-2");
    handleFetch(ev);
    expect(armed.length).toBe(1);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(await served.text()).toBe("origin-asset");
  });
});

/* Wave 46 follow-up (the split-origin URL-bar strand): a legacy
   /zl/<b64u> route minted under a prefix this worker has not
   configured (LB split mode: the app worker owns /zl/, the
   content worker keeps its own prefix) reaches the escape seam,
   where the settled client context used to resolve the ROUTE PATH
   against the previous page's virtual origin - a guaranteed
   upstream 404 for every URL-bar navigation once the previous
   page had settled. The legacy decode wins ahead of the context
   recovery; genuine escaped relative paths are untouched. */
describe("split-origin legacy routes decode ahead of the context recovery", () => {
  const ORIGIN = "https://esc46.example";

  const mkEvent = (routeUrl: string, clientId: string) => {
    const armed: Promise<Response>[] = [];
    const ev = {
      request: {
        url: routeUrl,
        method: "GET",
        mode: "navigate",
        destination: "document",
        credentials: "same-origin",
        referrer: "",
        body: null,
        headers: new Headers(),
      },
      clientId,
      resultingClientId: clientId + "-new",
      respondWith: (p: Promise<Response>) => void armed.push(p),
      waitUntil: () => {},
    } as unknown as FetchEvent;
    return { ev, armed };
  };

  beforeEach(() => {
    transportMock.calls = 0;
    transportMock.urls = [];
    transportMock.queue = [
      new Response("ok", { headers: { "content-type": "text/plain" } }),
    ];
    setScheme("/j/");
    vi.stubGlobal("self", {
      location: { origin: ORIGIN },
      registration: { scope: ORIGIN + "/" },
      clients: { get: async () => null },
    });
    vi.stubGlobal("caches", { open: async () => { throw new Error("no cache storage"); } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("serves the decoded destination, never the previous page's virtual origin", async () => {
    establishContext(VCTX, "esc-46a", "https://prev.example/dir/page.html");
    const tail = b64uEncode(new TextEncoder().encode("https://target.example/path?q=1"));
    const { ev, armed } = mkEvent(ORIGIN + "/zl/" + tail, "esc-46a");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(transportMock.urls[0]).toBe("https://target.example/path?q=1");
  });

  it("keeps the settled-context recovery for a genuine escaped path", async () => {
    establishContext(VCTX, "esc-46b", "https://prev.example/dir/page.html");
    const { ev, armed } = mkEvent(ORIGIN + "/dir/img.png", "esc-46b");
    handleFetch(ev);
    const served = await armed[0]!;
    /* #511 + stored-handle transport: a bare-path GET navigation with a settled
       context answers the navset mint route now; the SW then lands the
       clean tail + nav-store record. No token in a committed URL. */
    expect(served.status).toBe(302);
    const loc = served.headers.get("location")!;
    expect(loc.startsWith("/zlsw/navset?h=")).toBe(true);
    const h = new URL(loc, ORIGIN).searchParams.get("h")!;
    expect(decodeNavHandle(h)).toBe("https://prev.example");
  });
});

/* #525 computed-sink suite fallout: the physical browser's hop-by-hop
   tokens (h2c upgrade on engine-origin navigations) must never be
   replayed upstream; strict origins answer a replayed Upgrade with a
   destroyed socket and the page dies as an empty-reply 502. */
describe("forwardedHeaders drops hop-by-hop tokens (#525)", () => {
  const req = (headers: Record<string, string>) =>
    ({
      method: "GET",
      mode: "navigate",
      destination: "document",
      credentials: "include",
      headers: new Headers(headers),
      referrer: "",
    }) as unknown as Request;

  it("drops the h2c upgrade tokens a Chromium navigation carries", () => {
    const out = forwardedHeaders(
      req({
        accept: "text/html",
        upgrade: "h2c",
        "http2-settings": "AAMAAABkAAQAAQAAAAIAAAAA",
        connection: "Upgrade, HTTP2-Settings",
        "upgrade-insecure-requests": "1",
      }),
      "https://site.example/dir/page.html",
    );
    expect(out.get("upgrade")).toBe(null);
    expect(out.get("http2-settings")).toBe(null);
    expect(out.get("connection")).toBe(null);
    expect(out.get("accept")).toBe("text/html");
  });

  it("drops a header the request's own Connection token names", () => {
    const out = forwardedHeaders(
      req({
        "x-custom-hop": "must-not-travel",
        connection: "X-Custom-Hop",
        "accept-language": "en-US",
      }),
      "https://site.example/dir/page.html",
    );
    expect(out.get("x-custom-hop")).toBe(null);
    expect(out.get("accept-language")).toBe("en-US");
  });

  it("drops the standard keep-alive and proxy hop set", () => {
    const out = forwardedHeaders(
      req({
        "keep-alive": "timeout=5",
        "proxy-connection": "keep-alive",
        te: "trailers",
        "transfer-encoding": "chunked",
      }),
      "https://site.example/dir/page.html",
    );
    expect(out.get("keep-alive")).toBe(null);
    expect(out.get("proxy-connection")).toBe(null);
    expect(out.get("te")).toBe(null);
    expect(out.get("transfer-encoding")).toBe(null);
  });

  it("forwards the page-set Google RPC headers unmodified (x-same-domain, x-goog-ext-*)", () => {
    /* The batchexecute XHR sets x-same-domain and x-goog-ext-*-jspb on
       the request; the wire must carry them upstream byte-identical,
       never stripped or renamed. */
    const out = forwardedHeaders(
      req({
        "content-type": "application/x-www-form-urlencoded;charset=utf-8",
        "x-same-domain": "1",
        "x-goog-ext-278367001-jspb": '["GlifWebSignIn"]',
        "x-goog-ext-391502476-jspb": '["S255301260:1796329993570435"]',
      }),
      "https://accounts.google.com/v3/signin/_/AccountsSignInUi/data/batchexecute?rpcids=MI613e",
      "https://accounts.google.com/v3/signin/identifier",
    );
    expect(out.get("x-same-domain")).toBe("1");
    expect(out.get("x-goog-ext-278367001-jspb")).toBe('["GlifWebSignIn"]');
    expect(out.get("x-goog-ext-391502476-jspb")).toBe('["S255301260:1796329993570435"]');
    /* a cross-origin hop strips only engine-injected keys, never the
       page-set RPC headers */
    stripCrossOriginHopHeaders(out, ["x-zl-sri"]);
    expect(out.get("x-same-domain")).toBe("1");
    expect(out.get("x-goog-ext-278367001-jspb")).toBe('["GlifWebSignIn"]');
  });
});

describe("pageCacheStore keepView strips internal headers (#632)", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("serves the page a copy free of x-zl-vary while the stored entry keeps them", async () => {
    /* #632: storeVaryMeta decorates the shared headers object with the
       internal x-zl-vary bookkeeping; the keepView fork must not hand
       those to the page (#338), while the stored entry keeps them. */
    const g = globalThis as Record<string, unknown>;
    const hadSelf = "self" in g;
    const prevSelf = g.self;
    g.self = { location: { origin: "https://engine.example" } };
    try {
      const storedPuts: Response[] = [];
      const fakeCache = {
        put: async (_r: Request, s: Response) => { storedPuts.push(s); },
        keys: async () => [],
        match: async () => undefined,
        delete: async () => false,
      } as unknown as Cache;
      vi.stubGlobal("caches", { open: async () => fakeCache });
      const req = new Request("https://site.example/page");
      const resp = new Response(
        new ReadableStream<Uint8Array>({
          start(c) { c.enqueue(new TextEncoder().encode("hello")); c.close(); },
        }),
        {
          status: 200,
          headers: {
            "content-type": "text/html",
            "cache-control": "public, max-age=60",
            vary: "accept-encoding",
            "content-length": "5",
          },
        },
      );
      const out = await pageCacheStore(req, resp, true);
      expect(out).not.toBeNull();
      expect(out!.headers.get("x-zl-vary")).toBeNull();
      expect(out!.headers.get("x-zl-vary-values")).toBeNull();
      expect(out!.headers.get("x-zl-cached-at")).toBeNull();
      expect(out!.headers.get("vary")).toBe("accept-encoding");
      expect(storedPuts).toHaveLength(1);
      expect(storedPuts[0]!.headers.get("x-zl-vary")).toBe("accept-encoding");
      expect(storedPuts[0]!.headers.get("x-zl-cached-at")).not.toBeNull();
    } finally {
      if (hadSelf) g.self = prevSelf;
      else delete g.self;
    }
  });
});

/* Wave-4 wire parity: the engine-built header set must match the direct
   Chrome wire shape - accept-encoding on every request, priority on
   navigations ("u=0, i") and XHR/fetch ("u=1, i"), and no Accept-Language
   the physical request did not carry. */
describe("forwardedHeaders wave-4 wire parity", () => {
  const UA124 =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

  const req = (mode: string, headers: Record<string, string> = {}) =>
    ({
      method: "GET",
      mode,
      destination: mode === "navigate" ? "document" : "empty",
      credentials: "include",
      headers: new Headers(headers),
      referrer: "",
    }) as unknown as Request;

  afterEach(() => {
    setFingerprint(null);
  });

  it("synthesizes accept-encoding when the page sent none", () => {
    const out = forwardedHeaders(req("cors"), "https://accounts.google.com/x", "https://accounts.google.com/");
    expect(out.get("accept-encoding")).toBe("br, gzip, deflate");
  });

  it("keeps a page-sent accept-encoding", () => {
    const out = forwardedHeaders(
      req("cors", { "accept-encoding": "gzip" }),
      "https://a.example/x",
      "https://a.example/",
    );
    expect(out.get("accept-encoding")).toBe("gzip");
  });

  it("sends priority u=0, i on navigations and u=1, i on cors fetches", () => {
    expect(forwardedHeaders(req("navigate"), "https://a.example/", undefined).get("priority")).toBe("u=0, i");
    expect(forwardedHeaders(req("cors"), "https://a.example/x", "https://a.example/").get("priority")).toBe("u=1, i");
  });

  it("does not invent accept-language when the physical request has none", () => {
    const out = forwardedHeaders(req("navigate"), "https://accounts.google.com/", undefined);
    expect(out.get("accept-language")).toBe(null);
  });

  it("still forwards a physical accept-language and a profile's languages", () => {
    expect(
      forwardedHeaders(req("navigate", { "accept-language": "de-DE,de;q=0.9" }), "https://a.example/", undefined).get("accept-language"),
    ).toBe("de-DE,de;q=0.9");
    expect(setFingerprint({ userAgent: UA124 }).ok).toBe(true);
    expect(forwardedHeaders(req("navigate"), "https://a.example/", undefined).get("accept-language")).toBe("en-US,en;q=0.9");
  });
});


/* #745 pin 284: the reload-spamming pane is an iframe, so its navigation
   destination is "iframe", not "document". The breaker gate must cover
   every DOC_DESTS entry; probe24-27 on pin 283 showed 29 pane reloads and
   0 breaks because the document-only gate never matched in the pane. */
describe("navloop breaker gate covers iframe destinations (#745 pin 284)", () => {
  const ORIGIN = "https://w.example.org";
  const mkNav = (target: string, destination: string, clientId: string) => {
    const armed: Promise<Response>[] = [];
    const ev = {
      request: {
        url: ORIGIN + encodeDestLegacy(target),
        method: "GET",
        mode: "navigate",
        destination,
        credentials: "same-origin",
        referrer: "",
        body: null,
        headers: new Headers(),
      },
      clientId,
      resultingClientId: clientId + "-new",
      respondWith: (p: Promise<Response>) => void armed.push(p),
      waitUntil: () => {},
    } as unknown as FetchEvent;
    return { ev, armed };
  };
  beforeEach(() => {
    transportMock.calls = 0;
    transportMock.gate = undefined;
    transportMock.urls = [];
    transportMock.queue = [
      new Response("ok", { headers: { "content-type": "text/plain" } }),
      new Response("ok", { headers: { "content-type": "text/plain" } }),
      new Response("ok", { headers: { "content-type": "text/plain" } }),
    ];
    transportMock.inits = [];
    vi.stubGlobal("self", {
      location: { origin: ORIGIN },
      registration: { scope: ORIGIN + "/" },
      clients: { get: async () => null },
    });
    vi.stubGlobal("caches", { open: async () => { throw new Error("no cache storage"); } });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  it("breaks an iframe reload loop on the 4th same-dest navigate", async () => {
    const target = "https://x.example/";
    const bodies: string[] = [];
    for (let i = 0; i < 4; i++) {
      const { ev, armed } = mkNav(target, "iframe", "loop");
      handleFetch(ev);
      const resp = await armed[0];
      bodies.push(await resp.text());
    }
    /* the breaker records the current navigation first, so the 3rd
       same-dest navigate is already blocked: 2 proxied, then interstitial */
    expect(transportMock.calls).toBe(2);
    expect(bodies[2]).toContain("Reload loop paused");
    expect(bodies[3]).toContain("Reload loop paused");
    expect(bodies[0]).not.toContain("Reload loop paused");
  });
  it("still breaks a top-level document loop", async () => {
    const target = "https://y.example/";
    let last = "";
    for (let i = 0; i < 4; i++) {
      const { ev, armed } = mkNav(target, "document", "top");
      handleFetch(ev);
      last = await (await armed[0]).text();
    }
    expect(last).toContain("Reload loop paused");
  });
  it("proxies every fresh one-shot iframe load of the same URL (Speedometer fixture fan-out)", async () => {
    const target = "https://bench.example/Speedometer3.1/lit-complex/dist/index.html";
    transportMock.queue = [];
    for (let i = 0; i < 5; i++) {
      transportMock.queue.push(new Response("ok", { headers: { "content-type": "text/plain" } }));
    }
    const bodies: string[] = [];
    for (let i = 0; i < 5; i++) {
      const { ev, armed } = mkNav(target, "iframe", "fresh-" + i);
      handleFetch(ev);
      bodies.push(await (await armed[0]).text());
    }
    expect(transportMock.calls).toBe(5);
    for (const b of bodies) expect(b).not.toContain("Reload loop paused");
  });
});

describe("#824: accept-encoding identity for rewrite-required destinations", () => {
  const mk = (destination: string, headers?: Headers) =>
    ({
      method: "GET",
      mode: destination === "document" || destination === "iframe" ? "navigate" : "cors",
      destination,
      credentials: "include",
      headers: headers ?? new Headers(),
      referrer: "",
    }) as unknown as Request;

  it("sends identity for documents, stylesheets and script/worker destinations", () => {
    const dests = ["document", "iframe", "object", "frame", "embed", "fencedframe", "xslt", "style", "script", "worker", "sharedworker"];
    for (const d of dests) {
      const out = forwardedHeaders(mk(d), "https://site.example/x", "https://site.example/");
      expect(out.get("accept-encoding"), d).toBe("identity");
    }
  });

  it("keeps the compressed wire default for native-transit and fetch/XHR destinations", () => {
    const dests = ["image", "font", "audio", "video", "media", "track", "manifest", "prefetch", "webbundle", ""];
    for (const d of dests) {
      const out = forwardedHeaders(mk(d), "https://site.example/x", "https://site.example/");
      expect(out.get("accept-encoding"), JSON.stringify(d)).toBe("br, gzip, deflate");
    }
  });

  it("overrides a page-set accept-encoding on rewrite destinations but preserves it on native ones", () => {
    const hDoc = new Headers({ "accept-encoding": "gzip" });
    expect(forwardedHeaders(mk("document", hDoc), "https://site.example/", "https://site.example/").get("accept-encoding")).toBe("identity");
    const hImg = new Headers({ "accept-encoding": "gzip" });
    expect(forwardedHeaders(mk("image", hImg), "https://site.example/x.png", "https://site.example/").get("accept-encoding")).toBe("gzip");
  });
});
