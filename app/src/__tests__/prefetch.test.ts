import { describe, expect, it } from "vitest";
import {
  makePrefetchSink,
  PREFETCH_DOC_BYTE_CAP,
  PREFETCH_MAX_INFLIGHT_GLOBAL,
  PREFETCH_MAX_INFLIGHT_PER_DOC,
  type PrefetchSink,
} from "../prefetch";

const pair = (n: number): [string, string] => ["https://jet.example.com/j/" + n, "script"];

describe("prefetch sink (#819)", () => {
  it("bounds per-document in-flight dispatches", () => {
    const dispatched: string[] = [];
    const sink = makePrefetchSink("https://jet.example.com/doc", (url) => { dispatched.push(url); });
    /* dispatch never releases, simulating in-flight work */
    sink.push(Array.from({ length: 20 }, (_, i) => pair(i)));
    expect(dispatched.length).toBe(PREFETCH_MAX_INFLIGHT_PER_DOC);
    expect(sink.full()).toBe(true);
  });

  it("reuses slots once dispatches release", () => {
    let n = 0;
    const sink = makePrefetchSink("https://jet.example.com/doc", (_u, _d, s) => { n++; s.release(); });
    sink.push(Array.from({ length: 20 }, (_, i) => pair(i)));
    expect(n).toBe(20);
    expect(sink.full()).toBe(false);
  });

  it("closes the document at the byte cap", () => {
    let n = 0;
    const sink = makePrefetchSink("https://jet.example.com/doc", () => { n++; });
    sink.reportBytes(PREFETCH_DOC_BYTE_CAP);
    expect(sink.full()).toBe(false);
    sink.reportBytes(1);
    expect(sink.full()).toBe(true);
    sink.push([pair(0)]);
    expect(n).toBe(0);
  });

  it("a throwing dispatch never breaks the batch", () => {
    const seen: string[] = [];
    const sink = makePrefetchSink("https://jet.example.com/doc", (url, _d, s) => {
      seen.push(url);
      if (url.endsWith("bad")) throw new Error("boom");
      s.release();
    });
    sink.push([["https://jet.example.com/j/bad", "script"], pair(1)]);
    expect(seen).toEqual(["https://jet.example.com/j/bad", "https://jet.example.com/j/1"]);
  });

  it("the global in-flight cap blocks other documents until released", () => {
    const holders: PrefetchSink[] = [];
    for (let i = 0; i < PREFETCH_MAX_INFLIGHT_GLOBAL / PREFETCH_MAX_INFLIGHT_PER_DOC; i++) {
      const s = makePrefetchSink("https://jet.example.com/doc" + i, () => { /* hold */ });
      s.push(Array.from({ length: PREFETCH_MAX_INFLIGHT_PER_DOC }, (_, j) => pair(j)));
      holders.push(s);
    }
    let n = 0;
    const late = makePrefetchSink("https://jet.example.com/late", () => { n++; });
    try {
      late.push([pair(0)]);
      expect(n).toBe(0);
      expect(late.full()).toBe(true);
    } finally {
      for (const s of holders) for (let i = 0; i < PREFETCH_MAX_INFLIGHT_PER_DOC; i++) s.release();
    }
    late.push([pair(0)]);
    expect(n).toBe(1);
    late.release();
  });
});
