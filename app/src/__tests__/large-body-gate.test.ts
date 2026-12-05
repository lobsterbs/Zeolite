import { describe, expect, it } from "vitest";
import { makeLargeBodyGate, withLargeBodyGate } from "../request";

/* #730 tiktok-class burst cuts: the live first load cut seven large
   JS bundles (261-733 KB) mid-transfer while they all pulled through
   the one wisp transport socket; the midbody retry recovered them,
   and this gate makes the burst never form. The oracle is the slot
   state machine driven by injected sleeps and releases - no timers,
   no wall-clock. */

const BIG = 500 * 1024;
const never = (): Promise<void> => new Promise<void>(() => undefined);

const tick = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};

describe("makeLargeBodyGate (#730 large-body burst gate)", () => {
  it("caps gated reads at maxConcurrent and hands slots over on release", async () => {
    const gate = makeLargeBodyGate(2, 100 * 1024, 60_000, never);
    const t1 = await gate.acquire(BIG);
    const t2 = await gate.acquire(BIG);
    let third: (() => void) | null = null;
    const p3 = gate.acquire(BIG).then((t) => {
      third = t;
    });
    await tick();
    expect(third).toBe(null); /* both slots held: the third parks */
    t1();
    await p3;
    expect(third).not.toBe(null);
    t2();
    (third ?? ((): void => undefined))();
  });

  it("passes small and unknown-length bodies ungated", async () => {
    const gate = makeLargeBodyGate(1, 100 * 1024, 60_000, never);
    const t1 = await gate.acquire(BIG); /* the only slot held */
    await gate.acquire(1024); /* below the threshold */
    await gate.acquire(null); /* unknown content-length */
    t1();
  });

  it("fails open past the wait budget without leaking the freed slot", async () => {
    let fireBudget: () => void = (): void => undefined;
    const gate = makeLargeBodyGate(1, 100 * 1024, 5_000, () => {
      return new Promise<void>((r) => {
        fireBudget = r;
      });
    });
    const t1 = await gate.acquire(BIG);
    let expired: (() => void) | null = null;
    const pExp = gate.acquire(BIG).then((t) => {
      expired = t;
    });
    await tick();
    expect(expired).toBe(null); /* parked: no slot, budget pending */
    fireBudget(); /* the budget elapses */
    await pExp;
    expect(expired).not.toBe(null); /* the fail-open ticket */
    t1(); /* settle() must skip the dead waiter */
    let fresh: (() => void) | null = null;
    const pFresh = gate.acquire(BIG).then((t) => {
      fresh = t;
    });
    await tick();
    expect(fresh).not.toBe(null); /* fast path: the slot was not stolen */
    await pFresh;
    (fresh ?? ((): void => undefined))();
  });

  it("treats a double release as a single one", async () => {
    const gate = makeLargeBodyGate(1, 100 * 1024, 60_000, never);
    const t1 = await gate.acquire(BIG);
    t1();
    t1(); /* the second call must not free a phantom slot */
    const t2 = await gate.acquire(BIG);
    let third: (() => void) | null = null;
    const p3 = gate.acquire(BIG).then((t) => {
      third = t;
    });
    await tick();
    expect(third).toBe(null); /* a phantom slot would have admitted it */
    t2();
    await p3;
    expect(third).not.toBe(null);
    (third ?? ((): void => undefined))();
  });
});

describe("withLargeBodyGate (the seam wrapper, #730)", () => {
  const bigResp = (): Response =>
    new Response(new TextEncoder().encode("x".repeat(300 * 1024)), {
      headers: { "content-length": String(300 * 1024) },
    });

  it("gates by content-length and releases on success", async () => {
    expect(await withLargeBodyGate(bigResp(), async () => "served")).toBe("served");
  });

  it("releases the slot when the read throws (the honest 502 path)", async () => {
    const resp = bigResp();
    await expect(
      withLargeBodyGate(resp, (): Promise<number> => Promise.reject(new TypeError("cut mid-body"))),
    ).rejects.toThrowError("mid-body");
    /* the slot returned: the next gated read completes */
    expect(await withLargeBodyGate(resp, async () => 7)).toBe(7);
  });
});
