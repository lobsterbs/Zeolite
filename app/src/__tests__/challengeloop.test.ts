/* #809 gate: the challenge-loop detector must count repeated verbatim
   serves inside the window, emit ONE client-scoped CHALLENGE warning
   per host per window, and name the Turnstile sitekey binding on the
   turnstile branch. */
import { describe, expect, it } from "vitest";
import { DIAG } from "../diag";
import { challengeLoopResetForTests, challengeLoopVerdict, recordChallengeServeAt } from "../challengeloop";

describe("challengeLoopVerdict (#809)", () => {
  const serves = [
    { host: "claude.ai", ts: 1000 },
    { host: "claude.ai", ts: 6000 },
    { host: "claude.ai", ts: 12000 },
    { host: "other.example", ts: 12000 },
  ];
  it("counts same-host serves inside the window and ignores others", () => {
    expect(challengeLoopVerdict(serves, "claude.ai", 12000)).toEqual({ count: 3, spanMs: 11_000 });
    expect(challengeLoopVerdict(serves, "other.example", 12000)).toBeNull();
    expect(challengeLoopVerdict(serves.slice(0, 2), "claude.ai", 12000)).toBeNull();
  });
  it("expires serves outside the window", () => {
    expect(challengeLoopVerdict(serves, "claude.ai", 1000 + 60_000 + 1)).toBeNull();
    expect(challengeLoopVerdict(serves, "claude.ai", 1000 + 60_000)).toEqual({ count: 3, spanMs: 60_000 });
  });
});

describe("recordChallengeServeAt (#809)", () => {
  it("emits a client-scoped CHALLENGE warning once the threshold is met", () => {
    challengeLoopResetForTests();
    recordChallengeServeAt("claude.ai", "c1", "turnstile", 1000);
    recordChallengeServeAt("claude.ai", "c2", "turnstile", 6000);
    expect(DIAG.eventsSince(0, "c3").length).toBe(0);
    recordChallengeServeAt("claude.ai", "c3", "turnstile", 12000);
    const rows = DIAG.eventsSince(0, "c3").filter((e) => e.category === "CHALLENGE");
    expect(rows.length).toBe(1);
    expect(rows[0].severity).toBe("warning");
    expect(rows[0].stage).toBe("CHALLENGE_LOOP");
    expect(rows[0].message).toContain("challenge loop");
    expect(rows[0].message).toContain("claude.ai");
    expect(rows[0].message).toContain("600010");
    expect(rows[0].message).toContain("open the site directly");
    expect(rows[0].clientId).toBe("c3");
  });
  it("emits ONE row per host per window", () => {
    challengeLoopResetForTests();
    recordChallengeServeAt("loop.example", "w1", "turnstile", 1000);
    recordChallengeServeAt("loop.example", "w2", "turnstile", 6000);
    recordChallengeServeAt("loop.example", "w3", "turnstile", 12000);
    recordChallengeServeAt("loop.example", "w4", "turnstile", 13000);
    recordChallengeServeAt("loop.example", "w5", "turnstile", 14000);
    expect(DIAG.eventsSince(0).filter((e) => e.category === "CHALLENGE" && e.message.includes("loop.example")).length).toBe(1);
  });
  it("does not emit without a client id", () => {
    challengeLoopResetForTests();
    recordChallengeServeAt("noclient.example", undefined, "unknown", 1000);
    recordChallengeServeAt("noclient.example", undefined, "unknown", 6000);
    recordChallengeServeAt("noclient.example", undefined, "unknown", 12000);
    expect(DIAG.eventsSince(0).filter((e) => e.category === "CHALLENGE" && e.message.includes("noclient.example")).length).toBe(0);
  });
  it("the non-turnstile branch does not name the sitekey binding", () => {
    challengeLoopResetForTests();
    recordChallengeServeAt("hc.example", "h1", "hcaptcha", 1000);
    recordChallengeServeAt("hc.example", "h2", "hcaptcha", 6000);
    recordChallengeServeAt("hc.example", "h3", "hcaptcha", 12000);
    const rows = DIAG.eventsSince(0, "h3").filter((e) => e.category === "CHALLENGE");
    expect(rows.length).toBe(1);
    expect(rows[0].message).not.toContain("600010");
  });
});
