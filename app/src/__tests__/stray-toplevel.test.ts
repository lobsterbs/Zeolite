import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/* Xylene #299: a stray top-level load of a bare content path (the
   MSAL authorize URL built from the real window.location.origin,
   opened as a noopener popup so no client fields and no referrer
   survive) must never rest the top window on the content URL. The
   sw.ts guard recaptures the destination as an in-app tab (zlescape)
   and folds the window to the shell root with one same-origin 302.
   These tests pin the pure predicate's exclusions, the attribution
   pass-through (the #511/#33 arms keep attributed requests), and the
   wire behavior. */

const transportMock = vi.hoisted(() => ({ calls: 0 }));

vi.mock("../transport", () => ({
  currentEngine: () => "libcurl",
  wispTransport: {
    ready: async () => {},
    fetch: async () => {
      transportMock.calls++;
      return new Response("mock", { headers: { "content-type": "text/html" } });
    },
  },
}));

import { establishContext, contextOf } from "../vctx";
import { markProxiedClient } from "../cpgate";
import { embedderRestorePendingForTests, getEmbedderOrigin, setEmbedderOrigin, splitConfigSeedDeepForTests, VCTX } from "../swstate";
import { DIAG } from "../diag";
import { navPut, navStoreReset } from "../navstore";
import { isStrayTopLevelLoad, learnEmbedderFromBootPage, mayRecaptureStrayTopLevelDeep, recaptureStrayTopLevel, shouldRecaptureStrayTopLevel, strayAskPollForTests, strayAskWaitForTests, strayEmbedderWaitForTests, strayTopLevelLoadIsBreakout } from "../stray-toplevel";
import { routeReady } from "../request";
import { b64uEncode, buildQueryHandleUrl, queryHandleToken, setRouteKey, setScheme } from "../codec";

