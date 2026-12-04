import { describe, expect, it } from "vitest";
import { DIAG, recordUpstreamStatus } from "../diag";

describe("recordUpstreamStatus (#734)", () => {
  it("emits an error UPSTREAM event for 5xx and a warning for 4xx, nothing below 400", () => {
    const before = DIAG.snapshot(0).lastSeq;
    recordUpstreamStatus("zl-ta-1", 502, "https://x.example/a.js");
    recordUpstreamStatus("zl-tb-2", 404, "https://x.example/b.js");
    recordUpstreamStatus("zl-tc-3", 200, "https://x.example/c.js");
    recordUpstreamStatus("zl-td-4", 302, "https://x.example/d.js");
    const evs = DIAG.eventsSince(before).filter((e) => e.message.includes("#734"));
    expect(evs).toHaveLength(2);
    expect(evs[0].category).toBe("UPSTREAM");
    expect(evs[0].cause).toBe("upstream");
    expect(evs[0].severity).toBe("error");
    expect(evs[0].stage).toBe("UPSTREAM_RESPONSE");
    expect(evs[0].url).toBe("https://x.example/a.js");
    expect(evs[0].requestId).toBe("zl-ta-1");
    expect(evs[1].severity).toBe("warning");
    expect(evs[1].url).toBe("https://x.example/b.js");
  });

  it("redacts secrets in the url like every other ring entry", () => {
    const before = DIAG.snapshot(0).lastSeq;
    recordUpstreamStatus("zl-te-5", 500, "https://u:p@x.example/s?token=abc123&authorization=Bearer xyz");
    const evs = DIAG.eventsSince(before).filter((e) => e.message.includes("#734"));
    expect(evs).toHaveLength(1);
    expect(evs[0].url).not.toContain("abc123");
    expect(evs[0].url).not.toContain("xyz");
  });

  it("ignores non-integer or sub-400 statuses", () => {
    const before = DIAG.snapshot(0).lastSeq;
    recordUpstreamStatus("zl-tf-6", 399);
    recordUpstreamStatus("zl-tg-7", Number.NaN);
    recordUpstreamStatus("zl-th-8", 200.5);
    expect(DIAG.eventsSince(before).filter((e) => e.message.includes("#734"))).toHaveLength(0);
  });
});
