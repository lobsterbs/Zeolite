import { describe, expect, it, vi } from "vitest";
import { clientHintsForUa, formatUaBrands } from "../useragent";
import { applyChUa } from "../origin";
import { DEFAULT_PROFILE, fingerprintScript, resolveProfile, workerFingerprintScript } from "../fingerprint";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.7827.12 Safari/537.36";
const NATIVE = "Mozilla/5.0 (X11; CrOS x86_64 16123.0.0) AppleWebKit/537.36 Chrome/154.0.0.0 Safari/537.36";
const entropy = ["fullVersionList", "uaFullVersion", "platformVersion", "architecture", "bitness", "model", "wow64"];
function realm(worker: boolean, matchUserAgent = true, ua = UA) {
  /* #540: Chromium hands out a NEW NavigatorUAData on every read of
     navigator.userAgentData; only its prototype is shared, so the
     realm models per-read fresh instances like the live browser. */
  class NavigatorUAData {
    get brands() { return [{ brand: "Physical Chrome", version: "154" }]; }
    get mobile() { return false; }
    get platform() { return "Chrome OS"; }
    toJSON() { return { brands: this.brands, mobile: this.mobile, platform: this.platform }; }
    async getHighEntropyValues(_hints?: unknown) { return { physical: true }; }
  }
  class Navigator {
    get userAgent() { return NATIVE; } get appVersion() { return "native version"; }
    get platform() { return "Linux x86_64"; } get language() { return "nb-NO"; }
    get languages() { return ["nb-NO"]; } get userAgentData() { return new NavigatorUAData(); }
  }
  const global = { navigator: new Navigator() };
  const p = resolveProfile({ userAgent: ua, matchUserAgent, canvasSeed: "unit" });
  new Function("Navigator", "globalThis", worker ? workerFingerprintScript(p) : fingerprintScript(p))(Navigator, global);
  return { nav: global.navigator };
}
describe("shared UA identity (#429/#437)", () => {
  it("keeps window, worker and low/high entropy wire identity in agreement", async () => {
    for (const worker of [false, true]) {
      const { nav } = realm(worker);
      expect(nav.userAgent).toBe(UA); expect(nav.platform).toBe("Win32");
      const firstRead = nav.userAgentData; expect(firstRead).not.toBe(nav.userAgentData);
      const data: any = await nav.userAgentData.getHighEntropyValues(entropy);
      const wire = new Headers({ "sec-ch-ua-full-version-list": "physical", "sec-ch-ua-full-version": "physical",
        "sec-ch-ua-platform-version": "physical", "sec-ch-ua-arch": "physical", "sec-ch-ua-bitness": "physical",
        "sec-ch-ua-model": "physical", "sec-ch-ua-wow64": "?0" });
      applyChUa(wire, UA);
      expect(wire.get("sec-ch-ua")).toBe(formatUaBrands(data.brands));
      expect(wire.get("sec-ch-ua-full-version-list")).toBe(formatUaBrands(data.fullVersionList));
      expect(wire.get("sec-ch-ua-full-version")).toBe(JSON.stringify(data.uaFullVersion));
      expect(wire.get("sec-ch-ua-platform")).toBe(JSON.stringify(data.platform));
      expect(wire.get("sec-ch-ua-mobile")).toBe(data.mobile ? "?1" : "?0");
      expect(wire.get("sec-ch-ua-arch")).toBe(JSON.stringify(data.architecture));
      expect(wire.get("sec-ch-ua-bitness")).toBe(JSON.stringify(data.bitness));
      expect(data.platformVersion).toBe("10.0.0");
      expect(data.model).toBe("");
      expect(data.wow64).toBe(false);
      expect(wire.get("sec-ch-ua-platform-version")).toBe(JSON.stringify(data.platformVersion));
      expect(wire.get("sec-ch-ua-model")).toBe(JSON.stringify(data.model));
      expect(wire.get("sec-ch-ua-wow64")).toBe("?0");
      expect(data.uaFullVersion).toBe(clientHintsForUa(UA)!.uaFullVersion);
      expect(nav.userAgentData.toJSON().platform).toBe("Windows");
      const brands = nav.userAgentData.brands; brands[0].brand = "changed";
      expect(nav.userAgentData.brands[0].brand).not.toBe("changed");
    }
  });
  it("preserves native high entropy when no identity is changed", () => {
    const h = new Headers({ "sec-ch-ua-platform-version": "native", "sec-ch-ua-model": "native" });
    applyChUa(h, NATIVE, true); expect(h.get("sec-ch-ua-model")).toBe("native"); expect(h.get("sec-ch-ua-platform-version")).toBe("native");
  });
  it("never mixes derived low-entropy hints with preserved native high-entropy hints", () => {
    /* Regression: the wire once carried sec-ch-ua rewritten to
       "Google Chrome";v="159" next to a preserved native
       sec-ch-ua-full-version-list of "HeadlessChrome" - brand lists
       that disagree inside the client hints. */
    const HEADLESS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.8154.6 Safari/537.36";
    const nativeLow = '"HeadlessChrome";v="159", "Not/A)Brand";v="8", "Chromium";v="159"';
    const nativeList = '"HeadlessChrome";v="159.0.8154.6", "Not/A)Brand";v="8.0.0.0", "Chromium";v="159.0.8154.6"';
    const h = new Headers({
      "sec-ch-ua": nativeLow,
      "sec-ch-ua-mobile": "?0",
      "sec-ch-ua-platform": '"Windows"',
      "sec-ch-ua-full-version-list": nativeList,
      "sec-ch-ua-full-version": '"159.0.8154.6"',
    });
    applyChUa(h, HEADLESS, true);
    expect(h.get("sec-ch-ua")).toBe(nativeLow);
    expect(h.get("sec-ch-ua-mobile")).toBe("?0");
    expect(h.get("sec-ch-ua-platform")).toBe('"Windows"');
    expect(h.get("sec-ch-ua-full-version-list")).toBe(nativeList);
    expect(h.get("sec-ch-ua-full-version")).toBe('"159.0.8154.6"');
    const brands = (v: string | null): string[] => [...(v ?? "").matchAll(/"([^"]+)";v=/g)].map((m) => m[1]);
    expect(brands(h.get("sec-ch-ua"))).toEqual(brands(h.get("sec-ch-ua-full-version-list")));
  });
  it("derived low- and high-entropy brand lists agree when not preserving", () => {
    const h = new Headers({ "sec-ch-ua": "stale", "sec-ch-ua-full-version-list": "stale", "sec-ch-ua-full-version": "stale" });
    applyChUa(h, UA);
    const brands = (v: string | null): string[] => [...(v ?? "").matchAll(/"([^"]+)";v=/g)].map((m) => m[1]);
    expect(h.get("sec-ch-ua")).not.toBe("stale");
    expect(brands(h.get("sec-ch-ua"))).toEqual(brands(h.get("sec-ch-ua-full-version-list")));
  });
  it("does not send unrequested high entropy", () => {
    const h = new Headers(); applyChUa(h, UA);
    for (const k of ["full-version", "full-version-list", "arch"]) expect(h.has("sec-ch-ua-" + k)).toBe(false);
  });
  it("keeps all native UA surfaces when matching is disabled", async () => {
    for (const worker of [false, true]) {
      const { nav } = realm(worker, false);
      expect(nav.userAgent).toBe(NATIVE); expect(nav.appVersion).toBe("native version"); expect(nav.platform).toBe("Linux x86_64");
      expect(nav.userAgentData.platform).toBe("Chrome OS"); expect(await nav.userAgentData.getHighEntropyValues()).toEqual({ physical: true });
      expect(nav.language).toBe("en-US");
    }
  });
  it("does not expose Chromium data for a non-Chromium UA", () => {
    const ff = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:149.0) Gecko/20100101 Firefox/149.0";
    expect(clientHintsForUa(ff)).toBeNull(); const h = new Headers({ "sec-ch-ua": "physical", "sec-ch-ua-model": "physical" });
    applyChUa(h, ff); expect([...h.keys()]).toEqual([]);
    expect(realm(false, true, ff).nav.userAgentData).toBeUndefined(); expect(realm(true, true, ff).nav.userAgentData).toBeUndefined();
  });
  it("does not invent full versions/CPUs from absent markers", () => {
    const ua = "Mozilla/5.0 (Linux; Android 13) Chrome/149 Mobile"; const data = clientHintsForUa(ua)!;
    for (const k of ["uaFullVersion", "fullVersionList", "architecture", "bitness"]) expect(data).not.toHaveProperty(k);
    const h = new Headers({ "sec-ch-ua-full-version": "physical", "sec-ch-ua-arch": "physical" }); applyChUa(h, ua);
    expect(h.has("sec-ch-ua-full-version")).toBe(false); expect(h.has("sec-ch-ua-arch")).toBe(false);
  });
  it("does not mistake Win64 for an x86 CPU on ARM", () => {
    expect(clientHintsForUa(UA.replace("Win64; x64", "Win64; arm64"))?.architecture).toBe("arm");
    expect(clientHintsForUa(UA.replace("Win64; x64", "Win64"))).not.toHaveProperty("architecture");
  });
  it("does not invent userAgentData where the browser has no such API", () => {
    for (const userAgent of [UA, "Mozilla/5.0 (Windows NT 10.0; rv:149.0) Gecko/20100101 Firefox/149.0"]) {
      class Navigator {} const global = { navigator: new Navigator() };
      new Function("Navigator", "globalThis", fingerprintScript(resolveProfile({ userAgent })))(Navigator, global);
      expect("userAgentData" in global.navigator).toBe(false);
    }
  });
  it("defaults and validates the host option", () => {
    expect(resolveProfile({ userAgent: DEFAULT_PROFILE.userAgent }).matchUserAgent).toBe(true);
    expect(resolveProfile({ userAgent: DEFAULT_PROFILE.userAgent, matchUserAgent: false }).matchUserAgent).toBe(false);
    expect(() => resolveProfile({ userAgent: DEFAULT_PROFILE.userAgent, matchUserAgent: "false" })).toThrow("matchUserAgent");
  });
});

