/* Zeolite request engine: the proxied request lifecycle, extracted
   from the service worker entrypoint (issue #82). Everything a
   request touches lives here - route decoding and resolution, the
   page cache, policy and transport selection, upstream execution
   with the SW-followed redirect hop chain, header surgery, the
   streaming rewrite branches, download adoption, strand/error
   handling and the netLog/diagnostics rows - with no externally
   observable change. sw.ts (the entrypoint and composition root)
   wires browser events to handleFetch and injects the worker's boot
   promise through initEngine.

   The transit decision surface is deliberately NOT reshaped here: a
   formal decision engine over NativeTransit is issue #94's scope;
   this module keeps calling decideTransport/refineWithContent at the
   same seams the old handler did. */
/// <reference lib="webworker" />
import { b64uDecode, b64uDecodeText, b64uEncode, buildNavHandleUrl, buildNavSetUrl, buildQueryHandleUrl, decodeClientUrl, decodeCommittedHandle, decodeExpiredNavHandle, decodeLegacyRoute, decodeNavHandle, decodeNavHandlePath, decodeNavHandleRoot, decodePath, decodeQueryHandle, handleRouteShaped, encodeDest, encodeDestLegacy, encodeNavHandle, isEngineAsset, isEnginePath, isOpaqueUrl, isWorkerDestination, legacyRouteShaped, looksKeyedToken, NAVSET_PATH, NAVH, NAVH_TTL_MS, NAVQ_PARAM, passChallengeRedirFixed, queryHandlePathShaped, queryHandleToken, rawQueryParam, recoverJoinedPath, recoverPath, referrerDest, setRouteKeys, setScheme, unwrapDest, currentPrefix, restoreLeadingSlashes } from "./codec";
import { navGet, navGetPath, navGetSync, navPut, type NavRec } from "./navstore";
import { markProxiedClient } from "./cpgate";

import { decodeBody, mapLocationHeader, mapRefreshHeader, stripHostile, utf8ContentType } from "./headers";
import { parseKdl } from "./kdl";
import { applyExperimentalCsp } from "./csp-translation";
import { cspClearClient, cspGate, cspSetClient, engineCspMarker, newCspRegistry, planEngineCsp } from "./csp-enforce";
import { experimentalEnabled } from "./experimental-flags";
import { loadRouteHistory, saveRouteKey } from "./routekey";
import { classifyForeign, preflightHeaders } from "./foreign";
import { NAV, NAVP } from "./bootstrap/navguard";

import { planRange, ZL_RANGE_MAX } from "./range";
import { applyEngineCors } from "./cors";
import { classifyFailure, errorPage, type ErrorCategory } from "./errorpage";
import { rewriteModuleWorkerImports } from "./worker-imports";
import { decideTransport, isCdnCgiUrl, planJsServeOutcome, planResponseTransit, reasonOf, sniffsAsHtml, transitRecord, relayRecord, wispRecord, DOC_DESTS, JS_TRANSFORM_DESTS, isChallengeMitigated, relabelChallengeZone, spliceChallengeFirewall, CHALLENGE_ZONE_PATCH_CAP, type TransitDecision } from "./transit";
import { loadPolicy, behaviorMatch, transportMatch, type CompiledPolicy } from "./policy";
import { relayAvailable, relayFetch, requestRelayReRegister } from "./relayfetch";
import { boundedBody, cssRewriteStream, isCss, isHtml, isJs, originPinningRelaxed, passthroughStream, rawFrom, recaptchaReleaseScript, rewriteJsBody, rewriteStream, scriptPinsOrigins, workerPrelude, type BoundedBody } from "./transform";
import { ruleFor, siteRules } from "./siteconfig";
import { applyOnRequest, applyOnResponse } from "./plugins";
import { applyRules, loadRules, siteUaFor, type GhosteryRedirect, type ResourceType } from "./rules";
import { ghosteryLoadInProgress } from "./ghostery";
import { ghosteryCosmeticsForDocument } from "./cosmetics";
import { runRequestInterception, runResponseInterception, BODY_LIMIT, type InterceptKind } from "./intercept";
import { DIAG, classifyStageFailure, captureErrorBodyPrefix, redactSecrets, recordUpstreamEmptyAccepted, recordUpstreamStatus, type DiagStage } from "./diag";
import { formatWrbRefusals, isBatchexecuteUrl, parseWrbRefusals } from "./rpcsniff";
import { isTelemetryBeaconUrl, scrubTelemetryBody, scrubTelemetryUrl } from "./telemetry-scrub";
/* #451: per-attempt CAPTCHA tracing rides the existing CHALLENGE emit
   points below; no new interception logic. */
import { CAPTCHA_TRACE, outcomeOf, type CaptchaProvider } from "./captcha-trace";
/* #90: the adoptResponse seam lives in ./downloads; the downloads
   subsystem owns its own state and the request engine stays unaware
   of download tracking internals. */
import { adoptResponse } from "./downloads";
/* #89: the network inspector ring lives in ./netlog (bounded storage,
   redaction, generation stamp); the engine and the control plane are
   call sites. */
import { flatRed, netLogAnnotateRewrite, netLogPush, type NetDetail } from "./netlog";
import { traceDecision } from "./tracing";
import { siteToken } from "./pageload";
import { GUEST_FETCH_BODY_MAX, guestDispatchFetchForUrl, guestWireClients, guestWireFetch } from "./kernel/guests/executor";

import { altConfigured, altEndpoint, altRegister, altWispFetch, canReplayAfterFailure, wispTransport } from "./transport";
import { normalizeWispUrl, primaryWispOverrideValue, setPrimaryWispOverride } from "./config";
import { raceBoot } from "./lifecycle";



import {PROXY_INJECTED_HEADERS, acceptLanguageValue, applyChUa, navigationAccept, secFetchHeaders, virtualOriginHeaders, virtualRefererFallback} from "./origin";
import {
  capContexts,
  contextOf,
  establishContext,
  establishFromClientUrl,
  navRealmDest,
  pruneDeadWindowContexts,
  resolveRelative,
  unambiguousWindowContext,
  vouchesBrowsingSurface,
  VCTX_CAP,
  type VirtualContext,
} from "./vctx";
import { assetBaseCount, isFlagSurgeryPath, isRecoverableAssetDest, isRecoverableAssetPath, recordAssetBase, recoverFlatAsset, recordScriptUrl, recoverFlagSurgeryScript, type FlatFetch } from "./assetbases";
import { anySessionProfileActive, applySetCookie, cookieHeaderFor, flushJarPersist, inheritJarClient, isPassChallenge, jarClientHasRoot, jarHeaders, jarProfilesReady, jarProfileState, markJarClientUnbound, pruneJarClients, type CookieRequestContext } from "./cookies";
/* #87: the shared service-worker runtime state (per-client virtual
   contexts, route-shape toggles, route key, fingerprint profile +
   per-site profile cache) lives in ./swstate; the engine and the
   control plane are call sites. */
import { bodyCaptureEnabled, coiEnabled, destUpgraded, getFpProfile, getFpWorkerScript, httpExemptAdd, httpExemptHas, isHttpsUpgrade, navHandlesEnabled, adaptiveTransitEnabled, pushDocCookieView, queryRoutesEnabled, reloadBypassArmed, recordRealmOrigin, setAdaptiveTransit, setCoi, setHttpsUpgrade, setNavHandles, setQueryRoutes, setReloadBypass, setRouteKey, siteDisabled, replayBodyCapBytes, siteProfileFor, spoolUploadsEnabled, setStrictOpacity, strictOpacityEnabled, VCTX, ZEOLITE_BASE_VERSION, ZEOLITE_VERSION } from "./swstate";
import { newSriRegistry, SRI_VERIFY_BYTE_CAP, sriBlockedResponse, sriClearClient, sriExpectation, sriNote, sriVerifyBytes } from "./sri";
import { newImportmapRegistry, importmapNote, importmapReset, resolveBareImportFor, pageKeyOf } from "./importmaps";

