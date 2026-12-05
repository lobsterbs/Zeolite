import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/* Speedometer-class regression (browserbench Speedometer3.1 through the
   engine): a guarded child realm re-emits a RELATIVE iframe-src input as
   <clean parent path>/__zl_prel__/<encoded>. The nav-store fallback used
   to anchor on the nav-handle token's ORIGIN only, so the relative body
   joined at the origin root (https://browserbench.org/resources/...) and
   upstream answered its 404 page. The store record's own committed URL
   carries the real directory: the SW now decodes the FULL destination
   (decodeCommittedHandle, MAC-verified, fail-closed) and the body joins
   at https://browserbench.org/Speedometer3.1/resources/... */

const transportMock = vi.hoisted(() => ({
  calls: 0,
  urls: [] as string[],
  queue: [] as Response[],
}));

vi.mock("../transport", () => ({
  currentEngine: () => "libcurl",
  wispTransport: {
    ready: async () => {},
    fetch: async (url: string) => {
      transportMock.calls++;
      transportMock.urls.push(url);
      const queued = transportMock.queue.shift();
      if (queued) return queued;
      return new Response("mock", { headers: { "content-type": "text/plain" } });
    },
  },
}));

import { handleFetch, routeReady } from "../request";
import { b64uEncode, encodeNavHandle, setRouteKey, setScheme } from "../codec";
import { navPut, navStoreReset } from "../navstore";
import { setQueryRoutes } from "../swstate";

const ORIGIN = "https://engine.example";
const KEY = b64uEncode(new Uint8Array(16).map((_, i) => i));
const SITE = "https://browserbench.org";
const PANE_CLEAN = "/Speedometer3.1/";
const REL_TAIL = "resources/todomvc/architecture-examples/lit-complex/dist/index.html";
const STRAND = PANE_CLEAN + "__zl_prel__/" + encodeURIComponent(REL_TAIL);

const mkEvent = (url: string, referrer: string) => {
  const armed: Promise<Response>[] = [];
  const ev = {
    request: {
      url,
      method: "GET",
      mode: "cors",
      destination: "iframe",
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

beforeEach(async () => {
  /* let the module-eval routeRestore settle before the key is set, so the
     NAVH token decodes on every test (same as prel-nav-clean) */
  await routeReady;
  setScheme("/j/");
  setRouteKey(KEY);
  setQueryRoutes(true);
  navStoreReset();
  transportMock.calls = 0;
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
  navStoreReset();
});

describe("relative prel body under a clean-tail commit joins at the real directory", () => {
  it("anchors on the record's full committed destination, not the origin root", async () => {
    const token = encodeNavHandle(SITE)!;
    expect(token).not.toBeNull();
    navPut("pane-1", new URL(ORIGIN + PANE_CLEAN), {
      token,
      exp: Date.now() + 60_000,
      origin: SITE,
      at: Date.now(),
    });
    transportMock.queue = [new Response("ok", { headers: { "content-type": "text/html" } })];
    const { ev, armed } = mkEvent(ORIGIN + STRAND, ORIGIN + PANE_CLEAN);
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(transportMock.urls[0]).toBe(SITE + PANE_CLEAN + REL_TAIL);
  });

  it("fails closed on a tampered store token (MAC does not verify)", async () => {
    const token = encodeNavHandle(SITE)!;
    navPut("pane-1", new URL(ORIGIN + PANE_CLEAN), {
      token: token.slice(0, -1) + (token.endsWith("A") ? "B" : "A"),
      exp: Date.now() + 60_000,
      origin: SITE,
      at: Date.now(),
    });
    const { ev, armed } = mkEvent(ORIGIN + STRAND, ORIGIN + PANE_CLEAN);
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(404);
    expect(transportMock.calls).toBe(0);
  });

  it("keeps the 404 when no store record exists (no widening)", async () => {
    const { ev, armed } = mkEvent(ORIGIN + STRAND, ORIGIN + PANE_CLEAN);
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(404);
    expect(transportMock.calls).toBe(0);
  });
});
