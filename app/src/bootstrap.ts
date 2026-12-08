/* Zeolite runtime bootstrap, injected by the rewriter right after <head>
   opens. Behavior patches only: storage scoping/virtualization, cookies, the
   worker port relay, WebSocket routing, the serviceWorker shim, the
   navigation guard (#28), the find loader (#29), the postMessage sender
   repair (#128/#130/#131/#132), the virtual-origin marker + message-event
   filter (#130), the cross-site channel isolation (#37), the embedder
   URL/title sync (#107 phase 2), the anchor read virtualization (#180
   Injector phase 1), and the URL parse seam (#510: data-island route literals
   parse to the decoded destination). URL-level fetch/XHR need no patch: pages
   navigate engine-local paths the SW intercepts.
   Source modules under ./bootstrap bundle into one synchronous artifact
   (patches must exist before page scripts run); the CI size gate covers the
   built artifact. Budget: under 58368 bytes minified; raises are decided with
   each feature, never creep. Old ledger: 6.5 #28 nav guard, 8 #35 single
   file, 10 #37 isolation, 11 #28 iframe observer, 12 #58/#59 srcdoc +
   setAttribute, 16 #54 page-realm mint client, 18 #54 worker hook, 19
   #106/#108 child isolation + popup guard, 20 #109 popup sync-open, 21 #121
   engineUpdate notice, 22.5 #128/#129 postMessage repair, 23 #130 vorigin
   marker + filter, 24 #132 contentWindow sender half + virtual-origin parity
   drop, 26.5 #236 virtual location. Recent raises: 27648 #236, 30400
   engine-adapter wave, 31744 #107 phase 2, 33792 #180 anchor read, 39680 #477
   wave 3, 40704 #510 URL parse seam, 56320 #726 residual wave, 58368 #708
   script-text seam. The full raise ledger lives in .github/workflows/ci.yml.
   Page-global contract (#32): window.__ZL = { site: "<opaque>" }, a per-site
   identity computed from the real destination, which never reaches the page.
   Absent, the identity falls back to hashing document.baseURI.
 */

import { fnv1a, hideInitMark, pageOrigin } from "./bootstrap/siteid";
import { applyStorage } from "./bootstrap/storage";
import { applyPageErrors } from "./bootstrap/pageerr";
import { applyIsolation } from "./bootstrap/isolation";
import { applyCookie } from "./bootstrap/cookie";
import { applyRelay } from "./bootstrap/relay";
import { applyWs } from "./bootstrap/ws";
import { applyReemit, routeAnchor } from "./bootstrap/mint";
import { applyNavGuard, navqToken } from "./bootstrap/navguard";
import { applyFindLoad } from "./bootstrap/findload";
import { applyUpdateNotice } from "./bootstrap/update";
import { applyPostMessage } from "./bootstrap/postmsg";
import { applyVirtualOrigin } from "./bootstrap/vorigin";
import { applyVloc } from "./bootstrap/vloc";
import { applyLocMap } from "./bootstrap/locmap";
import { applyEvalShim } from "./bootstrap/evalshim";
import { applySCTextShim } from "./bootstrap/sctextshim";
import { applyEmbedSync } from "./bootstrap/embedsync";
import { applyAnchorShim, applyUrlShim } from "./bootstrap/anchorshim";
import { runShim } from "./bootstrap/apply";

const w = window as unknown as Record<string, unknown>;
const loc = w.location as Location;
const ZL = (w.__ZL as { site?: string; vpath?: string; locationOrigin?: "virtual"; evalShim?: "on"; evalProxy?: "on"; queryRoutes?: "on"; evalShimRenamer?: "on"; evalRewrite?: "on"; evalSentinel?: "on"; ancPath?: string; rawFrame?: "on" } | undefined) ?? {};
/* #812: the init mark must not appear in window enumeration. */
hideInitMark(w);
const site = ZL.site || fnv1a(pageOrigin(document.baseURI) || "unknown");

/* "zl:" + opaque per-site token + ":": same scoping as before #32,
   now derived from the engine-computed token instead of a page-held
   real origin. */
const P = "zl:" + site + ":";

/* #825: every shim installs independently - one throw skips that shim
   (recorded as a DIAG row via zl:shimError) instead of aborting the
   rest and leaving a half-shimmed page. */
runShim("pageErrors", applyPageErrors, window);
const st = runShim("storage", applyStorage, w, P) as ReturnType<typeof applyStorage>;
runShim("cookie", applyCookie, site);
runShim("relay", applyRelay, w, site, loc.href);
runShim("ws", applyWs, w);
/* #157/#511: anchor the re-emit patch to the page's own engine route, so
   root-relative fetch/XHR/beacon inputs re-emit through the parent
   marker instead of escaping to the proxy origin root; a query-shape
   committed page passes its live zlNavh for the token arm. */
