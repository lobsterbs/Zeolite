import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyRules,
  compileRules,
  loadRules,
  rulesResetForTests,
  setRulesEnabled,
  setSiteOverrides,
  siteUaFor,
} from "../rules";
import shippedRules from "../../public/rules.kdl?raw";

const RULES = compileRules({
  block: [
    { host: "doubleclick.net" },
    { host: "ads.example", types: ["script"] },
    { host: "captcha.example" },
  ],
  allow: [{ host: "captcha.example" }],
  rewrite: [{ from: "http://insecure.example/", to: "https://insecure.example/" }],
  modify: [{ host: "news.example", headers: { "x-rule": "1" } }],
});

beforeEach(() => rulesResetForTests());
afterEach(() => rulesResetForTests());

describe("applyRules", () => {
  it("blocks the host and every subdomain", () => {
    expect(applyRules(RULES, "https://ad.doubleclick.net/x.js", "script").action).toBe("block");
    expect(applyRules(RULES, "https://doubleclick.net/", "document").action).toBe("block");
    expect(applyRules(RULES, "https://evildoubleclick.net/", "script").action).toBe("pass");
  });

  it("blocks a trailing-dot host spelling (#621)", () => {
    expect(applyRules(RULES, "https://doubleclick.net./x.js", "script").action).toBe("block");
    expect(applyRules(RULES, "https://ad.doubleclick.net./x.js", "script").action).toBe("block");
  });

  it("honors the resource-type filter", () => {
    expect(applyRules(RULES, "https://ads.example/a.js", "script").action).toBe("block");
    expect(applyRules(RULES, "https://ads.example/a.png", "image").action).toBe("pass");
  });

  it("allow beats block (captcha hosts)", () => {
    expect(applyRules(RULES, "https://captcha.example/widget", "script")).toMatchObject({
      action: "allow",
      matched: "captcha.example",
    });
  });

  it("rewrites url prefixes and reports the new url", () => {
    const d = applyRules(RULES, "http://insecure.example/page", "document");
    expect(d.action).toBe("pass");
    expect(d.url).toBe("https://insecure.example/page");
  });

  it("a rewrite from does not prefix-match a different host (#295)", () => {
    const r = compileRules({
      rewrite: [{ from: "http://insecure.example", to: "https://insecure.example" }],
    });
    expect(applyRules(r, "http://insecure.example.attacker.org/payload", "document").url).toBeUndefined();
    expect(applyRules(r, "http://insecure.example/payload", "document").url).toBe("https://insecure.example/payload");
    const shared = compileRules({ rewrite: [{ from: "http://a.com", to: "https://a.com" }] });
    expect(applyRules(shared, "http://a.community.com/x", "document").url).toBeUndefined();
  });

  it("merges modify headers for the host", () => {
    const d = applyRules(RULES, "https://news.example/article", "fetch");
    expect(d.headers).toEqual({ "x-rule": "1" });
  });

  it("is a no-op while disabled", () => {
    setRulesEnabled(false);
    expect(applyRules(RULES, "https://doubleclick.net/x", "script").action).toBe("pass");
  });

  it("passes unparseable urls", () => {
    expect(applyRules(RULES, "not a url", "other").action).toBe("pass");
  });
});

describe("compileRules", () => {
  it("tolerates missing and malformed data", () => {
    expect(compileRules(null).block).toEqual([]);
    expect(compileRules({ block: [{ host: "" }] }).block).toEqual([]);
    expect(compileRules({ modify: [{ host: "x" } as never] }).modify).toEqual([]);
  });
});

describe("loadRules", () => {
  it("missing rules.kdl means no rules", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => new Response("nf", { status: 404 })) as typeof fetch;
    expect((await loadRules()).block).toEqual([]);
    globalThis.fetch = orig;
  });

  it("malformed kdl means no rules", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => new Response('block "oops', { status: 200 })) as typeof fetch;
    expect((await loadRules()).block).toEqual([]);
    globalThis.fetch = orig;
  });

  it("loads and compiles kdl rule data", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response('block "BLOCK.example"', {
        status: 200,
      })) as typeof fetch;
    const r = await loadRules();
    expect(applyRules(r, "https://sub.block.example/x", "fetch").action).toBe("block");
    globalThis.fetch = orig;
  });
});

