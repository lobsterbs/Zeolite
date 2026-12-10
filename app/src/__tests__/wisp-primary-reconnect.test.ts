
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  initCalls: [] as string[],
  resets: 0,
  gate: null as Promise<void> | null,
}));

vi.mock("../libcurl-transport-vendored", async () => {
  const { setTransportState, transportState } = await import("../transport-lifecycle");
  return {
    uploadStreamingSupported: () => false,
    init: async (cfg: { websocket: string }) => {
      h.initCalls.push(cfg.websocket);
      setTransportState("connecting", "init test");
      if (h.gate) await h.gate;
      setTransportState("connected", "init ok test");
    },
    fetch: () => new Promise<Response>(() => {}),
    isConnectClassError: () => false,
    reset: () => {
      h.resets++;
      if (transportState() === "connecting" || transportState() === "connected") {
        setTransportState("dead", "singleton reset");
      }
    },
    setEngine: () => {},
    currentEngine: () => "libcurl",
    openWebSocket: () => {
      throw new Error("not used here");
    },
  };
});

import { setPrimaryWisp } from "../transport";
import { setTransportState, transportState, waitForTransportState } from "../transport-lifecycle";
import { setPrimaryWispOverride } from "../config";

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

beforeEach(() => {
  h.initCalls.length = 0;
  h.resets = 0;
  h.gate = null;
  setPrimaryWispOverride(null);
  setTransportState("idle", "test cleanup");
});

describe("primary wisp re-arm reconnect (the dead-transport park)", () => {
  it("re-arming while connected kicks the reconnect instead of leaving the transport dead", async () => {
    setTransportState("connected", "test setup");
    expect(setPrimaryWisp("wss://relay.example/wisp/")).toBe(true);
    await tick();
    expect(h.initCalls).toEqual(["wss://relay.example/wisp/"]);
    expect(transportState()).toBe("connected");
    /* the parked-request view: a fetch that arrived during the swap must
       see connected, not burn the full reconnect wait on a dead state
       nobody is recovering. */
    expect(await waitForTransportState("connected", 50)).toBe(true);
  });

  it("a request parked mid-swap resolves when the new socket opens", async () => {
    setTransportState("connected", "test setup");
    let openTheGate = () => {};
    h.gate = new Promise<void>((r) => { openTheGate = r; });
    expect(setPrimaryWisp("wss://relay.example/wisp/")).toBe(true);
    const parked = waitForTransportState("connected", 1000);
    await tick();
    expect(transportState()).toBe("connecting");
    openTheGate();
    expect(await parked).toBe(true);
    expect(h.initCalls).toEqual(["wss://relay.example/wisp/"]);
  });

  it("an arming from idle never marks the transport dead", async () => {
    expect(transportState()).toBe("idle");
    expect(setPrimaryWisp("wss://relay.example/wisp/")).toBe(true);
    await tick();
    expect(h.resets).toBe(1);
    expect(transportState()).toBe("connected");
  });

  it("re-arming the same URL is a no-op: no reset, no reconnect", async () => {
    expect(setPrimaryWisp("wss://relay.example/wisp/")).toBe(true);
    await tick();
    expect(h.initCalls.length).toBe(1);
    expect(setPrimaryWisp("wss://relay.example/wisp/")).toBe(true);
    await tick();
    expect(h.initCalls.length).toBe(1);
    expect(h.resets).toBe(1);
    expect(transportState()).toBe("connected");
  });
});
