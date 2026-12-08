import { beforeAll, describe, expect, it, vi } from "vitest";


const store = new Map<string, Response>();
vi.stubGlobal("caches", {
  open: async () => ({
    match: async (r: Request) => store.get(r.url) ?? null,
    put: async (r: Request, v: Response) => {
      store.set(r.url, v);
    },
  }),
});

let transport: typeof import("../transport");
beforeAll(async () => {
  transport = await import("../transport");
});


const KEY = "http://zeolite.test/zl-engine-choice";

/* switchEngine persists fire-and-forget; yield until the put lands. */
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};

describe("engine choice persistence (#390)", () => {
  it("restores the persisted choice at worker start", async () => {
    store.set(KEY, new Response("epoxy"));
    await transport.engineReady();
    expect(transport.currentEngine()).toBe("epoxy");
  });

  it("persists a switch for the next worker instance", async () => {
    transport.wispTransport.switchEngine("libcurl");
    expect(transport.currentEngine()).toBe("libcurl");
    await settle();
    const cached = store.get(KEY);
    expect(cached).toBeTruthy();
    expect(await cached!.text()).toBe("libcurl");
  });
});
