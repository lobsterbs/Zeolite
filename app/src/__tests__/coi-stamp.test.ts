import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../transport", () => ({
  currentEngine: () => "libcurl",
  wispTransport: { ready: async () => {} },
  altRegister: () => {},
  altConfig: () => {},
  altConfigured: () => false,
  /* persistRoute reads these; the mock must answer them or the
     silent storage catch swallows the TypeError. */
  altEndpoint: () => null,
  primaryWispOverrideValue: () => null,
}));

vi.mock("../ws-runtime", () => ({
  wsBridge: { open: () => {}, closeAll: () => {} },
}));

import controlSource from "../control.ts?raw";
import swstateSource from "../swstate.ts?raw";
import requestSource from "../request.ts?raw";
import { withCorp } from "../corp";
import { coiEnabled, setCoi } from "../swstate";
import { persistRoute } from "../request";

/* COI parity: the coi zl:config arm stamps the full isolation set
   (COOP: same-origin, COEP: credentialless) on engine-served
   responses (the same rebuild as the CORP stamp), so proxied frame
   documents join a cross-origin-isolated deployment's agent cluster
   and pages can reach SharedArrayBuffer. The pair is load-bearing:
   an isolated embedder rejects CORP-only frame documents with
   ERR_BLOCKED_BY_RESPONSE (#749, the 2026-12-03 flag incident - the
   server-served guest-host frames with the full set loaded while
   the SW-served pane document with CORP only was blocked). Unarmed:
   no COEP or COOP head is added. The arm persists with the route
   shape (route-config coi, #749): an idle-killed worker restores it
   instead of silently disarming isolation. */

afterEach(() => setCoi(false));

describe("COI stamp (withCorp)", () => {
  it("defaults to unarmed", () => {
    expect(coiEnabled()).toBe(false);
  });

  it("stamps the full isolation set when armed", () => {
    setCoi(true);
    const out = withCorp(new Response("body", { status: 200 }));
    expect(out.headers.get("cross-origin-embedder-policy")).toBe("credentialless");
    expect(out.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(out.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
    expect(out.status).toBe(200);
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

  it("overrides an existing COEP value when armed", () => {
    setCoi(true);
    const out = withCorp(
      new Response(null, {
        headers: { "cross-origin-embedder-policy": "require-corp" },
      }),
    );
    expect(out.headers.get("cross-origin-embedder-policy")).toBe("credentialless");
  });
});

/* Wiring contracts (the anchorshim install-order pattern): the arm
   must move through the control plane like its sibling knobs, the
   state must live in swstate, and since #749 the arm must persist
   with the route shape - a silent rewiring, or a regression back to
   the ephemeral design that an idle kill silently disarms, is
   caught here. */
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

/* #749: the persisted record must carry the live coi bit so an
   idle-killed worker restores isolation instead of serving
   CORP-only frame documents an isolated embedder rejects. */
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

