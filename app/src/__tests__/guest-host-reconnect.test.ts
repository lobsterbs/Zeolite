import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";

/* #745 second cause: an idle worker restart empties the kernel's host
   registry and controllerchange never fires on the guest host page,
   so a register would reject "no guest host page connected" forever
   and x.com's onboarding boot would reload-loop. requestGuestHost
   broadcasts zl:guestHostLost to guest-host pages only and waits
   once, bounded; guestRegisterHost wakes the waiter. Fresh module
   state per test via vi.resetModules. */

describe("guest host reconnect after a worker restart (#745)", () => {
  let guestRegisterHost: (p: import("../kernel/guests/executor").GuestPortLike) => void;
  let guestHostConnected: () => boolean;
  let requestGuestHost: (d?: number) => Promise<boolean>;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    vi.resetModules();
    const mod = await import("../kernel/guests/executor");
    guestRegisterHost = mod.guestRegisterHost;
    guestHostConnected = mod.guestHostConnected;
    requestGuestHost = mod.requestGuestHost;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  class FakePort {
    onmessage: ((ev: MessageEvent) => void) | null = null;
    posted: unknown[] = [];
    postMessage(data: unknown): void {
      this.posted.push(data);
    }
  }

  const stubClients = (posts: unknown[], urls: string[]) => {
    vi.stubGlobal("self", {
      clients: {
        matchAll: async () =>
          urls.map((url) => ({ url, postMessage: (m: unknown) => posts.push(m) })),
      },
    });
  };

  it("broadcasts zl:guestHostLost to the guest-host page only and resolves true when it reconnects", async () => {
    const posts: unknown[] = [];
    stubClients(posts, ["https://app.example/guest-host.html", "https://app.example/j/aHR0cHM6Ly94LmNvbQ"]);
    const p = requestGuestHost(5_000);
    await vi.advanceTimersByTimeAsync(5);
    expect(posts).toEqual([{ type: "zl:guestHostLost" }]);
    expect(guestHostConnected()).toBe(false);
    guestRegisterHost(new FakePort() as unknown as import("../kernel/guests/executor").GuestPortLike);
    expect(await p).toBe(true);
    expect(guestHostConnected()).toBe(true);
  });

  it("answers false on the deadline, then backs off without a second broadcast", async () => {
    const posts: unknown[] = [];
    stubClients(posts, ["https://app.example/guest-host.html"]);
    const p = requestGuestHost(5_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await p).toBe(false);
    expect(posts).toEqual([{ type: "zl:guestHostLost" }]);
    const p2 = requestGuestHost(5_000);
    await vi.advanceTimersByTimeAsync(5);
    expect(await p2).toBe(false);
    expect(posts).toEqual([{ type: "zl:guestHostLost" }]);
  });

  it("fails fast with no backoff when no guest-host page exists, so a later host is never blinded", async () => {
    const posts: unknown[] = [];
    stubClients(posts, ["https://app.example/"]);
    expect(await requestGuestHost(5_000)).toBe(false);
    expect(posts).toEqual([]);
    guestRegisterHost(new FakePort() as unknown as import("../kernel/guests/executor").GuestPortLike);
    expect(await requestGuestHost(5_000)).toBe(true);
  });

  it("fails fast when the realm has no clients API", async () => {
    vi.stubGlobal("self", {});
    expect(await requestGuestHost(5_000)).toBe(false);
  });
});

