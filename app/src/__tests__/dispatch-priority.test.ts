/* #730 perf pass: the wisp dispatch gate's two-tier waiter queues.
   When all 128 slots are held, a critical (document/script/style)
   request must wake ahead of already-queued normal requests when a slot
   frees, so the paint-critical path is not stuck behind telemetry during
   a first-load burst. FIFO within each tier; the fail-open wait budget
   still bounds every waiter. The vendored module is mocked (same pattern
   as transport-burst-gate.test.ts): these tests exercise the gate's
   wake order, not the wasm transport. */

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  fetchImpl: (_d: string, _i?: RequestInit): Promise<Response> => new Promise<Response>(() => {}),
  calls: [] as string[],
}));

vi.mock("../libcurl-transport-vendored", () => ({
  uploadStreamingSupported: () => false,
  init: async () => {},
  fetch: (d: string, i?: RequestInit) => {
    h.calls.push(d);
    return h.fetchImpl(d, i);
  },
  isConnectClassError: () => false,
  reset: () => {},
  setEngine: () => {},
  currentEngine: () => "libcurl",
  openWebSocket: () => {
    throw new Error("not used here");
  },
}));

import { transportResetForTests, wispTransport } from "../transport";
import { relayUnregisterForTests } from "../relayfetch";

const tick = async (): Promise<void> => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

beforeEach(() => {
  relayUnregisterForTests();
  transportResetForTests(30_000, 60_000); /* long budgets: no fail-open in these cases */
  h.calls = [];
});

describe("dispatch gate priority (#730)", () => {
  it("a high-priority waiter wakes ahead of queued normal waiters when a slot frees", async () => {
    const resolvers: Array<() => void> = [];
    let holding = true;
    h.fetchImpl = () =>
      new Promise<Response>((resolve) => {
        if (holding) resolvers.push(() => resolve(new Response("ok")));
        else resolve(new Response("ok"));
      });
    /* fill all 128 slots with held dispatches */
    const held = Array.from({ length: 128 }, (_, i) =>
      wispTransport.fetch("https://a.example/hold" + i).then((r) => r.text()));
    await tick();
    expect(h.calls.length).toBe(128);
    /* queue five normal waiters, then one critical */
    const normal = Array.from({ length: 5 }, (_, i) =>
      wispTransport.fetch("https://a.example/n" + i).then((r) => r.text()));
    const critical = wispTransport.fetch("https://a.example/doc", undefined, undefined, { priority: "high" }).then((r) => r.text());
    await tick();
    expect(h.calls.length).toBe(128); /* all queued, none dispatched */
    /* free one slot: the critical waiter must take it, not the normal head */
    holding = false;
    resolvers[0]();
    await tick();
    /* the freed slot went to the critical waiter first (the cascade may
       dispatch further normal waiters as released slots recycle) */
    expect(h.calls[128]).toBe("https://a.example/doc");
    /* cleanup: release everything */
    for (const r of resolvers) r();
    await Promise.all([...held, ...normal, critical]);
  });

  it("FIFO within the normal tier is preserved", async () => {
    const resolvers: Array<() => void> = [];
    let holding = true;
    h.fetchImpl = () =>
      new Promise<Response>((resolve) => {
        if (holding) resolvers.push(() => resolve(new Response("ok")));
        else resolve(new Response("ok"));
      });
    const held = Array.from({ length: 128 }, (_, i) =>
      wispTransport.fetch("https://a.example/hold" + i).then((r) => r.text()));
    await tick();
    const normal = Array.from({ length: 3 }, (_, i) =>
      wispTransport.fetch("https://a.example/n" + i).then((r) => r.text()));
    await tick();
    holding = false;
    resolvers[0]();
    await tick();
    expect(h.calls[128]).toBe("https://a.example/n0");
    resolvers[1]();
    await tick();
    expect(h.calls[129]).toBe("https://a.example/n1");
    for (const r of resolvers) r();
    await Promise.all([...held, ...normal]);
  });

  it("default priority is normal: a queued high waiter still wins over later normal ones, earlier normal ones keep their place", async () => {
    const resolvers: Array<() => void> = [];
    let holding = true;
    h.fetchImpl = () =>
      new Promise<Response>((resolve) => {
        if (holding) resolvers.push(() => resolve(new Response("ok")));
        else resolve(new Response("ok"));
      });
    const held = Array.from({ length: 128 }, (_, i) =>
      wispTransport.fetch("https://a.example/hold" + i).then((r) => r.text()));
    await tick();
    const n0 = wispTransport.fetch("https://a.example/n0").then((r) => r.text());
    const hi = wispTransport.fetch("https://a.example/s.js", undefined, undefined, { priority: "high" }).then((r) => r.text());
    const n1 = wispTransport.fetch("https://a.example/n1").then((r) => r.text());
    await tick();
    holding = false;
    resolvers[0]();
    await tick();
    /* high jumps the queue even though it queued after n0 */
    expect(h.calls[128]).toBe("https://a.example/s.js");
    resolvers[1]();
    await tick();
    expect(h.calls[129]).toBe("https://a.example/n0");
    for (const r of resolvers) r();
    await Promise.all([...held, n0, hi, n1]);
  });
});
