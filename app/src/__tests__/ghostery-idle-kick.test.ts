

import { describe, expect, it, vi } from "vitest";

vi.mock("@ghostery/adblocker", () => ({
  FiltersEngine: {
    
    parse: async () => {
      return {
        getFilters: () => ({ networkFilters: new Array(1200), cosmeticFilters: [] }),
        match: () => ({ match: false }),
      };
    },
  },
  Request: { fromRawDetails: (d: unknown) => d },
}));

const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));

type Streams = typeof import("../streams-alive");

async function fresh(): Promise<{ ghostery: typeof import("../ghostery"); loadstate: typeof import("../loadstate"); streams: Streams }> {
  vi.resetModules();
  return {
    ghostery: await import("../ghostery"),
    loadstate: await import("../loadstate"),
    streams: await import("../streams-alive"),
  };
}


function settle(s: Streams): void {
  s.streamAlive("https://page.example/doc.html");
  s.streamDone("https://page.example/doc.html");
}

describe("ghostery idle-gated list load (#577)", () => {
  it("holds the kick until the engine has served its first proxied body", async () => {
    const { ghostery, streams } = await fresh();
    ghostery.configureGhostery(() => new Promise<Response>(() => {}));
    expect(ghostery.ghosteryBlock("https://page.example/x.js", "script")).toBeNull();
    await tick(700);
    
    expect(ghostery.ghosteryLoadInProgress()).toBeNull();
    settle(streams);
    await tick(700);
    expect(ghostery.ghosteryLoadInProgress()).not.toBeNull();
  });

  it("starts the list load on the first idle gap, never inline", async () => {
    const { ghostery, streams } = await fresh();
    ghostery.configureGhostery(() => new Promise<Response>(() => {}));
    settle(streams);
    expect(ghostery.ghosteryBlock("https://page.example/x.js", "script")).toBeNull();
    expect(ghostery.ghosteryLoadInProgress()).toBeNull();
    await tick(300);
    expect(ghostery.ghosteryLoadInProgress()).not.toBeNull();
  });

  it("holds the kick while an upstream request awaits its first byte", async () => {
    const { ghostery, loadstate, streams } = await fresh();
    ghostery.configureGhostery(() => new Promise<Response>(() => {}));
    settle(streams);
    loadstate.loadEnter("https://page.example/doc.html");
    expect(ghostery.ghosteryBlock("https://page.example/x.js", "script")).toBeNull();
    await tick(700);
    expect(ghostery.ghosteryLoadInProgress()).toBeNull();
    loadstate.loadLeave("https://page.example/doc.html");
    await tick(700);
    expect(ghostery.ghosteryLoadInProgress()).not.toBeNull();
  });

  it("holds the kick while a rewritten body stream is still pumping", async () => {
    const { ghostery, streams } = await fresh();
    ghostery.configureGhostery(() => new Promise<Response>(() => {}));
    streams.streamAlive("https://page.example/doc.html");
    expect(ghostery.ghosteryBlock("https://page.example/x.js", "script")).toBeNull();
    await tick(700);
    expect(ghostery.ghosteryLoadInProgress()).toBeNull();
    streams.streamDone("https://page.example/doc.html");
    await tick(700);
    expect(ghostery.ghosteryLoadInProgress()).not.toBeNull();
  });

  it("backs the failed-load cooldown off instead of bursting every minute", async () => {
    const { ghostery, streams } = await fresh();
    settle(streams);
    vi.doMock("@ghostery/adblocker", () => ({
      FiltersEngine: {
        parse: async () => {
          throw new Error("list origin unreachable");
        },
      },
      Request: { fromRawDetails: (d: unknown) => d },
    }));
    vi.resetModules();
    const streams2 = await import("../streams-alive");
    const fresh2 = await import("../ghostery");
    fresh2.configureGhostery(() => Promise.reject(new Error("unreachable")));
    
    settle(streams2);
    expect(fresh2.ghosteryBlock("https://page.example/x.js", "script")).toBeNull();
    await tick(300);
    
    expect(fresh2.ghosteryLoadInProgress()).toBeNull();
    fresh2.ghosteryBlock("https://page.example/y.js", "script");
    await tick(700);
    expect(fresh2.ghosteryLoadInProgress()).toBeNull();
    void ghostery;
  });
});
