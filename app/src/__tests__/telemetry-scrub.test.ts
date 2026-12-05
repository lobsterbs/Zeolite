import { describe, expect, it } from "vitest";
import { isTelemetryBeaconUrl, scrubTelemetryBody, scrubTelemetryUrl } from "../telemetry-scrub";

/* #720: play.google.com/log and the jserror/gen_204 error reporters
   must not carry engine-minted facts (engine origin, zlNavh tokens,
   __zl route markers) upstream where the sign-in risk engine can
   correlate them with the identifier RPC. */

const ENGINE = "https://engine.example";
const VIRTUAL = "https://accounts.google.com";

describe("isTelemetryBeaconUrl (#720)", () => {
  it("matches the play.google.com unified client log", () => {
    expect(isTelemetryBeaconUrl("https://play.google.com/log?format=json")).toBe(true);
    expect(isTelemetryBeaconUrl("https://play.google.com/log")).toBe(true);
  });

  it("matches the #580 error-beacon shapes", () => {
    expect(isTelemetryBeaconUrl("https://accounts.google.com/jserror?script=x")).toBe(true);
    expect(isTelemetryBeaconUrl("https://www.google.com/gen_204?err=boom")).toBe(true);
  });

  it("refuses gen_204 without an err parameter and everything else", () => {
    expect(isTelemetryBeaconUrl("https://www.google.com/gen_204")).toBe(false);
    expect(isTelemetryBeaconUrl("https://play.google.com/other?x=1")).toBe(false);
    expect(isTelemetryBeaconUrl("https://accounts.google.com/v3/signin/identifier")).toBe(false);
    expect(isTelemetryBeaconUrl("not a url")).toBe(false);
  });
});

describe("scrubTelemetryUrl (#720)", () => {
  it("rewrites an engine-origin script= to the virtual origin and drops zlNavh", () => {
    const out = scrubTelemetryUrl(
      "https://accounts.google.com/jserror?script=" + encodeURIComponent(ENGINE + "/_/bscframe") + "&zlNavh=abcDEF_123-&err=1",
      ENGINE,
      VIRTUAL,
    );
    expect(out).toBe(
      "https://accounts.google.com/jserror?script=" + encodeURIComponent(VIRTUAL + "/_/bscframe") + "&err=1",
    );
    expect(out).not.toContain(ENGINE);
    expect(out).not.toContain("zlNavh");
  });

  it("peels a __zl_prel__ ghost segment out of the path", () => {
    const out = scrubTelemetryUrl(
      "https://play.google.com/log/__zl_prel__/%2Fguest-host.html?zlNavh=tok123",
      ENGINE,
      VIRTUAL,
    );
    expect(out).toBe("https://play.google.com/log");
    expect(out).not.toContain("__zl_prel__");
  });

  it("strips the engine origin entirely when no virtual origin is known", () => {
    const out = scrubTelemetryUrl("https://play.google.com/log?u=" + encodeURIComponent(ENGINE + "/x"), ENGINE, null);
    expect(out).toBe("https://play.google.com/log?u=" + encodeURIComponent("/x"));
    expect(out).not.toContain(ENGINE);
  });

  it("passes a clean beacon through byte-identical", () => {
    const clean = "https://play.google.com/log?format=json&at=123";
    expect(scrubTelemetryUrl(clean, ENGINE, VIRTUAL)).toBe(clean);
  });

  it("refuses non-http(s) and unparseable input", () => {
    expect(scrubTelemetryUrl("blob:https://engine.example/x", ENGINE, VIRTUAL)).toBe("blob:https://engine.example/x");
    expect(scrubTelemetryUrl("nope", ENGINE, VIRTUAL)).toBe("nope");
  });
});

describe("scrubTelemetryBody (#720)", () => {
  it("scrubs engine origin, zlNavh tokens and route markers from a JSON payload", () => {
    const body = JSON.stringify({
      url: ENGINE + "/_/bscframe",
      referrer: ENGINE + "/j/abc",
      zlNavh: "abcDEF_123-",
      nested: { page: encodeURIComponent(ENGINE + "/x") },
      marker: "/v3/signin/__zl_prel__/%2Fguest-host.html",
    });
    const out = scrubTelemetryBody(body, ENGINE, VIRTUAL);
    expect(out).not.toContain(ENGINE);
    expect(out).not.toContain("abcDEF_123-");
    expect(out).not.toContain("__zl_prel__");
    expect(out).toContain(VIRTUAL);
    /* still valid JSON with the token value emptied, not deleted */
    const parsed = JSON.parse(out);
    expect(parsed.zlNavh).toBe("");
  });

  it("scrubs urlencoded form bodies", () => {
    const out = scrubTelemetryBody(
      "err=boom&script=" + encodeURIComponent(ENGINE + "/x") + "&zlNavh=tok_99-&u=1",
      ENGINE,
      VIRTUAL,
    );
    expect(out).toBe("err=boom&script=" + encodeURIComponent(VIRTUAL + "/x") + "&zlNavh=&u=1");
  });

  it("passes a clean body through byte-identical", () => {
    const clean = JSON.stringify({ err: "boom", page: "https://accounts.google.com/v3/signin" });
    expect(scrubTelemetryBody(clean, ENGINE, VIRTUAL)).toBe(clean);
  });
});
