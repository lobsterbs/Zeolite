/* Xylene #299: stray top-level loads of bare content paths. A proxied
   page can break out into a popup or a fresh top-level context aimed
   straight at a plain engine-origin path (the MSAL authorize URL is
   built from the real window.location.origin), and a noopener popup
   carries no client fields and no referrer, so none of the engine's
   attribution arms (client context, referrer, realm) can name a home
   for the path. Without a guard the SPA fallback then serves the host
   shell AT the content URL and the user rests top-level on it. The
   guard recaptures the destination as an in-app tab (the #416 zlescape
   channel, reconstructed against the live window home) and folds this
   window to the shell root with one same-origin 302, so the user never
   rests top-level on a content URL unless they navigated there
   themselves. Wired in sw.ts ahead of handleFetch; requests the engine
   can attribute (the #511 context arm, the proxied-client registry,
   the navstore arm, the referrer arm) keep their existing ladder
   behavior, and every engine-owned surface (nav markers, the /zlsw
   mount, the /zl-* routes, the active route prefix with any tail) is
   excluded so engine routes and error pages answer normally. One hole
   closed 2026-12-02 (operator rule, Xylene #299 follow-up): a pane
   assigning top.location to a bare content path navigates the
   EXISTING shell window, so a decodable referrer alone must not
   exempt it - only a navigation that creates a NEW client (a popup
   window) may use the referrer arm. The fold target is the shell
   root, or the embedder origin root when a split-origin shell
   registered itself (zl:embedderOrigin), so a recaptured window
   never rests top-level on the engine/content origin. Pure
   predicates are exported so the regression check can pin every
   exclusion. */

import { currentPrefix, isEngineAsset, legacyRouteShaped, NAVH, queryHandleToken, referrerDest } from "./codec";
import { NAV, NAVP } from "./bootstrap/navguard";
import { CS_ROUTE, EXT_ROUTE } from "./extensions/serve";
import { isProxiedClientId } from "./cpgate";
import { DIAG } from "./diag";
import { raceBoot } from "./lifecycle";
import { navGetSync } from "./navstore";
import { netLogPush } from "./netlog";
import { classifyRtype, reqDest } from "./request";
import { getEmbedderOrigin, VCTX } from "./swstate";
import { contextOf, unambiguousWindowContext } from "./vctx";

declare const self: ServiceWorkerGlobalScope;

const STRAY_LOOKUP_BUDGET_MS = 1_500;

/** True when the path belongs to an engine-owned surface and must
    never be recaptured: the nav-guard markers (/__zl_* covers NAV,
    NAVH, NAVP), the /zlsw mount (navset, register, devtools), the
    /zl-* extension/content-script routes, libcurl assets, the
    rewriter glue scripts, the active route prefix with ANY tail (a
    malformed route tail like /j/@@ must reach the fail-closed route
    handler, not this guard), and the reserved legacy "zl" segment.
    Mirrors navExcluded's path rules minus its page-realm-only
    scheme/protocol-relative arms, which cannot apply to an already
    absolute request pathname. */
function engineOwnedPath(pathname: string): boolean {
  /* nav-guard markers: NAV, NAVH, NAVP, plus every other /__zl_* surface */
  if (pathname === NAV || pathname.startsWith(NAV + "/")) return true;
  if (pathname === NAVH || pathname.startsWith(NAVH + "/")) return true;
  if (pathname === NAVP || pathname.startsWith(NAVP + "/")) return true;
  if (pathname.startsWith("/__zl_")) return true;
  /* the /zlsw mount: navset, register, devtools */
  if (pathname.startsWith("/zlsw")) return true;
  /* extension and content-script routes */
  if (pathname.startsWith(EXT_ROUTE) || pathname.startsWith(CS_ROUTE)) return true;
  if (pathname.startsWith("/libcurl")) return true;
  if (
    pathname === "/bootstrap.js" ||
    pathname === "/evalrw.js" ||
    pathname === "/rewriter_wasm.js" ||
    pathname === "/rewriter_wasm_bg.wasm"
  ) return true;
  const prefix = currentPrefix();
  if (prefix !== "/" && pathname.startsWith(prefix)) return true;
  if ((pathname.split("/")[1] ?? "") === "zl") return true;
  return false;
}

/** True when a request is a GET top-level document navigation to a
    same-origin bare path that is not the shell root or an engine
    surface. Pure so tests can pin every exclusion. */
export function isStrayTopLevelLoad(
  method: string,
  mode: string,
  destination: string,
  pathname: string,
  search: string,
  scopeRoot: string,
): boolean {
  if (method !== "GET") return false;
  if (mode !== "navigate") return false;
  if (destination !== "document") return false;
  if (pathname === scopeRoot || pathname === "/index.html" || pathname === "/guest-host.html") return false;
  if (queryHandleToken(search) !== null) return false;
  if (legacyRouteShaped(pathname)) return false;
  if (isEngineAsset(pathname)) return false;
  if (engineOwnedPath(pathname)) return false;
  return true;
}

/** True when the engine's own attribution arms can name a home for
    this request: the target client's virtual context (a proxied
    window navigating itself), the cookie-transport proxied-client
    registry, or - only for a navigation that CREATES a new client
    (a popup window) - a decodable engine-route referrer. Those
    requests keep the ordinary #511/#33 ladder inside handleFetch.
    A navigation of an EXISTING window the engine does not know as
    proxied is the embedder shell itself, and it is never attributed:
    a pane assigning top.location to a bare content path (the MSAL
    authorize breakout) must not commit the shell top-level onto a
    content URL. */
