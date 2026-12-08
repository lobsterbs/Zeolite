import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";



const transportMock = vi.hoisted(() => ({
  calls: 0,
  gate: undefined as undefined | Promise<void>,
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
      if (transportMock.gate) await transportMock.gate;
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
import { initTransform, rewriteStream } from "../transform";
import { encodeDestLegacy } from "../codec";
import { VCTX } from "../swstate";
import type { TransformDeps } from "../transform";

const ORIGIN = "https://w.example.org";
const enc = new TextEncoder();

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(ch));
      c.close();
    },
  });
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

describe("rewrite pump event-loop yields (#682)", () => {
  beforeEach(() => {
    initTransform(deps());
    transportMock.calls = 0;
    transportMock.gate = undefined;
    transportMock.urls = [];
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
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("rewriteStream hands the event loop back between chunks of a buffered body", async () => {
    
    const chunks: string[] = ["<!DOCTYPE html><html><head></head><body>"];
    for (let i = 0; i < 600; i++) chunks.push("<div>" + "x".repeat(512) + "</div>");
    let turns = 0;
    let turnsWhenDrained = -1;
    const tick = () => {
      turns++;
      setTimeout(tick, 0);
    };
    setTimeout(tick, 0);
    const out = await readAll(rewriteStream(streamOf(chunks), "https://site.example/", {} as never, [], "text/html"));
    turnsWhenDrained = turns;
    await sleep(20);
    expect(out.length).toBeGreaterThan(0);
    
    expect(turnsWhenDrained).toBeGreaterThan(0);
  });

  it("a same-origin passthrough fetch dispatched mid-storm is answered before the storm drains", async () => {
    
    const fetchCalls: string[] = [];
    let buildIssuedBeforeStormDrained = false;
    let stormDone = false;
    vi.stubGlobal("fetch", async (input: unknown) => {
      const u =
        typeof input === "string"
          ? input
          : input instanceof Request
            ? input.url
            : typeof input === "object" && input !== null && "url" in input
              ? String((input as { url: unknown }).url)
              : String(input);
      fetchCalls.push(u);
      
      if (u.includes("/build") && !stormDone) buildIssuedBeforeStormDrained = true;
      return new Response("build-ok", { headers: { "content-type": "text/plain" } });
    });

    const chunks: string[] = ["<!DOCTYPE html><html><head></head><body>"];
    for (let i = 0; i < 600; i++) chunks.push("<div>" + "y".repeat(512) + "</div>");
    transportMock.queue = [
      new Response(streamOf(chunks), { headers: { "content-type": "text/html" } }),
    ];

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

    /* The proxied document navigation: the rewrite storm. */
    const nav = mkEvent(ORIGIN + encodeDestLegacy("https://site.example/"), "nav-storm", "navigate", "document");
    handleFetch(nav.ev);
    expect(nav.armed.length).toBe(1);

    
    const buildArmed: Promise<Response>[] = [];
    setTimeout(() => {
      const build = mkEvent(ORIGIN + "/build", "shell-1", "cors", "fetch");
      handleFetch(build.ev);
      buildArmed.push(...build.armed);
    }, 0);

    const served = await nav.armed[0]!;
    expect(served.status).toBe(200);
    await readAll(served.body!);
    stormDone = true;

    expect(buildArmed.length).toBe(1);
    const buildResp = await buildArmed[0]!;
    expect(buildResp.status).toBe(200);
    expect(fetchCalls.some((u) => u.includes("/build"))).toBe(true);
    
    expect(buildIssuedBeforeStormDrained).toBe(true);
  });
});
