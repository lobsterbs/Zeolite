import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RELAY_HEADER_DEADLINE_MS,
  RELAY_QUEUE_DEADLINE_MS,
  RELAY_RIDE_MAX_CONCURRENT,
  RELAY_RIDE_TOKENS,
  relayFetch,
  relayRegister,
  relayRideResetForTests,
  relayRideStats,
} from "../relayfetch";

/* #730 (2026-12-02 discriminator, samples 1 and 2): a relay-routed
   page load bursts past the relay endpoint's published bounds (48
   concurrent connects, 600 per 10 s per client IP; live-measured on
   discord.com/login: ~2,500 rides, 4,700 HTTP 429s, 86 503s), so the
   endpoint answered 429/503 and the embedder shell retried in a
   storm. The engine now paces its own relay dispatches: FIFO under a
   concurrency cap and a token bucket sized under the endpoint's
   bounds, and a queued ride that never dispatches is honest
   pre-dispatch evidence (fallback, never a duplicated request). */

class FakePort {
  onmessage: ((ev: MessageEvent) => void) | null = null;
  posted: unknown[] = [];
  postMessage(data: unknown): void {
    this.posted.push(data);
  }
  deliver(m: unknown): void {
    this.onmessage?.(new MessageEvent("message", { data: m }));
  }
}

function reg(): FakePort {
  const p = new FakePort();
  relayRegister(p as unknown as MessagePort);
  return p;
}

function head(rid: number) {
  return { type: "zl:relayHead", rid, status: 200, statusText: "OK", headers: [["content-type", "text/html"]] };
}

function rides(p: FakePort): Array<{ rid: number; dest?: string }> {
  return p.posted.filter((m) => (m as { type?: string }).type === "zl:fetchRelay") as Array<{ rid: number; dest?: string }>;
}

async function settle(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0));
}

/* Answer every ride not yet answered; the settle hop lets freshly
   dispatched tail rides post their frames. */
async function drain(p: FakePort, answered: Set<number>): Promise<void> {
  for (const f of rides(p)) {
    if (answered.has(f.rid)) continue;
    answered.add(f.rid);
    p.deliver(head(f.rid));
    p.deliver({ type: "zl:relayEnd", rid: f.rid });
  }
  await settle();
}

function burst(n: number, tag: string, signal?: AbortSignal): Promise<Response | null>[] {
  return Array.from({ length: n }, (_, i) =>
    relayFetch("https://" + tag + ".example/" + i, { method: "GET", headers: new Headers(), signal }, tag + i),
  );
}

beforeEach(() => {
  relayRideResetForTests();
});

afterEach(() => {
  relayRideResetForTests();
  vi.useRealTimers();
});

