/* Zeolite service worker: fetch interception, header surgery, streaming
   rewriter, wisp transport, SiteConfig rules, plugin hooks, netLog.
   Engine-local routes under a rotatable prefix (default /j/, zl:config since
   #17; scheme fixed "b64u" since #32). Engine assets (sw.js, bootstrap.js,
   devtools, ...) and the wisp endpoint pass through untouched; prefix/scheme
   decisions go through ./codec (was hardcoded here).
   Control plane (postMessage, replies on the given port): zl:config prefix |
   zl:mint dest | zl:navHandle dest | zl:rules ua rules | zl:jarProfile
   profile | zl:siteRoute site enabled | zl:teardown | zl:getNetLog since
   cursor | zl:tracing enabled | zl:wsOpen url protocols | zl:docCookie set |
   zl:fingerprint profile | zl:recordStart recId | zl:recordStop | zl:find
   dest cmd pattern options | zl:ping (replies { ok, version, degraded,
   prefix, scheme }) | zl:spa404 (page own-404 watcher report, #456 gate 4) |
   zl:sameSite policy | zl:importSession mode rule | zl:getJars | zl:clearJar
   profile origin | zl:downloadState id status | zl:listMenus extId |
   zl:loadState host (loading indicator poll) | zl:relayRegister port
   (embedder fetch relay, #137); #354: zl:relayLost broadcast asks the
   embedder to re-register after an idle restart | zl:wispRegister url (public
   wisp endpoint for route "wisp", #168).
   Host-only gate (#41): proxied pages are SW clients too, so control messages
   are host-only; a proxied document may send only its own page-facing
   messages (zl:docCookie, zl:wsOpen, zl:ext, zl:ping).
   The rewriter wasm (wasm-bindgen output of crates/rewriter) is emitted by
   the build pipeline to src/rewriter_wasm/.
 */

/// <reference lib="webworker" />
import { initCookiesWasm, jarLoad } from "./cookies";
/* The download registry (DL) lives in ./downloads; the boot below
   restores it and the request engine calls adoptResponse. */
import { DL } from "./downloads";
/* The network inspector ring lives in ./netlog; the boot stamps the
   generation and the request engine / control plane push rows. */
import { stampNetGeneration } from "./netlog";
import { initTransport, wispTransport } from "./transport";
import { configureGhostery } from "./ghostery";
/* The streaming rewrite pipelines and the wasm rewriter lifecycle
   live in ./transform; this entrypoint wires the state seam and
   prewarms the rewriter wasm on install. */
import { initTransform, prewarmRewriter } from "./transform";
import { initSeamWasm } from "./seam";
/* Client isolation, install lifetime, phased extension boot and
   dispatcher wiring live in ./lifecycle; this entrypoint is the
   composition root only. */
import { bootExtensionSubsystem, installLifecycle, raceBoot, wireDispatchers } from "./lifecycle";
import { bindInstalledModules } from "./modules/bind";
/* The shared service-worker runtime state (degraded flag, route
   key, fingerprint scripts, per-site profile cache) lives in
   ./swstate. */
import { ensureSplitConfigSeeded, getFpScript, getRouteKey, isImageLazy, setEngineDegraded, siteProfileFor, ZEOLITE_VERSION } from "./swstate";
import { ALARMS, MGMT, TABS, SCRIPTING, DOWNLOADS, NOTIFY, ACTION, DEVTOOLS, PERMS, bootEnabled, extensions, wakeExtension } from "./extensions";

import { messageListener } from "./control";
/* The respondWith seam records an escaped engine rejection as a
   RUNTIME diagnostic instead of letting it vanish as a silent
   browser network error. */
import { DIAG, installWorkerErrorTrap } from "./diag";
/* #711 C0: the event-loop lag sampler - started at eval so every
   worker boot resets the ring with the generation. */
import { startLoopLag } from "./looplag";
/* The request engine (route decode, page cache, upstream hop chain,
   header surgery, rewrite branches, navigation strands) lives in
   ./request.ts; this module boots the runtime and wires browser
   events to the engine and the control plane. */
import { ghosteryListFetch, handleFetch, initEngine, persistRoute, routeReady, syncCacheGeneration } from "./request";
import { zlRwArm } from "./zlrw";
import { mayRecaptureStrayTopLevelDeep, recaptureStrayTopLevel, shouldRecaptureStrayTopLevel, strayTopLevelLoadIsBreakout } from "./stray-toplevel";
import { navHydrate } from "./navstore";
/* CORP parity for COEP embedders: withCorp (./corp) opts every
   engine-served response into cross-origin embedding at the
   respondWith seam, so a split-origin host that runs COOP/COEP
   on its top document can embed the content-origin frames. */
