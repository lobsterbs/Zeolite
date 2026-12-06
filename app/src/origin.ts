/* Virtual-origin request headers (issue #23).

   Proxied documents live on the engine origin, so the browser stamps
   every request with the engine's own facts: Sec-Fetch-Site says
   same-origin (page and route share the engine origin), and Origin, when
   sent at all, names the engine. Both are wrong from the target's
   perspective. A request the page experiences as same-origin (POST to
   its own backend) arrives upstream with a foreign Origin or none, and
   strict origin checks reject it (chatgpt.com: "Invalid request
   origin").

   The service worker knows the virtual truth: the initiator (the
   controlling page's decoded destination) and the target. This module
   turns those into the header decisions a real browser would have made.
   Pure code: no self.location, no fetch, trivially testable. */

import { decodeClientUrl, recoverPath, unwrapDest } from "./codec";
import { chromeFullVersionOf, clientHintsForUa, formatUaBrands, type UaIdentity } from "./useragent";

export interface VirtualOriginHeaders {
  /** Origin value to send; absent = send none. */
  origin?: string;
  /** Recomputed Sec-Fetch-Site; absent = send none (the engine-observed
      value is never forwarded upstream). */
  secFetchSite?: "same-origin" | "same-site" | "cross-site";
}

/** Site-sameness, registrable-domain style but coarse: one hostname is
    same-site with another when one is a dot-suffix of the other. This
    is wider than the PSL in exotic cases (a.b.co.uk vs c.co.uk), never
    narrower, and only widens the "same-site" label. */
function sameSite(a: string, b: string): boolean {
  /* #621: a trailing dot is DNS-identical to the bare host; a dotted
     spelling must not flip a same-site pair to cross-site. */
  a = a.endsWith(".") ? a.slice(0, -1) : a;
  b = b.endsWith(".") ? b.slice(0, -1) : b;
  if (a === b) return true;
  return a.endsWith("." + b) || b.endsWith("." + a);
}

/** The engine's own origin when this module runs inside the worker.
    Empty in Node test runs, so the route arm below fires only for a
    caller that can actually name the engine. */
function engineOriginOf(): string {
  try {
    const g = globalThis as unknown as { location?: { origin?: string } };
    const o = g.location && g.location.origin;
    return typeof o === "string" ? o : "";
  } catch {
    return "";
  }
}

/** Header decisions for a proxied request, from the virtual initiator
    and target. Unknown initiator or an unparseable / non-http(s) URL:
    every decision is "send none" (fail closed; the engine origin must
    never leak upstream). */
export function virtualOriginHeaders(
  initiator: string | null | undefined,
  target: string,
  method: string,
  mode: string,
  engineOrigin: string = engineOriginOf(),
): VirtualOriginHeaders {
  if (!initiator) return {};
  let ti: URL;
  let ii: URL;
  try {
    ti = new URL(target);
    ii = new URL(initiator);
  } catch {
    return {};
  }
  if ((ti.protocol !== "https:" && ti.protocol !== "http:") || (ii.protocol !== "https:" && ii.protocol !== "http:")) {
    return {};
  }
  /* #714: the initiator is frequently the page's own ENGINE ROUTE, not
     its decoded destination. A route is not a virtual origin, so the
     previous arm sent the engine's origin upstream on every page POST -
     the shape Google's batchexecute answers with a generic [13].
     Resolve the route to its destination; a route that does not decode
     still names this pane, so the target's own origin is the honest
     same-origin value. */
  let voOrigin = ii.origin;
  if (engineOrigin !== "" && ii.origin === engineOrigin) {
    const dec = unwrapDest(decodeClientUrl(ii) ?? recoverPath(ii.pathname) ?? "");
    let du: URL | null = null;
    try {
      du = dec !== "" ? new URL(dec) : null;
    } catch {
      du = null;
    }
    voOrigin = du !== null && (du.protocol === "https:" || du.protocol === "http:") ? du.origin : ti.origin;
  }
  const out: VirtualOriginHeaders = {};
  /* A real browser sends Origin on anything that is not GET or HEAD,
     and on every CORS request regardless of method. */
  const sendOrigin = (method !== "GET" && method !== "HEAD") || mode === "cors";
  if (sendOrigin) out.origin = voOrigin;
  out.secFetchSite =
    voOrigin === ti.origin
      ? "same-origin"
      : sameSite(new URL(voOrigin).hostname, ti.hostname)
        ? "same-site"
        : "cross-site";
  return out;
}