describe("relay dispatch-gate pacing (#730)", () => {
  it("dispatches only the first RELAY_RIDE_MAX_CONCURRENT rides of a burst; the rest queue FIFO", async () => {
    const p = reg();
    const pending = burst(RELAY_RIDE_MAX_CONCURRENT + 20, "x");
    await settle();
    expect(rides(p).length).toBe(RELAY_RIDE_MAX_CONCURRENT);
    expect(rides(p).map((f) => f.dest)).toEqual(
      Array.from({ length: RELAY_RIDE_MAX_CONCURRENT }, (_, i) => "https://x.example/" + i),
    );
    const stats = relayRideStats();
    expect(stats.inflight).toBe(RELAY_RIDE_MAX_CONCURRENT);
    expect(stats.queued).toBe(20);
    expect(stats.tokens).toBeGreaterThanOrEqual(RELAY_RIDE_TOKENS - RELAY_RIDE_MAX_CONCURRENT);
    const answered = new Set<number>();
    for (let round = 0; round < 8; round++) await drain(p, answered);
    expect(await Promise.all(pending)).toHaveLength(RELAY_RIDE_MAX_CONCURRENT + 20);
  });

  it("frees a slot at the first frame: a queued ride dispatches when a head arrives", async () => {
    const p = reg();
    const pending = burst(RELAY_RIDE_MAX_CONCURRENT + 1, "x");
    await settle();
    expect(rides(p).length).toBe(RELAY_RIDE_MAX_CONCURRENT);
    p.deliver(head(rides(p)[0].rid));
    p.deliver({ type: "zl:relayEnd", rid: rides(p)[0].rid });
    await settle();
    expect(rides(p).length).toBe(RELAY_RIDE_MAX_CONCURRENT + 1);
    const answered = new Set<number>([rides(p)[0].rid]);
    for (let round = 0; round < 8; round++) await drain(p, answered);
    expect(await Promise.all(pending)).toHaveLength(RELAY_RIDE_MAX_CONCURRENT + 1);
  });

  it("bounds the dispatch rate: past the burst tokens, rides proceed only at the refill pace", async () => {
    vi.useFakeTimers();
    relayRideResetForTests();
    const p = reg();
    const total = RELAY_RIDE_TOKENS + 40;
    const pending = burst(total, "x");
    const answered = new Set<number>();
    for (let round = 0; round < 500; round++) {
      await vi.advanceTimersByTimeAsync(0);
      for (const f of rides(p)) {
        if (answered.has(f.rid)) continue;
        answered.add(f.rid);
        p.deliver(head(f.rid));
        p.deliver({ type: "zl:relayEnd", rid: f.rid });
      }
      if (answered.size >= RELAY_RIDE_TOKENS) break;
    }
    expect(answered.size).toBe(RELAY_RIDE_TOKENS);
    /* no time has passed: nothing more dispatches inside the window */
    await vi.advanceTimersByTimeAsync(0);
    expect(rides(p).length).toBe(RELAY_RIDE_TOKENS);
    /* after the window refills, the queued tail proceeds */
    await vi.advanceTimersByTimeAsync(10_000);
    for (let round = 0; round < 500; round++) {
      await vi.advanceTimersByTimeAsync(0);
      for (const f of rides(p)) {
        if (answered.has(f.rid)) continue;
        answered.add(f.rid);
        p.deliver(head(f.rid));
        p.deliver({ type: "zl:relayEnd", rid: f.rid });
      }
      if (answered.size >= total) break;
    }
    expect(answered.size).toBe(total);
    expect(await Promise.all(pending)).toHaveLength(total);
  });

  it("resolves null on the queue deadline breach: honest pre-dispatch fallback, no frame sent", async () => {
    vi.useFakeTimers();
    relayRideResetForTests();
    const p = reg();
    const busy = burst(RELAY_RIDE_MAX_CONCURRENT, "busy");
    await vi.advanceTimersByTimeAsync(0);
    expect(rides(p).length).toBe(RELAY_RIDE_MAX_CONCURRENT);
    const queued = relayFetch("https://x.example/late", { method: "GET", headers: new Headers() }, "q1");
    await vi.advanceTimersByTimeAsync(0);
    expect(rides(p).length).toBe(RELAY_RIDE_MAX_CONCURRENT);
    await vi.advanceTimersByTimeAsync(RELAY_QUEUE_DEADLINE_MS + 1);
    await expect(queued).resolves.toBeNull();
    expect(rides(p).length).toBe(RELAY_RIDE_MAX_CONCURRENT);
    expect(relayRideStats().inflight).toBe(RELAY_RIDE_MAX_CONCURRENT);
    /* the busy rides keep their slots until their own header deadline */
    await vi.advanceTimersByTimeAsync(RELAY_HEADER_DEADLINE_MS);
    const done = await Promise.all(busy);
    expect(done.every((r) => r === null)).toBe(true);
    expect(relayRideStats().inflight).toBe(0);
  });

  it("drops a queued ride on caller abort: rejects with AbortError and never dispatches it", async () => {
    const p = reg();
    const busy = burst(RELAY_RIDE_MAX_CONCURRENT, "busy");
    await settle();
    expect(rides(p).length).toBe(RELAY_RIDE_MAX_CONCURRENT);
    const ac = new AbortController();
    const gone = relayFetch("https://x.example/gone", { method: "GET", headers: new Headers(), signal: ac.signal }, "g1");
    await settle();
    expect(rides(p).length).toBe(RELAY_RIDE_MAX_CONCURRENT);
    ac.abort();
    await expect(gone).rejects.toMatchObject({ name: "AbortError" });
    expect(rides(p).some((f) => f.dest === "https://x.example/gone")).toBe(false);
    /* freeing slots admits the next queued ride, not the aborted one */
    const next = relayFetch("https://x.example/next", { method: "GET", headers: new Headers() }, "g2");
    await settle();
    expect(rides(p).length).toBe(RELAY_RIDE_MAX_CONCURRENT);
    const answered = new Set<number>();
    for (let round = 0; round < 8; round++) await drain(p, answered);
    expect(rides(p).some((f) => f.dest === "https://x.example/next")).toBe(true);
    const all = await Promise.all([...busy, next]);
    expect(all).toHaveLength(RELAY_RIDE_MAX_CONCURRENT + 1);
  });
});