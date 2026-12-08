

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  calls: 0,
  resets: 0,
  mode: "fail-until-reset" as "fail-until-reset" | "manual",
  pending: [] as Array<{ resolve: (v: Response) => void; reject: (e: unknown) => void }>,
}));

vi.mock("../libcurl-transport-vendored", () => ({
  uploadStreamingSupported: () => false,
  init: async () => {},
  fetch: () => {
    h.calls++;
    if (h.mode === "manual") {
      return new Promise<Response>((resolve, reject) => h.pending.push({ resolve, reject }));
    }
    if (h.resets === 0) return Promise.reject(new Error("websocket did not open"));
    return Promise.resolve(new Response("ok", { status: 200 }));
  },
  isConnectClassError: (err: unknown) =>
    err instanceof Error && /websocket did not open/i.test(err.message),
  reset: () => {
    h.resets++;
  },
  setEngine: () => {},
  currentEngine: () => "libcurl",
  openWebSocket: () => ({}) as unknown,
}));

import { connectClassGraceForTests, transportResetForTests, wispTransport } from "../transport";

beforeEach(() => {
  h.calls = 0;
  h.resets = 0;
  h.mode = "fail-until-reset";
  h.pending.length = 0;
  transportResetForTests(500);
  connectClassGraceForTests(5);
});

describe("shared reset+re-init (#415)", () => {
  it("one reset serves a concurrent failure fan", async () => {
    const rs = await Promise.all([
      wispTransport.fetch("https://a.example/1"),
      wispTransport.fetch("https://a.example/2"),
      wispTransport.fetch("https://a.example/3"),
    ]);
    for (const r of rs) expect(r.status).toBe(200);
    
    expect(h.calls).toBe(6);
    expect(h.resets).toBe(1);
  });

  it("#823: one concurrent connect-class failure stays isolated; the threshold then proves the connection dead", async () => {
    h.mode = "manual";
    const a = wispTransport.fetch("https://a.example/a");
    const b = wispTransport.fetch("https://a.example/b");
    const c = wispTransport.fetch("https://a.example/c");
    for (let i = 0; i < 50 && h.pending.length < 3; i++) {
      await new Promise((r) => setTimeout(r, 1));
    }
    /* only A fails: it retries on the SAME client, no shared reset */
    h.pending[0].reject(new Error("websocket did not open"));
    for (let i = 0; i < 50 && h.pending.length < 4; i++) {
      await new Promise((r) => setTimeout(r, 1));
    }
    h.pending[3].resolve(new Response("a", { status: 200 }));
    expect((await a).status).toBe(200);
    expect(h.resets).toBe(0);
    /* B and C fail too: one shared reset serves both retries */
    h.pending[1].reject(new Error("websocket did not open"));
    h.pending[2].reject(new Error("websocket did not open"));
    for (let i = 0; i < 50 && h.pending.length < 6; i++) {
      await new Promise((r) => setTimeout(r, 1));
    }
    h.pending[4].resolve(new Response("b", { status: 200 }));
    h.pending[5].resolve(new Response("c", { status: 200 }));
    expect((await b).status).toBe(200);
    expect((await c).status).toBe(200);
    expect(h.resets).toBe(1);
  });
});
