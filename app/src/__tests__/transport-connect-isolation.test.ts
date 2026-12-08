/* #823: connect-class failures stay isolated to the failing stream
   until N failures in a short window prove the connection dead.
   Storm gate: K healthy + one poisoned stream; unrelated requests
   must not stall. Lone requests keep the #74 reset+retry. */

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  calls: [] as string[],
  resets: 0,
  poison: null as string | null,
  failOnce: false,
  hold: false,
  mode: "normal" as "normal" | "fail-until-reset",
  pending: [] as Array<{ resolve: (v: Response) => void; reject: (e: unknown) => void }>,
}));

vi.mock("../libcurl-transport-vendored", () => ({
  uploadStreamingSupported: () => false,
  init: async () => {},
  fetch: (dest: string) => {
    h.calls.push(dest);
    if (h.failOnce) {
      h.failOnce = false;
      return Promise.reject(new Error("websocket did not open"));
    }
    if (h.mode === "fail-until-reset") {
      if (h.resets === 0) return Promise.reject(new Error("websocket did not open"));
      return Promise.resolve(new Response("ok", { status: 200 }));
    }
    if (h.poison !== null && dest.indexOf(h.poison) >= 0) {
      return Promise.reject(new Error("websocket did not open"));
    }
    if (h.hold) {
      return new Promise<Response>((resolve, reject) => { h.pending.push({ resolve, reject }); });
    }
    return Promise.resolve(new Response("ok", { status: 200 }));
  },
  isConnectClassError: (err: unknown) =>
    err instanceof Error && /websocket did not open/i.test(err.message),
  reset: () => { h.resets++; },
  setEngine: () => {},
  currentEngine: () => "libcurl",
  openWebSocket: () => ({}) as unknown,
}));

import { connectClassGraceForTests, transportResetForTests, wispTransport } from "../transport";
import { TransportDeliveryError, deliveryStateOf } from "../delivery";

beforeEach(() => {
  h.calls.length = 0;
  h.resets = 0;
  h.poison = null;
  h.failOnce = false;
  h.hold = false;
  h.mode = "normal";
  h.pending.length = 0;
  transportResetForTests(500);
  connectClassGraceForTests(5);
});

const releaseHealthy = () => {
  for (const p of h.pending.splice(0)) p.resolve(new Response("ok", { status: 200 }));
};

describe("connect-class isolation (#823)", () => {
  it("storm gate: K healthy + one poisoned stream, no shared reset, unrelated requests unstalled", async () => {
    const K = 8;
    h.poison = "poison";
    h.hold = true;
    const jobs = [];
    for (let i = 0; i < K; i++) jobs.push(wispTransport.fetch("https://cdn.example/" + i));
    jobs.push(wispTransport.fetch("https://a.example/poison"));
    /* attach the settle handler before waiting */
    const ps = Promise.allSettled(jobs);
    /* wait for the poisoned stream's isolated retry */
    for (let i = 0; i < 200 && h.calls.filter((d) => d.indexOf("poison") >= 0).length < 2; i++) {
      await new Promise((r) => setTimeout(r, 1));
    }
    /* healthy requests still in flight: no reset happened */
    expect(h.resets).toBe(0);
    expect(h.calls.filter((d) => d.indexOf("poison") >= 0).length).toBe(2);
    /* release the healthy requests: first attempt each */
    releaseHealthy();
    const settled = await ps;
    for (let i = 0; i < K; i++) expect(settled[i].status).toBe("fulfilled");
    expect(settled[K].status).toBe("rejected");
    expect(h.calls.length).toBe(K + 2);
    expect(h.resets).toBe(0);
  });

  it("the isolated stream's failure keeps delivery-unknown on wisp", async () => {
    const K = 4;
    h.poison = "poison";
    h.hold = true;
    const jobs = [];
    for (let i = 0; i < K; i++) jobs.push(wispTransport.fetch("https://cdn.example/" + i));
    jobs.push(wispTransport.fetch("https://a.example/poison"));
    const ps = Promise.allSettled(jobs);
    const err = await jobs[K].then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(TransportDeliveryError);
    expect(deliveryStateOf(err)).toBe("delivery-unknown");
    expect((err as TransportDeliveryError).transport).toBe("wisp");
    expect(h.resets).toBe(0);
    releaseHealthy();
    await ps;
  });

  it("N failures in the window prove the connection dead: one reset, all retry fresh", async () => {
    h.mode = "fail-until-reset";
    const rs = await Promise.all([
      wispTransport.fetch("https://a.example/1"),
      wispTransport.fetch("https://a.example/2"),
      wispTransport.fetch("https://a.example/3"),
    ]);
    for (const r of rs) expect(r.status).toBe(200);
    expect(h.calls.length).toBe(6);
    expect(h.resets).toBe(1);
  });

  it("lone request keeps #74: one failure resets and retries once", async () => {
    h.failOnce = true;
    const r = await wispTransport.fetch("https://a.example/");
    expect(r.status).toBe(200);
    expect(h.calls.length).toBe(2);
    expect(h.resets).toBe(1);
  });
});
