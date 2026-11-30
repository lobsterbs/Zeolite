import { beforeEach, describe, expect, it } from "vitest";
import { b64uEncode, encodeDest, setRouteKey, setScheme } from "../codec";
import { virtualNavQueryEngineOrigins } from "../request";

/* Hotlink-guard self-redirect chains (2026-11-30 report): a page guard
   that believes it was embedded from a foreign origin re-navigates the
   pane to itself stapling its own location view into a query param.
   Under the engine the location view names the deployment origin, so
   the chain nests engine URLs and grows one layer per hop while the
   guard never sees a domain it accepts. The seam rewrites engine-origin
   query values to the re-emitting page's origin; everything else is
   byte-exact pass-through. */
const ENGINE = "https://lobsterbrowse-content-t189.onrender.com";
const SITE = "https://www.example-guard.test";
const KEY = b64uEncode(new Uint8Array(16).map((_, i) => i));

describe("virtualNavQueryEngineOrigins (hotlink-guard chain class)", () => {
  beforeEach(() => {
    setScheme("/j/");
    setRouteKey(null);
  });

  it("rewrites the engine-origin location view to the page origin (first chained hop)", () => {
    const hop2 =
      SITE +
      "/?utm_source=" +
      encodeURIComponent(ENGINE + "/") +
      "&utm_medium=redirects&utm_campaign=hotlinkerredirects";
    expect(virtualNavQueryEngineOrigins(hop2, "", ENGINE, SITE + "/"))
      .toBe(
        SITE +
          "/?utm_source=" +
          encodeURIComponent(SITE + "/") +
          "&utm_medium=redirects&utm_campaign=hotlinkerredirects",
      );
  });

  it("keeps the nested inner bytes and swaps only the outermost engine origin", () => {
    const inner = encodeURIComponent(ENGINE + "/");
    const view = ENGINE + "/?utm_source=" + inner + "&utm_medium=redirects&utm_campaign=hotlinkerredirects";
    const hop3 = SITE + "/?utm_source=" + encodeURIComponent(view) + "&utm_medium=redirects&utm_campaign=hotlinkerredirects";
    const fixedView =
      SITE + "/?utm_source=" + inner + "&utm_medium=redirects&utm_campaign=hotlinkerredirects";
    expect(virtualNavQueryEngineOrigins(hop3, "", ENGINE, SITE + "/"))
      .toBe(
        SITE +
          "/?utm_source=" +
          encodeURIComponent(fixedView) +
          "&utm_medium=redirects&utm_campaign=hotlinkerredirects",
      );
  });

  it("rewrites every engine-origin value in the navigation query", () => {
    const both =
      SITE +
      "/?from=" +
      encodeURIComponent(ENGINE + "/watch?v=1") +
      "&next=" +
      encodeURIComponent(ENGINE + "/?p=2");
    expect(virtualNavQueryEngineOrigins(both, "", ENGINE, SITE + "/"))
      .toBe(
        SITE +
          "/?from=" +
          encodeURIComponent(SITE + "/watch?v=1") +
          "&next=" +
          encodeURIComponent(SITE + "/?p=2"),
      );
  });

  it("rewrites the explicit-port engine origin forms too", () => {
    const ported = SITE + "/?utm_source=" + encodeURIComponent(ENGINE + ":443/");
    expect(virtualNavQueryEngineOrigins(ported, "", ENGINE, SITE + "/"))
      .toBe(SITE + "/?utm_source=" + encodeURIComponent(SITE + "/"));
    const httpPort = SITE + "/?utm_source=" + encodeURIComponent(ENGINE + ":80/");
    expect(virtualNavQueryEngineOrigins(httpPort, "", ENGINE, SITE + "/"))
      .toBe(SITE + "/?utm_source=" + encodeURIComponent(SITE + "/"));
  });

  it("recovers the page origin from a verified engine-route referrer", () => {
    setRouteKey(KEY);
    const ref = ENGINE + encodeDest(SITE + "/watch?v=1");
    const hop = SITE + "/?utm_source=" + encodeURIComponent(ENGINE + "/watch?v=1");
    expect(virtualNavQueryEngineOrigins(hop, ref, ENGINE)).toBe(
      SITE + "/?utm_source=" + encodeURIComponent(SITE + "/watch?v=1"),
    );
  });

  it("leaves values naming other origins alone", () => {
    const foreign =
      SITE + "/?utm_source=" + encodeURIComponent("https://elsewhere.example/") + "&utm_medium=redirects";
    expect(virtualNavQueryEngineOrigins(foreign, "", ENGINE, SITE + "/")).toBe(foreign);
  });

  it("fails closed without a verified page origin", () => {
    const hop = SITE + "/?utm_source=" + encodeURIComponent(ENGINE + "/");
    expect(virtualNavQueryEngineOrigins(hop, "", ENGINE)).toBe(hop);
    expect(virtualNavQueryEngineOrigins(hop, ENGINE + "/", ENGINE)).toBe(hop);
  });

  it("fails closed when the page origin is engine-shaped", () => {
    const hop = SITE + "/?utm_source=" + encodeURIComponent(ENGINE + "/");
    expect(virtualNavQueryEngineOrigins(hop, "", ENGINE, ENGINE + "/")).toBe(hop);
  });

  it("never dereferences engine route tails into site URLs", () => {
    const navHandle =
      SITE + "/?utm_source=" + encodeURIComponent(ENGINE + "/__zl_navh__/abc123/");
    expect(virtualNavQueryEngineOrigins(navHandle, "", ENGINE, SITE + "/")).toBe(navHandle);
    setRouteKey(KEY);
    const keyed =
      SITE + "/?utm_source=" + encodeURIComponent(ENGINE + "/j/" + "AAAAAAAAAAAAAAAAAAAAAA");
    expect(virtualNavQueryEngineOrigins(keyed, "", ENGINE, SITE + "/")).toBe(keyed);
    const legacy =
      SITE + "/?utm_source=" + encodeURIComponent(ENGINE + "/zl/legacy");
    expect(virtualNavQueryEngineOrigins(legacy, "", ENGINE, SITE + "/")).toBe(legacy);
    const prel =
      SITE + "/?utm_source=" + encodeURIComponent(ENGINE + "/__zl_prel__/x");
    expect(virtualNavQueryEngineOrigins(prel, "", ENGINE, SITE + "/")).toBe(prel);
    const navMarker =
      SITE + "/?utm_source=" + encodeURIComponent(ENGINE + "/__zl_nav__/x");
    expect(virtualNavQueryEngineOrigins(navMarker, "", ENGINE, SITE + "/")).toBe(navMarker);
  });

  it("keeps surviving params and the engine handle param byte-exact", () => {
    const raw =
      SITE +
      "/?utm_source=" +
      encodeURIComponent(ENGINE + "/") +
      "&utm_medium=redirects&zlNavh=abc123&flag";
    expect(virtualNavQueryEngineOrigins(raw, "", ENGINE, SITE + "/"))
      .toBe(
        SITE +
          "/?utm_source=" +
          encodeURIComponent(SITE + "/") +
          "&utm_medium=redirects&zlNavh=abc123&flag",
      );
  });

  it("passes non-http and query-less targets through unchanged", () => {
    expect(virtualNavQueryEngineOrigins("about:blank", "", ENGINE, SITE + "/")).toBe("about:blank");
    const plain = SITE + "/watch?v=1";
    expect(virtualNavQueryEngineOrigins(plain, "", ENGINE, SITE + "/")).toBe(plain);
  });
});
