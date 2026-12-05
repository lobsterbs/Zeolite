import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { navLoopResetForTests } from "../navloop";

/* #155: the upstreamFetch choke point buffers a POST body that
   arrives as a ReadableStream exactly once, so the relay can carry
   it (#137 accepts string/ArrayBuffer only) and the transport retry
   (#74) replays it instead of dying on a disturbed stream.

   The hop-level #556 cases below drive the real handleFetch loop, so
   the two browser-bound modules request.ts pulls are mocked the same
   way request.test.ts mocks the transport: the vendored bundle is a
   browser/wasm artifact (its absence is exactly why this file could
   not collect before), and the wasm rewriter is irrelevant to the
   redirect-replay contract under test - the stubs pass bodies through
   untouched. */

const hopMock = vi.hoisted(() => ({
  urls: [] as string[],
  inits: [] as Array<{ method?: string; headers?: Headers; body?: unknown } | undefined>,
  queue: [] as Response[],
  failCall: null as number | null,
}));

vi.mock("../transport", () => ({
  currentEngine: () => "libcurl",
  wispTransport: {
    ready: async () => {},
    fetch: async (url: string, init?: { method?: string; headers?: Headers; body?: unknown }) => {
      hopMock.urls.push(url);
      /* snapshot: the hop loop mutates one shared Headers object */
      hopMock.inits.push(init ? { method: init.method, headers: new Headers(init.headers), body: init.body } : undefined);
      if (hopMock.failCall !== null && hopMock.urls.length === hopMock.failCall) {
        throw new Error("Could not connect to server");
      }
      const queued = hopMock.queue.shift();
      if (queued) return queued;
      return new Response("mock", { headers: { "content-type": "text/html" } });
    },
  },
}));

vi.mock("../transform", () => ({
  isHtml: () => false,
  isCss: () => false,
  isJs: () => false,
  boundedBody: async () => ({ head: new Uint8Array(0), rest: null }),
  passthroughStream: () => new ReadableStream({ start: (c) => c.close() }),
  rawFrom: () => new ReadableStream({ start: (c) => c.close() }),
  rewriteStream: (body: unknown) => body,
  cssRewriteStream: (body: unknown) => body,
  rewriteJsBody: async (src: string) => src,
  scriptPinsOrigins: async () => null,
  workerPrelude: async () => "",
}));

import { handleFetch, replayCapTrips, replayableInit } from "../request";
import { materializeBlobBody, TRANSPORT_BODY_BOUND } from "../transport-body";
import { DIAG } from "../diag";
import { encodeDestLegacy } from "../codec";
import { setReplayCapMb, setSpoolUploads, spoolUploadsEnabled } from "../swstate";
import { setSpoolRootForTests, type SpoolDir, type SpoolFileHandle, type SpoolRoot } from "../bodyspool";

const streamOf = (chunks: (string | Uint8Array)[]): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(c) {
      const enc = new TextEncoder();
      for (const ch of chunks) c.enqueue(typeof ch === "string" ? enc.encode(ch) : ch);
      c.close();
    },
  });