runShim("reemit", applyReemit, w, routeAnchor(loc.href), navqToken(loc.search));
runShim("isolation", applyIsolation, w, P, st);
runShim("navguard", applyNavGuard, w, loc.href, loc.origin, site);
/* #180: virtualize parser-inserted anchor reads (the property
   getter and getAttribute) once the guard keeps page-written reads
   page-truthful; the install order matters because the shim's
   getter seam is called from inside the guard. */
runShim("anchor", applyAnchorShim, w);
/* #510: the URL parse seam - a page parsing an engine-minted route
   string (a hydration data island literal) reads the decoded
   virtual destination, the anchorshim race on a miss; engine
   internals keep the captured NativeURL. */
runShim("url", applyUrlShim, w);
runShim("findload", applyFindLoad, w);
/* #121: notice (console note + window CustomEvent, never a
   reload) when the worker broadcasts zl:engineUpdate; a stale page
   keeps its old rewritten DOM until the user reloads it. */
runShim("update", applyUpdateNotice, w);
/* #128: same-site frame messaging repair (virtual targetOrigin);
   raw-frame mode hands out real cross-frame objects instead. */
runShim("postmsg", applyPostMessage, w, ZL.rawFrame === "on");
/* #130: virtual-origin marker + message-event origin filter. */
runShim("vorigin", applyVirtualOrigin, w);
/* #236: the virtual location the #235 renames read; pathname-
   routed SPAs see their real path without a document reload. */
runShim("vloc", applyVloc, w, ZL.vpath, ZL.locationOrigin, ZL.queryRoutes === "on");
/* #714: Chromium injects three chrome.* members only for the real
   accounts origin (the sync-encryption bridge), so a virtualized page
   reads three fewer keys off window.chrome than a direct load. No
   rename reaches this: it is a property read on a native object.
   BotGuard samples window.chrome, so synthesize the trio as inert
   callbacks when the origin is virtualized and the members are
   absent. A host that seals window.chrome keeps the native shape. */
runShim("chrome", () => {
  if (ZL.locationOrigin === "virtual") {
  const ch = (w as { chrome?: Record<string, unknown> }).chrome;
  if (ch && typeof ch === "object") {
    for (const k of [
      "setSyncEncryptionKeys",
      "setClientEncryptionKeys",
      "addTrustedSyncEncryptionRecoveryMethod",
    ]) {
      if (typeof ch[k] === "function") continue;
      try {
        Object.defineProperty(ch, k, {
          configurable: true,
          enumerable: true,
          writable: true,
          value: function (): void {},
        });
      } catch {
        /* sealed chrome object: keep the native key set */
      }
    }
  }
  }
});
/* #726 residual wave: the Object.prototype dispatch for alias-receiver
   location reads (the globals pass re-targets them; locmap resolves
   this realm's window/document to the virtual view, every other
   receiver keeps its own native semantics). */
runShim("locmap", applyLocMap, w);
/* #726: runtime eval virtualization. The scope-safe seams (the
   renamer warmup plus the run-19/20 TrustedScript and Function
   lanes) install for a site that opted into virtual origin
   reporting AND set eval-shim "on"; the scope-breaking eval
   Proxy installs only when the SW marked this document the
   bscframe sentinel (#708 run 23) - the pin-230 conviction was
   the wrapper's direct-eval scope loss breaking the identifier
   page UI, so no page realm wraps eval.
   #726/#708: the eval-rewrite lane (the AST call-site wrap) is
   the scope-SAFE replacement for the Proxy: the rewriter wraps
   bare eval(a, ...rest) as eval(__zlRG(a), ...rest) at serve
   time, the bootstrap publishes the fail-closed __zlRG stub
   synchronously, and the sentinel mark installs __zlAnc for the
   renamer's bscframe variant. */
/* #714 gsign-b8: ZL.ancPath is the SW-delivered parent virtual
   path+query, present only on the SW-marked bscframe sentinel
   document of a gated site (see pageload.initScript); the stand-in
   prefers it over the cross-frame-unreadable parent __zl view. */
runShim("evalshim", applyEvalShim, w, ZL.locationOrigin, ZL.evalShim, ZL.evalProxy, undefined, ZL.evalShimRenamer, ZL.evalRewrite, ZL.evalSentinel, ZL.ancPath);
/* #708: runtime script-text virtualization - a program arriving as
   the TEXT of a page-created script element (textContent/text set,
   then appendChild) executed natively through the #726 seams; the
   ScramJet-proven lane (their 79b4e449) renames it here, with the
   read-back returning the original bytes. Rides the same gate pair
   as the eval shim. */
runShim("sctext", applySCTextShim, w, ZL.locationOrigin, ZL.evalShim);
/* #107 phase 2: URL/title sync up to a registered embedder (split
   origin); inert without one. */
runShim("embedsync", applyEmbedSync, w);
