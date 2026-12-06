/* Runtime navigation guard + WebRTC gate (issues #28, #39).

   Cross-origin runtime DOM seams (window.open, anchor href, form
   action) would go direct and expose the client IP. This module
   rewrites those seams to engine-local NAV marker routes the SW
   decodes and proxies (#32: base64url marker, no plaintext
   destination in the DOM, address bar or history).

   Honest limits, by design:
   - location is LegacyUnforgeable; #39 closes the escape class via
     the Navigation API (cancel + re-drive through the marker). No
     window.navigation (Firefox): the meta-refresh hook covers that
     seam, the location.* limit stands. Traverse navigations cannot
     be canceled, but history only holds engine routes.
   - Parser-inserted anchors/forms fire the navigate event too;
     parser-inserted iframe src (and #58 srcdoc markup) get their
     own observer: the child has no bootstrap, so src is rewired
     before the queued load task. #116: shadow roots join through
     an attachShadow hook, and contentWindow/contentDocument reads
     install the child guard synchronously (the write-race door).
   - Engine-origin and opaque URLs pass through; relative writes on
     navigation-bound attributes re-emit through the #101
     parent-relative marker (#109). <base href> stays alone.
   - RTCPeerConnection is removed, not shimmed: WebRTC cannot be
     routed through the engine; a fake API would be dishonest.
   - #54: the marker is decodable by the page, so seams upgrade to
     minted keyed routes (zl:mint) when a microtask can be spared:
     swap rows upgrade in place, defer rows blank first then write
     the route. A refused mint falls back to the marker -
     documented degrade, never a hang. */

import { applyReemit, mintRoute } from "./mint";
import { applyCookie } from "./cookie";
import { applyIsolation } from "./isolation";
import { applyStorage } from "./storage";
import { applySenderShim } from "./postmsg";
import { anchorVirtual, NativeURL } from "./anchorshim";
import { embedPopup, popupFacade } from "./embedsync";

export const NAV = "/__zl_nav__";
/* #101: parent-relative marker. A same-origin child realm (an
   about:blank iframe created by page JS) re-emits its root-relative
   fetch inputs as <parent engine route>/__zl_prel__/<encodeURIComponent(input)>;
   the SW decodes the parent route and resolves the tail against its
   destination. */
export const NAVP = "/__zl_prel__";

/* #536: bounds for the pre-existing-open-shadow-root sweep. A
   pathological document cannot turn the once-per-realm sweep into
   an unbounded walk: at most this many elements are examined and
   this many roots join the guard (first-come). */
export const SWEEP_MAX_ELEMENTS = 8192;
export const SWEEP_MAX_ROOTS = 64;

/* #789: docwrite sentinel hook. A subframe realm whose native top is
   cross-origin (the split shell) cannot read top.currentResolve -
   the LegacyUnforgeable read throws SecurityError and a runner that
   settles through it hangs forever (the benchmark's magic frame).
   The hook patches such a realm's Document.prototype.write/writeln
   to prepend a one-time __zlAnc prelude (the topmost same-origin
   ancestor, which owns the resolver) and to rewrite each inline or
   blob:/data: script body through the engine's /zl-rw/ route, where
   the wasm sentinel renames bare top/parent reads to __zlAnc.
   http(s) srcs and module/non-JS types stay native; blob:/data: srcs
   never surface as fetch events, hence the page-side rewrite at
   document.write time. Fail closed: any XHR error or non-200 answer
   serves the original chunk.
   gen-4 (#789 live probe): the prelude walk probes p.document instead of
   comparing location.origin. An about:blank parent reports origin "null"
   while the docwrite-inherited child carries the writer URL origin, so
   the origin comparison broke the walk at the first hop and __zlAnc
   landed on the payload realm itself (currentReject undefined: "not a
   function", runner hang). p.document throws only for a truly
   cross-origin parent, so the walk still stops at the split shell and
   lands on the topmost same-origin ancestor (the pane). */
const RW_REALMS = new WeakSet<object>();
const RW_PRELUDE_DONE = new WeakSet<object>();
const RW_PRELUDE =
  "<script>try{window.__zlAnc=(function(){var w=window;for(;;){var p;try{p=w.parent}catch(e){break}if(!p||p===w)break;try{void p.document}catch(e){break}w=p}}return w})()}catch(e){}</script>";
const RW_SCRIPT_RE = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
const RW_SRC_RE = /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const RW_TYPE_RE = /\stype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;


/** #101/#109/#157: true when a navigation- or fetch-bound input
    must stay native: engine surfaces and markers, fragments,
    protocol-relative and scheme inputs, empties. Shared by the
    nav guard's rel marker and the re-emit patch. */
/* #157/#159: an absolute http(s) URL on the page's own (engine)
    origin is the page re-stating a site path through
    location.origin (delta Tealeaf, chatgpt unauth-mweb beacons).
    navExcluded's scheme rule keeps it native, so it escaped to the
    engine origin root (SPA 444/404 class). Re-anchored to its
    pathname+search it re-emits through the parent route like any
    root-relative input; engine-route paths stay excluded by the
    own-prefix rule, and cross-origin or non-http(s) inputs return
    null (untouched). */
function ownOriginPath(v: string, origin: string): string | null {
  let u: URL;
  try {
    u = new NativeURL(v);
  } catch {
    return null;
  }
  /* the protocol check is load-bearing: a blob: URL inherits the
     page's http(s) origin, an origin match alone is not enough */
  return /^https?:$/.test(u.protocol) && u.origin === origin ? u.pathname + u.search : null;
}

export const navExcluded = (v: string, engPrefix?: string): boolean =>
  !v ||
  (!!engPrefix && v.startsWith(engPrefix)) ||
  v[0] === "#" ||
  v.startsWith("//") ||
  v.startsWith("/__zl_") ||
  v === "/bootstrap.js" ||
  /* pin-230 live conviction: the #726 renamer assets are fetched
     by the page realm's patched fetch (evalrw.js's glue fetches
     rewriter_wasm_bg.wasm through window.fetch); without these
     entries the makeRel re-emit turns the engine-absolute URL
     into a page-route prel tail, the SW decodes it against the
     virtual origin and the real site answers 404, so __zlRG
     never publishes. */
  v === "/evalrw.js" ||
  v === "/rewriter_wasm.js" ||
  v === "/rewriter_wasm_bg.wasm" ||
  v.startsWith("/zlsw") ||
  v.startsWith("/libcurl") ||
  v.startsWith("/zl-") ||
  /^[a-z][a-z0-9+.-]*:/i.test(v);

/* #157: an engine route minted under ANY scheme prefix reads
   <prefix>/<opaque token>/... - a second path segment that is a
   long b64url run. Real site paths never look like that, so this
   is the honest cross-prefix route detector for anchoring, the
   nav guard and the never-re-emit exclusion. */
