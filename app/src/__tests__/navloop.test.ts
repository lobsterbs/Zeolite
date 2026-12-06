/* #745 pin 277 gate: the navigation-loop detector must count repeats
   inside the window, scope its row to the current navigation's client,
   and report upstream requests that never produced a response row. */
import { describe, expect, it } from "vitest";
import { DIAG } from "../diag";
import {
  armNavLoopBypass,
  navLoopBlockedAt,
  navLoopBreakHtml,
  navLoopResetForTests,
  navLoopVerdict,
  recordNavigationAt,
  unansweredUpstreams,
} from "../navloop";


describe("navLoopVerdict (#745 pin 277)", () => {
  const hits = [
    { url: "https://x.com/", ts: 1000, clientId: "a", destination: "document" },
    { url: "https://x.com/", ts: 2000, clientId: "b", destination: "document" },
    { url: "https://x.com/", ts: 2500, clientId: "c", destination: "document" },
    { url: "https://other.example/", ts: 2600, clientId: "d", destination: "document" },
  ];
  it("counts same-destination hits inside the window and ignores others", () => {
    expect(navLoopVerdict(hits, "https://x.com/", 3000)).toEqual({ count: 3, spanMs: 2000 });
    expect(navLoopVerdict(hits, "https://other.example/", 3000)).toBeNull();
    expect(navLoopVerdict(hits.slice(0, 2), "https://x.com/", 3000)).toBeNull();
  });
  it("expires hits outside the window", () => {
    expect(navLoopVerdict(hits, "https://x.com/", 1000 + 30_000 + 1)).toBeNull();
    expect(navLoopVerdict(hits, "https://x.com/", 1000 + 30_000)).toEqual({ count: 3, spanMs: 30_000 });
  });
});

describe("recordNavigationAt (#745 pin 277)", () => {
  it("emits a client-scoped NAVIGATION warning once the threshold is met", () => {
    navLoopResetForTests();
    recordNavigationAt("https://x.com/", "c1", 1000, "document", "zl-t1-1");
    recordNavigationAt("https://x.com/", "c2", 2000, "document", "zl-t2-2");
    expect(DIAG.eventsSince(0, "c3").length).toBe(0);
    recordNavigationAt("https://x.com/", "c3", 3000, "document", "zl-t3-3");
    const rows = DIAG.eventsSince(0, "c3").filter((e) => e.category === "NAVIGATION");
    expect(rows.length).toBe(1);
    expect(rows[0].severity).toBe("warning");
    expect(rows[0].message).toContain("navigation loop");
    expect(rows[0].message).toContain("https://x.com/");
    expect(rows[0].message).toContain("3 navigate-mode requests");
    expect(rows[0].clientId).toBe("c3");
    expect(rows[0].url).toBe("https://x.com/");
  });
  it("does not emit without a client id", () => {
    navLoopResetForTests();
    recordNavigationAt("https://other.example/", undefined, 1000);
    recordNavigationAt("https://other.example/", undefined, 2000);
    recordNavigationAt("https://other.example/", undefined, 3000);
    expect(
      DIAG.eventsSince(0).filter((e) => e.category === "NAVIGATION" && e.url === "https://other.example/").length,
    ).toBe(0);
  });
});

describe("navLoopBlockedAt (#745 follow-up breaker)", () => {
  it("blocks only once the loop threshold is met, and only for that destination", () => {
    navLoopResetForTests();
    recordNavigationAt("https://x.com/", "loop", 1000, "document");
    recordNavigationAt("https://x.com/", "loop", 2000, "document");
    expect(navLoopBlockedAt("https://x.com/", 2500)).toBe(false);
    recordNavigationAt("https://x.com/", "loop", 3000, "document");
    expect(navLoopBlockedAt("https://x.com/", 3100)).toBe(true);
    expect(navLoopBlockedAt("https://other.example/", 3100)).toBe(false);
  });
  it("a one-shot bypass lets exactly one navigation through, then blocks again", () => {
    navLoopResetForTests();
    recordNavigationAt("https://x.com/", "loop", 1000, "document");
    recordNavigationAt("https://x.com/", "loop", 2000, "document");
    recordNavigationAt("https://x.com/", "loop", 3000, "document");
    expect(navLoopBlockedAt("https://x.com/", 3100)).toBe(true);
    armNavLoopBypass("https://x.com/");
    expect(navLoopBlockedAt("https://x.com/", 3200)).toBe(false);
    expect(navLoopBlockedAt("https://x.com/", 3300)).toBe(true);
  });
  it("does not block one-shot loads of the same URL by distinct clients (benchmark iframe fan-out)", () => {
    navLoopResetForTests();
    const dest =
      "https://bench.example/Speedometer3.1/resources/todomvc/architecture-examples/lit-complex/dist/index.html";
    for (let i = 0; i < 6; i++) {
      recordNavigationAt(dest, "frame-" + i, 1000 + i * 500, "iframe");
    }
    expect(navLoopBlockedAt(dest, 4000)).toBe(false);
  });
  it("armNavLoopBypass rejects non-http destinations and the reset clears bypasses", () => {
    navLoopResetForTests();
    armNavLoopBypass("javascript:alert(1)");
    recordNavigationAt("https://x.com/", "c1", 1000, "document");
    recordNavigationAt("https://x.com/", "c2", 2000, "document");
    recordNavigationAt("https://x.com/", "c3", 3000, "document");
    armNavLoopBypass("https://x.com/");
    navLoopResetForTests();
    expect(navLoopBlockedAt("https://x.com/", 3100)).toBe(false);
  });
  it("the interstitial names the destination, escapes html, and wires the bypass button", () => {
    const html = navLoopBreakHtml("https://x.com/?a=<b>");
    expect(html).toContain("https://x.com/?a=&lt;b&gt;");
    expect(html).toContain("zl:navLoopBypass");
    expect(html).toContain("location.reload()");
    expect(navLoopBreakHtml("https://x.com/")).not.toContain("<script>alert");
  });
});

