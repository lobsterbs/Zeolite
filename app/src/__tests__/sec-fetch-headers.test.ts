import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forwardedHeaders } from "../request";
import { PROXY_INJECTED_HEADERS, acceptChHintsFor, acceptLanguageValue, applyAcceptedChUa, applyChUa, applyGlifFlowHeader, navigationAccept, noteUpstreamAcceptCh, secFetchHeaders } from "../origin";

/* 2026-10-14 report: Sec-Fetch headers are BUILT from the virtual
   facts, never copied from the engine request. The exact sets a real
   browser sends, including the first-navigation set that used to be
   silence. */

describe("secFetchHeaders", () => {
  it("first navigation without initiator: none/navigate/document/?1 + UIR", () => {
    const sf = secFetchHeaders(undefined, "https://target.example/", "GET", "navigate", "document");
    expect(sf).toEqual({
      site: "none",
      mode: "navigate",
      dest: "document",
      user: "?1",
      upgradeInsecureRequests: true,
    });
  });

  it("typed tab load: the physical iframe destination is virtualized to document", () => {
    const sf = secFetchHeaders(undefined, "https://target.example/", "GET", "navigate", "iframe");
    expect(sf).toEqual({
      site: "none",
      mode: "navigate",
      dest: "document",
      user: "?1",
      upgradeInsecureRequests: true,
    });
  });

  it("initiated subframe navigation keeps its destination and drops Sec-Fetch-User", () => {
    const sf = secFetchHeaders(
      "https://a.example/page",
      "https://b.example/",
      "GET",
      "navigate",
      "iframe",
    );
    expect(sf.site).toBe("cross-site");
    expect(sf.dest).toBe("iframe");
    expect(sf.user).toBeUndefined();
    expect(sf.upgradeInsecureRequests).toBe(true);
  });

  it("#611: a main-surface navigation claims the top-level destination without Sec-Fetch-User", () => {
    const sf = secFetchHeaders(
      "https://www.google.com/",
      "https://accounts.google.com/ServiceLogin",
      "GET",
      "navigate",
      "iframe",
      true,
    );
    expect(sf.site).toBe("cross-site");
    expect(sf.mode).toBe("navigate");
    expect(sf.dest).toBe("document");
    expect(sf.user).toBeUndefined();
    expect(sf.upgradeInsecureRequests).toBe(true);
  });

  it("#611: the surface flag off keeps the physical iframe destination (fail closed)", () => {
    const sf = secFetchHeaders(
      "https://www.google.com/",
      "https://accounts.google.com/ServiceLogin",
      "GET",
      "navigate",
      "iframe",
      false,
    );
    expect(sf.dest).toBe("iframe");
    expect(sf.user).toBeUndefined();
  });

  it("navigation with a cross-site initiator reports cross-site", () => {
    const sf = secFetchHeaders(
      "https://a.example/page",
      "https://b.example/",
      "GET",
      "navigate",
      "document",
    );
    expect(sf.site).toBe("cross-site");
    expect(sf.mode).toBe("navigate");
    expect(sf.dest).toBe("document");
    expect(sf.user).toBeUndefined();
    expect(sf.upgradeInsecureRequests).toBe(true);
  });

  it("navigation with a same-origin initiator reports same-origin", () => {
    const sf = secFetchHeaders(
      "https://a.example/page",
      "https://a.example/other",
      "GET",
      "navigate",
      "document",
    );
    expect(sf.site).toBe("same-origin");
  });

  it("subresource: mode and destination from the request, site from the initiator", () => {
    const sf = secFetchHeaders("https://a.example/", "https://b.example/x", "GET", "cors", "");
    expect(sf).toEqual({ site: "cross-site", mode: "cors", dest: "empty" });
  });

  it("subresource with unknown initiator fails closed on site (no header)", () => {
    const sf = secFetchHeaders(null, "https://b.example/x", "GET", "no-cors", "script");
    expect(sf.site).toBeUndefined();
    expect(sf.mode).toBe("no-cors");
    expect(sf.dest).toBe("script");
    expect(sf.user).toBeUndefined();
    expect(sf.upgradeInsecureRequests).toBeUndefined();
  });

  it("worker destinations keep their destination", () => {
    const sf = secFetchHeaders("https://a.example/", "https://a.example/w.js", "GET", "same-origin", "worker");
    expect(sf.dest).toBe("worker");
  });
});

const CHROME_WIN =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const CHROMIUM_LINUX =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chromium/124.0.0.0 Safari/537.36";
const FIREFOX =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:126.0) Gecko/20100101 Firefox/126.0";