/* #531 SRI: engine-side subresource integrity registry. Memory-only by
   design (like VCTX): expectations bind a document client to the
   integrity attributes its HTML carried, and a worker restart
   simply forgets them (page reload repopulates). */
const SRI = newSriRegistry();
/* #527: per-client engine-side CSP plans. The same memory-only
   lifecycle as SRI: plans exist solely in the live worker and are
   rebuilt from the upstream CSP header on every navigation. */
const CSPREG = newCspRegistry();
/* #554: per-page import maps recorded from served documents (see
   importmaps.ts); module-worker serve seams resolve bare specifiers
   through the recorded map of the owning page. */
const MAPS = newImportmapRegistry();
import { classifyServeFailure, literalPassDemotion, noteDemotionServed, recordBodyPassFailure, recordJsServeOutcome, recordServeFailure } from "./adaptive-evidence";
import { spoolBody, spoolFromReader, SpoolHandle, SpoolUnavailableError } from "./bodyspool";

import { CS_ROUTE, EXT_ROUTE, WEBNAV, WEBREQ, wrTabFor, wrType, extensions, resolveContentScripts, rootedPageGrant, serveExtensionAsset, serveRootedExtPage, DNR, HISTORY } from "./extensions";


declare const self: ServiceWorkerGlobalScope;

/* #82: sw.ts injects the worker's boot promise (netLog generation
   stamp, jar restore, download registry restore, extension startup)
   once it defines it; the engine awaits it at exactly the points the
   old handler did. A null-tolerant seam: the entrypoint always
   injects before any fetch event can arrive. */
let engineReady: Promise<void> | null = null;
let coldStartTimingRecorded = false;

export function initEngine(ready: Promise<void>): void {
  engineReady = ready;
}

/* ---- Header surgery ------------------------------------------------
   stripHostile() and mapRefreshHeader() live in ./headers (unit-gated
   in __tests__/leak.test.ts); the SW is the call-site layer. */
/* 2.2 Arsenide: bound on SW-followed redirect hops (the transport
   surfaces 3xx; the loop follows). Past the cap the 3xx is surfaced to
   the page with a mapped Location instead of looping forever. */
const MAX_REDIRECT_HOPS = 10;
/* #722: the only statuses the engine follows as redirects. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/* #521 slice 2: bounded re-evaluation for declarativeNetRequest
   redirects; past the cap the request proceeds with the last target
   and a warning row, never an unbounded loop. */
const DNR_REDIRECT_HOPS = 5;
/* 2.3: a navigate-mode upstream fetch carries a first-byte deadline
   (#107: the http-entry 301 strand could hang as a committed blank
   frame - respondWith had answered, so the browser committed an
   empty document and waited forever on an upstream that never sent
   first bytes). The rejection lands in the same catch that turns
   transport failures into the error page, so a hung upstream
   surfaces honestly instead of a silent blank frame. Subresources
   keep no deadline: the page owns their failure handling. The
   transport fetch keeps running after a deadline rejection; its
   answer is dropped, never served. */
const NAV_TTFB_DEADLINE_MS = 30_000;

/* Wave-32 wedge class (ai117 churn probe): several awaits run BEFORE
   the navigation deadline arms (boot gate steps, client lookups, the
   page-cache match), so a HUNG browser API call there - a clients.get()
   that never settles mid-churn, a wedged Cache Storage open/match/delete -
   wedges the request with no bound at all: the reload never commits and
   a hung UI-asset request parks the tab empty. raceBoot (#249) bounds
   each; past the bound the caller proceeds on the same degraded path an
   exception already takes, and DIAG names the wedged step. */
const PRE_DEADLINE_BOUND_MS = 1_500;

/* #708 run 20: budget for the dead-window-context prune's client
   lookups at the #101 seam (in-process, all parallel). Past it every
   unresolved lookup keeps its entry (fail closed) and the nav-realm
   pass proceeds on whatever the map still holds. */
const PRUNE_DEAD_CTX_BUDGET_MS = 150;

/* #708 run 21: budget for the browsing-surface vouch client lookup
   at the establish and rehydrate seams. Past it the stamp fails
   closed to a widget (the nav-realm tier then sees a vacuous pool
   and the request keeps the honest escape). */
const VOUCH_SURFACE_BUDGET_MS = 150;

/* #140: settle guarantee for page-initiated subresource bodies. A
   transport stream can stall mid-body (live: a lazy image request
   on search.brave.com/videos stayed pending past 30s and held the
   embedder loading indicator on through zl:loadState). Navigation keeps the TTFB deadline
   for its headers and this idle bound for its body (#200);
   event-stream and long-poll responses
   are long-lived by design, so only IDLE stalls are killed, never
   total duration: a stream that keeps sending bytes stays alive. */
const BODY_STALL_DEADLINE_MS = 20_000;
/* #647/BUG-07: the tight bound applies only until the first body
   byte lands. Long-poll endpoints (gemini batchexecute processSession)
   answer 200 headers, then legitimately hold silence for minutes
   before the first payload byte; the flat 20s idle bound aborted
   them in a loop the client itself re-opened. After the first byte
   the stream is proven alive, so a much longer idle bound applies. */
const BODY_STALL_POST_FIRST_MS = 120_000;

export function withBodyStallDeadline(
  resp: Response,
  ms: number,
  traceId: string,
  url: string,
  postFirstMs = BODY_STALL_POST_FIRST_MS,
): Response {
  if (!(ms > 0) || !resp.body) return resp;
  const ct = (resp.headers.get("content-type") ?? "").toLowerCase();
  if (ct.includes("text/event-stream")) return resp;
  const reader = resp.body.getReader();
  let seenByte = false;
  const stream = new ReadableStream({
    async pull(controller) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const chunk = await new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
          const deadline = seenByte ? postFirstMs : ms;
          timer = setTimeout(() => reject(new Error("body stall: no bytes for " + deadline + "ms")), deadline);
          reader.read().then(resolve, reject);
        });
        clearTimeout(timer);
        if (chunk.done) {
          controller.close();
          return;
        }
        seenByte = true;
        controller.enqueue(chunk.value);
      } catch (err) {
        clearTimeout(timer);
        /* The deadline timer rejects with its own message; anything
           else is an UPSTREAM rejection racing the timer (relay
           zl:relayError, abort, protocol fault). Emitting one fixed
           message for both masked the real cause: the YouTube watch
           repro (2026-11-11) showed three over-cap script bodies die
           0.3-2.4s after RAW_BODY_CAP, all logged as "body stall
           deadline" with the actual transport error discarded. The
           stall text stays for the genuine timer hit only; every
           other rejection names itself in technicalReason. */
        const stalled = err instanceof Error && err.message.startsWith("body stall: no bytes");
        DIAG.emit({
          traceId,
          requestId: traceId,
          category: "TRANSPORT",
          cause: "proxy",
          severity: "warning",
          stage: "UPSTREAM_RESPONSE",
          message: stalled
            ? "body stall deadline: upstream stopped sending, stream errored for the page"
            : "upstream body errored mid-stream (surfaces through the body stall wrapper)",
          technicalReason: String(err),
          url,
        });
        try {
          await reader.cancel();
        } catch {
          /* already gone */
        }
        controller.error(err);
      }
    },
    cancel() {
      return reader.cancel();
    },
  });
  const out = new Response(stream, { status: resp.status, statusText: resp.statusText, headers: resp.headers });
  /* #10: Response construction drops set-cookie (forbidden
     response-header name), and the cookie jar reads the transport
     rawHeaders pairs - carry them onto the wrapped response so
     upstream cookies still land in the jar. */
  const raw = (resp as Response & { rawHeaders?: Array<[string, string]> }).rawHeaders;
  if (Array.isArray(raw)) {
    (out as Response & { rawHeaders?: Array<[string, string]> }).rawHeaders = raw;
  }
  return out;
}

