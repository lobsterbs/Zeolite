import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/* #714 gsign-b11: a script request whose owning client is a nested frame
   (frameType "nested") must arm the frame globals mode on the rewriter -
   top/parent location receivers stay native. Proven at the wasm layer
   (frame_globals_keeps_top_parent_native); this pins the request-layer
   plumbing: context rehydration stamps subframe, the seam passes
   frame=true into rewriteJsBody, the pooled job carries frameGlobals. */

const transportMock = vi.hoisted(() => ({
  calls: 0,
  queue: [] as Response[],
}));

vi.mock("../transport", () => ({
  currentEngine: () => "libcurl",
  wispTransport: {
    ready: async () => {},
    fetch: async () => {
      transportMock.calls++;
      const queued = transportMock.queue.shift();
      if (queued) return queued;
      return new Response("mock", { headers: { "content-type": "text/html" } });
    },
  },
}));

const wasmCalls = vi.hoisted(() => ({ frameGlobals: [] as boolean[], locationPolicy: [] as string[] }));

vi.mock("../rewriter_wasm/rewriter_wasm.js", () => {
  class JsRewriter {
    process(s: string) { return s; }
    finish() { return ""; }
    add_injection(_p: string) {}
    set_blocked_hosts(_h: string[]) {}
    set_lazy_images() {}
    set_location_policy(mode: string, _max: number) { wasmCalls.locationPolicy.push(mode); }
    set_frame_globals(on: boolean) { wasmCalls.frameGlobals.push(on); }
    rewrite_script(s: string) { return s; }
    take_location_events() { return ""; }
  }
  return {
    JsRewriter,
    globalsStats: () => "0,0,0",
    default: async () => {},
  };
});

import { handleFetch } from "../request";
import { initTransform } from "../transform";
import { cookiesResetForTests } from "../cookies";
import { encodeDestLegacy, setScheme } from "../codec";

const ORIGIN = "https://zl.test";
const PAGE = "https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Faccounts.google.com%2F";
const SCRIPT = "https://accounts.google.com/v3/signin/_/mss/boq-identity/_/js/k=boq.js";

const mkEvent = (routeUrl: string, destination: string, clientId: string) => {
  const armed: Promise<Response>[] = [];
  const ev = {
    request: {
      url: routeUrl,
      method: "GET",
      mode: "cors",
      destination,
      credentials: "same-origin",
      referrer: "",
      body: null,
      headers: new Headers(),
    },
    clientId,
    resultingClientId: "",
    respondWith: (p: Promise<Response>) => void armed.push(p),
    waitUntil: () => {},
  } as unknown as FetchEvent;
  return { ev, armed };
};

const jsResponse = (body: string) =>
  new Response(body, { headers: { "content-type": "application/javascript; charset=utf-8" } });

describe("#714 gsign-b11: subframe script requests arm frame globals", () => {
  beforeEach(() => {
    cookiesResetForTests();
    setScheme("/j/");
    initTransform({
      routeReady: async () => {},
      routeKey: () => null,
      fpScript: () => null,
      siteScript: async () => null,
      setDegraded: () => {},
      lazyImages: () => false,
    });
    transportMock.calls = 0;
    transportMock.queue = [];
    wasmCalls.frameGlobals = [];
    wasmCalls.locationPolicy = [];
    vi.stubGlobal("self", {
      location: { origin: ORIGIN, href: ORIGIN + "/" },
      registration: { scope: ORIGIN + "/" },
      clients: {
        get: async (id: string) =>
          id === "pane-1"
            ? {
                type: "window",
                url: ORIGIN + encodeDestLegacy(PAGE),
                frameType: "nested",
              }
            : null,
        matchAll: async () => [],
      },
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

  it("a nested frame client's script request arms set_frame_globals(true)", async () => {
    transportMock.queue = [jsResponse("var a = top.location.href;")];
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy(SCRIPT), "script", "pane-1");
    handleFetch(ev);
    expect(armed.length).toBe(1);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    await served.text();
    expect(wasmCalls.frameGlobals).toContain(true);
  });

  it("an unknown client keeps the top-mode default (fail-closed to deployed behavior)", async () => {
    transportMock.queue = [jsResponse("var a = top.location.href;")];
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy(SCRIPT), "script", "nobody");
    handleFetch(ev);
    expect(armed.length).toBe(1);
    const served = await armed[0]!;
    await served.text();
    expect(wasmCalls.frameGlobals).not.toContain(true);
  });
});