export function strayTopLevelAttributed(e: FetchEvent, url: URL): boolean {
  const cid = e.clientId;
  if (cid && (contextOf(VCTX, cid)?.currentUrl || isProxiedClientId(cid))) return true;
  /* navstore arm: a pushed clean URL (a stored nav handle minted for
     a committed proxied navigation) carries a record under the global
     path key, so a deep-link load or reload of it restores its tab
     instead of being recaptured - even when the navigating window is
     the shell itself. Only engine-minted paths ever have records. */
  if (navGetSync(cid || e.resultingClientId || "", url)) return true;
  const createsClient = !!e.resultingClientId && e.resultingClientId !== cid;
  if (cid && !createsClient) return false;
  if (e.request.referrer && referrerDest(e.request.referrer, url.pathname + url.search)) return true;
  return false;
}

/** The sync gate wired ahead of handleFetch in sw.ts: a stray
    top-level load is recaptured only when it is a bare-path document
    navigation the engine cannot attribute. */
export function shouldRecaptureStrayTopLevel(e: FetchEvent): boolean {
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return false;
  const scopeRoot = new URL(self.registration.scope).pathname;
  if (!isStrayTopLevelLoad(e.request.method, e.request.mode, e.request.destination, url.pathname, url.search, scopeRoot)) return false;
  if (strayTopLevelAttributed(e, url)) return false;
  return true;
}

/** Reconstruct the real destination the page aimed at: the unambiguous
    live window home (a single proxied tab names the origin the page
    built the URL against), else the raw engine URL - the pane realm
    arms re-resolve that shape when it reopens as a tab. */
function strayRecoverBase(url: URL): string | null {
  const wctx = unambiguousWindowContext(VCTX);
  if (wctx && wctx.currentUrl) return wctx.currentUrl;
  return null;
}

/** The recapture response: post the destination to the shell window
    (zlescape, the #416 channel) and fold this window with one 302 to
    the shell root, or to the embedder origin root when a split-origin
    shell registered itself. */
export async function recaptureStrayTopLevel(e: FetchEvent): Promise<Response> {
  const url = new URL(e.request.url);
  const scopeRoot = new URL(self.registration.scope).pathname;
  const stid = DIAG.trace(e.resultingClientId || e.clientId);
  let strayDest = url.href;
  const base = strayRecoverBase(url);
  if (base) {
    try {
      const d = new URL(url.pathname + url.search, base).href;
      if (/^https?:$/i.test(new URL(d).protocol)) strayDest = d;
    } catch {
      /* keep the raw engine URL */
    }
  }
  /* Find the shell window: the replaced client when there is one,
     else any live top-level window parked on the shell root. */
  let shellWin = null as null | Awaited<ReturnType<typeof self.clients.get>>;
  const replacesRaw = (e as FetchEvent & { replacesClientId?: string }).replacesClientId;
  const isShellUrl = (raw: string): boolean => {
    try {
      const cu = new URL(raw, self.location.origin);
      return cu.origin === self.location.origin && (cu.pathname === scopeRoot || cu.pathname === "/index.html");
    } catch {
      return false;
    }
  };
  if (typeof replacesRaw === "string" && replacesRaw !== "") {
    try {
      const c = await raceBoot(self.clients.get(replacesRaw), "stray shell lookup", STRAY_LOOKUP_BUDGET_MS);
      if (c && c.type === "window" && c.url && isShellUrl(c.url)) shellWin = c;
    } catch {
      /* clients.get failed: fall through to the scan */
    }
  }
  if (!shellWin) {
    try {
      const wins = await raceBoot(self.clients.matchAll({ includeUncontrolled: true, type: "window" }), "stray shell scan", STRAY_LOOKUP_BUDGET_MS);
      for (const c of wins ?? []) {
        if (c.type === "window" && c.url && isShellUrl(c.url)) {
          shellWin = c;
          break;
        }
      }
    } catch {
      /* no shell window reachable */
    }
  }
  /* Fold target: with a registered embedder (the split-origin shell,
     zl:embedderOrigin) the window folds to the SHELL origin root with
     one 302, so the user never rests top-level on the engine/content
     origin (operator rule). Standalone (no embedder registered) keeps
     the same-origin scope root. A cross-origin Location on a
     top-level navigation is followed by the browser natively; it is
     not a site-driven redirect. */
  let foldTarget = scopeRoot;
  const emb = getEmbedderOrigin();
  if (emb) {
    try {
      const eo = new URL(emb);
      if (eo.origin !== self.location.origin) foldTarget = new URL(scopeRoot, eo).href;
    } catch {
      /* keep the scope root */
    }
  }
  netLogPush({
    method: e.request.method,
    traceId: stid,
    path: url.pathname + url.search,
    dest: strayDest,
    status: 302,
    rtype: classifyRtype(reqDest(e.request), ""),
    ms: 0,
    bytes: 0,
    verdict: "escape: stray top-level content URL recaptured, folded to the shell root (Xylene #299)",
    transport: "engine",
    detail: { internalUrl: foldTarget, ttfb: 0 },
  });
  DIAG.emit({
    traceId: stid,
    requestId: stid,
    category: "SERVICE_WORKER",
    severity: "info",
    stage: "REQUEST_INTERCEPTED",
    message: "stray top-level content URL recaptured as a tab and folded to the shell root (Xylene #299)",
    url: strayDest,
  });
  if (shellWin) shellWin.postMessage({ lb: "zlescape", data: { dest: strayDest } });
  return new Response(null, { status: 302, headers: { location: foldTarget } });
}

