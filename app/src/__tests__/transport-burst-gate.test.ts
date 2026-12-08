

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
import { relayRegister, relayUnregisterForTests } from "../relayfetch";

beforeEach(() => {
  relayUnregisterForTests();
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
    
    expect(h.calls).toBe(300);
    
    await Promise.allSettled(reqs);
    expect(h.calls).toBe(600);
  });
});

describe("retry honors the stall-storm cooldown (#733)", () => {
  it("a request whose stall arms the cooldown sends its retry relay-first", async () => {
    transportResetForTests(15);
    h.fetchImpl = () => new Promise<Response>(() => {});
    
    await Promise.allSettled([wispTransport.fetch("https://a.example/arm1")]);
    expect(h.calls).toBe(2);
    
    relayRegister(new FakePort() as unknown as MessagePort);
    const resp = await wispTransport.fetch("https://a.example/arm2");
    expect(resp.status).toBe(200);
    expect(await resp.text()).toBe("");
    
    expect(h.calls).toBe(3);
  });
});

describe("dispatch gate accounting (regression: gate wedge on engine 3.4.33, google.com 2026-12-02)", () => {
  it("a handed-off slot does not inflate the gate: after a >cap burst drains, the next request acquires immediately", async () => {
    transportResetForTests(1000, 50);
    const resolvers: Array<() => void> = [];
    h.fetchImpl = () => new Promise<Response>((res) => resolvers.push(() => res(new Response("ok", { status: 200 }))));
    const reqs = Array.from({ length: 256 }, (_, i) =>
      wispTransport.fetch("https://a.example/" + i).then((r) => r.text(), (e: Error) => String(e)));
    await new Promise<void>((r) => setTimeout(r, 10));
    expect(h.calls).toBe(128); /* 128 dispatched, 2 queued */
    
    for (let round = 0; round < 8 && resolvers.length; round++) {
      for (const res of resolvers.splice(0)) res();
      await new Promise<void>((r) => setTimeout(r, 5));
    }
    await Promise.all(reqs);
    await new Promise<void>((r) => setTimeout(r, 10));
    
    h.fetchImpl = () => Promise.resolve(new Response("ok", { status: 200 }));
    const before = h.calls;
    const probe = wispTransport.fetch("https://a.example/probe").then((r) => r.text());
    await new Promise<void>((r) => setTimeout(r, 10));
    expect(h.calls).toBe(before + 1); /* leaky code: probe still queued at 10ms */
    expect(await probe).toBe("ok");
    await new Promise<void>((r) => setTimeout(r, 80));
  });

  it("a failed-open waiter does not inflate the gate: after the holders drain, the next request acquires immediately", async () => {
    transportResetForTests(1000, 50);
    const holders: Array<() => void> = [];
    const extras: Array<() => void> = [];
    h.fetchImpl = (d: string) => {
      if (d.includes("/hold/")) return new Promise<Response>((res) => holders.push(() => res(new Response("ok", { status: 200 }))));
      if (d.includes("/extra/")) return new Promise<Response>((res) => extras.push(() => res(new Response("ok", { status: 200 }))));
      return Promise.resolve(new Response("ok", { status: 200 }));
    };
    const held = Array.from({ length: 128 }, (_, i) =>
      wispTransport.fetch("https://a.example/hold/" + i).then(() => "held", () => "err"));
    await new Promise<void>((r) => setTimeout(r, 10));
    expect(h.calls).toBe(128);
    const extraReqs = Array.from({ length: 128 }, (_, i) =>
      wispTransport.fetch("https://a.example/extra/" + i).then(() => "ok", () => "err"));
    await new Promise<void>((r) => setTimeout(r, 90)); 
    expect(h.calls).toBe(256);
    for (const res of holders.splice(0)) res();
    await Promise.allSettled(held);
    await new Promise<void>((r) => setTimeout(r, 10));
    
    const before = h.calls;
    const probe = wispTransport.fetch("https://a.example/probe2").then((r) => r.text());
    await new Promise<void>((r) => setTimeout(r, 10));
    expect(h.calls).toBe(before + 1); /* leaky code: probe still queued at 10ms */
    expect(await probe).toBe("ok");
    for (const res of extras.splice(0)) res();
    await Promise.allSettled(extraReqs);
    await new Promise<void>((r) => setTimeout(r, 10));
  });
});


describe("dispatch gate overflow rides the relay (#730/#733 residual)", () => {
  it("a waiter that fails open rides the relay when one is registered; the wisp never sees the overflow", async () => {
    transportResetForTests(1000, 30);
    relayRegister(new FakePort() as unknown as MessagePort);
    const holders: Array<() => void> = [];
    h.fetchImpl = (d: string) => {
      if (d.includes("/hold/")) return new Promise<Response>((res) => holders.push(() => res(new Response("ok", { status: 200 }))));
      return Promise.resolve(new Response("ok", { status: 200 }));
    };
    const held = Array.from({ length: 128 }, (_, i) =>
      wispTransport.fetch("https://a.example/hold/" + i).then(() => "held", () => "err"));
    await new Promise<void>((r) => setTimeout(r, 10));
    expect(h.calls).toBe(128);
    const extras = Array.from({ length: 50 }, (_, i) =>
      wispTransport.fetch("https://a.example/x/" + i).then((r) => r.status, (e: Error) => String(e)));
    await new Promise<void>((r) => setTimeout(r, 120));
    
    expect(h.calls).toBe(128);
    expect((await Promise.all(extras)).filter((s) => s === 200).length).toBe(50);
    for (const res of holders.splice(0)) res();
    await Promise.allSettled(held);
    await new Promise<void>((r) => setTimeout(r, 10));
  });

  it("a failed-open request releases no phantom slot: the gate still bounds the wisp after an overflow drains", async () => {
    transportResetForTests(1000, 30);
    const holders: Array<() => void> = [];
    h.fetchImpl = (d: string) => {
      if (d.includes("/hold/")) return new Promise<Response>((res) => holders.push(() => res(new Response("ok", { status: 200 }))));
      return Promise.resolve(new Response("ok", { status: 200 }));
    };
    const held = Array.from({ length: 128 }, (_, i) =>
      wispTransport.fetch("https://a.example/hold/" + i).then(() => "held", () => "err"));
    await new Promise<void>((r) => setTimeout(r, 10));
    expect(h.calls).toBe(128);
    
    const extra = wispTransport.fetch("https://a.example/extra").then(() => "ok", () => "err");
    await new Promise<void>((r) => setTimeout(r, 80));
    expect(h.calls).toBe(129);
    
    const before = h.calls;
    const probe = wispTransport.fetch("https://a.example/probe").then(() => "ok", () => "err");
    await new Promise<void>((r) => setTimeout(r, 10));
    expect(h.calls).toBe(before); /* leaky code: before + 1 */
    
    await new Promise<void>((r) => setTimeout(r, 40));
    await probe;
    await extra;
    for (const res of holders.splice(0)) res();
    await Promise.allSettled(held);
    await new Promise<void>((r) => setTimeout(r, 10));
  });
});
