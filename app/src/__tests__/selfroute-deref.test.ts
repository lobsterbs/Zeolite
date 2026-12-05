import { beforeEach, describe, expect, it } from "vitest";
import { b64uEncode, encodeDest, encodeNavHandle, setRouteKey, setScheme } from "../codec";
import { derefSelfRoute } from "../request";

/* #112 follow-up: page JS that builds <real origin> + location.pathname
   sends the engine route token upstream as the path. The engine decodes
   its own token and fetches the decoded page instead. */
const ENGINE = "https://proxy.example";
const KEY = b64uEncode(new Uint8Array(16).map((_, i) => i));

beforeEach(() => {
  setScheme("/j/");
  setRouteKey(null);
});

describe("derefSelfRoute (#112 follow-up)", () => {
  it("dereferences an embedded keyed route token to the decoded page", () => {
    setRouteKey(KEY);
    const route = encodeDest("https://www.google.com/sorry/index");
    expect(derefSelfRoute("https://www.google.com" + route + "?x=1", ENGINE))
      .toBe("https://www.google.com/sorry/index?x=1");
  });

  it("dereferences an embedded nav handle inside its TTL", () => {
    setRouteKey(KEY);
    const tok = encodeNavHandle("https://www.google.com/sorry/index");
    if (tok === null) throw new Error("nav handle mint failed");
    /* #144: the handle route carries the real path as its suffix */
    expect(derefSelfRoute("https://www.google.com/__zl_navh__/" + tok + "/sorry/index?x=1", ENGINE))
      .toBe("https://www.google.com/sorry/index?x=1");
  });

  it("keeps the decoded page's own query when the built URL has none", () => {
    setRouteKey(KEY);
    const route = encodeDest("https://www.google.com/sorry/index?q=hi");
    expect(derefSelfRoute("https://www.google.com" + route, ENGINE))
      .toBe("https://www.google.com/sorry/index?q=hi");
  });

  it("leaves a real upstream path that merely looks like a route alone", () => {
    setRouteKey(KEY);
    const t = "https://www.google.com/j/not-a-token?x=1";
    expect(derefSelfRoute(t, ENGINE)).toBe(t);
  });

  /* AI-overview asset class: the route was minted for an asset on a
     sibling host, page JS rebuilt it under the page origin. The
     MAC-authenticated token decodes to its minted destination. */
  it("dereferences across origins when the token decodes", () => {
    setRouteKey(KEY);
    const route = encodeDest("https://www.gstatic.com/asset.css");
    expect(derefSelfRoute("https://www.google.com" + route + "?x=1", ENGINE))
      .toBe("https://www.gstatic.com/asset.css?x=1");
  });

  it("leaves engine-origin URLs, non-http schemes and garbage alone", () => {
    expect(derefSelfRoute(ENGINE + "/j/whatever", ENGINE)).toBe(ENGINE + "/j/whatever");
    expect(derefSelfRoute("ftp://x/j/a", ENGINE)).toBe("ftp://x/j/a");
    expect(derefSelfRoute("not a url", ENGINE)).toBe("not a url");
  });

  /* #755: page JS wrote "https://" + location.origin + <rewritten
     route path> (Discord's /api/v9/experiments class); the rewriter
     minted the whole scheme-glued string as a route destination, so the
     target parses as host "https" and pathname "//<engine>/<route>/<tail>". */
  it("unwraps a scheme-glued join and dereferences the embedded route", () => {
    setRouteKey(KEY);
    const route = encodeDest("https://discord.com");
    const glued = "https://https//" + "proxy.example" + route + "/api/v9/experiments?with_guild_experiments=true";
    expect(derefSelfRoute(glued, ENGINE)).toBe("https://discord.com/api/v9/experiments?with_guild_experiments=true");
    const gluedHttp = "https://http//proxy.example" + route + "/api/v9/auth/location-metadata";
    expect(derefSelfRoute(gluedHttp, ENGINE)).toBe("https://discord.com/api/v9/auth/location-metadata");
  });

  it("leaves a scheme-glued URL without a decodable route alone (fail closed)", () => {
    setRouteKey(KEY);
    const t = "https://https//proxy.example/api/v9/experiments?x=1";
    expect(derefSelfRoute(t, ENGINE)).toBe(t);
  });

  it("leaves a scheme-glued URL minted under a foreign key alone (fail closed)", () => {
    setRouteKey(KEY);
    const route = encodeDest("https://discord.com");
    setRouteKey(b64uEncode(new Uint8Array(16).fill(9)));
    const t = "https://https//proxy.example" + route + "/api/v9/x";
    expect(derefSelfRoute(t, ENGINE)).toBe(t);
  });
});