/* 2026-11-30 tiktok-class load-burst cuts (user report + w711 probe
   runs on the live beta): a wisp upstream body can be cut mid-transfer
   while many large subresource bodies ride the one transport socket
   (libcurl error 18, CURLE_PARTIAL_FILE, "upstream transport error 18
   mid-body" in the deployed engine netlog). Probe evidence: on a
   tiktok first load seven of the largest JS bundles (368-733 KB) each
   failed that way after ~11.5s; the identical URLs refetched right
   afterwards from the same pane answered 200 in 100-350ms, twice per
   file. Connect-class failures already retry once at the transport
   seam; a mid-body cut is not connect-class, so the buffered JS paths
   surfaced it as an honest 502 and the page lost whole component
   bundles (skeletons that never hydrate, action bars that never
   mount). Nothing has been served when a buffered read fails, so one
   bounded refetch of the resolved final hop is safe: a jittered
   backoff lets the cut siblings drain the congested socket first
   (their retries must not collide), then the refetch either recovers
   the body or the original honest error stands. A retry answering a
   different status is a verdict change, not a recovery, and serves
   nothing. Streaming paths (HTML, CSS, passthrough) cannot retry:
   bytes already flowed; this is the buffered-path answer. #730 live
   evidence: the isolated refetches answered in 100-350 ms, so
   the 2-4 s floor was mostly dead wait; with the large-body
   gate below keeping the burst from forming, [0.5, 1) s is the
   floor. */
const MIDBODY_RETRY_BACKOFF_MS = 500;
const MIDBODY_RETRY_JITTER_MS = 500;

/** Deterministic per-request jitter in [backoff, backoff+jitter):
    siblings cut by the same burst retry spread out, and one trace
    always gets the same backoff (tests pin both). */
export function midbodyBackoffMsFor(traceId: string): number {
  let h = 0;
  for (let i = 0; i < traceId.length; i++) h = (h * 31 + traceId.charCodeAt(i)) >>> 0;
  return MIDBODY_RETRY_BACKOFF_MS + (h % MIDBODY_RETRY_JITTER_MS);
}

/** One bounded mid-body retry for a buffered rewrite read. The
    backoff is overridable only so tests skip the real sleep. */
export async function boundedBodyWithMidbodyRetry(
  resp: Response,
  refetch: () => Promise<Response>,
  traceId: string,
  url: string,
  backoffMs: number = midbodyBackoffMsFor(traceId),
): Promise<BoundedBody> {
  try {
    return await boundedBody(resp.body);
  } catch (err) {
    DIAG.emit({
      traceId,
      requestId: traceId,
      category: "TRANSPORT",
      severity: "warning",
      message: "upstream body cut mid-transfer; one bounded retry after backoff",
      technicalReason: String(err),
      url,
    });
    await new Promise<void>((r) => setTimeout(r, backoffMs));
    let second: Response;
    try {
      second = await refetch();
    } catch {
      throw err; /* the retry transport failure never displaces the original honest error */
    }
    if (second.status !== resp.status) throw err;
    try {
      return await boundedBody(second.body);
    } catch {
      throw err;
    }
  }
}
/* #730, the second half: the retry above recovers a cut body, but
   the cut happens because many large buffered reads pull through
   the one wisp transport socket at once (the live tiktok first load
   cut seven 261-733 KB bundles mid-transfer while ~150 subresources
   rode the same socket). Gate the large-body class: a couple of
   large buffered reads ride at a time, small and unknown-length
   bodies pass ungated, and a waiter past its budget fails open -
   the gate can slow a burst, never deadlock one. */
const LARGE_BODY_BYTES = 200 * 1024;
const LARGE_BODY_CONCURRENCY = 2;
const LARGE_BODY_WAIT_BUDGET_MS = 6_000;

/** Pure and parameterizable so the gate tests drive it without
    timers (issue #730). */
export function makeLargeBodyGate(
  maxConcurrent: number,
  minBytes: number,
  waitBudgetMs: number,
  sleep: (ms: number) => Promise<void>,
): { acquire(bytes: number | null): Promise<() => void> } {
  let active = 0;
  const waiters: Array<{ alive: boolean; fire: () => void }> = [];
  const settle = (): void => {
    while (active < maxConcurrent) {
      const w = waiters.shift();
      if (!w) return;
      if (!w.alive) continue; /* a budget-expired waiter takes no slot */
      w.alive = false;
      active++;
      w.fire();
    }
  };
  const ticket = (): (() => void) => {
    let released = false;
    return () => {
      if (released) return; /* a double release is a no-op */
      released = true;
      active--;
      settle();
    };
  };
  return {
    async acquire(bytes) {
      if (maxConcurrent < 1 || bytes === null || bytes < minBytes) return () => undefined;
      if (active < maxConcurrent) {
        active++;
        return ticket();
      }
      let taken = false;
      let resolveSlot: () => void = (): void => undefined;
      const entry: { alive: boolean; fire: () => void } = {
        alive: true,
        fire: () => {
          taken = true;
          resolveSlot();
        },
      };
      const slot = new Promise<void>((resolve) => {
        resolveSlot = resolve;
      });
      waiters.push(entry);
      await Promise.race([slot, sleep(waitBudgetMs)]);
      if (!taken) {
        entry.alive = false; /* settle() skips it: no slot leaks */
        return () => undefined;
      }
      return ticket();
    },
  };
}

const largeBodyGate = makeLargeBodyGate(
  LARGE_BODY_CONCURRENCY,
  LARGE_BODY_BYTES,
  LARGE_BODY_WAIT_BUDGET_MS,
  (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
);

function contentLengthOf(resp: Response): number | null {
  const raw = resp.headers.get("content-length");
  if (!raw) return null;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) ? n : null;
}

/** Hold a large-body read slot across the whole read (the midbody
    retry's refetch pulls a large body too). */
export async function withLargeBodyGate<T>(resp: Response, read: () => Promise<T>): Promise<T> {
  const release = await largeBodyGate.acquire(contentLengthOf(resp));
  try {
    return await read();
  } finally {
    release();
  }
}


/* #532: deliver the effective document base to the owning page as a
   zl:vbase control message (the HOSTLESS form, the same #144
   relaxation as vpath; the virtual location view serves it as
   __zl.baseURI). Best-effort and bounded: a page that never
   receives it keeps the honest fallback (the virtual document
   URL, the spec default without a base element). */
/* #707: SW-side record of the same effective-base fold the page
   receives through zl:vbase (the HOSTLESS #532 form), keyed by the
   owning client. A relative prel tail re-emitted by the page's
   fetch/XHR/beacon wrappers resolves against this fold per HTML
   effective-base semantics - a real browser resolves such inputs
   against the base element, not the document URL. Bounded like every
   registry: 256 clients, insertion-order eviction, and the entry dies
   with its client id (ids are never reused). Same-origin by
   construction: the stored form is path-only, so composing with the
   client's home origin can never leave it. */
const VBASE_CLIENT_CAP = 256;
const vbaseOfClient = new Map<string, string>();
function rememberVbase(clientId: string, resultingClientId: string, vbase: string): void {
  const id = resultingClientId || clientId;
  if (!id || typeof vbase !== "string" || vbase.charAt(0) !== "/") return;
  if (!vbaseOfClient.has(id) && vbaseOfClient.size >= VBASE_CLIENT_CAP) {
    const oldest = vbaseOfClient.keys().next();
    if (!oldest.done) vbaseOfClient.delete(oldest.value);
  }
  vbaseOfClient.set(id, vbase);
}

function pushVbase(clientId: string, resultingClientId: string, vbase: string): void {
  const id = resultingClientId || clientId;
  if (!id) return;
  rememberVbase(clientId, resultingClientId, vbase);
  void (async () => {
    try {
      const client = await raceBoot(self.clients.get(id), "vbase client lookup", PRE_DEADLINE_BOUND_MS);
      client?.postMessage({ type: "zl:vbase", vbase });
    } catch {
      /* no client: the page keeps the fallback view */
    }
  })();
}

