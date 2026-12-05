import { describe, expect, it } from "vitest";
import { makeSingleFlight, singleFlightKey } from "../request";

/* #730 perf pass: single-flight coalescing of identical in-flight
   idempotent fetches at the upstreamFetch choke point. The oracle is
   the run-call count and the per-waiter body streams - no timers, no
   network: run() is the injected upstream. */

const tick = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};

const hdrs = (extra: Record<string, string> = {}): Headers =>
  new Headers({ accept: "*/*", ...extra });

describe("singleFlightKey", () => {
  it("keys GET/HEAD by method, url and the wire-relevant headers", () => {
    const a = singleFlightKey("GET", "https://x.example/a.js", hdrs(), null);
    const b = singleFlightKey("get", "https://x.example/a.js", hdrs(), null);
    expect(a).not.toBeNull();
    expect(a).toBe(b); /* method case-insensitive */
    expect(singleFlightKey("HEAD", "https://x.example/a.js", hdrs(), null)).not.toBe(a);
    expect(singleFlightKey("GET", "https://x.example/b.js", hdrs(), null)).not.toBe(a);
    expect(singleFlightKey("GET", "https://x.example/a.js", hdrs({ cookie: "s=1" }), null)).not.toBe(a);
    expect(singleFlightKey("GET", "https://x.example/a.js", hdrs({ accept: "text/html" }), null)).not.toBe(a);
    expect(singleFlightKey("GET", "https://x.example/a.js", hdrs({ range: "bytes=0-1" }), null)).not.toBe(a);
    expect(singleFlightKey("GET", "https://x.example/a.js", hdrs({ authorization: "Bearer t" }), null)).not.toBe(a);
  });

  it("never coalesces non-idempotent methods or body-carrying requests", () => {
    expect(singleFlightKey("POST", "https://x.example/api", hdrs(), null)).toBeNull();
    expect(singleFlightKey("GET", "https://x.example/a.js", hdrs(), "body")).toBeNull();
    expect(singleFlightKey("GET", "https://x.example/a.js", hdrs(), new ArrayBuffer(4))).toBeNull();
  });
});

describe("makeSingleFlight (#730 single-flight)", () => {
  it("coalesces identical in-flight keys into one run; every waiter gets the full body", async () => {
    const sf = makeSingleFlight();
    let runs = 0;
    const run = (sig: AbortSignal): Promise<Response> => {
      runs++;
      expect(sig.aborted).toBe(false);
      return Promise.resolve(new Response("payload-123", { status: 200, headers: { "content-type": "text/plain" } }));
    };
    const key = singleFlightKey("GET", "https://x.example/a.js", hdrs(), null)!;
    const out = await Promise.all([
      sf(key, undefined, run),
      sf(key, undefined, run),
      sf(key, undefined, run),
    ]);
    expect(runs).toBe(1);
    for (const r of out) {
      expect(r.status).toBe(200);
      expect(await r.text()).toBe("payload-123");
    }
  });

  it("different keys run separately; a null key bypasses coalescing", async () => {
    const sf = makeSingleFlight();
    let runs = 0;
    const run = (): Promise<Response> => {
      runs++;
      return Promise.resolve(new Response("x"));
    };
    await Promise.all([
      sf("k1", undefined, run),
      sf("k2", undefined, run),
      sf(null, undefined, run),
    ]);
    expect(runs).toBe(3);
  });

  it("a settled entry is forgotten: the next call after settle runs again", async () => {
    const sf = makeSingleFlight();
    let runs = 0;
    const run = (): Promise<Response> => {
      runs++;
      return Promise.resolve(new Response("x"));
    };
    await sf("k", undefined, run);
    await sf("k", undefined, run);
    expect(runs).toBe(2);
  });

  it("a run failure rejects every waiter with the same error", async () => {
    const sf = makeSingleFlight();
    let runs = 0;
    const run = (): Promise<Response> => {
      runs++;
      return Promise.reject(new Error("upstream 502"));
    };
    const results = await Promise.allSettled([
      sf("k", undefined, run),
      sf("k", undefined, run),
    ]);
    expect(runs).toBe(1);
    expect(results.every((r) => r.status === "rejected" && String((r as PromiseRejectedResult).reason).includes("502"))).toBe(true);
  });

  it("a null body (HEAD/204/304) hands every waiter its own Response", async () => {
    const sf = makeSingleFlight();
    let runs = 0;
    const run = (): Promise<Response> => {
      runs++;
      return Promise.resolve(new Response(null, { status: 204 }));
    };
    const [a, b] = await Promise.all([
      sf("k", undefined, run),
      sf("k", undefined, run),
    ]);
    expect(runs).toBe(1);
    expect(a.status).toBe(204);
    expect(b.status).toBe(204);
    expect(await a.text()).toBe("");
    expect(await b.text()).toBe("");
  });

  it("carries rawHeaders onto every waiter response (cookie jar reads them)", async () => {
    const sf = makeSingleFlight();
    const run = (): Promise<Response> => {
      const r = new Response("x", { status: 200 });
      (r as Response & { rawHeaders?: Array<[string, string]> }).rawHeaders = [["set-cookie", "a=b"]];
      return Promise.resolve(r);
    };
    const [a, b] = await Promise.all([
      sf("k", undefined, run),
      sf("k", undefined, run),
    ]);
    expect((a as Response & { rawHeaders?: Array<[string, string]> }).rawHeaders).toEqual([["set-cookie", "a=b"]]);
    expect((b as Response & { rawHeaders?: Array<[string, string]> }).rawHeaders).toEqual([["set-cookie", "a=b"]]);
  });

  it("one waiter's abort does not cancel the shared run; all waiters aborting does", async () => {
    const sf = makeSingleFlight();
    const signals: AbortSignal[] = [];
    const run = (sig: AbortSignal): Promise<Response> => {
      signals.push(sig);
      return new Promise<Response>((resolve) => {
        sig.addEventListener("abort", () => resolve(new Response("aborted-run", { status: 200 })));
        setTimeout(() => resolve(new Response("done", { status: 200 })), 50);
      });
    };
    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = sf("k", c1.signal, run);
    const p2 = sf("k", c2.signal, run);
    await tick();
    c1.abort(); /* one of two waiters gone: the shared run must survive */
    await tick();
    expect(signals[0].aborted).toBe(false);
    c2.abort(); /* last waiter gone: now the shared run aborts */
    await tick();
    expect(signals[0].aborted).toBe(true);
    await expect(p1).rejects.toThrow();
    await expect(p2).rejects.toThrow();
  });

  it("a waiter joining with an already-aborted signal fails honestly without joining", async () => {
    const sf = makeSingleFlight();
    let runs = 0;
    const run = (): Promise<Response> => {
      runs++;
      return Promise.resolve(new Response("x"));
    };
    const c = new AbortController();
    c.abort();
    await expect(sf("k", c.signal, run)).rejects.toThrow();
    expect(runs).toBe(0);
  });
});