describe("applyChUa", () => {
  it("Chromium UA: brand list with matching major, mobile ?0, platform", () => {
    const h = new Headers();
    applyChUa(h, CHROME_WIN);
    expect(h.get("sec-ch-ua")).toContain('"Chromium";v="124"');
    expect(h.get("sec-ch-ua")).toContain('"Google Chrome";v="124"');
    // Grease brand + list order are the exact strings Chrome 124
    // sends (derived from the Chromium major, not hardcoded).
    expect(h.get("sec-ch-ua")).toBe(
      '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
    );
    expect(h.get("sec-ch-ua-mobile")).toBe("?0");
    expect(h.get("sec-ch-ua-platform")).toBe('"Windows"');
  });

  it("Chromium-only UA: no Google Chrome brand", () => {
    const h = new Headers();
    applyChUa(h, CHROMIUM_LINUX);
    expect(h.get("sec-ch-ua")).toContain('"Chromium";v="124"');
    expect(h.get("sec-ch-ua")).not.toContain("Google Chrome");
    expect(h.get("sec-ch-ua-platform")).toBe('"Linux"');
  });

  it("Firefox UA: hints absent (a Chrome UA without hints is a bot signal; so is a Firefox UA with Chromium hints)", () => {
    const h = new Headers({ "sec-ch-ua": '"stale" ', "sec-ch-ua-mobile": "?1" });
    applyChUa(h, FIREFOX);
    expect(h.get("sec-ch-ua")).toBeNull();
    expect(h.get("sec-ch-ua-mobile")).toBeNull();
    expect(h.get("sec-ch-ua-platform")).toBeNull();
  });

  it("Android mobile UA reports mobile ?1", () => {
    const h = new Headers();
    applyChUa(
      h,
      "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36",
    );
    expect(h.get("sec-ch-ua-mobile")).toBe("?1");
    expect(h.get("sec-ch-ua-platform")).toBe('"Android"');
  });

  it("grease brand and order follow the Chromium major (Chrome 120 real shape)", () => {
    const h = new Headers();
    applyChUa(h, CHROME_WIN.replace("Chrome/124", "Chrome/120"));
    expect(h.get("sec-ch-ua")).toBe(
      '"Not_A Brand";v="8", "Chromium";v="120", "Google Chrome";v="120"',
    );
  });

  it("iPhone Chromium UA reports platform iOS, not macOS", () => {
    const h = new Headers();
    applyChUa(
      h,
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/604.1",
    );
    expect(h.get("sec-ch-ua-platform")).toBe('"iOS"');
  });
});


describe("forwardedHeaders strips proxy-injected hop headers (#160)", () => {
  /* forwardedHeaders resolves the virtual referrer against
     self.location.origin; the node test env has no self. */
  const prevSelf = (globalThis as Record<string, unknown>).self;
  beforeAll(() => {
    (globalThis as Record<string, unknown>).self = {
      location: { origin: "https://engine.example" },
    };
  });
  afterAll(() => {
    if (prevSelf === undefined) delete (globalThis as Record<string, unknown>).self;
    else (globalThis as Record<string, unknown>).self = prevSelf;
  });

  it("never forwards x-forwarded-* to the upstream", () => {
    const req = new Request("https://engine.example/__zl_navh__/x", {
      method: "GET",
      headers: {
        "x-forwarded-for": "10.0.0.1",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "engine.example",
        "x-forwarded-port": "443",
        "x-real-ip": "10.0.0.1",
        "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "sec-fetch-site": "same-origin",
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "iframe",
      },
    });
    const out = forwardedHeaders(req, "https://target.example/", undefined);
    for (const h of PROXY_INJECTED_HEADERS) {
      expect(out.get(h)).toBeNull();
    }
    /* Sec-Fetch is never copied from the engine request: the input's
       "same-origin" value must not survive, and with no initiator
       the rebuilt set for a cors request stays omitted. */
    expect(out.get("sec-fetch-site")).toBeNull();
    /* The rest of the client surface passes through. */
    expect(out.get("user-agent")).toContain("Chrome/");
  });
});


describe("navigationAccept", () => {
  it("Chrome 124 claim: the pre-JXL navigation Accept", () => {
    expect(navigationAccept(CHROME_WIN)).toBe(
      "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
    );
  });

  it("Chrome 155+ claim advertises image/jxl", () => {
    expect(navigationAccept(CHROME_WIN.replace("Chrome/124", "Chrome/156"))).toContain(
      "image/jxl,image/avif,image/webp,image/apng",
    );
  });

  it("non-Chromium UA: null (the page accept stands)", () => {
    expect(navigationAccept(FIREFOX)).toBeNull();
  });
});