describe("stray top-level content URL recapture (Xylene #299)", () => {
  const ORIGIN = "https://shell.example";
  const KEY = b64uEncode(Uint8Array.from({ length: 16 }, (_, i) => i));
  const STRAY_PATH = "/common/oauth2/v2.0/authorize";
  const STRAY_QS = "?client_id=cid&redirect_uri=https%3A%2F%2Foutlook.live.com%2Fmail%2F";
  const PAGE = "https://outlook.live.com/mail/";

  const postMessage = vi.fn();
  let windowClients: Array<Record<string, unknown>> = [];

  const shellClient = (url: string) => ({ type: "window", frameType: "top-level", url, postMessage });
  const bootClient = (replyData: unknown) => ({
    type: "window",
    frameType: "nested",
    url: ORIGIN + "/zlsw-register",
    postMessage: vi.fn((msg: { type?: string }, transfer?: unknown[]) => {
      if (msg && msg.type === "zl:askEmbedder" && transfer && (transfer as MessagePort[])[0] && replyData !== null) {
        (transfer as MessagePort[])[0].postMessage(replyData);
      }
    }),
  });

  const mkEvent = (routeUrl: string, opts: { clientId?: string; resultingClientId?: string; replacesClientId?: string; referrer?: string; method?: string; mode?: string; destination?: string } = {}) => {
    const ev = {
      request: {
        url: routeUrl,
        method: opts.method ?? "GET",
        mode: opts.mode ?? "navigate",
        destination: opts.destination ?? "document",
        credentials: "same-origin",
        referrer: opts.referrer ?? "",
        body: null,
        headers: new Headers(),
      },
      clientId: opts.clientId ?? "",
      resultingClientId: opts.resultingClientId ?? ((opts.clientId ?? "") + "-new"),
      replacesClientId: opts.replacesClientId ?? "",
      respondWith: () => {},
      waitUntil: () => {},
    } as unknown as FetchEvent;
    return ev;
  };

  beforeAll(async () => {
    await routeReady;
  });

  beforeEach(async () => {
    /* let the module-init durable embedder restore settle so the
       fail-closed pending flag is cleared before each test */
    await new Promise((r) => setTimeout(r, 0));
    setScheme("/j/");
    setRouteKey(KEY);
    setEmbedderOrigin("");
    embedderRestorePendingForTests(false);
    strayEmbedderWaitForTests(20);
    strayAskWaitForTests(20);
    strayAskPollForTests(5);
    navStoreReset();
    postMessage.mockClear();
    VCTX.clear();
    windowClients = [shellClient(ORIGIN + "/")];
    vi.stubGlobal("self", {
      location: { origin: ORIGIN },
      registration: { scope: ORIGIN + "/" },
      clients: {
        get: async () => null,
        matchAll: async () => windowClients.slice(),
      },
    });
    vi.stubGlobal("caches", {
      open: async () => {
        throw new Error("no cache storage");
      },
    });
    /* Fourteenth live escape: the oracle and the fold consult the
       origin server's deployment config when client evidence is
       gone. The default answers a config with NO split shell, so
       every pre-existing standalone expectation is unchanged; the
       config tests below override this stub. */
    vi.stubGlobal("fetch", async () => new Response("{}", { headers: { "content-type": "application/json" } }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("wires the guard ahead of handleFetch in sw.ts", () => {
    const sw = readFileSync(new URL("../sw.ts", import.meta.url), "utf8");
    const lis = sw.indexOf('self.addEventListener("fetch"');
    expect(lis).toBeGreaterThanOrEqual(0);
    const guardAt = sw.indexOf("shouldRecaptureStrayTopLevel(e)", lis);
    const handleAt = sw.indexOf("handleFetch(", lis);
    expect(guardAt).toBeGreaterThanOrEqual(0);
    expect(guardAt).toBeLessThan(handleAt);
    expect(sw).toContain('from "./stray-toplevel"');
  });

  describe("isStrayTopLevelLoad predicate", () => {
    it("flags a GET document navigation to a bare content path", () => {
      expect(isStrayTopLevelLoad("GET", "navigate", "document", STRAY_PATH, STRAY_QS, "/")).toBe(true);
    });
    it("passes the shell root and engine surfaces", () => {
      expect(isStrayTopLevelLoad("GET", "navigate", "document", "/", "", "/")).toBe(false);
      expect(isStrayTopLevelLoad("GET", "navigate", "document", "/index.html", "", "/")).toBe(false);
      expect(isStrayTopLevelLoad("GET", "navigate", "document", "/guest-host.html", "", "/")).toBe(false);
      expect(isStrayTopLevelLoad("GET", "navigate", "document", "/sw.js", "", "/")).toBe(false);
      /* #299 regression: the /zlsw/ engine mount must never be
         recaptured as a stray content URL - folding it marks the
         client proxied and fail-closes the host-only control plane. */
      expect(isStrayTopLevelLoad("GET", "navigate", "document", "/zlsw/devtools.html", "", "/")).toBe(false);
      expect(isStrayTopLevelLoad("GET", "navigate", "document", "/zlsw/sw.js", "", "/")).toBe(false);
    });
    it("passes non-document and non-GET shapes", () => {
      expect(isStrayTopLevelLoad("GET", "navigate", "iframe", "/mail/", "", "/")).toBe(false);
      expect(isStrayTopLevelLoad("GET", "cors", "document", "/mail/", "", "/")).toBe(false);
      expect(isStrayTopLevelLoad("POST", "navigate", "document", "/mail/", "", "/")).toBe(false);
    });
    it("passes query-route and legacy-route shapes", () => {
      const h = buildQueryHandleUrl(PAGE);
      expect(h).not.toBeNull();
      const q = h!.includes("?") ? h!.slice(h!.indexOf("?")) : "";
      expect(isStrayTopLevelLoad("GET", "navigate", "document", "/mail/", q, "/")).toBe(false);
      expect(isStrayTopLevelLoad("GET", "navigate", "document", "/zl/" + b64uEncode(Uint8Array.from([1, 2, 3, 4])), "", "/")).toBe(false);
    });
    it("passes every nav-guard marker surface", () => {
      const tail = b64uEncode(Uint8Array.from([9, 8, 7, 6]));
      expect(isStrayTopLevelLoad("GET", "navigate", "document", "/__zl_nav__/" + tail, "", "/")).toBe(false);
      expect(isStrayTopLevelLoad("GET", "navigate", "document", "/__zl_navh__/x", "", "/")).toBe(false);
      expect(isStrayTopLevelLoad("GET", "navigate", "document", "/__zl_prel__/x", "", "/")).toBe(false);
      expect(isStrayTopLevelLoad("GET", "navigate", "document", "/__zl_anything__/x", "", "/")).toBe(false);
    });
    it("passes the /zlsw mount and the /zl-* routes", () => {
      expect(isStrayTopLevelLoad("GET", "navigate", "document", "/zlsw/navset", "?h=abc", "/")).toBe(false);
      expect(isStrayTopLevelLoad("GET", "navigate", "document", "/zlsw-register", "", "/")).toBe(false);
      expect(isStrayTopLevelLoad("GET", "navigate", "document", "/zlsw/devtools.html", "", "/")).toBe(false);
      expect(isStrayTopLevelLoad("GET", "navigate", "document", "/zl-ext/abc/__page.js", "", "/")).toBe(false);
      expect(isStrayTopLevelLoad("GET", "navigate", "document", "/zl-cs/abc/app.js", "", "/")).toBe(false);
    });
    it("passes malformed route tails under the active prefix and the legacy zl segment", () => {
      expect(isStrayTopLevelLoad("GET", "navigate", "document", "/j/@@", "", "/")).toBe(false);
      expect(isStrayTopLevelLoad("GET", "navigate", "document", "/j/deep/tail@@", "", "/")).toBe(false);
      expect(isStrayTopLevelLoad("GET", "navigate", "document", "/zl/@@", "", "/")).toBe(false);
      expect(isStrayTopLevelLoad("GET", "navigate", "document", "/j/" + b64uEncode(Uint8Array.from([1, 2, 3, 4])), "", "/")).toBe(false);
    });
  });

  it("recaptures a clientless stray top-level load: 302 to the root, zlescape to the shell", async () => {
    const ev = mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, { clientId: "", replacesClientId: "" });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(true);
    const resp = await recaptureStrayTopLevel(ev);
    expect(resp.status).toBe(302);
    expect(resp.headers.get("location")).toBe("/");
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith({ lb: "zlescape", data: { dest: ORIGIN + STRAY_PATH + STRAY_QS } });
  });

  it("waits for a racing embedder registration before folding a clientless recapture (2026-12-03 fifth live escape: the unarmed fold rested the user on the content origin root)", async () => {
    const ev = mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, { clientId: "", resultingClientId: "", replacesClientId: "" });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(true);
    const p = recaptureStrayTopLevel(ev);
    await new Promise((r) => setTimeout(r, 0));
    /* the boot page's registration lands while the fold waits */
    setEmbedderOrigin("https://app.example");
    const resp = await p;
    expect(resp.status).toBe(302);
    expect(resp.headers.get("location")).toBe("https://app.example/");
  });

  it("a registration landing inside the bounded fold phases decides even for a controlled client (#832: one deterministic target, durable truth wins)", async () => {
    const ev = mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, { clientId: "pane-1", replacesClientId: "shell-9" });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(true);
    const p = recaptureStrayTopLevel(ev);
    await new Promise((r) => setTimeout(r, 0));
    setEmbedderOrigin("https://app.example");
    const resp = await p;
    expect(resp.headers.get("location")).toBe("https://app.example/");
  });

  describe("fold target determinism (#832)", () => {
    it("registration arriving at various points inside/outside the wait window yields ONE deterministic target", async () => {
      strayEmbedderWaitForTests(20);
      strayAskWaitForTests(100);
      strayAskPollForTests(5);
      /* registration at: just after the fold starts, inside the 20ms
         wait, outside the wait but inside the 100ms ask, tail of ask */
      for (const t of [0, 10, 30, 85]) {
        setEmbedderOrigin("");
        embedderRestorePendingForTests(false);
        windowClients = [shellClient(ORIGIN + "/")];
        const ev = mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, { clientId: "", resultingClientId: "", replacesClientId: "" });
        const p = recaptureStrayTopLevel(ev);
        await new Promise((r) => setTimeout(r, t));
        setEmbedderOrigin("https://app.example");
        const resp = await p;
        expect(resp.status).toBe(302);
        expect(resp.headers.get("location")).toBe("https://app.example/");
      }
    });

    it("no registration at any point keeps the standalone scope-root fold (the control)", async () => {
      strayEmbedderWaitForTests(20);
      strayAskWaitForTests(30);
      strayAskPollForTests(5);
      windowClients = [shellClient(ORIGIN + "/")];
      const ev = mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, { clientId: "", resultingClientId: "", replacesClientId: "" });
      const resp = await recaptureStrayTopLevel(ev);
      expect(resp.status).toBe(302);
      expect(resp.headers.get("location")).toBe("/");
    });

    it("durable split-config truth decides over a racing registration for a different origin, and the DIAG row names the deciding source", async () => {
      vi.stubGlobal("fetch", async () => new Response('{"splitShellOrigin":"https://config.example"}', { headers: { "content-type": "application/json" } }));
      strayEmbedderWaitForTests(30);
      strayAskWaitForTests(30);
      strayAskPollForTests(5);
      windowClients = [shellClient(ORIGIN + "/")];
      const ev = mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, { clientId: "", resultingClientId: "", replacesClientId: "" });
      const all0 = DIAG.eventsSince(0);
      const seq0 = all0.length > 0 ? all0[all0.length - 1].seq : 0;
      const p = recaptureStrayTopLevel(ev);
      await new Promise((r) => setTimeout(r, 5));
      setEmbedderOrigin("https://racing.example");
      const resp = await p;
      expect(resp.headers.get("location")).toBe("https://config.example/");
      const evs = DIAG.eventsSince(seq0);
      expect(evs.some((d) => String(d.message).indexOf("fold source: split-config") >= 0)).toBe(true);
    });
  });

  it("asks the boot page client and folds to its origin when every registration post was lost (2026-12-03 sixth live escape: the unarmed fold rested the user on the content origin root)", async () => {
    windowClients = [shellClient(ORIGIN + "/"), bootClient({ ok: true, origin: "https://app.example" })];
    const ev = mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, { clientId: "", resultingClientId: "", replacesClientId: "" });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(true);
    const resp = await recaptureStrayTopLevel(ev);
    expect(resp.status).toBe(302);
    expect(resp.headers.get("location")).toBe("https://app.example/");
    /* the ask self-heals the gate for every later navigation */
    expect(getEmbedderOrigin()).toBe("https://app.example");
  });

  it("asks even when the initiator was a controlled client (the lost delivery disarms the cid-carrying fold too)", async () => {
    windowClients = [shellClient(ORIGIN + "/"), bootClient({ ok: true, origin: "https://app.example" })];
    const ev = mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, { clientId: "pane-1", replacesClientId: "shell-9" });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(true);
    const resp = await recaptureStrayTopLevel(ev);
    expect(resp.headers.get("location")).toBe("https://app.example/");
  });

  it("keeps the honest scope-root fold when no boot page client exists", async () => {
    windowClients = [shellClient(ORIGIN + "/")];
    const ev = mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, { clientId: "", resultingClientId: "", replacesClientId: "" });
    const resp = await recaptureStrayTopLevel(ev);
    expect(resp.headers.get("location")).toBe("/");
  });

  it("keeps the scope-root fold when the boot page reports a same-origin embedder (standalone)", async () => {
    windowClients = [shellClient(ORIGIN + "/"), bootClient({ ok: true, origin: ORIGIN })];
    const ev = mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, { clientId: "", resultingClientId: "", replacesClientId: "" });
    const resp = await recaptureStrayTopLevel(ev);
    expect(resp.headers.get("location")).toBe("/");
  });


  it("recaptures a clientless ROOT top-level load with a decodable referrer while the gate is fully disarmed, and folds to the boot page's origin (2026-12-03 seventh live escape: the served root rested the user on the content origin)", async () => {
    windowClients = [shellClient(ORIGIN + "/"), bootClient({ ok: true, origin: "https://app.example" })];
    const h = buildQueryHandleUrl(PAGE)!;
    const ev = mkEvent(ORIGIN + "/", { clientId: "", resultingClientId: "", referrer: ORIGIN + h });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(true);
    const resp = await recaptureStrayTopLevel(ev);
    expect(resp.status).toBe(302);
    expect(resp.headers.get("location")).toBe("https://app.example/");
    expect(getEmbedderOrigin()).toBe("https://app.example");
  });

  it("does not recapture a clientless root load without a referrer (the address-bar shape stays served)", () => {
    const ev = mkEvent(ORIGIN + "/", { clientId: "", resultingClientId: "", referrer: "" });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(false);
  });

  it("does not recapture a root load from a controlled initiator (standalone top window)", () => {
    const h = buildQueryHandleUrl(PAGE)!;
    const ev = mkEvent(ORIGIN + "/", { clientId: "shell-1", resultingClientId: "shell-1", referrer: ORIGIN + h });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(false);
  });

  it("tries the next boot page client when the first refuses (2026-12-03 seventh live escape: one ok:false reply must not end the ask)", async () => {
    windowClients = [shellClient(ORIGIN + "/"), bootClient({ ok: false }), bootClient({ ok: true, origin: "https://app.example" })];
    const ev = mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, { clientId: "", resultingClientId: "", replacesClientId: "" });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(true);
    const resp = await recaptureStrayTopLevel(ev);
    expect(resp.headers.get("location")).toBe("https://app.example/");
  });

  it("rescans for a boot client that only appears after the first scan (2026-12-03 eighth live escape: a single matchAll scan misses a boot page mid-reload or unlisted after a worker swap)", async () => {
    strayAskWaitForTests(300);
    let scans = 0;
    vi.stubGlobal("self", {
      location: { origin: ORIGIN },
      registration: { scope: ORIGIN + "/" },
      clients: {
        get: async () => null,
        matchAll: async () => {
          scans++;
          return scans < 3
            ? [shellClient(ORIGIN + "/")]
            : [shellClient(ORIGIN + "/"), bootClient({ ok: true, origin: "https://app.example" })];
        },
      },
    });
    const ev = mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, { clientId: "", resultingClientId: "", replacesClientId: "" });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(true);
    const resp = await recaptureStrayTopLevel(ev);
    expect(resp.status).toBe(302);
    expect(scans).toBeGreaterThanOrEqual(3);
    expect(resp.headers.get("location")).toBe("https://app.example/");
    expect(getEmbedderOrigin()).toBe("https://app.example");
  });

  it("recaptures a ROOT load initiated by a nested pane while the gate is disarmed (2026-12-03 ninth live escape: a pane top.location to the content root was served, resting the user on the forbidden URL)", async () => {
    establishContext(VCTX, "pane-9", PAGE, "window", false, true, false);
    windowClients = [shellClient(ORIGIN + "/"), bootClient({ ok: true, origin: "https://app.example" })];
    const h = buildQueryHandleUrl(PAGE)!;
    const ev = mkEvent(ORIGIN + "/", { clientId: "pane-9", resultingClientId: "", referrer: ORIGIN + h });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(true);
    const resp = await recaptureStrayTopLevel(ev);
    expect(resp.status).toBe(302);
    expect(resp.headers.get("location")).toBe("https://app.example/");
  });

  it("does not let a nested pane vouch for a bare-path top load while disarmed (ninth live escape: the cid attribution arms vouched for pane breakouts)", async () => {
    establishContext(VCTX, "pane-9", PAGE, "window", false, true, false);
    windowClients = [shellClient(ORIGIN + "/"), bootClient({ ok: true, origin: "https://app.example" })];
    const h = buildQueryHandleUrl(PAGE)!;
    const ev = mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, { clientId: "pane-9", resultingClientId: "", referrer: ORIGIN + h });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(true);
    const resp = await recaptureStrayTopLevel(ev);
    expect(resp.headers.get("location")).toBe("https://app.example/");
  });

  it("keeps the standalone pass-through for a top-level client root load (no subframe stamp)", () => {
    establishContext(VCTX, "top-1", PAGE, "window", true, false, false);
    const h = buildQueryHandleUrl(PAGE)!;
    const ev = mkEvent(ORIGIN + "/", { clientId: "top-1", resultingClientId: "top-1", referrer: ORIGIN + h });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(false);
  });

  it("serves the self-healing bounce page for a root stray when no embedder can be learned (ninth live escape: a 302 to the scope root would rest the user on the stray URL itself)", async () => {
    establishContext(VCTX, "pane-9", PAGE, "window", false, true, false);
    windowClients = [shellClient(ORIGIN + "/")];
    const h = buildQueryHandleUrl(PAGE)!;
    const ev = mkEvent(ORIGIN + "/", { clientId: "pane-9", resultingClientId: "", referrer: ORIGIN + h });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(true);
    const resp = await recaptureStrayTopLevel(ev);
    expect(resp.status).toBe(200);
    expect(resp.headers.get("content-type")).toContain("text/html");
    const body = await resp.text();
    expect(body).toContain("zl:getEmbedder");
    expect(body).toContain("location.replace");
  });

  it("recaptures a pane-driven root load the client fields cannot name (2026-12-04 eleventh live escape: on a navigation request clientId names the NEW document, so the clients.get-by-clientId oracle asked the wrong client and probe-stray19 still escaped on live pin 263; the pane's URL survives as the referrer and the load's client id names the not-yet-existing new document)", async () => {
    vi.stubGlobal("self", {
      location: { origin: ORIGIN },
      registration: { scope: ORIGIN + "/" },
      clients: {
        /* the load's client id names the NEW document, which does not
           exist as a client at fetch time, so the lookup answers null */
        get: async () => null,
        matchAll: async () => windowClients.slice(),
      },
    });
    windowClients = [shellClient(ORIGIN + "/"), bootClient({ ok: true, origin: "https://app.example" })];
    /* the live pin 262 netlog shape: the authorize pane is client
       2bdd5578 but the pane-driven top load of "/" carries the NEW
       document's id; the referrer is the pane's own URL */
    const ev = mkEvent(ORIGIN + "/", {
      clientId: "new-1",
      resultingClientId: "new-1",
      replacesClientId: "shell-1",
      referrer: ORIGIN + STRAY_PATH + STRAY_QS,
    });
    /* the sync gate cannot see the pane: no stamp, and the client id
       names the new document */
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(false);
    expect(mayRecaptureStrayTopLevelDeep(ev)).toBe(true);
    expect(await strayTopLevelLoadIsBreakout(ev)).toBe(true);
    const resp = await recaptureStrayTopLevel(ev);
    expect(resp.status).toBe(302);
    expect(resp.headers.get("location")).toBe("https://app.example/");
  });

  it("recaptures a pane-driven root load even when the initiator strips the referrer (2026-12-04 twelfth live escape: the real MSAL breakout's top navigation carried no usable referrer, so the eleventh fix's referrer requirement never fired and live pin 264 served the SPA shell at the content root; the load's client id names the not-yet-existing new document)", async () => {
    vi.stubGlobal("self", {
      location: { origin: ORIGIN },
      registration: { scope: ORIGIN + "/" },
      clients: {
        /* the load's client id names the NEW document, which does not
           exist as a client at fetch time, so the lookup answers null */
        get: async () => null,
        matchAll: async () => windowClients.slice(),
      },
    });
    windowClients = [shellClient(ORIGIN + "/"), bootClient({ ok: true, origin: "https://app.example" })];
    /* the live twelfth-escape shape: the breakout navigation carries
       the NEW document's client id (unresolvable at fetch time) and
       NO referrer (the initiator page's no-referrer policy) */
    const ev = mkEvent(ORIGIN + "/", {
      clientId: "new-1",
      resultingClientId: "new-1",
      replacesClientId: "shell-1",
      referrer: "",
    });
    /* the sync gate cannot see the pane: no stamp, and the client id
       names the new document */
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(false);
    expect(mayRecaptureStrayTopLevelDeep(ev)).toBe(true);
    expect(await strayTopLevelLoadIsBreakout(ev)).toBe(true);
    const resp = await recaptureStrayTopLevel(ev);
    expect(resp.status).toBe(302);
    expect(resp.headers.get("location")).toBe("https://app.example/");
  });

  it("keeps the standalone serve for an engine-managed window when no boot page is live (genuine standalone mode: a proxied window navigating itself keeps the ordinary serve; thirteenth live escape: the boot-page evidence, not the window shortcut, decides)", async () => {
    vi.stubGlobal("self", {
      location: { origin: ORIGIN },
      registration: { scope: ORIGIN + "/" },
      clients: {
        get: async (id: string) =>
          id === "top-1" ? { type: "window", frameType: "top-level", url: ORIGIN + STRAY_PATH, postMessage } : null,
        matchAll: async () => windowClients.slice(),
      },
    });
    establishContext(VCTX, "top-1", PAGE, "window", true, false, false);
    windowClients = [shellClient(ORIGIN + "/")];
    const ev = mkEvent(ORIGIN + "/", {
      clientId: "top-1",
      resultingClientId: "top-1",
      replacesClientId: "top-1",
      referrer: "",
    });
    expect(mayRecaptureStrayTopLevelDeep(ev)).toBe(true);
    expect(await strayTopLevelLoadIsBreakout(ev)).toBe(false);
  });

  it("recaptures an engine-managed window's own reload while the boot page is live (2026-12-04 thirteenth live escape, live pin 265: the escaped outlook page's reload loop at the content root was re-served forever by the unconditional window-client shortcut; an embedded session must return that tab to the app)", async () => {
    vi.stubGlobal("self", {
      location: { origin: ORIGIN },
      registration: { scope: ORIGIN + "/" },
      clients: {
        get: async (id: string) =>
          id === "top-1" ? { type: "window", frameType: "top-level", url: ORIGIN + STRAY_PATH, postMessage } : null,
        matchAll: async () => windowClients.slice(),
      },
    });
    establishContext(VCTX, "top-1", PAGE, "window", true, false, false);
    windowClients = [shellClient(ORIGIN + "/"), bootClient({ ok: true, origin: "https://app.example" })];
    const ev = mkEvent(ORIGIN + "/", {
      clientId: "top-1",
      resultingClientId: "top-1",
      replacesClientId: "top-1",
      referrer: "",
    });
    expect(mayRecaptureStrayTopLevelDeep(ev)).toBe(true);
    expect(await strayTopLevelLoadIsBreakout(ev)).toBe(true);
    const resp = await recaptureStrayTopLevel(ev);
    expect(resp.status).toBe(302);
    expect(resp.headers.get("location")).toBe("https://app.example/");
  });

  it("keeps the serve for a window the engine does not manage even while the boot page is live (the same-origin embedder's own shell: no virtual context, not a proxied client, no realm origin)", async () => {
    vi.stubGlobal("self", {
      location: { origin: ORIGIN },
      registration: { scope: ORIGIN + "/" },
      clients: {
        get: async (id: string) =>
          id === "top-1" ? { type: "window", frameType: "top-level", url: ORIGIN + "/", postMessage } : null,
        matchAll: async () => windowClients.slice(),
      },
    });
    windowClients = [shellClient(ORIGIN + "/"), bootClient({ ok: true, origin: "https://app.example" })];
    const ev = mkEvent(ORIGIN + "/settings", {
      clientId: "top-1",
      resultingClientId: "top-1",
      replacesClientId: "top-1",
      referrer: ORIGIN + "/",
    });
    expect(mayRecaptureStrayTopLevelDeep(ev)).toBe(true);
    expect(await strayTopLevelLoadIsBreakout(ev)).toBe(false);
  });

  it("treats a popup with no client id as a breakout (the fourth live escape shape at the root; measured: a window.open navigation carries no client id)", async () => {
    windowClients = [shellClient(ORIGIN + "/"), bootClient({ ok: true, origin: "https://app.example" })];
    const ev = mkEvent(ORIGIN + "/", {
      clientId: "",
      resultingClientId: "new-1",
      referrer: ORIGIN + STRAY_PATH + STRAY_QS,
    });
    expect(mayRecaptureStrayTopLevelDeep(ev)).toBe(true);
    expect(await strayTopLevelLoadIsBreakout(ev)).toBe(true);
  });

  it("keeps the serve for a clientless root load with no boot page client (2026-12-04 CI red on the location-targeting suite: a fresh tab's first root load carries no resolvable client id, and the fail-closed empty-id branch recaptured it - the bounce page held the tab until history.back() returned it to about:blank with no proxied frame, CI run 47355112719 on 3c925968; the boot page evidence alone separates the embedded breakout from the standalone fresh tab)", async () => {
    windowClients = [shellClient(ORIGIN + "/")];
    const ev = mkEvent(ORIGIN + "/?url=https%3A%2F%2Foutlook.live.com%2F", {
      clientId: "",
      resultingClientId: "new-1",
      referrer: "",
    });
    expect(mayRecaptureStrayTopLevelDeep(ev)).toBe(true);
    expect(await strayTopLevelLoadIsBreakout(ev)).toBe(false);
    /* the same shape carrying the new document's id (the pane-breakout
       cid shape) with no boot page: still a serve - the id alone is
       not evidence */
    const ev2 = mkEvent(ORIGIN + "/", {
      clientId: "new-1",
      resultingClientId: "new-1",
      referrer: "",
    });
    expect(await strayTopLevelLoadIsBreakout(ev2)).toBe(false);
  });

  it("seeds the gate from the origin server's deployment config and recaptures an engine-managed window's reload with a DEAD boot page (2026-12-04 fourteenth live escape, live pin 266: the boot page died with the shell tab while the escaped window lived on, so its reload loop was re-served forever; the config is the durable truth)", async () => {
    vi.stubGlobal("self", {
      location: { origin: ORIGIN },
      registration: { scope: ORIGIN + "/" },
      clients: {
        get: async (id: string) =>
          id === "top-1" ? { type: "window", frameType: "top-level", url: ORIGIN + STRAY_PATH, postMessage } : null,
        matchAll: async () => windowClients.slice(),
      },
    });
    vi.stubGlobal("fetch", async () => new Response('{"splitShellOrigin":"https://app.example"}', { headers: { "content-type": "application/json" } }));
    establishContext(VCTX, "top-1", PAGE, "window", true, false, false);
    windowClients = [shellClient(ORIGIN + "/")];
    const ev = mkEvent(ORIGIN + "/", {
      clientId: "top-1",
      resultingClientId: "top-1",
      replacesClientId: "top-1",
      referrer: "",
    });
    expect(mayRecaptureStrayTopLevelDeep(ev)).toBe(true);
    expect(await strayTopLevelLoadIsBreakout(ev)).toBe(true);
    const resp = await recaptureStrayTopLevel(ev);
    expect(resp.status).toBe(302);
    expect(resp.headers.get("location")).toBe("https://app.example/");
  });

  it("recaptures a window the engine does not manage when the deployment config names a split shell (2026-12-04 fourteenth live escape: the SPA the fallback landed on the content root was served unconditionally; the config closes the class)", async () => {
    vi.stubGlobal("self", {
      location: { origin: ORIGIN },
      registration: { scope: ORIGIN + "/" },
      clients: {
        get: async (id: string) =>
          id === "top-1" ? { type: "window", frameType: "top-level", url: ORIGIN + "/", postMessage } : null,
        matchAll: async () => windowClients.slice(),
      },
    });
    vi.stubGlobal("fetch", async () => new Response('{"splitShellOrigin":"https://app.example"}', { headers: { "content-type": "application/json" } }));
    windowClients = [shellClient(ORIGIN + "/")];
    const ev = mkEvent(ORIGIN + "/settings", {
      clientId: "top-1",
      resultingClientId: "top-1",
      replacesClientId: "top-1",
      referrer: ORIGIN + "/",
    });
    expect(mayRecaptureStrayTopLevelDeep(ev)).toBe(true);
    expect(await strayTopLevelLoadIsBreakout(ev)).toBe(true);
  });

  it("folds a clientless stray to the CONFIGURED shell when no boot page can be asked (the fold's config consult: no registration, no boot page, no client evidence at all)", async () => {
    vi.stubGlobal("fetch", async () => new Response('{"splitShellOrigin":"https://app.example"}', { headers: { "content-type": "application/json" } }));
    windowClients = [shellClient(ORIGIN + "/")];
    const ev = mkEvent(ORIGIN + "/", { clientId: "", resultingClientId: "new-1", referrer: "" });
    const resp = await recaptureStrayTopLevel(ev);
    expect(resp.status).toBe(302);
    expect(resp.headers.get("location")).toBe("https://app.example/");
  });

  it("keeps the serve when the config names no shell or names THIS origin (standalone unchanged; a same-origin answer would loop the fold)", async () => {
    vi.stubGlobal("fetch", async () => new Response('{"splitShellOrigin":"' + ORIGIN + '"}', { headers: { "content-type": "application/json" } }));
    windowClients = [shellClient(ORIGIN + "/")];
    const ev = mkEvent(ORIGIN + "/", { clientId: "", resultingClientId: "new-1", referrer: "" });
    expect(mayRecaptureStrayTopLevelDeep(ev)).toBe(true);
    expect(await strayTopLevelLoadIsBreakout(ev)).toBe(false);
    expect(getEmbedderOrigin()).toBe("");
  });

  it("seeds the config once at activation (sw.ts wiring: the activate handler arms the gate from the server config, best-effort like the other steps)", () => {
    const swTxt = readFileSync(new URL("../sw.ts", import.meta.url), "utf8");
    const act = swTxt.indexOf('self.addEventListener("activate"');
    expect(act).toBeGreaterThanOrEqual(0);
    const seedAt = swTxt.indexOf("ensureSplitConfigSeeded()", act);
    expect(seedAt).toBeGreaterThanOrEqual(0);
    expect(swTxt).toContain('import { ensureSplitConfigSeeded, getFpScript');
  });

  it("does not consult the deep oracle when the gate is armed, the URL is cross-origin, or the request is not a document navigation (the twelfth live escape: the referrer no longer gates)", () => {
    setEmbedderOrigin("https://app.example");
    expect(
      mayRecaptureStrayTopLevelDeep(mkEvent(ORIGIN + "/", { clientId: "new-1", resultingClientId: "new-1", replacesClientId: "shell-1", referrer: ORIGIN + STRAY_PATH })),
    ).toBe(false);
    setEmbedderOrigin("");
    /* the popup shape: no referrer now reaches the oracle, and the
       client-id lookup decides (the id names no live client -> recapture) */
    expect(
      mayRecaptureStrayTopLevelDeep(mkEvent(ORIGIN + "/", { clientId: "new-1", resultingClientId: "new-1", replacesClientId: "shell-1" })),
    ).toBe(true);
    /* an external link: a cross-origin referrer no longer vouches */
    expect(
      mayRecaptureStrayTopLevelDeep(mkEvent(ORIGIN + "/", { clientId: "new-1", resultingClientId: "new-1", replacesClientId: "shell-1", referrer: "https://elsewhere.example/page" })),
    ).toBe(true);
    /* a self reload or the scope-root fold re-request: a root-path
       referrer no longer vouches either */
    expect(
      mayRecaptureStrayTopLevelDeep(mkEvent(ORIGIN + "/", { clientId: "new-1", resultingClientId: "new-1", replacesClientId: "shell-1", referrer: ORIGIN + "/" })),
    ).toBe(true);
    /* thirteenth live escape: a bare path reaches the oracle too -
       the ladder's carve-outs no longer decide alone */
    expect(
      mayRecaptureStrayTopLevelDeep(mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, { clientId: "new-1", resultingClientId: "new-1", replacesClientId: "shell-1", referrer: ORIGIN + STRAY_PATH })),
    ).toBe(true);
    /* a subresource request never reaches the oracle */
    expect(
      mayRecaptureStrayTopLevelDeep(mkEvent(ORIGIN + "/", { clientId: "new-1", resultingClientId: "new-1", replacesClientId: "shell-1", mode: "no-cors", destination: "script" })),
    ).toBe(false);
    /* a cross-origin URL is not this worker's to judge */
    expect(
      mayRecaptureStrayTopLevelDeep(mkEvent("https://elsewhere.example/", { clientId: "new-1", resultingClientId: "new-1", replacesClientId: "shell-1" })),
    ).toBe(false);
  });

  it("admits every disarmed top-level document load to the oracle - query-handle paths and form POSTs included (2026-12-04 thirteenth live escape: the ladder is GET-only and excludes tokened, legacy-route and engine-owned paths wholesale, so a pane-initiated handle or POST breakout was served through the ordinary pipeline and the site page walked the tab to the content root)", async () => {
    windowClients = [shellClient(ORIGIN + "/"), bootClient({ ok: true, origin: "https://app.example" })];
    /* a query-handle route: excluded by the ladder, admitted by the deep prefilter */
    const handleQs = "?zlNavh=abc123";
    expect(queryHandleToken(handleQs)).not.toBeNull();
    const evHandle = mkEvent(ORIGIN + STRAY_PATH + handleQs, {
      clientId: "new-1",
      resultingClientId: "new-1",
      replacesClientId: "shell-1",
      referrer: ORIGIN + STRAY_PATH,
    });
    expect(mayRecaptureStrayTopLevelDeep(evHandle)).toBe(true);
    expect(await strayTopLevelLoadIsBreakout(evHandle)).toBe(true);
    /* a form POST to a bare path: the ladder is GET-only, the prefilter is not */
    const evPost = mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, {
      method: "POST",
      clientId: "new-1",
      resultingClientId: "new-1",
      replacesClientId: "shell-1",
      referrer: ORIGIN + STRAY_PATH,
    });
    expect(mayRecaptureStrayTopLevelDeep(evPost)).toBe(true);
    expect(await strayTopLevelLoadIsBreakout(evPost)).toBe(true);
  });

  it("re-bounces a bounce client's own root reload instead of serving the shell (tenth live escape: the bounce page's reload/F5 was the serve hole)", async () => {
    establishContext(VCTX, "pane-9", PAGE, "window", false, true, false);
    windowClients = [shellClient(ORIGIN + "/")];
    const h = buildQueryHandleUrl(PAGE)!;
    const ev = mkEvent(ORIGIN + "/", { clientId: "pane-9", resultingClientId: "bc-1", referrer: ORIGIN + h });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(true);
    const resp = await recaptureStrayTopLevel(ev);
    expect(resp.status).toBe(200);
    expect(resp.headers.get("content-type")).toContain("text/html");
    /* the reload arrives from the parked bounce client: no context, not nested */
    const reload = mkEvent(ORIGIN + "/", { clientId: "bc-1", resultingClientId: "bc-2", referrer: "" });
    expect(shouldRecaptureStrayTopLevel(reload)).toBe(true);
    const resp2 = await recaptureStrayTopLevel(reload);
    expect(resp2.status).toBe(200);
    expect(resp2.headers.get("content-type")).toContain("text/html");
  });

  it("never reloads the bounce page (the tenth live escape: the 30s reload was a context-less root load the engine served)", async () => {
    establishContext(VCTX, "pane-9", PAGE, "window", false, true, false);
    windowClients = [shellClient(ORIGIN + "/")];
    const h = buildQueryHandleUrl(PAGE)!;
    const ev = mkEvent(ORIGIN + "/", { clientId: "pane-9", resultingClientId: "", referrer: ORIGIN + h });
    const resp = await recaptureStrayTopLevel(ev);
    const body = await resp.text();
    expect(body).toContain("zl:getEmbedder");
    expect(body).toContain("location.replace");
    expect(body).toContain("zl:learnEmbedder");
    expect(body).toContain("history.back");
    expect(body).not.toContain("location.reload");
  });

  it("ships a bounce page whose inline script parses (a lone missing paren stranded every stray load)", async () => {
    establishContext(VCTX, "pane-9", PAGE, "window", false, true, false);
    windowClients = [shellClient(ORIGIN + "/")];
    const h = buildQueryHandleUrl(PAGE)!;
    const ev = mkEvent(ORIGIN + "/", { clientId: "pane-9", resultingClientId: "", referrer: ORIGIN + h });
    const body = await (await recaptureStrayTopLevel(ev)).text();
    const inline = body.match(/<script>([\s\S]*?)<\/script>/);
    expect(inline).not.toBeNull();
    expect(() => new Function(inline![1])).not.toThrow();
  });

  it("keeps the scope-root fold when the boot page refuses or stays silent", async () => {
    windowClients = [shellClient(ORIGIN + "/"), bootClient({ ok: false })];
    let ev = mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, { clientId: "", resultingClientId: "", replacesClientId: "" });
    let resp = await recaptureStrayTopLevel(ev);
    expect(resp.headers.get("location")).toBe("/");
    windowClients = [shellClient(ORIGIN + "/"), bootClient(null)];
    ev = mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, { clientId: "", resultingClientId: "", replacesClientId: "" });
    resp = await recaptureStrayTopLevel(ev);
    expect(resp.headers.get("location")).toBe("/");
  });


  it("reconstructs the destination against the unambiguous live window home", async () => {
    establishContext(VCTX, "pane-1", PAGE, "window", false, false, false);
    const ev = mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, {});
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(true);
    const resp = await recaptureStrayTopLevel(ev);
    expect(resp.status).toBe(302);
    expect(postMessage).toHaveBeenCalledWith({
      lb: "zlescape",
      data: { dest: "https://outlook.live.com" + STRAY_PATH + STRAY_QS },
    });
  });

  it("passes requests the engine can attribute (client context) to handleFetch", () => {
    establishContext(VCTX, "pane-1", PAGE, "window", false, false, false);
    const ev = mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, { clientId: "pane-1" });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(false);
  });

  it("passes requests with a decodable engine-route referrer to handleFetch (a controlled initiator)", () => {
    const h = buildQueryHandleUrl(PAGE)!;
    const ev = mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, { clientId: "shell-1", resultingClientId: "shell-1", referrer: ORIGIN + h });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(false);
  });

  it("recaptures a cross-origin-initiated top navigation with a decodable referrer while the embedder gate is unarmed (2026-12-03 fourth live escape: fresh-origin window, a pane MSAL redirect of the split shell)", () => {
    const h = buildQueryHandleUrl(PAGE)!;
    const ev = mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, { clientId: "", resultingClientId: "", referrer: ORIGIN + h });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(true);
  });

  it("recaptures a pane breakout once a shell embedder is registered: an existing non-proxied (shell) window navigating itself, even with a decodable referrer", () => {
    setEmbedderOrigin(ORIGIN);
    const h = buildQueryHandleUrl(PAGE)!;
    const ev = mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, { clientId: "shell-1", resultingClientId: "shell-1", referrer: ORIGIN + h });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(true);
  });

  it("recaptures an existing-shell-window navigation with no referrer once an embedder is registered", () => {
    setEmbedderOrigin(ORIGIN);
    const ev = mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, { clientId: "shell-1", resultingClientId: "shell-1" });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(true);
  });

  it("recaptures a POPUP (a NEW client) with a decodable same-origin referrer once an embedder is registered (2026-12-02 live escape)", () => {
    setEmbedderOrigin(ORIGIN);
    const h = buildQueryHandleUrl(PAGE)!;
    const ev = mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, { clientId: "shell-1", resultingClientId: "popup-9", referrer: ORIGIN + h });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(true);
  });

  it("recaptures even a proxied window self-navigating to a bare path once an embedder is registered (the embedder gate precedes the context arms)", () => {
    setEmbedderOrigin(ORIGIN);
    establishContext(VCTX, "pane-2", PAGE, "window", false, false, false);
    markProxiedClient("pane-2");
    const h = buildQueryHandleUrl(PAGE)!;
    const ev = mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, { clientId: "pane-2", resultingClientId: "pane-2", referrer: ORIGIN + h });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(true);
  });

  it("keeps standalone behavior with no registered embedder: an existing-window navigation is decided by the referrer arm, as before the follow-up", () => {
    const h = buildQueryHandleUrl(PAGE)!;
    const ev = mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, { clientId: "shell-1", resultingClientId: "shell-1", referrer: ORIGIN + h });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(false);
  });

  it("still passes a popup navigation (a NEW client) with a decodable referrer in STANDALONE mode (no embedder)", () => {
    const h = buildQueryHandleUrl(PAGE)!;
    const ev = mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, { clientId: "shell-1", resultingClientId: "popup-9", referrer: ORIGIN + h });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(false);
  });

  it("passes a navstore-attributed pushed clean path to handleFetch (deep-link reload, #236)", () => {
    const clean = new URL(ORIGIN + "/spa/about?q=1");
    navPut("pane-1", clean, { token: "t", exp: Date.now() + 60000, origin: "https://outlook.live.com", at: Date.now() });
    /* the reload's client id need not be the minting client: the
       global path key serves it */
    const ev = mkEvent(ORIGIN + "/spa/about?q=1", { clientId: "pane-9", resultingClientId: "pane-9" });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(false);
  });

  it("folds to the embedder origin root when a split-origin shell registered", async () => {
    setEmbedderOrigin("https://app.example");
    const ev = mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, { clientId: "", replacesClientId: "" });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(true);
    const resp = await recaptureStrayTopLevel(ev);
    expect(resp.status).toBe(302);
    expect(resp.headers.get("location")).toBe("https://app.example/");
  });

  it("keeps the same-origin scope root when the embedder is the engine origin itself", async () => {
    setEmbedderOrigin(ORIGIN);
    const ev = mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, { clientId: "", replacesClientId: "" });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(true);
    const resp = await recaptureStrayTopLevel(ev);
    expect(resp.status).toBe(302);
    expect(resp.headers.get("location")).toBe("/");
  });

  it("still passes an existing PROXIED window navigating itself, referrer or not", () => {
    establishContext(VCTX, "pane-2", PAGE, "window", false, false, false);
    markProxiedClient("pane-2");
    const h = buildQueryHandleUrl(PAGE)!;
    const ev = mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, { clientId: "pane-2", resultingClientId: "pane-2", referrer: ORIGIN + h });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(false);
  });

  it("still folds the URL when no shell window is reachable, without posting", async () => {
    windowClients = [];
    const ev = mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, {});
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(true);
    const resp = await recaptureStrayTopLevel(ev);
    expect(resp.status).toBe(302);
    expect(resp.headers.get("location")).toBe("/");
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("leaves iframe navigations, the shell root and foreign origins alone", () => {
    expect(shouldRecaptureStrayTopLevel(mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, { destination: "iframe" }))).toBe(false);
    expect(shouldRecaptureStrayTopLevel(mkEvent(ORIGIN + "/", {}))).toBe(false);
    expect(shouldRecaptureStrayTopLevel(mkEvent("https://outlook.live.com/common/oauth2/v2.0/authorize", {}))).toBe(false);
  });

  it("prefers the replaced shell client when one exists", async () => {
    const replaced = shellClient(ORIGIN + "/");
    vi.stubGlobal("self", {
      location: { origin: ORIGIN },
      registration: { scope: ORIGIN + "/" },
      clients: {
        get: async (id: string) => (id === "shell-9" ? replaced : null),
        matchAll: async () => windowClients.slice(),
      },
    });
    const ev = mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, { clientId: "pane-1", replacesClientId: "shell-9" });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(true);
    const resp = await recaptureStrayTopLevel(ev);
    expect(resp.status).toBe(302);
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it("recaptures a bare ROOT top-level load under a cross-origin embedder (2026-12-02 split-origin escape)", async () => {
    setEmbedderOrigin("https://app.example");
    const ev = mkEvent(ORIGIN + "/", { clientId: "", replacesClientId: "" });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(true);
    const resp = await recaptureStrayTopLevel(ev);
    expect(resp.status).toBe(302);
    expect(resp.headers.get("location")).toBe("https://app.example/");
  });

  it("recaptures /index.html the same way under a cross-origin embedder", () => {
    setEmbedderOrigin("https://app.example");
    const ev = mkEvent(ORIGIN + "/index.html", { clientId: "", replacesClientId: "" });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(true);
  });

  it("still passes the bare root when no embedder is registered (standalone shell)", () => {
    expect(shouldRecaptureStrayTopLevel(mkEvent(ORIGIN + "/", { clientId: "", replacesClientId: "" }))).toBe(false);
  });

  it("still passes the bare root when the embedder is same-origin (non-split shell)", () => {
    setEmbedderOrigin(ORIGIN);
    expect(shouldRecaptureStrayTopLevel(mkEvent(ORIGIN + "/", { clientId: "", replacesClientId: "" }))).toBe(false);
  });

  it("recaptures a root load carrying a nav handle token under a cross-origin embedder (2026-12-03: the token is page-visible, #728)", () => {
    setEmbedderOrigin("https://app.example");
    const h = buildQueryHandleUrl(PAGE)!;
    const q = h.includes("?") ? h.slice(h.indexOf("?")) : "";
    expect(shouldRecaptureStrayTopLevel(mkEvent(ORIGIN + "/" + q, { clientId: "", replacesClientId: "" }))).toBe(true);
  });

  it("recaptures a POST top-level load of the bare root under a cross-origin embedder (2026-12-03 live escape: pane form POST _top)", () => {
    setEmbedderOrigin("https://app.example");
    expect(shouldRecaptureStrayTopLevel(mkEvent(ORIGIN + "/", { clientId: "", replacesClientId: "", method: "POST" }))).toBe(true);
  });

  it("recaptures a POST top-level load of a bare content path under a cross-origin embedder", () => {
    setEmbedderOrigin("https://app.example");
    expect(shouldRecaptureStrayTopLevel(mkEvent(ORIGIN + STRAY_PATH + STRAY_QS, { clientId: "", replacesClientId: "", method: "POST" }))).toBe(true);
  });

  it("recaptures an ENGINE-OWNED path top-level under a cross-origin embedder and folds without minting a tab (2026-12-03 live escape: pane top.location = location.href onto /zlsw-register)", async () => {
    setEmbedderOrigin("https://app.example");
    const ev = mkEvent(ORIGIN + "/zlsw-register", { clientId: "", replacesClientId: "" });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(true);
    const resp = await recaptureStrayTopLevel(ev);
    expect(resp.status).toBe(302);
    expect(resp.headers.get("location")).toBe("https://app.example/");
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("recaptures /guest-host.html top-level under a cross-origin embedder", () => {
    setEmbedderOrigin("https://app.example");
    expect(shouldRecaptureStrayTopLevel(mkEvent(ORIGIN + "/guest-host.html", { clientId: "", replacesClientId: "" }))).toBe(true);
  });

  it("passes the inspector host page top-level under a cross-origin embedder (#813: the absolute split fold made the network inspector unreachable)", () => {
    setEmbedderOrigin("https://app.example");
    expect(shouldRecaptureStrayTopLevel(mkEvent(ORIGIN + "/zlsw/devtools.html", { clientId: "", replacesClientId: "" }))).toBe(false);
    expect(shouldRecaptureStrayTopLevel(mkEvent(ORIGIN + "/devtools.html", { clientId: "", replacesClientId: "" }))).toBe(false);
  });

  it("passes the inspector host page while the durable embedder restore is pending (the fail-closed cold-start window exempts it too)", () => {
    embedderRestorePendingForTests(true);
    expect(shouldRecaptureStrayTopLevel(mkEvent(ORIGIN + "/zlsw/devtools.html", { clientId: "", replacesClientId: "" }))).toBe(false);
  });

  it("keeps engine-owned paths and POST roots passing for a same-origin embedder (non-split shell unchanged)", () => {
    setEmbedderOrigin(ORIGIN);
    expect(shouldRecaptureStrayTopLevel(mkEvent(ORIGIN + "/zlsw-register", { clientId: "", replacesClientId: "" }))).toBe(false);
    expect(shouldRecaptureStrayTopLevel(mkEvent(ORIGIN + "/", { clientId: "", replacesClientId: "", method: "POST" }))).toBe(false);
  });

  it("keeps engine-owned paths and POST roots passing in standalone mode", () => {
    expect(shouldRecaptureStrayTopLevel(mkEvent(ORIGIN + "/zlsw-register", { clientId: "", replacesClientId: "" }))).toBe(false);
    expect(shouldRecaptureStrayTopLevel(mkEvent(ORIGIN + "/", { clientId: "", replacesClientId: "", method: "POST" }))).toBe(false);
  });

  it("recaptures a bare ROOT top-level load while the durable embedder restore is still pending (2026-12-03 second recurrence: the cold-start window served the root before the origin was restored)", async () => {
    embedderRestorePendingForTests(true);
    const ev = mkEvent(ORIGIN + "/", { clientId: "", replacesClientId: "" });
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(true);
    const resp = await recaptureStrayTopLevel(ev);
    expect(resp.status).toBe(302);
    expect(resp.headers.get("location")).toBe("/");
  });

  it("recaptures an ENGINE-OWNED path top-level load while the restore is pending", () => {
    embedderRestorePendingForTests(true);
    expect(shouldRecaptureStrayTopLevel(mkEvent(ORIGIN + "/zlsw-register", { clientId: "", replacesClientId: "" }))).toBe(true);
  });

  it("recaptures a POST root top-level load while the restore is pending", () => {
    embedderRestorePendingForTests(true);
    expect(shouldRecaptureStrayTopLevel(mkEvent(ORIGIN + "/", { clientId: "", replacesClientId: "", method: "POST" }))).toBe(true);
  });

  it("keeps a KNOWN same-origin embedder passing while the pending flag is armed (the loop guard holds)", () => {
    embedderRestorePendingForTests(true);
    setEmbedderOrigin(ORIGIN);
    expect(shouldRecaptureStrayTopLevel(mkEvent(ORIGIN + "/", { clientId: "", replacesClientId: "" }))).toBe(false);
  });
describe("fifteenth live escape (Xylene #299, 2026-12-05, live pin 276): the disarmed-gate fail-open window on a cold origin", () => {
  afterEach(() => {
    splitConfigSeedDeepForTests(12_000);
  });

  it("answers breakout when the deployment config lands only after the shallow budget expires (a cold origin server outlasting the 3s activate-time seed)", async () => {
    splitConfigSeedDeepForTests(1_000);
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      calls++;
      if (calls === 1) throw new Error("cold origin: first /build outlasts the shallow budget");
      return new Response('{"splitShellOrigin":"https://app.example"}', { headers: { "content-type": "application/json" } });
    });
    windowClients = [shellClient(ORIGIN + "/")]; /* no boot page client */
    const ev = mkEvent(ORIGIN + "/", { clientId: "", resultingClientId: "fresh-1", referrer: "" });
    expect(mayRecaptureStrayTopLevelDeep(ev)).toBe(true);
    expect(await strayTopLevelLoadIsBreakout(ev)).toBe(true);
    expect(getEmbedderOrigin()).toBe("https://app.example");
  });

  it("keeps the standalone serve when the config answers no split shell even on the deep budget", async () => {
    splitConfigSeedDeepForTests(300);
    vi.stubGlobal("fetch", async () => new Response("{}", { headers: { "content-type": "application/json" } }));
    windowClients = [shellClient(ORIGIN + "/")];
    const ev = mkEvent(ORIGIN + "/", { clientId: "", resultingClientId: "fresh-1", referrer: "" });
    expect(await strayTopLevelLoadIsBreakout(ev)).toBe(false);
    expect(getEmbedderOrigin()).toBe("");
  });

  it("treats a definitive 404 from the origin server as a standalone answer (#790: a bare zeolite-server deployment - and the standalone e2e harness - has no /build route; the fail-closed oracle held every fresh-tab root load on the bounce page and broke the standalone embed client, CI red from the sixteenth-escape fix, run 47548587857)", async () => {
    splitConfigSeedDeepForTests(300);
    vi.stubGlobal("fetch", async () => new Response("not found", { status: 404 }));
    windowClients = [shellClient(ORIGIN + "/")]; /* no boot page client */
    const ev = mkEvent(ORIGIN + "/", { clientId: "", resultingClientId: "fresh-404", referrer: "" });
    expect(mayRecaptureStrayTopLevelDeep(ev)).toBe(true);
    expect(await strayTopLevelLoadIsBreakout(ev)).toBe(false);
    expect(getEmbedderOrigin()).toBe("");
  });

  it("keeps a 5xx config answer failing closed (#790: only a definitive no-endpoint answer is standalone; a broken split origin must never fail open)", async () => {
    splitConfigSeedDeepForTests(300);
    vi.stubGlobal("fetch", async () => new Response("boom", { status: 503 }));
    windowClients = [shellClient(ORIGIN + "/")]; /* no boot page client */
    const ev = mkEvent(ORIGIN + "/", { clientId: "", resultingClientId: "fresh-503", referrer: "" });
    expect(await strayTopLevelLoadIsBreakout(ev)).toBe(true);
  });

  it("fails CLOSED when the config is unreachable even on the deep budget (sixteenth live escape, live pin 277: ambiguous is not standalone - a cold origin server outlasting the budget must never serve a top-level load at the content root)", async () => {
    splitConfigSeedDeepForTests(150);
    vi.stubGlobal("fetch", async () => new Promise<Response>(() => {})); /* never settles */
    windowClients = [shellClient(ORIGIN + "/")];
    const ev = mkEvent(ORIGIN + "/", { clientId: "", resultingClientId: "fresh-1", referrer: "" });
    expect(await strayTopLevelLoadIsBreakout(ev)).toBe(true);
  });

  it("a later learn re-runs the seed and heals once /build answers (sixteenth live escape: a page parked on the bounce folds on a later poll)", async () => {
    splitConfigSeedDeepForTests(150);
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      calls++;
      if (calls <= 2) return new Promise<Response>(() => {}); /* cold: the whole first deep attempt times out unknown */
      return new Response('{"splitShellOrigin":"https://app.example"}', { headers: { "content-type": "application/json" } });
    });
    windowClients = [shellClient(ORIGIN + "/")]; /* no boot page client */
    const ev = mkEvent(ORIGIN + "/", { clientId: "", resultingClientId: "fresh-2", referrer: "" });
    expect(await strayTopLevelLoadIsBreakout(ev)).toBe(true); /* fail closed while the config is unknown */
    expect(await learnEmbedderFromBootPage()).toBe("https://app.example");
    expect(getEmbedderOrigin()).toBe("https://app.example");
  });

  it("a clients.get rejection falls through to the config evidence instead of failing open to a serve", async () => {
    splitConfigSeedDeepForTests(300);
    vi.stubGlobal("self", {
      location: { origin: ORIGIN },
      registration: { scope: ORIGIN + "/" },
      clients: {
        get: async () => { throw new Error("client lookup wedged"); },
        matchAll: async () => [shellClient(ORIGIN + "/")],
      },
    });
    vi.stubGlobal("fetch", async () => new Response('{"splitShellOrigin":"https://app.example"}', { headers: { "content-type": "application/json" } }));
    const ev = mkEvent(ORIGIN + "/", { clientId: "wedged-1", resultingClientId: "wedged-1", referrer: "" });
    expect(await strayTopLevelLoadIsBreakout(ev)).toBe(true);
  });
});

});
