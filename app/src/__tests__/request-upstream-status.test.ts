import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/* #734 end-to-end: an upstream 4xx/5xx on a proxied fetch must surface in
   the user-facing diagnostics ring (a browser-level resource failure
   never fires - the worker answered the fetch). The transport module is
   mocked the way request.test.ts mocks it: these tests pin the
   recordUpstreamStatus wiring through the real handleFetch hop loop, not
   the transport. */

const transportMock = vi.hoisted(() => ({
  urls: [] as string[],
  queue: [] as Response[],
}));

vi.mock("../transport", () => ({
  currentEngine: () => "libcurl",
  wispTransport: {
    ready: async () => {},
    fetch: async (url: string) => {
      transportMock.urls.push(url);
      const queued = transportMock.queue.shift();
      if (queued) return queued;
      return new Response("mock", { headers: { "content-type": "text/html" } });
    },
  },
}));

import { handleFetch } from "../request";
import { DIAG } from "../diag";
import { encodeDestLegacy, setScheme } from "../codec";

describe("upstream 4xx/5xx surfaces in the diagnostics ring through handleFetch (#734)", () => {
  const ORIGIN = "https://w.example.org";

  const mkEvent = (routeUrl: string, clientId: string, destination: string) => {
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
      resultingClientId: clientId + "-new",
      respondWith: (p: Promise<Response>) => void armed.push(p),
      waitUntil: () => {},
    } as unknown as FetchEvent;
    return { ev, armed };
  };

  beforeEach(() => {
    transportMock.urls = [];
    transportMock.queue = [];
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

  it("a proxied chunk fetch answered 502 serves the 502 AND emits an error UPSTREAM ring event", async () => {
    transportMock.queue = [
      new Response("bad gateway", { status: 502, headers: { "content-type": "text/html" } }),
    ];
    const before = DIAG.snapshot(0).lastSeq;
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy("https://site.example/chunk-abc.js"), "up-1", "script");
    handleFetch(ev);
    expect(armed.length).toBe(1);
    const served = await armed[0]!;
    /* the page still gets the honest upstream status ... */
    expect(served.status).toBe(502);
    expect(transportMock.urls).toEqual(["https://site.example/chunk-abc.js"]);
    /* ... and the ring shows the cluster instead of silence (#733 class) */
    const evs = DIAG.eventsSince(before).filter((e) => e.message.includes("#734"));
    expect(evs).toHaveLength(1);
    expect(evs[0].category).toBe("UPSTREAM");
    expect(evs[0].severity).toBe("error");
    expect(evs[0].stage).toBe("UPSTREAM_RESPONSE");
    expect(evs[0].message).toContain("502");
    expect(evs[0].url).toBe("https://site.example/chunk-abc.js");
  });

  it("a proxied fetch answered 404 emits a warning UPSTREAM ring event", async () => {
    transportMock.queue = [
      new Response("not found", { status: 404, headers: { "content-type": "text/html" } }),
    ];
    const before = DIAG.snapshot(0).lastSeq;
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy("https://site.example/missing.png"), "up-2", "image");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(404);
    const evs = DIAG.eventsSince(before).filter((e) => e.message.includes("#734"));
    expect(evs).toHaveLength(1);
    expect(evs[0].severity).toBe("warning");
    expect(evs[0].message).toContain("404");
  });

  it("a proxied 200 emits no UPSTREAM ring event", async () => {
    transportMock.queue = [
      new Response("ok", { status: 200, headers: { "content-type": "text/plain" } }),
    ];
    const before = DIAG.snapshot(0).lastSeq;
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy("https://site.example/ok.js"), "up-3", "script");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(DIAG.eventsSince(before).filter((e) => e.message.includes("#734"))).toHaveLength(0);
  });

  it("the UPSTREAM_RESPONSE row carries the response shape from a fixed allowlist, never other headers (#812)", async () => {
    transportMock.queue = [
      new Response("x".repeat(281), {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8", "content-length": "281", "x-jf-tag": "AgE", "set-cookie": "sid=never-log-this", "x-secret": "never-log-this" },
      }),
    ];
    const before = DIAG.snapshot(0).lastSeq;
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy("https://jf.example/actions/begin_login"), "up-4", "empty");
    handleFetch(ev);
    await armed[0]!;
    const row = DIAG.eventsSince(before).find((e) => e.stage === "UPSTREAM_RESPONSE" && e.message.startsWith("upstream status 200"));
    expect(row?.message).toBe("upstream status 200 (text/plain, length 281, jf-tag AgE)");
    expect(JSON.stringify(DIAG.eventsSince(before))).not.toContain("never-log-this");
  });
});

describe("upstream 202 with an empty body surfaces distinctly (#742)", () => {
  const ORIGIN = "https://w.example.org";

  const mkEvent = (routeUrl: string, clientId: string, destination: string, mode = "cors") => {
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
    transportMock.urls = [];
    transportMock.queue = [];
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

  it("a proxied 202 with content-length 0 serves the honest 202 AND emits a warning UPSTREAM ring event", async () => {
    transportMock.queue = [
      new Response(null, { status: 202, headers: { "content-length": "0", "content-type": "text/css" } }),
    ];
    const before = DIAG.snapshot(0).lastSeq;
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy("https://site.example/empty.css"), "e202-1", "style");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(202);
    const evs = DIAG.eventsSince(before).filter((e) => e.message.includes("#742"));
    expect(evs).toHaveLength(1);
    expect(evs[0].category).toBe("UPSTREAM");
    expect(evs[0].severity).toBe("warning");
    expect(evs[0].stage).toBe("UPSTREAM_RESPONSE");
    expect(evs[0].message).toContain("202");
    expect(evs[0].url).toBe("https://site.example/empty.css");
  });

  it("a proxied 202 with a real body emits no #742 ring event", async () => {
    transportMock.queue = [
      new Response("body", { status: 202, headers: { "content-type": "text/plain" } }),
    ];
    const before = DIAG.snapshot(0).lastSeq;
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy("https://site.example/accepted.txt"), "e202-2", "fetch");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(202);
    expect(DIAG.eventsSince(before).filter((e) => e.message.includes("#742"))).toHaveLength(0);
  });

  it("a navigation answered 202 with an empty body gets the honest error page, not a white commit", async () => {
    transportMock.queue = [
      new Response(null, { status: 202, headers: { "content-length": "0", "content-type": "text/html" } }),
    ];
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy("https://site.example/en/"), "e202-3", "document", "navigate");
    handleFetch(ev);
    expect(armed.length).toBe(1);
    const served = await armed[0]!;
    expect(served.status).toBe(502);
    const text = await served.text();
    expect(text).toContain("202");
  });
});