describe("acceptLanguageValue", () => {
  it("Chrome q-value shape, not a bare join", () => {
    expect(acceptLanguageValue(["en-US", "en"])).toBe("en-US,en;q=0.9");
    expect(acceptLanguageValue(["en-US", "en", "fr"])).toBe("en-US,en;q=0.9,fr;q=0.8");
    expect(acceptLanguageValue(["de"])).toBe("de");
  });
});

/* #714 suspect H: the wire seam synthesizes the high-entropy sec-ch-ua*
   hints an upstream origin opted into via Accept-CH, because the
   browser only sends those to origins it has seen the opt-in from and
   the engine origin is fresh. */
describe("Accept-CH opt-in registry (#714)", () => {
  it("records only sec-ch-ua* hints, matched by host with dot-suffix", () => {
    noteUpstreamAcceptCh("https://ch714-a.example/signin", new Headers({
      "accept-ch": "Sec-CH-UA-Arch, Sec-CH-UA-Bitness, sec-ch-ua-full-version-list, x-custom-hint, Sec-CH-UA-Form-Factors",
    }));
    expect(acceptChHintsFor("https://ch714-a.example/v3/signin/data/batchexecute")).toEqual(
      expect.arrayContaining(["sec-ch-ua-arch", "sec-ch-ua-bitness", "sec-ch-ua-full-version-list", "sec-ch-ua-form-factors"]),
    );
    expect(acceptChHintsFor("https://ch714-a.example/x")).not.toContain("x-custom-hint");
    // subdomain of the opted-in host inherits the opt-in
    expect(acceptChHintsFor("https://sub.ch714-a.example/x")).toContain("sec-ch-ua-arch");
    // unrelated host: nothing
    expect(acceptChHintsFor("https://ch714-b.example/x")).toEqual([]);
  });

  it("a response without Accept-CH records nothing", () => {
    noteUpstreamAcceptCh("https://ch714-c.example/", new Headers({}));
    expect(acceptChHintsFor("https://ch714-c.example/x")).toEqual([]);
  });
});