import { withCorp } from "./corp";
/* Engine-update alerting (update poll + activation broadcast) lives
   in ./updates; this entrypoint owns the worker lifecycle seams
   that call it. */
import { broadcastEngineUpdate, startUpdateChecks } from "./updates";

declare const self: ServiceWorkerGlobalScope;

startLoopLag();

/* ---- HTTP over wisp ----------------------------------------------- */
/* Phase 1: libcurl wasm transport (BareMux-compatible), the same
   TLS-termination path ScramJet uses. The vendored bundle is loaded by
   src/libcurl-transport-vendored.ts. Both this module and the loader use
   STATIC imports only: dynamic import() is not available on
   ServiceWorkerGlobalScope in Chromium, and a dynamic import here used
   to kill every proxied fetch with a ReferenceError from vite's
   preload helper. Until the CI vendoring step runs, calls throw and
   the suite records transport-missing. */

/* The wisp/libcurl transport lifecycle (init, connect-class reset +
   single retry, engine switch) moved to transport.ts; sw.ts depends
   on the Transport interface. The degraded-flag seam keeps reporting
   init failures to zl:ping as before (the flag lives in ./swstate). */
initTransport({ setDegraded: setEngineDegraded });
/* Ghostery's subscription fetches ride the same transport decision
   as page traffic (relay included): the raw wisp client is
   auth-refused on relay-only embedders, so remote lists silently
   never loaded. Global fetch stays forbidden: it would expose the
   user's direct network address to the filter-list hosts. */
configureGhostery((input, init) => {
  const dest = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  return ghosteryListFetch(dest, init);
});

/* The streaming rewrite pipelines and the wasm rewriter lifecycle
   moved to transform.ts. */
initTransform({
  routeReady: () => routeReady,
  routeKey: () => getRouteKey(),
  fpScript: () => getFpScript(),
  siteScript: async (base) => (await siteProfileFor(base))?.script ?? null,
  setDegraded: setEngineDegraded,
  lazyImages: isImageLazy,
});

/* Instantiate the seam wasm at boot: one attempt, one DIAG row on
   failure. Every seam caller keeps its TS fallback. */
initSeamWasm().catch((err) => {
  DIAG.emit({
    category: "SERVICE_WORKER",
    severity: "warning",
    message: "seam wasm init failed; TS fallbacks active",
    technicalReason: String(err),
  });
});

/* The cookie jar wasm arm boots the same way - one attempt, one DIAG
   row on failure; jar seams in cookies.ts keep their TS bodies as
   the fallback. */
initCookiesWasm().catch((err) => {
  DIAG.emit({
    category: "SERVICE_WORKER",
    severity: "warning",
    message: "cookies wasm init failed; TS jar arm active",
    technicalReason: String(err),
  });
});


export { ZEOLITE_VERSION };
/* The README ASCII banner, printed to the browser DevTools console on
   every worker evaluation (engine init). Plain console.info only: the
   banner must never ride the netLog/DIAG planes into the embedder's
   own in-app console. */
console.info(
  " _____              ___ __\n" +
    "/__  /  ___  ____  / (_) /____\n" +
    "  / /  / _ \\/ __ \\/ / / __/ _ \\\n" +
    " / /__/  __/ /_/ / / / /_/  __/\n" +
    "/____/\\___/\\____/_/_/\\__/\\___/",
);
console.info("[Zeolite] runtime " + ZEOLITE_VERSION);
/* A worker restart re-evaluates this module, wiping the in-memory ring;
   this row is the first event of the new one, so a restart is visible
   in an export instead of inferred from a gap. */
DIAG.emit({ category: "SERVICE_WORKER", severity: "info", message: "engine worker started, runtime " + ZEOLITE_VERSION });
installWorkerErrorTrap(self);

self.addEventListener("install", (e) => {
  /* Prewarm: instantiate the rewriter wasm during install, not on the
     first HTML response (instantiation is the slowest cold-path
     step); the async prewarm is held by waitUntil (./lifecycle). */
  installLifecycle(e, prewarmRewriter);
});

/* Restart-safe engine init (runs once per worker evaluation). A
   terminated worker restarts by re-evaluating this module WITHOUT a
   new install/activate pair, so activate-only init left every
   restart with an empty extension registry, an empty cookie jar,
   unwired tabs/scripting/downloads/notifications dispatches and
   unwoken alarms: installed extensions looked missing, menu
   listings went stale, and host notification broadcasts were
   dropped silently. Everything below is idempotent, so it runs here
   instead of in activate; consumers that need the restored state
   await initReady (the fetch handler and the control plane). */