/* #643: a deliberate block (rules, intercept handler, CSP) answers
   the page a bare network error, and a site that retries a blocked
   endpoint produces a console storm of identical net::ERR_FAILED
   lines that reads as a dead service worker. On the FIRST block per
   (client, destination) the engine posts a zl:blockedNotice to the
   requesting client; the page-side watcher (BLOCKED_NOTICE_WATCHER,
   pageload.ts) logs one console marker per destination. The matched
   rule name is deliberately not included: the requester already
   knows the destination it fetched, but a rule name would let a
   page fingerprint the engine ruleset; DIAG and the netLog keep
   that for the embedder. Bounded: 256 keys, insertion-order
   eviction. Fire-and-forget: a notice never delays or fails the
   block it reports. */
export type BlockedNoticeBy = "rules" | "intercept" | "csp";

const blockedNoticeSeen = new Map<string, true>();
const BLOCKED_NOTICE_CAP = 256;

function deliverBlockedNotice(clientId: string, msg: unknown): void {
  void (async () => {
    try {
      const client = await raceBoot(
        self.clients.get(clientId),
        "blocked notice client lookup",
        PRE_DEADLINE_BOUND_MS,
      );
      client?.postMessage(msg);
    } catch {
      /* no client: the block verdict stands on its own */
    }
  })();
}

export function blockedPageNotice(
  clientId: string | null | undefined,
  dest: string,
  by: BlockedNoticeBy,
  deliver: (clientId: string, msg: unknown) => void = deliverBlockedNotice,
): boolean {
  if (!clientId || !dest) return false;
  const key = clientId + "|" + dest;
  if (blockedNoticeSeen.has(key)) return false;
  if (blockedNoticeSeen.size >= BLOCKED_NOTICE_CAP) {
    const oldest = blockedNoticeSeen.keys().next().value;
    if (oldest !== undefined) blockedNoticeSeen.delete(oldest);
  }
  blockedNoticeSeen.set(key, true);
  deliver(clientId, { type: "zl:blockedNotice", dest, by });
  return true;
}

export function withDeadline<T>(
  p: Promise<T>,
  ms: number,
  msg: string,
  abort?: AbortController,
): Promise<T> {
  if (!(ms > 0)) return p;
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => {
      /* Abort the underlying fetch too: the deadline must not leave
         the upstream request running past the failure it reported. */
      abort?.abort(new Error(msg));
      reject(new Error(msg));
    }, ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (err) => {
        clearTimeout(t);
        reject(err);
      },
    );
  });
}

/* ---- Page cache (ported from the v3 worker) -------------------- */
/* Cache-first for proxied GETs with stale-while-revalidate. Freshness
   honors Cache-Control. Entry count and total retained bytes are bounded;
   a small metadata bucket tracks size and last-use time without
   rewriting cached response bodies on every hit. */


const ZL_PAGES = "zeolite-pages-v2";
const ZL_PAGE_INDEX = "zeolite-pages-index-v1";
/* v1 may contain responses cached by the old worker without per-client
   credential context. Never reuse those entries after profile isolation. */
const ZL_PAGES_PRE_CLIENT_ISOLATION = "zeolite-pages-v1";
let legacyPageCacheCleanup: Promise<void> | null = null;

function discardLegacyPageCache(): Promise<void> {
  /* Best-effort cleanup: a context whose caches surface is missing
     or partial (the test harness stubs caches without delete) must
     never turn the fetch path into a synchronous failure. The call
     rides a then callback so any throw becomes a caught rejection. */
  legacyPageCacheCleanup ??= Promise.resolve()
    .then(() => caches?.delete?.(ZL_PAGES_PRE_CLIENT_ISOLATION))
    .then(() => undefined)
    .catch(() => undefined);
  return legacyPageCacheCleanup;
}
const ZL_CACHED_AT = "x-zl-cached-at";
const ZL_PAGE_BYTES = "x-zl-page-bytes";
/* #184: the final URL after redirect hops rides stored entries. */
const ZL_FINAL_URL = "x-zl-final-url";
/* #557: the stored Vary field list plus the request header values the
   entry was selected with; a lookup with different values is a miss. */
const ZL_VARY = "x-zl-vary";
const ZL_VARY_VALUES = "x-zl-vary-values";
/* #338: internal bookkeeping headers never reach the page. They stay
   on the stored entry (TTL checks and final-URL recovery read them)
   and are stripped from every served copy. */
function stripInternalHeaders(h: Headers): Headers {
  const out = new Headers(h);
  out.delete(ZL_CACHED_AT);
  out.delete(ZL_PAGE_BYTES);
  out.delete(ZL_FINAL_URL);
  out.delete(ZL_VARY);
  out.delete(ZL_VARY_VALUES);
  return out;
}
const ZL_DEFAULT_TTL = 10 * 60 * 1000;
const ZL_PAGE_LIMIT = 60;
const ZL_PAGE_TOTAL_MAX = 32 * 1024 * 1024;
const ZL_PAGE_STORE_MAX = 4 * 1024 * 1024;
/* #688: static subresources get their own persistent bucket with a
   larger budget, so warm repeat visits keep the asset fleet instead
   of documents and assets evicting each other out of one 60-entry
   budget (the measured gap behind this issue: a single modern page
   pushes a hundred-plus subresources, so pages churned the fleet out
   before any of it could age into a warm hit). Global entry + byte
   bound with the same LRU eviction the page bucket proves; no
   per-origin split until a capture shows an origin imbalance. */
const ZL_ASSETS = "zeolite-assets-v1";
const ZL_ASSET_INDEX = "zeolite-assets-index-v1";
/* #730 lane: raised from 512 entries / 64 MiB. A modern page pushes
   a hundred-plus subresources, so the old budget churned the
   fleet before repeat loads could age into warm hits; Cache
   Storage quotas are typically far larger than this bound. */
const ZL_ASSET_LIMIT = 2048;
const ZL_ASSET_TOTAL_MAX = 256 * 1024 * 1024;
const ZL_ASSET_STORE_MAX = 8 * 1024 * 1024;
type ZlBucket = { cache: string; index: string; limit: number; totalMax: number; storeMax: number; ttlCap: number };
/* Freshness cap: documents keep the one-day cap; public cookieless
   assets cap at seven days so a warm fleet stays warm across
   sessions. A stale entry still serves instantly through
   stale-while-revalidate, so the cap only bounds background
   refresh traffic on the throttled egress lane. */
export const PAGE_BUCKET: ZlBucket = { cache: ZL_PAGES, index: ZL_PAGE_INDEX, limit: ZL_PAGE_LIMIT, totalMax: ZL_PAGE_TOTAL_MAX, storeMax: ZL_PAGE_STORE_MAX, ttlCap: 24 * 60 * 60 * 1000 };
export const ASSET_BUCKET: ZlBucket = { cache: ZL_ASSETS, index: ZL_ASSET_INDEX, limit: ZL_ASSET_LIMIT, totalMax: ZL_ASSET_TOTAL_MAX, storeMax: ZL_ASSET_STORE_MAX, ttlCap: 7 * 24 * 60 * 60 * 1000 };
/* #688: a navigation (document or frame) keeps the page bucket; every
   other GET rides the asset bucket. */
function cacheBucketFor(req: Request): ZlBucket {
  return req.mode === "navigate" ? PAGE_BUCKET : ASSET_BUCKET;
}

/* ---- Cache generation (#730 lane hardening) --------------------- */
/* Stored entries are post-rewrite bytes: an engine upgrade that
   changes rewriter output must never serve stale-shape assets out
   of a warm cache. One generation marker in a dedicated cache; a
   mismatch (or a first run, which may hold entries written by
   pre-marker engines) wipes both buckets and rewrites the marker.
   The marker is the BASE engine version, never the dist build id:
   the build id changes on every push and would churn the warm
   fleet. ponytail: a rewriter change that ships without a version
   bump accepts stale entries until TTL; bump the version whenever
   stored byte shapes change. */