export const tokenShaped = (v: string): boolean => {
  const seg = v.split("/")[2] ?? "";
  return /^[\w-]{12,}$/.test(seg);
};

/** #511 follow-up: raw search -> the zlNavh param value, or null.
    Raw on purpose (byte-faithful round-trip, mirroring vloc's
    navqStrip); the page realm cannot MAC-verify the token, it only
    carries it, and the SW fails impostors closed. An empty value is
    null: a bare "zlNavh=" is not a token any seam can decode. */
export function navqToken(search: string): string | null {
  const m = /(?:^|[?&])zlNavh=([^&#]+)/.exec(search);
  return m ? m[1] : null;
}

/** #101/#157/#159 shared re-emit helper: a root-relative input
    re-emits as <routePath>/NAVP/<encodeURIComponent(path)>
    through the parent route (the SW decodes the parent and
    resolves the tail against its destination). An absolute
    own-origin (engine) URL re-anchors to its pathname+search
    first: the scheme rule in navExcluded alone kept it native
    and it escaped to the engine origin root (SPA 444/404
    class, #157/#159). Excluded: the own prefix, engine
    surfaces, scheme and protocol-relative inputs, fragments,
    empties and token-shaped routes; without a routePath
    nothing re-emits.
    #511 follow-up (the bscframe class): a query-shape committed
    page (real path + zlNavh in the search) has no engine route
    prefix to anchor on: a 1-segment path ("/ServiceLogin") made
    engPrefix undefined so relative navigation-bound writes went
    BARE to the proxy origin and died at the escape seam, and a
    deeper path minted a prel whose parent the SW cannot decode
    without the dropped token. With a live zlNavh (navq) the
    re-emit carries the token in the prel URL's search: the SW's
    committed-query decode owns the restore, MAC-verified. */
export function makeRel(
  routePath: string | undefined,
  origin: string,
  navq?: string | null,
): (v: string) => string | null {
  const engPrefix = routePath?.match(/^\/[^\/]+\//)?.[0];
  /* The token arm anchors on the same honest never-re-emit set as
     the prefix arm: no marker-shaped or engine-surface parent
     (navExcluded covers the /__zl_ vocabulary, devtools, the
     reserved roots), no token-shaped parent (a real site path
     never carries a 12+ b64u second segment), no prel-carrying
     parent, never the bare root. Fail-closed null keeps the raw
     write when nothing anchors. */
  const navArm =
    !!navq &&
    !!routePath &&
    routePath !== "/" &&
    !navExcluded(routePath) &&
    !tokenShaped(routePath) &&
    routePath.indexOf(NAVP + "/") < 0;
  return (v: string): string | null => {
    /* Callers may pass a URL object (EventSource, Request); normalize
       before any string method runs on it. */
    const s = String(v);
    const p = ownOriginPath(s, origin) ?? s;
    if (
      !routePath ||
      (!engPrefix && !navArm) ||
      navExcluded(p, engPrefix) ||
      tokenShaped(p) ||
      p.indexOf(NAVP + "/") >= 0
    )
      return null;
    /* #543: a fragment in the input rides the committed URL raw and
       stays out of the encoded prel tail (the SW decodes pathname
       only; vloc joins the native hash). */
    const cut = p.indexOf("#");
    const body = cut < 0 ? p : p.slice(0, cut);
    const tail = cut < 0 ? "" : p.slice(cut);
    return (
      routePath +
      NAVP +
      "/" +
      encodeURIComponent(body) +
      /* the token arm carries the committed route's own token in the
         prel search: a navigation-bound write resolves to a URL
         that must name its home for the SW decode */
      (navArm ? "?zlNavh=" + navq + tail : tail)
    );
  };
}

/* Opaque marker encoding (issue #32): the marker carries the target
   base64url-encoded - the same opacity level as every other engine
   route - so no plaintext destination appears in a DOM attribute, the
   address bar or history. Not encryption: as reversible as the /j/
   routes themselves; what it removes is the plaintext URL from every
   browser-visible surface. Native base64 over UTF-8 bytes keeps the bootstrap independent of
   codec.ts. Build the binary string iteratively to avoid argument-stack
   limits on large URLs. */
function navB64u(s: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(s)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Absolute destination URL -> engine-local marker route. The SW
    decodes the marker with the shared codec alphabet (b64uDecode). */
export function navEncode(u: string): string {
  /* #543: the fragment never enters the marker payload - it rides
     the committed URL raw so the browser keeps a real location.hash
     and native anchor scroll, and the SW decode (pathname only)
     stays fragment-free. */
  const cut = u.indexOf("#");
  const body = cut < 0 ? u : u.slice(0, cut);
  const tail = cut < 0 ? "" : u.slice(cut);
  return NAV + "/" + navB64u(body) + tail;
}

type AnyRecord = Record<string, any>;

export function applyNavGuard(
  w: Record<string, unknown>,
  loc: string,
  engineOrigin: string,
  /* #108: the guarding page's site token; when present, a
     same-origin inline child realm gets its storage/cookie
     surfaces scoped to the parent's site. */
  site?: string,
): void {
  /* Absolute cross-origin http(s) destination, or null: relative,
     opaque, engine-local and already-routed values are no mint
     business (#54). */
  const destAbs = (v: string): string | null => {
    let u: URL;
    try {
      u = new NativeURL(String(v), loc);
    } catch {
      return null;
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (u.origin === engineOrigin) return null;
    return u.href;
  };
  /* The synchronous fallback every mint failure degrades to. */
  const rewire = (v: string): string => {
    const d = destAbs(v);
    return d === null ? String(v) : navEncode(d);
  };
  /* #109: a relative write to a navigation-bound attribute
     resolves against the page's own engine route, so destAbs
     returns null and the raw value reached the browser - the
     navigation then landed on the proxy origin. Re-emit through
     the #101 parent-relative marker instead: the SW decodes the
     own route and resolves the tail against its destination,
     navigations included. Excluded: engine-route-shaped paths
     (the own prefix), engine surfaces (the markers, bootstrap,
     /zlsw, /libcurl, /zl-), scheme and protocol-relative inputs,
     fragments and empty values; without a route-shaped own URL
     (an about:blank child) nothing changes. */
  let ownRoutePath: string | undefined;
  let ownNavq: string | null = null;
  try {
    const own = new NativeURL(loc);
    ownRoutePath = own.pathname;
    /* #511: a query-shape committed page carries the live zlNavh in
       its own search; the token arm re-emits through it. */
    ownNavq = navqToken(own.search);
  } catch {
    /* a realm whose loc is not a URL anchors nothing */
  }
  const navRel = makeRel(ownRoutePath, engineOrigin, ownNavq);
  /* Reads must return what the page wrote: frameworks compare href
     values, so the raw string is kept per element and attribute and
     the marker only reaches the browser. Keyed by name since #58:
     an iframe now guards src and srcdoc on the same element. */
  const raw = new WeakMap<object, Record<string, string>>();
  /* Guard transforms receive the element: the meta hook needs it for
     its http-equiv check; the srcdoc hook rewrites markup. #54
     modes: "sync" rows transform synchronously (srcdoc/meta
     markup); "swap" rows write the marker immediately and upgrade
     to the minted route when the mint lands (read-heavy hrefs must
     never be blank); "defer" rows write a blank immediately - the
     load task starts after this task - and the minted route (marker
     fallback) lands next. A newer write always wins. */
  type Mode = "sync" | "swap" | "defer";
  const mintUp = (
    el: AnyRecord,
    key: string,
    wrote: string,
    dest: string,
    write: (v: string) => void,
  ): void => {
    mintRoute(dest, true).then((route) => {
      if (raw.get(el)?.[key] !== wrote) return;
      try {
        write(route ?? navEncode(dest));
      } catch {
        /* a newer write owns the element */
      }
    });
  };
  const guardProp = (
    proto: AnyRecord,
    prop: string,
    mode: Mode,
    nav: boolean,
    xf?: (el: AnyRecord, v: string) => string,
  ): void => {
    const d = Object.getOwnPropertyDescriptor(proto, prop);
    if (!d || !d.set || !d.get) return;
    Object.defineProperty(proto, prop, {
      configurable: true,
      enumerable: true,
      get(this: AnyRecord) {
        const rw = raw.get(this)?.[prop];
        if (rw !== undefined) return rw;
        const n = d.get!.call(this);
        /* #180 (Injector phase 1): a parser-inserted anchor reads
           back as the engine route URL; offer the anchor shim's
           virtual destination first (swap rows only: the read-heavy
           hrefs). Undefined = pending or not a route: the native
           read stands. */
        if (mode === "swap") {
          const v = anchorVirtual(n);
          if (v !== undefined) return v;
        }
        return n;
      },
      set(this: AnyRecord, v: string) {
        const s = String(v);
        const m = raw.get(this);
        if (m) m[prop] = s;
        else raw.set(this, { [prop]: s });
        if (xf) {
          d.set!.call(this, xf(this, s));
          return;
        }
        const dest = destAbs(s);
        if (dest === null) {
          d.set!.call(this, nav ? navRel(s) ?? s : s);
          return;
        }
        if (mode === "defer") d.set!.call(this, "");
        else d.set!.call(this, navEncode(dest));
        mintUp(this, prop, s, dest, (r) => d.set!.call(this, r));
      },
    });
  };
  const guardAttr = (
    proto: AnyRecord,
    attr: string,
    mode: Mode,
    nav: boolean,
    xf?: (el: AnyRecord, v: string) => string,
  ): void => {
    const O = proto.setAttribute;
    if (typeof O !== "function") return;
    /* #59: DOM attribute names are case-insensitive (HREF sets
       href), so the compare lowercases; the page-truthful raw string
       is stored so property reads return what the page wrote. */
    proto.setAttribute = function (this: AnyRecord, n: string, v: string) {
      const hit = String(n).toLowerCase() === attr;
      if (!hit) return O.call(this, n, v);
      const s = String(v);
      const m = raw.get(this);
      if (m) m[attr] = s;
      else raw.set(this, { [attr]: s });
      if (xf) return O.call(this, n, xf(this, s));
      const dest = destAbs(s);
      if (dest === null) return O.call(this, n, nav ? navRel(s) ?? s : s);
      if (mode === "defer") O.call(this, n, "");
      else O.call(this, n, navEncode(dest));
      mintUp(this, attr, s, dest, (r) => O.call(this, n, r));
    };
  };
  /* A read-only prototype must not abort the remaining hooks. */
  const safe = (f: () => void) => {
    try {
      f();
    } catch {
      /* hook stays native */
    }
  };
  /* The navigate re-drive below resubmits a canceled form through a
     synthetic form: its action must be written with the PRE-hook
     setAttribute, or the defer hook on form action would blank the
     action and the POST would go to the current document (#54). */
  const FORM_PROTO = w.HTMLFormElement as AnyRecord | undefined;
  const FORM_SET = FORM_PROTO
    ? (FORM_PROTO.prototype.setAttribute as (
        this: AnyRecord,
        n: string,
        v: string,
      ) => void)
    : undefined;
  /* swap rows: hrefs are read by page code, never blanked.
     defer rows: writes that trigger loads are blanked first; the
     minted route lands before the load task. nav rows (#109):
     navigation-bound attributes whose relative writes would land
     on the proxy origin re-emit through the #101 parent-relative
     marker; link href stays raw (a subresource, the SW's own
     relative-path recovery reroutes it). */
  const table: Array<[AnyRecord | undefined, string, "swap" | "defer", boolean]> = [
    [w.HTMLAnchorElement as AnyRecord, "href", "swap", true],
    [w.HTMLAreaElement as AnyRecord, "href", "swap", true],
    [w.HTMLIFrameElement as AnyRecord, "src", "defer", true],
    [w.HTMLFormElement as AnyRecord, "action", "defer", true],
    [w.HTMLLinkElement as AnyRecord, "href", "defer", false],
  ];
  for (const [C, prop, mode, nav] of table) {
    if (!C) continue;
    const proto = C.prototype;
    safe(() => guardProp(proto, prop, mode, nav));
    safe(() => guardAttr(proto, prop, mode, nav));
  }
  /* #58: srcdoc gives the frame an inline child document that runs
     no bootstrap (about:srcdoc is not an engine destination), so
     absolute URLs inside its markup would load browser-direct from
     the child. Rewire the navigable attributes inside the markup:
     the child's initial navigations then ride the marker route,
     which the parent's SW proxies like any engine route. #116
     residual 3: unquoted values end at the first whitespace, so the
     URL inside them carries no spaces and rewrites safely; quoted
     values keep their quotes. */
  const rewireSrcdocText = (v: string): string =>
    v.replace(
      /(\s(?:href|src|action|formaction|poster|background|cite|data)\s*=\s*)("[^"]*"|'[^']*'|[^\s"'>]+)/gi,
      (_m: string, p: string, val: string) => {
        if (val.length > 1 && (val[0] === '"' || val[0] === "'"))
          return p + val[0] + rewire(val.slice(1, -1)) + val[0];
        return p + rewire(val);
      },
    );
  /* Script bodies are code, not markup: a `src = '...'` inside one is a
     JS assignment and must not be rewritten. Only the opening tag of a
     <script> carries navigable attributes. */
  const rewireSrcdoc = (v: string): string => {
    let out = "";
    let last = 0;
    for (const m of v.matchAll(/(<script\b[^>]*>)[\s\S]*?<\/script\s*>/gi)) {
      const at = m.index ?? 0;
      out += rewireSrcdocText(v.slice(last, at));
      const open = m[1];
      out += rewireSrcdocText(open) + m[0].slice(open.length);
      last = at + m[0].length;
    }
    return out + rewireSrcdocText(v.slice(last));
  };
  const IFR = w.HTMLIFrameElement as AnyRecord | undefined;
  if (IFR) {
    safe(() => guardProp(IFR.prototype, "srcdoc", "sync", false, (_el, v) => rewireSrcdoc(v)));
    safe(() => guardAttr(IFR.prototype, "srcdoc", "sync", false, (_el, v) => rewireSrcdoc(v)));
    /* #116 residual 4: a child script can run in the same task that
       created it (contentDocument.write), before the observer
       microtask lands the child guard - the navigation it commits
       is browser-direct and uncatchable. Every path into the child
       realm reads contentWindow or contentDocument first, so both
       getters install the child guard synchronously at access
       time; the shared flag keeps guardChild's own reads from
       recursing through the getters. */
    let ing = false;
    for (const prop of ["contentWindow", "contentDocument"]) {
      safe(() => {
        const d = Object.getOwnPropertyDescriptor(IFR.prototype, prop);
        if (!d || !d.get) return;
        Object.defineProperty(IFR.prototype, prop, {
          configurable: true,
          enumerable: true,
          get(this: AnyRecord) {
            if (!ing) {
              ing = true;
              try {
                guardChild(this);
              } finally {
                ing = false;
              }
            }
            return d.get!.call(this);
          },
        });
      });
    }
  }
  /* #39 residual: runtime-injected meta refresh is the one navigation
     seam left on engines without the Navigation API (Firefox has no
     window.navigation, so the cancel-and-re-drive seam never fires).
     Rewires the url token of http-equiv=refresh content values; only
     refresh metas are touched, so viewport, CSP and og:* content pass
     through byte-identical. Parser-inserted meta keeps its limit
     honestly: that markup belongs to the static rewriter. */
  const META = w.HTMLMetaElement as AnyRecord | undefined;
  if (META) {
    const rewireMeta = (el: AnyRecord, v: string): string =>
      String(el.httpEquiv ?? "").toLowerCase() === "refresh"
        ? v.replace(
            /(url\s*=\s*)(["']?)([^"']*)\2/i,
            (_m: string, p: string, q: string, u: string) => p + q + rewire(u) + q,
          )
        : v;
    safe(() => guardProp(META.prototype, "content", "sync", false, rewireMeta));
    safe(() => guardAttr(META.prototype, "content", "sync", false, rewireMeta));
  }
  /* Runtime-set SRI (#77 runtime half): the browser hashes the body
     the SW returns - the rewritten one - so a runtime integrity write
     fails the load as a network error. Swallow the write on script
     and link elements; reads stay page-truthful so feature-detecting
     code still sees its own value. innerHTML-injected markup and
     Request objects keep SRI (documented residuals). */
  const sriGuard = (C: AnyRecord | undefined): void => {
    const proto = C && C.prototype;
    if (!proto) return;
    const d = Object.getOwnPropertyDescriptor(proto, "integrity");
    if (d && d.set && d.get) {
      Object.defineProperty(proto, "integrity", {
        configurable: true,
        enumerable: true,
        get(this: AnyRecord) {
          return raw.get(this)?.["integrity"] ?? d.get!.call(this);
        },
        set(this: AnyRecord, v: string) {
          const s = String(v);
          const m = raw.get(this);
          if (m) m["integrity"] = s;
          else raw.set(this, { integrity: s });
        },
      });
    }
    const O = proto.setAttribute;
    if (typeof O !== "function") return;
    proto.setAttribute = function (this: AnyRecord, n: string, v: string) {
      if (String(n).toLowerCase() !== "integrity") return O.call(this, n, v);
      const s = String(v);
      const m = raw.get(this);
      if (m) m["integrity"] = s;
      else raw.set(this, { integrity: s });
    };
  };
  safe(() => sriGuard(w.HTMLScriptElement as AnyRecord | undefined));
  safe(() => sriGuard(w.HTMLLinkElement as AnyRecord | undefined));

  const OW = w.open;
  if (typeof OW === "function") {
    safe(() => {
      w.open = function (this: AnyRecord, u?: string | URL, t?: string, f?: string) {
        const s = u == null ? undefined : typeof u === "string" ? u : u.href;
        /* A _top/_parent open navigates the embedder's own window.
           The anchor path hands that to the embedder (#558); this
           one used to drive it natively, so a proxied page calling
           window.open(url, "_top") replaced the whole shell with a
           content-origin URL. With a live embedder the destination
           rides the same handoff; without one the native drive
           stays. The return is the window the page named. */
        if (s != null && /^_(top|parent)$/i.test(t ?? "")) {
          const d = destAbs(s);
          if (d !== null && embedPopup(w, d, () => {
            try { (OW as AnyRecord).call(this, navEncode(d), t, f); } catch { /* refused */ }
          }, true)) {
            return ((/^_top$/i.test(t ?? "") ? w.top : w.parent) as unknown) ?? null;
          }
        }
        if (!/^_(self|top|parent)$/i.test(t ?? "") &&
            embedPopup(w, s ?? "", () => (OW as AnyRecord).call(this, s == null ? u : rewire(s), t, f), false,
              t == null || t[0] === "_" ? "" : t))
            return popupFacade(w);
        if (s == null) return (OW as AnyRecord).call(this, u, t, f);
        const d = destAbs(s);
        if (!d) return (OW as AnyRecord).call(this, rewire(s), t, f);
        /* #412: the popup class opens the key-free NAV marker route
           directly, the same form the anchor popup path already
           uses. A minted keyed token ties the popup URL to the
           opener's route key: a popup context whose worker instance
           does not share that key (fresh partition, instance
           restart) cannot decode it, and an uncontrolled popup
           context passes the route through to the host's
           no-worker notice. The marker branch is prefix-independent
           and needs no key, so any controlled instance on this
           origin decodes it; the synchronous open also rides the
           activation window (#109). The plaintext target still
           never reaches a request. */
        try {
          return (OW as AnyRecord).call(this, navEncode(d), t, f);
        } catch {
          /* a window that refuses the popup stays contained */
          return null;
        }
      };
    });
  }
  /* #106: a popup-class activation - a target=_blank anchor, or any
     click the browser upgrades to a new top-level context (middle
     button, ctrl/meta/shift modifier) - fires no navigate event in
     this document: the navigation belongs to the new context, which
     has no guard yet. A raw-destination anchor (innerHTML or
     document.write markup: the property and setAttribute hooks
     never saw it) therefore opened unproxied, plaintext destination
     and all. A capture-phase click/auxclick listener sees the
     activation before any page handler relies on it and cancels
     it. #109: the popup class re-opens through the ORIGINAL
     window.open synchronously, while the activation's transient
     user activation is still live - the minted re-drive landed
     past the activation window on heavy pages, so the popup was
     blocked and the button only visibly pressed. The opaque NAV
     marker route rides this path directly (no mint); _top/_parent
     are driven through the ancestor window itself after the mint
     (engine frames are same-origin, so the ancestor's own guard
     owns the follow-up; a location write needs no activation).
     Engine-route anchors of every target already load through the
     SW scope and stay native; same-window plain clicks stay native
     too: the navigate seam owns them. */
  const AE = w.addEventListener as
    | ((t: string, fn: (e: Event) => void, c?: boolean) => void)
    | undefined;
  if (typeof AE === "function") {
    /* click and auxclick both fire for a middle activation: the
       anchor is marked so the pair drives one popup, and unmarked
       after the task (popup path) or when the drive lands. */
    const driven = new WeakSet<object>();
    const drivePopup = (ev: Event): void => {
      const e = ev as MouseEvent;
      if (e.defaultPrevented) return;
      const btn = e.button ?? 0;
      if (btn !== 0 && btn !== 1) return;
      let n = e.target as AnyRecord | null;
      while (n && String(n.tagName ?? "").toUpperCase() !== "A")
        n = (n.parentNode as AnyRecord | null) ?? null;
      if (!n) return;
      const href = String(n.href ?? "");
      if (!href) return;
      const tgt = String(n.target ?? "").toLowerCase();
      const popup =
        tgt === "_blank" || btn === 1 || e.ctrlKey || e.metaKey || e.shiftKey;
      if (!popup && tgt !== "_top" && tgt !== "_parent") return;
      if (driven.has(n)) { ev.preventDefault(); return; }
      if (popup && embedPopup(w, href, () => {
        if (typeof OW === "function") (OW as AnyRecord).call(w, rewire(href), "_blank", "noopener");
      }, false, tgt[0] === "_" ? "" : tgt)) {
        ev.preventDefault();
        driven.add(n);
        setTimeout(() => driven.delete(n));
        return;
      }
      const d = destAbs(href);
      if (d === null) return;
      /* canceled in capture phase: nothing browser-direct is ever
         requested; the mint delay is paid before the first byte of
         the replacement navigation, the same contract as the
         navigate re-drive. */
      ev.preventDefault();
      if (driven.has(n)) return;
      driven.add(n);
      if (popup) {
        /* #109: the re-open must ride the activation window, so it
           goes through the captured original open with the marker
           route (engine-local, SW-scoped), the target's popup name
           (_blank only: a modifier activation ignores the anchor's
           own target, like the native new-tab behavior) and the
           rel-derived noopener feature. No mint on this path. The
           driven mark clears on a timeout: click and auxclick of
           one middle activation dispatch inside this task, so one
           press opens one popup and a later press opens again. */
        const rel = String(n.rel ?? "");
        const keepOpener = /(^|\s)opener(\s|$)/i.test(rel);
        const feats = keepOpener ? "" : /no(open|referr)er/i.test(rel) || tgt === "_blank" ? "noopener" : "";
        const name = tgt === "_blank" ? "_blank" : "";
        if (typeof OW === "function") {
          try {
            (OW as AnyRecord).call(w, navEncode(d), name, feats);
          } catch {
            /* a window that refuses the popup stays contained */
          }
        }
        setTimeout(() => driven.delete(n));
        return;
      }
      const driveNative = (): void => {
        mintRoute(d, true).then((route) => {
          const r = route ?? navEncode(d);
          try {
            driven.delete(n);
            const tw =
              tgt === "_top"
                ? (w.top as AnyRecord | undefined)
                : tgt === "_parent"
                  ? (w.parent as AnyRecord | undefined)
                  : w;
            const l = tw && (tw.location as { href: string } | undefined);
            if (l) l.href = r;
          } catch {
            /* a closed or cross-origin window cannot be driven */
          }
        });
      };
      /* #558: in an embedded realm the top document is not this
         realm's to commit. On a split-origin embedder the top
         navigation is served by the first-party worker partition,
         which holds a different route key and no transport
         config: the minted route strands there and the host
         fallback shell renders (the Google sign-in strand). The
         embedder owns the real top: hand the destination over;
         the native drive stays the fallback for realms without
         a live embedder (standalone documents). */
      embedPopup(w, d, driveNative, true) || driveNative();
    };
    safe(() => AE.call(w, "click", drivePopup, true));
    safe(() => AE.call(w, "auxclick", drivePopup, true));
  }
  /* #58 follow-up: an inline child document (about:srcdoc,
     about:blank, a same-origin child that never fetched an engine
     document) runs no bootstrap of its own, so a runtime navigation
     inside it - a docwrite'd meta refresh, a location assignment -
     fires in the CHILD realm, where no listener or hook exists, and
     commits browser-direct. A real-URL subframe navigation is
     exactly what a browser URL-block policy evaluates, so the
     child realm gets the guard itself: applyNavGuard re-enters on
     the child window, and the child's own observer then guards
     grandchildren, recursively. The element's load event re-runs
     the hook because a srcdoc or src swap replaces the document.
     Cross-origin and sandboxed children throw on the realm probe
     and stay browser-direct on purpose (challenge hosts must stay
     native), and a realm whose bootstrap already ran (window.__ZL)
     owns its own guard. A twice-guarded realm is safe: rewire is
     idempotent on marker routes and the navigate listener honors
     defaultPrevented. */
  const guardedDocs = new WeakSet<object>();
  const loadHooked = new WeakSet<object>();
  /* #789 follow-up (live-probe finding): the write-race door relied on
     applyNavGuard re-entering each child realm to install that realm's
     own iframe getter hooks; on about:blank children the re-entry bails
     before they install, so a grandchild reached through a
     contentWindow/contentDocument read was never armed and its
     docwrite'd payload landed native (the benchmark magic frame then
     hung on top.currentResolve). armRwRealm is self-contained and
     idempotent: it patches write/writeln in subframe realms AND
     installs the child-arming getter hooks itself, so arming
     propagates arm-by-arm from any armed realm. Fail closed everywhere:
     native on any error. */
  const armRwRealm = (w0: AnyRecord, engineOrigin: string): void => {
    /* #789 gen 3: unwrap a #132 postMessage proxy before arming. The
       proxy get trap hides interface constructors (Document and
       HTMLIFrameElement read back undefined through it), but it
       forwards .document, whose defaultView is the raw child window. */
    let w = w0;
    try {
      const dv = w0.document && (w0.document as AnyRecord).defaultView;
      if (dv && dv !== w0) w = dv as AnyRecord;
    } catch {
      /* keep the passed window */
    }
    if (RW_REALMS.has(w) || RW_REALMS.has(w0)) return;
    RW_REALMS.add(w);
    RW_REALMS.add(w0);
    try {
      if (w.top !== w) {
        const D = w.Document as AnyRecord | undefined;
        const proto = D && (D.prototype as AnyRecord | undefined);
        if (proto && typeof proto.write === "function") {
          const XHR = w.XMLHttpRequest ?? XMLHttpRequest;
          /* Synchronous XHR from the armed realm: the only transport
             that works inside document.write. Returns null on any
             failure so the caller fail-closes to the original chunk. */
          const rwSync = (method: string, url: string, body: string | null): { status: number; text: string } | null => {
            try {
              const x = new XHR();
              x.open(method, url, false);
              if (body !== null) x.setRequestHeader("Content-Type", "text/plain; charset=utf-8");
              x.send(body);
              return { status: x.status, text: x.responseText };
            } catch {
              return null;
            }
          };
          const rwEsc = (s: string): string => s.replace(/<\/script/gi, "<\\/script");
          const rwScript = (m: string, attrs: string, body: string): string => {
            const srcM = RW_SRC_RE.exec(attrs);
            const src = srcM ? String(srcM[1] ?? srcM[2] ?? srcM[3] ?? "") : "";
            if (src) {
              /* blob:/data: srcs never fire a fetch event, so the SW cannot
                 rewrite them: read the body here and substitute an inline
                 script carrying the /zl-rw/ answer. http(s) and other srcs
                 stay native (the SW already routes their fetches). */
              if (!/^blob:|^data:/i.test(src)) return m;
              const got = rwSync("GET", src, null);
              if (!got || got.status !== 200) return m;
              const post = rwSync("POST", engineOrigin + "/zl-rw/", got.text);
              if (!post || post.status !== 200) return m;
              return "<script>" + rwEsc(post.text) + "</script>";
            }
            /* Inline body: module and non-JS types stay native. */
            const typeM = RW_TYPE_RE.exec(attrs);
            const type = typeM ? String(typeM[1] ?? typeM[2] ?? typeM[3] ?? "") : "";
            if (type && !/javascript/i.test(type)) return m;
            const post = rwSync("POST", engineOrigin + "/zl-rw/", body);
            if (!post || post.status !== 200) return m;
            return "<script" + attrs + ">" + rwEsc(post.text) + "</script>";
          };
          const rwChunk = (chunk: string): string => {
            try {
              return chunk.replace(RW_SCRIPT_RE, (m, attrs, body) => rwScript(m, String(attrs), String(body)));
            } catch {
              return chunk;
            }
          };
          const wrap = (orig: (...args: string[]) => void) => function (this: unknown, ...args: string[]) {
            let pre = "";
            if (!RW_PRELUDE_DONE.has(w)) {
              RW_PRELUDE_DONE.add(w);
              pre = RW_PRELUDE;
            }
            return orig.call(this, pre + rwChunk(args.join("")));
          };
          proto.write = wrap(proto.write);
          if (typeof proto.writeln === "function") proto.writeln = wrap(proto.writeln);
        }
      }
    } catch {
      /* fail closed: the realm keeps native write */
    }
    /* Child-arming getter hooks: any contentWindow/contentDocument read
       on an iframe of this realm arms the child realm synchronously, so
       a same-task docwrite into the child still hits the hook. The
       __zlRwArm flag keeps this from stacking over navguard's own
       write-race getter hooks (or over itself). */
    try {
      const IFR = w.HTMLIFrameElement as AnyRecord | undefined;
      if (IFR) {
        let ing = false;
        for (const prop of ["contentWindow", "contentDocument"]) {
          const d = Object.getOwnPropertyDescriptor(IFR.prototype, prop);
          if (!d || !d.get || (d.get as AnyRecord).__zlRwArm) continue;
          const orig = d.get;
          const ng = function (this: AnyRecord) {
            const r = orig.call(this);
            if (!ing) {
              ing = true;
              try {
                /* #789 gen 3: prefer the raw child window via
                   contentDocument.defaultView; the #132 postMessage
                   shim contentWindow proxy hides interface
                   constructors, so arming through it threw before
                   the write hook landed. */
                const cw = this.contentDocument?.defaultView ?? this.contentWindow;
                if (cw) armRwRealm(cw as AnyRecord, engineOrigin);
              } catch {
                /* cross-origin child: nothing to arm */
              } finally {
                ing = false;
              }
            }
            return r;
          };
          (ng as AnyRecord).__zlRwArm = true;
          Object.defineProperty(IFR.prototype, prop, {
            configurable: true,
            enumerable: true,
            get: ng,
          });
        }
      }
    } catch {
      /* the getter hooks stay native; guardChild still arms on add/load */
    }
  };
  const guardChild = (el: AnyRecord): void => {
    if (typeof el.addEventListener !== "function") return;
    if (!loadHooked.has(el)) {
      loadHooked.add(el);
      try {
        el.addEventListener("load", () => guardChild(el));
      } catch {
        /* an element that refuses listeners keeps its native load */
      }
    }
    /* #789: arm the docwrite sentinel hook in the child realm up front,
       even if the full applyNavGuard re-entry below bails early
       (observed live on about:blank children), so the write hook and
       the child-arming getter hooks still land. Idempotent. */
    try {
      /* #789 gen 3: arm through the raw window, contentDocument
         defaultView first; el.contentWindow may be the #132
         postMessage proxy. */
      const cw = (el.contentDocument?.defaultView ?? el.contentWindow) as AnyRecord | undefined;
      if (cw) armRwRealm(cw, engineOrigin);
    } catch {
      /* cross-origin child: nothing to arm */
    }
    const win = el.contentWindow as AnyRecord | undefined;
    let doc: AnyRecord | undefined;
    try {
      doc = el.contentDocument as AnyRecord | undefined;
    } catch {
      return;
    }
    if (!win || !doc || guardedDocs.has(doc)) return;
    try {
      if (win.__ZL) return;
    } catch {
      return; /* cross-origin window: any property access throws */
    }
    guardedDocs.add(doc);
    try {
      applyNavGuard(win, String(doc.baseURI ?? loc), engineOrigin);
      /* #101: the child realm gets the reemit patch too, anchored to
         the guarding page's engine route path, so its root-relative
         fetch/XHR/beacon inputs re-emit as parent-relative marker
         routes instead of escaping to the proxy origin. A realm
         guarded from an about:blank parent passes no path: its own
         loc is not a route, so the grandchild keeps the honest
         native degrade. */
      let routePath: string | undefined;
      let parentNavq: string | null = null;
      try {
        /* the pathname carries no validation of its own: relRoute's
           engine-prefix check rejects non-route pages (an
           about:blank parent), an empty path anchors nothing. */
        const pu = new NativeURL(loc);
        routePath = pu.pathname;
        /* #511: a query-shape committed parent passes its live
           zlNavh down with the route path. */
        parentNavq = navqToken(pu.search);
      } catch {
        /* not a URL: no parent route to anchor to */
      }
      applyReemit(win, routePath, parentNavq);
      /* #131: the guarded child realm also gets the sender-side
         identity repair, so its parent.postMessage calls deliver
         with its own window as ev.source. */
      applySenderShim(win);
      /* #108: a same-origin inline child (about:blank, about:srcdoc)
         inherits the proxy origin, so its native document.cookie,
         cookieStore and localStorage are the real engine-origin
         surfaces: left native, a child write lands in the real
         proxy-origin jar. The guarding page's site token scopes the
         child's surfaces exactly like its own (the cookie channel
         rides the parent's controller, so child writes stay in the
         parent's virtual jar). A guard without a site (an
         unrewritten parent) keeps the native degrade. */
      if (site) {
        const CP = "zl:" + site + ":";
        const cst = applyStorage(win, CP);
        applyIsolation(win, CP, cst);
        applyCookie(site, (doc as unknown) as Document);
      }
    } catch {
      /* a realm that refuses hooks stays native */
    }
  };
  /* #39: the Navigation API is the one seam the LegacyUnforgeable
     location sinks ever had. The navigate event fires in this
     document for every cross-document navigation it initiates -
     location.href/assign/replace, anchor and form activations,
     runtime-injected meta refresh - and is cancelable for
     push/replace/reload types (never traverse; browser-UI
     navigations do not fire it here). Cancel the real-origin
     navigation and re-drive through the marker so the browser
     stays inside the SW scope. A canceled form POST is resubmitted
     with its entries - urlencoded only, multipart degrades - rather
     than silently becoming a GET. */
  const nav = w.navigation as
    | { addEventListener(t: string, fn: (e: unknown) => void): void }
    | undefined;
  if (nav && typeof nav.addEventListener === "function") {
    safe(() =>
      nav.addEventListener("navigate", (e) => {
        const ev = e as {
          cancelable?: boolean;
          defaultPrevented?: boolean;
          destination?: { url?: string; sameDocument?: boolean };
          formData?: FormData | null;
          preventDefault(): void;
        };
        if (!ev.cancelable || ev.destination?.sameDocument) return;
        /* a second listener in a twice-guarded realm must not
           cancel-and-re-drive a navigation the first already did */
        if (ev.defaultPrevented) return;
        const dest = destAbs(String(ev.destination?.url ?? ""));
        if (dest === null) return;
        ev.preventDefault();
        /* #54: re-drive through the minted route (marker fallback);
           the cancel already happened, so the mint delay is paid
           before the first byte of the navigation. */
        mintRoute(dest, true).then((route) => {
          const target = route ?? navEncode(dest);
          if (!ev.formData) {
            (w.location as { href: string }).href = target;
            return;
          }
          const f = (w.document as Document).createElement("form") as HTMLFormElement;
          f.method = "POST";
          /* the synthetic form's action goes through the PRE-hook
             setAttribute: the defer hook on form action would blank
             the action and the POST would go to the current
             document (#54). */
          if (FORM_SET) FORM_SET.call(f, "action", target);
          else f.action = target;
          f.style.display = "none";
          /* HTMLFormElement has no field-append: the previous
             f.append(k, v) resolved to Element.append, which injects
             text nodes instead of entries (CI tsc caught it, TS2345).
             Hidden inputs carry the urlencoded entries; File values
             degrade to their name, as the header comment admits. */
          for (const [k, v] of (ev.formData as FormData).entries()) {
            const i = (w.document as Document).createElement("input") as HTMLInputElement;
            i.type = "hidden";
            i.name = k;
            i.value = typeof v === "string" ? v : v.name;
            f.appendChild(i);
          }
          (w.document as Document).body.appendChild(f);
          f.submit();
          f.remove();
        });
      }),
    );
  }
  /* A form whose action was set through a bypassing path can still be
     submitted programmatically: rewrite the action attribute in place
     first (the marker stores like any engine route). */
  const F = w.HTMLFormElement as AnyRecord;
  if (F) {
    for (const m of ["submit", "requestSubmit"]) {
      const O = F.prototype[m];
      if (typeof O !== "function") continue;
      safe(() => {
        F.prototype[m] = function (this: AnyRecord) {
          const a = String(this.action);
          const r = rewire(a);
          if (r !== a) this.setAttribute("action", r);
          return O.apply(this, arguments);
        };
      });
    }
  }
  /* #32/#35: document.referrer of the proxied frame is the embedder
     URL (the browser stamps it from the embed navigation), so it
     carries the plaintext ?url= destination onto a page surface - the
     browser E2E caught it. Override the DOM surface; the wire Referer
     for subresources is re-stamped by the engine from the real
     destination, so referrer-based fallbacks upstream keep working.
     #714 B3: an embedded virtual frame still reports the embedder's
     VIRTUAL origin (origin-only form, as a real browser stamps under
     the default strict-origin-when-cross-origin policy) instead of "";
     a top virtual frame keeps "" like a direct navigation. The value
     comes from the parent realm's worker-recovered __zlVO marker -
     never from the engine URL, so no ?url= plaintext can leak.
     A sealed document stays native (safe). */
  const D = w.document as Document | undefined;
  if (D) safe(() => Object.defineProperty(D, "referrer", {
    configurable: true,
    get: () => {
      try {
        if (w.parent !== w) {
          const pvo = (w.parent as unknown as AnyRecord).__zlVO;
          if (typeof pvo === "string" && pvo) return pvo + "/";
        }
      } catch { /* cross-realm parent: fall through to empty */ }
      return "";
    },
  }));
  /* Parser-inserted iframe/frame src (innerHTML, document.write):
     neither hook above ran, so a src naming a real origin would load
     the child frame DIRECTLY - outside the engine, invisible to the
     navigate seam (the child has no bootstrap yet). A document-wide
     MutationObserver rewires it to the marker before the browser's
     queued iframe load task starts: an observer callback is a
     microtask, the load is a task, so the child never receives the
     plaintext address. Added subtrees are scanned whole (innerHTML
     adds one root, not one record per frame). #116 residual 2:
     shadow roots created after this guard join through the
     attachShadow hook below; roots older than the guard keep
     their native frame loads (documented at the hook). */
  const MO = w.MutationObserver as
    | (new (cb: (muts: Array<{ type: string; addedNodes: ArrayLike<AnyRecord> }>) => void) => {
        observe(t: AnyRecord, o: AnyRecord): void;
      })
    | undefined;
  if (D && MO && D.documentElement) {
    const rewired = (el: AnyRecord): void => {
      const tag = String(el.tagName ?? "").toUpperCase();
      if (tag !== "IFRAME" && tag !== "FRAME") return;
      const attr = (n: string, xf: (s: string) => string): void => {
        const s = typeof el.getAttribute === "function" ? el.getAttribute(n) : null;
        if (typeof s !== "string" || !s) return;
        const r = xf(s);
        if (r !== s && typeof el.setAttribute === "function") el.setAttribute(n, r);
      };
      /* #54: a parser-inserted cross-origin src is blanked inside
         the observer microtask (the load task starts after it) and
         the minted route lands next; the marker stays the fallback,
         and a newer src write cancels the upgrade. */
      {
        const s0 = typeof el.getAttribute === "function" ? el.getAttribute("src") : null;
        if (typeof s0 === "string" && s0 && typeof el.setAttribute === "function") {
          const d = destAbs(s0);
          if (d !== null) {
            el.setAttribute("src", "");
            mintRoute(d, true).then((route) => {
              try {
                if (el.getAttribute("src") === "") el.setAttribute("src", route ?? navEncode(d));
              } catch {
                /* the frame left the DOM */
              }
            });
          }
        }
      }
      /* #58: a parser-inserted srcdoc child document runs no
         bootstrap either; its markup rides the same observer. */
      if (tag === "IFRAME") attr("srcdoc", rewireSrcdoc);
      /* every frame the observer reaches gets its child realm
         guarded: the child runs no bootstrap of its own. */
      guardChild(el);
    };
    const scan = (n: AnyRecord): void => {
      if (!n || n.nodeType !== 1) return;
      rewired(n);
      if (typeof n.querySelectorAll === "function") {
        const frames = n.querySelectorAll("iframe,frame") as ArrayLike<AnyRecord>;
        for (let i = 0; i < frames.length; i++) rewired(frames[i]);
      }
    };
    let obs: { observe(t: AnyRecord, o: AnyRecord): void } | null = null;
    safe(() => {
      obs = new MO((muts) => {
        for (const m of muts) {
          if (m.type !== "childList") continue;
          for (let i = 0; i < m.addedNodes.length; i++) scan(m.addedNodes[i]);
        }
      });
      obs.observe(D.documentElement as unknown as AnyRecord, { childList: true, subtree: true });
    });
    /* #116 residual 2: frames inside a shadow root escape a
       document-wide observer, so parser-inserted shadow frames
       loaded browser-direct. Hook attachShadow: every created root
       is observed with the same contract (rewire + child guard)
       by this guard's own observer. The __zlShadow flag keeps a
       twice-guarded realm from stacking a second hook over the
       first. */
    const ES = w.Element as AnyRecord | undefined;
    const OAS = ES && ES.prototype && ES.prototype.attachShadow;
    if (typeof OAS === "function" && !(OAS as AnyRecord).__zlShadow) {
      safe(() => {
        (ES as AnyRecord).prototype.attachShadow = function (this: AnyRecord, init: AnyRecord) {
          const root = OAS.call(this, init);
          if (root) obs?.observe(root, { childList: true, subtree: true });
          return root;
        };
        ((ES as AnyRecord).prototype.attachShadow as AnyRecord).__zlShadow = true;
      });
    }
    /* Frames already in the DOM when this realm is guarded (a child
       realm guarded on load): the observer only sees later
       additions, so give the present ones their realm guard. */
    if (typeof D.querySelectorAll === "function") {
      const frames = D.querySelectorAll("iframe,frame") as ArrayLike<AnyRecord>;
      for (let i = 0; i < frames.length; i++) guardChild(frames[i]);
    }
    /* #536: pre-existing OPEN shadow roots. The attachShadow hook
       above only covers roots created after the guard installed, so
       a root built before it (bootstrap racing first content, or a
       child realm guarded on load) kept native frame loads. Sweep
       the light DOM once for hosts with a visible .shadowRoot -
       exactly the OPEN roots; a CLOSED mode root returns null from
       .shadowRoot and is invisible to page script by browser rule,
       which stays the documented boundary, not a sweep target.
       Every discovered root joins the same observer contract as a
       hook-created root and gets the same frame pass. Bounded: a
       hostile or pathological document cannot turn the sweep into
       an unbounded walk - at most SWEEP_MAX_ELEMENTS elements are
       examined per realm and at most SWEEP_MAX_ROOTS roots join
       the guard (first-come; the rest keep native loads, same
       residual as before, now for an explicitly enumerated cap). */
    if (typeof D.querySelectorAll === "function") {
      let elsLeft = SWEEP_MAX_ELEMENTS;
      let rootsLeft = SWEEP_MAX_ROOTS;
      const seen = new Set<AnyRecord>();
      const sweepRoot = (root: AnyRecord): void => {
        if (typeof root.querySelectorAll !== "function") return;
        const frames = root.querySelectorAll("iframe,frame") as ArrayLike<AnyRecord>;
        for (let i = 0; i < frames.length; i++) rewired(frames[i]);
        const all = root.querySelectorAll("*") as ArrayLike<AnyRecord>;
        for (let i = 0; i < all.length; i++) {
          if (elsLeft <= 0 || rootsLeft <= 0) return;
          elsLeft--;
          const inner = all[i].shadowRoot;
          if (!inner || typeof inner !== "object" || seen.has(inner)) continue;
          seen.add(inner);
          rootsLeft--;
          safe(() => obs?.observe(inner, { childList: true, subtree: true }));
          sweepRoot(inner);
        }
      };
      try {
        const all = D.querySelectorAll("*") as ArrayLike<AnyRecord>;
        for (let i = 0; i < all.length; i++) {
          if (elsLeft <= 0 || rootsLeft <= 0) break;
          elsLeft--;
          const root = all[i].shadowRoot;
          if (!root || typeof root !== "object" || seen.has(root)) continue;
          seen.add(root);
          rootsLeft--;
          safe(() => obs?.observe(root, { childList: true, subtree: true }));
          sweepRoot(root);
        }
      } catch {
        /* a hostile querySelectorAll never breaks the guard */
      }
    }
  }
  /* WebRTC connects directly; presence would be a fake feature.
     #544: the webkit- prefixed legacy alias is a second live
     constructor on real Chromium windows (verified in headless
     Chromium), so deleting only the unprefixed name left a full
     ICE escape around the engine. */
  /* #789: docwrite sentinel hook - arm this realm via armRwRealm, which
     patches write/writeln (subframe realms) and installs the
     contentWindow/contentDocument getter hooks that arm every child
     realm reached by a read, so the chain propagates arm-by-arm even
     where an applyNavGuard re-entry bails early. */
  safe(() => armRwRealm(w as unknown as AnyRecord, engineOrigin));
  delete w.RTCPeerConnection;
  delete w.webkitRTCPeerConnection;
}