/** Virtual origin of a control-message sender (bug-scout fix).
    zl:docCookie and zl:wsOpen used to trust an origin field in the
    message itself, so any proxied page could claim another site's
    origin and read or write that site's jar cookies, or forge the
    per-origin WS handshake identity. The sender's own client URL is
    an engine route; its decoded destination is the only origin the
    handlers act on. Fail closed: null when the sender is unknown,
    not on the engine origin, off the engine routes, or when the
    route does not decode to an http(s) destination. Pure code like
    the rest of this module. */
export function senderVirtualOrigin(
  clientUrl: string | null | undefined,
  engineOrigin: string,
): string | null {
  if (!clientUrl) return null;
  let cu: URL;
  try {
    cu = new URL(clientUrl, engineOrigin);
  } catch {
    return null;
  }
  if (cu.origin !== engineOrigin) return null;
  /* #112 directory-shaped routes carry a plaintext tail after the
      keyed token, so decodePath alone fails; retry with recoverPath -
      the same MAC-verified recovery the request engine uses - and
      peel nested routes the same way it does. */
  /* #193: decodeClientUrl resolves both client shapes, the /j/ route and
     the NAVH handle (/__zl_navh__/<token>/...). decodePath alone returns
     null for a handle, which failed closed for every handle-navigated page
     (no document.cookie, no virtual-origin marker). */
  const raw = decodeClientUrl(cu) ?? recoverPath(cu.pathname);
  if (!raw) return null;
  const dest = unwrapDest(raw);
  let du: URL;
  try {
    du = new URL(dest);
  } catch {
    return null;
  }
  if (du.protocol !== "https:" && du.protocol !== "http:") return null;
  return du.origin;
}

/** Upstream Referer for a request whose engine-side referrer did not
    decode to a route (#127). A page with an origin-only referrer
    policy sends the engine origin root; the virtual equivalent is
    the controlling page's origin, in the origin-only form a real
    browser sends (origin + "/"). Fail closed: null when the
    initiator is unknown, unparseable, or not http(s). */
export function virtualRefererFallback(initiator: string | null | undefined): string | null {
  if (!initiator) return null;
  let ii: URL;
  try {
    ii = new URL(initiator);
  } catch {
    return null;
  }
  if (ii.protocol !== "https:" && ii.protocol !== "http:") return null;
  return ii.origin + "/";
}

/* Full Sec-Fetch construction (2026-10-14 report): only Sec-Fetch-Site
   used to be recomputed; -Mode, -Dest and -User were copied as the
   service worker saw them, which describe the engine iframe's fetch,
   not the virtual page's request (and are absent entirely on browsers
   that hide them, #40). Build every one of them from the virtual
   facts: request mode, destination, navigation flag and the virtual
   initiator. Pure code like the rest of this module. */
export interface SecFetchHeaderSet {
  site?: "same-origin" | "same-site" | "cross-site" | "none";
  mode?: string;
  dest?: string;
  user?: "?1";
  upgradeInsecureRequests?: true;
}

export function secFetchHeaders(
  initiator: string | null | undefined,
  target: string,
  method: string,
  mode: string,
  destination: string,
  mainSurface = false,
): SecFetchHeaderSet {
  const vo = virtualOriginHeaders(initiator, target, method, mode);
  const dest = destination ? destination.toLowerCase() : "empty";
  if (mode === "navigate") {
    /* No virtual initiator decodes: an omnibox/typed tab load. The
       physical fetch is the engine iframe (dest "iframe"), but the
       virtual request is the tab's top-level navigation, and a real
       browser never sends dest "iframe" with site "none" - that
       impossible combo was a #160-class WAF tell. Claim the exact set
       a typed navigation produces. */
    if (!vo.secFetchSite) {
      return {
        site: "none",
        mode: "navigate",
        dest: "document",
        user: "?1",
        upgradeInsecureRequests: true,
      };
    }
    /* #611: the browsing pane's own navigation. The physical fetch is
       the engine iframe's (dest "iframe"), but a main-surface tab
       navigation is what a real browser serves a top-level document
       load for, and Google's ServiceLogin answers dest "iframe"
       with a hard 401 (the live LobsterBrowse sign-in failure).
       The pane's client was served from a minted navigation handle,
       so its own navigations claim the top-level destination.
       No Sec-Fetch-User: the SW cannot tell a click from a script
       write and redirect hops drop it anyway, and the
       proven-working set (a script-initiated top navigation in a
       real browser) carries none. */
    if (mainSurface) {
      return {
        site: vo.secFetchSite,
        mode: "navigate",
        dest: "document",
        upgradeInsecureRequests: true,
      };
    }
    /* Initiated from a virtual page (its own navigation or an
       embedded frame): site from the virtual initiator, physical
       dest kept, and no Sec-Fetch-User - real frame loads are not
       user activation and never carry it. */
    return {
      site: vo.secFetchSite,
      mode: "navigate",
      dest: dest === "empty" ? "document" : dest,
      upgradeInsecureRequests: true,
    };
  }
  /* Subresources: site only when the initiator is known (fail
     closed, the engine origin must never leak upstream), mode and
     dest from the request's own virtual facts. Sec-Fetch-User is
     navigation-only in real browsers. */
  return { site: vo.secFetchSite, mode, dest };
}