describe("replayableInit (#155 stream-body buffering)", () => {
  it("buffers a stream body once into the identical bytes", async () => {
    const out = await replayableInit({
      method: "POST",
      headers: new Headers({ "content-type": "application/json", "content-length": "7" }),
      body: streamOf(['{"a":', "1}"]),
    });
    expect(out.body).toBeInstanceOf(ArrayBuffer);
    expect(new TextDecoder().decode(out.body as ArrayBuffer)).toBe('{"a":1}');
    expect(out.method).toBe("POST");
    expect(out.headers.get("content-type")).toBe("application/json");
  });

  it("is idempotent on an already-buffered body (the retry shape)", async () => {
    const buf = new TextEncoder().encode("abc");
    const init = { method: "POST", headers: new Headers(), body: buf.buffer as BodyInit };
    const out = await replayableInit(init);
    expect(out).toBe(init);
  });

  it("passes string and empty bodies through untouched", async () => {
    const s = { method: "POST", headers: new Headers(), body: "x=1" };
    expect(await replayableInit(s)).toBe(s);
    const e = { method: "GET", headers: new Headers(), body: undefined };
    expect(await replayableInit(e)).toBe(e);
  });

  it("keeps an announced oversized body streaming (no buffering)", async () => {
    const init = {
      method: "POST",
      headers: new Headers({ "content-length": String(64 * 1024 * 1024) }),
      body: streamOf(["hello"]),
    };
    const out = await replayableInit(init);
    expect(out).toBe(init);
    const reader = (out.body as ReadableStream<Uint8Array>).getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value as Uint8Array)).toBe("hello");
  });

  /* 2026-10-14 report: buffer only when a replay path can fire. */
  it("unannounced stream with no relay: passes through untouched (chunked/duplex class)", async () => {
    const init = {
      method: "POST",
      headers: new Headers({ "content-type": "application/octet-stream" }),
      body: streamOf(["partial"]),
    };
    const out = await replayableInit(init, { relayPossible: false });
    expect(out).toBe(init);
  });

  it("unannounced stream with a relay rule: buffered (the relay carries string/ArrayBuffer only)", async () => {
    const out = await replayableInit(
      {
        method: "POST",
        headers: new Headers(),
        body: streamOf(["a", "b"]),
      },
      { relayPossible: true },
    );
    expect(out.body).toBeInstanceOf(ArrayBuffer);
    expect(new TextDecoder().decode(out.body as ArrayBuffer)).toBe("ab");
  });

  it("announced small body still buffers (the connect-class retry can replay it)", async () => {
    const out = await replayableInit({
      method: "POST",
      headers: new Headers({ "content-length": "2" }),
      body: streamOf(["hi"]),
    });
    expect(out.body).toBeInstanceOf(ArrayBuffer);
  });

  it("the cap is counted, not silent", async () => {
    const before = replayCapTrips();
    const big = {
      method: "POST",
      headers: new Headers({ "content-length": String(64 * 1024 * 1024) }),
      body: streamOf(["hello"]),
    };
    expect(await replayableInit(big)).toBe(big);
    expect(replayCapTrips()).toBe(before + 1);
    await expect(
      replayableInit(
        {
          method: "POST",
          headers: new Headers(),
          body: streamOf([new Uint8Array(33 * 1024 * 1024).fill(1)]),
        },
        { relayPossible: true },
      ),
    ).rejects.toThrow("replay buffer cap");
    expect(replayCapTrips()).toBe(before + 2);
  });
});

/* #556: the host-authorized OPFS spool branch of replayableInit.
   Only the hop path spools (the relay keeps its string/ArrayBuffer
   contract); the fake root mirrors the real handle surface. */
function spoolTestRoot(): SpoolRoot {
  const files = new Map<string, Uint8Array[]>();
  const mkHandle = (name: string): SpoolFileHandle => ({
    async createWritable() {
      let parts: Uint8Array[] = [];
      return {
        async write(c: Uint8Array) {
          parts.push(c);
        },
        async close() {
          files.set(name, parts);
          parts = [];
        },
        async abort() {
          parts = [];
        },
      };
    },
    async getFile() {
      const parts = files.get(name) ?? [];
      return new File(parts as unknown as BlobPart[], name, { lastModified: Date.now() });
    },
  });
  const dir: SpoolDir = {
    async getFileHandle(name: string) {
      if (!files.has(name)) files.set(name, []);
      return mkHandle(name);
    },
    async removeEntry(name: string) {
      files.delete(name);
    },
    entries() {
      const names = [...files.keys()];
      return (async function* () {
        for (const n of names) yield [n, mkHandle(n)] as [string, SpoolFileHandle];
      })();
    },
  };
  return {
    async getDirectoryHandle() {
      return dir;
    },
  };
}