const ZL_CACHE_GEN = "zeolite-cache-gen-v1";
const ZL_GEN_KEY = "zl-generation";
export async function syncCacheGeneration(): Promise<void> {
  try {
    const gen = await caches.open(ZL_CACHE_GEN);
    const marker = await gen.match(ZL_GEN_KEY);
    if (marker && (await marker.text()) === ZEOLITE_BASE_VERSION) return;
    await caches.delete(ZL_PAGES);
    await caches.delete(ZL_PAGE_INDEX);
    await caches.delete(ZL_ASSETS);
    await caches.delete(ZL_ASSET_INDEX);
    await gen.put(ZL_GEN_KEY, new Response(ZEOLITE_BASE_VERSION));
  } catch {
    /* best-effort: a missing caches surface (tests, degraded
       contexts) must never break activation. */
  }
}
type PageCacheUsage = { bytes: number; lastUsed: number };
const pageCacheUsage = new Map<string, PageCacheUsage>();
let pageCacheReservedBytes = 0;
let pageCacheMutation: Promise<void> = Promise.resolve();
/* One in-flight stale refresh per cache key: concurrent stale hits
   coalesce into a single upstream fetch instead of one each. */
const staleRefreshInFlight = new Map<string, Promise<void>>();

export function cacheTtl(headers: Headers, capMs = 24 * 60 * 60 * 1000): number {
  const cc = (headers.get("cache-control") ?? "").toLowerCase();
  /* #115: no-cache is stored but always stale (zero TTL, revalidated
     before every use); no-store is never stored at all. Both read as a
     zero TTL; storability is decided by cacheStorable below. */
  if (/\bno-store\b|\bno-cache\b/.test(cc)) return 0;
  const m = /(?:^|[,\s])max-age=(\d+)/.exec(cc);
  if (m) return Math.min(Number(m[1]) * 1000, capMs);
  return ZL_DEFAULT_TTL;
}

/** #115: only no-store is uncacheable. A no-cache response is stored
    (zero TTL) and revalidated before every use; an entry without
    validators revalidates as an unconditional probe. */
/** #557: normalized (lowercase, trimmed) Vary field names; an empty
    Vary header yields []. */
export function varyFields(headers: Headers): string[] {
  return (headers.get("vary") ?? "")
    .split(",")
    .map((f) => f.trim().toLowerCase())
    .filter((f) => f !== "");
}

/** #557: snapshot the varying request header values onto the stored
    entry. A header absent from the selecting request stores as null so
    absent-vs-present stays a value change (RFC 9111: a header absent
    from the stored request only matches a request where it is also
    absent). */
export function storeVaryMeta(h: Headers, fields: string[], reqHeaders: Headers): void {
  if (!fields.length) return;
  h.set(ZL_VARY, fields.join(","));
  h.set(ZL_VARY_VALUES, JSON.stringify(fields.map((f) => reqHeaders.get(f))));
}

/** #557: true when the request carries the same values the entry was
    selected with. Missing or unparseable metadata fails closed to a
    miss, never a broader hit. */
export function varyMatches(hit: Headers, reqHeaders: Headers): boolean {
  const raw = hit.get(ZL_VARY);
  if (!raw) return true;
  const fields = raw.split(",").map((f) => f.trim().toLowerCase()).filter(Boolean);
  let values: unknown;
  try {
    values = JSON.parse(hit.get(ZL_VARY_VALUES) ?? "");
  } catch {
    return false;
  }
  if (!Array.isArray(values) || values.length !== fields.length) return false;
  return fields.every((f, i) => reqHeaders.get(f) === values[i]);
}

export function cacheStorable(headers: Headers): boolean {
  const cc = (headers.get("cache-control") ?? "").toLowerCase();
  /* #179: private responses never enter the shared page cache (it
     spans jar profiles and sessions). */
  if (/\bno-store\b/.test(cc)) return false;
  if (/\bprivate\b/.test(cc)) return false;
  /* #557: Vary is honored through stored variant metadata (the field
     list plus the selecting request's values ride the entry and are
     compared on lookup), so supported variants are cacheable; only
     "*" (varying on fields the entry cannot represent) stays
     uncacheable. Credential isolation is unchanged (#179):
     credentialed requests bypass the cache in both directions, so a
     Cookie-varying entry only ever serves requests that also carry
     no credentials. */
  if (varyFields(headers).includes("*")) return false;
  return true;
}

function storedVaryFields(headers?: Headers): string[] {
  return (headers?.get(ZL_VARY) ?? "").split(",").map((field) => field.trim().toLowerCase()).filter(Boolean);
}

function pageCacheIdentity(req: Request, fields: string[], bk: ZlBucket): string {
  /* #688: the bucket rides the identity so the same URL stored both
     as a navigation and as a subresource keeps independent usage rows
     instead of each stamping the other's lastUsed. */
  return JSON.stringify([bk.cache, req.url, fields, fields.map((field) => req.headers.get(field))]);
}

function withPageCacheMutation<T>(work: () => Promise<T>): Promise<T> {
  const next = pageCacheMutation.then(work);
  pageCacheMutation = next.then(() => undefined, () => undefined);
  return next;
}

async function pageCacheIndex(pageCache: Cache, indexName = ZL_PAGE_INDEX): Promise<Cache | null> {
  try {
    /* Full CacheStorage has keys(). Minimal host/test shims sometimes
       expose only open() and alias all names to one backing map. In that
       degraded environment, retain size metadata on the page entry and
       use its stored timestamp as FIFO fallback instead of polluting it. */
    if (typeof caches.keys !== "function") return null;
    const index = await caches.open(indexName);
    return index === pageCache ? null : index;
  } catch {
    return null;
  }
}

function validPageCacheUsage(value: unknown, storeMax = ZL_PAGE_STORE_MAX): value is PageCacheUsage {
  if (!value || typeof value !== "object") return false;
  const usage = value as { bytes?: unknown; lastUsed?: unknown };
  return typeof usage.bytes === "number" && Number.isSafeInteger(usage.bytes) &&
    usage.bytes >= 0 && usage.bytes <= storeMax &&
    typeof usage.lastUsed === "number" && Number.isFinite(usage.lastUsed) && usage.lastUsed >= 0;
}

async function writePageCacheUsage(req: Request, index: Cache | null, fields: string[], usage: PageCacheUsage, bk: ZlBucket): Promise<void> {
  /* Keep exact in-memory accounting even when a minimal CacheStorage
     host has no separate persistent metadata cache. */
  pageCacheUsage.set(pageCacheIdentity(req, fields, bk), usage);
  if (!index) return;
  const headers = new Headers({ "content-type": "application/json" });
  if (fields.length) headers.set("vary", fields.join(", "));
  try {
    await index.put(req, new Response(JSON.stringify(usage), { headers }));
  } catch {
    /* The page entry carries a conservative byte estimate as restart fallback. */
  }
}

