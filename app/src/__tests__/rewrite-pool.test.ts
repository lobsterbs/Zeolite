import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/* #818: the rewrite pool's contract, pinned with a FakeWorker: spawn
   sizing (one worker per POOL_SPAWN_RATIO in flight, hard cap
   POOL_MAX_WORKERS), least-loaded round-robin spread, the memory
   governor, saturation fallback (null), fail-open on worker error /
   job error / timeout / spawn throw / missing Worker global, respawn
   after a failure, and N concurrent pooled rewrites completing with
   their payloads intact. */

const MiB = 1024 * 1024;

class FakeWorker {
  static instances: FakeWorker[] = [];
  static autoReady = true;
  static autoAnswer = true;
  onmessage: ((ev: { data: any }) => void) | null = null;
  onerror: ((ev?: any) => void) | null = null;
  posted: any[] = [];
  terminated = false;
  constructor(public url: string, public opts?: any) {
    FakeWorker.instances.push(this);
    queueMicrotask(() => {
      if (FakeWorker.autoReady) this.onmessage?.({ data: { ready: true } });
    });
  }
  postMessage(msg: any): void {
    this.posted.push(msg);
    if (!FakeWorker.autoAnswer) return;
    queueMicrotask(() => this.onmessage?.({ data: { id: msg.id, out: "R" + msg.js.length, events: "", globalsFailed: -1 } }));
  }
  terminate(): void {
    this.terminated = true;
  }
  fail(): void {
    this.onerror?.();
  }
  answer(id: number, data: any): void {
    this.onmessage?.({ data: { id, ...data } });
  }
}

const job = (n = 1) => ({
  js: "x".repeat(n),
  origin: "https://engine.example",
  base: "https://site.example/app.js",
  prefix: "/j/",
  scheme: "b64u",
  key: undefined,
  flags: {
    locationMode: "legacy",
    locationMaxBytes: 2097152,
    originPinningSkip: false,
    literalUnescape: false,
    evalRewrite: false,
    literalSplitOff: false,
    antiframeComputed: false,
    metaDest: null,
  },
});

import {
  governorAllows,
  poolRewrite,
  poolStats,
  resetPoolForTests,
  POOL_JOB_TIMEOUT_MS,
  POOL_MAX_INFLIGHT,
  POOL_MAX_WORKERS,
  POOL_MEMORY_BUDGET,
  POOL_SPAWN_RATIO,
  WORKER_WASM_MEM,
} from "../rewrite-pool";

beforeEach(() => {
  FakeWorker.instances = [];
  FakeWorker.autoReady = true;
  FakeWorker.autoAnswer = true;
  resetPoolForTests();
  vi.stubGlobal("self", { location: { origin: "https://engine.example", href: "https://engine.example/sw.js" } });
  vi.stubGlobal("Worker", FakeWorker);
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetPoolForTests();
});

/* Answer every posted job on every fake worker (manual mode). */
const settle = async (ps: Promise<unknown>[]) => {
  for (const wk of FakeWorker.instances) {
    for (const m of wk.posted) wk.answer(m.id, { out: "R" + m.js.length, events: "", globalsFailed: -1 });
  }
  return Promise.allSettled(ps);
};