describe("replayableInit spool branch (#556 hop replay)", () => {
  afterEach(() => {
    setSpoolRootForTests(null);
  });

  it("spools an announced over-cap body for an authorized hop replay and corrects the length", async () => {
    setSpoolRootForTests(spoolTestRoot());
    const out = await replayableInit(
      {
        method: "POST",
        headers: new Headers({ "content-length": String(64 * 1024 * 1024) }),
        body: streamOf(["hello"]),
      },
      { hopReplay: true, spoolAuthorized: true },
    );
    expect(out.body).toBeInstanceOf(File);
    expect(out.spool).toBeDefined();
    /* the announced length is replaced by the spooled truth */
    expect(out.headers.get("content-length")).toBe("5");
    const bytes = new Uint8Array(await (out.body as File).arrayBuffer());
    expect(new TextDecoder().decode(bytes)).toBe("hello");
    await out.spool!.release();
  });

  it("keeps the documented one-shot streaming when the spool is not authorized", async () => {
    const init = {
      method: "POST",
      headers: new Headers({ "content-length": String(64 * 1024 * 1024) }),
      body: streamOf(["hello"]),
    };
    const out = await replayableInit(init, { hopReplay: true });
    expect(out).toBe(init);
  });

  it("falls back to one-shot streaming with an explicit DIAG event when storage is unavailable", async () => {
    setSpoolRootForTests(null);
    const init = {
      method: "POST",
      headers: new Headers({ "content-length": String(64 * 1024 * 1024) }),
      body: streamOf(["hello"]),
    };
    const before = DIAG.snapshot(0).events.length;
    const out = await replayableInit(init, { hopReplay: true, spoolAuthorized: true });
    expect(out).toBe(init);
    const events = DIAG.snapshot(0).events.slice(before);
    /* the fallback is recorded, never silent (#556 honesty layer) */
    expect(events.some((e) => /replay spool unavailable/.test(e.message))).toBe(true);
  });

  it("buffers an unannounced hop-replay body in memory and sets content-length from the buffered truth (#745)", async () => {
    setSpoolRootForTests(spoolTestRoot());
    const before = DIAG.snapshot(0).events.length;
    const out = await replayableInit(
      { method: "POST", headers: new Headers(), body: streamOf(["chunked"]) },
      { hopReplay: true, spoolAuthorized: true, traceId: "zl-test-745" },
    );
    /* no upfront OPFS spool on the small-body path anymore */
    expect(out.spool).toBeUndefined();
    expect(out.body).toBeInstanceOf(ArrayBuffer);
    const bytes = new Uint8Array(out.body as ArrayBuffer);
    expect(new TextDecoder().decode(bytes)).toBe("chunked");
    expect(out.headers.get("content-length")).toBe("7");
    const events = DIAG.snapshot(0).events.slice(before);
    expect(events.some((e) => /stream body buffered in memory: 7 bytes/.test(e.message))).toBe(true);
  });

  it("relay-only unannounced body still buffers in memory (no spool)", async () => {
    setSpoolRootForTests(spoolTestRoot());
    const out = await replayableInit(
      { method: "POST", headers: new Headers(), body: streamOf(["ab"]) },
      { relayPossible: true, spoolAuthorized: true },
    );
    expect(out.body).toBeInstanceOf(ArrayBuffer);
    expect(out.spool).toBeUndefined();
  });
});

describe("replayableInit configured cap (zl:config replayCapMb, #556)", () => {
  afterEach(() => {
    setReplayCapMb(32);
    setSpoolRootForTests(null);
  });

  it("fails honestly on an over-cap unannounced body at the tightened cap instead of buffering", async () => {
    setReplayCapMb(1);
    await expect(
      replayableInit(
        {
          method: "POST",
          headers: new Headers(),
          body: streamOf(["a".repeat(512 * 1024), "b".repeat(512 * 1024 + 1)]),
        },
        { hopReplay: true },
      ),
    ).rejects.toThrow("request body exceeds the replay buffer cap");
  });

  it("hands an unannounced body that passes the tightened memory cap to the spool on overflow (#745: no upfront spool)", async () => {
    setReplayCapMb(1);
    setSpoolRootForTests(spoolTestRoot());
    const out = await replayableInit(
      { method: "POST", headers: new Headers(), body: streamOf(["a".repeat(1200 * 1024)]) },
      { hopReplay: true, spoolAuthorized: true },
    );
    expect(out.body).toBeInstanceOf(File);
    expect(out.spool).toBeDefined();
    expect(out.spool!.bytes).toBe(1200 * 1024);
    await out.spool!.release();
  });
});

