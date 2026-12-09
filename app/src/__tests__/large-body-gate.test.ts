import { describe, expect, it } from "vitest";
import { makeLargeBodyGate, withLargeBodyGate } from "../request";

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
    expect(third).toBe(null);
    t1();
    await p3;
    expect(third).not.toBe(null);
    t2();
    (third ?? ((): void => undefined))();
  });

  it("passes small and unknown-length bodies ungated", async () => {
    const gate = makeLargeBodyGate(1, 100 * 1024, 60_000, never);
    const t1 = await gate.acquire(BIG);
    await gate.acquire(1024);
    await gate.acquire(null);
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
    expect(expired).toBe(null);
    fireBudget();
    await pExp;
    expect(expired).not.toBe(null);
    t1();
    let fresh: (() => void) | null = null;
    const pFresh = gate.acquire(BIG).then((t) => {
      fresh = t;
    });
    await tick();
    expect(fresh).not.toBe(null);
    await pFresh;
    (fresh ?? ((): void => undefined))();
  });

  it("treats a double release as a single one", async () => {
    const gate = makeLargeBodyGate(1, 100 * 1024, 60_000, never);
    const t1 = await gate.acquire(BIG);
    t1();
    t1();
    const t2 = await gate.acquire(BIG);
    let third: (() => void) | null = null;
    const p3 = gate.acquire(BIG).then((t) => {
      third = t;
    });
    await tick();
    expect(third).toBe(null);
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
    expect(await withLargeBodyGate(resp, async () => 7)).toBe(7);
  });
});