describe("#818 pool sizing and governor", () => {
  it("spawns one worker per ratio of in-flight rewrites, capped at POOL_MAX_WORKERS", async () => {
    FakeWorker.autoAnswer = false;
    const ps: Promise<unknown>[] = [];
    for (let i = 0; i < POOL_MAX_INFLIGHT + 1; i++) ps.push(poolRewrite(job(100)));
    expect(FakeWorker.instances.length).toBe(POOL_MAX_WORKERS);
    /* The least-loaded spread puts exactly POOL_SPAWN_RATIO jobs on each. */
    for (const wk of FakeWorker.instances) expect(wk.posted.length).toBe(POOL_SPAWN_RATIO);
    /* The job past the saturation point falls back (null). */
    await expect(ps[POOL_MAX_INFLIGHT]).resolves.toBeNull();
    const settled = await settle(ps.slice(0, POOL_MAX_INFLIGHT));
    for (const s of settled) expect(s.status).toBe("fulfilled");
    expect(poolStats().inFlight).toBe(0);
  });

  it("the governor budgets worker wasm allowances plus retained bytes", () => {
    expect(governorAllows(0, 0)).toBe(true);
    expect(governorAllows(POOL_MAX_WORKERS - 1, 0)).toBe(true);
    const room = POOL_MEMORY_BUDGET - POOL_MAX_WORKERS * WORKER_WASM_MEM;
    expect(governorAllows(POOL_MAX_WORKERS - 1, room)).toBe(true);
    expect(governorAllows(POOL_MAX_WORKERS - 1, room + 1)).toBe(false);
  });

  it("the governor refuses a fourth worker when in-flight bodies eat the budget", async () => {
    FakeWorker.autoAnswer = false;
    const ps: Promise<unknown>[] = [];
    /* 15 jobs of 5 MiB retain 75 MiB; a 4th worker (128 MiB of wasm
       allowances) plus 75 MiB would exceed the 192 MiB budget. */
    for (let i = 0; i < POOL_MAX_INFLIGHT; i++) ps.push(poolRewrite(job(5 * MiB)));
    expect(FakeWorker.instances.length).toBe(POOL_MAX_WORKERS - 1);
    await settle(ps);
  });
});

describe("#818 pool fail-open", () => {
  it("resolves null when no Worker constructor exists", async () => {
    vi.stubGlobal("Worker", undefined);
    await expect(poolRewrite(job())).resolves.toBeNull();
  });

  it("resolves null when the spawn throws", async () => {
    vi.stubGlobal("Worker", class {
      constructor() {
        throw new Error("nope");
      }
    });
    await expect(poolRewrite(job())).resolves.toBeNull();
  });

  it("a job error rejects that job but keeps the worker", async () => {
    FakeWorker.autoAnswer = false;
    const p = poolRewrite(job());
    const wk = FakeWorker.instances[0];
    wk.answer(wk.posted[0].id, { err: "boom" });
    await expect(p).rejects.toThrow("boom");
    expect(wk.terminated).toBe(false);
    expect(poolStats().workers).toBe(1);
    FakeWorker.autoAnswer = true;
    await expect(poolRewrite(job(7))).resolves.toEqual({ out: "R7", events: "", globalsFailed: -1 });
  });

  it("a worker error terminates it, rejects its jobs, and the next call respawns", async () => {
    FakeWorker.autoAnswer = false;
    const p = poolRewrite(job());
    const wk = FakeWorker.instances[0];
    wk.fail();
    await expect(p).rejects.toThrow("worker error event");
    expect(wk.terminated).toBe(true);
    expect(poolStats().workers).toBe(0);
    FakeWorker.autoAnswer = true;
    await expect(poolRewrite(job(3))).resolves.toEqual({ out: "R3", events: "", globalsFailed: -1 });
    expect(FakeWorker.instances.length).toBe(2);
  });

  it("a job timeout terminates the worker and rejects", async () => {
    vi.useFakeTimers();
    try {
      FakeWorker.autoAnswer = false;
      const p = poolRewrite(job());
      const settled = p.then(() => "ok", (e: Error) => String(e));
      vi.advanceTimersByTime(POOL_JOB_TIMEOUT_MS + 1);
      await expect(settled).resolves.toMatch(/timeout/);
      expect(FakeWorker.instances[0].terminated).toBe(true);
      expect(poolStats().workers).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("#818 pooled rewrites complete with payloads intact", () => {
  it("N concurrent jobs each get their own body back and the job fields ride along", async () => {
    const sizes = [1, 2, 3, 5, 8, 13, 21, 34];
    const ps = sizes.map((n) => poolRewrite(job(n * 1000)));
    const rs = await Promise.all(ps);
    expect(rs.map((r) => (r ? r.out : ""))).toEqual(sizes.map((n) => "R" + n * 1000));
    const allPosted = FakeWorker.instances.flatMap((wk) => wk.posted);
    expect(allPosted.length).toBe(sizes.length);
    for (const m of allPosted) {
      expect(m.origin).toBe("https://engine.example");
      expect(m.base).toBe("https://site.example/app.js");
      expect(m.prefix).toBe("/j/");
      expect(m.scheme).toBe("b64u");
      expect(m.flags.locationMode).toBe("legacy");
    }
    expect(poolStats().inFlight).toBe(0);
    expect(poolStats().inFlightBytes).toBe(0);
  });
});
