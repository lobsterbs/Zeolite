/* #733 (Discord login burst, diag 2026-12-01): a first-load
   burst of about a thousand CONNECTs wedges the public relay; the
   silently dropped streams eat the full TTFB deadline, and the
   reset+retry rode the wedged wisp socket even while the storm
   cooldown those stalls armed said relay-first - so the honest 502s
   killed page chunks the site loader never retries. Two contracts
   pin the fix: the post-reset retry honors the cooldown
   (relay-first), and the dispatch gate bounds the burst without
   ever deadlocking it. The vendored module is mocked: these tests
   exercise the gate and the storm state machine, not the wasm
   transport. */

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  fetchImpl: (_d: string, _i?: RequestInit): Promise<Response> => new Promise<Response>(() => {}),
  calls: 0,
  inFlight: 0,
  peakInFlight: 0,
}));

vi.mock("../libcurl-transport-vendored", () => ({
  uploadStreamingSupported: () => false,
  init: async () => {},
  fetch: (d: string, i?: RequestInit) => {
    h.calls++;
    h.inFlight++;
    h.peakInFlight = Math.max(h.peakInFlight, h.inFlight);
    const p = h.fetchImpl(d, i);
    void p.then(() => { h.inFlight--; }, () => { h.inFlight--; });
    return p;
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
import { relayRegister } from "../relayfetch";

beforeEach(() => {
  transportResetForTests(15);
  h.calls = 0;
  h.inFlight = 0;
  h.peakInFlight = 0;
});

class FakePort {
  sent: unknown[] = [];
  onmessage: ((ev: MessageEvent) => void) | null = null;
  postMessage(m: unknown): void {
    this.sent.push(m);
    const rid = (m as { rid: number }).rid;
    const fire = (data: unknown) => this.onmessage?.(new MessageEvent("message", { data }));
    setTimeout(() => {
      fire({ type: "zl:relayHead", rid, status: 200, statusText: "OK", headers: [["content-type", "text/plain"]] });
      fire({ type: "zl:relayEnd", rid });
    }, 0);
  }
}

describe("dispatch gate (#733)", () => {
  it("bounds concurrent wisp dispatches; the queued tail drains as slots free", async () => {
    transportResetForTests(1000);
    h.fetchImpl = () => Promise.resolve(new Response("ok", { status: 200 }));
    const reqs = Array.from({ length: 400 }, (_, i) =>
      wispTransport.fetch("https://a.example/" + i).then((r) => r.text()));
    expect(await Promise.all(reqs)).toEqual(Array.from({ length: 400 }, () => "ok"));
    expect(h.calls).toBe(400);
    expect(h.peakInFlight).toBeLessThanOrEqual(128);
  });

  it("a waiter past its budget fails open - the gate can slow a burst, never deadlock one", async () => {
    transportResetForTests(200, 30);
    h.fetchImpl = () => new Promise<Response>(() => {});
    const reqs = Array.from({ length: 300 }, (_, i) =>
      wispTransport.fetch("https://a.example/" + i).then(() => "ok", (e: Error) => String(e)));
    await new Promise<void>((r) => setTimeout(r, 150));
    /* every request dispatched: the queued tail failed open past its budget */
    expect(h.calls).toBe(300);
    /* bounded settle: each dispatch stalls, resets, retries once, rejects */
    await Promise.allSettled(reqs);
    expect(h.calls).toBe(600);
  });
});

describe("retry honors the stall-storm cooldown (#733)", () => {
  it("a request whose stall arms the cooldown sends its retry relay-first", async () => {
    transportResetForTests(15);
    h.fetchImpl = () => new Promise<Response>(() => {});
    /* one wedged request contributes two stalls (attempt + retry) and
       rejects: the threshold is 3, so the cooldown is not armed yet */
    await Promise.allSettled([wispTransport.fetch("https://a.example/arm1")]);
    expect(h.calls).toBe(2);
    /* the next wedged request arms the cooldown with its own first
       stall; on the old code the post-reset retry still called the
       wisp fetcher directly (the bypass) and stalled twice more; on
       the new code the retry goes relay-first */
    relayRegister(new FakePort() as unknown as MessagePort);
    const resp = await wispTransport.fetch("https://a.example/arm2");
    expect(resp.status).toBe(200);
    expect(await resp.text()).toBe("");
    /* two wisp dispatches for the first request, exactly one for the
       second: its retry rode the relay */
    expect(h.calls).toBe(3);
  });
});