/* Sec-CH-UA family (2026-10-14 report): the transport sends the
   active profile's UA, and a Chrome UA without client hints is a
   known bot signal (#160 class). Only when the UA actually is
   Chromium: a Firefox or Safari UA must carry no Chromium hints.
   Values are derived from the UA so they cannot contradict it.
   Deletes first, so the final UA's truth always wins over an
   earlier layer's hints. */
/* Proxy-injected hop headers. A reverse proxy in front of the SW
   origin (Render adds x-forwarded-for/-proto/-host/-port on every
   inbound request) sees its own bookkeeping headers on the engine
   request, and the generic copy loop below would forward them
   upstream. Real browsers never send them, so strict WAF zones read
   them as a proxy tell (#160: shadertoy's Cloudflare zone 403s the
   relayed document with a terse edge rejection). They describe the
   proxy->engine hop, never the virtual page. */
export const PROXY_INJECTED_HEADERS = [
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-forwarded-host",
  "x-forwarded-port",
  "x-forwarded-server",
  "x-forwarded-cluster",
  "x-real-ip",
];

/* #540: the engine runtime IS the physical Chromium, so its own
   full version is the honest same-major hint for the full-version
   wire hints. Fails closed to null (tests, non-browser runtimes). */
function runtimeFullVersionHint(): string | null {
  try {
    const ua = (globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent;
    return ua ? chromeFullVersionOf(ua) : null;
  } catch {
    return null;
  }
}

/* The wire form of one UaIdentity's sec-ch-ua* family. Shared by
   applyChUa (forward the originally-requested hints) and
   applyAcceptedChUa (synthesize the Accept-CH-requested hints), so both
   seams format the family identically. */
function chUaHeaderValues(data: UaIdentity): Record<string, string | undefined> {
  return {
    "sec-ch-ua": formatUaBrands(data.brands),
    "sec-ch-ua-mobile": data.mobile ? "?1" : "?0",
    "sec-ch-ua-platform": data.platform ? JSON.stringify(data.platform) : undefined,
    "sec-ch-ua-full-version": data.uaFullVersion === undefined ? undefined : JSON.stringify(data.uaFullVersion),
    "sec-ch-ua-full-version-list": data.fullVersionList ? formatUaBrands(data.fullVersionList) : undefined,
    "sec-ch-ua-arch": data.architecture === undefined ? undefined : JSON.stringify(data.architecture),
    "sec-ch-ua-bitness": data.bitness === undefined ? undefined : JSON.stringify(data.bitness),
    "sec-ch-ua-platform-version": data.platformVersion === undefined ? undefined : JSON.stringify(data.platformVersion),
    "sec-ch-ua-model": data.model === undefined ? undefined : JSON.stringify(data.model),
    "sec-ch-ua-wow64": data.wow64 === undefined ? undefined : data.wow64 ? "?1" : "?0",
  };
}

/* The low-entropy trio every Chromium sends on every secure request; a
   high-entropy hint is only attached when it was requested. */
const LOW_ENTROPY_CH_UA = new Set(["sec-ch-ua", "sec-ch-ua-mobile", "sec-ch-ua-platform"]);

export function applyChUa(headers: Headers, userAgent: string, preserveNativeHighEntropy = false): void {
  /* All-or-nothing: when the wire identity is the native one, EVERY
     sec-ch-ua* header stays exactly as the browser sent it. Rewriting
     only the low-entropy trio while preserving the native high-entropy
     list put a derived "Google Chrome" brand next to a native
     "HeadlessChrome" full-version-list - a brand-list disagreement
     inside the client hints that BotGuard reads as automation. When
     the identity is not native, the whole family is derived from the
     wire UA, so both halves always agree. */
  if (preserveNativeHighEntropy) return;
  const requested = new Set<string>();
  for (const key of [...headers.keys()]) {
    if (key.startsWith("sec-ch-ua")) {
      requested.add(key); headers.delete(key);
    }
  }
  const data = clientHintsForUa(userAgent, runtimeFullVersionHint());
  if (!data) return;
  // Never attach unsolicited high entropy or forward unknown physical facts.
  const values = chUaHeaderValues(data);
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && (requested.has(key) || LOW_ENTROPY_CH_UA.has(key))) headers.set(key, value);
  }
}

