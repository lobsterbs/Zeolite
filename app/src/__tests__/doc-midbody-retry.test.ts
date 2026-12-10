import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

vi.mock("../rewriter_wasm/rewriter_wasm.js", () => {
  class JsRewriter {
    process(s: string) {
      return s;
    }
    finish() {
      return "";
    }
    take_base() {
      return undefined;
    }
    add_injection(_p: string) {}
    set_blocked_hosts(_h: string[]) {}
    set_lazy_images() {}
    set_trace(_on: boolean) {}
    take_trace() {
      return "[]";
    }
  }
  class JsCssRewriter {
    process(s: string) {
      return s;
    }
    finish() {
      return "";
    }
  }
  return {
    JsRewriter,
    JsCssRewriter,
    rewriteCss: (css: string) => css,
    rewriteJsBody: (js: string) => js,
    globalsStats: () => "0,0,0",
    default: async () => {},
  };
});

import { handleFetch } from "../request";
import { initTransform } from "../transform";
import { encodeDestLegacy } from "../codec";
import type { TransformDeps } from "../transform";

const ORIGIN = "https://w.example.org";
const enc = new TextEncoder();

const DOC = "<!DOCTYPE html><html><head><title>cut</title></head><body><p>signin marker</p></body></html>";

function cutBodyResponse(): Response {
  let errored = false;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(enc.encode(DOC.slice(0, 30)));
    },
    pull(c) {
      if (errored) return;
      errored = true;
      throw new Error("curl 18: transfer closed with outstanding read data");
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
}

function fullBodyResponse(): Response {
  return new Response(DOC, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
}

async function readAll(s: ReadableStream<Uint8Array>): Promise<string> {
  const r = s.getReader();
  let out = "";
  for (;;) {
    const { done, value } = await r.read();
    if (done) break;
    out += new TextDecoder().decode(value);
  }
  return out;
}

function deps(): TransformDeps {
  return {
    routeReady: () => Promise.resolve(),
    routeKey: () => "a2V5",
    fpScript: () => null,
    siteScript: async () => null,
    setDegraded: () => {},
    lazyImages: () => false,
  };
}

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

describe("html document mid-body cuts retry before the page stream exists", () => {
  beforeEach(() => {
    initTransform(deps());
    transportMock.calls = 0;
    transportMock.queue = [];
    vi.stubGlobal("self", {
      location: { origin: ORIGIN, href: ORIGIN + "/sw.js" },
      registration: { scope: ORIGIN + "/" },
      clients: { get: async () => null },
    });
    vi.stubGlobal("caches", {
      open: async () => {
        throw new Error("no cache storage");
      },
    });
    vi.stubGlobal("fetch", async () => new Response("", { status: 200 }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("a cut document body is refetched once and served complete", async () => {
    transportMock.queue = [cutBodyResponse(), fullBodyResponse()];
    const { ev, armed } = mkEvent(
      ORIGIN + encodeDestLegacy("https://cut.example/signin"),
      "c-doc-1",
      "navigate",
      "document",
    );
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(transportMock.calls).toBe(2);
    const text = await readAll(served.body!);
    expect(text).toContain("signin marker");
    expect(text).toContain("</html>");
  });

  it("a document that cuts again fails with the honest 502 page, not a hung stream", async () => {
    transportMock.queue = [cutBodyResponse(), cutBodyResponse()];
    const { ev, armed } = mkEvent(
      ORIGIN + encodeDestLegacy("https://cut.example/signin"),
      "c-doc-2",
      "navigate",
      "document",
    );
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(502);
    expect(transportMock.calls).toBe(2);
    const text = await served.text();
    expect(text.length).toBeGreaterThan(0);
  });
});