describe("unansweredUpstreams (#745 pin 277)", () => {

  it("counts dispatched upstream requests with no later row on the trace", () => {
    DIAG.emit({ traceId: "zl-tu-1", category: "TRANSPORT", severity: "info", stage: "REQUEST_INTERCEPTED", message: "request intercepted", url: "https://x.com/" });
    DIAG.emit({ traceId: "zl-tu-1", category: "TRANSPORT", severity: "info", stage: "UPSTREAM_REQUEST", message: "upstream request", url: "https://api.x.com/1.1/guest/activate.json" });
    DIAG.emit({ traceId: "zl-tu-2", category: "TRANSPORT", severity: "info", stage: "UPSTREAM_REQUEST", message: "upstream request", url: "https://abs.twimg.com/a.js" });
    DIAG.emit({ traceId: "zl-tu-2", category: "TRANSPORT", severity: "info", stage: "UPSTREAM_RESPONSE", message: "upstream status 200", url: "https://abs.twimg.com/a.js" });
    const un = unansweredUpstreams(Date.now());
    expect(un.total).toBeGreaterThanOrEqual(1);
    expect(un.samples.join(" ")).toContain("activate.json");
  });
});

describe("navLoopBlockedAt same-client reload loop (#745 follow-up, pin 283)", () => {
  it("blocks a same-client scripted reload loop (live x.com shape: one client id, many reloads)", () => {
    navLoopResetForTests();
    recordNavigationAt("https://x.com/", "same-frame", 1000, "document", undefined, false);
    recordNavigationAt("https://x.com/", "same-frame", 2200, "document", undefined, false);
    expect(navLoopBlockedAt("https://x.com/", 2500)).toBe(false);
    recordNavigationAt("https://x.com/", "same-frame", 3400, "document", undefined, false);
    expect(navLoopBlockedAt("https://x.com/", 3500)).toBe(true);
  });
  it("never blocks when the latest hit is user-initiated (Sec-Fetch-User ?1, human F5)", () => {
    navLoopResetForTests();
    recordNavigationAt("https://x.com/", "same-frame", 1000, "document", undefined, false);
    recordNavigationAt("https://x.com/", "same-frame", 2000, "document", undefined, false);
    recordNavigationAt("https://x.com/", "same-frame", 3000, "document", undefined, true);
    expect(navLoopBlockedAt("https://x.com/", 3100)).toBe(false);
  });
  it("a human reload in the middle does not rescue a scripted loop", () => {
    navLoopResetForTests();
    recordNavigationAt("https://x.com/", "c", 1000, "document", undefined, false);
    recordNavigationAt("https://x.com/", "c", 2000, "document", undefined, true);
    recordNavigationAt("https://x.com/", "c", 3000, "document", undefined, false);
    expect(navLoopBlockedAt("https://x.com/", 3100)).toBe(true);
  });
  it("default user flag is false, so old 4-arg recordNavigationAt calls behave as scripted", () => {
    navLoopResetForTests();
    recordNavigationAt("https://x.com/", "c1", 1000, "document");
    recordNavigationAt("https://x.com/", "c1", 2000, "document");
    recordNavigationAt("https://x.com/", "c1", 3000, "document");
    expect(navLoopBlockedAt("https://x.com/", 3100)).toBe(true);
  });
});

describe("NAVIGATION row carries request.destination (#745 pin 285)", () => {
  it("names the iframe destination in the loop row", () => {
    navLoopResetForTests();
    recordNavigationAt("https://x.com/", "cd1", 1000, "iframe", "zl-td1");
    recordNavigationAt("https://x.com/", "cd2", 2000, "iframe", "zl-td2");
    recordNavigationAt("https://x.com/", "cd3", 3000, "iframe", "zl-td3");
    const rows = DIAG.eventsSince(0, "cd3").filter((e) => e.category === "NAVIGATION");
    expect(rows.length).toBe(1);
    expect(rows[0].message).toContain("destination=iframe");
  });
});