describe("shipped rules.kdl", () => {
  it("allows YouTube's video CDN so watch streams are not caught by generic ad filters (#647)", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => new Response(shippedRules, { status: 200 })) as typeof fetch;
    const r = await loadRules();
    expect(
      applyRules(r, "https://rr2---sn-q4fl6ndz.googlevideo.com/videoplayback?itag=18", "media"),
    ).toMatchObject({ action: "allow", matched: "googlevideo.com" });
    
    expect(applyRules(r, "https://ad.doubleclick.net/x.js", "script").action).toBe("block");
    globalThis.fetch = orig;
  });

  it("allows x.com's first-party API handshake so the login shell hydrates (#745)", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => new Response(shippedRules, { status: 200 })) as typeof fetch;
    const r = await loadRules();
    
    expect(
      applyRules(r, "https://x.com/i/api/1.1/graphql/viewer_context.json", "fetch"),
    ).toMatchObject({ action: "allow", matched: "x.com" });
    expect(
      applyRules(r, "https://x.com/i/api/1.1/graphql/user_flow.json", "fetch"),
    ).toMatchObject({ action: "allow", matched: "x.com" });
    
    expect(applyRules(r, "https://x.com/i/api/1.1/graphql/viewer_context.json", "script").action).toBe("pass");
    globalThis.fetch = orig;
  });
});

  it("allows accounts.google.com gen204 beacons so sign-in telemetry survives the live lists (#843)", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => new Response(shippedRules, { status: 200 })) as typeof fetch;
    const r = await loadRules();
    expect(
      applyRules(r, "https://accounts.google.com/v3/signin/_/AccountsSignInUi/gen204/?tmambps=0.0007", "fetch"),
    ).toMatchObject({ action: "allow", matched: "accounts.google.com" });
    expect(
      applyRules(r, "https://accounts.google.com/v3/signin/_/AccountsSignInUi/gen204/?tmambps=0.0007", "image"),
    ).toMatchObject({ action: "allow", matched: "accounts.google.com" });
    expect(
      applyRules(r, "https://accounts.google.com/v3/signin/_/AccountsSignInUi/gen204/?tmambps=0.0007", "script").action,
    ).toBe("pass");
    globalThis.fetch = orig;
  });
describe("site overrides (zl:rules)", () => {
  it("adblock false spares the host and its subdomains only", () => {
    setSiteOverrides([{ host: "doubleclick.net", adblock: false }]);
    expect(applyRules(RULES, "https://ad.doubleclick.net/x.js", "script").action).toBe("pass");
    expect(applyRules(RULES, "https://doubleclick.net/", "document").action).toBe("pass");
    expect(applyRules(RULES, "https://ads.example/a.js", "script").action).toBe("block");
  });

  it("the allow list still wins over an adblock override", () => {
    setSiteOverrides([{ host: "captcha.example", adblock: false }]);
    expect(applyRules(RULES, "https://captcha.example/widget", "script").action).toBe("allow");
  });

  it("adblock override and site UA match a trailing-dot host (#621)", () => {
    setSiteOverrides([{ host: "doubleclick.net", adblock: false }]);
    expect(applyRules(RULES, "https://doubleclick.net./x.js", "script").action).toBe("pass");
    setSiteOverrides([{ host: "news.example", ua: "TestUA/1.0" }]);
    expect(siteUaFor("https://news.example./page")).toBe("TestUA/1.0");
  });

  it("rewrite and modify still run for an overridden host", () => {
    setSiteOverrides([{ host: "insecure.example", adblock: false }]);
    const d = applyRules(RULES, "http://insecure.example/page", "document");
    expect(d.action).toBe("pass");
    expect(d.url).toBe("https://insecure.example/page");
  });

  it("the global disable still wins over per-site overrides", () => {
    setSiteOverrides([{ host: "doubleclick.net", adblock: true }]);
    setRulesEnabled(false);
    expect(applyRules(RULES, "https://doubleclick.net/x", "script").action).toBe("pass");
  });

  it("longest host suffix wins", () => {
    setSiteOverrides([{ host: "example", ua: "UA-A" }, { host: "sub.example", ua: "UA-B" }]);
    expect(siteUaFor("https://x.sub.example/")).toBe("UA-B");
    expect(siteUaFor("https://other.example/")).toBe("UA-A");
  });

  it("siteUaFor falls back to the default ua, then null", () => {
    setSiteOverrides([{ host: "example", ua: "UA-A" }], "UA-DEF");
    expect(siteUaFor("https://example/")).toBe("UA-A");
    expect(siteUaFor("https://other.org/")).toBe("UA-DEF");
    setSiteOverrides(null, "");
    expect(siteUaFor("https://example/")).toBeNull();
  });

  it("tolerates garbage input", () => {
    expect(setSiteOverrides("junk" as never, 42 as never)).toBe(0);
    expect(
      setSiteOverrides([{ host: "" }, { host: "ok.example", adblock: "yes" as never, ua: "" }]),
    ).toBe(1);
    expect(applyRules(RULES, "https://ok.example/", "document").action).toBe("pass");
    expect(siteUaFor("https://sub.ok.example/")).toBeNull();
  });
});
