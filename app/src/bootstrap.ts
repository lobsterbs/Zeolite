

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

hideInitMark(w);
const site = ZL.site || fnv1a(pageOrigin(document.baseURI) || "unknown");

const P = "zl:" + site + ":";


runShim("pageErrors", applyPageErrors, window);
const st = runShim("storage", applyStorage, w, P) as ReturnType<typeof applyStorage>;
runShim("cookie", applyCookie, site);
runShim("relay", applyRelay, w, site, loc.href);
runShim("ws", applyWs, w);

runShim("reemit", applyReemit, w, routeAnchor(loc.href), navqToken(loc.search));
runShim("isolation", applyIsolation, w, P, st);
runShim("navguard", applyNavGuard, w, loc.href, loc.origin, site);

runShim("anchor", applyAnchorShim, w);

runShim("url", applyUrlShim, w);
runShim("findload", applyFindLoad, w);

runShim("update", applyUpdateNotice, w);

runShim("postmsg", applyPostMessage, w, ZL.rawFrame === "on");
/* #130: virtual-origin marker + message-event origin filter. */
runShim("vorigin", applyVirtualOrigin, w);

runShim("vloc", applyVloc, w, ZL.vpath, ZL.locationOrigin, ZL.queryRoutes === "on");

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

runShim("locmap", applyLocMap, w);


runShim("evalshim", applyEvalShim, w, ZL.locationOrigin, ZL.evalShim, ZL.evalProxy, undefined, ZL.evalShimRenamer, ZL.evalRewrite, ZL.evalSentinel, ZL.ancPath);

runShim("sctext", applySCTextShim, w, ZL.locationOrigin, ZL.evalShim);

runShim("embedsync", applyEmbedSync, w);