describe("materializeBlobBody (#556: the bounded copy moved to the transport seam)", () => {
  afterEach(() => {
    setSpoolRootForTests(null);
  });

  it("materializes a spooled File body as a byte-exact ArrayBuffer", async () => {
    setSpoolRootForTests(spoolTestRoot());
    /* announced over-cap: the spool branch (unchanged by #745) owns it */
    const out = await replayableInit(
      {
        method: "POST",
        headers: new Headers({ "content-length": String(64 * 1024 * 1024) }),
        body: streamOf(["hello", "-" , "spool"]),
      },
      { hopReplay: true, spoolAuthorized: true },
    );
    expect(out.spool).toBeDefined();
    expect(out.headers.get("content-length")).toBe("11");
    const init = { body: out.spool!.file as BodyInit };
    await materializeBlobBody(init);
    expect(init.body).toBeInstanceOf(ArrayBuffer);
    expect((init.body as ArrayBuffer).byteLength).toBe("hello-spool".length);
    expect(new TextDecoder().decode(new Uint8Array(init.body as ArrayBuffer))).toBe("hello-spool");
    await out.spool!.release();
  });

  it("throws the honest error before reading when the body exceeds the transport bound", async () => {
    const before = DIAG.snapshot(0).events.length;
    const init = { body: new File([new Uint8Array(TRANSPORT_BODY_BOUND + 1)], "big.body") as BodyInit };
    await expect(materializeBlobBody(init)).rejects.toThrow(
      "request body exceeds the transport body bound"
    );
    /* the strand is counted in the diag ring, never silent */
    const events = DIAG.snapshot(0).events.slice(before);
    expect(events.some((e) => /transport body bound/.test(e.message))).toBe(true);
  });

  it("leaves string, ArrayBuffer and absent bodies untouched", async () => {
    const s = { body: "str" as BodyInit };
    await materializeBlobBody(s);
    expect(s.body).toBe("str");
    const ab = { body: new Uint8Array([1, 2, 3]).buffer as BodyInit };
    await materializeBlobBody(ab);
    expect((ab.body as ArrayBuffer).byteLength).toBe(3);
    const none = { body: undefined as BodyInit | undefined };
    await materializeBlobBody(none);
    expect(none.body).toBeUndefined();
  });
});

/* #556 relay follow-up: a relay-routed request may hand the embedder
   a spooled File body across the port (structured clone), so the
   relay signal - and only the relay signal - opens the spool paths
   for non-hop requests; the wisp routes keep the documented memory
   paths and the transport seam bounds its own copy. */
describe("replayableInit relay File routing (#556 relay follow-up)", () => {
  afterEach(() => {
    setSpoolRootForTests(null);
    setReplayCapMb(32);
  });

  it("spools an announced over-cap body for a relay-routed request and corrects the length", async () => {
    setSpoolRootForTests(spoolTestRoot());
    const out = await replayableInit(
      {
        method: "POST",
        headers: new Headers({ "content-length": String(64 * 1024 * 1024) }),
        body: streamOf(["relayme"]),
      },
      { relayFilePossible: true, spoolAuthorized: true },
    );
    expect(out.body).toBeInstanceOf(File);
    expect(out.spool).toBeDefined();
    /* the announced length is replaced by the spooled truth */
    expect(out.headers.get("content-length")).toBe("7");
    const bytes = new Uint8Array(await (out.body as File).arrayBuffer());
    expect(new TextDecoder().decode(bytes)).toBe("relayme");
    await out.spool!.release();
  });

  it("keeps the memory-buffer fast path for an unannounced relay body (no spool)", async () => {
    setSpoolRootForTests(spoolTestRoot());
    const out = await replayableInit(
      { method: "POST", headers: new Headers(), body: streamOf(["ab"]) },
      { relayPossible: true, relayFilePossible: true, spoolAuthorized: true },
    );
    expect(out.body).toBeInstanceOf(ArrayBuffer);
    expect(out.spool).toBeUndefined();
  });

  it("spools the overflow prefix when an unannounced relay body passes the memory cap", async () => {
    setReplayCapMb(1);
    setSpoolRootForTests(spoolTestRoot());
    const out = await replayableInit(
      {
        method: "POST",
        headers: new Headers(),
        body: streamOf(["a".repeat(512 * 1024), "b".repeat(512 * 1024 + 1)]),
      },
      { relayPossible: true, relayFilePossible: true, spoolAuthorized: true },
    );
    /* the overflowing chunk rode the prefix handover: nothing lost */
    expect(out.body).toBeInstanceOf(File);
    expect(out.spool).toBeDefined();
    expect(out.spool!.bytes).toBe(512 * 1024 + 512 * 1024 + 1);
    expect(out.headers.get("content-length")).toBeNull();
    const bytes = new Uint8Array(await (out.body as File).arrayBuffer());
    expect(bytes.length).toBe(1024 * 1024 + 1);
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("aaaaa");
    expect(new TextDecoder().decode(bytes.slice(-1))).toBe("b");
    await out.spool!.release();
  });

  it("fails honestly at the memory cap when the spool is unavailable (the stream is consumed)", async () => {
    setReplayCapMb(1);
    setSpoolRootForTests(null);
    await expect(
      replayableInit(
        {
          method: "POST",
          headers: new Headers(),
          body: streamOf(["a".repeat(512 * 1024), "b".repeat(512 * 1024 + 1)]),
        },
        { relayPossible: true, relayFilePossible: true, spoolAuthorized: true },
      ),
    ).rejects.toThrow("request body exceeds the replay buffer cap");
  });

  it("never spools for a wisp-routed request (relayFilePossible stays unset)", async () => {
    setSpoolRootForTests(spoolTestRoot());
    const init = {
      method: "POST",
      headers: new Headers({ "content-length": String(64 * 1024 * 1024) }),
      body: streamOf(["x"]),
    };
    const out = await replayableInit(init, { relayPossible: true, spoolAuthorized: true });
    /* wisp keeps the documented paths: one-shot streaming, never a File */
    expect(out).toBe(init);
  });
});

