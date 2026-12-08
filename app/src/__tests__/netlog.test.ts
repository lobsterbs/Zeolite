import { describe, expect, it, vi } from "vitest";
import {
  NET_LIMIT,
  flatRed,
  netLogCursor,
  netLogGeneration,
  netLogSince,
  netLogPush,
  stampNetGeneration,
} from "../netlog";



function entry(n: number) {
  return {
    method: "GET",
    path: "/p" + n,
    dest: "https://example.com/p" + n,
    status: 200,
    ms: 1,
    bytes: 2,
    rtype: "FETCH",
  };
}

describe("netlog ring", () => {
  it("assigns a monotonic seq and a timestamp to every entry", () => {
    netLogPush(entry(1));
    netLogPush(entry(2));
    const all = netLogSince(0);
    const a = all[all.length - 2];
    const b = all[all.length - 1];
    expect(b.seq).toBeGreaterThan(a.seq);
    expect(a.ts).toBeGreaterThan(0);
    expect(b.ts).toBeGreaterThan(0);
  });

  it("stays bounded at NET_LIMIT", () => {
    for (let i = 0; i < NET_LIMIT + 40; i++) netLogPush(entry(i));
    expect(netLogSince(0).length).toBe(NET_LIMIT);
    const all = netLogSince(0);
    expect(all[all.length - 1].dest).toBe("https://example.com/p" + (NET_LIMIT + 39));
  });

  it("netLogSince returns only entries past the cursor", () => {
    netLogPush(entry(101));
    const cursor = netLogCursor();
    netLogPush(entry(102));
    netLogPush(entry(103));
    const fresh = netLogSince(cursor);
    expect(fresh.length).toBe(2);
    expect(fresh[0].dest).toBe("https://example.com/p102");
    expect(fresh[1].dest).toBe("https://example.com/p103");
  });

  it("netLogCursor matches the last pushed seq", () => {
    netLogPush(entry(200));
    const all = netLogSince(0);
    expect(netLogCursor()).toBe(all[all.length - 1].seq);
  });
});

describe("flatRed", () => {
  it("stores raw values at ingest; the pull path redacts secret headers (#822)", () => {
    const h = new Headers({
      cookie: "sid=super-secret-session-id",
      authorization: "Bearer eyJ.abc.def",
      "x-plain": "harmless",
      "x-zl-i": "xhr",
    });
    const out = flatRed(h);
    expect(out["cookie"]).toBe("sid=super-secret-session-id");
    expect(out["authorization"]).toBe("Bearer eyJ.abc.def");
    expect(out["x-plain"]).toBe("harmless");
    expect(out["x-zl-i"]).toBeUndefined();
    const start = netLogCursor();
    netLogPush({
      method: "GET",
      path: "/p",
      dest: "https://example.com/p",
      status: 200,
      ms: 1,
      bytes: 2,
      rtype: "FETCH",
      detail: { internalUrl: "/", ttfb: 1, reqHeaders: out },
    });
    const rows = netLogSince(start);
    const w = rows[rows.length - 1].detail!.reqHeaders!;
    expect(w["cookie"]).toBe("[redacted]");
    expect(w["authorization"]).toBe("[redacted]");
    expect(w["x-plain"]).toBe("harmless");
    const json = JSON.stringify(rows);
    expect(json).not.toContain("super-secret-session-id");
    expect(json).not.toContain("eyJ.abc.def");
  });

  it("redacts secrets inside otherwise plain values at the pull path (#822)", () => {
    const out = flatRed(new Headers({ "x-note": "token=abc123 and bearer xyz" }));
    expect(out["x-note"]).toBe("token=abc123 and bearer xyz");
    const start = netLogCursor();
    netLogPush({
      method: "GET",
      path: "/p",
      dest: "https://example.com/p",
      status: 200,
      ms: 1,
      bytes: 2,
      rtype: "FETCH",
      detail: { internalUrl: "/", ttfb: 1, reqHeaders: out },
    });
    const rows = netLogSince(start);
    const note = rows[rows.length - 1].detail!.reqHeaders!["x-note"]!;
    expect(note).not.toContain("abc123");
    expect(note).not.toContain("xyz");
  });
});

describe("generation stamp", () => {
  it("tracks the worker evaluation epoch", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    stampNetGeneration();
    expect(netLogGeneration()).toBe(1000);
    vi.setSystemTime(2000);
    stampNetGeneration();
    expect(netLogGeneration()).toBe(2000);
    vi.useRealTimers();
  });
});