/* #714 suspect H: the browser attaches high-entropy client hints only
   to origins it has seen Accept-CH from. The engine origin is fresh,
   so the page's request to the SW carries the low-entropy trio only
   and the engine's wire request inherits that gap (netlog wireHeaders
   proved it: accounts.google.com's Accept-CH list vs the trio on the
   wire). A real browser that saw the upstream Accept-CH WOULD send the
   requested hints, so the SW records the opt-in per host and the wire
   seam synthesizes them. Host -> the sec-ch-ua* hint names the upstream
   asked for. In-memory like httpExempt: the opt-in is re-learned from
   the very next document response after a worker restart. */
const acceptChHosts = new Map<string, Set<string>>();

function hostOfUrl(dest: string): string | null {
  try {
    return new URL(dest).hostname || null;
  } catch {
    return null;
  }
}

/** Record an upstream response's Accept-CH opt-in for its host. Only
    sec-ch-ua* hint names are kept: those are the hints a browser sends
    automatically; anything else in the list is a page-level opt-in the
    engine never fabricates. */
export function noteUpstreamAcceptCh(dest: string, headers: Headers): void {
  const acceptCh = headers.get("accept-ch");
  if (!acceptCh) return;
  const host = hostOfUrl(dest);
  if (!host) return;
  let hints = acceptChHosts.get(host);
  if (!hints) {
    hints = new Set<string>();
    acceptChHosts.set(host, hints);
  }
  for (const name of acceptCh.split(",")) {
    const n = name.trim().toLowerCase();
    if (n.startsWith("sec-ch-ua")) hints.add(n);
  }
}

/** The sec-ch-ua* hints the upstream origin opted into, with the same
    dot-suffix host matching as the other host-keyed SW state. */
export function acceptChHintsFor(dest: string): string[] {
  const host = hostOfUrl(dest);
  if (!host) return [];
  for (const [site, hints] of acceptChHosts) {
    if (host === site || host.endsWith("." + site)) return [...hints];
  }
  return [];
}

/** #714 suspect F: the flow extension header. A Glif-flow page's JS
    mints x-goog-ext-278367001-jspb=["GlifWebSignIn"] on every
    AccountsSignInUi batchexecute; its absence is what the risk engine
    answered with [13] "generic" (wire-verified: adding it moved MI613e
    past the generic refusal). The engine-served page carries
    flowName=GlifWebSignIn in its virtual URL but runs the lite variant,
    so it never mints the header - set it on the wire when absent,
    matching the control byte for byte. Narrow: only the sign-in
    batchexecute endpoint, only when the page did not send it. */
export function applyGlifFlowHeader(headers: Headers, target: string): void {
  try {
    const u = new URL(target);
    if (u.host === "accounts.google.com" && u.pathname.includes("/data/batchexecute") && !headers.has("x-goog-ext-278367001-jspb")) {
      headers.set("x-goog-ext-278367001-jspb", '["GlifWebSignIn"]');
    }
  } catch {}
}

/* sec-ch-ua* header name -> the navigator.userAgentData key carrying the
   same hint (the physical read a native-identity wire seam uses). */
const CH_UA_DATA_KEY: Record<string, string> = {
  "sec-ch-ua": "brands",
  "sec-ch-ua-mobile": "mobile",
  "sec-ch-ua-platform": "platform",
  "sec-ch-ua-arch": "architecture",
  "sec-ch-ua-bitness": "bitness",
  "sec-ch-ua-full-version": "fullVersion",
  "sec-ch-ua-full-version-list": "fullVersionList",
  "sec-ch-ua-model": "model",
  "sec-ch-ua-platform-version": "platformVersion",
  "sec-ch-ua-wow64": "wow64",
  "sec-ch-ua-form-factors": "formFactors",
};

/* Wire form of one physical userAgentData value, mirroring the derived
   formatting in chUaHeaderValues. */