/* #556 follow-up: the spool is the default upload-replay path, so the
   hop LOOP (not only replayableInit) must follow over-cap redirects
   with byte-identical replay. These cases drive the real handleFetch
   hop chain against the in-memory spool root; the cap is tightened so
   the unit stays fast (the 32 MiB default is covered by the e2e
   suite). */
describe("hop loop replays over-cap spooled bodies (#556 follow-up)", () => {
  const ORIGIN = "https://w.example.org";
  const HALF = 512 * 1024;

  /* deterministic 1.5 MiB pattern: an announced content-length over the
     tightened 1 MiB cap, which is also the real page-traffic shape
     once Chromium's missing Content-Length is taken into account */
  const pattern = (n: number): Uint8Array => {
    const u8 = new Uint8Array(n);
    for (let i = 0; i < n; i++) u8[i] = (i * 7 + 13) & 255;
    return u8;
  };
  const N = HALF * 3;

  const sha256 = async (b: unknown): Promise<string> => {
    const bytes = b instanceof ArrayBuffer ? new Uint8Array(b) : (b as Uint8Array);
    const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as ArrayBuffer);
    return Array.from(new Uint8Array(digest)).map((x) => x.toString(16).padStart(2, "0")).join("");
  };

  const mkPostEvent = (target: string, body: unknown, headers: Headers) => {
    const armed: Promise<Response>[] = [];
    const awaited: Promise<unknown>[] = [];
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
      clientId: "spool-hop",
      resultingClientId: "spool-hop-new",
      respondWith: (p: Promise<Response>) => void armed.push(p),
      waitUntil: (p: Promise<unknown>) => void awaited.push(p),
    } as unknown as FetchEvent;
    return { ev, armed, awaited };
  };

  beforeEach(() => { navLoopResetForTests();
    hopMock.urls = [];
    hopMock.inits = [];
    hopMock.queue = [];
    hopMock.failCall = null;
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
    setReplayCapMb(32);
    setSpoolRootForTests(null);
    setSpoolUploads(true);
  });

  const runTwoHops = async (code: 307 | 308) => {
    setReplayCapMb(1);
    setSpoolUploads(true);
    setSpoolRootForTests(spoolTestRoot());
    const expected = await sha256(pattern(N));
    hopMock.queue = [
      new Response(null, { status: code, headers: { location: "https://site.example/next" } }),
      new Response(null, { status: code, headers: { location: "https://site.example/final" } }),
      new Response("ok", { headers: { "content-type": "text/plain" } }),
    ];
    const { ev, armed, awaited } = mkPostEvent(
      "https://site.example/upload",
      streamOf([pattern(HALF), pattern(HALF), pattern(HALF)]),
      new Headers({ "content-length": String(N), "content-type": "application/octet-stream" }),
    );
    handleFetch(ev);
    const served = await armed[0]!;
    /* settle the fetch-event lifetime: the spool release rides waitUntil */
    await Promise.allSettled(awaited);
    expect(served.status).toBe(200);
    expect(hopMock.urls).toEqual([
      "https://site.example/upload",
      "https://site.example/next",
      "https://site.example/final",
    ]);
    expect(hopMock.inits.map((i) => i?.method)).toEqual(["POST", "POST", "POST"]);
    /* #556 relay follow-up: every hop carried the spooled File itself
       (the relay port takes it by structured clone; a wisp dispatch
       materializes its own bounded copy via transport-body.ts),
       byte-identical: the announced length was replaced by the
       spooled truth */
    for (const init of hopMock.inits) {
      expect(init?.body).toBeInstanceOf(File);
      const bytes = new Uint8Array(await (init?.body as File).arrayBuffer());
      expect(await sha256(bytes)).toBe(expected);
      expect((init?.body as File).size).toBe(N);
    }
  };

  it("follows an over-cap announced 307 through two hops with body-hash equality", async () => {
    await runTwoHops(307);
  });

  it("follows an over-cap announced 308 through two hops with body-hash equality", async () => {
    await runTwoHops(308);
  });

  it("the spool authorization is on by default (the opt-out is the zl:config false)", () => {
    expect(spoolUploadsEnabled()).toBe(true);
  });

  /* #514 regression: the re-issue path replays the SAME buffered copy
     across the full hop cap - byte equality on every re-issue, and the
     original request stream is never handed to the transport again
     (every hop body is the one ArrayBuffer, by reference). */
  it("replays a 307 POST across the 10-hop cap byte-identically without re-consuming the original stream", async () => {
    setSpoolUploads(false); /* pure memory replay, no OPFS in the loop */
    setSpoolRootForTests(null);
    const expected = await sha256(pattern(N));
    hopMock.queue = [];
    for (let i = 0; i < 10; i++) {
      hopMock.queue.push(
        new Response(null, {
          status: 307,
          headers: { location: "https://site.example/hop" + (i + 1) },
        }),
      );
    }
    hopMock.queue.push(new Response("ok", { headers: { "content-type": "text/plain" } }));
    const { ev, armed } = mkPostEvent(
      "https://site.example/upload",
      streamOf([pattern(HALF), pattern(HALF), pattern(HALF)]),
      new Headers({ "content-type": "application/octet-stream" }),
    );
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    /* initial request + MAX_REDIRECT_HOPS re-issues */
    expect(hopMock.urls).toHaveLength(11);
    expect(hopMock.urls[0]).toBe("https://site.example/upload");
    expect(hopMock.urls[10]).toBe("https://site.example/hop10");
    const bodies = hopMock.inits.map((i) => i?.body);
    for (const b of bodies) {
      expect(b).toBeInstanceOf(ArrayBuffer); /* never a (consumed) stream */
      expect(await sha256(b)).toBe(expected);
      expect((b as ArrayBuffer).byteLength).toBe(N);
    }
    /* one shared buffered copy: the loop re-issues the identical
       instance instead of re-reading the original stream */
    for (const b of bodies) expect(b).toBe(bodies[0]);
  });

  /* #514: an upstream failure on a RE-ISSUE hop is a bounded,
     attributable diagnostic (hop index + the status that redirected),
     never a body and never a URL. */
  it("records a bounded UPSTREAM warning when a re-issue hop fails, then serves the honest error", async () => {
    setSpoolUploads(false);
    setSpoolRootForTests(null);
    hopMock.queue = [
      new Response(null, { status: 307, headers: { location: "https://site.example/next" } }),
    ];
    hopMock.failCall = 2; /* the first RE-ISSUE, not the initial fetch */
    const before = DIAG.snapshot(0).events.length;
    const { ev, armed } = mkPostEvent(
      "https://site.example/upload",
      streamOf([pattern(HALF)]),
      new Headers({ "content-type": "application/octet-stream" }),
    );
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(502); /* the honest error strand */
    const events = DIAG.snapshot(0).events.slice(before);
    const hopFailure = events.find(
      (e) =>
        e.category === "UPSTREAM" &&
        e.stage === "REDIRECT_HOP" &&
        e.cause === "upstream" &&
        /re-issue hop 1 failed upstream \(redirected by 307\)/.test(e.message),
    );
    expect(hopFailure).toBeDefined();
    /* no bodies, no URLs in the bounded message */
    expect(hopFailure!.message).not.toMatch(/site\.example|upload|zl-redir/);
  });
});
