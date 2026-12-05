import "fake-indexeddb/auto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SiteRules } from "../siteconfig";

/* #724 (creepjs.org): the site's webpack chunks carry a hardcoded
   partner dataset whose client-side integrity validator host-checks
   every URL literal; the JS URL-literal pass rewrites those DATA
   literals into engine routes and the validator throws at module
   init. The siteconfig `literal-rewrite "off"` rule gates both JS
   serve seams in request.ts: the literal pass skips, the specifier
   pass and runtime seams stay. This pins the key parse and the
   fresh-serve gate against a fixture shaped like module 8031. */

const state = vi.hoisted(() => ({
  rules: {} as SiteRules,
  bodies: [] as string[],
}));

vi.mock("../siteconfig", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../siteconfig")>()),
  siteRules: async () => state.rules,
}));

vi.mock("../rewriter_wasm/rewriter_wasm.js", () => ({
  default: async () => {},
  JsRewriter: class {
    constructor(
      _origin: string,
      _base: string,
      _prefix: string,
      _codec: string,
      _key?: string,
    ) {}
    set_location_policy(_m: string, _c: number) {}
    set_origin_pinning_skip(_on: boolean) {}
    rewrite_script(source: string) {
      /* stand-in for the wasm literal pass: route the hardcoded
         partner URL literal to an engine route */
      return source.replaceAll(
        "https://brightdata.com/",
        "https://engine.example/j/TOKEN",
      );
    }
    take_location_events() {
      return "";
    }
    free() {}
  },
}));

vi.mock("../transport", () => ({
  currentEngine: () => "libcurl",
  wispTransport: {
    ready: async () => {},
    fetch: async (_req: unknown, init?: { body?: unknown }) => {
      state.bodies.push(String(init?.body ?? ""));
      return new Response(FIXTURE, {
        status: 200,
        headers: { "content-type": "application/javascript" },
      });
    },
  },
}));

import { parseKdl } from "../kdl";
import { rulesFromNodes } from "../siteconfig";
import { handleFetch } from "../request";
import { encodeDestLegacy } from "../codec";
import { initTransform } from "../transform";

const ORIGIN = "https://engine.example";
const CHUNK = "https://creepjs.org/_next/static/chunks/4873-f1bee8e18166a749.js";

/* module-8031-shaped fixture: integrity-checked DATA literals next to
   an approvedHosts list (bare hosts are not URL-shaped). */
const FIXTURE =
  'var a={websiteUrl:"https://brightdata.com/",' +
  'approvedHosts:["brightdata.com","get.brightdata.com"],' +
  'sources:[{title:"t",url:"https://get.brightdata.com/x"}]};';

const mkEvent = (routeUrl: string, destination: string) => {
  const armed: Promise<Response>[] = [];
  const ev = {
    request: {
      url: routeUrl,
      method: "GET",
      mode: "cors",
      destination,
      credentials: "same-origin",
      referrer: "",
      body: null,
      headers: new Headers(),
    },
    clientId: "c-1",
    resultingClientId: "c-1-new",
    respondWith: (p: Promise<Response>) => void armed.push(p),
    waitUntil: () => {},
  } as unknown as FetchEvent;
  return { ev, armed };
};

const stubGlobals = () => {
  vi.stubGlobal("self", {
    location: { origin: ORIGIN, href: ORIGIN + "/sw.js" },
    registration: { scope: ORIGIN + "/" },
    clients: { get: async () => null },
  });
  vi.stubGlobal("caches", {
    open: async () => {
      throw new Error("no cache storage");
    },
  });
};

describe("literal-rewrite siteconfig key (#724)", () => {
  beforeEach(() => {
    state.rules = {};
    state.bodies.length = 0;
    initTransform({ routeReady: async () => {}, routeKey: () => null, fpScript: () => null,
      siteScript: async () => null, setDegraded: () => {}, lazyImages: () => false });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("parses on/off into the rule and defaults to unset", () => {
    const rules = rulesFromNodes(parseKdl([
      'site "creepjs.org" { literal-rewrite "off" }',
      'site "on.example" { literal-rewrite "on" }',
      'site "plain.example" { block "ads.example" }',
    ].join("\n")));
    expect(rules["creepjs.org"].literalRewrite).toBe("off");
    expect(rules["on.example"].literalRewrite).toBe("on");
    expect(rules["plain.example"].literalRewrite).toBeUndefined();
    const bad = rulesFromNodes(parseKdl('site "bad.example" { literal-rewrite "sometimes" }'));
    expect(bad["bad.example"].literalRewrite).toBeUndefined();
  });

  it("fresh script serve rewrites the DATA literal without the rule", async () => {
    stubGlobals();
    state.rules = {};
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy(CHUNK), "script");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    const body = await served.text();
    expect(body).toContain("https://engine.example/j/TOKEN");
    expect(body).not.toContain('"https://brightdata.com/"');
  });

  it("fresh script serve keeps the integrity-checked literals verbatim under the rule", async () => {
    stubGlobals();
    state.rules = rulesFromNodes(parseKdl('site "creepjs.org" { literal-rewrite "off" }'));
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy(CHUNK), "script");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(await served.text()).toBe(FIXTURE);
  });

  it("the rule is host-scoped: other hosts still rewrite", async () => {
    stubGlobals();
    state.rules = rulesFromNodes(parseKdl('site "creepjs.org" { literal-rewrite "off" }'));
    const other = "https://other.example/chunk.js";
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy(other), "script");
    handleFetch(ev);
    const served = await armed[0]!;
    const body = await served.text();
    expect(body).toContain("https://engine.example/j/TOKEN");
  });
});
