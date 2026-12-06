import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/* A classic <script src> runs whatever its MIME (misconfigured hosts
   send text/plain, octet-stream or nothing), so the body must get the
   same serve-time transform as a javascript one. A plain fetch() of
   text/plain stays data. Drives the REAL handleFetch. */

vi.mock("../rewriter_wasm/rewriter_wasm.js", () => {
  class JsRewriter {
    process(s: string) { return s; }
    finish() { return ""; }
    // marks a body the JS transform touched
    rewrite_script(s: string) { return s + "/*RW*/"; }
    set_location_policy(_m: string, _n: number) {}
    free() {}
    add_injection(_p: string) {}
    set_blocked_hosts(_h: string[]) {}
    set_lazy_images() {}
  }
  class JsCssRewriter {
    process(s: string) { return s; }
    finish() { return ""; }
  }
  return {
    JsRewriter,
    JsCssRewriter,
    rewriteCss: (css: string) => css,
    // marks a body the JS transform touched
    rewriteJsBody: (js: string) => js + "/*RW*/",
    globalsStats: () => "0,0,0",
    default: async () => {},
  };
});

const transportMock = vi.hoisted(() => ({
  urls: [] as string[],
  inits: [] as Array<{ method?: string; headers?: Headers; body?: unknown } | undefined>,
  queue: [] as Response[],
}));

vi.mock("../transport", () => ({
  currentEngine: () => "libcurl",
  wispTransport: {
    ready: async () => {},
    fetch: async (url: string, init?: { method?: string; headers?: Headers; body?: unknown }) => {
      transportMock.urls.push(url);
      transportMock.inits.push(init ? { method: init.method, headers: new Headers(init.headers), body: init.body } : undefined);
      return transportMock.queue.shift() ?? new Response("mock", { headers: { "content-type": "text/plain" } });
    },
  },
}));

import { handleFetch } from "../request";
import { encodeDestLegacy } from "../codec";
import { cookiesResetForTests } from "../cookies";
import { initTransform, type TransformDeps } from "../transform";

const deps: TransformDeps = {
  routeReady: () => Promise.resolve(),
  routeKey: () => "a2V5",
  fpScript: () => null,
  siteScript: async () => null,
  setDegraded: () => {},
  lazyImages: () => false,
};


const ORIGIN = "https://w.example.org";
const A = "https://a.example.com/app.js";
const JS = 'var u = "https://cdn.other.example/x.js"; location.href;';


async function serve(dest: string, ct: string | null): Promise<string> {
  const armed: Promise<Response>[] = [];
  const h = new Headers();
  if (ct !== null) h.set("content-type", ct);
  transportMock.queue = [new Response(JS, { status: 200, headers: h })];
  const ev = {
    request: {
      url: ORIGIN + encodeDestLegacy(A),
      method: "GET",
      mode: "no-cors",
      destination: dest,
      credentials: "same-origin",
      referrer: "",
      body: null,
      headers: new Headers(),
      clone() { return this; },
      async arrayBuffer() { return new ArrayBuffer(0); },
    },
    clientId: "c1",
    resultingClientId: "",
    respondWith: (p: Promise<Response>) => void armed.push(p),
    waitUntil: () => {},
  } as unknown as FetchEvent;
  handleFetch(ev);
  return (await armed[0]!).text();
}

describe("script destination with a non-JS MIME", () => {
  beforeEach(() => {
    initTransform(deps);
    transportMock.urls = [];
    transportMock.inits = [];
    transportMock.queue = [];
    cookiesResetForTests();
    vi.stubGlobal("self", {
      location: { origin: ORIGIN, href: ORIGIN + "/sw.js" },
      registration: { scope: ORIGIN + "/" },
      clients: { get: async () => null },
    });
    const mem = new Map<string, Response>();
    vi.stubGlobal("caches", {
      open: async () => ({
        match: async (k: string) => mem.get(k),
        put: async (k: string, r: Response) => void mem.set(k, r),
        delete: async (k: string) => mem.delete(k),
        keys: async () => [...mem.keys()],
      }),
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    cookiesResetForTests();
  });

  it("control: a javascript MIME is transformed on dest script", async () => {
    expect(await serve("script", "application/javascript")).toBe(JS + "/*RW*/");
  });

  it.each(["text/plain", "application/octet-stream", "text/plain; charset=utf-8", null])(
    "%s is transformed like javascript on dest script",
    async (ct) => {
      expect(await serve("script", ct)).toBe(JS + "/*RW*/");
    },
  );

  it("a plain fetch (dest empty) of text/plain stays verbatim", async () => {
    expect(await serve("", "text/plain")).toBe(JS);
  });
});

import { refineWithContent, scriptBody } from "../transit";
describe("scriptBody", () => {
  it("widens only dest script, never data fetches, workers or images", () => {
    expect(scriptBody("text/plain", "script")).toBe(true);
    expect(scriptBody("", "SCRIPT")).toBe(true);
    expect(scriptBody("text/plain", "")).toBe(false);
    expect(scriptBody("text/plain", "worker")).toBe(false);
    expect(scriptBody("text/html", "script")).toBe(false);
    expect(scriptBody("image/png", "script")).toBe(false);
    expect(scriptBody("application/json", "script")).toBe(false);
    expect(scriptBody("application/javascript", "")).toBe(true);
  });
  it("the transit decision follows", () => {
    const nat = { mode: "NativeTransit", reason: "NON_DOCUMENT_RESOURCE" } as const;
    expect(refineWithContent(nat, "text/plain", "script").reason).toBe("JS_LITERAL_REWRITE_REQUIRED");
    expect(refineWithContent(nat, "text/plain", "").reason).toBe("NON_DOCUMENT_RESOURCE");
  });
});
