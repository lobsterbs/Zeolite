import { describe, expect, it } from "vitest";
import { DIAG, classifyStageFailure, installWorkerErrorTrap, redactSecrets } from "../diag";


describe("classifyStageFailure (#95)", () => {
  it("rewrite stages are rewrite failures, not upstream ones", () => {
    expect(classifyStageFailure("REWRITE_STARTED")).toEqual({ category: "REWRITE", cause: "rewrite" });
    expect(classifyStageFailure("REWRITE_COMPLETED")).toEqual({ category: "REWRITE", cause: "rewrite" });
    expect(classifyStageFailure("REWRITE_FAILED")).toEqual({ category: "REWRITE", cause: "rewrite" });
  });
  it("engine-internal stages are proxy failures", () => {
    expect(classifyStageFailure("REQUEST_CREATED")).toEqual({ category: "TRANSPORT", cause: "proxy" });
    expect(classifyStageFailure("REQUEST_INTERCEPTED")).toEqual({ category: "TRANSPORT", cause: "proxy" });
  });
  it("upstream stages stay upstream failures", () => {
    for (const stage of ["UPSTREAM_REQUEST", "UPSTREAM_RESPONSE", "REDIRECT_HOP", "REDIRECTED"] as const) {
      expect(classifyStageFailure(stage)).toEqual({ category: "TRANSPORT", cause: "upstream" });
    }
  });
});

describe("diag ring bounds (#95)", () => {
  it("the event ring stays bounded at 512 and keeps the newest events", () => {
    for (let i = 0; i < 600; i++) {
      DIAG.emit({ category: "TRANSPORT", severity: "warning", message: "bound probe " + i });
    }
    const snap = DIAG.snapshot(0);
    expect(snap.events.length).toBeLessThanOrEqual(512);
    expect(snap.events.length).toBe(512);
    
    expect(snap.events[snap.events.length - 1].message).toBe("bound probe 599");
    
    const since = snap.lastSeq - 10;
    expect(DIAG.snapshot(since).events.length).toBe(10);
  });
  it("info rows demote to a counter under load while the ring stays bounded (#822)", () => {
    const before = DIAG.snapshot(0).demotedInfo;
    for (let i = 0; i < 600; i++) {
      DIAG.emit({ category: "TRANSPORT", severity: "info", message: "info probe " + i });
    }
    const snap = DIAG.snapshot(0);
    expect(snap.events.length).toBeLessThanOrEqual(512);
    expect(snap.demotedInfo).toBeGreaterThan(before);
  });
  it("redacts stack traces along with message, URL and technical reason (#494)", () => {
    const start = DIAG.snapshot(0).lastSeq;
    DIAG.emit({
      category: "RUNTIME", severity: "error",
      message: "failed while reading https://name:password@site.example/path",
      technicalReason: "Authorization: Bearer testsecrettoken",
      url: "https://name:password@site.example/path?access_token=abc",
      stack: "Error: https://name:password@site.example/path?access_token=abc; Bearer abc+def/ghi==; Basic abcd+efg==",
    });
    const [entry] = DIAG.snapshot(start).events;
    expect(entry.stack).toContain("[redacted]");
    expect(JSON.stringify(entry)).not.toContain("password@site.example");
    expect(JSON.stringify(entry)).not.toContain("access_token=abc");
    expect(JSON.stringify(entry)).not.toContain("testsecrettoken");
    expect(JSON.stringify(entry)).not.toContain("abc+def/ghi==");
    expect(JSON.stringify(entry)).not.toContain("abcd+efg==");
  });

  it("a TRANSPORT_FALLBACK decision event carries the fallback reason", () => {
    DIAG.emit({
      category: "TRANSPORT",
      severity: "warning",
      stage: "TRANSPORT_FALLBACK",
      traceId: "zl-t-bound-1",
      message: "DOCUMENT_REWRITE_REQUIRED",
    });
    const snap = DIAG.snapshot(0);
    const ev = snap.events.find((x) => x.stage === "TRANSPORT_FALLBACK" && x.traceId === "zl-t-bound-1");
    expect(ev).toBeDefined();
    expect(ev!.message).toBe("DOCUMENT_REWRITE_REQUIRED");
  });
});

describe("redactSecrets header credentials", () => {
  it("redacts every pair of a Cookie request header, to end of line, attributes included", () => {
    expect(redactSecrets("Cookie: sid=abc123; csrf=LEAK2; theme=dark")).toBe("Cookie: [redacted]");
    expect(redactSecrets("Set-Cookie: sid=abc; Path=/; HttpOnly")).toBe("Set-Cookie: [redacted]");
    expect(redactSecrets("cookie jar; retried")).toBe("cookie [redacted]");
  });

  it("redacts the credential of any Authorization scheme, not just the scheme word", () => {
    expect(redactSecrets("authorization: Token LEAK7")).toBe("authorization: [redacted]");
    expect(redactSecrets("Authorization: Negotiate LEAK8 next")).toBe("Authorization: [redacted] next");
  });
});

describe("redactSecrets on hostile length", () => {
  it("stays fast on an 80 KB scheme-like run and still redacts inside the cap", () => {
    const t = performance.now();
    const out = redactSecrets("a".repeat(80_000));
    expect(performance.now() - t).toBeLessThan(500);
    expect(out.endsWith("[truncated]")).toBe(true);
    expect(redactSecrets("https://u:LEAK@h/ " + "a".repeat(80_000))).toContain("https://[redacted]@h/");
  });
});

describe("diag reliability", () => {
  it("emit never throws on non-string fields", () => {
    const start = DIAG.snapshot(0).lastSeq;
    expect(() =>
      DIAG.emit({ category: "RUNTIME", severity: "error", message: undefined as unknown as string, technicalReason: { a: 1 } as unknown as string }),
    ).not.toThrow();
    const ev = DIAG.snapshot(start).events;
    expect(ev).toHaveLength(1);
    expect(ev[0].message).toBe("undefined");
  });

  it("an info flood cannot evict a warning or error from the snapshot", () => {
    DIAG.emit({ category: "UPSTREAM", severity: "error", message: "keep me " + "k7q" });
    for (let i = 0; i < 700; i++) DIAG.emit({ category: "TRANSPORT", severity: "info", message: "noise " + i });
    const msgs = DIAG.snapshot(0).events.map((e) => e.message);
    expect(msgs).toContain("keep me k7q");
    const seqs = DIAG.snapshot(0).events.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
  });

  it("the worker trap records uncaught errors and rejections, capped per minute", () => {
    const t = new EventTarget();
    let clock = 1_000_000;
    const off = installWorkerErrorTrap(t, () => clock);
    const start = DIAG.snapshot(0).lastSeq;
    const err = new Error("boom");
    t.dispatchEvent(Object.assign(new Event("error"), { error: err, message: "boom", filename: "sw.js", lineno: 7 }));
    t.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: new Error("nope") }));
    for (let i = 0; i < 40; i++) t.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: "flood" }));
    let ev = DIAG.snapshot(start).events;
    expect(ev).toHaveLength(20);
    expect(ev[0]).toMatchObject({ category: "SERVICE_WORKER", severity: "error", message: "uncaught error in the engine worker" });
    expect(ev[0].technicalReason).toBe("boom (sw.js:7)");
    expect(ev[0].stack).toContain("boom");
    expect(ev[1].message).toBe("unhandled rejection in the engine worker");
    clock += 61_000;
    t.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: "later" }));
    expect(DIAG.snapshot(start).events).toHaveLength(21);
    off();
    t.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: "detached" }));
    expect(DIAG.snapshot(start).events).toHaveLength(21);
  });
});