function physicalChValue(header: string, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (header === "sec-ch-ua" || header === "sec-ch-ua-full-version-list") {
    return Array.isArray(value) ? formatUaBrands(value as { brand: string; version: string }[]) : undefined;
  }
  if (header === "sec-ch-ua-mobile" || header === "sec-ch-ua-wow64") return value ? "?1" : "?0";
  /* Chromium 159's wire form of Sec-CH-UA-Form-Factors is the bare JSON
     string ("Desktop"), not a list - verified via raw CDP on the headed
     control; match the physical browser byte for byte. */
  if (header === "sec-ch-ua-form-factors" && Array.isArray(value)) {
    return value.length === 1 ? JSON.stringify(value[0]) : JSON.stringify(value);
  }
  return JSON.stringify(value);
}

/* Test seam: the physical userAgentData read, injectable. */
export type HighEntropyReader = (hints: string[]) => Promise<Record<string, unknown>>;

function nativeHighEntropyReader(): HighEntropyReader | null {
  try {
    const uad = (globalThis as { navigator?: { userAgentData?: { getHighEntropyValues?: (hints: string[]) => Promise<Record<string, unknown>> } } }).navigator?.userAgentData;
    if (uad && typeof uad.getHighEntropyValues === "function") return (hints) => uad.getHighEntropyValues!(hints);
    return null;
  } catch {
    return null;
  }
}

/** #714: at the wire seam, for an upstream origin that opted in via
    Accept-CH, attach the requested sec-ch-ua* hints the browser never
    sent (it only knew the engine origin). When the wire identity is the
    native one the values are the physical browser's own userAgentData -
    honest, and already readable by the page itself; otherwise they are
    derived from the wire UA exactly like applyChUa, so the two halves
    of the family can never disagree. Only hints the origin requested
    are attached; nothing unsolicited. */
export async function applyAcceptedChUa(
  headers: Headers,
  target: string,
  wireUa: string,
  nativeIdentity: boolean,
  reader?: HighEntropyReader,
): Promise<void> {
  const hints = acceptChHintsFor(target);
  if (!hints.length) return;
  const missing = hints.filter((h) => !headers.has(h));
  if (!missing.length) return;
  if (nativeIdentity) {
    const read = reader ?? nativeHighEntropyReader();
    if (read) {
      try {
        const keys = [...new Set(missing.map((h) => CH_UA_DATA_KEY[h]).filter((k) => k !== undefined))];
        const values = await read(keys);
        for (const header of missing) {
          const key = CH_UA_DATA_KEY[header];
          if (!key) continue;
          const value = physicalChValue(header, values[key]);
          if (value !== undefined) headers.set(header, value);
        }
        return;
      } catch {
        /* A failed physical read falls through to the derived path
           below rather than leaving the requested hints absent. */
      }
    }
  }
  /* Derived path (non-native wire identity, or no physical UAData): the
     values come from the wire UA, never from the physical device, so a
     spoofed identity stays self-consistent. */
  const data = clientHintsForUa(wireUa, runtimeFullVersionHint());
  if (!data) return;
  const values = chUaHeaderValues(data);
  for (const header of missing) {
    const value = values[header];
    if (value !== undefined) headers.set(header, value);
  }
}

/* The navigation Accept a real Chromium of the claimed major sends.
   The physical browser's own Accept advertises image formats by ITS
   major (image/jxl only once Chrome 155 shipped JPEG XL decoding), so
   a 124 claim carrying a 156-shaped accept is a UA-vs-Accept
   contradiction a WAF can check. Null for non-Chromium UAs: their
   accept is whatever the page sent. */
const CHROME_NAV_ACCEPT =
  "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7";

export function navigationAccept(userAgent: string): string | null {
  const m = /(?:Chrome|Chromium)\/(\d+)/.exec(userAgent);
  if (!m) return null;
  const major = parseInt(m[1], 10);
  if (!Number.isFinite(major)) return null;
  return major >= 155
    ? CHROME_NAV_ACCEPT.replace("image/avif", "image/jxl,image/avif")
    : CHROME_NAV_ACCEPT;
}

/* Accept-Language a real Chromium sends for a profile's list: the
   first entry unweighted, the rest with Chrome's descending q values
   ("en-US,en;q=0.9", never a bare "en-US,en" join). */
export function acceptLanguageValue(languages: string[]): string {
  return languages
    .map((l, i) => (i === 0 ? l : l + ";q=" + Math.max(0.1, 1 - 0.1 * i).toFixed(1)))
    .join(",");
}