const initReady = (async () => {
  /* Generation stamp per worker evaluation: a restart resets the
     netLog ring, and the devtools delta-sync resets on it. */
  stampNetGeneration();
  /* 1.4 Boride: restore the persisted cookie jar. Storage failure
     means an in-memory jar, never an init failure. */
  try {
    await jarLoad();
  } catch {
    /* in-memory jar only */
  }
  /* 2.2 Arsenide: restore the persisted download registry. Entries
     that were active across the restart are marked interrupted by
     the load itself; paused entries restore with their stored
     partial bytes and stay resumable. */
  try {
    await DL.load();
  } catch {
    /* in-memory registry only */
  }
  /* Restore the extension download handoff registry. Records
     the host never finished recover as their last known non-terminal
     state (recoveredAt marker); terminal states stay final. Storage
     failure means an in-memory registry, never an init failure. */
  try {
    await DOWNLOADS.load();
  } catch {
    /* in-memory registry only */
  }
  /* The download resume path issues its Range request through the
     engine transport; the wisp tunnel relays the header end-to-end
     (the seam test pins that it is sent). */
  DL.setResumeFetch((url, init) => wispTransport.fetch(url, { method: "GET", headers: init.headers }));
  /* Extensions: load the installed set, then boot enabled
     background scripts. The phases are independent - a failed registry
     restore or boot no longer silently skips alarm wake wiring and
     management wiring; each failure lands in DIAG (./lifecycle). */
  await bootExtensionSubsystem({
    startup: () => extensions.startup(),
    boot: () => bootEnabled(),
    /* Alarms wake MV3 backgrounds through the background module;
       management events observe the manager's lifecycle stream. */
    wireAlarm: () => ALARMS.setWake(wakeExtension),
    wireMgmt: () => MGMT.wire(extensions),
  });
  /* First-party signed modules (#542): claim their names after the
     extension boot so both registries are live. Fail-soft: a module
     bind error never blocks the engine boot. */
  try { await bindInstalledModules(); } catch {}
  /* Tab/download/notify ops reach host clients only; a
     tabs.sendMessage or scripting payload reaches only the client
     whose decoded destination matches the target (an unmatched
     scripting payload is dropped, never broadcast to proxied
     pages). Wiring lives in ./lifecycle. */
  wireDispatchers({ tabs: TABS, scripting: SCRIPTING, downloads: DOWNLOADS, notify: NOTIFY, action: ACTION, devtools: DEVTOOLS });
  /* Advanced permissions: request/remove run through the manager
     so grants persist and the master record stays authoritative. */
  PERMS.setBackend(async (id, op, perms) => {
    const rec =
      op === "grant"
        ? await extensions.grantOptional(id, perms)
        : await extensions.revokeOptional(id, perms);
    return rec ? { permissions: [...rec.permissions], origins: [...rec.hostPermissions] } : null;
  });
})();


/* The request engine awaits the same boot promise the control
   plane does; injecting it keeps the engine importable without the
   worker entrypoint (and lets the engine own its lifecycle seams). */
initEngine(initReady);
self.addEventListener("activate", (e) => {
  e.waitUntil(
    (async () => {
      /* claim is best-effort too: a rejection (the registration is
         replaced mid-claim, embedder churn) used to reject the whole
         waitUntil and skip the broadcast and the transport warm below
         it. Every step here runs regardless of the previous one. */
      try {
        await self.clients.claim();
      } catch {
        /* the next activation cycle retries the claim */
      }
      /* The freshly-activated worker announces itself to every
         window client (proxied pages get a console note + window
         CustomEvent once per engine sha, never a reload; the
         embedding host's own window can surface the alert). After
         claim, so matchAll sees the claimed clients. */
      try {
        await broadcastEngineUpdate();
      } catch {
        /* best-effort: the notice guard is idempotent, a dropped
           broadcast costs one update cycle */
      }
      /* Warm the transport so the first proxied request skips libcurl
         init. A missing vendored build just logs, as before. */
      try {
        await wispTransport.ready();
      } catch {
        /* transport-missing: the suite records it, as before */
      }
      /* Re-hydrate the nav-handle store (#731): a worker restart must not
         strand a clean committed URL. Best-effort like the steps above. */
      try {
        await navHydrate();
      } catch {
        /* navstore-missing: the next mint re-populates the map */
      }
      /* Wipe warm cache entries whose rewritten bytes predate the
         current engine generation (best-effort like the steps
         above; a first run also clears pre-marker entries). */
      try {
        await syncCacheGeneration();
      } catch {
        /* caches-missing: the next activation retries the wipe */
      }
      /* Fourteenth live escape (Xylene #299, 2026-12-04): arm the
         embedder gate from the origin server's deployment config
         (/build splitShellOrigin) at activation, so the gate is armed
         by SERVER truth from the first fetch of this worker's life,
         not by transient client evidence (registration posts,
         boot-page liveness) that a committed breakout or a closed
         shell tab erases. Best-effort like the steps above: a
         standalone deployment answers no field and the gate keeps
         its current truth. */
      try {
        await ensureSplitConfigSeeded();
      } catch {
        /* config-missing: the next stray load retries the seed */
      }
    })(),
  );
});
/* Long-lived tabs never run the browser's navigation-time update
   check, so the active worker polls registration.update() itself
   (the browser's byte-compare decides). */
