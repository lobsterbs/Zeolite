import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { navLoopResetForTests } from "../navloop";

/* #792 live-sequence regression: entry navset, then TWO nested-frame
   prels emitted by the runner. The second prel arrives with e.clientId
   naming the TARGET frame whose context is its PREVIOUS document
   (multiply.html); live Chrome behavior. The tail must still anchor on
   the entry route carried by the prel parent path / nav-store record,
   not on the frame's own context or folded base (the doubled-path 404
   class: MotionMark tests/core/tests/core/canvas-stage.html). */

const transportMock = vi.hoisted(() => ({
  calls: 0,
  urls: [] as string[],
  queue: [] as Response[],
  inits: [] as unknown[],
}));

vi.mock("../transport", () => ({
  currentEngine: () => "libcurl",
  wispTransport: {
    ready: async () => {},
    fetch: async (url: string, init?: unknown) => {
      transportMock.calls++;
      transportMock.urls.push(url);
      transportMock.inits.push(init);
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
const ENTRY = HOME + "/MotionMark1.3.2/";
const RUNNER_REF = ORIGIN + "/MotionMark1.3.2/";
const MULT = HOME + "/MotionMark1.3.2/tests/core/multiply.html";
const MULT_DIR = "/MotionMark1.3.2/tests/core/";

const mkEvent = (routeUrl: string, mode: string, destination: string, clientId: string, resulting: string, referrer: string, method = "GET") => {
  const armed: Promise<Response>[] = [];
  const ev = {
    request: {
      url: routeUrl,
      method,
      mode,
      destination,
      credentials: "same-origin",
      referrer,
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

const prel = (tail: string) => ORIGIN + "/MotionMark1.3.2//__zl_prel__/" + encodeURIComponent(tail);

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

describe("live sequence: entry navset then two nested-frame prels (#792)", () => {
  it("second prel anchors on the entry route, not the frame's multiply.html context", async () => {
    establishContext(VCTX, "pane", ENTRY);
    navPut("pane", new URL(ORIGIN + "/MotionMark1.3.2/"), {
      token: encodeNavHandle(ENTRY, NAVH_TTL_MS)!,
      exp: Date.now() + NAVH_TTL_MS,
      origin: HOME,
      at: Date.now(),
    });
    const e1 = mkEvent(prel("tests/core/multiply.html"), "navigate", "iframe", "frame-1", "frame-1a", RUNNER_REF);
    handleFetch(e1.ev);
    const s1 = await e1.armed[0]!;
    expect(s1.status).toBe(302);
    const u1 = new URL(s1.headers.get("location")!, ORIGIN).searchParams.get("u")!;
    expect(b64uDecodeText(u1)).toBe("/MotionMark1.3.2/tests/core/multiply.html");
    establishContext(VCTX, "frame-1", MULT);
    setVbaseForTest("frame-1b", MULT_DIR + "multiply.html");
    const e2 = mkEvent(prel("tests/core/canvas-stage.html?pathType=arcs"), "navigate", "iframe", "frame-1", "frame-1b", RUNNER_REF);
    handleFetch(e2.ev);
    const s2 = await e2.armed[0]!;
    expect(s2.status).toBe(302);
    const u2 = new URL(s2.headers.get("location")!, ORIGIN).searchParams.get("u")!;
    expect(b64uDecodeText(u2)).toBe("/MotionMark1.3.2/tests/core/canvas-stage.html?pathType=arcs");
  });
});

describe("expired entry record (#792 NAVH_TTL_MS = 120s)", () => {
  it("still anchors a nested-frame prel on the expired-but-MAC-verified entry record", async () => {
    establishContext(VCTX, "pane", ENTRY);
    /* entry token minted already expired: live decodes fail, the
       #633 expired recovery must still name the emitter route so the
       tail does not fall through to the target frame's context. */
    navPut("pane", new URL(ORIGIN + "/MotionMark1.3.2/"), {
      token: encodeNavHandle(ENTRY, -60000)!,
      exp: Date.now() - 60000,
      origin: HOME,
      at: Date.now() - 120000,
    });
    establishContext(VCTX, "frame-1", MULT);
    setVbaseForTest("frame-1b", MULT_DIR + "multiply.html");
    const e2 = mkEvent(prel("tests/core/canvas-stage.html?pathType=arcs"), "navigate", "iframe", "frame-1", "frame-1b", RUNNER_REF);
    handleFetch(e2.ev);
    const s2 = await e2.armed[0]!;
    expect(s2.status).toBe(302);
    const u2 = new URL(s2.headers.get("location")!, ORIGIN).searchParams.get("u")!;
    expect(b64uDecodeText(u2)).toBe("/MotionMark1.3.2/tests/core/canvas-stage.html?pathType=arcs");
  });
});
