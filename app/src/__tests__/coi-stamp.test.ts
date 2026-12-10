import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../transport", () => ({
  currentEngine: () => "libcurl",
  wispTransport: { ready: async () => {} },
  altRegister: () => {},
  altConfig: () => {},
  altConfigured: () => false,
  altEndpoint: () => null,
  primaryWispOverrideValue: () => null,
}));

vi.mock("../ws-runtime", () => ({
  wsBridge: { open: () => {}, closeAll: () => {} },
}));

import controlSource from "../control.ts?raw";
import swSource from "../sw.ts?raw";
import swstateSource from "../swstate.ts?raw";
import requestSource from "../request.ts?raw";
import { withCorp } from "../corp";
import { coiEnabled, setCoi } from "../swstate";
import { persistRoute } from "../request";

afterEach(() => setCoi(false));

describe("COI stamp (withCorp)", () => {
  it("defaults to unarmed", () => {
    expect(coiEnabled()).toBe(false);
  });

  it("stamps the full isolation set when armed on an engine-owned path", () => {
    setCoi(true);
    const out = withCorp(new Response("body", { status: 200 }), "/zlsw/devtools.html");
    expect(out.headers.get("cross-origin-embedder-policy")).toBe("credentialless");
    expect(out.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(out.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
    expect(out.status).toBe(200);
  });

  it("#843: never stamps COI on a proxied route path", () => {
    setCoi(true);
    const out = withCorp(new Response("body", { status: 200 }), "/zl/aHR0cHM6Ly9leGFtcGxl");
    expect(out.headers.get("cross-origin-embedder-policy")).toBeNull();
    expect(out.headers.get("cross-origin-opener-policy")).toBeNull();
    expect(out.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
  });

  it("#843: a proxied route path keeps an upstream COEP value untouched", () => {
    setCoi(true);
    const out = withCorp(
      new Response(null, { headers: { "cross-origin-embedder-policy": "require-corp" } }),
      "/zl/aHR0cHM6Ly9leGFtcGxl",
    );
    expect(out.headers.get("cross-origin-embedder-policy")).toBe("require-corp");
  });

  it("#843: never stamps COI on a shell-minted top-level document commit (the sign-in tab lands on the raw destination path)", () => {
    setCoi(true);
    const out = withCorp(new Response("body", { status: 200 }), "/ServiceLogin", true);
    expect(out.headers.get("cross-origin-embedder-policy")).toBeNull();
    expect(out.headers.get("cross-origin-opener-policy")).toBeNull();
    expect(out.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
  });

  it("adds no COEP or COOP head unarmed", () => {
    const out = withCorp(new Response("body", { status: 200 }));
    expect(out.headers.get("cross-origin-embedder-policy")).toBeNull();
    expect(out.headers.get("cross-origin-opener-policy")).toBeNull();
  });

  it("keeps an existing COEP value when unarmed", () => {
    const out = withCorp(
      new Response(null, {
        headers: { "cross-origin-embedder-policy": "require-corp" },
      }),
    );
    expect(out.headers.get("cross-origin-embedder-policy")).toBe("require-corp");
  });

  it("overrides an existing COEP value when armed on an engine-owned path", () => {
    setCoi(true);
    const out = withCorp(
      new Response(null, {
        headers: { "cross-origin-embedder-policy": "require-corp" },
      }),
      "/zlsw/devtools.html",
    );
    expect(out.headers.get("cross-origin-embedder-policy")).toBe("credentialless");
  });

  it("the sw.ts funnel passes the request path to withCorp", () => {
    expect(swSource).toContain("corpPath = cu.pathname");
    expect(swSource).toContain("corpCoiSkip = mintedTopLevelNav(e, cu)");
    expect(swSource.split("withCorp(resp, corpPath, corpCoiSkip)").length - 1).toBe(2);
  });
});

describe("coi wiring", () => {
  it("zl:config applies the coi arm beside queryRoutes", () => {
    expect(controlSource).toContain('if (typeof msg.coi === "boolean") setCoi(msg.coi);');
    expect(controlSource).toContain("coi?: boolean;");
  });

  it("swstate holds the arm, off by default", () => {
    expect(swstateSource).toContain("let coiArmed = false;");
    expect(swstateSource).toContain("export function setCoi(on: boolean): void {");
  });

  it("the arm persists with the route shape (#749)", () => {
    expect(requestSource).toContain('" coi " +');
    expect(requestSource).toContain(
      'if (typeof node.props["coi"] === "boolean") setCoi(node.props["coi"]);',
    );
  });
});

describe("persistRoute carries the coi arm (#749)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    setCoi(false);
  });

  it("writes the live coi value into the route shape", async () => {
    const puts: { url: string; body: string }[] = [];
    vi.stubGlobal("self", { registration: { scope: "https://engine.test/" } });
    vi.stubGlobal("caches", {
      open: async () => ({
        put: async (url: string, res: Response) => {
          puts.push({ url, body: await res.text() });
        },
      }),
    });
    setCoi(true);
    await persistRoute("/j/");
    expect(puts[0].body).toContain("coi #true");
    setCoi(false);
    await persistRoute("/j/");
    expect(puts[1].body).toContain("coi #false");
  });
});
