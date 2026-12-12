/// <reference lib="webworker" />
import { initCookiesWasm, jarLoad } from "./cookies";

import { DL } from "./downloads";

import { stampNetGeneration } from "./netlog";
import { initTransport, wispTransport } from "./transport";
import { configureGhostery } from "./ghostery";

import { initTransform, prewarmRewriter } from "./transform";
import { initSeamWasm } from "./seam";

import { bootExtensionSubsystem, installLifecycle, raceBoot, wireDispatchers } from "./lifecycle";
import { bindInstalledModules } from "./modules/bind";

import { ensureSplitConfigSeeded, getFpScript, getRouteKey, getTopSite, isImageLazy, setEngineDegraded, setTopSite, siteProfileFor, ZEOLITE_VERSION } from "./swstate";
import { currentPrefix, decodePath, encodeDest, isEnginePath } from "./codec";
import { ALARMS, MGMT, TABS, SCRIPTING, DOWNLOADS, NOTIFY, ACTION, DEVTOOLS, PERMS, bootEnabled, extensions, wakeExtension } from "./extensions";

import { messageListener } from "./control";

import { DIAG, installWorkerErrorTrap } from "./diag";

import { startLoopLag } from "./looplag";

import { ghosteryListFetch, handleFetch, initEngine, persistRoute, routeReady, syncCacheGeneration } from "./request";
import { zlRwArm } from "./zlrw";
import { mayRecaptureStrayTopLevelDeep, mintedTopLevelNav, recaptureStrayTopLevel, shouldRecaptureStrayTopLevel, strayTopLevelLoadIsBreakout } from "./stray-toplevel";
import { navHydrate } from "./navstore";

import { withCorp } from "./corp";

import { broadcastEngineUpdate, startUpdateChecks } from "./updates";

declare const self: ServiceWorkerGlobalScope;

startLoopLag();

initTransport({ setDegraded: setEngineDegraded });

configureGhostery((input, init) => {
  const dest = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  return ghosteryListFetch(dest, init);
});

initTransform({
  routeReady: () => routeReady,
  routeKey: () => getRouteKey(),
  fpScript: () => getFpScript(),
  siteScript: async (base) => (await siteProfileFor(base))?.script ?? null,
  setDegraded: setEngineDegraded,
  lazyImages: isImageLazy,
});

initSeamWasm().catch((err) => {
  DIAG.emit({
    category: "SERVICE_WORKER",
    severity: "warning",
    message: "seam wasm init failed; TS fallbacks active",
    technicalReason: String(err),
  });
});

initCookiesWasm().catch((err) => {
  DIAG.emit({
    category: "SERVICE_WORKER",
    severity: "warning",
    message: "cookies wasm init failed; TS jar arm active",
    technicalReason: String(err),
  });
});

export { ZEOLITE_VERSION };

console.info(
  " _____              ___ __\n" +
    "/__  /  ___  ____  / (_) /____\n" +
    "  / /  / _ \\/ __ \\/ / / __/ _ \\\n" +
    " / /__/  __/ /_/ / / / /_/  __/\n" +
    "/____/\\___/\\____/_/_/\\__/\\___/",
);
console.info("[Zeolite] runtime " + ZEOLITE_VERSION);

DIAG.emit({ category: "SERVICE_WORKER", severity: "info", message: "engine worker started, runtime " + ZEOLITE_VERSION });
installWorkerErrorTrap(self);

self.addEventListener("install", (e) => {

  installLifecycle(e, prewarmRewriter);
});

const initReady = (async () => {

  stampNetGeneration();

  try {
    await jarLoad();
  } catch {
  }

  try {
    await DL.load();
  } catch {
  }

  try {
    await DOWNLOADS.load();
  } catch {
  }

  DL.setResumeFetch((url, init) => wispTransport.fetch(url, { method: "GET", headers: init.headers }));

  await bootExtensionSubsystem({
    startup: () => extensions.startup(),
    boot: () => bootEnabled(),

    wireAlarm: () => ALARMS.setWake(wakeExtension),
    wireMgmt: () => MGMT.wire(extensions),
  });

  try { await bindInstalledModules(); } catch {}

  wireDispatchers({ tabs: TABS, scripting: SCRIPTING, downloads: DOWNLOADS, notify: NOTIFY, action: ACTION, devtools: DEVTOOLS });

  PERMS.setBackend(async (id, op, perms) => {
    const rec =
      op === "grant"
        ? await extensions.grantOptional(id, perms)
        : await extensions.revokeOptional(id, perms);
    return rec ? { permissions: [...rec.permissions], origins: [...rec.hostPermissions] } : null;
  });
})();