async function pageCacheUsageFor(req: Request, cache: Cache, index: Cache | null, bk: ZlBucket, knownEntry?: Response): Promise<{ identity: string; fields: string[]; usage: PageCacheUsage }> {
  /* #688: memory-first fast path. Eviction scans call this once per
     stored key on every store, and the no-Vary shape is the common case
     on real fleets (image/font/asset traffic carries no Vary). Reading
     the entry's Vary metadata off disk per key serialized the whole
     mutation chain into O(n) CacheStorage reads per store (O(n^2) per
     page), which stalled image-store bursts for seconds and raced the
     entry out of the warm visit. The no-Vary identity is derivable from
     the key alone; if it is in the in-memory usage map (always fresh in
     a live session, rebuilt from the index after a restart), the disk
     read is skipped. A Vary-carrying entry has a different identity and
     still falls through to the full disk read. */
  const bareIdentity = pageCacheIdentity(req, [], bk);
  const bareMemory = pageCacheUsage.get(bareIdentity);
  if (bareMemory && !knownEntry) {
    return { identity: bareIdentity, fields: [], usage: bareMemory };
  }
  let entry = knownEntry;
  if (!entry) {
    try { entry = await cache.match(req) ?? undefined; } catch { /* account conservatively */ }
  }
  const fields = (entry?.headers.get(ZL_VARY) ?? "").split(",").map((field) => field.trim().toLowerCase()).filter(Boolean);
  const identity = pageCacheIdentity(req, fields, bk);
  const memory = pageCacheUsage.get(identity);
  if (memory) return { identity, fields, usage: memory };
  if (index) {
    try {
      const metadata = await index.match(req);
      if (metadata) {
        const value: unknown = await metadata.json();
        if (validPageCacheUsage(value, bk.storeMax)) {
          pageCacheUsage.set(identity, value);
          return { identity, fields, usage: value };
        }
      }
    } catch {
      /* Rebuild invalid or missing metadata from the page entry. */
    }
  }
  const rawBytes = entry?.headers.get(ZL_PAGE_BYTES) ?? entry?.headers.get("content-length");
  const declared = rawBytes !== null && rawBytes !== undefined && /^\d+$/.test(rawBytes) ? Number(rawBytes) : NaN;
  const cachedAt = Number(entry?.headers.get(ZL_CACHED_AT) ?? 0);
  const usage = {
    bytes: Number.isSafeInteger(declared) && declared >= 0 && declared <= bk.storeMax ? declared : bk.storeMax,
    lastUsed: Number.isFinite(cachedAt) && cachedAt > 0 ? cachedAt : 0,
  };
  await writePageCacheUsage(req, index, fields, usage, bk);
  return { identity, fields, usage };
}

function touchPageCache(req: Request, hit: Response, cache: Cache, bk: ZlBucket): void {
  void withPageCacheMutation(async () => {
    const index = await pageCacheIndex(cache, bk.index);
    const old = await pageCacheUsageFor(req, cache, index, bk, hit);
    await writePageCacheUsage(req, index, old.fields, { ...old.usage, lastUsed: Date.now() }, bk);
  }).catch(() => {});
}

function disablePageCacheAfterEvictionFailure(): void {
  pageCacheDisabled = true;
  if (pageCacheTrimWarned) return;
  pageCacheTrimWarned = true;
  DIAG.emit({
    category: "STORAGE",
    severity: "warning",
    message: "page cache capacity could not be maintained; storing disabled until the worker restarts",
  });
}

async function deletePageCacheEntry(req: Request, cache: Cache, index: Cache | null, identity: string): Promise<void> {
  await withPageCacheMutation(async () => {
    let removed = false;
    try { removed = await cache.delete(req); } catch { /* fail closed below */ }
    if (!removed) {
      disablePageCacheAfterEvictionFailure();
      return;
    }
    if (index) {
      try {
        const metadata = await index.match(req);
        if (metadata && !(await index.delete(req))) {
          disablePageCacheAfterEvictionFailure();
          return;
        }
      } catch {
        disablePageCacheAfterEvictionFailure();
        return;
      }
    }
    pageCacheUsage.delete(identity);
  });
}

async function reservePageCacheSpace(req: Request, cache: Cache, index: Cache | null, fields: string[], bytes: number, bk: ZlBucket): Promise<boolean> {
  return withPageCacheMutation(async () => {
    if (pageCacheDisabled) return false;
    const keys = await cache.keys();
    const rows = await Promise.all(keys.map(async (key) => ({ key, ...(await pageCacheUsageFor(key, cache, index, bk)) })));
    const identity = pageCacheIdentity(req, fields, bk);
    const candidates = rows.filter((row) => row.identity !== identity)
      .sort((a, b) => a.usage.lastUsed - b.usage.lastUsed || a.key.url.localeCompare(b.key.url));
    let count = candidates.length;
    let totalBytes = pageCacheReservedBytes + bytes + candidates.reduce((total, row) => total + row.usage.bytes, 0);
    while (count + 1 > bk.limit || totalBytes > bk.totalMax) {
      const victim = candidates.shift();
      if (!victim) return false;
      let removed = false;
      try { removed = await cache.delete(victim.key); } catch { /* fail closed below */ }
      if (!removed) {
        disablePageCacheAfterEvictionFailure();
        return false;
      }
      if (index) {
        try {
          const metadata = await index.match(victim.key);
          if (metadata && !(await index.delete(victim.key))) {
            disablePageCacheAfterEvictionFailure();
            return false;
          }
        } catch {
          disablePageCacheAfterEvictionFailure();
          return false;
        }
      }
      pageCacheUsage.delete(victim.identity);
      count--;
      totalBytes -= victim.usage.bytes;
    }
    pageCacheReservedBytes += bytes;
    return true;
  });
}

/* #94 + #35: ONE copy of the JS-transform destination set - the
   refresh and no-cache revalidation skips must both match the
   serve-time transform branches: a raw upstream body must never
   overwrite the composed copy such an entry stores. */
function cacheRefreshSkipsEntry(req: Request, hit: Response): boolean {
  return (
    isWorkerDestination(req.destination) ||
    (JS_TRANSFORM_DESTS.has(req.destination) && isJs(hit))
  );
}

export async function pageCacheMatch(
  req: Request,
  keepAlive: (p: Promise<unknown>) => void = () => {},
  context: CookieRequestContext = {},
): Promise<Response | null> {
  let hit: Response | undefined;
  let cache: Cache;
  const bk = cacheBucketFor(req);
  try {
    cache = await caches.open(bk.cache);
    hit = await cache.match(req) ?? undefined;
  } catch {
    return null;
  }
  if (!hit) return null;
  /* #557: a Vary entry serves only the request header values it was
     stored with; anything else is an honest miss that bypasses to the
     live path. */
  if (!varyMatches(hit.headers, req.headers)) return null;
  touchPageCache(req, hit, cache, bk);
  const at = Number(hit.headers.get(ZL_CACHED_AT) ?? 0);
  const ttl = cacheTtl(hit.headers, bk.ttlCap);
  /* #115: a stored no-store view can only be a legacy entry; it stays
     unserved. */
  const cc = (hit.headers.get("cache-control") ?? "").toLowerCase();
  if (/\bno-store\b/.test(cc)) return null;
  const rangeHeader = req.headers.get("range");
  /* #115: no-cache revalidates BEFORE use (RFC 9111): the conditional
     fetch blocks this response, and only a wire 304 hands the page the
     stored body. A failed revalidation never falls back to the stale
     copy - the request bypasses to the live path and surfaces the
     honest transport result. A Range request bypasses too: the origin
     owns range semantics, the pre-#115 behavior. */
  if (/\bno-cache\b/.test(cc)) {
    if (rangeHeader) return null;
    /* #35/#94 parity: a transformed-JS entry is dropped, never
       revalidated - the raw upstream 200 must not overwrite the
       composed copy the next hit would serve. */
    if (cacheRefreshSkipsEntry(req, hit)) {
      const index = await pageCacheIndex(cache, bk.index);
      await deletePageCacheEntry(req, cache, index, pageCacheIdentity(req, storedVaryFields(hit.headers), bk));
      return null;
    }
    return await revalidateBeforeUse(req, hit, context);
  }
  if (!ttl) return null;
  if (Date.now() - at >= ttl) {
    /* Stale: serve it now, refresh without blocking the response.
       The refresh used to be awaited inline, so a stale hit paid the
       full upstream latency before the page saw its first byte. The
       keepAlive callback hands the promise to the fetch event's
       waitUntil, so the worker outlives the refresh instead of the
       refresh dying with the worker the moment the response is
       served. Torture report (stale SWR): concurrent stale hits
       for one entry used to each pay their own upstream fetch; one
       in-flight refresh per cache key coalesces them into a single
       round trip. */
    const refreshKey = JSON.stringify([req.url, context.clientId ?? "", req.credentials, context.initiator ?? ""]);
    let refresh = staleRefreshInFlight.get(refreshKey);
    if (!refresh) {
      refresh = (async () => {
        try {
          /* #35: a background refresh fetches the RAW upstream body. For
             serve-time-transformed JS (worker/script destinations) the
             composed copy is built on the fetch path, which this refresh
             bypasses - storing raw here would regress the entry. Drop the
             stale entry instead: this hit serves from memory, the next
             request re-fetches and re-transforms. */
          /* #94: ONE copy of the JS-transform destination set (the refresh
             skip must match the serve-time transform branches). */
          const jsServe = cacheRefreshSkipsEntry(req, hit);
          if (jsServe) {
            const index = await pageCacheIndex(cache, bk.index);
            await deletePageCacheEntry(req, cache, index, pageCacheIdentity(req, storedVaryFields(hit.headers), bk));
          } else {
            /* #115: the refresh carries the stored validators so the
               origin can answer 304; a 304 keeps the stored body and
               bumps the stored-at time instead of transferring a new
               copy. #184: a redirected entry refreshes against its
               stored final URL and the fetch chases the hops, so the
               entry can actually be updated. */
            const { resp: fresh, finalUrl: freshUrl } = await cacheRefreshFetch(
              req,
              {
                etag: hit.headers.get("etag"),
                lastModified: hit.headers.get("last-modified"),
              },
              hit.headers.get(ZL_FINAL_URL) ?? undefined,
              context,
            );
            if (fresh.status === 304) {
              await bumpStoredEntry(req, fresh);
            } else if (fresh.ok) {
              await pageCacheStore(req, fresh, false, freshUrl, context.clientId);
            }
          }
        } catch {
          /* offline: the stale copy stays served */
        }
      })();
      staleRefreshInFlight.set(refreshKey, refresh);
      /* the IIFE never rejects: its whole body is one try/catch. */
      void refresh.then(() => staleRefreshInFlight.delete(refreshKey));
    }
    keepAlive(refresh);
  }
  /* Issues #13 + #18: a Range request is answered from the stored full
     entry only when exactly one byte range names a slice the engine can
     serve (plain body under the size cap). Everything else bypasses the
     cache so the origin owns range semantics; forwardedHeaders passes
     the header to the wisp path. */
  /* #204: a rewritable entry (HTML, CSS, JS) is never sliced: the
     stored copy is the raw upstream body for document and stylesheet
     hits (the serve-time rewrite owns those), so a 206 slice hands
     the page unrewritten bytes. The origin owns range semantics. */
  if (rangeHeader) {
    if (isHtml(hit) || isCss(hit) || isJs(hit)) return null;
    /* #341: If-Range gates the slice on the stored validator. A
       mismatch means the client's view may be newer than the entry,
       so the origin owns the range semantics. Strong-compare etags (a
       W/ tag mismatches) and exact Last-Modified strings; anything
       else fails closed to a bypass. */
    const ifRange = req.headers.get("if-range");
    if (ifRange) {
      const etag = hit.headers.get("etag");
      const lm = hit.headers.get("last-modified");
      if (!ifRangeAccepts(ifRange, etag, lm)) return null;
    }
    return await rangeFromEntry(hit, rangeHeader);
  }
  return hit;
}