startUpdateChecks();

/* Pure wiring - the request lifecycle is the engine's. The event is
   proxied so every respondWith call site inside handleFetch is
   funneled through withCorp without touching the engine's internal
   branches (redirects, rewrite streams, error pages, cache hits). */
self.addEventListener("fetch", (e) => {
  /* #789: the /zl-rw/ sentinel-rewrite route is engine-local; arm it
     before the stray-load recapture gates and handleFetch so the
     page-side docwrite hook always reaches it. */
  if (zlRwArm(e, initReady)) return;
  /* Xylene #299: a stray top-level load of a bare content path
     (a noopener popup aimed at the engine origin carries no client
     fields and no referrer, so no attribution arm can name a home)
     would otherwise serve the host shell AT the content URL.
     Recapture it as an in-app tab and fold the window to the shell
     root; requests the engine can attribute keep handleFetch.
     The gate is sync so respondWith is called in the listener. */
  if (shouldRecaptureStrayTopLevel(e)) {
    e.respondWith(recaptureStrayTopLevel(e));
    return;
  }

  /* 2026-12-04 tenth live escape (Xylene #299): the sync gate's
     nested-pane oracle reads the VCTX subframe stamp, but the frame
     that drives the real MSAL breakout (the bare-path authorize page
     the realm tier served inside the pane) never gets a stamp, so a
     disarmed root load it initiated was served and the user rested
     top-level on the content root. Eleventh live escape (same day,
     live pin 263): the first deep oracle asked clients.get for the
     initiator by client id, but on a navigation request the client id
     names the NEW document (live netlog: the authorize pane is client
     2bdd5578 while the pane-driven top load of "/" carries the id the
     escaped page then reuses), so the oracle always answered
     not-nested and failed open. Twelfth live escape (same day, live
     pin 264): the referrer the prefilter required is
     policy-dependent and the real MSAL breakout strips it, so the
     prefilter now admits every disarmed same-origin root document
     navigation and the async oracle alone confirms the fetch's
     client id names one of this worker's own live window clients
     (a same-window self-navigation keeps the serve; a popup carries
     no client id and a pane-driven breakout carries the
     not-yet-existing new document's id, so both answer null and
     fall through to a boot-page evidence check that recaptures only
     while the shell's boot page client is live - a standalone fresh
     tab has none and keeps the serve, the location-targeting CI
     shape, run 47355112719). Every other request keeps the synchronous path
     untouched. */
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
                      Promise.resolve(r).then(withCorp, (err: unknown) => {
                        /* The engine contract is one Response per failure (error
                           pages, 502 strands). A rejection escaping anyway is a
                           contract violation: record it, then rethrow; the browser
                           still sees the network error. */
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
              Promise.resolve(r).then(withCorp, (err: unknown) => {
                /* The engine contract is one Response per failure (error
                   pages, 502 strands). A rejection escaping anyway is a
                   contract violation: record it, then rethrow; the browser
                   still sees the network error. */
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

/* ---- Control plane ----------------------------------------------- */
// Core zl: dispatch lives in ./control.ts; the extension facade lives
// in ./extensions/control.ts. This listener only wires them up.
self.addEventListener(
  "message",
  /* The whole handler (boot gate included) extends the
     message event lifetime, and a handler failure is answered
     instead of surfacing as an unhandled rejection. */
  messageListener({
    ready: (async () => {
      await routeReady;
      /* Bounded: a hung boot step must not wedge the control
         plane (netLog and diag queries) too. */
      await raceBoot(initReady, "control-plane boot");
    })(),
    persistRoute,
  }),
);
