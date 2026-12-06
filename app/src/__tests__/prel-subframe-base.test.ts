import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { navLoopResetForTests } from "../navloop";

/* #792: a relative prel tail on a NESTED-frame navigation
   (frame.src written by the parent) must anchor on the emitting
   document's route - the prel URL's parent path / the source
   client's context - not on the target frame's own recorded
   effective base. The frame's base is its PREVIOUS document's
   directory, so the old code nested the tail under it and
   browserbench suite iframes committed doubled paths that 404'd
   (MotionMark tests/core/tests/core/canvas-stage.html,
   Speedometer .../lit-complex/dist/resources/newssite/...). */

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

import { handleFetch, routeReady, setVbaseForTest } from "../request";
import { navPut, navStoreReset } from "../navstore";
import { b64uDecodeText, b64uEncode, encodeNavHandle, NAVH_TTL_MS, setRouteKey, setScheme } from "../codec";
import { setQueryRoutes, VCTX } from "../swstate";
import { establishContext } from "../vctx";

const ORIGIN = "https://engine.example";
const KEY = b64uEncode(new Uint8Array(16).map((_, i) => i));
const HOME = "https://bench.example";
const ENTRY = HOME + "/Speedometer3.1/";
const FRAME_DOC = ENTRY + "resources/todomvc/architecture-examples/lit-complex/dist/index.html";
const FRAME_DIR = "/Speedometer3.1/resources/todomvc/architecture-examples/lit-complex/dist/";
const TAIL = "resources/newssite/news-next/dist/index.html";

const mkEvent = (routeUrl: string, mode: string, destination: string, clientId: string, resulting: string, method = "GET") => {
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
    clientId,
    resultingClientId: resulting,
    respondWith: (p: Promise<Response>) => void armed.push(p),
    waitUntil: () => {},
  } as unknown as FetchEvent;
  return { ev, armed };
};

const prelUrl = ORIGIN + "/Speedometer3.1//__zl_prel__/" + encodeURIComponent(TAIL);

beforeEach(async () => {
  navLoopResetForTests();
  await routeReady;
  setScheme("/j/");
  setRouteKey(KEY);
  setQueryRoutes(true);
  transportMock.calls = 0;
  transportMock.urls = [];
  transportMock.inits = [];
  transportMock.queue = [];
  navStoreReset();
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

describe("relative prel tail on a nested-frame navigation anchors on the emitter route", () => {
  it("does not re-anchor an iframe prel tail on the target frame's own base (doubled-path 404 class)", async () => {
    /* source client is the parent (context = the entry); the target
       frame's folded base is its PREVIOUS document (lit-complex) */
    establishContext(VCTX, "parent-1", ENTRY);
    setVbaseForTest("frame-1-new", FRAME_DIR + "index.html");
    const { ev, armed } = mkEvent(prelUrl, "navigate", "iframe", "parent-1", "frame-1-new");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(302);
    const loc = served.headers.get("location")!;
    expect(loc.startsWith("/zlsw/navset?h=")).toBe(true);
    const u = new URL(loc, ORIGIN).searchParams.get("u")!;
    expect(b64uDecodeText(u)).toBe("/Speedometer3.1/" + TAIL);
    expect(transportMock.calls).toBe(0);
  });

  it("keeps the folded-base win for same-document (top-level) prel navigations (#707)", async () => {
    establishContext(VCTX, "doc-1", FRAME_DOC);
    setVbaseForTest("doc-1-new", FRAME_DIR + "index.html");
    const { ev, armed } = mkEvent(prelUrl, "navigate", "document", "doc-1", "doc-1-new");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(302);
    const loc = served.headers.get("location")!;
    const u = new URL(loc, ORIGIN).searchParams.get("u")!;
    /* the fold is the document's effective base: the tail joins its directory */
    expect(b64uDecodeText(u)).toBe(FRAME_DIR + TAIL);
    expect(transportMock.calls).toBe(0);
  });

  it("keeps the folded-base win for subresource fetch prels (#707)", async () => {
    establishContext(VCTX, "frame-1", FRAME_DOC);
    setVbaseForTest("frame-1", FRAME_DIR + "index.html");
    transportMock.queue = [new Response("ok", { headers: { "content-type": "text/plain" } })];
    const { ev, armed } = mkEvent(prelUrl, "cors", "script", "frame-1", "");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(transportMock.urls).toEqual([HOME + FRAME_DIR + TAIL]);
  });
});


describe("live shape: nested-frame prel with the target frame as clientId (#792 ctx/vbase gate)", () => {
  it("anchors on the emitter entry from the nav-store record, not the frame's own context or vbase", async () => {
    /* live shape: e.clientId names the TARGET frame; its context and
       folded base are its PREVIOUS document (lit-complex). The entry
       record lives in the nav store under the parent path. */
    establishContext(VCTX, "frame-1", FRAME_DOC);
    setVbaseForTest("frame-1-new", FRAME_DIR + "index.html");
    const token = encodeNavHandle(ENTRY, NAVH_TTL_MS)!;
    navPut("frame-1", new URL(ORIGIN + "/Speedometer3.1/"), {
      token,
      exp: Date.now() + NAVH_TTL_MS,
      origin: HOME,
      at: Date.now(),
    });
    const { ev, armed } = mkEvent(prelUrl, "navigate", "iframe", "frame-1", "frame-1-new");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(302);
    const loc = served.headers.get("location")!;
    expect(loc.startsWith("/zlsw/navset?h=")).toBe(true);
    const u = new URL(loc, ORIGIN).searchParams.get("u")!;
    expect(b64uDecodeText(u)).toBe("/Speedometer3.1/" + TAIL);
    expect(transportMock.calls).toBe(0);
  });
});