/** #468: If-Range is a STRONG comparison (RFC 9110 13.1.5) - a weak
    request tag or a weak stored validator never gates a slice; the
    origin owns the range semantics. */
export function ifRangeAccepts(
  ifRange: string,
  etag: string | null,
  lm: string | null,
): boolean {
  const weakReq = ifRange.startsWith("W/");
  const weakStored = !!etag && etag.startsWith("W/");
  return (
    (!!etag && !weakReq && !weakStored && ifRange === etag) ||
    (!!lm && ifRange === lm)
  );
}

/** Issue #18: slice a single-range request out of a stored full 200.
    206 + content-range on success, 416 when unsatisfiable, null to
    bypass (multi-range, compressed or oversized entries). */
export async function rangeFromEntry(hit: Response, rangeHeader: string): Promise<Response | null> {
  /* A compressed body cannot be sliced: the range would cut the
     encoded stream, not the resource. */
  if (hit.headers.get("content-encoding")) return null;
  /* #314: an entry that announces more than the range cap is refused
     BEFORE its body is buffered: a huge stored body must not be
     copied into memory only to be rejected. An uncompressed entry's
     content-length matches its stored body, so this can only refuse
     sooner, never differently; without the header, measure as before. */
  const announced = Number(hit.headers.get("content-length") ?? "");
  if (Number.isFinite(announced) && announced > ZL_RANGE_MAX) return null;
  const body = new Uint8Array(await hit.arrayBuffer());
  if (body.byteLength > ZL_RANGE_MAX) return null;
  const plan = planRange(rangeHeader, body.byteLength);
  if (plan.kind === "bypass") return null;
  /* #338: the slice view serves without internal headers. */
  const headers = stripInternalHeaders(hit.headers);
  if (plan.kind === "unsatisfiable") {
    headers.set("content-range", `bytes */${body.byteLength}`);
    /* #469: the empty 416 must not advertise the stored length. */
    headers.delete("content-length");
    return new Response(null, { status: 416, headers });
  }
  const slice = new Uint8Array(body.subarray(plan.start, plan.end + 1));
  headers.set("content-range", `bytes ${plan.start}-${plan.end}/${body.byteLength}`);
  headers.set("content-length", String(slice.byteLength));
  headers.set("accept-ranges", "bytes");
  return new Response(slice, { status: 206, headers });
}

/* Once-per-lifetime STORAGE warnings (scout report): both fire at
   most once per worker restart or they would spam the diag ring. */
let pageCacheTrimWarned = false;
let pageCacheStoreWarned = false;
/* #548: set when eviction fails: storing is refused until the worker
   restarts, so a storage refusal cannot grow the cache past the page
   limit (module state doubles as the restart recovery point). */
let pageCacheDisabled = false;

/** #179: the page cache is shared across jar profiles and sessions, so
    a request carrying credentials (an Authorization header or a jar
    cookie for the target) bypasses it in both directions. */
function requestHasCredentials(req: Request, dest: string, clientId?: string): boolean {
  if (clientId && jarProfileState(clientId) !== "default") return true;
  if (req.headers.has("authorization")) return true;
  return !!cookieHeaderFor(dest, { clientId });
}

/** A route search JOINS the decoded destination's own query - union,
    outer params overriding inner ones per key. Page JS appending a
    runtime param onto an opaque token picks "?" as the separator
    precisely because the token hides its own query (MSAL live strand:
    "authorize?client_id=..." + "?iframe-request-id=" lost client_id
    upstream, AAD answered AADSTS900144), so replace semantics dropped
    params the upstream needs. A pure append keeps the token query
    bytes exact; only a key conflict resolves through a canonical
    rebuild. A query-free decode keeps plain concat - the ordinary
    #38 route shape, and the old "...?a=1?b=2" double-? mangling
    (Brave Ask live strand: the new question never reached the page)
    stays dead either way. */
export function mergeRouteSearch(dest: string, search: string): string {
  if (!search) return dest;
  if (!search.startsWith("?")) search = "?" + search;
  const qi = dest.indexOf("?");
  if (qi < 0) return dest + search;
  const inner = dest.slice(qi + 1);
  if (!inner) return dest.slice(0, qi) + search;
  const innerP = new URLSearchParams(inner);
  const outer = new URLSearchParams(search);
  let conflict = false;
  for (const k of outer.keys()) {
    if (innerP.has(k)) {
      conflict = true;
      break;
    }
  }
  if (!conflict) return dest + "&" + search.slice(1);
  for (const [k, v] of outer) innerP.set(k, v);
  return dest.slice(0, qi) + "?" + innerP.toString();
}

/** #184: a redirected entry rewrites against the final URL it was
    served from, not the pre-redirect key it is cached under. */
export function cacheRewriteBase(hit: Response, target: string): string {
  return hit.headers.get(ZL_FINAL_URL) ?? target;
}

/** Store a 200 in the page cache. With keepView the caller also serves
    the returned surgered view to the page (the cache consumes a clone,
    both forks stream concurrently); without it the view's body is
    consumed by the cache and the return value must not be served. */