describe("applyAcceptedChUa (#714)", () => {
  const GOOGLE_ACCEPT_CH = new Headers({
    "accept-ch": "Sec-CH-UA-Arch, Sec-CH-UA-Bitness, Sec-CH-UA-Full-Version, Sec-CH-UA-Full-Version-List, Sec-CH-UA-Model, Sec-CH-UA-WoW64, Sec-CH-UA-Form-Factors, Sec-CH-UA-Platform, Sec-CH-UA-Platform-Version",
  });

  it("no-op for an origin that never sent Accept-CH", async () => {
    const h = new Headers({ "sec-ch-ua": '"Chromium";v="124"' });
    await applyAcceptedChUa(h, "https://ch714-noop.example/x", CHROME_WIN, true);
    expect(h.get("sec-ch-ua-arch")).toBeNull();
    expect(h.keys().next().value).toBe("sec-ch-ua");
  });

  it("native identity: fills the requested hints from the physical userAgentData read, never overwrites existing", async () => {
    noteUpstreamAcceptCh("https://ch714-native.example/", GOOGLE_ACCEPT_CH);
    const h = new Headers({
      "sec-ch-ua": '"Chromium";v="159", "Not/A)Brand";v="8"',
      "sec-ch-ua-mobile": "?0",
      "sec-ch-ua-platform": '"Windows"',
      "sec-ch-ua-arch": '"arm"', // already present: must survive
    });
    const reader = async (hints: string[]) => ({
      architecture: "x86",
      bitness: "64",
      fullVersion: "159.0.8154.6",
      fullVersionList: [{ brand: "Chromium", version: "159.0.8154.6" }, { brand: "Not/A)Brand", version: "8.0.0.0" }],
      model: "",
      platformVersion: "10.0.0",
      wow64: false,
      formFactors: ["Desktop"],
      requested: hints,
    });
    await applyAcceptedChUa(h, "https://ch714-native.example/v3/signin/data/batchexecute", CHROME_WIN, true, reader);
    expect(h.get("sec-ch-ua-arch")).toBe('"arm"');
    expect(h.get("sec-ch-ua-bitness")).toBe('"64"');
    expect(h.get("sec-ch-ua-full-version")).toBe('"159.0.8154.6"');
    expect(h.get("sec-ch-ua-full-version-list")).toBe('"Chromium";v="159.0.8154.6", "Not/A)Brand";v="8.0.0.0"');
    expect(h.get("sec-ch-ua-model")).toBe('""');
    expect(h.get("sec-ch-ua-platform-version")).toBe('"10.0.0"');
    expect(h.get("sec-ch-ua-wow64")).toBe("?0");
    // Chromium 159 wire form: the bare JSON string, not a list (CDP-verified)
    expect(h.get("sec-ch-ua-form-factors")).toBe('"Desktop"');
    // the low-entropy trio the browser already sent is untouched
    expect(h.get("sec-ch-ua-mobile")).toBe("?0");
  });

  it("non-native identity: hints derived from the wire UA, physical read ignored", async () => {
    noteUpstreamAcceptCh("https://ch714-derived.example/", GOOGLE_ACCEPT_CH);
    const h = new Headers({ "sec-ch-ua": '"Chromium";v="124"', "sec-ch-ua-mobile": "?0", "sec-ch-ua-platform": '"Windows"' });
    const reader = async () => ({ architecture: "arm", bitness: "64" }); // must NOT be used
    await applyAcceptedChUa(h, "https://ch714-derived.example/x", CHROME_WIN, false, reader);
    expect(h.get("sec-ch-ua-arch")).toBe('"x86"');
    expect(h.get("sec-ch-ua-bitness")).toBe('"64"');
    expect(h.get("sec-ch-ua-platform-version")).toBe('"10.0.0"');
    expect(h.get("sec-ch-ua-model")).toBe('""');
    expect(h.get("sec-ch-ua-wow64")).toBe("?0");
    // the wire UA itself carries the full build, so the list derives from it
    expect(h.get("sec-ch-ua-full-version-list")).toBe(
      '"Chromium";v="124.0.0.0", "Google Chrome";v="124.0.0.0", "Not-A.Brand";v="99.0.0.0"',
    );
  });

  it("native identity without a physical reader falls back to the derived path", async () => {
    noteUpstreamAcceptCh("https://ch714-fallback.example/", GOOGLE_ACCEPT_CH);
    const h = new Headers({ "sec-ch-ua-platform": '"Windows"' });
    // reader that throws: derived path must still fill the family
    await applyAcceptedChUa(h, "https://ch714-fallback.example/x", CHROME_WIN, true, async () => { throw new Error("no uad"); });
    expect(h.get("sec-ch-ua-arch")).toBe('"x86"');
    expect(h.get("sec-ch-ua-platform-version")).toBe('"10.0.0"');
  });

  it("only hints the origin requested are attached (nothing unsolicited)", async () => {
    noteUpstreamAcceptCh("https://ch714-sparse.example/", new Headers({ "accept-ch": "Sec-CH-UA-Arch" }));
    const h = new Headers({});
    await applyAcceptedChUa(h, "https://ch714-sparse.example/x", CHROME_WIN, false);
    expect(h.get("sec-ch-ua-arch")).toBe('"x86"');
    expect(h.get("sec-ch-ua-bitness")).toBeNull();
    expect(h.get("sec-ch-ua-model")).toBeNull();
  });
});

/* #714 suspect F: the Glif flow header on the sign-in batchexecute -
   wire-verified to move MI613e past the [13] generic refusal. */
describe("applyGlifFlowHeader (#714)", () => {
  it("sets the Glif flow header on an accounts.google.com batchexecute when absent", () => {
    const h = new Headers();
    applyGlifFlowHeader(h, "https://accounts.google.com/v3/signin/_/AccountsSignInUi/data/batchexecute?rpcids=MI613e");
    expect(h.get("x-goog-ext-278367001-jspb")).toBe('["GlifWebSignIn"]');
  });

  it("never overwrites a page-minted value", () => {
    const h = new Headers({ "x-goog-ext-278367001-jspb": '["WebLiteSignIn"]' });
    applyGlifFlowHeader(h, "https://accounts.google.com/v3/signin/_/AccountsSignInUi/data/batchexecute?rpcids=MI613e");
    expect(h.get("x-goog-ext-278367001-jspb")).toBe('["WebLiteSignIn"]');
  });

  it("leaves other hosts and paths untouched", () => {
    const h1 = new Headers();
    applyGlifFlowHeader(h1, "https://example.com/v3/signin/_/AccountsSignInUi/data/batchexecute?rpcids=MI613e");
    expect(h1.get("x-goog-ext-278367001-jspb")).toBeNull();
    const h2 = new Headers();
    applyGlifFlowHeader(h2, "https://accounts.google.com/v3/signin/identifier");
    expect(h2.get("x-goog-ext-278367001-jspb")).toBeNull();
  });
});