initEngine(initReady);
self.addEventListener("activate", (e) => {
  e.waitUntil(
    (async () => {

      try {
        await self.clients.claim();
      } catch {
      }

      try {
        await broadcastEngineUpdate();
      } catch {

      }

      try {
        await wispTransport.ready();
      } catch {
      }

      try {
        await navHydrate();
      } catch {
      }

      try {
        await syncCacheGeneration();
      } catch {
      }

      try {
        await ensureSplitConfigSeeded();
      } catch {
      }
    })(),
  );
});

startUpdateChecks();

self.addEventListener("fetch", (e) => {
  let corpPath = "";
  let corpCoiSkip = false;
  try {
    const cu = new URL(e.request.url);
    corpPath = cu.pathname;
    
    corpCoiSkip = mintedTopLevelNav(e, cu);
  } catch {
  }


  const routeFetch = handleFetch;
  const ts = getTopSite();
  if (ts !== null && e.request.mode === "navigate" && e.request.method === "GET" && e.request.destination === "document") {
    try {
      const tu = new URL(e.request.url);
      const scopePath = new URL(self.registration.scope).pathname;
      const bare = tu.origin === self.location.origin && (tu.pathname === scopePath || tu.pathname === "/index.html") && !isEnginePath(tu.pathname);
      if (bare) {
        if (tu.searchParams.has("zlTopClear")) {
          setTopSite(null);
          e.respondWith(Response.redirect(new URL(scopePath, tu.origin).href, 302));
          return;
        }
        const routeUrl = new URL(currentPrefix() + encodeDest(ts), tu.origin);
        const navReq = new Request(routeUrl.href, e.request as unknown as RequestInit);
        routeFetch(new Proxy(e, {
          get(t, p) {
            if (p === "request") return navReq;
            const v = t[p as keyof FetchEvent] as unknown;
            return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
          },
        }) as FetchEvent);
        return;
      }
      if (tu.origin === self.location.origin && isEnginePath(tu.pathname)) {
        const dest = decodePath(tu.pathname);
        if (dest !== null) {
          setTopSite(dest);
          e.respondWith(Response.redirect(new URL(scopePath, tu.origin).href, 302));
          return;
        }
      }
    } catch {
    }
  }

  if (zlRwArm(e, initReady)) return;

  if (shouldRecaptureStrayTopLevel(e)) {
    e.respondWith(recaptureStrayTopLevel(e));
    return;
  }

  if (mayRecaptureStrayTopLevelDeep(e)) {
    e.respondWith(
      new Promise<Response>((resolve) => {
        void strayTopLevelLoadIsBreakout(e).then((breakout) => {
          if (breakout) {
            resolve(recaptureStrayTopLevel(e));
            return;
          }
          handleFetch(
            new Proxy(e, {
              get(target, prop) {
                if (prop === "respondWith") {
                  return (r: Response | Promise<Response>) => {
                    resolve(
                      Promise.resolve(r).then((resp: Response) => withCorp(resp, corpPath, corpCoiSkip), (err: unknown) => {

                        DIAG.emit({
                          category: "RUNTIME",
                          severity: "error",
                          cause: "failure",
                          message: "respondWith rejection escaped the request engine",
                          technicalReason: String(err),
                        });
                        throw err;
                      }),
                    );
                  };
                }
                const v = target[prop as keyof FetchEvent] as unknown;
                return typeof v === "function"
                  ? (v as (...args: unknown[]) => unknown).bind(target)
                  : v;
              },
            }) as FetchEvent,
          );
        });
      }),
    );
    return;
  }
  handleFetch(
    new Proxy(e, {
      get(target, prop) {
        if (prop === "respondWith") {
          return (r: Response | Promise<Response>) => {
            void target.respondWith(
              Promise.resolve(r).then((resp: Response) => withCorp(resp, corpPath, corpCoiSkip), (err: unknown) => {

                DIAG.emit({
                  category: "RUNTIME",
                  severity: "error",
                  cause: "failure",
                  message: "respondWith rejection escaped the request engine",
                  technicalReason: String(err),
                });
                throw err;
              }),
            );
          };
        }
        const v = target[prop as keyof FetchEvent] as unknown;
        return typeof v === "function"
          ? (v as (...args: unknown[]) => unknown).bind(target)
          : v;
      },
    }) as FetchEvent,
  );
});

// in ./extensions/control.ts. This listener only wires them up.
self.addEventListener(
  "message",

  messageListener({
    ready: (async () => {
      await routeReady;

      await raceBoot(initReady, "control-plane boot");
    })(),
    persistRoute,
  }),
);