/* #540: the JS client-hints surface must match the wire surface on
   the fields the bg programs read (platformVersion, model, wow64),
   and the full version must not be the implausible reduced
   major.0.0.0 when the same-major physical build is known. */
describe("client-hints completion (#540)", () => {
  const REDUCED = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";
  const ANDROID = "Mozilla/5.0 (Linux; Android 13) Chrome/149 Mobile Safari/537.36";

  it("derives platformVersion from the UA OS marker", () => {
    expect(clientHintsForUa(REDUCED)!.platformVersion).toBe("10.0.0");
    expect(clientHintsForUa(UA.replace("Windows NT 10.0", "Windows NT 6.1"))!.platformVersion).toBe("6.1.0");
    expect(clientHintsForUa(ANDROID)!.platformVersion).toBe("13.0.0");
    expect(clientHintsForUa(UA.replace("Windows NT 10.0; Win64; x64", "Macintosh; Intel Mac OS X 10_15_7"))!.platformVersion).toBe("10.15.7");
    expect(clientHintsForUa(UA.replace("Windows NT 10.0; Win64; x64", "Macintosh; Intel Mac OS X 14_1_2"))!.platformVersion).toBe("14.1.2");
    /* CrOS build numbers and Linux are not derivable: honest absence. */
    expect(clientHintsForUa(NATIVE)).not.toHaveProperty("platformVersion");
    expect(clientHintsForUa("Mozilla/5.0 (X11; Linux x86_64) Chrome/159.0.0.0 Safari/537.36")).not.toHaveProperty("platformVersion");
  });

  it("desktop model is empty, wow64 follows the UA, mobile model stays absent", () => {
    expect(clientHintsForUa(REDUCED)!.model).toBe("");
    expect(clientHintsForUa(REDUCED)!.wow64).toBe(false);
    expect(clientHintsForUa(UA.replace("Win64; x64", "WOW64"))!.wow64).toBe(true);
    expect(clientHintsForUa(ANDROID)).not.toHaveProperty("model");
    expect(clientHintsForUa(UA.replace("Windows NT 10.0; Win64; x64", "Macintosh; Intel Mac OS X 10_15_7"))!.model).toBe("");
  });

  it("reuses a same-major physical build for the reduced full version", () => {
    const hinted = clientHintsForUa(REDUCED, "159.0.8154.6")!;
    expect(hinted.uaFullVersion).toBe("159.0.8154.6");
    expect(hinted.fullVersionList!.every((b) => b.version === "159.0.8154.6" || /^\d+\.0\.0\.0$/.test(b.version))).toBe(true);
    /* Mismatched major: the hint is ignored, the claim stands alone. */
    expect(clientHintsForUa(REDUCED, "130.0.6723.116")!.uaFullVersion).toBe("159.0.0.0");
    expect(clientHintsForUa(REDUCED)!.uaFullVersion).toBe("159.0.0.0");
    /* An explicit UA build always wins over the hint. */
    expect(clientHintsForUa(UA, "149.0.9999.99")!.uaFullVersion).toBe("149.0.7827.12");
    /* A bare-major UA stays absent without a hint, full with one. */
    expect(clientHintsForUa(ANDROID)).not.toHaveProperty("uaFullVersion");
    expect(clientHintsForUa(ANDROID, "149.0.7827.12")!.uaFullVersion).toBe("149.0.7827.12");
  });

  it("reports the persona through the shared prototype on per-read fresh instances (#540)", async () => {
    /* Live conviction 2026-11-27: Chromium no longer caches the
       NavigatorUAData object (navigator.userAgentData !==
       navigator.userAgentData on 154+), so patching the captured
       instance never reaches later reads; the compiled script must
       patch the prototype every fresh instance inherits. */
    const { nav } = realm(false, true, REDUCED);
    const fresh = nav.userAgentData;
    expect(fresh).not.toBe(nav.userAgentData);
    const data: any = await fresh.getHighEntropyValues(["platformVersion", "model", "wow64"]);
    expect(data.platform).toBe("Windows");
    expect(data.platformVersion).toBe("10.0.0");
    expect(data.model).toBe("");
    expect(data.wow64).toBe(false);
    expect(fresh.toJSON().platform).toBe("Windows");
    expect(fresh.brands.some((b: { brand: string }) => b.brand === "Google Chrome")).toBe(true);
  });

  it("keeps the wire and the page in agreement under a same-major runtime (#540)", async () => {
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.8154.6 Safari/537.36" });
    try {
      const { nav } = realm(false, true, REDUCED);
      const data: any = await nav.userAgentData.getHighEntropyValues(["fullVersionList", "platformVersion", "model", "wow64"]);
      const wire = new Headers({ "sec-ch-ua-full-version-list": "physical", "sec-ch-ua-platform-version": "physical", "sec-ch-ua-model": "physical", "sec-ch-ua-wow64": "?0" });
      applyChUa(wire, REDUCED);
      expect(wire.get("sec-ch-ua-full-version-list")).toBe(formatUaBrands(data.fullVersionList));
      expect(wire.get("sec-ch-ua-platform-version")).toBe(JSON.stringify(data.platformVersion));
      expect(wire.get("sec-ch-ua-model")).toBe(JSON.stringify(data.model));
      expect(wire.get("sec-ch-ua-wow64")).toBe("?0");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