export async function pageCacheStore(
  req: Request,
  resp: Response,
  keepView = false,
  finalUrl?: string,
  clientId?: string,
): Promise<Response | null> {
  const bk = cacheBucketFor(req);
  /* #548: once eviction has failed, new entries are refused: the
     entry bound stays hard instead of growing past the stuck count. */
  if (pageCacheDisabled) return null;
  /* #548: once eviction has failed, new entries are refused: the
     entry bound stays hard instead of growing past the stuck count. */
  /* #115: no-cache entries are stored too - cacheTtl gives them a zero
     TTL, so every use revalidates - and only no-store is never stored. */
  if (!cacheStorable(resp.headers) || resp.status !== 200) return null;
  /* #179: credential-bearing requests never feed the shared page
     cache (Authorization header or a jar cookie for the target). */
  {
    const su = new URL(req.url);
    let sroute = decodePath(su.pathname);
    /* #296 class: script-src split routes decode only via recoverPath
       (token prefix + visible path tail). */
    if (!sroute) sroute = recoverPath(su.pathname);
    if (requestHasCredentials(req, sroute ? mergeRouteSearch(sroute, su.search) : su.href, clientId)) return null;
  }
  const lengthHeader = resp.headers.get("content-length");
  const declaredBytes = lengthHeader !== null && /^\d+$/.test(lengthHeader) ? Number(lengthHeader) : null;
  if (declaredBytes !== null && declaredBytes > bk.storeMax) return null;
  const reserveBytes = declaredBytes ?? bk.storeMax;
  let reserved = false;
  let oversized = false;
  try {
    const cache = await caches.open(bk.cache);
    const index = await pageCacheIndex(cache, bk.index);
    const storedHeaders = stripHostile(resp.headers);
    applyEngineCors(storedHeaders, self.location.origin, req.credentials);
    const cu = new URL(req.url);
    const croute = decodePath(cu.pathname);
    mapRefreshHeader(storedHeaders, croute ? mergeRouteSearch(croute, cu.search) : cu.href);
    const fields = varyFields(resp.headers);
    storeVaryMeta(storedHeaders, fields, req.headers);
    if (!(await reservePageCacheSpace(req, cache, index, fields, reserveBytes, bk))) return null;
    reserved = true;
    /* #115 revalidation serves the original stream. Meter a clone so an
       oversized cache branch cannot error the live response branch. */
    const cacheSource = keepView ? resp.clone() : resp;
    let bodyBytes = 0;
    const body = cacheSource.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bodyBytes += chunk.byteLength;
        if (bodyBytes > bk.storeMax || bodyBytes > reserveBytes) {
          oversized = true;
          throw new RangeError("page cache body exceeded its byte budget");
        }
        controller.enqueue(chunk);
      },
    })) ?? null;
    const stored = new Response(body, { status: 200, headers: storedHeaders });
    stored.headers.set(ZL_CACHED_AT, String(Date.now()));
    stored.headers.set(ZL_PAGE_BYTES, String(reserveBytes));
    if (finalUrl) stored.headers.set(ZL_FINAL_URL, finalUrl);
    await cache.put(req, stored);
    await writePageCacheUsage(req, index, fields, { bytes: bodyBytes, lastUsed: Date.now() }, bk);
    /* #632: the keepView fork serves the page, so the internal
       bookkeeping headers (#338) must be stripped from the served copy
       while the stored entry keeps them. */
    return keepView ? new Response(resp.body, { status: 200, headers: stripInternalHeaders(storedHeaders) }) : stored;
  } catch {
    if (oversized) return null;
    if (!pageCacheStoreWarned) {
      pageCacheStoreWarned = true;
      DIAG.emit({
        category: "STORAGE",
        severity: "warning",
        message: "page cache store failed (storage full or unavailable); caching skipped",
      });
    }
    /* storage full or unavailable: skip caching */
    return null;
  } finally {
    if (reserved) pageCacheReservedBytes = Math.max(0, pageCacheReservedBytes - reserveBytes);
  }
}

/** #96: a service worker can never hand the page a bare 304: the
    browser's own cache completes wire 304s by splicing in a stored
    body (that is how it turns a revalidation into a cached 200),
    and a SW-served 304 has no stored body to splice, so it cannot
    complete a page fetch. The engine page cache is cache-first and
    never stores a copy for the resource being revalidated (only
    fresh 200s enter it), so there is no stored body to splice here
    either. The honest conversion is a synthesized 200 with a null
    body, the preserved validator headers, and an x-zl-not-modified
    marker consumers can check. */
export function surfaceNotModified(h: Headers): Response {
  /* #338: the served 304 view carries no internal headers. */
  const out = stripInternalHeaders(h);
  out.set("x-zl-not-modified", "1");
  return new Response(null, { status: 200, headers: out });
}

/** Re-fetch a cached request straight through the wisp transport. The
    transport adapter ignores the fetch redirect option (3xx responses
    surface to the caller), so no redirect hint is passed. #115: when
    the stored entry carries validators, the fetch is conditional
    (If-None-Match / If-Modified-Since) so the origin can answer 304. */
/* #137: the transport choke point for every upstream fetch. A rule
   with route "relay" moves the fetch onto the embedder's network
   stack (native TLS): duckduckgo.com-class hosts block the wasm TLS
   ClientHello shapes at the handshake, so wisp cannot carry them.
   Everything else rides wisp exactly as before. ponytail: relayed
   bodies are strings/ArrayBuffers only; stream bodies fall back to
   wisp (relayFetch answers null) and the fetch stays honest. #145: the
   caller's AbortSignal rides both paths so a page abort cancels the
   upstream request instead of letting it finish unseen. */
/* #155: a POST body that reaches the transport as a ReadableStream
   can neither ride the embedder relay (#137: string/ArrayBuffer
   bodies only) nor survive the transport's single connect-class
   retry (#74: the retry re-reads an already-consumed stream and
   the fetch dies as "Failed to construct Request: ReadableStream is
   disturbed" - youtube.com innertube POSTs, chatgpt/deepseek/twitch
   API calls all 502 this exact way while GETs ride the relay fine).
   Buffer a stream body ONCE at this choke point: the relay can then
   carry it and the retry can replay it. A body that announces a
   Content-Length over the cap keeps the one-shot streaming behavior
   (huge uploads never buffer); an unannounced body that overflows
   the cap fails honestly instead of sending a truncated body. */
/* #556: the cap lives in swstate (zl:config replayCapMb, 1-32,
   default 32) so a memory-constrained embedder can tighten it and
   the e2e suite can exercise the over-cap paths at transport-safe
   sizes. Chromium never exposes Content-Length on an intercepted
   request, so the real page traffic reaches the unannounced branch
   and discovers the cap mid-read. */
const replayBodyCap = (): number => replayBodyCapBytes();

/* #354: how long a channel-less relay-routed fetch waits for the
   embedder to re-register after the SW broadcast zl:relayLost. */
const RELAY_RE_REGISTER_MS = 3_000;

/* #155 + the 2026-10-14 report: how often the replay cap tripped
   (announced bodies too big to buffer, unannounced overflow mid-read).
   A counter, not silence: the streaming tradeoff is visible. */
let replayCapTripCount = 0;
export function replayCapTrips(): number {
  return replayCapTripCount;
}

/** #155 + the 2026-10-14 report: return an init whose stream body is
    replaced by a buffered ArrayBuffer, but only when a replay path can
    actually fire for this request: a relay rule with a registered
    channel (the relay carries string/ArrayBuffer only), or a
    Content-Length-announced body the single connect-class retry can
    replay, or a redirect hop chain that replays the body on every
    hop (hopReplay). An unannounced body with no relay (the chunked/duplex class)
    streams one-shot instead of buffering or dying past the cap - the
    retry is honestly unavailable for it. Non-stream bodies and
    oversized announced bodies pass through untouched; an overflow
    mid-read throws so the caller serves the honest error strand,
    never a corrupted body. #556: with hopReplay and the spool
